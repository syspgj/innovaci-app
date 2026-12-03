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

function armarAccesoHtml({ nombre, curso, email, pass, loginUrl }) {
  const primero = esc((nombre || '').trim().split(/\s+/)[0] || '');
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
      <div style="font-size:21px;font-weight:700;margin-top:4px;">🔑 Tus datos de acceso</div>
    </div>
    <div style="border:1px solid #e5e7eb;border-top:none;padding:22px 24px;border-radius:0 0 10px 10px;">
      <p style="font-size:14px;line-height:1.55;margin:0 0 12px;">Hola${primero ? ' ' + primero : ''}, tu lugar en nuestra Academia en línea ya está listo${curso ? ' — <b>' + esc(curso) + '</b>' : ''}.</p>
      <p style="font-size:14px;line-height:1.55;margin:0 0 14px;">Entra con estos datos:</p>
      <table style="width:100%;border-collapse:collapse;margin:0 0 16px;font-size:14px;">
        <tr><td style="padding:8px 10px;background:#f3f4f6;border:1px solid #e5e7eb;width:160px;">Usuario (correo)</td><td style="padding:8px 10px;border:1px solid #e5e7eb;"><b>${esc(email)}</b></td></tr>
        <tr><td style="padding:8px 10px;background:#f3f4f6;border:1px solid #e5e7eb;">Contraseña temporal</td><td style="padding:8px 10px;border:1px solid #e5e7eb;"><b style="font-family:Consolas,monospace;font-size:15px;letter-spacing:.5px;">${esc(pass)}</b></td></tr>
      </table>
      <div style="text-align:center;margin:4px 0 18px;"><a href="${esc(loginUrl)}" style="display:inline-block;background:#0f8b8d;color:#fff;padding:12px 24px;border-radius:8px;text-decoration:none;font-weight:700;font-size:14px;">Iniciar sesión</a></div>
      <p style="font-size:12px;color:#6b7280;margin:0 0 4px;">Si el botón no abre, entra aquí:</p>
      <p style="font-size:12px;color:#0f8b8d;word-break:break-all;margin:0 0 14px;">${esc(loginUrl)}</p>
      <p style="font-size:13px;color:#374151;margin:8px 0 0;">Por tu seguridad, cambia la contraseña al entrar: ícono de tu perfil (arriba a la derecha) → <b>Mi cuenta / Preferencias</b> → pestaña <b>Seguridad</b>.</p>
      <p style="font-size:13px;color:#374151;margin:14px 0 0;">¿Alguna duda? Responde a este correo y con gusto te ayudamos.</p>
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

    const URL_ = String(process.env.ODOO_URL || '').trim().replace(/\/+$/, '');
    const DB = String(process.env.ODOO_DB || '').trim();
    const LOGIN = String(process.env.ODOO_LOGIN || '').trim();
    const KEY = String(process.env.ODOO_API_KEY || '').trim();
    if (!URL_ || !DB || !LOGIN || !KEY) return res.status(200).json({ ok: false, error: 'Odoo no está configurado en Vercel.' });

    const body = req.body && typeof req.body === 'object' ? req.body : JSON.parse(req.body || '{}');
    const id = String(body.inscripcion_id || '');
    if (!uuidRe.test(id)) return res.status(400).json({ ok: false, error: 'Falta inscripcion_id' });

    const insc = (await sbGet(`academia_inscripciones?id=eq.${id}&select=id,atencion,odoo_partner_id,participante:participante_id(nombre,mail,telefono),generacion:generacion_id(curso:curso_id(nombre))`))[0];
    if (!insc) return res.status(200).json({ ok: false, error: 'No se encontró la inscripción' });
    const nombre = (insc.participante && insc.participante.nombre) || '';
    const email = limpio(insc.participante && insc.participante.mail);
    const tel = limpio(insc.participante && insc.participante.telefono);
    const curso = insc.generacion && insc.generacion.curso && insc.generacion.curso.nombre;
    if (!email || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return res.status(200).json({ ok: false, error: 'El alumno no tiene un correo válido en la App' });

    // Odoo
    const uid = await rpc(URL_, 'common', 'authenticate', [DB, LOGIN, KEY, {}]);
    if (!uid) return res.status(200).json({ ok: false, error: 'Odoo rechazó el login/clave.' });
    const call = (model, m, a, kw) => rpc(URL_, 'object', 'execute_kw', [DB, uid, KEY, model, m, a, kw || {}]);

    // 1) Contacto (partner): usa el guardado, o busca por correo, o lo crea.
    let pid = insc.odoo_partner_id ? Number(insc.odoo_partner_id) : null;
    if (!pid) {
      const found = await call('res.partner', 'search_read', [[['email', '=ilike', email]]], { fields: ['id'], limit: 1 });
      pid = found && found.length ? found[0].id : null;
      if (!pid) pid = await call('res.partner', 'create', [{ name: nombre || email, email, ...(tel ? { phone: tel } : {}) }]);
    }

    // 2) Grupo de portal (usuario EXTERNO, gratis) de ESTE Odoo.
    let portalGid = null;
    try {
      const g = await call('ir.model.data', 'search_read', [[['module', '=', 'base'], ['name', '=', 'group_portal']]], { fields: ['res_id'], limit: 1 });
      portalGid = g && g.length ? g[0].res_id : null;
    } catch (e) {}

    // 3) Usuario de portal ligado a ese contacto (por login o por el partner).
    //    active_test:false para encontrarlo aunque esté archivado.
    let usr = null;
    try {
      const usrs = await call('res.users', 'search_read',
        [['|', ['login', '=ilike', email], ['partner_id', '=', pid]]],
        { fields: ['id', 'login', 'active', 'login_date'], context: { active_test: false } });
      usr = usrs && usrs.length ? usrs[0] : null;
    } catch (e) {}
    const yaTeniaUsuario = !!usr;
    const yaSeConecto = !!(usr && usr.login_date);
    const forzar = body.forzar === true || body.forzar === 'true';

    // Si YA se conectó y no se fuerza, no le pisamos su contraseña: avisamos.
    if (usr && yaSeConecto && !forzar) {
      // Jp, 2026-12-02: 'caso' lo consume el correo de bienvenida para imprimir
      // el párrafo correcto en vez de un "si es tu primera vez… si ya tienes…".
      // Son TRES casos, no dos: hay quien tiene cuenta y nunca la ha estrenado.
      return res.status(200).json({
        ok: false, ya_activo: true, caso: 'activa', sin_envio: true, enviado_a: email, partner_id: pid,
        error: 'Este alumno ya tiene cuenta activa en la Academia (ya inició sesión antes), así que no le cambié su contraseña. Si la perdió, puedo regenerársela y reenviarla.',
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
        const intentos = portalGid
          ? [{ ...base, group_ids: [[6, 0, [portalGid]]] }, { ...base, groups_id: [[6, 0, [portalGid]]] }]
          : [base];
        let nid = null, errCreate = null;
        for (const v of intentos) {
          try { nid = await call('res.users', 'create', [v], ctx); break; }
          catch (e) { errCreate = e; }
        }
        if (!nid) {
          return res.status(200).json({ ok: false, error: 'No se pudo crear el usuario de portal en Odoo (campo de grupos no aceptado: ' + ((errCreate && (errCreate.message || errCreate)) || '') + '). Créalo a mano en Odoo o avísame.' });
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
    const cc = [...new Set([CAPA, u.sistema ? '' : u.email].map(lower).filter((x) => x && x !== lower(email)))];
    const html = armarAccesoHtml({ nombre, curso, email, pass, loginUrl });
    const r = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: `Bearer ${RESEND}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ from: FROM, to: [email], cc, reply_to: CAPA, subject: '🔑 Tus datos de acceso a Academia Innovaci', html }),
    });
    const rb = await r.json().catch(() => ({}));
    if (!r.ok) return res.status(200).json({ ok: false, error: 'Resend: ' + (rb.message || r.status) });

    // 6) Marca la inscripción
    const ahora = new Date().toISOString();
    await sbPatch(`academia_inscripciones?id=eq.${id}`, {
      odoo_partner_id: pid,
      atencion: { ...(insc.atencion || {}), acceso_enviado_at: ahora, acceso_enviado_por: u.sistema ? 'sistema (compra en la tienda)' : String(u.email || '') },
    });

    return res.status(200).json({
      ok: true,
      caso: yaTeniaUsuario ? 'nunca_entro' : 'sin_cuenta',
      enviado_a: email, copia_a: cc, ya_tenia_usuario: yaTeniaUsuario,
      regenerada: yaSeConecto, partner_id: pid, user_id: usr.id,
    });
  } catch (e) {
    return res.status(200).json({ ok: false, error: String((e && e.message) || e) });
  }
}
