// api/rh-encuesta-invitar.js
//
// Manda la invitación de la encuesta de cierre a todo el equipo (Jp, 2026-12-21).
// La encuesta vive en Typeform; este endpoint solo reparte la liga por correo y
// deja constancia de a quién se le mandó y cuándo.
//
// Dos modos, por query string:
//   ?tipo=invitacion    → a todos los activos con correo (es el default)
//   ?tipo=recordatorio  → solo a quien NO haya contestado (se consulta en Typeform
//                         con TYPEFORM_TOKEN; sin esa clave le llega a todos, con
//                         un texto que también le queda bien a quien ya contestó)
//   ?simular=1          → enseña a quién le tocaría, sin mandar nada
//
// Cada persona recibe su propia liga con el campo oculto "empleado" = su id de
// nomina_empleados, para poder cruzar la respuesta sin depender de cómo escriba
// su nombre.
//
// Si ya hay un envío EXITOSO de ese tipo para esa persona, no se repite. Uno que
// falló sí se vuelve a intentar: tres veces en la misma corrida, y otra vez cada
// que se llame al endpoint.
//
// Fechas (Jp, 2026-12-29): invitación el 30 de diciembre, recordatorio el 4 de
// enero a las 9:00 y cierre ese mismo día a las 14:00. El plan de Typeform no
// permite programar el cierre, así que la liga del correo pasa por
// /api/rh-encuesta-abrir, que deja de abrir la encuesta a esa hora.
//
// Lo llama el cron de Vercel (Authorization: Bearer CRON_SECRET) o Dirección
// con su sesión. Ningún otro usuario de la app puede dispararlo.
//
// Variables: SUPABASE_SERVICE_ROLE_KEY, RESEND_API_KEY, CRON_SECRET,
//            TYPEFORM_TOKEN (opcional, para el recordatorio), RH_ENCUESTA_FROM (opcional),
//            RH_ENCUESTA_URL (opcional), RH_ENCUESTA_ANIO (opcional).

const SURL = process.env.SUPABASE_URL || 'https://ydwouspzneacxfixlmmv.supabase.co';
const SKEY = process.env.SUPABASE_SERVICE_ROLE_KEY;
const RESEND = process.env.RESEND_API_KEY;
const FROM = process.env.RH_ENCUESTA_FROM || 'Josué Peña <direccion@os.innovaci.com.mx>';
const RESPONDER_A = process.env.RH_ENCUESTA_REPLY_TO || 'joss@innovaci.com.mx';

// Liga del formulario en Typeform. Si algún año se cambia de formulario,
// basta mover esta variable en Vercel; el código no se toca.
const FORM_URL = String(process.env.RH_ENCUESTA_URL || 'https://grupoinnovaci.typeform.com/to/Tc6WdF2J').replace(/\/+$/, '');

// Año de la encuesta que se está levantando.
const ANIO = Number(process.env.RH_ENCUESTA_ANIO || 2026);

// Solo Dirección: el usuario de Josué. No se usa el campo "rol" porque hoy
// cualquier usuario puede modificarlo.
const DIRECCION_ID = process.env.RH_DIRECCION_USER_ID || '8fc06d18-a74a-49f5-a5ad-ff9068b6f304';
const TYPEFORM = process.env.TYPEFORM_TOKEN;
const FORM_ID = FORM_URL.split('/').pop();
const espera = (ms) => new Promise((ok) => setTimeout(ok, ms));

const FECHA_CIERRE = process.env.RH_ENCUESTA_CIERRE || 'el lunes 4 de enero a las 2:00 de la tarde';
const CIERRE_ISO = process.env.RH_ENCUESTA_CIERRE_ISO || '2027-01-04T14:00:00-06:00';
const APP = String(process.env.APP_BASE_URL || 'https://os.innovaci.com.mx').replace(/\/+$/, '');

const esc = (t) => String(t == null ? '' : t).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const H = () => ({ apikey: SKEY, Authorization: `Bearer ${SKEY}`, 'Content-Type': 'application/json' });

async function sbGet(path) {
  const r = await fetch(`${SURL}/rest/v1/${path}`, { headers: H() });
  if (!r.ok) throw new Error(`Supabase GET ${path} -> ${r.status}: ${await r.text()}`);
  return r.json();
}
async function sbPost(path, body) {
  const r = await fetch(`${SURL}/rest/v1/${path}`, {
    method: 'POST',
    headers: { ...H(), Prefer: 'return=representation' },
    body: JSON.stringify(body),
  });
  if (!r.ok) throw new Error(`Supabase POST ${path} -> ${r.status}: ${await r.text()}`);
  return r.json();
}

// El cron de Vercel y los procesos internos llaman con la clave; una persona, con su sesión.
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

// ---------- Los dos correos ----------

function correoInvitacion(nombrePila, liga) {
  const asunto = `Encuesta de cierre ${ANIO} — son 15 minutos y sí la voy a leer`;
  const html = `
<div style="font-family:-apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif;font-size:15px;line-height:1.6;color:#1d2b36;max-width:560px">
  <p>Hola ${esc(nombrePila)},</p>
  <p>Antes de arrancar el año quiero saber cómo te fue en ${ANIO} trabajando aquí, en tus palabras.</p>
  <p>Es una encuesta de unos quince minutos. <strong>Lleva tu nombre</strong>, la leo yo y nadie más, y sirve para dos cosas: decidir qué cambiamos en ${ANIO + 1} y tener una plática contigo en enero.</p>
  <p>Te pido dos cosas. La primera, que la contestes con honestidad aunque algo no me vaya a gustar: lo que necesito es lo que de verdad piensas, no lo que crees que quiero oír. La segunda, que te tomes los quince minutos de corrido; las respuestas de una palabra no me sirven para nada.</p>
  <p>Y al final va lo de cada año: <strong>tu cartita a los Reyes</strong>. Por eso cierra antes del día 6, para que alcancen a leerla.</p>
  <p style="margin:28px 0">
    <a href="${esc(liga)}" style="background:#0F6FA3;color:#fff;text-decoration:none;padding:13px 26px;border-radius:7px;font-weight:600;display:inline-block">Contestar la encuesta</a>
  </p>
  <p><strong>Tienes hasta ${esc(FECHA_CIERRE)}.</strong> A esa hora se cierra. A fin de febrero les presento los resultados y qué vamos a hacer con ellos, incluido lo que no vamos a poder hacer y por qué.</p>
  <p>Gracias,<br>Josué</p>
  <p style="color:#7b8794;font-size:12px;margin-top:26px">Si el botón no abre, copia esta dirección:<br>${esc(liga)}</p>
</div>`.trim();
  return { asunto, html };
}

// Personas que ya contestaron, según Typeform. null = no se puede saber (falta la clave).
async function yaContestaron() {
  if (!TYPEFORM) return null;
  const r = await fetch(`https://api.typeform.com/forms/${FORM_ID}/responses?page_size=1000`, { headers: { Authorization: `Bearer ${TYPEFORM}` } });
  if (!r.ok) throw new Error(`Typeform ${r.status}: no se pudo leer quién ya contestó; no se mandó ningún recordatorio`);
  const data = await r.json();
  return new Set((data.items || []).map((i) => i.hidden && i.hidden.empleado).filter(Boolean));
}

function correoRecordatorio(nombrePila, liga, seguroQueFalta) {
  const asunto = seguroQueFalta ? 'Falta tu encuesta: cierra hoy a las 2:00' : 'La encuesta cierra hoy a las 2:00';
  const entrada = seguroQueFalta
    ? 'Todavía no me llega tu encuesta de cierre y me interesa que esté la de todos, no solo la de los que contestan rápido.'
    : 'Si ya contestaste la encuesta de cierre, gracias: ignora este correo. Si todavía no, me interesa que esté la de todos.';
  const html = `
<div style="font-family:-apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif;font-size:15px;line-height:1.6;color:#1d2b36;max-width:560px">
  <p>Hola ${esc(nombrePila)},</p>
  <p>${entrada}</p>
  <p style="margin:28px 0">
    <a href="${esc(liga)}" style="background:#0F6FA3;color:#fff;text-decoration:none;padding:13px 26px;border-radius:7px;font-weight:600;display:inline-block">Contestar la encuesta</a>
  </p>
  <p><strong>Cierra hoy, ${esc(FECHA_CIERRE.replace(/^el /, ''))}.</strong> Son unos quince minutos y al final viene tu cartita a los Reyes. Si algo te está impidiendo contestarla, dime y lo vemos.</p>
  <p>Josué</p>
  <p style="color:#7b8794;font-size:12px;margin-top:26px">Si el botón no abre, copia esta dirección:<br>${esc(liga)}</p>
</div>`.trim();
  return { asunto, html };
}

// Tres intentos. La Idempotency-Key hace que Resend no duplique el correo si el
// primer intento sí salió pero la respuesta se perdió en el camino.
async function enviarResend({ para, asunto, html, clave }) {
  let ultimo;
  for (let intento = 1; intento <= 3; intento++) {
    try {
      const r = await fetch('https://api.resend.com/emails', {
        method: 'POST',
        headers: { Authorization: `Bearer ${RESEND}`, 'Content-Type': 'application/json', 'Idempotency-Key': clave },
        body: JSON.stringify({ from: FROM, to: [para], reply_to: RESPONDER_A, subject: asunto, html }),
      });
      const data = await r.json().catch(() => ({}));
      if (r.ok) return data.id || null;
      ultimo = new Error(`Resend ${r.status}: ${JSON.stringify(data)}`);
      if (r.status < 500 && r.status !== 429) break; // datos mal: reintentar no ayuda
    } catch (e) { ultimo = e; }
    if (intento < 3) await espera(1500 * intento);
  }
  throw ultimo;
}

// ---------- Handler ----------

export const config = { maxDuration: 60 };

export default async function handler(req, res) {
  try {
    if (!SKEY || !RESEND) return res.status(500).json({ error: 'Faltan SUPABASE_SERVICE_ROLE_KEY o RESEND_API_KEY' });

    const interna = esLlamadaInterna(req);
    if (!interna) {
      const u = await usuarioDeSesion(req);
      if (!u) return res.status(401).json({ error: 'Sesión no válida' });
      if (u.id !== DIRECCION_ID) return res.status(403).json({ error: 'Solo Dirección puede mandar la encuesta' });
    }

    const tipo = String((req.query && req.query.tipo) || 'invitacion').toLowerCase();
    if (!['invitacion', 'recordatorio'].includes(tipo)) {
      return res.status(400).json({ error: 'tipo debe ser invitacion o recordatorio' });
    }
    // Permite revisar a quién le tocaría sin mandar nada: ?simular=1
    const simular = String((req.query && req.query.simular) || '') === '1';

    // El cron se repite cada año. Si nadie ha preparado la encuesta nueva, no manda la vieja:
    // la invitación sale en diciembre del año de la encuesta y el recordatorio en enero del siguiente.
    if (interna && !simular && new Date().getUTCFullYear() !== (tipo === 'invitacion' ? ANIO : ANIO + 1)) {
      return res.status(200).json({ ok: true, enviados: 0, motivo: `La encuesta configurada es la de ${ANIO}; no se manda este año` });
    }

    if (!simular && Date.now() >= new Date(CIERRE_ISO).getTime()) {
      return res.status(200).json({ ok: true, enviados: 0, motivo: 'La encuesta ya cerró' });
    }

    // 1. La encuesta de clima del año en curso.
    const encuestas = await sbGet(`rh_encuestas?anio=eq.${ANIO}&tipo=eq.clima&select=id,nombre&limit=1`);
    if (!encuestas.length) return res.status(404).json({ error: `No hay encuesta de clima ${ANIO} en rh_encuestas` });
    const encuesta = encuestas[0];

    // 2. Quién debe recibirla.
    const empleados = await sbGet('nomina_empleados?activo=eq.true&correo=not.is.null&select=id,nombre,correo&order=orden');

    // 3. A quién ya se le mandó este mismo correo, para no repetirlo.
    const yaEnviados = await sbGet(`rh_encuesta_envios?encuesta_id=eq.${encuesta.id}&tipo=eq.${tipo}&error=is.null&select=empleado_id`);
    const conEnvio = new Set(yaEnviados.map((e) => e.empleado_id));

    // 4. En el recordatorio, fuera quien ya contestó.
    let conRespuesta = new Set();
    let seguroQueFalta = false;
    if (tipo === 'recordatorio') {
      const lista = await yaContestaron();
      if (lista) { conRespuesta = lista; seguroQueFalta = true; }
    }

    const destinatarios = empleados.filter((e) => !conEnvio.has(e.id) && !conRespuesta.has(e.id));

    if (simular) {
      return res.status(200).json({
        simulacion: true, tipo, encuesta: encuesta.nombre,
        enviaria_a: destinatarios.map((e) => ({ nombre: e.nombre, correo: e.correo })),
        omitidos_por_envio_previo: conEnvio.size,
        omitidos_por_ya_contestar: conRespuesta.size,
        consulta_typeform: tipo === 'recordatorio' ? seguroQueFalta : undefined,
      });
    }

    // 5. Uno por uno, para que el fallo de un correo no tumbe los demás.
    const enviados = [];
    const fallidos = [];
    const sinRegistrar = [];
    for (const emp of destinatarios) {
      const nombrePila = String(emp.nombre || '').trim().split(/\s+/)[0] || 'hola';
      const liga = `${APP}/api/rh-encuesta-abrir?e=${encodeURIComponent(emp.id)}`;
      const { asunto, html } = tipo === 'invitacion'
        ? correoInvitacion(nombrePila, liga)
        : correoRecordatorio(nombrePila, liga, seguroQueFalta);
      const registro = { encuesta_id: encuesta.id, empleado_id: emp.id, tipo, correo: emp.correo };
      let fallo = null;
      let proveedorId = null;
      try {
        proveedorId = await enviarResend({ para: emp.correo, asunto, html, clave: `rh-${encuesta.id}-${tipo}-${emp.id}` });
        enviados.push(emp.nombre);
      } catch (err) {
        fallo = String((err && err.message) || err).slice(0, 500);
        fallidos.push({ nombre: emp.nombre, error: fallo });
      }
      // El registro va aparte: que falle la bitácora no convierte en fallido un correo que sí salió.
      try {
        await sbPost('rh_encuesta_envios', [{ ...registro, proveedor_id: proveedorId, error: fallo }]);
      } catch (err) { sinRegistrar.push({ nombre: emp.nombre, error: String((err && err.message) || err) }); }
      await espera(600); // Resend limita los envíos por segundo
    }

    return res.status(200).json({
      ok: fallidos.length === 0, tipo, encuesta: encuesta.nombre,
      enviados: enviados.length, fallidos: fallidos.length,
      detalle: { enviados, fallidos, sinRegistrar },
    });
  } catch (e) {
    return res.status(500).json({ error: String(e.message || e) });
  }
};
