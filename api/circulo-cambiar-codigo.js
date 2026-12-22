// api/circulo-cambiar-codigo.js
//
// Jp, 2026-12-22: le pone un código de acceso nuevo a un socio del Círculo y se
// lo manda por correo en el mismo paso, para que nadie se quede sin entrar.
//
// Solo lo puede usar Dirección (el usuario de Jp), con su sesión.
// Body: { membresia_id }            -> cambia el código y manda el correo
//       { membresia_id, prueba:true } -> manda una muestra a Jp; no cambia nada
//
// Si el correo no sale, el socio conserva su código anterior.
// El código nunca se escribe en la bitácora ni en los registros de Vercel.

import { randomInt, randomUUID } from 'node:crypto';

const SURL = process.env.SUPABASE_URL;
const SKEY = process.env.SUPABASE_SERVICE_ROLE_KEY;
const RESEND = process.env.RESEND_API_KEY;
const FROM = process.env.CIRCULO_FROM_EMAIL || 'Círculo Innovaci <circulo@os.innovaci.com.mx>';
const RESPONDER_A = 'capacitacion@innovaci.com.mx';
const DIRECCION_ID = '8fc06d18-a74a-49f5-a5ad-ff9068b6f304';
const PORTAL_URL = 'https://os.innovaci.com.mx/circulo-portal.html';
const LOGO_URL = 'https://os.innovaci.com.mx/circulo-insignia.png';

const espera = (ms) => new Promise((ok) => setTimeout(ok, ms));
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const H = () => ({ apikey: SKEY, Authorization: `Bearer ${SKEY}`, 'Content-Type': 'application/json' });

// Mismo estilo que circulo-admin.html: 6 caracteres, sin 0/O ni 1/I.
function generarCodigo() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let out = '';
  for (let i = 0; i < 6; i++) out += chars[randomInt(chars.length)];
  return out;
}

async function usuarioDeSesion(req) {
  const auth = req.headers.authorization || '';
  const token = auth.startsWith('Bearer ') ? auth.slice(7) : '';
  if (!token) return null;
  const r = await fetch(`${SURL}/auth/v1/user`, { headers: { Authorization: `Bearer ${token}`, apikey: SKEY } });
  return r.ok ? r.json() : null;
}

async function leerMembresia(id) {
  const r = await fetch(`${SURL}/rest/v1/circulo_membresias?id=eq.${id}&select=id,nombre,email,codigo_acceso`, { headers: H() });
  if (!r.ok) throw new Error(`No se pudo leer la membresía (${r.status})`);
  return (await r.json())[0] || null;
}

// Solo cambia si el código sigue siendo el que leímos: dos clics no se pisan.
async function cambiarCodigo(id, de, a) {
  const r = await fetch(`${SURL}/rest/v1/circulo_membresias?id=eq.${id}&codigo_acceso=eq.${encodeURIComponent(de)}`, {
    method: 'PATCH',
    headers: { ...H(), Prefer: 'return=representation' },
    body: JSON.stringify({ codigo_acceso: a }),
  });
  if (!r.ok) throw new Error(`No se pudo guardar el código (${r.status})`);
  return (await r.json()).length === 1;
}

async function anotarBitacora(id, nombre) {
  try {
    await fetch(`${SURL}/rest/v1/bitacora_movimientos`, {
      method: 'POST',
      headers: H(),
      body: JSON.stringify({
        tabla: 'circulo_membresias', registro_id: id, accion: 'cambio', usuario_id: DIRECCION_ID, usuario_nombre: 'Josué Peña',
        campos: ['codigo_acceso'], despues: { socio: nombre, nota: 'Código de acceso cambiado y enviado por correo' },
      }),
    });
  } catch (e) { /* el cambio ya quedó: la bitácora no lo detiene */ }
}

export function construirCorreo({ nombre, email, codigo }) {
  const pila = (nombre || '').trim().split(/\s+/)[0] || '';
  const asunto = 'Tu nuevo código de acceso al Círculo Innovaci';
  const html = `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f4f6f8;">
  <tr><td align="center" style="padding:24px 12px;">
  <table role="presentation" width="600" cellpadding="0" cellspacing="0" style="width:100%;max-width:600px;font-family:Arial,Helvetica,sans-serif;">
    <tr><td style="background:#0D2240;border-radius:14px 14px 0 0;padding:32px 24px;text-align:center;">
      <img src="${LOGO_URL}" alt="Círculo Innovaci" width="110" height="110" style="width:110px;height:110px;margin-bottom:14px;">
      <div style="font-size:25px;font-weight:800;color:#fff;">Tienes un código nuevo</div>
    </td></tr>
    <tr><td style="background:#fff;padding:32px 28px;">
      <div style="font-size:16px;color:#1A2332;line-height:1.6;margin-bottom:22px;">
        Hola${pila ? ' ' + esc(pila) : ''}:<br><br>
        Reforzamos la seguridad del portal y cambiamos tu código. Desde hoy entras con este:
      </div>
      <div style="background:#eefaf9;border:1px dashed #00A99D;border-radius:10px;padding:20px 22px;margin-bottom:22px;">
        <div style="font-size:12px;font-weight:700;color:#007d74;text-transform:uppercase;letter-spacing:.05em;margin-bottom:8px;">Tu código nuevo</div>
        <div style="font-family:'Courier New',monospace;font-size:32px;font-weight:700;color:#0D2240;letter-spacing:.08em;">${esc(codigo)}</div>
        <div style="font-size:14px;color:#5b6b7a;margin-top:10px;">Tu correo es el mismo: <strong>${esc(email)}</strong></div>
      </div>
      <div style="text-align:center;margin-bottom:24px;">
        <a href="${PORTAL_URL}" style="display:inline-block;background:#007d74;color:#fff;text-decoration:none;font-weight:700;font-size:17px;padding:15px 36px;border-radius:9px;">Entrar al portal</a>
      </div>
      <div style="font-size:14.5px;color:#46586a;line-height:1.6;">
        Tu código anterior ya no funciona. Tu membresía, tus cursos y tus beneficios siguen igual.<br><br>
        ¿Tienes dudas? Responde a este correo y te ayudamos.
      </div>
    </td></tr>
    <tr><td style="text-align:center;padding:18px 20px;font-size:12px;color:#6b7f93;">Grupo Innovaci</td></tr>
  </table>
  </td></tr>
</table>`;
  return { asunto, html };
}

// Tres intentos con la misma clave: si el primero sí salió, Resend no lo repite.
async function enviar({ para, asunto, html }) {
  const clave = `circulo-codigo-${randomUUID()}`;
  let ultimo;
  for (let intento = 1; intento <= 3; intento++) {
    try {
      const r = await fetch('https://api.resend.com/emails', {
        method: 'POST',
        headers: { Authorization: `Bearer ${RESEND}`, 'Content-Type': 'application/json', 'Idempotency-Key': clave },
        body: JSON.stringify({ from: FROM, to: [para], reply_to: RESPONDER_A, subject: asunto, html }),
      });
      if (r.ok) return;
      const d = await r.json().catch(() => ({}));
      ultimo = new Error(`Resend ${r.status}: ${d.message || 'sin detalle'}`);
      if (r.status < 500 && r.status !== 429) break;
    } catch (e) { ultimo = e; }
    if (intento < 3) await espera(1200 * intento);
  }
  throw ultimo;
}

export const config = { maxDuration: 60 };

export default async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ ok: false, error: 'Método no permitido' });
  if (!SURL || !SKEY || !RESEND) return res.status(500).json({ ok: false, error: 'Falta configuración en Vercel' });
  try {
    const u = await usuarioDeSesion(req);
    if (!u || !u.id) return res.status(401).json({ ok: false, error: 'Inicia sesión de nuevo' });
    if (u.id !== DIRECCION_ID) return res.status(403).json({ ok: false, error: 'Solo Dirección puede cambiar códigos' });

    const body = req.body && typeof req.body === 'object' ? req.body : JSON.parse(req.body || '{}');
    const id = String(body.membresia_id || '');
    if (!/^[0-9a-f-]{36}$/i.test(id)) return res.status(400).json({ ok: false, error: 'Falta el socio' });
    const m = await leerMembresia(id);
    if (!m) return res.status(404).json({ ok: false, error: 'No se encontró al socio' });

    if (body.prueba === true) {
      const c = construirCorreo({ nombre: m.nombre, email: m.email, codigo: 'ABC234' });
      await enviar({ para: u.email, asunto: `[PRUEBA] ${c.asunto}`, html: c.html });
      return res.status(200).json({ ok: true, prueba: true, enviado_a: u.email });
    }

    if (!m.email || !m.codigo_acceso) return res.status(400).json({ ok: false, error: 'El socio no tiene correo o código registrado' });
    const nuevo = generarCodigo();
    if (!(await cambiarCodigo(id, m.codigo_acceso, nuevo))) {
      return res.status(409).json({ ok: false, error: 'El código cambió mientras tanto. Cierra la ficha y vuelve a abrirla.' });
    }
    try {
      const c = construirCorreo({ nombre: m.nombre, email: m.email, codigo: nuevo });
      await enviar({ para: m.email, asunto: c.asunto, html: c.html });
    } catch (e) {
      let regreso = false;
      try { regreso = await cambiarCodigo(id, nuevo, m.codigo_acceso); } catch (_) { /* se avisa abajo */ }
      return res.status(502).json({
        ok: false, conserva_anterior: regreso,
        error: regreso
          ? `No salió el correo, así que conserva su código anterior. ${e.message}`
          : `No salió el correo y el código sí cambió. Abre la ficha y mándale el código nuevo por WhatsApp. ${e.message}`,
      });
    }
    await anotarBitacora(id, m.nombre);
    return res.status(200).json({ ok: true, enviado_a: m.email });
  } catch (e) {
    return res.status(500).json({ ok: false, error: String(e?.message || e) });
  }
}
