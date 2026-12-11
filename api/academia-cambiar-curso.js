// api/academia-cambiar-curso.js
//
// Jp, 2026-12-11 — Cambiar la GENERACIÓN (el curso) de una inscripción.
//
// El caso que lo pidió: ARQUIDIOCESIS DE TOLUCA. Carolina cotizó y facturó
// bien el Taller de Cierre de Año con NOI (el CFDI INN820 dice NOI), pero al
// mandar la solicitud a factura en el OS seleccionó el taller de COI. El
// alumno quedó inscrito en el curso equivocado, en el canal equivocado de
// Odoo, y con un correo de bienvenida que decía COI.
//
// Antes de esto sólo se arreglaba con SQL a mano. "🔁 Cambiar asistente" NO
// sirve para esto: ése es para cuando es OTRA PERSONA la que va a tomar el
// curso. Aquí la persona es la correcta y el curso es el equivocado.
//
// NO toca la factura ni el ingreso. Cuando el error estuvo sólo en la captura
// del OS (el CFDI ya dice el curso correcto), el ingreso no se mueve: por eso
// el candado de abajo compara el concepto del CFDI y la pantalla obliga a
// decir explícitamente si la factura ya dice el curso nuevo. Si el CFDI
// también salió mal, eso NO se arregla aquí: se cancela y se refactura.
//
// Qué hace, en orden:
//   1. Candados (constancia emitida, generación destino, no es la misma).
//   2. Quita al alumno del canal viejo en Odoo (slide.channel.partner).
//   3. Repunta la inscripción: generación nueva, folio nuevo de esa
//      generación, limpia las marcas de Odoo y la marca de bienvenida.
//   4. Corrige la solicitud de factura de origen (generación y bitácora; el
//      concepto sólo si se pidió).
//   5. Reinscribe en Odoo en el canal nuevo.
//   6. Reenvía la bienvenida, que es el correo que traía el nombre del curso
//      equivocado. Los accesos NO se reenvían: usuario y contraseña son los
//      mismos, no cambia la persona.
//   7. Bitácora en la inscripción + aviso a Capacitación por Telegram y al
//      vendedor por correo.
//
// NUNCA devuelve ni imprime claves.

export const config = { maxDuration: 60 };

const SURL = process.env.SUPABASE_URL || 'https://ydwouspzneacxfixlmmv.supabase.co';
const SKEY = process.env.SUPABASE_SERVICE_ROLE_KEY;
const TG_TOKEN = process.env.TELEGRAM_BOT_TOKEN;
const TG_CAPA = process.env.TELEGRAM_CAPACITACION_CHAT_ID || process.env.TELEGRAM_CHAT_ID;
const RESEND = process.env.RESEND_API_KEY;
const FROM_EMAIL = process.env.ACADEMIA_BIENVENIDA_FROM || 'Academia Innovaci <academia@os.innovaci.com.mx>';
const CAPA_EMAIL = process.env.CAPACITACION_EMAIL || 'capacitacion@innovaci.com.mx';
const LOGO_URL = 'https://os.innovaci.com.mx/img/propuesta-logo.png';

const uuidRe = /^[0-9a-f-]{36}$/i;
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
async function sbPatch(path, body) {
  const r = await fetch(`${SURL}/rest/v1/${path}`, {
    method: 'PATCH', headers: { ...H(), Prefer: 'return=minimal' }, body: JSON.stringify(body),
  });
  if (!r.ok) throw new Error(`Supabase PATCH ${path} -> ${r.status}: ${(await r.text()).slice(0, 300)}`);
  return null;
}
async function sbRpc(fn, args) {
  const r = await fetch(`${SURL}/rest/v1/rpc/${fn}`, { method: 'POST', headers: H(), body: JSON.stringify(args) });
  const t = await r.text();
  if (!r.ok) throw new Error(`Supabase RPC ${fn} -> ${r.status}: ${t.slice(0, 300)}`);
  try { return JSON.parse(t); } catch { return t; }
}
async function rpcOdoo(url, service, method, args) {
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
  return `${h['x-forwarded-proto'] || 'https'}://${h['x-forwarded-host'] || h.host}`;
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

const SEL_INSC = 'id,folio,generacion_id,participante_id,nivel_acceso,odoo_inscrito_at,odoo_partner_id,odoo_channel_id,'
  + 'atencion,observaciones,vendedor_id,vendedor_nombre_original,origen_solicitud_id,'
  + 'participante:participante_id(id,nombre,mail,telefono,cliente_cartera_id,cliente:cliente_cartera_id(razon_social)),'
  + 'generacion:generacion_id(id,clave,curso:curso_id(nombre,sistema:sistema_id(clave,codigo_clave)))';
const SEL_GEN = 'id,clave,archivado_manual,curso:curso_id(nombre,sistema:sistema_id(clave,codigo_clave))';

// El folio se arma con el mismo criterio que usa el alta (ver
// fiCrearInscripcionAlumno en index.html): si la clave de la generación ya
// empieza con la clave del sistema, el prefijo va vacío y la función de
// Supabase lo deduce; si no, se le pasa el prefijo que ya traen los folios de
// esa generación.
async function folioNuevo(gen, nivelAcceso) {
  const sis = String(gen?.curso?.sistema?.codigo_clave || gen?.curso?.sistema?.clave || '').toUpperCase();
  const clave = String(gen?.clave || '');
  const auto = !!(clave && sis && clave.toUpperCase().startsWith(sis + '-'));
  let prefijo = '';
  if (!auto) {
    const hermanos = await sbGet(`academia_inscripciones?generacion_id=eq.${gen.id}&folio=not.is.null&select=folio&limit=1`);
    const f = hermanos && hermanos[0] && hermanos[0].folio;
    const m = f ? String(f).match(/^([A-Z0-9]+)-/i) : null;
    prefijo = m ? m[1].toUpperCase() : sis;
    if (!prefijo) throw new Error('No se pudo deducir el prefijo de folio de la generación destino. Inscríbelo a mano.');
  }
  const letra = nivelAcceso === 'premium' ? 'PM' : nivelAcceso === 'plus' ? 'P' : 'E';
  const f = await sbRpc('academia_generar_folio', { p_sistema: prefijo, p_generacion: gen.clave, p_acceso: letra });
  if (!f || typeof f !== 'string') throw new Error('La función de folios no devolvió un folio válido.');
  return f;
}

export default async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ ok: false, error: 'Método no permitido' });
  try {
    if (!SKEY) return res.status(200).json({ ok: false, error: 'Falta SUPABASE_SERVICE_ROLE_KEY' });
    const u = await usuarioDeSesion(req);
    if (!u) return res.status(401).json({ ok: false, error: 'No autorizado' });

    const body = req.body && typeof req.body === 'object' ? req.body : JSON.parse(req.body || '{}');
    const insId = limpio(body.inscripcion_id);
    const genNuevaId = limpio(body.generacion_id_nueva);
    const motivo = limpio(body.motivo);
    const corregirConcepto = body.corregir_concepto === true;
    const conceptoNuevo = limpio(body.concepto_nuevo);
    const quien = String(u.email || '');

    if (!uuidRe.test(insId)) return res.status(400).json({ ok: false, error: 'Falta inscripcion_id' });
    if (!uuidRe.test(genNuevaId)) return res.status(400).json({ ok: false, error: 'Falta la generación destino' });
    if (motivo.length < 5) return res.status(400).json({ ok: false, error: 'Escribe el motivo del cambio: queda en el expediente del alumno.' });

    const insc = (await sbGet(`academia_inscripciones?id=eq.${insId}&select=${SEL_INSC}`))[0];
    if (!insc) return res.status(404).json({ ok: false, error: 'La inscripción no existe.' });
    if (insc.generacion_id === genNuevaId) return res.status(200).json({ ok: false, error: 'Es la misma generación en la que ya está.' });

    const genNueva = (await sbGet(`academia_generaciones?id=eq.${genNuevaId}&select=${SEL_GEN}`))[0];
    if (!genNueva) return res.status(404).json({ ok: false, error: 'La generación destino no existe.' });
    if (genNueva.archivado_manual) return res.status(200).json({ ok: false, error: `La generación ${genNueva.clave} está archivada. Desarchívala primero o elige otra.` });

    // Candado duro: una constancia emitida dice el nombre del curso. Moverlo
    // dejaría un documento que ya salió contradiciendo el expediente.
    const cons = await sbGet(`academia_constancias?inscripcion_id=eq.${insId}&select=folio`);
    if (cons && cons.length) {
      return res.status(200).json({
        ok: false,
        error: `No se puede cambiar el curso: ya se emitió constancia (${cons.map((c) => c.folio).join(', ')}) y ese documento dice el nombre del curso actual. Hay que cancelarla y reemitirla, con Dirección de por medio.`,
      });
    }
    // Candado: no meterlo donde ya está inscrito con otra inscripción.
    const dup = await sbGet(`academia_inscripciones?participante_id=eq.${insc.participante_id}&generacion_id=eq.${genNuevaId}&select=id,folio`);
    if (dup && dup.length) {
      return res.status(200).json({ ok: false, error: `${insc.participante?.nombre || 'El alumno'} ya tiene una inscripción en ${genNueva.clave} (${dup[0].folio}). Se duplicaría.` });
    }

    const pasos = [];
    const genAntesClave = insc.generacion?.clave || '—';
    const genAntesCurso = insc.generacion?.curso?.nombre || '';
    const folioAntes = insc.folio;

    // 1) Folio de la generación nueva, ANTES de mover nada: si falla aquí, no
    //    se tocó la inscripción ni Odoo.
    const folio = await folioNuevo(genNueva, insc.nivel_acceso);
    pasos.push({ paso: 'folio', de: folioAntes, a: folio });

    // 2) Quitarlo del canal viejo en Odoo. Pierde el avance de ese curso, que
    //    es justo lo que se quiere: no era su curso.
    if (insc.odoo_inscrito_at && insc.odoo_partner_id) {
      try {
        const URL_ = String(process.env.ODOO_URL || '').trim().replace(/\/+$/, '');
        const DB = String(process.env.ODOO_DB || '').trim();
        const LOGIN = String(process.env.ODOO_LOGIN || '').trim();
        const KEY = String(process.env.ODOO_API_KEY || '').trim();
        if (!(URL_ && DB && LOGIN && KEY)) throw new Error('Faltan los datos de conexión a Odoo en el servidor.');
        const uid = await rpcOdoo(URL_, 'common', 'authenticate', [DB, LOGIN, KEY, {}]);
        const call = (m, me, a, kw) => rpcOdoo(URL_, 'object', 'execute_kw', [DB, uid, KEY, m, me, a, kw || {}]);
        const ligas = await sbGet(`academia_generacion_odoo?generacion_id=eq.${insc.generacion_id}&select=odoo_channel_id`);
        const canales = (ligas || []).map((x) => Number(x.odoo_channel_id)).filter(Boolean);
        if (insc.odoo_channel_id && !canales.includes(Number(insc.odoo_channel_id))) canales.push(Number(insc.odoo_channel_id));
        if (canales.length) {
          const miembros = await call('slide.channel.partner', 'search_read',
            [[['partner_id', '=', insc.odoo_partner_id], ['channel_id', 'in', canales]]], { fields: ['id'] });
          const mids = (miembros || []).map((m) => m.id);
          if (mids.length) await call('slide.channel.partner', 'unlink', [mids]);
          pasos.push({ paso: 'odoo_quitar_curso_viejo', quitados: mids.length, canales });
        } else {
          pasos.push({ paso: 'odoo_quitar_curso_viejo', quitados: 0, nota: 'la generación anterior no tenía curso ligado en Odoo' });
        }
      } catch (e) {
        pasos.push({ paso: 'odoo_quitar_curso_viejo', error: String((e && e.message) || e) });
      }
    }

    // 3) Repuntar la inscripción. La marca de bienvenida se limpia a propósito
    //    (guardando la anterior) para que se vuelva a mandar con el curso
    //    correcto. La de acceso NO se toca: el usuario y la contraseña son los
    //    mismos, no cambia la persona.
    const ahora = new Date().toISOString();
    const at = { ...(insc.atencion || {}) };
    const bienvPrevia = at.bienvenida_at || null;
    at.bienvenida_at = null;
    at.bienvenida_previa_curso_erroneo = bienvPrevia;
    at.cambio_curso_at = ahora;
    at.cambio_curso_por = quien;
    at.cambio_curso_de = `${genAntesClave} (${folioAntes || '—'})`;
    const bitacora = `${ahora.slice(0, 10)}: curso cambiado de ${genAntesClave} a ${genNueva.clave} por ${quien}. Motivo: ${motivo}`;
    await sbPatch(`academia_inscripciones?id=eq.${insId}`, {
      generacion_id: genNuevaId,
      folio,
      odoo_inscrito_at: null, odoo_channel_id: null, odoo_error: null,
      atencion: at,
      observaciones: insc.observaciones ? `${insc.observaciones} | ${bitacora}` : bitacora,
    });
    pasos.push({ paso: 'inscripcion', resultado: 'repuntada', de: genAntesClave, a: genNueva.clave });

    // 4) La solicitud de factura de origen. El ingreso (fact_ingresos) NO se
    //    toca: si el CFDI salió mal, eso se cancela y se refactura, no se
    //    edita aquí.
    if (insc.origen_solicitud_id) {
      try {
        const sol = (await sbGet(`solicitudes_factura?id=eq.${insc.origen_solicitud_id}&select=id,concepto,academia,factura_folio`))[0];
        if (sol) {
          const ac = { ...(sol.academia || {}) };
          ac.generaciones = [{ id: genNuevaId, clave: genNueva.clave, curso: genNueva.curso?.nombre || '' }];
          ac.resultado = [`✔ ${insc.participante?.nombre || ''} → ${genNueva.clave} (${insc.nivel_acceso}) ${folio}`];
          ac.correccion_curso = `${ahora.slice(0, 10)}: se había capturado ${genAntesClave}; corregido a ${genNueva.clave} por ${quien}. ${motivo}`;
          const patch = { generacion_id: genNuevaId, academia: ac };
          if (corregirConcepto && conceptoNuevo) patch.concepto = conceptoNuevo;
          await sbPatch(`solicitudes_factura?id=eq.${sol.id}`, patch);
          pasos.push({ paso: 'solicitud', resultado: 'corregida', concepto_corregido: !!(corregirConcepto && conceptoNuevo), factura: sol.factura_folio || null });
        }
      } catch (e) {
        pasos.push({ paso: 'solicitud', error: String((e && e.message) || e) });
      }
    }

    // 5) Reinscribir en Odoo, ya en el canal nuevo.
    const ins = await llamarInterno(req, '/api/odoo-inscribir', { inscripcion_ids: [insId] });
    pasos.push({ paso: 'odoo_inscribir', ok: !!ins.ok, inscritos: ins.inscritos, errores: ins.errores });

    // 6) Reenviar la bienvenida con el nombre del curso correcto.
    const bien = await llamarInterno(req, '/api/academia-bienvenida-enviar', { inscripcion_id: insId });
    pasos.push({ paso: 'correo_bienvenida', ok: !!bien.ok, error: bien.error });

    const cuenta = insc.participante?.cliente?.razon_social || '';
    const fallas = pasos.filter((x) => x.error || x.ok === false);

    const tg = await telegramCapa(`🔁 <b>Cambio de curso aplicado</b>\n\n`
      + `Alumno: <b>${esc(insc.participante?.nombre || '—')}</b>\n`
      + (cuenta ? `Cuenta: ${esc(cuenta)}\n` : '')
      + `Antes: ${esc(genAntesCurso || genAntesClave)} · ${esc(folioAntes || '—')}\n`
      + `Ahora: <b>${esc(genNueva.curso?.nombre || genNueva.clave)}</b> · ${esc(folio)}\n`
      + `Motivo: ${esc(motivo)}\n`
      + `\nYa se le quitó el curso anterior en Odoo, se inscribió en el nuevo y se le reenvió la bienvenida.\n`
      + `La constancia sale con el curso nuevo.\n`
      + (fallas.length ? `\n⚠️ Quedó por revisar: ${esc(fallas.map((x) => x.paso).join(', '))}\n` : '')
      + `\nLo hizo: ${esc(quien)}`);

    const mail = await correoVendedor(insc.vendedor_id,
      `🔁 Cambio de curso — ${insc.participante?.nombre || ''} (${folio})`,
      correoHtml({
        titulo: 'Cambio de curso',
        banda: '🔁 Cambio de curso aplicado',
        saludo: `Se corrigió el curso de una inscripción tuya. El alumno es el mismo; lo que estaba mal era el curso al que quedó inscrito.`,
        cuerpo: tablaDatos([
          ['Alumno', `<strong>${esc(insc.participante?.nombre || '—')}</strong><br>${esc(insc.participante?.mail || '')}`],
          ...(cuenta ? [['Cuenta', esc(cuenta)]] : []),
          ['Curso anterior', `${esc(genAntesCurso || genAntesClave)}<br><span style="color:#8BA0B8;">${esc(folioAntes || '—')}</span>`],
          ['Curso ahora', `<strong>${esc(genNueva.curso?.nombre || genNueva.clave)}</strong><br><span style="color:#8BA0B8;">${esc(folio)}</span>`],
          ['Motivo', esc(motivo)],
          ['Lo hizo', esc(quien)],
        ]),
        pie: `La factura <strong>no se tocó</strong>. Si el CFDI también salió con el curso equivocado, eso se resuelve cancelando y refacturando — avísale a facturación.`
          + (fallas.length ? ` <strong>Ojo:</strong> quedó por revisar ${esc(fallas.map((x) => x.paso).join(', '))} — Capacitación ya está enterada.` : ''),
      }));

    return res.status(200).json({
      ok: true, folio, folio_antes: folioAntes,
      generacion: { id: genNuevaId, clave: genNueva.clave, curso: genNueva.curso?.nombre || '' },
      pasos, avisos: { telegram_capacitacion: tg, correo_vendedor: mail },
    });
  } catch (e) {
    return res.status(500).json({ ok: false, error: String((e && e.message) || e) });
  }
}
