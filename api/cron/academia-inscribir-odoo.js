// api/cron/academia-inscribir-odoo.js
//
// Jp, 2026-12-02 — la pieza que faltaba para que el ciclo de Academia sea
// automático de punta a punta. /api/odoo-inscribir existe desde el 20/11 pero
// NUNCA tuvo cron: sólo corría cuando alguien apretaba un botón en la app.
// Por eso se acumulaban inscripciones liberadas que nunca llegaban a Nodo, y
// el alumno recibía su correo de bienvenida sin poder entrar al curso.
//
// Qué hace, cada hora:
//   1. Llama a /api/odoo-inscribir con { solo_pendientes:true } — es
//      idempotente, así que a quien ya está inscrito no lo duplica.
//   2. Si alguna falló, o si hay inscripciones liberadas que llevan MUCHO
//      tiempo sin llegar a Nodo, avisa a Capacitación por Telegram.
//
// El silencio es la señal de que todo está bien: si no hay nada que reportar
// NO manda mensaje (mismo criterio que circulo-avisos-check).
//
// Entrada de vercel.json:
//   { "path": "/api/cron/academia-inscribir-odoo", "schedule": "17 * * * *" }
//
// Env: CRON_SECRET (o SYNC_SECRET), SUPABASE_SERVICE_ROLE_KEY,
//      TELEGRAM_BOT_TOKEN, TELEGRAM_CAPACITACION_CHAT_ID.
// Prueba a mano: GET /api/cron/academia-inscribir-odoo?dryRun=1&secret=...

export const config = { maxDuration: 60 };

const SURL = 'https://ydwouspzneacxfixlmmv.supabase.co';
const LIMITE = 60;          // cuántas intenta por corrida
const HORAS_ALERTA = 6;     // a partir de cuándo una pendiente es preocupante

const esc = (x) => String(x == null ? '' : x).replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));

async function sbGet(path, skey) {
  const r = await fetch(`${SURL}/rest/v1/${path}`, { headers: { apikey: skey, Authorization: `Bearer ${skey}` } });
  if (!r.ok) throw new Error(`Supabase ${r.status}: ${(await r.text()).slice(0, 300)}`);
  return r.json();
}

async function telegram(token, chatId, texto) {
  const r = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ chat_id: chatId, text: texto, parse_mode: 'HTML', disable_web_page_preview: true }),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || j.ok === false) throw new Error('Telegram: ' + JSON.stringify(j).slice(0, 300));
}

// La URL propia del despliegue. En Vercel VERCEL_URL no trae el esquema.
function baseUrl(req) {
  if (process.env.APP_BASE_URL) return String(process.env.APP_BASE_URL).replace(/\/+$/, '');
  if (process.env.VERCEL_URL) return `https://${process.env.VERCEL_URL}`;
  const host = req.headers['x-forwarded-host'] || req.headers.host;
  return `https://${host}`;
}

function horas(x) { return Math.floor((Date.now() - new Date(x).getTime()) / 3600000); }

export default async function handler(req, res) {
  try {
    const secreto = process.env.CRON_SECRET || process.env.SYNC_SECRET;
    if (secreto) {
      const auth = req.headers['authorization'] || '';
      if (auth !== `Bearer ${secreto}` && req.query?.secret !== secreto) {
        return res.status(401).json({ ok: false, error: 'No autorizado' });
      }
    }
    const SKEY = process.env.SUPABASE_SERVICE_ROLE_KEY;
    const BOT = process.env.TELEGRAM_BOT_TOKEN;
    const CHAT = process.env.TELEGRAM_CAPACITACION_CHAT_ID;
    if (!SKEY) return res.status(200).json({ ok: false, error: 'Falta SUPABASE_SERVICE_ROLE_KEY' });
    const dryRun = req.query?.dryRun === '1';

    // 1) Correr el alta (salvo en simulacro).
    let resultado = { procesadas: 0, inscritos: 0, ya_estaban: 0, errores: [] };
    if (!dryRun) {
      if (!secreto) return res.status(200).json({ ok: false, error: 'Falta CRON_SECRET para llamar a odoo-inscribir' });
      const r = await fetch(`${baseUrl(req)}/api/odoo-inscribir`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${secreto}` },
        body: JSON.stringify({ solo_pendientes: true, limite: LIMITE }),
      });
      const j = await r.json().catch(() => ({}));
      if (!j.ok) {
        // Que el endpoint falle entero SÍ se avisa: significa que nadie se está
        // inscribiendo y el silencio sería engañoso.
        if (BOT && CHAT) {
          await telegram(BOT, CHAT, `🔴 <b>Alta en Nodo detenida</b>\nEl proceso automático no pudo correr: ${esc(j.error || ('error ' + r.status))}\nMientras tanto nadie se está inscribiendo en Nodo solo.`).catch(() => {});
        }
        return res.status(200).json({ ok: false, error: j.error || ('Error ' + r.status) });
      }
      resultado = j;
    }

    // 2) ¿Quedó algo atorado? Se revisa SIEMPRE, también en simulacro.
    const desde = new Date(Date.now() - HORAS_ALERTA * 3600000).toISOString();
    const atoradas = await sbGet(
      'academia_inscripciones?odoo_inscrito_at=is.null'
      + `&created_at=lt.${encodeURIComponent(desde)}`
      + '&select=id,folio,created_at,odoo_error,odoo_intento_at,'
      + 'participante:participante_id(nombre,mail),generacion:generacion_id(clave,curso:curso_id(nombre))'
      + '&order=created_at.asc&limit=40', SKEY);

    const conError = atoradas.filter((x) => x.odoo_error);
    const sinIntento = atoradas.filter((x) => !x.odoo_error);

    let aviso = null;
    if (atoradas.length) {
      const linea = (x) => {
        const p = x.participante || {}, g = x.generacion || {};
        const h = horas(x.created_at);
        const edad = h >= 48 ? `⚠️ hace ${Math.floor(h / 24)} días` : `hace ${h} h`;
        return `• <b>${esc(p.nombre || 'sin nombre')}</b> — ${esc(g.curso?.nombre || g.clave || 'sin generación')}`
          + `\n   ${esc(x.folio || '')} · ${edad}${x.odoo_error ? `\n   ⚠ ${esc(String(x.odoo_error).slice(0, 160))}` : ''}`;
      };
      const bloque = (t, f) => (f.length ? `\n\n<b>${t} (${f.length})</b>\n${f.slice(0, 12).map(linea).join('\n')}${f.length > 12 ? `\n   …y ${f.length - 12} más` : ''}` : '');
      aviso = `🎓 <b>Altas en Nodo pendientes</b>`
        + bloque('❌ Fallaron', conError)
        + bloque('⏳ Sin alta todavía', sinIntento)
        + `\n\nEstos alumnos NO pueden entrar a su curso aunque figuren inscritos en la app.`;
      if (!dryRun && BOT && CHAT) await telegram(BOT, CHAT, aviso);
    }

    return res.status(200).json({
      ok: true, dryRun,
      procesadas: resultado.procesadas, inscritos: resultado.inscritos, ya_estaban: resultado.ya_estaban,
      errores: (resultado.errores || []).length,
      atoradas: atoradas.length, con_error: conError.length,
      aviso_enviado: !!(aviso && !dryRun && BOT && CHAT),
      aviso_texto: dryRun ? aviso : undefined,
    });
  } catch (e) {
    return res.status(500).json({ ok: false, error: String((e && e.message) || e) });
  }
}
