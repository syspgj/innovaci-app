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
const TG_TOKEN = process.env.TELEGRAM_BOT_TOKEN;
const TG_CHAT = process.env.TELEGRAM_CHAT_DIPLOMADOS || process.env.TELEGRAM_CHAT_ID;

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
async function telegram(texto) {
  if (!TG_TOKEN || !TG_CHAT) return false;
  const r = await fetch(`https://api.telegram.org/bot${TG_TOKEN}/sendMessage`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ chat_id: TG_CHAT, text: texto, parse_mode: 'HTML', disable_web_page_preview: true }),
  }).catch(() => null);
  return !!(r && r.ok);
}

const SEL_INSC = 'id,folio,generacion_id,participante_id,odoo_inscrito_at,odoo_partner_id,atencion,'
  + 'participante:participante_id(id,nombre,mail,telefono,cliente_cartera_id)';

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

      const aviso = `🔁 <b>Cambio de asistente — requiere autorización</b>\n\n`
        + `Inscripción: <b>${esc(insc.folio)}</b>\n`
        + `Asistente actual: ${esc(p.nombre || '—')} (${esc(p.mail || '—')})\n`
        + `Asistente correcto: <b>${esc(nombre)}</b> (${esc(mail)})\n`
        + `Motivo: ${esc(motivo)}\n`
        + (c.asistencias ? `\n⚠️ Ya hay ${c.asistencias} asistencia(s) capturada(s) del asistente actual.\n` : '')
        + `\nLo pidió: ${esc(quien)}\nAutoriza en la app, en la ficha de la inscripción.`;
      const ok = await telegram(aviso);
      if (ok && cambio) await sbPatch(`academia_cambios_asistente?id=eq.${cambio.id}`, { telegram_avisado_at: new Date().toISOString() });

      return res.status(200).json({ ok: true, cambio_id: cambio && cambio.id, estado: 'pendiente', avisos: { telegram: ok }, candados: c });
    }

    // ---------------------------------------------------------------- RECHAZAR
    if (accion === 'rechazar') {
      const cid = limpio(body.cambio_id);
      if (!uuidRe.test(cid)) return res.status(400).json({ ok: false, error: 'Falta cambio_id' });
      const filas = await sbGet(`academia_cambios_asistente?id=eq.${cid}&select=*`);
      const cam = filas && filas[0];
      if (!cam) return res.status(404).json({ ok: false, error: 'La solicitud no existe.' });
      if (cam.estado !== 'pendiente') return res.status(200).json({ ok: false, error: `La solicitud ya está en "${cam.estado}".` });
      await sbPatch(`academia_cambios_asistente?id=eq.${cid}`, {
        estado: 'rechazado', resuelto_por: quienId, resuelto_por_nombre: quien,
        resuelto_at: new Date().toISOString(), resolucion_motivo: limpio(body.motivo) || null,
      });
      return res.status(200).json({ ok: true, estado: 'rechazado' });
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

    await telegram(`✅ <b>Cambio de asistente aplicado</b>\n\n`
      + `Inscripción: <b>${esc(insc.folio)}</b>\n`
      + `${esc(anterior.nombre || '—')} → <b>${esc(nuevo.nombre)}</b> (${esc(mail)})\n`
      + `Autorizó: ${esc(quien)}\n`
      + `Ya se le mandó acceso y bienvenida a su nombre.`);

    return res.status(200).json({ ok: true, estado: 'aplicado', participante_id: nuevo.id, cambio_de_persona: cambioDePersona, pasos });
  } catch (e) {
    return res.status(500).json({ ok: false, error: String((e && e.message) || e) });
  }
}
