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
// Dominio propio de la app: el de Vercel está detrás del SSO y no responde.
const baseUrl = () => String(process.env.APP_BASE_URL || 'https://os.innovaci.com.mx').replace(/\/+$/, '');

// Enlaces de tutoriales/manuales: Jp los pasará después. Formato: { titulo, url }.
const TUTORIALES = [];

const esc = (t) => String(t == null ? '' : t).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const H = () => ({ apikey: SKEY, Authorization: `Bearer ${SKEY}`, 'Content-Type': 'application/json' });

// Jp, 2026-12-09: además de la sesión de un usuario (el botón de Capacitación),
// este endpoint lo llaman procesos internos —el cron que inscribe en Nodo y el
// de Shopify— con la clave de cron. Antes los rechazaba con "Sesión no válida",
// que es la razón por la que la bienvenida NUNCA salía sola.
function esLlamadaInterna(req) {
  const secretos = [process.env.CRON_SECRET, process.env.SYNC_SECRET].filter(Boolean);
  if (!secretos.length) return false;
  const auth = req.headers.authorization || '';
  const t = auth.startsWith('Bearer ') ? auth.slice(7) : '';
  return !!t && secretos.includes(t);
}
async function usuarioDeSesion(req) {
  const auth = req.headers.authorization || '';
  const token = auth.startsWith('Bearer ') ? auth.slice(7) : '';
  if (!token) return null;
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
function armarHtml({ caso, mail, nombre, curso, nivel, modalidad, tipo, empresa, waUrl, zoomUrl }) {
  // Jp, 2026-12-09: el nombre va COMPLETO. Antes se cortaba al primer token y a
  // "C. MARIA CIRILA PEREZ PEREZ" le decía "¡Bienvenido, C.!" — el tratamiento
  // (C., Lic., Ing.) se comía el saludo entero.
  const quien = esc((nombre || '').replace(/\s+/g, ' ').trim());
  const enVivo = modalidad === 'en_vivo';
  const conLab = nivel && nivel !== 'esencial';
  const empresarial = tipo === 'empresarial';
  const boton = (href, txt, color) => `<a href="${esc(href)}" style="display:inline-block;margin-top:8px;background:${color || '#0f8b8d'};color:#ffffff;padding:9px 18px;border-radius:6px;text-decoration:none;font-weight:700;font-size:13px;">${txt}</a>`;

  // ── Pasos ────────────────────────────────────────────────────────────────
  // Jp, 2026-12-09: ya NO se le pide al alumno que cree su usuario. Nosotros se
  // lo creamos y le llega su contraseña temporal en el correo siguiente.
  const pasos = [];
  // Jp, 2026-12-23 (DULCE MARIA CAMPOS, JOAO LEON): los casos existían desde el
  // 2 de diciembre y se perdieron al rehacer el correo el día 9; desde entonces a
  // quien ya tenía cuenta se le prometía una contraseña que nunca llegaba.
  const usuario = mail ? `Tu usuario es <b>${esc(mail)}</b>. ` : '';
  const entrar = `<br>${boton(ACADEMIA_URL + '/web/login', 'Entrar a la Academia')}`;
  const contenido = 'Ahí consultas la grabación y el material del curso que adquiriste.';
  const ayuda = '<br><span style="color:#6b7280;">¿No recuerdas tu contraseña? Responde a este correo y te ayudamos.</span>';
  const ACCESO = {
    activa: `Tu curso ya está en la cuenta que ya tienes. <b>Entra con tu mismo usuario y tu misma contraseña.</b> ${usuario}${contenido}${entrar}${ayuda}`,
    ya_enviado: `Tu curso ya está en tu cuenta. ${usuario}<b>Entra con la contraseña que te enviamos en otro correo</b>, o con la tuya si ya la cambiaste. ${contenido}${entrar}${ayuda}`,
    nueva: `En breve vas a recibir <b>otro correo con tu usuario y tu contraseña temporal</b> para entrar a Academia Innovaci. ${contenido}`
      + `<br><span style="color:#6b7280;">No tienes que registrarte: nosotros te damos de alta.</span>`,
    neutro: `${usuario}Si es tu primera vez, en breve te llega <b>otro correo con tu contraseña temporal</b>. Si ya tenías cuenta, <b>entra con tu misma contraseña</b>. ${contenido}${ayuda}`,
  };
  ACCESO.sin_estrenar = ACCESO.nueva;
  pasos.push(['Tu acceso a la Academia', ACCESO[caso] || ACCESO.neutro]);
  if (enVivo) pasos.push(['Tus clases en vivo por Zoom',
    `Tus sesiones se imparten en vivo por Zoom. El enlace de cada sesión se manda por el grupo de WhatsApp. `
    + `Antes de tu primera clase revisa esta guía para conectarte sin problemas — entra con tu nombre completo para que quede tu asistencia.`
    + `<br>${boton(GUIA_ZOOM, 'Guía de acceso a Zoom')}${urlOk(zoomUrl) ? ' ' + boton(zoomUrl, 'Enlace de la sesión') : ''}`]);
  if (conLab) pasos.push(['Acceso al laboratorio virtual',
    `Tu curso incluye laboratorio virtual para practicar. En breve te hacemos llegar tus datos de acceso por este medio y por WhatsApp. `
    + `Mientras tanto, conoce cómo conectarte al escritorio remoto:`
    + `<br>${boton(GUIA_LAB, 'Guía del escritorio remoto')}`]);

  const fila = (n, t, c) => `<tr>`
    + `<td width="38" style="vertical-align:top;padding:0 12px 18px 0;"><div style="width:26px;height:26px;border-radius:50%;background:#0f8b8d;color:#ffffff;font-weight:700;font-size:13px;line-height:26px;text-align:center;font-family:Arial,Helvetica,sans-serif;">${n}</div></td>`
    + `<td style="padding:0 0 18px;"><div style="font-weight:700;font-size:15px;color:#0d2b45;margin-bottom:4px;">${t}</div>`
    + `<div style="font-size:14px;color:#374151;line-height:1.55;">${c}</div></td></tr>`;

  const intro = empresarial
    ? `Nos da mucho gusto darte la bienvenida${empresa ? `: <b>${esc(empresa)}</b> ha contratado este curso de capacitación para ti y tu equipo` : ': tu empresa ha contratado este curso de capacitación para ti'}. Gracias por confiar en Grupo Innovaci.`
    : 'Nos da mucho gusto que hayas dado este paso. Gracias por confiar en nosotros para tu capacitación; te felicitamos por la decisión.';

  const tut = TUTORIALES.length
    ? `<p style="font-size:14px;color:#374151;margin:6px 0 4px;">Mientras tanto, estos recursos te ayudarán a ir avanzando:</p><ul style="font-size:14px;color:#374151;margin:0 0 14px;padding-left:18px;">${TUTORIALES.map((t) => `<li><a href="${esc(t.url)}" style="color:#0f8b8d;">${esc(t.titulo)}</a></li>`).join('')}</ul>`
    : '';

  // ── Bloque del curso: es lo primero que debe saltar a la vista ───────────
  const bloqueCurso = curso
    ? `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:0 0 20px;">
         <tr><td style="background:#f1f7f8;border-left:4px solid #0f8b8d;padding:14px 18px;border-radius:0 8px 8px 0;">
           <div style="font-size:11px;font-weight:700;letter-spacing:.08em;text-transform:uppercase;color:#0f8b8d;margin-bottom:4px;">Tu curso</div>
           <div style="font-size:20px;font-weight:700;color:#0d2b45;line-height:1.3;">${esc(curso)}</div>
         </td></tr></table>`
    : '';

  // ── WhatsApp: sigue siendo lo más importante, pero sin tanto verde ───────
  // Jp, 2026-12-09: "está bien, pero siento que es demasiado verde". El color
  // se queda solo donde hace falta: el borde y el botón.
  const bloqueWa = !enVivo ? '' : (urlOk(waUrl)
    ? `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:0 0 22px;">
         <tr><td style="background:#ffffff;border:1px solid #d9dde2;border-left:4px solid #25D366;border-radius:0 8px 8px 0;padding:16px 20px;">
           <div style="font-size:16px;font-weight:700;color:#0d2b45;margin-bottom:5px;">Primero: únete al grupo de WhatsApp</div>
           <div style="font-size:14px;color:#374151;line-height:1.55;margin-bottom:13px;">
             Por ahí se manda <b>el enlace para entrar a la clase</b>, los avisos y el material.
             Si no estás en el grupo, el día del curso no vas a recibir el enlace.
           </div>
           <a href="${esc(waUrl)}" style="display:inline-block;background:#25D366;color:#ffffff;padding:12px 28px;border-radius:7px;text-decoration:none;font-weight:700;font-size:15px;">Unirme al grupo</a>
           <div style="font-size:12px;color:#6b7280;margin-top:9px;">Te toma 10 segundos. Hazlo antes de seguir leyendo.</div>
         </td></tr></table>`
    : `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:0 0 22px;">
         <tr><td style="background:#ffffff;border:1px solid #d9dde2;border-left:4px solid #f59e0b;border-radius:0 8px 8px 0;padding:16px 20px;">
           <div style="font-size:16px;font-weight:700;color:#0d2b45;margin-bottom:5px;">Grupo de WhatsApp de tu curso</div>
           <div style="font-size:14px;color:#374151;line-height:1.55;">
             Te agregaremos al grupo de tu curso: por ahí se manda <b>el enlace para entrar a la clase</b> y los avisos.
             Si en los próximos días no te llega la invitación, respóndenos este correo con tu número de WhatsApp.
           </div>
         </td></tr></table>`);

  // Outlook de escritorio ignora max-width en un div: por eso el correo se veía
  // de lado a lado. Con una tabla de ancho fijo (800) centrada sí lo respeta.
  return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background:#eef1f4;margin:0;padding:0;">
  <tr><td align="center" style="padding:20px 12px;">
    <table role="presentation" width="800" cellpadding="0" cellspacing="0" border="0" style="width:800px;max-width:800px;background:#ffffff;border:1px solid #e5e7eb;border-radius:12px;font-family:Arial,Helvetica,sans-serif;color:#111827;">
      <tr><td align="center" style="background:#0d2b45;color:#ffffff;padding:26px 28px;border-radius:12px 12px 0 0;">
        <div style="font-size:12px;letter-spacing:.14em;text-transform:uppercase;color:#9fc4d8;">Academia Innovaci</div>
        <div style="font-size:24px;font-weight:700;margin-top:7px;line-height:1.25;">¡Bienvenido${quien ? ', ' + quien : ''}!</div>
      </td></tr>
      <tr><td style="padding:26px 34px 30px;">
        <p style="font-size:14.5px;line-height:1.6;margin:0 0 18px;">${intro}</p>
        ${bloqueCurso}
        ${bloqueWa}
        <div style="font-size:15px;font-weight:700;color:#0d2b45;margin:0 0 14px;">Tus siguientes pasos</div>
        <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">${pasos.map((x, k) => fila(k + 1, x[0], x[1])).join('')}</table>
        ${tut}
        <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin-top:6px;border-top:1px solid #e5e7eb;">
          <tr><td style="padding-top:16px;">
            <p style="font-size:14px;color:#374151;margin:0;">Cualquier duda, responde a este correo y con gusto te ayudamos.</p>
            <p style="font-size:14px;color:#374151;margin:14px 0 0;">Un abrazo,<br><b style="color:#0d2b45;">Academia Innovaci</b></p>
          </td></tr></table>
      </td></tr>
    </table>
  </td></tr></table>`;
}

export const config = { maxDuration: 60 };

export default async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ ok: false, error: 'Método no permitido' });
  try {
    if (!SKEY) return res.status(200).json({ ok: false, error: 'Falta SUPABASE_SERVICE_ROLE_KEY' });
    if (!RESEND) return res.status(200).json({ ok: false, error: 'Falta RESEND_API_KEY' });
    const interno = esLlamadaInterna(req);
    const u = interno ? null : await usuarioDeSesion(req);
    if (!interno && !u) return res.status(401).json({ ok: false, error: 'Sesión no válida' });
    const body = req.body && typeof req.body === 'object' ? req.body : JSON.parse(req.body || '{}');
    const id = String(body.inscripcion_id || '');
    if (!/^[0-9a-f-]{36}$/i.test(id)) return res.status(400).json({ ok: false, error: 'Falta inscripcion_id' });

    const insc = (await sbGet(`academia_inscripciones?id=eq.${id}&select=id,nivel_acceso,atencion,participante:participante_id(nombre,mail),generacion:generacion_id(cliente_nombre,whatsapp_grupo_url,zoom_url,curso:curso_id(nombre,modalidad,tipo))`))[0];
    if (!insc) return res.status(200).json({ ok: false, error: 'No se encontró la inscripción' });
    const mail = String((insc.participante && insc.participante.mail) || '').trim();
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(mail)) return res.status(200).json({ ok: false, error: 'El asistente no tiene un correo válido en la App' });

    const nombre = (insc.participante && insc.participante.nombre) || '';
    const curso = insc.generacion && insc.generacion.curso && insc.generacion.curso.nombre;
    const gen = insc.generacion || {};
    // Se pregunta el caso ANTES de escribir el correo. Si no se puede saber, sale el
    // texto neutro: nunca se promete una contraseña que quizá no llegue.
    let caso = null;
    try {
      const sec = process.env.CRON_SECRET || process.env.SYNC_SECRET;
      if (sec) {
        const rc = await fetch(`${baseUrl()}/api/odoo-acceso-alumno`, {
          method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${sec}` },
          body: JSON.stringify({ inscripcion_id: id, solo_caso: true }),
        });
        const jc = await rc.json().catch(() => ({}));
        if (jc && jc.ok && jc.caso) caso = jc.caso;
      }
    } catch (e) {}
    const html = armarHtml({ caso, mail, nombre, curso, nivel: insc.nivel_acceso, modalidad: gen.curso && gen.curso.modalidad, tipo: gen.curso && gen.curso.tipo, empresa: gen.cliente_nombre, waUrl: gen.whatsapp_grupo_url, zoomUrl: gen.zoom_url });
    const r = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: `Bearer ${RESEND}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ from: FROM, to: [mail], cc: [CAPA], reply_to: CAPA, subject: '¡Bienvenido a Academia Innovaci! Tus siguientes pasos', html }),
    });
    const rb = await r.json().catch(() => ({}));
    if (!r.ok) return res.status(200).json({ ok: false, error: 'Resend: ' + (rb.message || r.status) });

    const ahora = new Date().toISOString();
    const quien = interno ? 'Automático (al quedar inscrito en Nodo)' : String(u.email || '');
    const quienId = interno ? null : (u.id || null);
    await fetch(`${SURL}/rest/v1/academia_inscripciones?id=eq.${id}`, {
      method: 'PATCH', headers: { ...H(), Prefer: 'return=minimal' },
      body: JSON.stringify({ atencion: { ...(insc.atencion || {}), bienvenida_at: ahora, bienvenida_por: quien } }),
    }).catch(() => {});
    await fetch(`${SURL}/rest/v1/academia_notificaciones_envios`, {
      method: 'POST', headers: { ...H(), Prefer: 'return=minimal' },
      body: JSON.stringify({ inscripcion_id: id, tipo: 'bienvenida', enviada_en: ahora, enviada_por: quienId }),
    }).catch(() => {});
    // Jp, 2026-12-09: "en cuanto se manda el correo de bienvenida, el siguiente
    // correo que se tiene que disparar es el de los accesos". Se encadena aquí
    // —no en la app— para que el orden sea el mismo venga del botón o del cron.
    // odoo-acceso-alumno es idempotente: si el alumno ya tiene cuenta activa no
    // manda nada ni le cambia la contraseña.
    let acceso = null;
    try {
      const secreto = process.env.CRON_SECRET || process.env.SYNC_SECRET;
      if (!secreto) acceso = { ok: false, error: 'Falta CRON_SECRET para encadenar el correo de accesos' };
      else {
        const ra = await fetch(`${baseUrl()}/api/odoo-acceso-alumno`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${secreto}` },
          body: JSON.stringify({ inscripcion_id: id }),
        });
        acceso = await ra.json().catch(() => ({ ok: false, error: 'HTTP ' + ra.status }));
      }
    } catch (e) { acceso = { ok: false, error: String((e && e.message) || e) }; }

    // Jp, 2026-12-10 (RAUL MARTINEZ VALLEJO): la bienvenida salió y el correo de
    // accesos no, pero el fallo se perdía en el aire — solo viajaba en la
    // respuesta y nadie lo miraba. Ahora se GUARDA en la inscripción, así que la
    // ficha puede enseñarlo y se puede consultar después qué pasó.
    try {
      const marca = (acceso && (acceso.ok || acceso.ya_activo))
        ? { acceso_cadena_at: ahora, acceso_cadena_error: null, acceso_caso: acceso.caso || (acceso.ya_activo ? 'activa' : null) }
        : { acceso_cadena_at: ahora, acceso_cadena_error: String((acceso && (acceso.error || (acceso.ya_activo ? 'El alumno ya tenía cuenta activa; no se le cambió la contraseña.' : ''))) || 'sin respuesta').slice(0, 400) };
      // Se relee: el correo de accesos acaba de guardar aquí que ya salió, y con la
      // copia de antes se borraba esa marca (y la siguiente compra regeneraba la clave).
      const act = (await sbGet(`academia_inscripciones?id=eq.${id}&select=atencion`))[0];
      const actual = (act && act.atencion) || insc.atencion || {};
      await fetch(`${SURL}/rest/v1/academia_inscripciones?id=eq.${id}`, {
        method: 'PATCH', headers: { ...H(), Prefer: 'return=minimal' },
        body: JSON.stringify({ atencion: { ...actual, bienvenida_at: ahora, bienvenida_por: quien, ...marca } }),
      });
    } catch (e) {}

    return res.status(200).json({ ok: true, enviado_a: mail, caso, bienvenida_at: ahora, acceso });
  } catch (e) {
    return res.status(200).json({ ok: false, error: String((e && e.message) || e) });
  }
}
