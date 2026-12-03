// api/academia-bienvenida-enviar.js
//
// Correo de bienvenida de Academia Innovaci (Jp, 2026-11-14).
// Capacitación pulsa "✉ Enviar bienvenida" en Academia › Resumen › Nuevos asistentes
// y el asistente recibe: pasos para crear su usuario, qué sigue según su nivel
// (Plus/Premium = laboratorio virtual) y enlaces de apoyo.
//   De: Academia Innovaci · Copia: capacitacion@innovaci.com.mx · Responder a: Capacitación
// Registra el envío en academia_notificaciones_envios (tipo 'bienvenida') y en
// academia_inscripciones.atencion.bienvenida_at.
//
// Entrada (POST JSON): { inscripcion_id }  — requiere sesión (Bearer token).
// Variables: SUPABASE_SERVICE_ROLE_KEY, RESEND_API_KEY, ACADEMIA_BIENVENIDA_FROM (opcional),
//            CAPACITACION_EMAIL (opcional), ACADEMIA_PUBLICA_URL (opcional, enlace de registro).

const SURL = process.env.SUPABASE_URL || 'https://ydwouspzneacxfixlmmv.supabase.co';
const SKEY = process.env.SUPABASE_SERVICE_ROLE_KEY;
const RESEND = process.env.RESEND_API_KEY;
const FROM = process.env.ACADEMIA_BIENVENIDA_FROM || 'Academia Innovaci <academia@os.innovaci.com.mx>';
const CAPA = process.env.CAPACITACION_EMAIL || 'capacitacion@innovaci.com.mx';
// Dirección pública de la Academia que ve el asistente. Hoy: academia-innovaci.com;
// cuando se migre al subdominio, basta cambiar ACADEMIA_PUBLICA_URL en Vercel (sin tocar código).
const ACADEMIA_URL = String(process.env.ACADEMIA_PUBLICA_URL || 'https://academia-innovaci.com').replace(/\/+$/, '');

// Enlaces de tutoriales/manuales: Jp los pasará después. Formato: { titulo, url }.
const TUTORIALES = [];

const esc = (t) => String(t == null ? '' : t).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const H = () => ({ apikey: SKEY, Authorization: `Bearer ${SKEY}`, 'Content-Type': 'application/json' });

// Jp, 2026-12-03: hasta hoy este endpoint sólo aceptaba sesión de un usuario
// de la app. Eso bastaba cuando siempre lo disparaba alguien apretando un
// botón, pero el alta automática de la tienda corre sin nadie enfrente: con
// sólo la sesión de usuario, el alumno quedaba inscrito en Nodo y NUNCA
// recibía su correo. Ahora también se acepta el secreto de los procesos
// automáticos (el mismo que ya usa odoo-inscribir), y cuando entra por ahí
// se firma como "sistema" en vez de con el correo de una persona.
async function usuarioDeSesion(req) {
  const auth = req.headers.authorization || '';
  const token = auth.startsWith('Bearer ') ? auth.slice(7) : '';
  if (!token) return null;
  const secretos = [process.env.SYNC_SECRET, process.env.CRON_SECRET].filter(Boolean);
  if (secretos.includes(token)) return { id: null, email: '', sistema: true };
  const r = await fetch(`${SURL}/auth/v1/user`, { headers: { Authorization: `Bearer ${token}`, apikey: SKEY } });
  return r.ok ? r.json() : null;
}
async function sbGet(path) {
  const r = await fetch(`${SURL}/rest/v1/${path}`, { headers: H() });
  if (!r.ok) throw new Error(`Supabase GET ${path} -> ${r.status}: ${await r.text()}`);
  return r.json();
}

const GUIA_LAB = 'https://drive.google.com/file/d/1eye_tCH0W7RRrr9SJNQTTXypOwEQf6tk/view';
const GUIA_ZOOM = 'https://drive.google.com/file/d/1E5JKRbg-ZkQYC-GAT4VK66G2I10MIm3_/view';
const urlOk = (u) => /^https?:\/\/\S+$/i.test(String(u || '').trim());

// Reglas (Jp, 2026-11-14):
//  · Zoom (clases en vivo): solo si la modalidad es en_vivo.
//  · Laboratorio virtual (escritorio remoto): solo nivel plus/premium (esencial no lo incluye).
//  · Grupo de WhatsApp: solo en_vivo (los 24/7 no tienen grupo); con el enlace si la generación lo tiene.
//  · Empresariales: mismo esquema con introducción propia (menciona a la empresa).
// Jp, 2026-12-02 — dos cambios de fondo:
//  1) Se elimina el paso "Crea tu usuario en la Academia". Ya no aplica:
//     nosotros le creamos la cuenta antes de mandar este correo. En su lugar
//     va el párrafo que corresponda a SU caso real, que el sistema ya conoce
//     para cuando manda este correo:
//       sin_cuenta  -> le creamos el usuario y ya le mandamos su contraseña
//       nunca_entro -> tenía usuario sin estrenar; le generamos contraseña
//       activa      -> entra con la suya; no le llega ninguna contraseña
//     Antes decía "si es tu primera vez... si ya tienes acceso...", que deja
//     al alumno decidir cuál le toca y además no cubre el caso de en medio.
//  2) Se agrega el calendario de sesiones. Estaba en la base
//     (academia_generacion_sesiones) y el correo nunca lo leía, así que el
//     alumno no sabía ni el día ni la hora de su propio curso.
function fmtFechaLarga(f) {
  if (!f) return '';
  const MES = ['enero','febrero','marzo','abril','mayo','junio','julio','agosto','septiembre','octubre','noviembre','diciembre'];
  const DIA = ['domingo','lunes','martes','miércoles','jueves','viernes','sábado'];
  const d = new Date(f + 'T12:00:00Z');
  if (isNaN(d)) return String(f);
  return `${DIA[d.getUTCDay()]} ${d.getUTCDate()} de ${MES[d.getUTCMonth()]}`;
}
function fmtHora(h) {
  if (!h) return '';
  const [H, M] = String(h).split(':');
  const n = Number(H);
  if (!Number.isFinite(n)) return String(h);
  const ampm = n >= 12 ? 'p.m.' : 'a.m.';
  const h12 = n % 12 === 0 ? 12 : n % 12;
  return `${h12}:${M || '00'} ${ampm}`;
}
function armarHtml({ nombre, curso, nivel, modalidad, tipo, empresa, waUrl, zoomUrl, caso, correoAcceso, sesiones }) {
  const primero = esc((nombre || '').trim().split(/\s+/)[0] || '');
  const enVivo = modalidad === 'en_vivo';
  const conLab = nivel && nivel !== 'esencial';
  const empresarial = tipo === 'empresarial';
  const boton = (href, txt) => `<a href="${esc(href)}" style="display:inline-block;margin-top:6px;background:#0f8b8d;color:#fff;padding:7px 14px;border-radius:6px;text-decoration:none;font-weight:700;font-size:12px;">${txt}</a>`;
  const pasos = [];
  const usuarioTxt = correoAcceso ? `<b>${esc(correoAcceso)}</b>` : 'tu correo';
  const ligaEntrar = boton(`${ACADEMIA_URL}/web/login`, 'Entrar a la Academia');
  let accesoTxt;
  if (caso === 'sin_cuenta') {
    accesoTxt = `Tu curso <b>ya está asignado</b> y te creamos tu usuario: ${usuarioTxt}. En otro correo, con el asunto <b>"Tus datos de acceso a Academia Innovaci"</b>, te mandamos una contraseña temporal. Cámbiala al entrar y consérvala para tus próximos cursos.<br>${ligaEntrar}`;
  } else if (caso === 'nunca_entro') {
    accesoTxt = `Tu curso <b>ya está asignado</b> a tu usuario ${usuarioTxt}. Como todavía no lo habías estrenado, en otro correo te mandamos una contraseña temporal. Cámbiala al entrar y consérvala.<br>${ligaEntrar}`;
  } else if (caso === 'activa') {
    accesoTxt = `Tu curso <b>ya está asignado</b> a la cuenta que ya tienes con nosotros: ${usuarioTxt}. Entra con tu contraseña de siempre — no te llegará ninguna contraseña nueva. Si no la recuerdas, usa "¿Olvidaste tu contraseña?" en la Academia o respóndenos y te la restablecemos.<br>${ligaEntrar}`;
  } else {
    // Sin caso (llamadas viejas): se queda en un texto que no promete nada.
    accesoTxt = `Tu curso <b>ya está asignado</b> en la Academia, a nombre de ${usuarioTxt}. Si es tu primera vez con nosotros, te llegará aparte un correo con tu contraseña temporal; si ya tienes cuenta, entra con la tuya.<br>${ligaEntrar}`;
  }
  pasos.push(['Entra a la Academia', accesoTxt]);

  // Calendario de sesiones (sólo en vivo y sólo si la generación las tiene cargadas).
  if (enVivo && Array.isArray(sesiones) && sesiones.length) {
    const filasSes = sesiones
      .slice()
      .sort((a, b) => (a.numero_sesion || 0) - (b.numero_sesion || 0))
      .map((x) => {
        const hora = x.hora_inicio ? `${fmtHora(x.hora_inicio)}${x.hora_fin ? ' a ' + fmtHora(x.hora_fin) : ''}` : 'horario por confirmar';
        return `<li style="margin-bottom:3px;">Sesión ${esc(x.numero_sesion || '')}: <b>${esc(fmtFechaLarga(x.fecha))}</b>${x.fecha ? ' · ' : ''}${esc(hora)}</li>`;
      })
      .join('');
    pasos.push(['Las fechas de tu curso', `Apúntalas en tu agenda:<ul style="margin:6px 0 0;padding-left:18px;font-size:13px;color:#374151;">${filasSes}</ul>`]);
  }
  if (enVivo) pasos.push(['Tus clases en vivo por Zoom', `Tus sesiones se imparten en vivo por Zoom. <b>El enlace de cada sesión se comparte en el grupo de WhatsApp de tu curso</b>, así que asegúrate de unirte. Antes de tu primera clase, revisa esta guía para conectarte sin problemas (recuerda entrar con tu nombre completo para registrar tu asistencia).<br>${boton(GUIA_ZOOM, 'Guía de acceso a Zoom')}${urlOk(zoomUrl) ? ' ' + boton(zoomUrl, 'Enlace de la sesión') : ''}`]);
  if (conLab) pasos.push(['Acceso al laboratorio virtual', `Tu curso incluye laboratorio virtual para practicar. En breve te haremos llegar tus datos de acceso por este medio y por WhatsApp. Mientras tanto, conoce cómo conectarte al escritorio remoto:<br>${boton(GUIA_LAB, 'Guía del escritorio remoto')}`]);
  if (enVivo) pasos.push(['Grupo de WhatsApp de tu curso', urlOk(waUrl) ? `Únete al grupo de tu curso para avisos, enlaces y dudas:<br>${boton(waUrl, 'Unirme al grupo de WhatsApp')}` : 'Te agregaremos al grupo de WhatsApp de tu curso para avisos y dudas.']);
  const fila = (n, t, c) => `<tr><td style="vertical-align:top;padding:0 12px 16px 0;"><div style="width:28px;height:28px;border-radius:50%;background:#0f8b8d;color:#fff;font-weight:700;font-size:14px;line-height:28px;text-align:center;">${n}</div></td><td style="padding:0 0 16px;"><div style="font-weight:700;font-size:14px;color:#0d2b45;margin-bottom:3px;">${t}</div><div style="font-size:13px;color:#374151;line-height:1.5;">${c}</div></td></tr>`;
  const intro = empresarial
    ? `Nos da mucho gusto darte la bienvenida${empresa ? `: <b>${esc(empresa)}</b> ha contratado este curso de capacitación para ti y tu equipo` : ': tu empresa ha contratado este curso de capacitación para ti'}. Gracias por confiar en Grupo Innovaci.`
    : 'Nos da mucho gusto que hayas dado este paso. Gracias por confiar en nosotros para tu capacitación; te felicitamos por la decisión.';
  const tut = TUTORIALES.length
    ? `<p style="font-size:13px;color:#374151;margin:6px 0 4px;">Mientras tanto, estos recursos te ayudarán a ir avanzando:</p><ul style="font-size:13px;color:#374151;margin:0 0 14px;padding-left:18px;">${TUTORIALES.map((t) => `<li><a href="${esc(t.url)}" style="color:#0f8b8d;">${esc(t.titulo)}</a></li>`).join('')}</ul>`
    : '';
  // Jp, 2026-12-02: el wrapper era un <div style="max-width:600px;margin:0 auto">
  // y varios clientes —Outlook de escritorio entre ellos— ignoran max-width y
  // margin:auto en un <div> suelto, así que el correo se estiraba a todo el
  // ancho del panel de lectura. Se usa el mismo patrón de <table> que ya se
  // adoptó el 22/10 en circulo-bienvenida-correo.js: tabla exterior al 100%
  // con align="center", tabla interior de ancho fijo. 700px en vez de 800:
  // arriba de ~700 la línea se vuelve larga para leer, y en una pantalla
  // chica la tabla se encoge igual.
  return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f4f6f8;">
  <tr><td align="center" style="padding:24px 12px;">
  <table role="presentation" width="700" cellpadding="0" cellspacing="0" style="width:700px;max-width:700px;font-family:Arial,Helvetica,sans-serif;">
  <tr><td style="font-family:Arial,Helvetica,sans-serif;color:#111827;text-align:left;">
  <div>
    <div style="background:#0d2b45;color:#fff;padding:20px 24px;border-radius:10px 10px 0 0;">
      <div style="font-size:12px;letter-spacing:.08em;text-transform:uppercase;opacity:.8;">Academia Innovaci</div>
      <div style="font-size:21px;font-weight:700;margin-top:4px;">¡Bienvenido${primero ? ', ' + primero : ''}!</div>
    </div>
    <div style="border:1px solid #e5e7eb;border-top:none;padding:22px 24px;border-radius:0 0 10px 10px;">
      <p style="font-size:14px;line-height:1.55;margin:0 0 12px;">${intro}</p>
      ${curso ? `<p style="font-size:14px;margin:0 0 16px;"><b>Tu curso:</b> ${esc(curso)}</p>` : ''}
      <p style="font-size:14px;font-weight:700;color:#0d2b45;margin:0 0 12px;">Estos son los siguientes pasos para disfrutar tu curso:</p>
      <table style="border-collapse:collapse;width:100%;">${pasos.map((x, k) => fila(k + 1, x[0], x[1])).join('')}</table>
      ${tut}
      <p style="font-size:13px;color:#374151;margin:8px 0 0;">Cualquier duda, responde a este correo y con gusto te ayudamos.</p>
      <p style="font-size:13px;color:#374151;margin:14px 0 0;">Un abrazo,<br><b>Academia Innovaci</b></p>
    </div></div>
  </td></tr></table>
  </td></tr></table>`;
}

export default async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ ok: false, error: 'Método no permitido' });
  try {
    if (!SKEY) return res.status(200).json({ ok: false, error: 'Falta SUPABASE_SERVICE_ROLE_KEY' });
    if (!RESEND) return res.status(200).json({ ok: false, error: 'Falta RESEND_API_KEY' });
    const u = await usuarioDeSesion(req);
    if (!u) return res.status(401).json({ ok: false, error: 'Sesión no válida' });
    const body = req.body && typeof req.body === 'object' ? req.body : JSON.parse(req.body || '{}');
    const id = String(body.inscripcion_id || '');
    if (!/^[0-9a-f-]{36}$/i.test(id)) return res.status(400).json({ ok: false, error: 'Falta inscripcion_id' });

    const insc = (await sbGet(`academia_inscripciones?id=eq.${id}&select=id,nivel_acceso,atencion,participante:participante_id(nombre,mail),generacion:generacion_id(cliente_nombre,whatsapp_grupo_url,zoom_url,curso:curso_id(nombre,modalidad,tipo),sesiones:academia_generacion_sesiones(numero_sesion,fecha,hora_inicio,hora_fin))`))[0];
    if (!insc) return res.status(200).json({ ok: false, error: 'No se encontró la inscripción' });
    const mail = String((insc.participante && insc.participante.mail) || '').trim();
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(mail)) return res.status(200).json({ ok: false, error: 'El asistente no tiene un correo válido en la App' });

    const nombre = (insc.participante && insc.participante.nombre) || '';
    const curso = insc.generacion && insc.generacion.curso && insc.generacion.curso.nombre;
    const gen = insc.generacion || {};
    // 'caso' lo manda quien orquesta (ya llamó a odoo-acceso-alumno y sabe si
    // hubo contraseña nueva). Si no viene, el correo usa el texto neutro.
    const caso = ['sin_cuenta', 'nunca_entro', 'activa'].includes(body.caso) ? body.caso : null;
    const html = armarHtml({
      nombre, curso, nivel: insc.nivel_acceso,
      modalidad: gen.curso && gen.curso.modalidad,
      tipo: gen.curso && gen.curso.tipo,
      empresa: gen.cliente_nombre,
      waUrl: gen.whatsapp_grupo_url, zoomUrl: gen.zoom_url,
      caso, correoAcceso: mail, sesiones: gen.sesiones,
    });
    const r = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: `Bearer ${RESEND}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ from: FROM, to: [mail], cc: [CAPA], reply_to: CAPA, subject: '¡Bienvenido a Academia Innovaci! Tus siguientes pasos', html }),
    });
    const rb = await r.json().catch(() => ({}));
    if (!r.ok) return res.status(200).json({ ok: false, error: 'Resend: ' + (rb.message || r.status) });

    const ahora = new Date().toISOString();
    const quien = u.sistema ? 'sistema (compra en la tienda)' : String(u.email || '');
    const quienId = u.id || null;
    await fetch(`${SURL}/rest/v1/academia_inscripciones?id=eq.${id}`, {
      method: 'PATCH', headers: { ...H(), Prefer: 'return=minimal' },
      body: JSON.stringify({ atencion: { ...(insc.atencion || {}), bienvenida_at: ahora, bienvenida_por: quien } }),
    }).catch(() => {});
    await fetch(`${SURL}/rest/v1/academia_notificaciones_envios`, {
      method: 'POST', headers: { ...H(), Prefer: 'return=minimal' },
      body: JSON.stringify({ inscripcion_id: id, tipo: 'bienvenida', enviada_en: ahora, enviada_por: quienId }),
    }).catch(() => {});
    return res.status(200).json({ ok: true, enviado_a: mail, bienvenida_at: ahora });
  } catch (e) {
    return res.status(200).json({ ok: false, error: String((e && e.message) || e) });
  }
}
