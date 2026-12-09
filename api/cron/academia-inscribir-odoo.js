// api/cron/academia-inscribir-odoo.js
//
// Jp, 2026-12-02 — la pieza que faltaba para que el ciclo de Academia sea
// automático de punta a punta. /api/odoo-inscribir existe desde el 20/11 pero
// NUNCA tuvo cron: sólo corría cuando alguien apretaba un botón en la app.
// Por eso se acumulaban inscripciones liberadas que nunca llegaban a Nodo, y
// el alumno recibía su correo de bienvenida sin poder entrar al curso.
//
// --------------------------------------------------------------------------
// DOS ARREGLOS del mismo día, después de que avisó "[object Object]" cuatro
// horas seguidas:
//
// 1. La URL. Esto usaba VERCEL_URL, que es la URL del despliegue
//    (innovaci-xxxxx-grupo-innovaci.vercel.app). El proyecto tiene la
//    protección SSO de Vercel encendida en "todo menos los dominios propios",
//    así que desde ahí NADA responde sin iniciar sesión en Vercel. El cron
//    pegaba contra esa URL, Vercel le devolvía su propio 401 —un JSON cuyo
//    campo 'error' es un objeto, de ahí el "[object Object]"— y el alta nunca
//    corrió. Ahora se va siempre al dominio propio, el único que responde.
//
// 2. El alcance. 'solo_pendientes' toma TODAS las inscripciones sin alta en
//    Nodo, de la más vieja a la más nueva. Hay 395, y 364 son de agosto a
//    octubre: historia migrada, alumnos que ya terminaron su curso y 86
//    empresariales. Si el cron hubiera funcionado tal como estaba, habría
//    empezado por agosto y metido a Nodo a gente que acabó hace meses.
//    Ahora el cron elige él mismo a quién intentar, y sólo toma:
//      · inscripciones de DESDE en adelante (ACADEMIA_ODOO_CRON_DESDE),
//      · sin estatus final (nadie que ya cerró su curso),
//      · sin acceso revocado,
//      · y cuya generación SÍ tiene curso de Odoo ligado.
//    Las que no tienen curso ligado —80 hoy, todas de agosto— no son un error
//    que reintentar cada hora: es trabajo de Capacitación. Se reportan aparte
//    y una sola vez al día.
// --------------------------------------------------------------------------
//
// El silencio es la señal de que todo está bien: si no hay nada que reportar
// NO manda mensaje (mismo criterio que circulo-avisos-check).
//
// Entrada de vercel.json:
//   { "path": "/api/cron/academia-inscribir-odoo", "schedule": "17 * * * *" }
//
// Env: CRON_SECRET (o SYNC_SECRET), SUPABASE_SERVICE_ROLE_KEY,
//      TELEGRAM_BOT_TOKEN, TELEGRAM_CAPACITACION_CHAT_ID.
//      Opcionales: APP_BASE_URL, ACADEMIA_ODOO_CRON_DESDE (YYYY-MM-DD).
// Prueba a mano: GET /api/cron/academia-inscribir-odoo?dryRun=1&secret=...
//   En simulacro no inscribe ni avisa: nada más dice a quién tomaría.

export const config = { maxDuration: 60 };

const SURL = 'https://ydwouspzneacxfixlmmv.supabase.co';
const DOMINIO = 'https://os.innovaci.com.mx';
const LIMITE = 40;          // cuántas intenta por corrida
const HORAS_ALERTA = 6;     // a partir de cuándo una pendiente es preocupante
// Desde dónde cuenta. Antes de esta fecha es historia migrada que no debe
// subirse a Nodo sola. Se mueve con ACADEMIA_ODOO_CRON_DESDE sin tocar código.
const DESDE = process.env.ACADEMIA_ODOO_CRON_DESDE || '2026-11-01';
// Jp, 2026-12-09: la bienvenida automática SOLO mira lo recién inscrito. Hay 106
// inscripciones viejas sin bienvenida (cursos que ya pasaron); mandarles hoy un
// correo de "tus siguientes pasos" sería peor que no mandarlo. Esas se siguen
// mandando a mano con el botón de Capacitación.
const BIENVENIDA_DIAS = Number(process.env.ACADEMIA_BIENVENIDA_DIAS || 3);
const BIENVENIDA_MAX = 10;   // cuántas manda por corrida

const esc = (x) => String(x == null ? '' : x).replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
const baseUrl = () => String(process.env.APP_BASE_URL || DOMINIO).replace(/\/+$/, '');
const horas = (x) => Math.floor((Date.now() - new Date(x).getTime()) / 3600000);
const urlOk = (u) => /^https?:\/\/\S+$/i.test(String(u || '').trim());
const hace = (dias) => new Date(Date.now() - dias * 86400000).toISOString();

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
// El error puede venir como texto (nuestro) o como objeto (de la plataforma).
// String() sobre un objeto da "[object Object]", que fue exactamente lo que se
// estuvo avisando cuatro horas seguidas sin decir nada útil.
function detalleError(j, status) {
  const e = j && j.error;
  if (!e) return `HTTP ${status}`;
  if (typeof e === 'string') return e;
  if (typeof e === 'object') return `${e.code || 'error'}: ${e.message || JSON.stringify(e).slice(0, 200)} (HTTP ${status})`;
  return `${String(e)} (HTTP ${status})`;
}

export default async function handler(req, res) {
  try {
    // Jp, 2026-12-02: antes sólo valía CRON_SECRET (y SYNC_SECRET nada más si
    // la otra no existía). Las dos existen en Vercel, así que pegar la
    // equivocada daba "No autorizado" sin decir por qué. Ahora valen las dos.
    // Y en la URL, un '+' dentro de la clave se recibe como espacio, así que
    // se compara también deshaciendo esa conversión.
    const secretos = [process.env.CRON_SECRET, process.env.SYNC_SECRET].filter(Boolean);
    const secreto = secretos[0];
    if (secretos.length) {
      const auth = req.headers['authorization'] || '';
      const dado = String(req.query?.secret || '');
      const candidatos = [dado, dado.replace(/ /g, '+'), auth.startsWith('Bearer ') ? auth.slice(7) : ''];
      if (!candidatos.some((c) => c && secretos.includes(c))) {
        return res.status(401).json({
          ok: false,
          error: 'No autorizado',
          pista: 'Revisa que sea el valor de CRON_SECRET o SYNC_SECRET de Vercel (producción), completo y sin espacios. Si la clave trae +, / o =, pégala tal cual: ya se maneja.',
        });
      }
    }
    const SKEY = process.env.SUPABASE_SERVICE_ROLE_KEY;
    const BOT = process.env.TELEGRAM_BOT_TOKEN;
    const CHAT = process.env.TELEGRAM_CAPACITACION_CHAT_ID;
    if (!SKEY) return res.status(200).json({ ok: false, error: 'Falta SUPABASE_SERVICE_ROLE_KEY' });
    const dryRun = req.query?.dryRun === '1';

    // ---------------------------------------------------------------- 1) A quién
    const pendientes = await sbGet(
      'academia_inscripciones?odoo_inscrito_at=is.null'
      + '&acceso_revocado_at=is.null&estatus_final=is.null'
      + `&created_at=gte.${DESDE}`
      + '&select=id,folio,created_at,generacion_id,odoo_error,'
      + 'participante:participante_id(nombre,mail),generacion:generacion_id(clave,curso:curso_id(nombre))'
      + '&order=created_at.asc&limit=200', SKEY);

    // Sólo las que tienen curso de Odoo ligado pueden inscribirse. Las demás
    // fallarían siempre con el mismo mensaje: no se reintentan.
    const gens = [...new Set(pendientes.map((x) => x.generacion_id).filter(Boolean))];
    const ligas = gens.length
      ? await sbGet(`academia_generacion_odoo?generacion_id=in.(${gens.join(',')})&select=generacion_id`, SKEY)
      : [];
    const conCurso = new Set(ligas.map((l) => l.generacion_id));

    const intentables = pendientes.filter((x) => conCurso.has(x.generacion_id)).slice(0, LIMITE);
    const sinCursoLigado = pendientes.filter((x) => !conCurso.has(x.generacion_id));

    // ---------------------------------------------------------------- 2) Inscribir
    let resultado = { procesadas: 0, inscritos: 0, ya_estaban: 0, errores: [] };
    if (!dryRun && intentables.length) {
      if (!secreto) return res.status(200).json({ ok: false, error: 'Falta CRON_SECRET para llamar a odoo-inscribir' });
      const r = await fetch(`${baseUrl()}/api/odoo-inscribir`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${secreto}` },
        body: JSON.stringify({ inscripcion_ids: intentables.map((x) => x.id) }),
      });
      const j = await r.json().catch(() => ({}));
      if (!j.ok) {
        // Que el endpoint falle entero SÍ se avisa: significa que nadie se
        // está inscribiendo y el silencio sería engañoso.
        const detalle = detalleError(j, r.status);
        if (BOT && CHAT) {
          await telegram(BOT, CHAT, `🔴 <b>Alta en Nodo detenida</b>\n`
            + `El proceso automático no pudo correr: ${esc(detalle)}\n`
            + `Destino: ${esc(baseUrl())}\n`
            + `Mientras tanto nadie se está inscribiendo en Nodo solo.\n\n`
            + `Pásenle este mensaje a Dirección.`).catch(() => {});
        }
        return res.status(200).json({ ok: false, error: detalle, destino: baseUrl() });
      }
      resultado = j;
    }

    // ------------------------------------------------- 2b) Bienvenida automática
    // Jp, 2026-12-09: "¿por qué no se les mandó un correo de bienvenida en
    // automático?" Porque hasta hoy la bienvenida era SIEMPRE a mano: el botón
    // de Capacitación. La razón original era buena —no mandarle "tus siguientes
    // pasos" a alguien que todavía no puede entrar al curso—, pero ese problema
    // ya lo resuelve este mismo cron: en cuanto el alumno queda en Nodo, puede
    // entrar. Así que la bienvenida sale aquí, justo después del alta.
    // Un curso EN VIVO sin grupo de WhatsApp cargado NO se manda: el enlace de
    // la sesión se reparte por ahí y el correo saldría cojo (pasó con el Taller
    // de Cierre de Año). Esos se reportan para que Capacitación cargue el grupo.
    const bienv = { candidatas: 0, enviadas: 0, nombres: [], sin_grupo: [], errores: [] };
    try {
      const listos = await sbGet(
        'academia_inscripciones?odoo_inscrito_at=not.is.null'
        + '&acceso_revocado_at=is.null&estatus_final=is.null'
        + `&created_at=gte.${hace(BIENVENIDA_DIAS)}`
        + '&atencion->>bienvenida_at=is.null'
        + '&select=id,created_at,participante:participante_id(nombre,mail),'
        + 'generacion:generacion_id(clave,whatsapp_grupo_url,curso:curso_id(nombre,modalidad))'
        + '&order=created_at.asc&limit=50', SKEY);
      bienv.candidatas = listos.length;
      for (const x of listos.slice(0, BIENVENIDA_MAX)) {
        const g = x.generacion || {}, p = x.participante || {};
        const mail = String(p.mail || '').trim();
        if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(mail)) { bienv.errores.push(`${p.nombre || x.id}: sin correo válido en la app`); continue; }
        if (g.curso && g.curso.modalidad === 'en_vivo' && !urlOk(g.whatsapp_grupo_url)) {
          bienv.sin_grupo.push(`${p.nombre || x.id} — ${g.curso.nombre || g.clave || ''}`); continue;
        }
        if (dryRun) { bienv.nombres.push(p.nombre || x.id); continue; }
        if (!secreto) { bienv.errores.push('Falta CRON_SECRET para mandar la bienvenida'); break; }
        const rb = await fetch(`${baseUrl()}/api/academia-bienvenida-enviar`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${secreto}` },
          body: JSON.stringify({ inscripcion_id: x.id }),
        });
        const jb = await rb.json().catch(() => ({}));
        if (jb && jb.ok) { bienv.enviadas++; bienv.nombres.push(p.nombre || x.id); }
        else bienv.errores.push(`${p.nombre || x.id}: ${detalleError(jb, rb.status)}`);
      }
    } catch (e) { bienv.errores.push(String((e && e.message) || e)); }

    if (!dryRun && BOT && CHAT && (bienv.enviadas || bienv.errores.length)) {
      await telegram(BOT, CHAT,
        (bienv.enviadas ? `✉️ <b>Bienvenida enviada sola (${bienv.enviadas})</b>\n`
          + bienv.nombres.slice(0, 10).map((n) => `• ${esc(n)}`).join('\n')
          + (bienv.nombres.length > 10 ? `\n   …y ${bienv.nombres.length - 10} más` : '') + '\n' : '')
        + (bienv.errores.length ? `\n⚠️ No se pudo mandar a ${bienv.errores.length}:\n`
          + bienv.errores.slice(0, 6).map((e) => `• ${esc(e)}`).join('\n') : '')
      ).catch(() => {});
    }

    // ---------------------------------------------------------------- 3) Atoradas
    // Las que llevan rato esperando y SÍ se podían inscribir: eso sí es raro.
    const atoradas = intentables.filter((x) => horas(x.created_at) >= HORAS_ALERTA);

    const linea = (x) => {
      const p = x.participante || {}, g = x.generacion || {};
      const h = horas(x.created_at);
      const edad = h >= 48 ? `⚠️ hace ${Math.floor(h / 24)} días` : `hace ${h} h`;
      return `• <b>${esc(p.nombre || 'sin nombre')}</b> — ${esc(g.curso?.nombre || g.clave || 'sin generación')}`
        + `\n   ${esc(x.folio || '')} · ${edad}${x.odoo_error ? `\n   ⚠ ${esc(String(x.odoo_error).slice(0, 160))}` : ''}`;
    };

    let aviso = null;
    if (atoradas.length) {
      aviso = `🎓 <b>Altas en Nodo pendientes (${atoradas.length})</b>\n`
        + atoradas.slice(0, 12).map(linea).join('\n')
        + (atoradas.length > 12 ? `\n   …y ${atoradas.length - 12} más` : '')
        + `\n\nEstos alumnos NO pueden entrar a su curso aunque figuren inscritos en la app.`;
      if (!dryRun && BOT && CHAT) await telegram(BOT, CHAT, aviso);
    }

    // Las que no tienen curso de Odoo ligado son trabajo de Capacitación, no
    // una falla del sistema. Se avisan UNA vez al día (en la corrida de las 9)
    // para no repetir lo mismo veinticuatro veces.
    let avisoSinCurso = null;
    const horaMX = Number(new Intl.DateTimeFormat('en-GB', { timeZone: 'America/Mexico_City', hour: '2-digit', hour12: false }).format(new Date()));
    // Alumnos listos cuya bienvenida se quedó esperando el grupo de WhatsApp.
    if (bienv.sin_grupo.length && horaMX === 9 && !dryRun && BOT && CHAT) {
      await telegram(BOT, CHAT, `📱 <b>Bienvenidas detenidas por falta del grupo de WhatsApp (${bienv.sin_grupo.length})</b>\n`
        + bienv.sin_grupo.slice(0, 10).map((n) => `• ${esc(n)}`).join('\n')
        + `\n\nCarga el enlace del grupo en la generación (Academia › Generaciones) y la bienvenida sale sola en la siguiente corrida.`).catch(() => {});
    }
    if (sinCursoLigado.length && horaMX === 9) {
      avisoSinCurso = `🔗 <b>Generaciones sin curso de Odoo ligado (${sinCursoLigado.length} alumnos)</b>\n`
        + [...new Set(sinCursoLigado.map((x) => x.generacion?.curso?.nombre || x.generacion?.clave || 'sin generación'))]
            .slice(0, 10).map((g) => `• ${esc(g)}`).join('\n')
        + `\n\nMientras no se ligue la generación con su curso en Nodo, estos alumnos no se pueden inscribir solos.`;
      if (!dryRun && BOT && CHAT) await telegram(BOT, CHAT, avisoSinCurso);
    }

    return res.status(200).json({
      ok: true, dryRun, desde: DESDE, destino: baseUrl(),
      candidatas: pendientes.length, intentadas: intentables.length, sin_curso_ligado: sinCursoLigado.length,
      procesadas: resultado.procesadas, inscritos: resultado.inscritos, ya_estaban: resultado.ya_estaban,
      errores: (resultado.errores || []).length, detalle_errores: resultado.errores || [],
      atoradas: atoradas.length,
      bienvenida: bienv,
      aviso_enviado: !!(aviso && !dryRun && BOT && CHAT),
      aviso_texto: dryRun ? aviso : undefined,
      aviso_sin_curso: dryRun ? avisoSinCurso : undefined,
    });
  } catch (e) {
    return res.status(500).json({ ok: false, error: String((e && e.message) || e) });
  }
}
