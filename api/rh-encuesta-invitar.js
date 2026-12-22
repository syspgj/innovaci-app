// api/rh-encuesta-invitar.js
//
// Manda la invitación de la encuesta de cierre a todo el equipo (Jp, 2026-12-21).
// La encuesta vive en Typeform; este endpoint solo reparte la liga por correo y
// deja constancia de a quién se le mandó y cuándo.
//
// Dos modos, por query string:
//   ?tipo=invitacion    → a todos los activos con correo (es el default)
//   ?tipo=recordatorio  → solo a quien NO tenga respuesta registrada
//
// Cada persona recibe su propia liga con el campo oculto "empleado" = su id de
// nomina_empleados, para poder cruzar la respuesta sin depender de cómo escriba
// su nombre.
//
// Es idempotente: si ya hay un envío de ese tipo para esa persona y esa encuesta,
// no se repite. Así un cron que se dispare dos veces no manda el correo dos veces.
//
// Lo llama el cron de Vercel (Authorization: Bearer CRON_SECRET) o Dirección
// desde la app con su sesión.
//
// Variables: SUPABASE_SERVICE_ROLE_KEY, RESEND_API_KEY, CRON_SECRET,
//            RH_ENCUESTA_FROM (opcional), RH_ENCUESTA_URL (opcional).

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

const FECHA_CIERRE = process.env.RH_ENCUESTA_CIERRE || 'el domingo 10 de enero';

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
  <p>Es una encuesta de unos quince minutos. <strong>Lleva tu nombre</strong>, la leo yo y nadie más, y sirve para dos cosas: decidir qué cambiamos en ${ANIO + 1} y tener una plática contigo este mes.</p>
  <p>Te pido dos cosas. La primera, que la contestes con honestidad aunque algo no me vaya a gustar: lo que necesito es lo que de verdad piensas, no lo que crees que quiero oír. La segunda, que te tomes los quince minutos de corrido; las respuestas de una palabra no me sirven para nada.</p>
  <p style="margin:28px 0">
    <a href="${esc(liga)}" style="background:#0F6FA3;color:#fff;text-decoration:none;padding:13px 26px;border-radius:7px;font-weight:600;display:inline-block">Contestar la encuesta</a>
  </p>
  <p>Tienes hasta ${esc(FECHA_CIERRE)}. A fin de febrero les presento los resultados y qué vamos a hacer con ellos, incluido lo que no vamos a poder hacer y por qué.</p>
  <p>Gracias,<br>Josué</p>
  <p style="color:#7b8794;font-size:12px;margin-top:26px">Si el botón no abre, copia esta dirección:<br>${esc(liga)}</p>
</div>`.trim();
  return { asunto, html };
}

function correoRecordatorio(nombrePila, liga) {
  const asunto = 'Te faltan 15 minutos';
  const html = `
<div style="font-family:-apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif;font-size:15px;line-height:1.6;color:#1d2b36;max-width:560px">
  <p>Hola ${esc(nombrePila)},</p>
  <p>Todavía no me llega tu encuesta de cierre y me interesa que esté la de todos, no solo la de los que contestan rápido.</p>
  <p style="margin:28px 0">
    <a href="${esc(liga)}" style="background:#0F6FA3;color:#fff;text-decoration:none;padding:13px 26px;border-radius:7px;font-weight:600;display:inline-block">Contestar la encuesta</a>
  </p>
  <p>Cierra ${esc(FECHA_CIERRE)}. Si ya la contestaste, ignora este correo. Y si algo te está impidiendo contestarla, dime y lo vemos.</p>
  <p>Josué</p>
  <p style="color:#7b8794;font-size:12px;margin-top:26px">Si el botón no abre, copia esta dirección:<br>${esc(liga)}</p>
</div>`.trim();
  return { asunto, html };
}

async function enviarResend({ para, asunto, html }) {
  const r = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { Authorization: `Bearer ${RESEND}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ from: FROM, to: [para], reply_to: RESPONDER_A, subject: asunto, html }),
  });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(`Resend ${r.status}: ${JSON.stringify(data)}`);
  return data.id || null;
}

// ---------- Handler ----------

module.exports = async (req, res) => {
  try {
    if (!SKEY || !RESEND) return res.status(500).json({ error: 'Faltan SUPABASE_SERVICE_ROLE_KEY o RESEND_API_KEY' });

    const interna = esLlamadaInterna(req);
    if (!interna) {
      const u = await usuarioDeSesion(req);
      if (!u) return res.status(401).json({ error: 'Sesión no válida' });
    }

    const tipo = String((req.query && req.query.tipo) || 'invitacion').toLowerCase();
    if (!['invitacion', 'recordatorio'].includes(tipo)) {
      return res.status(400).json({ error: 'tipo debe ser invitacion o recordatorio' });
    }
    // Permite revisar a quién le tocaría sin mandar nada: ?simular=1
    const simular = String((req.query && req.query.simular) || '') === '1';

    // 1. La encuesta de clima del año en curso.
    const encuestas = await sbGet(`rh_encuestas?anio=eq.${ANIO}&tipo=eq.clima&select=id,nombre&limit=1`);
    if (!encuestas.length) return res.status(404).json({ error: `No hay encuesta de clima ${ANIO} en rh_encuestas` });
    const encuesta = encuestas[0];

    // 2. Quién debe recibirla.
    const empleados = await sbGet('nomina_empleados?activo=eq.true&correo=not.is.null&select=id,nombre,correo&order=orden');

    // 3. A quién ya se le mandó este mismo correo, para no repetirlo.
    const yaEnviados = await sbGet(`rh_encuesta_envios?encuesta_id=eq.${encuesta.id}&tipo=eq.${tipo}&select=empleado_id`);
    const conEnvio = new Set(yaEnviados.map((e) => e.empleado_id));

    // 4. En el recordatorio, fuera quien ya contestó.
    let conRespuesta = new Set();
    if (tipo === 'recordatorio') {
      const resp = await sbGet(`rh_encuesta_respuestas?encuesta_id=eq.${encuesta.id}&select=empleado_id`);
      conRespuesta = new Set(resp.map((r) => r.empleado_id).filter(Boolean));
    }

    const destinatarios = empleados.filter((e) => !conEnvio.has(e.id) && !conRespuesta.has(e.id));

    if (simular) {
      return res.status(200).json({
        simulacion: true, tipo, encuesta: encuesta.nombre,
        enviaria_a: destinatarios.map((e) => ({ nombre: e.nombre, correo: e.correo })),
        omitidos_por_envio_previo: conEnvio.size,
        omitidos_por_ya_contestar: conRespuesta.size,
      });
    }

    // 5. Uno por uno, para que el fallo de un correo no tumbe los demás.
    const enviados = [];
    const fallidos = [];
    for (const emp of destinatarios) {
      const nombrePila = String(emp.nombre || '').trim().split(/\s+/)[0] || 'hola';
      const liga = `${FORM_URL}?empleado=${encodeURIComponent(emp.id)}`;
      const { asunto, html } = tipo === 'invitacion'
        ? correoInvitacion(nombrePila, liga)
        : correoRecordatorio(nombrePila, liga);
      try {
        const proveedorId = await enviarResend({ para: emp.correo, asunto, html });
        await sbPost('rh_encuesta_envios', [{
          encuesta_id: encuesta.id, empleado_id: emp.id, tipo,
          correo: emp.correo, proveedor_id: proveedorId,
        }]);
        enviados.push(emp.nombre);
      } catch (err) {
        fallidos.push({ nombre: emp.nombre, error: String(err.message || err) });
        // Se deja constancia del fallo para poder reintentar sólo esos.
        try {
          await sbPost('rh_encuesta_envios', [{
            encuesta_id: encuesta.id, empleado_id: emp.id, tipo,
            correo: emp.correo, error: String(err.message || err).slice(0, 500),
          }]);
        } catch (_) { /* si ni el registro se puede guardar, el resultado ya lo reporta */ }
      }
    }

    return res.status(200).json({
      ok: true, tipo, encuesta: encuesta.nombre,
      enviados: enviados.length, fallidos: fallidos.length,
      detalle: { enviados, fallidos },
    });
  } catch (e) {
    return res.status(500).json({ error: String(e.message || e) });
  }
};
