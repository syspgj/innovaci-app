// api/facturacion-avisar-telegram.js
//
// Avisa al canal de Telegram "INN - Facturación - Validación de pagos" cada
// vez que un vendedor envía una solicitud de factura desde la app (Jp,
// 2026-11-06). Best-effort: si falla, la solicitud ya quedó guardada.
//
// Cómo se usa:
//   1. Coloca este archivo en  api/facturacion-avisar-telegram.js  del repo.
//   2. Variables de entorno en Vercel (ya existen las dos primeras):
//        SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, TELEGRAM_BOT_TOKEN
//      Nueva:
//        TELEGRAM_FACTURACION_CHAT_ID  → id del canal (empieza con -100…)
//   3. El bot (el mismo de Capacitación) debe ser ADMINISTRADOR del canal con
//      permiso para publicar mensajes.
//   4. No lleva entrada en vercel.json (no es un cron).
//
// Entrada (POST JSON): { solicitud_id }  — requiere sesión (Bearer token).
// Salida: { ok:true } | { ok:false, error }

const SUPABASE_URL = process.env.SUPABASE_URL;
const SKEY = process.env.SUPABASE_SERVICE_ROLE_KEY;
const BOT = process.env.TELEGRAM_BOT_TOKEN;
const CHAT = process.env.TELEGRAM_FACTURACION_CHAT_ID;

const mxn = (n) => Number(n || 0).toLocaleString('es-MX', { style: 'currency', currency: 'MXN' });

async function sesionValida(req) {
  const auth = req.headers.authorization || '';
  const token = auth.startsWith('Bearer ') ? auth.slice(7) : '';
  if (!token) return false;
  const r = await fetch(`${SUPABASE_URL}/auth/v1/user`, { headers: { Authorization: `Bearer ${token}`, apikey: SKEY } });
  return r.ok;
}

async function sbGet(path) {
  const r = await fetch(`${SUPABASE_URL}/rest/v1/${path}`, { headers: { apikey: SKEY, Authorization: `Bearer ${SKEY}` } });
  if (!r.ok) throw new Error(`Supabase GET ${path} -> ${r.status}: ${await r.text()}`);
  return r.json();
}

async function sbPatch(path, body) {
  await fetch(`${SUPABASE_URL}/rest/v1/${path}`, {
    method: 'PATCH',
    headers: { apikey: SKEY, Authorization: `Bearer ${SKEY}`, 'content-type': 'application/json', Prefer: 'return=minimal' },
    body: JSON.stringify(body),
  });
}

// Jp, 2026-12-08: enviar al canal y devolver el message_id, para poder
// responder después EN EL MISMO HILO (timbres entregados, factura emitida).
async function enviarTelegram(texto, responderA) {
  const payload = { chat_id: CHAT, text: texto, disable_web_page_preview: true };
  if (responderA) {
    payload.reply_to_message_id = Number(responderA);
    payload.allow_sending_without_reply = true; // si borraron el original, se manda suelto
  }
  const r = await fetch(`https://api.telegram.org/bot${BOT}/sendMessage`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || !j.ok) return { ok: false, error: 'Telegram: ' + JSON.stringify(j).slice(0, 300) };
  return { ok: true, message_id: j.result && j.result.message_id };
}

export default async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ ok: false, error: 'Método no permitido' });
  try {
    if (!SUPABASE_URL || !SKEY) return res.status(200).json({ ok: false, error: 'Falta SUPABASE_URL o SUPABASE_SERVICE_ROLE_KEY' });
    if (!BOT) return res.status(200).json({ ok: false, error: 'Falta TELEGRAM_BOT_TOKEN' });
    if (!CHAT) return res.status(200).json({ ok: false, error: 'Falta TELEGRAM_FACTURACION_CHAT_ID' });
    if (!(await sesionValida(req))) return res.status(401).json({ ok: false, error: 'Sesión no válida' });

    const body = req.body && typeof req.body === 'object' ? req.body : JSON.parse(req.body || '{}');
    const id = String(body.solicitud_id || '');
    if (!/^[0-9a-f-]{36}$/i.test(id)) return res.status(400).json({ ok: false, error: 'Falta solicitud_id' });

    const s = (await sbGet(`solicitudes_factura?id=eq.${id}&select=*`))[0];
    if (!s) return res.status(200).json({ ok: false, error: 'No se encontró la solicitud' });

    // Jp, 2026-11-17: aviso de solicitud de cancelación de una factura ya emitida
    if (String(body.evento || '') === 'cancelacion') {
      const C = [];
      C.push('🚫 SOLICITUD DE CANCELACIÓN DE FACTURA');
      C.push('');
      C.push(`Solicita: ${s.cancelacion_solicitada_por || s.vendedor_nombre || '—'}`);
      C.push(`Cliente: ${s.cliente_nombre || '—'}${s.num_cliente ? ' (#' + s.num_cliente + ')' : ''}`);
      C.push(`Factura: ${(s.factura_serie || '') + (s.factura_folio || '') || '—'} · ${mxn(s.monto_total)}`);
      if (s.concepto) C.push(`Concepto: ${s.concepto}`);
      C.push(`Motivo: ${s.cancelacion_motivo || '—'}`);
      if (s.cancelacion_sustituye) C.push('Se emitirá una factura nueva que la sustituye.');
      if (s.pago_validado) C.push('⚠️ El pago ya estaba validado: solo Dirección puede registrar la cancelación.');
      if (s.academia && s.academia.inscrito_at) C.push('🎓 Hay alumnos inscritos en Academia: Capacitación debe revisar su acceso.');
      C.push('');
      C.push('Administración: cancela en SAE/SAT y regístralo en Innovaci OS › Solicitudes de factura › "Registrar cancelación".');
      const rc = await fetch(`https://api.telegram.org/bot${BOT}/sendMessage`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ chat_id: CHAT, text: C.join('\n'), disable_web_page_preview: true }),
      });
      if (!rc.ok) return res.status(200).json({ ok: false, error: 'Telegram: ' + (await rc.text()).slice(0, 300) });
      return res.status(200).json({ ok: true });
    }

    // ── Jp, 2026-12-08: seguimiento EN EL MISMO HILO de la solicitud ────────
    // Cuando se valida el pago, se entregan timbres o se registra la factura,
    // se responde al mensaje original en vez de mandar uno suelto, para que en
    // el canal quede toda la historia de esa venta junta.
    if (String(body.evento || '') === 'seguimiento') {
      const S = [];
      const tipo = String(body.tipo || '');
      if (tipo === 'timbres') S.push('🎟 TIMBRES ENTREGADOS');
      else if (tipo === 'licencias') S.push('🔑 LICENCIAS ENTREGADAS');
      else if (tipo === 'factura') S.push('🧾 FACTURA EMITIDA');
      else if (tipo === 'pago') S.push('✅ PAGO VALIDADO');
      else S.push('ℹ️ ACTUALIZACIÓN');
      S.push('');
      S.push(`Cliente: ${s.cliente_nombre || '—'}${s.num_cliente ? ' (#' + s.num_cliente + ')' : ''}`);
      if (s.concepto) S.push(`Concepto: ${String(s.concepto).slice(0, 200)}`);

      if (tipo === 'timbres') {
        const paquetes = Array.isArray(body.paquetes) ? body.paquetes : [];
        if (paquetes.length) {
          S.push('');
          paquetes.forEach((p) => S.push(`• ${Number(p.cantidad || 0).toLocaleString('es-MX')} timbres — serie ${p.clave || '—'}`));
          const suma = paquetes.reduce((a, p) => a + (Number(p.cantidad) || 0), 0);
          S.push(`Total entregado: ${suma.toLocaleString('es-MX')} timbres en ${paquetes.length} paquete(s).`);
        }
        if (Array.isArray(body.faltantes) && body.faltantes.length) {
          S.push('');
          S.push(`⚠️ FALTA entregar: ${body.faltantes.map((c) => Number(c).toLocaleString('es-MX') + ' timbres').join(' + ')} — no hay paquetes disponibles.`);
        }
      }

      // Jp, 2026-12-08: claves de licencia de prepago (NOI Asistente y demás).
      if (tipo === 'licencias') {
        const claves = Array.isArray(body.claves) ? body.claves : [];
        if (claves.length) {
          S.push('');
          claves.forEach((c) => {
            const det = [c.producto, c.plan].filter(Boolean).join(' · ');
            S.push(`• ${c.clave}${det ? ' — ' + det : ''}${c.activar_antes ? ' · activar antes del ' + c.activar_antes : ''}`);
          });
          S.push(`Entregadas: ${claves.length}${body.pedidas ? ' de ' + body.pedidas : ''}.`);
        }
        if (Number(body.faltan) > 0) {
          S.push('');
          S.push(`⚠️ FALTAN ${body.faltan} clave(s) — todavía no llegan de Aspel. Cárgalas con "Cargar claves de Aspel".`);
        }
      }

      if (tipo === 'factura' || s.factura_folio) {
        const fol = (s.factura_serie || '') + (s.factura_folio || '');
        if (fol) S.push(`Factura: ${fol}${s.facturada_por ? ' · emitida por ' + s.facturada_por : ''}`);
      }
      if (tipo === 'factura') {
        S.push(`Total facturado: ${mxn(s.monto_total)}`);
        if (s.factura_uuid) S.push(`UUID: ${s.factura_uuid}`);
        S.push(s.pago_validado ? 'Pago ya validado.' : `Pago pendiente${s.fecha_pago_esperada ? ' — pagará el ' + s.fecha_pago_esperada : ''}.`);
      }
      if (tipo === 'pago') {
        S.push(`Monto: ${mxn(s.pago_monto || s.monto_total)}${s.pago_fecha ? ' · ' + s.pago_fecha : ''}${s.pago_banco ? ' · ' + s.pago_banco : ''}`);
        if (s.pago_validado_por) S.push(`Validó: ${s.pago_validado_por}`);
      }

      const env2 = await enviarTelegram(S.join('\n'), s.telegram_message_id);
      if (!env2.ok) return res.status(200).json({ ok: false, error: env2.error });
      return res.status(200).json({ ok: true, respondido_en_hilo: !!s.telegram_message_id });
    }

    const conPago = s.tipo === 'con_pago';
    const L = [];
    L.push(conPago ? '🧾 NUEVA SOLICITUD DE FACTURA — pago por validar' : '🧾 NUEVA SOLICITUD DE FACTURA — liberar pago');
    L.push('');
    L.push(`Vendedor: ${s.vendedor_nombre || '—'}`);
    L.push(`Cliente: ${s.cliente_nombre || '—'}${s.num_cliente ? ' (#' + s.num_cliente + ')' : ''}`);
    if (s.cotizacion_sae) L.push(`Cotización: ${s.cotizacion_sae}`);
    if (s.concepto) L.push(`Concepto: ${s.concepto}`);
    L.push(`Total a facturar: ${mxn(s.monto_total)}`);
    if (s.forma_pago || s.metodo_pago) L.push(`Pago: ${[s.metodo_pago, s.forma_pago].filter(Boolean).join(' / ')}`);
    if (conPago && s.pago_monto) L.push(`Depósito: ${mxn(s.pago_monto)} el ${s.pago_fecha || '—'}${s.pago_hora ? ' ' + String(s.pago_hora).slice(0, 5) : ''}`);
    if (!conPago && s.fecha_pago_esperada) L.push(`Pagará el: ${s.fecha_pago_esperada}`);
    if (s.notas) L.push(`Notas: ${String(s.notas).slice(0, 300)}`);
    if (s.crm_link) L.push(`CRM: ${s.crm_link}`);
    if (s.precio_alerta === 'requiere_autorizacion') {
      L.push('');
      L.push('⛔ MONTO POR DEBAJO DEL PERMITIDO — no validar pago ni facturar hasta que Dirección autorice.');
      if (s.precio_detalle && s.precio_detalle.resumen) L.push(String(s.precio_detalle.resumen).slice(0, 500));
    }
    L.push('');
    L.push('Revisar en Innovaci OS › Solicitudes de factura.');

    const env = await enviarTelegram(L.join('\n'));
    if (!env.ok) return res.status(200).json({ ok: false, error: env.error });
    // Se guarda el hilo para poder responder aquí mismo más adelante.
    if (env.message_id) {
      try { await sbPatch(`solicitudes_factura?id=eq.${id}`, { telegram_message_id: env.message_id, telegram_chat_id: String(CHAT) }); } catch (e) {}
    }
    return res.status(200).json({ ok: true, message_id: env.message_id });
  } catch (e) {
    return res.status(200).json({ ok: false, error: String(e?.message || e) });
  }
}
