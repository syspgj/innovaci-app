// api/cron/academia-recordatorio-clase.js
//
// Jp, 2026-12-09 — recordatorio de la clase EN VIVO del día.
// Se manda DOS veces por sesión: 3 horas antes y 1 hora antes del inicio
// (si la sesión es a las 10:00 → 7:00 y 9:00, horario de la Ciudad de México).
// El correo lleva la hora en grande, el botón para entrar al grupo de WhatsApp
// —que es por donde se reparte el enlace de Zoom— y el enlace directo de la
// sesión si la generación lo tiene cargado.
//
// Cada envío queda registrado en academia_notificaciones_envios con un tipo que
// incluye la fecha de la sesión (clase_t3_2026-12-09), así que un alumno nunca
// recibe dos veces el mismo aviso aunque el cron corra de más.
//
// Entrada de vercel.json (cada media hora; la ventana de envío es de 35 min):
//   { "path": "/api/cron/academia-recordatorio-clase", "schedule": "0,30 * * * *" }
//
// Envío A MANO (para una sesión concreta, ignorando la ventana de horas):
//   POST /api/cron/academia-recordatorio-clase  { "generacion": "<id o clave>" }
//   con Authorization: Bearer <sesión del usuario>  — es lo que usa el botón
//   "📣 Recordar la sesión de hoy" de Academia.
//   También sirve GET ...?generacion=COI-TCA-2026&secret=<CRON_SECRET>
//
// Env: CRON_SECRET, SUPABASE_SERVICE_ROLE_KEY, RESEND_API_KEY,
//      ACADEMIA_BIENVENIDA_FROM, CAPACITACION_EMAIL, ACADEMIA_PUBLICA_URL.
// Prueba: GET /api/cron/academia-recordatorio-clase?dryRun=1&secret=...

export const config = { maxDuration: 60 };

const SURL = 'https://ydwouspzneacxfixlmmv.supabase.co';
const SKEY = process.env.SUPABASE_SERVICE_ROLE_KEY;
const RESEND = process.env.RESEND_API_KEY;
const FROM = process.env.ACADEMIA_BIENVENIDA_FROM || 'Academia Innovaci <academia@os.innovaci.com.mx>';
const CAPA = process.env.CAPACITACION_EMAIL || 'capacitacion@innovaci.com.mx';
const GUIA_ZOOM = 'https://drive.google.com/file/d/1E5JKRbg-ZkQYC-GAT4VK66G2I10MIm3_/view';

const VENTANA_MIN = 35;            // el cron corre cada 30 min; 35 da margen
const ANTES = [[180, 't3'], [60, 't1']];

const esc = (t) => String(t == null ? '' : t).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const H = () => ({ apikey: SKEY, Authorization: `Bearer ${SKEY}`, 'Content-Type': 'application/json' });
const urlOk = (u) => /^https?:\/\/\S+$/i.test(String(u || '').trim());

async function sbGet(path) {
  const r = await fetch(`${SURL}/rest/v1/${path}`, { headers: H() });
  if (!r.ok) throw new Error(`Supabase ${r.status}: ${(await r.text()).slice(0, 300)}`);
  return r.json();
}
async function sbPost(tabla, body) {
  await fetch(`${SURL}/rest/v1/${tabla}`, { method: 'POST', headers: { ...H(), Prefer: 'return=minimal' }, body: JSON.stringify(body) }).catch(() => {});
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
// Quién llama: el cron (clave) o una persona desde la app (sesión de Supabase).
function esInterno(req) {
  const secretos = [process.env.CRON_SECRET, process.env.SYNC_SECRET].filter(Boolean);
  if (!secretos.length) return false;
  const auth = req.headers.authorization || '';
  const t = auth.startsWith('Bearer ') ? auth.slice(7) : '';
  const q = String(req.query?.secret || '');
  return secretos.includes(t) || secretos.includes(q) || secretos.includes(q.replace(/ /g, '+'));
}
async function usuarioDeSesion(req) {
  const auth = req.headers.authorization || '';
  const token = auth.startsWith('Bearer ') ? auth.slice(7) : '';
  if (!token) return null;
  const r = await fetch(`${SURL}/auth/v1/user`, { headers: { Authorization: `Bearer ${token}`, apikey: SKEY } });
  return r.ok ? r.json() : null;
}

const MES = ['enero', 'febrero', 'marzo', 'abril', 'mayo', 'junio', 'julio', 'agosto', 'septiembre', 'octubre', 'noviembre', 'diciembre'];
const DIA = ['domingo', 'lunes', 'martes', 'miércoles', 'jueves', 'viernes', 'sábado'];
function hoyMX() {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Mexico_City', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
}
function minutosMX() {
  const [h, m] = new Intl.DateTimeFormat('en-GB', { timeZone: 'America/Mexico_City', hour: '2-digit', minute: '2-digit', hour12: false }).format(new Date()).split(':').map(Number);
  return h * 60 + m;
}
function fechaLarga(iso) {
  const [a, m, d] = String(iso).slice(0, 10).split('-').map(Number);
  const dow = new Date(Date.UTC(a, m - 1, d)).getUTCDay();
  return `${DIA[dow].charAt(0).toUpperCase() + DIA[dow].slice(1)} ${d} de ${MES[m - 1]}`;
}
const hhmm = (h) => String(h || '').slice(0, 5);
const aMin = (h) => { const [a, b] = String(h || '').split(':').map(Number); return (a || 0) * 60 + (b || 0); };

function armarHtml({ nombre, curso, hora, fecha, waUrl, zoomUrl, sesion, total }) {
  const quien = esc((nombre || '').replace(/\s+/g, ' ').trim());
  const boton = (h, t, c) => `<a href="${esc(h)}" style="display:inline-block;margin-top:8px;background:${c || '#0f8b8d'};color:#ffffff;padding:11px 22px;border-radius:7px;text-decoration:none;font-weight:700;font-size:14px;">${t}</a>`;
  const aviso = (color, titulo, cuerpo) => `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:0 0 22px;">
    <tr><td style="background:#ffffff;border:1px solid #d9dde2;border-left:4px solid ${color};border-radius:0 8px 8px 0;padding:16px 20px;">
      <div style="font-size:16px;font-weight:700;color:#0d2b45;margin-bottom:5px;">${titulo}</div>
      <div style="font-size:14px;color:#374151;line-height:1.55;">${cuerpo}</div>
    </td></tr></table>`;
  const cuerpo = `
    <p style="margin:0 0 18px;">Hola ${quien}, hoy tienes sesión. Te dejamos todo a la mano para que no te falte nada.</p>
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:0 0 20px;">
      <tr><td style="background:#f1f7f8;border-left:4px solid #0f8b8d;padding:14px 18px;border-radius:0 8px 8px 0;">
        <div style="font-size:11px;font-weight:700;letter-spacing:.08em;text-transform:uppercase;color:#0f8b8d;margin-bottom:4px;">Tu curso</div>
        <div style="font-size:20px;font-weight:700;color:#0d2b45;line-height:1.3;">${esc(curso)}</div>
      </td></tr></table>
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:0 0 22px;">
      <tr><td align="center" style="background:#0d2b45;border-radius:10px;padding:18px 20px;color:#ffffff;">
        <div style="font-size:12px;letter-spacing:.1em;text-transform:uppercase;color:#9fc4d8;">${esc(fecha)}</div>
        <div style="font-size:30px;font-weight:700;margin-top:5px;">${esc(hora)} h</div>
        <div style="font-size:13px;color:#9fc4d8;margin-top:5px;">${total > 1 ? `Sesión ${sesion} de ${total} · ` : ''}horario de la Ciudad de México</div>
      </td></tr></table>
    ${urlOk(waUrl) ? aviso('#25D366', 'El enlace llega por el grupo de WhatsApp',
      `Unos minutos antes de empezar se manda el enlace de Zoom <b>por el grupo del curso</b>. Si todavía no estás dentro, entra ahora — es por donde vas a recibirlo.
       <div>${boton(waUrl, 'Unirme al grupo', '#25D366')}</div>`)
      : aviso('#f59e0b', 'El enlace llega por WhatsApp', 'Unos minutos antes de empezar te mandamos el enlace de Zoom por WhatsApp. Si no lo recibes, respóndenos este correo.')}
    ${urlOk(zoomUrl) ? aviso('#0f8b8d', 'Entrar directo a la sesión', `Si prefieres, este es el enlace de la sesión de hoy.<div>${boton(zoomUrl, 'Entrar a Zoom')}</div>`) : ''}
    <div style="font-size:15px;font-weight:700;color:#0d2b45;margin:0 0 10px;">Antes de conectarte</div>
    <ul style="margin:0 0 4px;padding-left:20px;color:#374151;font-size:14px;line-height:1.7;">
      <li>Entra <b>con tu nombre completo</b>: así se registra tu asistencia y tu constancia sale bien.</li>
      <li>Ten tu sistema abierto para seguir los ejercicios.</li>
      <li>¿Primera vez en Zoom? <a href="${esc(GUIA_ZOOM)}" style="color:#0f8b8d;font-weight:700;">Revisa la guía</a> — te toma dos minutos.</li>
    </ul>`;
  return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background:#eef1f4;margin:0;padding:0;">
  <tr><td align="center" style="padding:20px 12px;">
    <table role="presentation" width="800" cellpadding="0" cellspacing="0" border="0" style="width:800px;max-width:800px;background:#ffffff;border:1px solid #e5e7eb;border-radius:12px;font-family:Arial,Helvetica,sans-serif;color:#111827;">
      <tr><td align="center" style="background:#0d2b45;color:#ffffff;padding:26px 28px;border-radius:12px 12px 0 0;">
        <div style="font-size:12px;letter-spacing:.14em;text-transform:uppercase;color:#9fc4d8;">Academia Innovaci</div>
        <div style="font-size:24px;font-weight:700;margin-top:7px;line-height:1.25;">Hoy es tu clase en vivo</div>
      </td></tr>
      <tr><td style="padding:26px 34px 30px;font-size:14.5px;line-height:1.6;">
        ${cuerpo}
        <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin-top:20px;border-top:1px solid #e5e7eb;">
          <tr><td style="padding-top:16px;">
            <p style="font-size:14px;color:#374151;margin:0;">Cualquier duda, responde a este correo y con gusto te ayudamos.</p>
            <p style="font-size:14px;color:#374151;margin:14px 0 0;">Un abrazo,<br><b style="color:#0d2b45;">Academia Innovaci</b></p>
          </td></tr></table>
      </td></tr>
    </table>
  </td></tr></table>`;
}

export default async function handler(req, res) {
  try {
    const interno = esInterno(req);
    const usuario = interno ? null : await usuarioDeSesion(req);
    if (!interno && !usuario) return res.status(401).json({ ok: false, error: 'No autorizado' });
    if (!SKEY) return res.status(200).json({ ok: false, error: 'Falta SUPABASE_SERVICE_ROLE_KEY' });

    const q = req.query || {};
    const body = (req.body && typeof req.body === 'object') ? req.body : {};
    const dryRun = q.dryRun === '1';
    const manual = String(body.generacion || q.generacion || '').trim();  // id o clave
    const hoy = hoyMX();
    const ahora = minutosMX();

    // Sesiones de HOY
    const ses = await sbGet(`academia_generacion_sesiones?fecha=eq.${hoy}&select=id,generacion_id,fecha,hora_inicio,numero_sesion&order=hora_inicio.asc`);
    const salida = { hoy, ahora_min: ahora, sesiones: ses.length, enviados: 0, detalle: [], errores: [] };
    if (!ses.length && !manual) return res.status(200).json({ ok: true, ...salida, nota: 'Hoy no hay sesiones programadas.' });

    // Generaciones involucradas
    const gids = [...new Set(ses.map((s) => s.generacion_id).filter(Boolean))];
    let objetivo = [];   // [{gen, sesion, tag}]

    if (manual) {
      // Envío a mano: una generación, ahora, sin mirar la ventana de horas.
      const porId = /^[0-9a-f-]{36}$/i.test(manual);
      const gs = await sbGet(`academia_generaciones?${porId ? `id=eq.${manual}` : `clave=eq.${encodeURIComponent(manual)}`}&select=id,clave,whatsapp_grupo_url,zoom_url,curso:curso_id(nombre,modalidad)&limit=1`);
      if (!gs.length) return res.status(200).json({ ok: false, error: 'No encontré esa generación.' });
      const g = gs[0];
      const s = ses.find((x) => x.generacion_id === g.id) || { fecha: hoy, hora_inicio: null, numero_sesion: 1 };
      objetivo.push({ g, s, tag: 'manual', total: ses.filter((x) => x.generacion_id === g.id).length || 1 });
    } else {
      const gens = gids.length ? await sbGet(`academia_generaciones?id=in.(${gids.join(',')})&select=id,clave,whatsapp_grupo_url,zoom_url,curso:curso_id(nombre,modalidad)`) : [];
      const mapaG = {}; gens.forEach((g) => { mapaG[g.id] = g; });
      for (const s of ses) {
        const g = mapaG[s.generacion_id];
        if (!g || (g.curso && g.curso.modalidad && g.curso.modalidad !== 'en_vivo')) continue;
        const inicio = aMin(s.hora_inicio);
        if (!inicio) continue;
        for (const [min, tag] of ANTES) {
          const objetivoMin = inicio - min;
          if (ahora >= objetivoMin && ahora < objetivoMin + VENTANA_MIN) {
            objetivo.push({ g, s, tag, total: ses.filter((x) => x.generacion_id === g.id).length });
          }
        }
      }
    }
    if (!objetivo.length) return res.status(200).json({ ok: true, ...salida, nota: 'Nada que mandar en esta ventana.' });

    for (const o of objetivo) {
      const tipo = `clase_${o.tag}_${o.s.fecha}`;
      const insc = await sbGet(
        `academia_inscripciones?generacion_id=eq.${o.g.id}&acceso_revocado_at=is.null&estatus_final=is.null`
        + '&select=id,participante:participante_id(nombre,mail),avisos:academia_notificaciones_envios(tipo)&limit=400');
      for (const i of insc) {
        const p = i.participante || {};
        const mail = String(p.mail || '').trim();
        if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(mail)) { salida.errores.push(`${p.nombre || i.id}: sin correo válido`); continue; }
        if ((i.avisos || []).some((a) => a.tipo === tipo)) continue;   // ya se le mandó este aviso
        const html = armarHtml({
          nombre: p.nombre, curso: (o.g.curso && o.g.curso.nombre) || o.g.clave,
          hora: hhmm(o.s.hora_inicio) || '—', fecha: fechaLarga(o.s.fecha),
          waUrl: o.g.whatsapp_grupo_url, zoomUrl: o.g.zoom_url,
          sesion: o.s.numero_sesion || 1, total: o.total || 1,
        });
        if (dryRun) { salida.enviados++; salida.detalle.push(`[simulacro] ${p.nombre} · ${tipo}`); continue; }
        const ok = await correo({
          to: mail,
          subject: `Hoy es tu clase · ${(o.g.curso && o.g.curso.nombre) || o.g.clave}${o.s.hora_inicio ? ' · ' + hhmm(o.s.hora_inicio) + ' h' : ''}`,
          html,
        });
        if (ok) { await sbPost('academia_notificaciones_envios', { inscripcion_id: i.id, tipo, enviada_en: new Date().toISOString() }); salida.enviados++; salida.detalle.push(`${p.nombre} · ${tipo}`); }
        else salida.errores.push(`${p.nombre || i.id}: Resend no aceptó el correo`);
      }
    }
    return res.status(200).json({ ok: true, dryRun, manual: manual || null, ...salida });
  } catch (e) {
    return res.status(200).json({ ok: false, error: String((e && e.message) || e) });
  }
}
