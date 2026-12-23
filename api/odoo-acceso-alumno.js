// api/odoo-acceso-alumno.js
//
// Jp, 2026-11-23 — Da ACCESO al alumno en Odoo sin que él se registre solo.
// Hoy la app lo crea como CONTACTO (res.partner) e inscribe al curso, pero sin
// cuenta de acceso; por eso el alumno "nunca creó la cuenta" y no puede entrar,
// y si se registra solo genera duplicados. Este endpoint:
//   1. Toma al alumno (participante) y su contacto de Odoo (lo crea si falta).
//   2. Se asegura de que tenga USUARIO DE PORTAL (externo, gratis). En Odoo 19
//      ya NO se puede generar la liga de signup por RPC (signup_token/url ya no
//      son campos legibles y signup_get_auth_param es método privado), así que
//      como admin le PONE una contraseña temporal al usuario de portal, o lo
//      crea si todavía no existe.
//   3. Le manda sus datos de acceso (correo + contraseña temporal + liga de
//      inicio de sesión) por NUESTRO correo (Resend), no por el de Odoo.
//   Si el alumno YA se conectó antes, no le pisa su contraseña: avisa que ya
//   tiene cuenta activa, salvo que se mande { forzar:true } para regenerarla.
//
// Entrada (POST JSON): { inscripcion_id, forzar? }  — requiere sesión (Bearer).
// Variables: ODOO_URL, ODOO_DB, ODOO_LOGIN, ODOO_API_KEY, SUPABASE_URL,
//            SUPABASE_SERVICE_ROLE_KEY, RESEND_API_KEY, ACADEMIA_BIENVENIDA_FROM,
//            CAPACITACION_EMAIL, ACADEMIA_PUBLICA_URL.
// NUNCA devuelve ni imprime la clave de Odoo.

import crypto from 'node:crypto';

export const config = { maxDuration: 60 };

const SURL = process.env.SUPABASE_URL || 'https://ydwouspzneacxfixlmmv.supabase.co';
const SKEY = process.env.SUPABASE_SERVICE_ROLE_KEY;
const RESEND = process.env.RESEND_API_KEY;
const FROM = process.env.ACADEMIA_BIENVENIDA_FROM || 'Academia Innovaci <academia@os.innovaci.com.mx>';
const CAPA = process.env.CAPACITACION_EMAIL || 'capacitacion@innovaci.com.mx';
const ACADEMIA_URL = String(process.env.ACADEMIA_PUBLICA_URL || 'https://academia-innovaci.com').replace(/\/+$/, '');

const esc = (t) => String(t == null ? '' : t).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const H = () => ({ apikey: SKEY, Authorization: `Bearer ${SKEY}`, 'Content-Type': 'application/json' });
const limpio = (v) => (v === false || v === null || v === undefined || v === '' ? null : String(v).trim());
const uuidRe = /^[0-9a-f-]{36}$/i;

// Jp, 2026-12-09: el correo de accesos lo dispara ahora la propia bienvenida
// (y el cron), no solo un clic de Capacitación: se acepta la clave interna.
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
async function sbPatch(path, body) {
  await fetch(`${SURL}/rest/v1/${path}`, { method: 'PATCH', headers: { ...H(), Prefer: 'return=minimal' }, body: JSON.stringify(body) }).catch(() => {});
}
async function rpc(url, service, method, args) {
  const r = await fetch(`${url}/jsonrpc`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', method: 'call', params: { service, method, args }, id: Date.now() }),
  });
  const j = await r.json().catch(() => ({}));
  if (j.error) throw new Error((j.error.data && j.error.data.message) || j.error.message || 'Error de Odoo');
  return j.result;
}

// Contraseña temporal fuerte (>=8), con al menos 1 mayúscula, 1 minúscula y 1
// número, sin caracteres ambiguos (0/O/1/l/I) para que se lea bien en el correo.
function nuevaClave() {
  const MAY = 'ABCDEFGHJKMNPQRSTUVWXYZ', MIN = 'abcdefghijkmnpqrstuvwxyz', NUM = '23456789';
  const ALL = MAY + MIN + NUM;
  const b = crypto.randomBytes(12);
  let s = MAY[b[0] % MAY.length] + MIN[b[1] % MIN.length] + NUM[b[2] % NUM.length];
  for (let i = 3; i < 12; i++) s += ALL[b[i] % ALL.length];
  return s;
}

// Bloque "Tu curso" / "Tus cursos": acepta uno o varios (Jp, 2026-12-16 — una
// sola compra puede traer dos talleres y el acceso es el mismo para los dos).
function bloqueCursos(cursos) {
  const lista = (Array.isArray(cursos) ? cursos : [cursos]).filter(Boolean);
  if (!lista.length) return '';
  const titulo = lista.length > 1 ? 'Tus cursos' : 'Tu curso';
  const filas = lista.map((c, i) => `<div style="font-size:20px;font-weight:700;color:#0d2b45;line-height:1.3;${i ? 'margin-top:10px;' : ''}">${esc(c)}</div>`).join('');
  return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:0 0 20px;">
    <tr><td style="background:#f1f7f8;border-left:4px solid #0f8b8d;padding:14px 18px;border-radius:0 8px 8px 0;">
      <div style="font-size:11px;font-weight:700;letter-spacing:.08em;text-transform:uppercase;color:#0f8b8d;margin-bottom:4px;">${titulo}</div>
      ${filas}
    </td></tr></table>`;
}

// Aviso de curso agregado: el alumno YA tiene sus datos de acceso de una compra
// anterior, así que este correo NO lleva contraseña — solo le dice qué se le
// agregó y por dónde entrar.
function armarCursoAgregadoHtml({ nombre, cursos, email, loginUrl }) {
  const quien = esc((nombre || '').replace(/\s+/g, ' ').trim());
  const lista = (Array.isArray(cursos) ? cursos : [cursos]).filter(Boolean);
  const plural = lista.length > 1;
  return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background:#eef1f4;margin:0;padding:0;">
  <tr><td align="center" style="padding:20px 12px;">
    <table role="presentation" width="800" cellpadding="0" cellspacing="0" border="0" style="width:800px;max-width:800px;background:#ffffff;border:1px solid #e5e7eb;border-radius:12px;font-family:Arial,Helvetica,sans-serif;color:#111827;">
      <tr><td align="center" style="background:#0d2b45;color:#ffffff;padding:26px 28px;border-radius:12px 12px 0 0;">
        <div style="font-size:12px;letter-spacing:.14em;text-transform:uppercase;color:#9fc4d8;">Academia Innovaci</div>
        <div style="font-size:24px;font-weight:700;margin-top:7px;">${plural ? 'Tus cursos nuevos ya están listos' : 'Tu curso nuevo ya está listo'}</div>
      </td></tr>
      <tr><td style="padding:26px 34px 30px;">
        <p style="font-size:14.5px;line-height:1.6;margin:0 0 18px;">Hola${quien ? ' ' + quien : ''}, ya ${plural ? 'quedaron agregados' : 'quedó agregado'} a tu cuenta de la Academia:</p>
        ${bloqueCursos(lista)}
        <p style="font-size:14px;line-height:1.55;margin:0 0 12px;"><b>Entra con el mismo acceso de siempre</b> — es la misma cuenta para todos tus cursos. Tu usuario es <b>${esc(email)}</b> y la contraseña es la que ya tienes.</p>
        <div style="text-align:center;margin:14px 0 18px;"><a href="${esc(loginUrl)}" style="display:inline-block;background:#0f8b8d;color:#ffffff;padding:13px 30px;border-radius:8px;text-decoration:none;font-weight:700;font-size:15px;">Iniciar sesión</a></div>
        <p style="font-size:12px;color:#6b7280;margin:0 0 3px;">Si el botón no abre, entra aquí:</p>
        <p style="font-size:12px;color:#0f8b8d;word-break:break-all;margin:0 0 16px;">${esc(loginUrl)}</p>
        <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="border-top:1px solid #e5e7eb;">
          <tr><td style="padding-top:16px;">
            <p style="font-size:14px;color:#374151;margin:0;">¿Olvidaste tu contraseña? Responde a este correo y te la regeneramos.</p>
            <p style="font-size:14px;color:#374151;margin:14px 0 0;">Un abrazo,<br><b style="color:#0d2b45;">Academia Innovaci</b></p>
          </td></tr></table>
      </td></tr>
    </table>
  </td></tr></table>`;
}

function armarAccesoHtml({ nombre, curso, cursos, email, pass, loginUrl }) {
  // Nombre completo (igual que la bienvenida): cortarlo al primer token dejaba
  // saludos como "Hola C." cuando el nombre trae tratamiento.
  const quien = esc((nombre || '').replace(/\s+/g, ' ').trim());
  const celda = (l, v) => `<tr>`
    + `<td style="padding:10px 12px;background:#f3f4f6;border:1px solid #e5e7eb;width:180px;font-size:14px;color:#374151;">${l}</td>`
    + `<td style="padding:10px 12px;border:1px solid #e5e7eb;font-size:14px;">${v}</td></tr>`;
  return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background:#eef1f4;margin:0;padding:0;">
  <tr><td align="center" style="padding:20px 12px;">
    <table role="presentation" width="800" cellpadding="0" cellspacing="0" border="0" style="width:800px;max-width:800px;background:#ffffff;border:1px solid #e5e7eb;border-radius:12px;font-family:Arial,Helvetica,sans-serif;color:#111827;">
      <tr><td align="center" style="background:#0d2b45;color:#ffffff;padding:26px 28px;border-radius:12px 12px 0 0;">
        <div style="font-size:12px;letter-spacing:.14em;text-transform:uppercase;color:#9fc4d8;">Academia Innovaci</div>
        <div style="font-size:24px;font-weight:700;margin-top:7px;">Tus datos de acceso</div>
      </td></tr>
      <tr><td style="padding:26px 34px 30px;">
        <p style="font-size:14.5px;line-height:1.6;margin:0 0 18px;">Hola${quien ? ' ' + quien : ''}, tu lugar en la Academia ya está listo.</p>
        ${bloqueCursos(cursos && cursos.length ? cursos : curso)}
        <p style="font-size:14px;line-height:1.55;margin:0 0 12px;">Entra con estos datos:</p>
        <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border-collapse:collapse;margin:0 0 18px;">
          ${celda('Usuario (correo)', `<b>${esc(email)}</b>`)}
          ${celda('Contraseña temporal', `<b style="font-family:Consolas,monospace;font-size:16px;letter-spacing:.5px;">${esc(pass)}</b>`)}
        </table>
        <div style="text-align:center;margin:4px 0 18px;"><a href="${esc(loginUrl)}" style="display:inline-block;background:#0f8b8d;color:#ffffff;padding:13px 30px;border-radius:8px;text-decoration:none;font-weight:700;font-size:15px;">Iniciar sesión</a></div>
        <p style="font-size:12px;color:#6b7280;margin:0 0 3px;">Si el botón no abre, entra aquí:</p>
        <p style="font-size:12px;color:#0f8b8d;word-break:break-all;margin:0 0 16px;">${esc(loginUrl)}</p>
        <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="border-top:1px solid #e5e7eb;">
          <tr><td style="padding-top:16px;">
            <p style="font-size:14px;color:#374151;margin:0;">Por tu seguridad, cambia la contraseña al entrar: ícono de tu perfil (arriba a la derecha) → <b>Mi cuenta / Preferencias</b> → pestaña <b>Seguridad</b>.</p>
            <p style="font-size:14px;color:#374151;margin:14px 0 0;">¿Alguna duda? Responde a este correo y con gusto te ayudamos.</p>
            <p style="font-size:14px;color:#374151;margin:14px 0 0;">Un abrazo,<br><b style="color:#0d2b45;">Academia Innovaci</b></p>
          </td></tr></table>
      </td></tr>
    </table>
  </td></tr></table>`;
}

export default async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ ok: false, error: 'Método no permitido' });
  try {
    if (!SKEY) return res.status(200).json({ ok: false, error: 'Falta SUPABASE_SERVICE_ROLE_KEY' });
    if (!RESEND) return res.status(200).json({ ok: false, error: 'Falta RESEND_API_KEY' });
    // Jp, 2026-12-11 (MIGUEL ANGEL MORA CASTILLO): aquí estaba el fallo del correo
    // de accesos automático. Para las llamadas internas se inventó el remitente
    // 'automatico@innovaci' — que NO es un correo válido (le falta el dominio). Ese
    // valor se iba a la copia (cc) y Resend rechazaba el envío entero:
    // "Invalid `cc` field". Por eso la bienvenida salía y los accesos no, siempre.
    const u = esLlamadaInterna(req) ? { email: null, id: null, interno: true } : await usuarioDeSesion(req);
    if (!u) return res.status(401).json({ ok: false, error: 'Sesión no válida' });

    const URL_ = String(process.env.ODOO_URL || '').trim().replace(/\/+$/, '');
    const DB = String(process.env.ODOO_DB || '').trim();
    const LOGIN = String(process.env.ODOO_LOGIN || '').trim();
    const KEY = String(process.env.ODOO_API_KEY || '').trim();
    if (!URL_ || !DB || !LOGIN || !KEY) return res.status(200).json({ ok: false, error: 'Odoo no está configurado en Vercel.' });

    const body = req.body && typeof req.body === 'object' ? req.body : JSON.parse(req.body || '{}');
    const id = String(body.inscripcion_id || '');
    if (!uuidRe.test(id)) return res.status(400).json({ ok: false, error: 'Falta inscripcion_id' });

    const insc = (await sbGet(`academia_inscripciones?id=eq.${id}&select=id,atencion,odoo_partner_id,participante_id,created_at,participante:participante_id(nombre,mail,telefono),generacion:generacion_id(curso:curso_id(nombre))`))[0];
    if (!insc) return res.status(200).json({ ok: false, error: 'No se encontró la inscripción' });
    const nombre = (insc.participante && insc.participante.nombre) || '';
    const email = limpio(insc.participante && insc.participante.mail);
    const tel = limpio(insc.participante && insc.participante.telefono);
    const curso = insc.generacion && insc.generacion.curso && insc.generacion.curso.nombre;
    if (!email || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return res.status(200).json({ ok: false, error: 'El alumno no tiene un correo válido en la App' });

    // Jp, 2026-12-16 (MICHELLE ZURITA): compró el mismo día el taller de cierre
    // de año de NOI y el de COI. La cadena bienvenida→accesos corre POR
    // INSCRIPCIÓN, así que este endpoint se llamó dos veces con 6 s de
    // diferencia y la segunda llamada le PISÓ la contraseña de la primera: le
    // llegaron dos correos y solo servía el segundo. El acceso es a la
    // plataforma, no al curso, así que la contraseña debe ser una sola.
    //
    // Dos candados, los dos necesarios:
    //   A) LOTE — las inscripciones del mismo alumno creadas casi al mismo
    //      tiempo y que todavía no tienen accesos enviados se juntan: un solo
    //      correo que lista TODOS sus cursos, y se marcan todas como enviadas.
    //   B) RECOMPRA — si al alumno ya se le mandaron sus datos antes (otro día,
    //      otra compra), no se le regenera nada: se le manda un aviso corto con
    //      el curso nuevo y se le recuerda entrar con el acceso que ya tiene.
    //      Odoo guarda la contraseña cifrada, así que repetir la anterior en un
    //      segundo correo es imposible — por eso el aviso no lleva contraseña.
    const VENTANA_LOTE_MS = 15 * 60 * 1000;
    let hermanas = [];
    if (insc.participante_id) {
      try {
        hermanas = await sbGet(`academia_inscripciones?participante_id=eq.${insc.participante_id}`
          + `&select=id,atencion,created_at,generacion:generacion_id(curso:curso_id(nombre))&order=created_at.asc`) || [];
      } catch (e) { hermanas = []; }
    }
    const yaEnviada = (h) => !!(h && h.atencion && h.atencion.acceso_enviado_at);
    const yaEnviadoAntes = hermanas.some((h) => h.id !== id && yaEnviada(h));
    const t0 = new Date(insc.created_at || Date.now()).getTime();
    const lote = hermanas.filter((h) => !yaEnviada(h)
      && Math.abs(new Date(h.created_at || 0).getTime() - t0) <= VENTANA_LOTE_MS);
    if (!lote.some((h) => h.id === id)) lote.unshift(insc);
    const idsLote = [...new Set(lote.map((h) => h.id))];
    const cursosLote = [...new Set(lote
      .map((h) => h.generacion && h.generacion.curso && h.generacion.curso.nombre)
      .filter(Boolean))];
    if (curso && !cursosLote.includes(curso)) cursosLote.unshift(curso);

    // Si ESTA inscripción ya quedó cubierta por el correo del lote (la cadena de
    // su hermana corrió unos segundos antes y la marcó), no hay nada que mandar:
    // el alumno ya recibió un correo que lista este curso. Se corta aquí, antes
    // de tocar Odoo, para no gastar la llamada ni mandarle un correo repetido.
    const forzarYa = body.forzar === true || body.forzar === 'true';
    // Jp, 2026-12-23: solo_caso = "dime en qué caso está", sin mandar correos ni
    // tocar nada en Odoo. La bienvenida lo pregunta ANTES de escribirse, para no
    // prometerle una contraseña a quien ya tiene cuenta. Casos: 'nueva' (sin
    // usuario), 'sin_estrenar' (nunca ha entrado), 'ya_enviado' (ya le mandamos
    // sus datos) y 'activa' (ya entra con su contraseña).
    const soloCaso = body.solo_caso === true;
    if (soloCaso && insc.atencion && insc.atencion.acceso_enviado_at) return res.status(200).json({ ok: true, caso: 'ya_enviado', email });
    if (!forzarYa && insc.atencion && insc.atencion.acceso_enviado_at) {
      return res.status(200).json({
        ok: true, ya_cubierto: true, caso: 'ya_enviado', enviado_a: email,
        acceso_enviado_at: insc.atencion.acceso_enviado_at,
        mensaje: 'Los datos de acceso de este alumno ya se enviaron; este curso venía incluido en ese correo.',
      });
    }

    // Odoo
    const uid = await rpc(URL_, 'common', 'authenticate', [DB, LOGIN, KEY, {}]);
    if (!uid) return res.status(200).json({ ok: false, error: 'Odoo rechazó el login/clave.' });
    const call = (model, m, a, kw) => rpc(URL_, 'object', 'execute_kw', [DB, uid, KEY, model, m, a, kw || {}]);

    // 1) Contacto (partner): usa el guardado, o busca por correo, o lo crea.
    // Jp, 2026-12-09 (JOSE ANTONIO SANCHEZ ORTIZ): Odoo rechaza crear el usuario
    // con "ya existe una cuenta registrada con este correo" cuando hay MÁS DE UN
    // contacto con ese correo, aunque ninguno tenga usuario. Pasó porque el alta
    // en Odoo y el envío de accesos corrieron casi al mismo tiempo y cada uno
    // creó su contacto. Aquí se detectan para poder decirlo (y limpiarlos a
    // petición, quitándoles el correo al duplicado: no se borra ni se archiva nada).
    let duplicados = [];
    try {
      const todos = await call('res.partner', 'search_read', [[['email', '=ilike', email]]], { fields: ['id', 'name'], limit: 20, context: { active_test: false } });
      if (todos && todos.length > 1) duplicados = todos.map((x) => x.id);
    } catch (e) {}
    let pid = insc.odoo_partner_id ? Number(insc.odoo_partner_id) : null;
    if (!pid) {
      const found = await call('res.partner', 'search_read', [[['email', '=ilike', email]]], { fields: ['id'], limit: 1 });
      pid = found && found.length ? found[0].id : null;
      if (!pid && !soloCaso) pid = await call('res.partner', 'create', [{ name: nombre || email, email, ...(tel ? { phone: tel } : {}) }]);
    }

    // 2) Grupo de portal (usuario EXTERNO, gratis) de ESTE Odoo.
    let portalGid = null;
    try {
      const g = await call('ir.model.data', 'search_read', [[['module', '=', 'base'], ['name', '=', 'group_portal']]], { fields: ['res_id'], limit: 1 });
      portalGid = g && g.length ? g[0].res_id : null;
    } catch (e) {}

    // 3) Usuario de portal ligado a ese contacto (por login o por el partner).
    //    active_test:false para encontrarlo aunque esté archivado.
    // Jp, 2026-12-09 (JOSE ANTONIO SANCHEZ ORTIZ): Odoo contestaba "ya existe una
    // cuenta registrada con este correo" al crearlo, pero esta búsqueda no lo
    // encontraba, así que la app intentaba crearlo una y otra vez. Pasa cuando el
    // usuario está en otra compañía, cuando su login trae espacios o mayúsculas
    // raras, o cuando cuelga de OTRO contacto con el mismo correo. Se busca por
    // varias vías, siempre con active_test:false (para ver los archivados) y sin
    // filtro de compañía.
    const CTX_BUSCA = { active_test: false, allowed_company_ids: [] };
    const CAMPOS_USR = ['id', 'login', 'active', 'login_date', 'partner_id'];
    async function buscarUsuario() {
      const intentos = [
        pid ? ['|', ['login', '=ilike', email], ['partner_id', '=', pid]] : [['login', '=ilike', email]],
        [['login', 'ilike', email]],                       // espacios o variantes
      ];
      for (const dom of intentos) {
        try {
          const r = await call('res.users', 'search_read', [dom], { fields: CAMPOS_USR, context: CTX_BUSCA });
          if (r && r.length) return r[0];
        } catch (e) {}
      }
      // Última vía: contactos con ese correo → su usuario.
      try {
        const ps = await call('res.partner', 'search_read', [[['email', 'ilike', email]]], { fields: ['id'], limit: 20, context: CTX_BUSCA });
        const ids = (ps || []).map((x) => x.id);
        if (ids.length) {
          const r = await call('res.users', 'search_read', [[['partner_id', 'in', ids]]], { fields: CAMPOS_USR, context: CTX_BUSCA });
          if (r && r.length) return r[0];
        }
      } catch (e) {}
      return null;
    }
    // Limpieza del duplicado, solo si se pide explícitamente desde la app.
    let limpiados = [];
    if ((body.limpiar_duplicados === true || body.limpiar_duplicados === 'true') && duplicados.length > 1) {
      const conservar = pid || Math.min(...duplicados);
      const quitar = duplicados.filter((x) => x !== conservar);
      for (const q of quitar) {
        try { await call('res.partner', 'write', [[q], { email: false }]); limpiados.push(q); }
        catch (e) {}
      }
      if (!pid) pid = conservar;
    }

    let usr = await buscarUsuario();

    // Jp, 2026-12-09: modo diagnóstico. Odoo responde "ya existe una cuenta con
    // este correo" pero la búsqueda no la encuentra, así que hay que ver con qué
    // se está topando en vez de seguir adivinando. No cambia NADA en Odoo.
    if (body.diagnostico === true || body.diagnostico === 'true') {
      const out = { email, partner_usado: pid, grupo_portal: portalGid, duplicados };
      try { out.partners = await call('res.partner', 'search_read', [[['email', 'ilike', email]]], { fields: ['id', 'name', 'email', 'active', 'company_id', 'user_ids', 'type'], limit: 30, context: CTX_BUSCA }); }
      catch (e) { out.partners_error = String((e && e.message) || e).slice(0, 200); }
      try { out.usuarios_login = await call('res.users', 'search_read', [[['login', 'ilike', email]]], { fields: ['id', 'login', 'active', 'partner_id', 'company_id'], limit: 30, context: CTX_BUSCA }); }
      catch (e) { out.usuarios_login_error = String((e && e.message) || e).slice(0, 200); }
      try {
        const ids = (out.partners || []).map((x) => x.id);
        out.usuarios_por_partner = ids.length ? await call('res.users', 'search_read', [[['partner_id', 'in', ids]]], { fields: ['id', 'login', 'active', 'partner_id', 'company_id'], limit: 30, context: CTX_BUSCA }) : [];
      } catch (e) { out.usuarios_por_partner_error = String((e && e.message) || e).slice(0, 200); }
      try { out.campos_grupos = Object.keys(await call('res.users', 'fields_get', [['group_ids', 'groups_id'], ['type']]) || {}); } catch (e) {}
      try { out.companias = await call('res.company', 'search_read', [[]], { fields: ['id', 'name'], limit: 10 }); } catch (e) {}
      return res.status(200).json({ ok: true, diagnostico: out, usuario_encontrado: usr || null });
    }
    const yaTeniaUsuario = !!usr;
    const yaSeConecto = !!(usr && usr.login_date);
    const forzar = body.forzar === true || body.forzar === 'true';
    const caso = !usr ? 'nueva' : (yaSeConecto ? 'activa' : (yaEnviadoAntes ? 'ya_enviado' : 'sin_estrenar'));
    if (soloCaso) return res.status(200).json({ ok: true, caso, email });

    // Si YA se conectó y no se fuerza, no le pisamos su contraseña: avisamos.
    // (Se deja igual: desde la ficha, la app pregunta si quiere regenerarla.)
    if (usr && yaSeConecto && !forzar) {
      return res.status(200).json({
        ok: false, ya_activo: true, caso, enviado_a: email, partner_id: pid,
        error: 'Este alumno ya tiene cuenta activa en la Academia (ya inició sesión antes), así que no le cambié su contraseña. Si la perdió, puedo regenerársela y reenviarla.',
      });
    }

    // CANDADO B (recompra): ya se le mandaron sus datos de acceso antes y todavía
    // no inicia sesión. Regenerar aquí le mataría la contraseña del correo
    // anterior — que es justo lo que le pasó a MICHELLE ZURITA. Se le manda el
    // aviso del curso nuevo, sin contraseña, y no se toca nada en Odoo.
    if (usr && yaEnviadoAntes && !forzar) {
      const loginUrl0 = `${ACADEMIA_URL}/web/login`;
      const lower0 = (s) => String(s || '').trim().toLowerCase();
      const esMail0 = (x) => /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(String(x || ''));
      const cc0 = [...new Set([CAPA, u.email].map(lower0).filter((x) => x && esMail0(x) && x !== lower0(email)))];
      const r0 = await fetch('https://api.resend.com/emails', {
        method: 'POST',
        headers: { Authorization: `Bearer ${RESEND}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          from: FROM, to: [email], cc: cc0, reply_to: CAPA,
          subject: cursosLote.length > 1 ? '✅ Tus cursos nuevos ya están en tu cuenta' : '✅ Tu curso nuevo ya está en tu cuenta',
          html: armarCursoAgregadoHtml({ nombre, cursos: cursosLote, email, loginUrl: loginUrl0 }),
        }),
      });
      const rb0 = await r0.json().catch(() => ({}));
      if (!r0.ok) return res.status(200).json({ ok: false, error: 'Resend: ' + (rb0.message || r0.status) });
      const ahora0 = new Date().toISOString();
      const porQuien0 = u.interno ? 'Automático (curso agregado)' : String(u.email || '');
      for (const h of lote) {
        await sbPatch(`academia_inscripciones?id=eq.${h.id}`, {
          ...(h.id === id ? { odoo_partner_id: pid } : {}),
          atencion: { ...(h.atencion || {}), acceso_enviado_at: ahora0, acceso_enviado_por: porQuien0, acceso_sin_password: true, acceso_cadena_error: null },
        });
        await fetch(`${SURL}/rest/v1/academia_notificaciones_envios`, {
          method: 'POST', headers: { ...H(), Prefer: 'return=minimal' },
          body: JSON.stringify({ inscripcion_id: h.id, tipo: 'acceso', enviada_en: ahora0 }),
        }).catch(() => {});
      }
      return res.status(200).json({
        ok: true, curso_agregado: true, caso, sin_password: true, enviado_a: email, copia_a: cc0,
        cursos: cursosLote, inscripciones: idsLote, partner_id: pid, user_id: usr.id,
      });
    }

    // 4) Contraseña temporal + alta/asignación del usuario de portal (como admin).
    const pass = nuevaClave();
    try {
      if (!usr) {
        // Crea el usuario de PORTAL (externo, gratis). Odoo 19 renombró el campo de
        // grupos: se intenta 'group_ids' (nuevo), luego 'groups_id' (viejo). Si el
        // portal no se puede fijar por grupo, NO creamos un usuario interno (cobra y
        // da acceso de más): se avisa para alta manual.
        const base = { name: nombre || email, login: email, email, partner_id: pid, password: pass };
        const ctx = { context: { no_reset_password: true, tracking_disable: true, mail_create_nosubscribe: true } };
        // Jp, 2026-12-09 (JOSE ANTONIO SANCHEZ ORTIZ): el mensaje que salía
        // —"campo de grupos no aceptado: Invalid field 'groups_id'"— era el error
        // del SEGUNDO intento, no la causa. Se probaba group_ids y luego groups_id
        // a ciegas y solo se reportaba el último, así que el error real del primer
        // intento se perdía. Ahora se le pregunta a Odoo qué campo existe
        // (fields_get) en vez de adivinar, y si aun así falla se devuelven TODOS
        // los errores para saber qué pasó de verdad.
        let campoGrupos = null;
        try {
          const fg = await call('res.users', 'fields_get', [['group_ids', 'groups_id'], ['type']]);
          campoGrupos = (fg && fg.group_ids) ? 'group_ids' : ((fg && fg.groups_id) ? 'groups_id' : null);
        } catch (e) {}

        // Sin grupo de portal no se crea nada: un usuario sin grupo queda INTERNO,
        // que cobra licencia y da acceso de más.
        if (!portalGid || !campoGrupos) {
          return res.status(200).json({ ok: false, error: 'No pude preparar el usuario de portal en Odoo'
            + (!portalGid ? ': no encontré el grupo de portal (base.group_portal)' : ': no encontré el campo de grupos en res.users (ni group_ids ni groups_id)')
            + '. Hay que crearle el usuario de portal a mano en Odoo.' });
        }

        const intentos = [
          { ...base, [campoGrupos]: [[6, 0, [portalGid]]] },
          { ...base, [campoGrupos === 'group_ids' ? 'groups_id' : 'group_ids']: [[6, 0, [portalGid]]] },
        ];
        let nid = null; const errores = [];
        for (const v of intentos) {
          try { nid = await call('res.users', 'create', [v], ctx); break; }
          catch (e) { errores.push(String((e && e.message) || e).replace(/\s+/g, ' ').slice(0, 220)); }
        }
        if (!nid) {
          // Odoo dice que ya existe: búscalo otra vez por todas las vías antes de
          // rendirse. Si aparece, se le pone la contraseña en vez de crearlo.
          const otra = await buscarUsuario();
          if (otra) {
            const w2 = { password: pass };
            if (otra.active === false) w2.active = true;
            try {
              await call('res.users', 'write', [[otra.id], w2]);
              usr = otra;
              nid = otra.id;
            } catch (e) { errores.push('al reusar el usuario existente: ' + String((e && e.message) || e).slice(0, 180)); }
          }
        }
        if (!nid) {
          const yaExiste = errores.some((x) => /login|already exists|duplicat|unique|ya existe|registrada/i.test(x));
          if (yaExiste && duplicados.length > 1) {
            return res.status(200).json({ ok: false, duplicados, partner_usado: pid,
              error: `En Odoo hay ${duplicados.length} contactos con el correo ${email} (ids ${duplicados.join(', ')}) y eso es lo que impide crear su acceso, aunque ninguno tenga usuario todavía. Puedo dejar el correo solo en el contacto bueno (id ${pid}) y quitárselo a los demás —no se borra ni se archiva nada— y con eso se destraba.` });
          }
          return res.status(200).json({ ok: false, error: 'No se pudo crear el usuario de portal en Odoo.'
            + (yaExiste ? ' Odoo dice que YA existe una cuenta con ese correo, pero no la encuentro para reutilizarla: lo más probable es que esté en otra compañía de Odoo o con el login escrito distinto. Búscala en Odoo → Ajustes → Usuarios QUITANDO el filtro "Usuarios internos" que viene puesto (los alumnos son usuarios de PORTAL y por eso no salen en esa lista), mostrando también los archivados y sin filtro de compañía.' : '')
            + ' Detalle: ' + errores.join(' | ') });
        }
        usr = { id: nid };
      } else {
        const w = { password: pass };
        if (usr.active === false) w.active = true;
        await call('res.users', 'write', [[usr.id], w]);
      }
    } catch (e) {
      console.error('ODOO-ACCESO error al asignar acceso:', String(e.message || e));
      return res.status(200).json({ ok: false, error: 'No se pudo asignar el acceso en Odoo: ' + (e.message || e) });
    }

    // 5) Correo por Resend (no por Odoo). Copia SIEMPRE a Capacitación y a quien
    // lo envía (sin duplicar al alumno), para que quede constancia del acceso.
    const loginUrl = `${ACADEMIA_URL}/web/login`;
    const lower = (s) => String(s || '').trim().toLowerCase();
    // Cualquier valor que no sea un correo de verdad se descarta en vez de tumbar
    // el envío: la copia es un extra, nunca motivo para no mandarle sus accesos.
    const esMail = (x) => /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(String(x || ''));
    const cc = [...new Set([CAPA, u.email].map(lower).filter((x) => x && esMail(x) && x !== lower(email)))];
    // CANDADO A (lote): un solo correo con TODOS los cursos que entraron en la
    // misma compra. Antes salía un correo por inscripción y cada uno traía una
    // contraseña distinta.
    const html = armarAccesoHtml({ nombre, curso, cursos: cursosLote, email, pass, loginUrl });
    const r = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: `Bearer ${RESEND}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ from: FROM, to: [email], cc, reply_to: CAPA, subject: '🔑 Tus datos de acceso a Academia Innovaci', html }),
    });
    const rb = await r.json().catch(() => ({}));
    if (!r.ok) return res.status(200).json({ ok: false, error: 'Resend: ' + (rb.message || r.status) });

    // 6) Marca TODAS las inscripciones del lote, no solo la que disparó la
    // llamada: así la cadena de la hermana ve que sus accesos ya salieron y no
    // vuelve a generar otra contraseña.
    const ahora = new Date().toISOString();
    const porQuien = u.interno ? 'Automático (tras la bienvenida)' : String(u.email || '');
    for (const h of lote) {
      await sbPatch(`academia_inscripciones?id=eq.${h.id}`, {
        ...(h.id === id ? { odoo_partner_id: pid } : {}),
        atencion: { ...(h.atencion || {}), acceso_enviado_at: ahora, acceso_enviado_por: porQuien, acceso_cadena_error: null },
      });
      await fetch(`${SURL}/rest/v1/academia_notificaciones_envios`, {
        method: 'POST', headers: { ...H(), Prefer: 'return=minimal' },
        body: JSON.stringify({ inscripcion_id: h.id, tipo: 'acceso', enviada_en: ahora }),
      }).catch(() => {});
    }

    return res.status(200).json({
      ok: true, caso, enviado_a: email, copia_a: cc, ya_tenia_usuario: yaTeniaUsuario,
      regenerada: yaSeConecto, cursos: cursosLote, inscripciones: idsLote,
      partner_id: pid, user_id: usr.id,
    });
  } catch (e) {
    return res.status(200).json({ ok: false, error: String((e && e.message) || e) });
  }
}
