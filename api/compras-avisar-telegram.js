// api/compras-avisar-telegram.js
//
// Jp, 2026-12-09: avisos de las solicitudes de compra al canal INN - Compras.
// El primero lleva todo lo que Compras necesita para pagar (lo mismo que hoy
// se escribe a mano en Telegram) y guarda el id del mensaje; los siguientes
// —autorizada, pagada, recibida, entregada— responden EN ESE MISMO HILO, para
// que la historia de la compra quede junta y nadie pregunte en qué va.
//
// Env: SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, TELEGRAM_BOT_TOKEN,
//      TELEGRAM_COMPRAS_CHAT_ID (si falta, cae a TELEGRAM_FACTURACION_CHAT_ID).

const SUPABASE_URL = process.env.SUPABASE_URL;
const SKEY = process.env.SUPABASE_SERVICE_ROLE_KEY;
const BOT = process.env.TELEGRAM_BOT_TOKEN;
const CHAT = process.env.TELEGRAM_COMPRAS_CHAT_ID || process.env.TELEGRAM_FACTURACION_CHAT_ID;

const mxn = (n) => '$' + Number(n || 0).toLocaleString('es-MX', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

async function sesionValida(req) {
  const auth = req.headers.authorization || '';
  const token = auth.startsWith('Bearer ') ? auth.slice(7) : '';
  if (!token) return false;
  const r = await fetch(`${SUPABASE_URL}/auth/v1/user`, { headers: { Authorization: `Bearer ${token}`, apikey: SKEY } });
  return r.ok;
}
async function sbGet(path) {
  const r = await fetch(`${SUPABASE_URL}/rest/v1/${path}`, { headers: { apikey: SKEY, Authorization: `Bearer ${SKEY}` } });
  if (!r.ok) throw new Error(`Supabase ${r.status}: ${(await r.text()).slice(0, 200)}`);
  return r.json();
}
async function sbPatch(path, body) {
  await fetch(`${SUPABASE_URL}/rest/v1/${path}`, {
    method: 'PATCH',
    headers: { apikey: SKEY, Authorization: `Bearer ${SKEY}`, 'content-type': 'application/json', Prefer: 'return=minimal' },
    body: JSON.stringify(body),
  });
}
async function enviar(texto, responderA) {
  const payload = { chat_id: CHAT, text: texto, disable_web_page_preview: true };
  if (responderA) { payload.reply_to_message_id = Number(responderA); payload.allow_sending_without_reply = true; }
  const r = await fetch(`https://api.telegram.org/bot${BOT}/sendMessage`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || !j.ok) return { ok: false, error: JSON.stringify(j).slice(0, 250) };
  return { ok: true, message_id: j.result && j.result.message_id };
}

export default async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ ok: false, error: 'Método no permitido' });
  try {
    if (!BOT || !CHAT) return res.status(200).json({ ok: false, error: 'Faltan TELEGRAM_BOT_TOKEN o el chat de Compras' });
    if (!(await sesionValida(req))) return res.status(401).json({ ok: false, error: 'Sesión no válida' });
    const body = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body || {});
    const id = String(body.compra_id || '');
    if (!/^[0-9a-f-]{36}$/i.test(id)) return res.status(400).json({ ok: false, error: 'Falta compra_id' });

    const c = (await sbGet(`compras_solicitudes?id=eq.${id}&select=*,proveedor:proveedor_id(nombre,rfc,contacto_nombre,contacto_correo,banco,cuenta,clabe),venta:solicitud_factura_id(factura_serie,factura_folio,monto_total)`))[0];
    if (!c) return res.status(200).json({ ok: false, error: 'No encontré la compra' });
    const p = c.proveedor || {}, v = c.venta || {};
    const estado = String(body.estado || c.estado);
    const partidas = Array.isArray(c.partidas) ? c.partidas : [];

    // Rentas y sistemas Aspel: sin costo ni datos de pago; los hace Dirección en el
    // portal. El CDA no se manda al chat, se ve en la app.
    const MOV = { renovar: 'Renovar la serie que ya le rentamos', renta_nueva: 'Renta nueva, todavía no tiene serie', actualizar: 'Actualizar su licencia', usuarios: 'Agregar usuarios a su licencia' };
    if (c.aspel) {
      const serie = (c.respuesta && c.respuesta.serie) || c.aspel.serie;
      const que = partidas.map((x) => `${x.cantidad || 1} ${x.descripcion || ''}`).join('\n');
      const A = {
        solicitada: ['🛒 RENTA O SISTEMA ASPEL ' + (c.folio || ''), '', MOV[c.aspel.movimiento] || '', que, '', `Cliente: ${c.cliente_nombre || '—'}`, serie ? `Serie: ${serie}` : null, v.factura_folio ? `Venta: ${(v.factura_serie || '') + v.factura_folio} · ${mxn(v.monto_total)}` : null, c.notas ? `Nota: ${c.notas}` : null, '', `Solicita: ${c.created_por_nombre || c.vendedor_nombre || '—'}. Contéstala en Innovaci OS › Finanzas › Compras.`],
        datos: ['🔑 YA ESTÁN LA SERIE O EL CDA', '', `${c.folio || ''} · ${c.cliente_nombre || '—'}`, serie ? `Serie: ${serie}` : 'Falta la serie.', c.aspel.cda ? 'El CDA está en la app.' : 'Falta el CDA.', '', 'Contéstala en Innovaci OS › Finanzas › Compras.'],
        recibida: ['✅ YA ESTÁ LISTA', '', `${c.folio || ''} · ${c.cliente_nombre || '—'}`, que, '', `Los datos están en Innovaci OS › Compras. ${c.vendedor_nombre || 'El vendedor'} le avisa al cliente.`],
        entregada: ['🚚 ENTREGADA AL CLIENTE', '', `${c.folio || ''} · ${c.cliente_nombre || '—'}`, `Entregó: ${c.entregada_por || '—'}.`],
      }[estado];
      if (!A) return res.status(200).json({ ok: true, omitido: true });
      const e1 = await enviar(A.filter((x) => x !== null).join('\n'), estado === 'solicitada' ? null : c.telegram_message_id);
      if (!e1.ok) return res.status(200).json({ ok: false, error: e1.error });
      if (estado === 'solicitada' && e1.message_id) await sbPatch(`compras_solicitudes?id=eq.${id}`, { telegram_message_id: e1.message_id });
      return res.status(200).json({ ok: true, message_id: e1.message_id });
    }

    // Primer aviso: todo lo necesario para pagar.
    if (estado === 'solicitada') {
      const L = [];
      L.push('🛒 SOLICITUD DE COMPRA ' + (c.folio || ''));
      L.push('');
      partidas.forEach((x) => L.push(`${x.cantidad || 1} ${x.descripcion || ''}${x.sku ? ' · ' + x.sku : ''}${/^https:\/\//.test(x.url || '') ? '\n' + x.url : ''}`));
      L.push('');
      L.push(`Para el cliente: ${c.cliente_nombre || '—'}`);
      if (v.factura_folio) L.push(`Venta: ${(v.factura_serie || '') + v.factura_folio} · ${mxn(v.monto_total)}`);
      L.push(`Monto a pagar${c.es_licencia ? ' (estimado)' : ''}: ${mxn(c.monto)}`);
      if (v.monto_total) {
        const u = Number(v.monto_total) - Number(c.monto);
        L.push(`Utilidad: ${mxn(u)} (${((u / Number(v.monto_total)) * 100).toFixed(1)}%)`);
      }
      L.push('');
      L.push(`Proveedor: ${p.nombre || '—'}${p.rfc ? ' · RFC ' + p.rfc : ''}`);
      if (p.contacto_nombre || p.contacto_correo) L.push(`Contacto: ${[p.contacto_nombre, p.contacto_correo].filter(Boolean).join(' · ')}`);
      if (c.factura_proveedor) L.push(`Factura: ${c.factura_proveedor}`);
      if (c.cotizacion_proveedor) L.push(`Cotización: ${c.cotizacion_proveedor}`);
      if (p.banco || p.clabe) {
        L.push('');
        L.push('DATOS PARA DEPÓSITO');
        if (p.banco) L.push(p.banco);
        if (p.cuenta) L.push(`CTA: ${p.cuenta}`);
        if (p.clabe) L.push(`CLABE: ${p.clabe}`);
      }
      if (c.crm_link) { L.push(''); L.push(`CRM: ${c.crm_link}`); }
      if (c.notas) { L.push(''); L.push(`Nota: ${c.notas}`); }
      L.push('');
      L.push(`Solicita: ${c.created_por_nombre || c.vendedor_nombre || '—'}. Autorízala en Innovaci OS › Finanzas › Compras.`);
      const env = await enviar(L.join('\n'));
      if (!env.ok) return res.status(200).json({ ok: false, error: env.error });
      if (env.message_id) await sbPatch(`compras_solicitudes?id=eq.${id}`, { telegram_message_id: env.message_id });
      return res.status(200).json({ ok: true, message_id: env.message_id });
    }

    // Seguimiento: responde en el hilo del primer aviso.
    const T = {
      autorizada: ['✅ COMPRA AUTORIZADA', `Autorizó: ${c.autorizada_por || '—'}. Ya se puede pagar.`],
      pagada: ['💳 PAGADA AL PROVEEDOR', `Pagó: ${c.pagada_por || '—'}${c.pago_referencia ? ' · ref ' + c.pago_referencia : ''}.${c.fact_egreso_id ? ' El egreso quedó registrado en Finanzas.' : ' ⚠️ El egreso NO se registró: captúralo a mano.'}${c.comprobante_pago_path ? '\nEl comprobante está en la app: Compras → esta solicitud → 📎 Comprobante de pago. Descárgalo de ahí para mandárselo al proveedor.' : '\n⚠️ Falta subir el comprobante de la transferencia.'}`],
      recibida: [c.es_licencia ? '🔑 LICENCIA RECIBIDA' : '📦 PRODUCTO RECIBIDO', `${c.es_licencia ? 'La clave ya está en Innovaci OS › Compras.' : 'Ya llegó.'} Falta entregarlo a ${c.cliente_nombre || 'el cliente'} — ${c.vendedor_nombre || 'el vendedor'} lo confirma al entregarlo.`],
      entregada: ['🚚 ENTREGADO AL CLIENTE', `Entregó: ${c.entregada_por || '—'}. Compra cerrada.`],
      cancelada: ['🚫 COMPRA CANCELADA', `Canceló: ${c.cancelada_por || '—'}${c.cancelada_motivo ? ' · ' + c.cancelada_motivo : ''}.`],
    }[estado];
    if (!T) return res.status(200).json({ ok: true, omitido: true });

    const S = [T[0], '', `${c.folio || ''} · ${c.cliente_nombre || '—'} · ${mxn(c.monto)}`,
      partidas.map((x) => `${x.cantidad || 1} ${x.descripcion || ''}`).join(' · '), '', T[1]];
    const env2 = await enviar(S.filter((x) => x !== undefined).join('\n'), c.telegram_message_id);
    if (!env2.ok) return res.status(200).json({ ok: false, error: env2.error });
    return res.status(200).json({ ok: true, en_hilo: !!c.telegram_message_id });
  } catch (e) {
    return res.status(200).json({ ok: false, error: String(e?.message || e) });
  }
}
