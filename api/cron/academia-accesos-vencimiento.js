// api/cron/academia-accesos-vencimiento.js
//
// Jp, 2026-12-02 — vencimiento de accesos. Dos relojes distintos que terminan
// en la misma acción (quitar el acceso en Nodo):
//
//   A) Curso comprado: desde noviembre 2026 el acceso a las grabaciones dura
//      1 AÑO (academia_inscripciones.acceso_contenido_hasta). NULL = ilimitado,
//      que es todo lo vendido antes y los cursos que un socio tiene por su
//      membresía de Círculo (ésos vencen con la membresía, no al año).
//   B) Membresía de Círculo no renovada (circulo_membresias.fecha_vencimiento).
//
// ESTE CRON NO CORTA NADA TODAVÍA. Manda avisos —que valen por sí solos— y
// publica cada día el SIMULACRO: a quién cortaría hoy, sin tocarlo. Revocar
// accesos es la única operación donde un error le pega a un cliente que pagó,
// así que primero se mira la lista varios días y después se arma.
// Para armarlo hará falta además un endpoint de desinscripción en Odoo, que
// hoy NO existe (odoo-inscribir sólo da de alta).
//
// Avisos:
//   Alumno  — D-30 y D-7 antes de que se cierre su acceso al contenido.
//   Socio   — D-30, D-15 y D-7 antes de que venza su membresía.
//   Capacitación (Telegram) — digest de lo que vence en 30 días + el simulacro.
//
// Gracia después del vencimiento antes de cortar: GRACIA_DIAS (15). El reloj
// corre desde la FECHA DE VENCIMIENTO, nunca desde "no se detectó la
// renovación": un falso negativo cortaría a alguien que sí pagó.
//
// Entrada de vercel.json:
//   { "path": "/api/cron/academia-accesos-vencimiento", "schedule": "40 14 * * *" }
// Env: CRON_SECRET, SUPABASE_SERVICE_ROLE_KEY, RESEND_API_KEY,
//      ACADEMIA_BIENVENIDA_FROM, CAPACITACION_EMAIL,
//      TELEGRAM_BOT_TOKEN, TELEGRAM_CAPACITACION_CHAT_ID.
// Prueba a mano: GET /api/cron/academia-accesos-vencimiento?dryRun=1&secret=...

export const config = { maxDuration: 60 };

const SURL = 'https://ydwouspzneacxfixlmmv.supabase.co';
const SKEY = process.env.SUPABASE_SERVICE_ROLE_KEY;
const RESEND = process.env.RESEND_API_KEY;
const FROM = process.env.ACADEMIA_BIENVENIDA_FROM || 'Academia Innovaci <academia@os.innovaci.com.mx>';
const CAPA = process.env.CAPACITACION_EMAIL || 'capacitacion@innovaci.com.mx';
const ACADEMIA_URL = String(process.env.ACADEMIA_PUBLICA_URL || 'https://academia-innovaci.com').replace(/\/+$/, '');

const GRACIA_DIAS = 15;
const AVISOS_ALUMNO = [30, 7];
const AVISOS_SOCIO = [30, 15, 7];

const esc = (x) => String(x == null ? '' : x).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const H = () => ({ apikey: SKEY, Authorization: `Bearer ${SKEY}`, 'Content-Type': 'application/json' });

async function sbGet(path) {
  const r = await fetch(`${SURL}/rest/v1/${path}`, { headers: H() });
  if (!r.ok) throw new Error(`Supabase ${r.status}: ${(await r.text()).slice(0, 300)}`);
  return r.json();
}
async function sbPost(path, body) {
  await fetch(`${SURL}/rest/v1/${path}`, { method: 'POST', headers: { ...H(), Prefer: 'return=minimal' }, body: JSON.stringify(body) }).catch(() => {});
}
async function telegram(texto) {
  const BOT = process.env.TELEGRAM_BOT_TOKEN, CHAT = process.env.TELEGRAM_CAPACITACION_CHAT_ID;
  if (!BOT || !CHAT) return;
  await fetch(`https://api.telegram.org/bot${BOT}/sendMessage`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ chat_id: CHAT, text: texto, parse_mode: 'HTML', disable_web_page_preview: true }),
  }).catch(() => {});
}
async function correo({ to, subject, html }) {
  if (!RESEND) return false;
  const r = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { Authorization: `Bearer ${RESEND}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ from: FROM, to: [to], cc: [CAPA], reply_to: CAPA, subject, html }),
  });
  return r.ok;
}

// Hoy en México, para que el corte no se adelante ni se atrase un día por UTC.
function hoyMX() {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Mexico_City', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
}
function diasHasta(fecha, hoy) {
  return Math.round((new Date(fecha + 'T00:00:00Z') - new Date(hoy + 'T00:00:00Z')) / 86400000);
}
function fmt(f) {
  if (!f) return '';
  const MES = ['enero','febrero','marzo','abril','mayo','junio','julio','agosto','septiembre','octubre','noviembre','diciembre'];
  const [a, m, d] = String(f).slice(0, 10).split('-');
  return `${Number(d)} de ${MES[Number(m) - 1]} de ${a}`;
}

function marco(titulo, cuerpo) {
  return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f4f6f8;">
  <tr><td align="center" style="padding:24px 12px;">
  <table role="presentation" width="700" cellpadding="0" cellspacing="0" style="width:700px;max-width:700px;font-family:Arial,Helvetica,sans-serif;">
  <tr><td style="text-align:left;color:#111827;">
    <div style="background:#0d2b45;color:#fff;padding:20px 24px;border-radius:10px 10px 0 0;">
      <div style="font-size:12px;letter-spacing:.08em;text-transform:uppercase;opacity:.8;">Academia Innovaci</div>
      <div style="font-size:21px;font-weight:700;margin-top:4px;">${titulo}</div>
    </div>
    <div style="border:1px solid #e5e7eb;border-top:none;padding:22px 24px;border-radius:0 0 10px 10px;font-size:14px;line-height:1.6;">
      ${cuerpo}
      <p style="font-size:13px;color:#374151;margin:16px 0 0;">Cualquier duda, responde a este correo y con gusto te ayudamos.</p>
      <p style="font-size:13px;color:#374151;margin:14px 0 0;">Un abrazo,<br><b>Academia Innovaci</b></p>
    </div>
  </td></tr></table></td></tr></table>`;
}

// Dias habiles: lunes a viernes, sin los descansos obligatorios de ley (LFT art. 74).
export function esLaboral(f) {
  const [y, m, d] = f.split('-').map(Number), w = new Date(f + 'T12:00:00Z').getUTCDay();
  if (w === 0 || w === 6 || ['01-01', '05-01', '09-16', '12-25'].includes(f.slice(5))) return false;
  const lunesN = (mes, n) => 1 + ((8 - new Date(Date.UTC(y, mes - 1, 1)).getUTCDay()) % 7) + (n - 1) * 7;
  return !((m === 2 && d === lunesN(2, 1)) || (m === 3 && d === lunesN(3, 3)) || (m === 11 && d === lunesN(11, 3)));
}
const hoyLaboral = () => esLaboral(new Date(Date.now() - 6 * 3600000).toISOString().slice(0, 10));

export default async function handler(req, res) {
  try {
    const secreto = process.env.CRON_SECRET || process.env.SYNC_SECRET;
    if (secreto) {
      const auth = req.headers['authorization'] || '';
      if (auth !== `Bearer ${secreto}` && req.query?.secret !== secreto) return res.status(401).json({ ok: false, error: 'No autorizado' });
    }
    if (!SKEY) return res.status(200).json({ ok: false, error: 'Falta SUPABASE_SERVICE_ROLE_KEY' });
    const dryRun = req.query?.dryRun === '1';
    const hoy = hoyMX();
    const salida = { hoy, avisos_alumno: 0, avisos_socio: 0, cortaria_cursos: [], cortaria_socios: [] };

    // ---------- A) Cursos con acceso de 1 año ----------
    const hasta = new Date(Date.now() + 31 * 86400000).toISOString().slice(0, 10);
    const inscs = await sbGet(
      'academia_inscripciones?acceso_contenido_hasta=not.is.null&acceso_revocado_at=is.null'
      + `&acceso_contenido_hasta=lte.${hasta}`
      + '&select=id,folio,acceso_contenido_hasta,odoo_inscrito_at,'
      + 'participante:participante_id(nombre,mail),generacion:generacion_id(clave,curso:curso_id(nombre)),'
      + 'avisos:academia_notificaciones_envios(tipo)'
      + '&order=acceso_contenido_hasta.asc&limit=400');

    const porVencer = [];
    for (const i of inscs) {
      const d = diasHasta(i.acceso_contenido_hasta, hoy);
      const nombre = i.participante?.nombre || '';
      const mail = i.participante?.mail || '';
      const curso = i.generacion?.curso?.nombre || i.generacion?.clave || 'tu curso';
      if (d >= 0) porVencer.push({ d, nombre, curso, folio: i.folio, hasta: i.acceso_contenido_hasta });

      // Aviso al alumno en D-30 y D-7, una sola vez cada uno.
      if (AVISOS_ALUMNO.includes(d) && mail) {
        const tipo = `vence_acceso_${d}`;
        if ((i.avisos || []).some((a) => a.tipo === tipo)) continue;
        const html = marco('Tu acceso está por cerrarse', `
          <p style="margin:0 0 12px;">Hola ${esc((nombre || '').split(/\s+/)[0] || '')}, tu acceso a las grabaciones de <b>${esc(curso)}</b> se cierra el <b>${esc(fmt(i.acceso_contenido_hasta))}</b>${d === 30 ? ' — en un mes' : ' — en una semana'}.</p>
          <p style="margin:0 0 12px;">Si te quedó algún tema pendiente de repasar, éste es buen momento. Entra a la Academia con tu usuario de siempre:</p>
          <p style="margin:0 0 12px;"><a href="${esc(ACADEMIA_URL)}/web/login" style="display:inline-block;background:#0f8b8d;color:#fff;padding:9px 18px;border-radius:6px;text-decoration:none;font-weight:700;font-size:13px;">Entrar a la Academia</a></p>
          <p style="margin:0;color:#374151;font-size:13px;">Si quieres conservar el acceso o te interesa la edición nueva del curso, respóndenos y te decimos opciones.</p>`);
        if (!dryRun) {
          const ok = await correo({ to: mail, subject: `Tu acceso a ${curso} se cierra el ${fmt(i.acceso_contenido_hasta)}`, html });
          if (ok) { await sbPost('academia_notificaciones_envios', { inscripcion_id: i.id, tipo, enviada_en: new Date().toISOString() }); salida.avisos_alumno++; }
        } else salida.avisos_alumno++;
      }
    }

    // Simulacro del corte: vencidos hace más de GRACIA_DIAS y todavía en Nodo.
    const vencidas = await sbGet(
      'academia_inscripciones?acceso_contenido_hasta=not.is.null&acceso_revocado_at=is.null'
      + `&acceso_contenido_hasta=lt.${hoy}&odoo_inscrito_at=not.is.null`
      + '&select=id,folio,acceso_contenido_hasta,participante:participante_id(nombre,mail),generacion:generacion_id(clave)'
      + '&order=acceso_contenido_hasta.asc&limit=200');
    salida.cortaria_cursos = vencidas
      .filter((x) => diasHasta(x.acceso_contenido_hasta, hoy) <= -GRACIA_DIAS)
      .map((x) => ({ folio: x.folio, alumno: x.participante?.nombre, generacion: x.generacion?.clave, vencio: x.acceso_contenido_hasta }));

    // ---------- B) Membresías de Círculo ----------
    const socios = await sbGet('circulo_membresias?estado=eq.activa&fecha_vencimiento=not.is.null&select=id,nombre,email,plan,numero_miembro,fecha_vencimiento&limit=300');
    for (const m of socios) {
      const d = diasHasta(m.fecha_vencimiento, hoy);
      if (AVISOS_SOCIO.includes(d) && m.email) {
        const html = marco('Tu membresía del Círculo está por vencer', `
          <p style="margin:0 0 12px;">Hola ${esc((m.nombre || '').split(/\s+/)[0] || '')}, tu membresía del <b>Círculo Innovaci</b> vence el <b>${esc(fmt(m.fecha_vencimiento))}</b>${d === 7 ? ' — en una semana' : d === 15 ? ' — en dos semanas' : ' — en un mes'}.</p>
          <p style="margin:0 0 12px;">Al vencer dejarías de tener acceso a los cursos incluidos en tu plan y a tus beneficios de socio. Si ya renovaste tu suscripción, no tienes que hacer nada: nosotros lo registramos.</p>
          <p style="margin:0;color:#374151;font-size:13px;">¿La quieres renovar o tienes dudas? Responde a este correo y tu asesor te contacta.</p>`);
        if (!dryRun) { if (await correo({ to: m.email, subject: 'Tu membresía del Círculo Innovaci vence pronto', html })) salida.avisos_socio++; }
        else salida.avisos_socio++;
      }
      if (d <= -GRACIA_DIAS) {
        salida.cortaria_socios.push({ socio: m.nombre, numero: m.numero_miembro, plan: m.plan, vencio: m.fecha_vencimiento, dias: -d });
      }
    }

    // ---------- Digest + simulacro a Capacitación ----------
    const prox = porVencer.filter((x) => x.d <= 30);
    const partes = [];
    if (prox.length) {
      partes.push(`\n\n<b>⏳ Accesos que se cierran en 30 días (${prox.length})</b>\n`
        + prox.slice(0, 15).map((x) => `• <b>${esc(x.nombre)}</b> — ${esc(x.curso)}\n   cierra ${esc(fmt(x.hasta))} (en ${x.d} d)`).join('\n')
        + (prox.length > 15 ? `\n   …y ${prox.length - 15} más` : ''));
    }
    if (salida.cortaria_cursos.length || salida.cortaria_socios.length) {
      partes.push(`\n\n<b>🧪 SIMULACRO — hoy se cortaría (nadie pierde nada todavía)</b>`
        + (salida.cortaria_cursos.length ? `\n<b>Cursos (${salida.cortaria_cursos.length})</b>\n` + salida.cortaria_cursos.slice(0, 12).map((x) => `• ${esc(x.alumno)} — ${esc(x.generacion)} · venció ${esc(fmt(x.vencio))}`).join('\n') : '')
        + (salida.cortaria_socios.length ? `\n<b>Socios (${salida.cortaria_socios.length})</b>\n` + salida.cortaria_socios.slice(0, 12).map((x) => `• ${esc(x.socio)} (${esc(x.numero || '—')}) · venció ${esc(fmt(x.vencio))}, hace ${x.dias} d`).join('\n') : '')
        + `\n\nRevisa que la lista tenga sentido. El corte automático NO está activado.`);
    }
    if (partes.length && !dryRun && hoyLaboral()) await telegram('🎓 <b>Vencimiento de accesos</b>' + partes.join(''));

    return res.status(200).json({ ok: true, dryRun, ...salida, telegram: dryRun ? ('🎓 Vencimiento de accesos' + partes.join('')) : partes.length > 0 });
  } catch (e) {
    return res.status(500).json({ ok: false, error: String((e && e.message) || e) });
  }
}
