// api/academia-cambiar-asistente.js
//
// Jp, 2026-12-02 — Cambio de asistente con solicitud y autorización.
//
// El caso que lo pidió: pedido #1819, CASTELLANOS MAYA CONSULTORES compró el
// combo y el asistente capturado no era el que iba a tomar el curso. Dulce lo
// pidió por Telegram y se resolvió a mano a medias: le cambiaron el correo al
// registro pero no el nombre, así que a Edith le llegaron dos bienvenidas con
// el nombre de otra persona y en Nodo quedó el usuario mezclado.
//
// La regla de fondo: "Editar participante" CORRIGE datos de la misma persona.
// Meter a OTRA persona no es editar, es REPUNTAR la inscripción a otro
// participante. Renombrar al anterior le borraría la identidad a un registro
// que puede tener otros cursos, asistencias y constancias.
//
// NO toca la factura. El cliente que compró sigue siendo el mismo; lo único
// que cambia es quién toma el curso.
//
// Acciones (POST JSON, campo 'accion'):
//   solicitar  { inscripcion_id, nombre, mail, telefono, motivo }
//   autorizar  { cambio_id }                 -> aplica todo
//   rechazar   { cambio_id, motivo }
//
// Al autorizar, en orden:
//   1. Encuentra o crea al participante correcto (por correo).
//   2. Si el anterior estaba inscrito en Nodo en esa generación, lo quita.
//   3. Repunta la inscripción y limpia las marcas de Nodo.
//   4. Inscribe al nuevo en Nodo (/api/odoo-inscribir).
//   5. Le manda acceso (/api/odoo-acceso-alumno) y bienvenida ya a su nombre.
//   6. Deja bitácora de quién cambió a quién, por qué y quién autorizó.
//
// Candados:
//   - Se niega si la inscripción YA tiene constancia emitida: ese documento
//     está a nombre del anterior y el cambio sería un borrón del expediente.
//   - Avisa (no bloquea) si ya hay asistencias capturadas del anterior.
//   - Una sola solicitud viva por inscripción (índice único en la tabla).
// NUNCA devuelve ni imprime claves.

export const config = { maxDuration: 60 };

const SURL = process.env.SUPABASE_URL || 'https://ydwouspzneacxfixlmmv.supabase.co';
const SKEY = process.env.SUPABASE_SERVICE_ROLE_KEY;
// Los avisos van por donde ya los venimos mandando (Jp, 2026-12-02):
// Capacitación por su grupo de Telegram —es quien opera Nodo y emite
// constancias, y lo primero que necesita saber es que no debe emitir una a
// nombre del anterior—, y Ventas por correo al vendedor de la inscripción,
// igual que las claves de licencia.
const TG_TOKEN = process.env.TELEGRAM_BOT_TOKEN;
const TG_CAPA = process.env.TELEGRAM_CAPACITACION_CHAT_ID || process.env.TELEGRAM_CHAT_ID;
const RESEND = process.env.RESEND_API_KEY;
const FROM_EMAIL = process.env.ACADEMIA_BIENVENIDA_FROM || 'Academia Innovaci <academia@os.innovaci.com.mx>';
const CAPA_EMAIL = process.env.CAPACITACION_EMAIL || 'capacitacion@innovaci.com.mx';
const LOGO_URL = 'https://os.innovaci.com.mx/img/propuesta-logo.png';
const APP_URL = process.env.APP_URL || 'https://os.innovaci.com.mx';

const uuidRe = /^[0-9a-f-]{36}$/i;
const mailRe = /^[^@\s]+@[^@\s]+\.[a-z]{2,}$/i;
const H = () => ({ apikey: SKEY, Authorization: `Bearer ${SKEY}`, 'Content-Type': 'application/json' });
const esc = (t) => String(t == null ? '' : t).replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
const limpio = (v) => String(v == null ? '' : v).trim();

async function usuarioDeSesion(req) {
  const auth = req.headers.authorization || '';
  const token = auth.startsWith('Bearer ') ? auth.slice(7) : '';
  if (!token) return null;
  const r = await fetch(`${SURL}/auth/v1/user`, { headers: { Authorization: `Bearer ${token}`, apikey: SKEY } });
  return r.ok ? r.json() : null;
}
async function sbGet(path) {
  const r = await fetch(`${SURL}/rest/v1/${path}`, { headers: H() });
  if (!r.ok) throw new Error(`Supabase GET ${path} -> ${r.status}: ${(await r.text()).slice(0, 300)}`);
  return r.json();
}
async function sbPost(path, body, prefer) {
  const r = await fetch(`${SURL}/rest/v1/${path}`, {
    method: 'POST', headers: { ...H(), Prefer: prefer || 'return=representation' }, body: JSON.stringify(body),
  });
  const t = await r.text();
  if (!r.ok) throw new Error(`Supabase POST ${path} -> ${r.status}: ${t.slice(0, 300)}`);
  try { return JSON.parse(t); } catch { return null; }
}
async function sbPatch(path, body, prefer) {
  const r = await fetch(`${SURL}/rest/v1/${path}`, {
    method: 'PATCH', headers: { ...H(), Prefer: prefer || 'return=minimal' }, body: JSON.stringify(body),
  });
  if (!r.ok) throw new Error(`Supabase PATCH ${path} -> ${r.status}: ${(await r.text()).slice(0, 300)}`);
  if ((prefer || '').includes('representation')) { try { return JSON.parse(await r.text()); } catch { return null; } }
  return null;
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
function baseUrl(req) {
  const h = req.headers;
  const host = h['x-forwarded-host'] || h.host;
  const proto = h['x-forwarded-proto'] || 'https';
  return `${proto}://${host}`;
}
async function llamarInterno(req, ruta, body) {
  const auth = req.headers.authorization || '';
  const r = await fetch(`${baseUrl(req)}${ruta}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', ...(auth ? { Authorization: auth } : {}) },
    body: JSON.stringify(body),
  });
  const j = await r.json().catch(() => ({}));
  return { status: r.status, ...j };
}
async function telegramCapa(texto) {
  if (!TG_TOKEN || !TG_CAPA) return false;
  const r = await fetch(`https://api.telegram.org/bot${TG_TOKEN}/sendMessage`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ chat_id: TG_CAPA, text: texto, parse_mode: 'HTML', disable_web_page_preview: true }),
  }).catch(() => null);
  return !!(r && r.ok);
}

// Correo al vendedor, con la misma envoltura centrada de tabla anidada que el
// resto de los correos (Outlook ignora max-width en un div).
function correoHtml({ titulo, banda, saludo, cuerpo, pie }) {
  return `<!doctype html><html lang="es"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(titulo)}</title></head>
<body style="margin:0;padding:0;background:#eef2f5;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#eef2f5;padding:24px 12px;">
  <tr><td align="center">
    <table role="presentation" width="600" cellpadding="0" cellspacing="0" style="width:600px;max-width:600px;background:#ffffff;border-radius:14px;overflow:hidden;border:1px solid #e3e9ee;">
      <tr><td align="center" style="padding:26px 24px 10px;background:#ffffff;">
        <img src="${LOGO_URL}" alt="Innovaci" width="180" style="display:block;width:180px;max-width:70%;height:auto;">
      </td></tr>
      <tr><td align="center" style="background:#0D2240;padding:16px 24px;">
        <div style="font-family:Arial,Helvetica,sans-serif;font-size:19px;font-weight:800;color:#ffffff;">${esc(banda)}</div>
      </td></tr>
      <tr><td style="padding:24px 28px 6px;font-family:Arial,Helvetica,sans-serif;">
        <p style="margin:0 0 14px;font-size:15px;color:#1A2332;line-height:1.6;">${saludo}</p>
        ${cuerpo}
      </td></tr>
      ${pie ? `<tr><td style="padding:4px 28px 10px;font-family:Arial,Helvetica,sans-serif;">
        <p style="margin:0;font-size:13px;color:#5b6b7a;line-height:1.65;">${pie}</p></td></tr>` : ''}
      <tr><td align="center" style="padding:22px 24px 26px;">
        <div style="font-family:Arial,Helvetica,sans-serif;font-size:12px;font-weight:700;color:#0D2240;">Grupo Innovaci</div>
        <div style="font-family:Arial,Helvetica,sans-serif;font-size:11px;color:#8BA0B8;margin-top:2px;">Academia Innovaci · Innovaci OS</div>
      </td></tr>
    </table>
  </td></tr>
</table></body></html>`;
}
function tablaDatos(filas) {
  return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border:1px solid #e3e9ee;border-radius:10px;margin:4px 0 12px;">`
    + filas.map(([k, v]) => `<tr>
        <td style="padding:8px 12px;font-family:Arial,Helvetica,sans-serif;font-size:12px;color:#8BA0B8;border-bottom:1px solid #f0f4f7;width:40%;">${esc(k)}</td>
        <td style="padding:8px 12px;font-family:Arial,Helvetica,sans-serif;font-size:13px;color:#1A2332;border-bottom:1px solid #f0f4f7;">${v}</td>
      </tr>`).join('')
    + `</table>`;
}
async function correoVendedor(vendedorId, asunto, html) {
  if (!RESEND || !vendedorId) return { ok: false, motivo: 'sin vendedor o sin RESEND_API_KEY' };
  let vend = null;
  try { vend = (await sbGet(`usuarios?id=eq.${vendedorId}&select=nombre,email`))[0]; } catch (e) { return { ok: false, motivo: String(e.message) }; }
  if (!vend || !vend.email) return { ok: false, motivo: 'el vendedor no tiene correo registrado' };
  const r = await fetch('https://api.resend.com/emails', {
    method: 'POST', headers: { Authorization: `Bearer ${RESEND}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ from: FROM_EMAIL, to: [vend.email], cc: [CAPA_EMAIL], reply_to: CAPA_EMAIL, subject: asunto, html }),
  }).catch(() => null);
  if (!r || !r.ok) return { ok: false, motivo: 'Resend ' + (r ? r.status : 'sin respuesta'), a: vend.email };
  return { ok: true, a: vend.email, nombre: vend.nombre };
}

const SEL_INSC = 'id,folio,generacion_id,participante_id,odoo_inscrito_at,odoo_partner_id,atencion,vendedor_id,vendedor_nombre_original,'
  + 'participante:participante_id(id,nombre,mail,telefono,cliente_cartera_id,cliente:cliente_cartera_id(razon_social)),'
  + 'generacion:generacion_id(clave,curso:curso_id(nombre))';

async function esDireccion(userId) {
  if (!uuidRe.test(String(userId || ''))) return false;
  const f = await sbGet(`usuarios?id=eq.${userId}&select=rol,activo&limit=1`);
  return !!(f && f[0] && f[0].rol === 'director' && f[0].activo !== false);
}

async function candados(inscripcionId) {
  const [asis, cons] = await Promise.all([
    sbGet(`academia_asistencias?inscripcion_id=eq.${inscripcionId}&select=id`),
    sbGet(`academia_constancias?inscripcion_id=eq.${inscripcionId}&select=id,folio,estatus`),
  ]);
  return { asistencias: (asis || []).length, constancias: (cons || []).length, constancia_folios: (cons || []).map((c) => c.folio) };
}

export default async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ ok: false, error: 'Método no permitido' });
  try {
    if (!SKEY) return res.status(200).json({ ok: false, error: 'Falta SUPABASE_SERVICE_ROLE_KEY' });
    const u = await usuarioDeSesion(req);
    if (!u) return res.status(401).json({ ok: false, error: 'No autorizado' });

    const body = req.body && typeof req.body === 'object' ? req.body : JSON.parse(req.body || '{}');
    const accion = limpio(body.accion);
    const quien = String(u.email || '');
    const quienId = u.id || null;

    // ---------------------------------------------------------------- SOLICITAR
    if (accion === 'solicitar') {
      const insId = limpio(body.inscripcion_id);
      if (!uuidRe.test(insId)) return res.status(400).json({ ok: false, error: 'Falta inscripcion_id' });
      const nombre = limpio(body.nombre), mail = limpio(body.mail).toLowerCase(), tel = limpio(body.telefono);
      const motivo = limpio(body.motivo);
      if (nombre.length < 5) return res.status(400).json({ ok: false, error: 'Falta el nombre completo del asistente correcto.' });
      if (!mailRe.test(mail)) return res.status(400).json({ ok: false, error: 'El correo del asistente no es válido.' });
      if (motivo.length < 5) return res.status(400).json({ ok: false, error: 'Escribe el motivo del cambio: es lo que va a autorizar Dirección.' });

      const filas = await sbGet(`academia_inscripciones?id=eq.${insId}&select=${SEL_INSC}`);
      const insc = filas && filas[0];
      if (!insc) return res.status(404).json({ ok: false, error: 'La inscripción no existe.' });

      const c = await candados(insId);
      if (c.constancias) {
        return res.status(200).json({
          ok: false,
          error: `No se puede cambiar el asistente: ya se emitió constancia (${c.constancia_folios.join(', ')}) a nombre de ${insc.participante?.nombre || 'el asistente actual'}. Ese documento ya salió; el cambio tendría que resolverse cancelando y reemitiendo, con Dirección de por medio.`,
        });
      }

      const p = insc.participante || {};
      let fila;
      try {
        fila = await sbPost('academia_cambios_asistente', [{
          inscripcion_id: insId,
          participante_antes_id: p.id || null,
          nombre_antes: p.nombre || null, mail_antes: p.mail || null, telefono_antes: p.telefono || null,
          nombre_nuevo: nombre, mail_nuevo: mail, telefono_nuevo: tel || null,
          motivo, estado: 'pendiente',
          solicitado_por: quienId, solicitado_por_nombre: quien,
          tenia_asistencias: c.asistencias, tenia_constancias: c.constancias,
        }]);
      } catch (e) {
        if (/duplicate key|idx_cambios_asistente_una_viva/i.test(String(e.message))) {
          return res.status(200).json({ ok: false, error: 'Ya hay una solicitud de cambio de asistente pendiente para esta inscripción.' });
        }
        throw e;
      }
      const cambio = fila && fila[0];

      const curso = `${insc.generacion?.curso?.nombre || ''} · ${insc.generacion?.clave || ''}`.trim();
      const cuenta = insc.participante?.cliente?.razon_social || '';

      // 1) Capacitación, por su grupo de Telegram: es quien opera Nodo y emite
      //    constancias, y lo urgente es que no emita una a nombre del anterior.
      const tg = await telegramCapa(`🔁 <b>Cambio de asistente — pendiente de autorización</b>\n\n`
        + `Inscripción: <b>${esc(insc.folio)}</b>\n`
        + (curso ? `Curso: ${esc(curso)}\n` : '')
        + (cuenta ? `Cuenta: ${esc(cuenta)}\n` : '')
        + `Asistente actual: ${esc(p.nombre || '—')} (${esc(p.mail || '—')})\n`
        + `Asistente correcto: <b>${esc(nombre)}</b> (${esc(mail)})\n`
        + `Motivo: ${esc(motivo)}\n`
        + (c.asistencias ? `\n⚠️ Ya hay ${c.asistencias} asistencia(s) capturada(s) del asistente actual.\n` : '')
        + `\n<b>No emitan constancia de esta inscripción hasta que se resuelva.</b>\n`
        + `\nLo pidió: ${esc(quien)} · Lo autoriza Dirección, en su pantalla General.`);

      // 2) Ventas, por correo al vendedor de la inscripción — salvo que sea
      //    quien lo está pidiendo, para no mandarle su propio aviso.
      let mailVend = { ok: false, motivo: 'lo pidió el mismo vendedor' };
      const vendEmail = (insc.vendedor_id ? ((await sbGet(`usuarios?id=eq.${insc.vendedor_id}&select=email`))[0] || {}).email : '') || '';
      if (!vendEmail || vendEmail.toLowerCase() !== quien.toLowerCase()) {
        mailVend = await correoVendedor(insc.vendedor_id,
          `🔁 Cambio de asistente en proceso — ${insc.folio}`,
          correoHtml({
            titulo: 'Cambio de asistente en proceso',
            banda: '🔁 Cambio de asistente en proceso',
            saludo: `Se pidió cambiar al asistente de una inscripción de tu cartera. Está <strong>pendiente de autorización de Dirección</strong>.`,
            cuerpo: tablaDatos([
              ['Inscripción', `<strong>${esc(insc.folio)}</strong>`],
              ...(curso ? [['Curso', esc(curso)]] : []),
              ...(cuenta ? [['Cuenta', esc(cuenta)]] : []),
              ['Asistente actual', esc(p.nombre || '—')],
              ['Asistente correcto', `<strong>${esc(nombre)}</strong><br>${esc(mail)}${tel ? ' · ' + esc(tel) : ''}`],
              ['Motivo', esc(motivo)],
              ['Lo pidió', esc(quien)],
            ]),
            pie: `La factura <strong>no cambia</strong>: el cliente que compró sigue siendo el mismo. Cuando se autorice, el sistema inscribe al asistente correcto y le manda sus accesos. Puedes seguirlo en <a href="${APP_URL}" style="color:#00A99D;">Innovaci OS</a>.`,
          }));
      }

      if (tg && cambio) await sbPatch(`academia_cambios_asistente?id=eq.${cambio.id}`, { telegram_avisado_at: new Date().toISOString() });

      return res.status(200).json({ ok: true, cambio_id: cambio && cambio.id, estado: 'pendiente',
        avisos: { telegram_capacitacion: tg, correo_vendedor: mailVend }, candados: c });
    }

    // Candado (Jp, 2026-12-23): autorizar y rechazar es sólo de Dirección. La
    // pantalla ya escondía los botones, pero eso no basta: aquí se revisa el rol
    // en la base. Si no se puede comprobar, no se deja pasar.
    if ((accion === 'autorizar' || accion === 'rechazar') && !(await esDireccion(quienId))) {
      return res.status(403).json({ ok: false, error: 'Sólo Dirección puede autorizar o rechazar un cambio de asistente.' });
    }

    // ---------------------------------------------------------------- RECHAZAR
    if (accion === 'rechazar') {
      const cid = limpio(body.cambio_id);
      if (!uuidRe.test(cid)) return res.status(400).json({ ok: false, error: 'Falta cambio_id' });
      const filas = await sbGet(`academia_cambios_asistente?id=eq.${cid}&select=*`);
      const cam = filas && filas[0];
      if (!cam) return res.status(404).json({ ok: false, error: 'La solicitud no existe.' });
      if (cam.estado !== 'pendiente') return res.status(200).json({ ok: false, error: `La solicitud ya está en "${cam.estado}".` });
      const motivoRech = limpio(body.motivo);
      await sbPatch(`academia_cambios_asistente?id=eq.${cid}`, {
        estado: 'rechazado', resuelto_por: quienId, resuelto_por_nombre: quien,
        resuelto_at: new Date().toISOString(), resolucion_motivo: motivoRech || null,
      });
      const insR = (await sbGet(`academia_inscripciones?id=eq.${cam.inscripcion_id}&select=${SEL_INSC}`))[0] || {};
      const tgR = await telegramCapa(`🚫 <b>Cambio de asistente rechazado</b>\n\n`
        + `Inscripción: <b>${esc(insR.folio || '—')}</b>\n`
        + `Se pedía: ${esc(cam.nombre_antes || '—')} → ${esc(cam.nombre_nuevo)}\n`
        + (motivoRech ? `Motivo del rechazo: ${esc(motivoRech)}\n` : '')
        + `\nNo cambió nada. El asistente sigue siendo el de siempre.\nLo rechazó: ${esc(quien)}`);
      const mailR = await correoVendedor(insR.vendedor_id,
        `🚫 Cambio de asistente rechazado — ${insR.folio || ''}`,
        correoHtml({
          titulo: 'Cambio de asistente rechazado',
          banda: '🚫 Cambio de asistente rechazado',
          saludo: `Dirección <strong>no autorizó</strong> el cambio de asistente que se había pedido. No cambió nada: el asistente sigue siendo el que ya estaba.`,
          cuerpo: tablaDatos([
            ['Inscripción', `<strong>${esc(insR.folio || '—')}</strong>`],
            ['Se pedía cambiar a', `${esc(cam.nombre_antes || '—')} → ${esc(cam.nombre_nuevo)}`],
            ...(motivoRech ? [['Motivo del rechazo', esc(motivoRech)]] : []),
            ['Lo rechazó', esc(quien)],
          ]),
          pie: `Si hace falta, puedes volver a pedirlo desde la ficha de la inscripción con la información corregida.`,
        }));
      return res.status(200).json({ ok: true, estado: 'rechazado', avisos: { telegram_capacitacion: tgR, correo_vendedor: mailR } });
    }

    // ---------------------------------------------------------------- AUTORIZAR
    if (accion !== 'autorizar') return res.status(400).json({ ok: false, error: 'accion debe ser solicitar, autorizar o rechazar.' });

    const cid = limpio(body.cambio_id);
    if (!uuidRe.test(cid)) return res.status(400).json({ ok: false, error: 'Falta cambio_id' });

    const camFilas = await sbGet(`academia_cambios_asistente?id=eq.${cid}&select=*`);
    const cam = camFilas && camFilas[0];
    if (!cam) return res.status(404).json({ ok: false, error: 'La solicitud no existe.' });
    if (cam.estado !== 'pendiente') return res.status(200).json({ ok: false, error: `La solicitud ya está en "${cam.estado}".` });

    const insFilas = await sbGet(`academia_inscripciones?id=eq.${cam.inscripcion_id}&select=${SEL_INSC}`);
    const insc = insFilas && insFilas[0];
    if (!insc) return res.status(404).json({ ok: false, error: 'La inscripción ya no existe.' });

    // Los candados se vuelven a evaluar AHORA: entre la solicitud y la
    // autorización pudo emitirse una constancia.
    const c = await candados(cam.inscripcion_id);
    if (c.constancias) {
      await sbPatch(`academia_cambios_asistente?id=eq.${cid}`, {
        estado: 'error', resuelto_por: quienId, resuelto_por_nombre: quien, resuelto_at: new Date().toISOString(),
        resolucion_motivo: `Se emitió constancia (${c.constancia_folios.join(', ')}) antes de autorizar.`,
      });
      return res.status(200).json({ ok: false, error: `Ya se emitió constancia (${c.constancia_folios.join(', ')}). No se aplicó el cambio.` });
    }

    const anterior = insc.participante || {};
    const mail = String(cam.mail_nuevo).toLowerCase();
    const pasos = [];

    // 1) El participante correcto: si ya existe uno con ese correo se reusa
    //    (es la misma persona y así conserva su historia); si no, se crea.
    //    El cliente de cartera se hereda de la inscripción: quien compró no cambia.
    let nuevo = null;
    const yaHay = await sbGet(`academia_participantes?mail=eq.${encodeURIComponent(mail)}&select=id,nombre,mail,telefono&limit=1`);
    if (yaHay && yaHay[0] && yaHay[0].id !== anterior.id) {
      nuevo = yaHay[0];
      pasos.push({ paso: 'participante', resultado: 'reusado', id: nuevo.id, nombre: nuevo.nombre });
      // Si el que existía traía el nombre mal escrito, se le pone el capturado.
      if (cam.nombre_nuevo && nuevo.nombre !== cam.nombre_nuevo) {
        await sbPatch(`academia_participantes?id=eq.${nuevo.id}`, { nombre: cam.nombre_nuevo, ...(cam.telefono_nuevo ? { telefono: cam.telefono_nuevo } : {}) });
        pasos.push({ paso: 'participante', resultado: 'nombre actualizado', de: nuevo.nombre, a: cam.nombre_nuevo });
      }
    } else if (yaHay && yaHay[0] && yaHay[0].id === anterior.id) {
      // El correo ya es el de este registro: no es un cambio de persona, es
      // una corrección de nombre sobre el mismo registro. Se permite sólo si
      // ese registro no tiene OTRAS inscripciones, porque entonces sí sería
      // renombrar a alguien con historia.
      const otras = await sbGet(`academia_inscripciones?participante_id=eq.${anterior.id}&id=neq.${cam.inscripcion_id}&select=id,folio`);
      if ((otras || []).length) {
        await sbPatch(`academia_cambios_asistente?id=eq.${cid}`, {
          estado: 'error', resuelto_por: quienId, resuelto_por_nombre: quien, resuelto_at: new Date().toISOString(),
          resolucion_motivo: 'El correo nuevo ya es el del asistente actual, y ese registro tiene otras inscripciones.',
        });
        return res.status(200).json({
          ok: false,
          error: `El correo ${mail} ya es el del asistente actual, y ese registro tiene ${otras.length} inscripción(es) más (${otras.map((o) => o.folio).join(', ')}). Renombrarlo cambiaría la identidad de esas otras. Captura un correo distinto para el asistente correcto, o resuélvelo en esas inscripciones también.`,
        });
      }
      await sbPatch(`academia_participantes?id=eq.${anterior.id}`, { nombre: cam.nombre_nuevo, ...(cam.telefono_nuevo ? { telefono: cam.telefono_nuevo } : {}) });
      nuevo = { id: anterior.id, nombre: cam.nombre_nuevo, mail, telefono: cam.telefono_nuevo };
      pasos.push({ paso: 'participante', resultado: 'corregido en el mismo registro', id: anterior.id });
    } else {
      const creado = await sbPost('academia_participantes', [{
        nombre: cam.nombre_nuevo, mail, telefono: cam.telefono_nuevo || null,
        cliente_cartera_id: anterior.cliente_cartera_id || null,
      }]);
      nuevo = creado && creado[0];
      pasos.push({ paso: 'participante', resultado: 'creado', id: nuevo && nuevo.id, nombre: cam.nombre_nuevo });
    }
    if (!nuevo || !nuevo.id) return res.status(200).json({ ok: false, error: 'No se pudo resolver el participante correcto.' });

    const cambioDePersona = nuevo.id !== anterior.id;

    // 2) Si cambia la persona y el anterior estaba en Nodo, se le quita ESTE
    //    curso. No se le tocan los demás ni se desactiva su usuario.
    if (cambioDePersona && insc.odoo_inscrito_at && insc.odoo_partner_id) {
      try {
        const URL_ = String(process.env.ODOO_URL || '').trim().replace(/\/+$/, '');
        const DB = String(process.env.ODOO_DB || '').trim();
        const LOGIN = String(process.env.ODOO_LOGIN || '').trim();
        const KEY = String(process.env.ODOO_API_KEY || '').trim();
        if (URL_ && DB && LOGIN && KEY) {
          const uid = await rpc(URL_, 'common', 'authenticate', [DB, LOGIN, KEY, {}]);
          const call = (m, me, a, kw) => rpc(URL_, 'object', 'execute_kw', [DB, uid, KEY, m, me, a, kw || {}]);
          const ligas = await sbGet(`academia_generacion_odoo?generacion_id=eq.${insc.generacion_id}&select=odoo_channel_id`);
          const canales = (ligas || []).map((x) => Number(x.odoo_channel_id)).filter(Boolean);
          if (canales.length) {
            const miembros = await call('slide.channel.partner', 'search_read',
              [[['partner_id', '=', insc.odoo_partner_id], ['channel_id', 'in', canales]]], { fields: ['id'] });
            const mids = (miembros || []).map((m) => m.id);
            if (mids.length) await call('slide.channel.partner', 'unlink', [mids]);
            pasos.push({ paso: 'nodo_quitar_anterior', quitados: mids.length, partner_id: insc.odoo_partner_id });
          }
        }
      } catch (e) {
        pasos.push({ paso: 'nodo_quitar_anterior', error: String((e && e.message) || e) });
      }
    }

    // 3) Repuntar la inscripción. Las marcas de Nodo se limpian para que la
    //    inscripción se vuelva a hacer a nombre del correcto.
    await sbPatch(`academia_inscripciones?id=eq.${cam.inscripcion_id}`, {
      participante_id: nuevo.id,
      ...(cambioDePersona ? { odoo_inscrito_at: null, odoo_partner_id: null, odoo_channel_id: null, odoo_error: null } : {}),
      atencion: { ...(insc.atencion || {}), cambio_asistente_at: new Date().toISOString(), cambio_asistente_por: quien },
    });
    pasos.push({ paso: 'inscripcion', resultado: 'repuntada', de: anterior.nombre, a: nuevo.nombre });

    // 4) Inscribir al correcto en Nodo.
    const ins = await llamarInterno(req, '/api/odoo-inscribir', { inscripcion_ids: [cam.inscripcion_id] });
    pasos.push({ paso: 'nodo_inscribir', ok: !!ins.ok, inscritos: ins.inscritos, errores: ins.errores });

    // 5) Acceso y bienvenida, ya a su nombre.
    const acc = await llamarInterno(req, '/api/odoo-acceso-alumno', { inscripcion_id: cam.inscripcion_id });
    pasos.push({ paso: 'correo_acceso', ok: !!acc.ok, caso: acc.caso, error: acc.error });
    const bien = await llamarInterno(req, '/api/academia-bienvenida-enviar', { inscripcion_id: cam.inscripcion_id, caso: acc.caso || null });
    pasos.push({ paso: 'correo_bienvenida', ok: !!bien.ok, error: bien.error });

    // 6) Bitácora.
    const ahora = new Date().toISOString();
    await sbPatch(`academia_cambios_asistente?id=eq.${cid}`, {
      estado: 'aplicado', participante_nuevo_id: nuevo.id,
      resuelto_por: quienId, resuelto_por_nombre: quien, resuelto_at: ahora,
      aplicado_at: ahora, resultado: { pasos, cambio_de_persona: cambioDePersona },
    });

    const cursoA = `${insc.generacion?.curso?.nombre || ''} · ${insc.generacion?.clave || ''}`.trim();
    const cuentaA = insc.participante?.cliente?.razon_social || '';
    const fallas = pasos.filter((x) => x.error || x.ok === false);

    const tgA = await telegramCapa(`✅ <b>Cambio de asistente aplicado</b>\n\n`
      + `Inscripción: <b>${esc(insc.folio)}</b>\n`
      + (cursoA ? `Curso: ${esc(cursoA)}\n` : '')
      + (cuentaA ? `Cuenta: ${esc(cuentaA)}\n` : '')
      + `${esc(anterior.nombre || '—')} → <b>${esc(nuevo.nombre)}</b>\n`
      + `${esc(mail)}${cam.telefono_nuevo ? ' · ' + esc(cam.telefono_nuevo) : ''}\n`
      + `\nYa se le mandó acceso y bienvenida a su nombre, y la constancia sale con este nombre.\n`
      + (cambioDePersona ? `El anterior quedó fuera de este curso en Odoo (sus otros cursos no se tocaron).\n` : '')
      + (fallas.length ? `\n⚠️ Quedó por revisar: ${esc(fallas.map((x) => x.paso).join(', '))}\n` : '')
      + `\nAutorizó: ${esc(quien)}`);

    const mailA = await correoVendedor(insc.vendedor_id,
      `✅ Cambio de asistente aplicado — ${insc.folio}`,
      correoHtml({
        titulo: 'Cambio de asistente aplicado',
        banda: '✅ Cambio de asistente aplicado',
        saludo: `Dirección autorizó el cambio. La inscripción ya quedó a nombre del asistente correcto y <strong>ya se le mandaron sus accesos y su bienvenida</strong>.`,
        cuerpo: tablaDatos([
          ['Inscripción', `<strong>${esc(insc.folio)}</strong>`],
          ...(cursoA ? [['Curso', esc(cursoA)]] : []),
          ...(cuentaA ? [['Cuenta', esc(cuentaA)]] : []),
          ['Asistente anterior', esc(anterior.nombre || '—')],
          ['Asistente ahora', `<strong>${esc(nuevo.nombre)}</strong><br>${esc(mail)}${cam.telefono_nuevo ? ' · ' + esc(cam.telefono_nuevo) : ''}`],
          ['Autorizó', esc(quien)],
        ]),
        pie: `La factura <strong>no cambió</strong>: el cliente que compró sigue siendo el mismo. La constancia saldrá a nombre del asistente nuevo.`
          + (fallas.length ? ` <strong>Ojo:</strong> quedó por revisar ${esc(fallas.map((x) => x.paso).join(', '))} — Capacitación ya está enterada.` : ''),
      }));

    return res.status(200).json({ ok: true, estado: 'aplicado', participante_id: nuevo.id, cambio_de_persona: cambioDePersona,
      pasos, avisos: { telegram_capacitacion: tgA, correo_vendedor: mailA } });
  } catch (e) {
    return res.status(500).json({ ok: false, error: String((e && e.message) || e) });
  }
}
