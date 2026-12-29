// api/cron/shopify-acceso-automatico.js
//
// Jp, 2026-12-03 — Fase 2: el pedido pagado en la tienda se convierte solo en
// acceso, sin esperar a que alguien lo atienda.
//
// El motivo: entran compras de noche y en fin de semana, el cliente ya pagó y
// pregunta por su curso, y nosotros no abrimos hasta el lunes.
//
// ---------------------------------------------------------------------------
// POR QUÉ ES UN CRON Y NO EL WEBHOOK
// Shopify manda tres eventos por pedido (creación, pago, actualización) y
// reintenta si tardamos. Hacer toda la cadena dentro del webhook es la receta
// para duplicar alumnos y para que un timeout deje todo a medias. El webhook
// sigue haciendo lo único que debe: guardar el pedido rápido. Esto lo levanta
// después, puede reintentar sin miedo y deja rastro de cada decisión.
// ---------------------------------------------------------------------------
//
// QUÉ PASA Y QUÉ NO (acordado con Jp, 2026-12-02):
//   Pasa     → pedido con estado_pago 'paid', sin cancelar. No importa la
//              pasarela: si la tienda lo marcó pagado, está pagado, venga de
//              Shopify Payments, Mercado Pago o PayPal.
//   Se queda → depósito bancario (ahí el pago lo valida Ventas con comprobante),
//              cualquier línea con cantidad mayor a 1 (casi siempre el cliente
//              quería dos cursos DISTINTOS y le picó mal — caso real del 20 de
//              noviembre), y toda línea cuyo SKU no esté ligado a una generación.
//   En todos esos casos se escribe revision_motivo y NADIE pierde la venta:
//   el pedido se queda en la pantalla de Ventas como siempre.
//
// Jp, 2026-12-22 (caso #1844): también procede si un vendedor YA LO TOMÓ, siempre
// que todavía no haya mandado la solicitud de factura. Antes sólo miraba los que
// nadie había tomado, y Ventas ganaba la carrera por segundos: el alumno se
// quedaba sin curso y nadie se enteraba. El vendedor conserva su pedido.
// Además, un pedido pagado que a los MIN_ALERTA minutos siga sin inscripción se
// avisa UNA vez a Capacitación (columna alerta_sin_acceso_at).
//
// DESPUÉS DEL ACCESO el pedido NO se da por cerrado: queda marcado con
// acceso_auto_at para que Ventas lo "adopte" y haga la factura. Sin ese paso
// serían ventas huérfanas, sin factura y sin comisión.
//
// Idempotencia: índice único (shopify_pedido_id, shopify_linea, generacion_id).
// Dos corridas simultáneas no duplican: la segunda choca con el índice y sigue.
//
// Entrada de vercel.json:
//   { "path": "/api/cron/shopify-acceso-automatico", "schedule": "*/10 * * * *" }
// Env: CRON_SECRET (o SYNC_SECRET), SUPABASE_SERVICE_ROLE_KEY,
//      TELEGRAM_BOT_TOKEN, TELEGRAM_CAPACITACION_CHAT_ID. Opcional APP_BASE_URL.
// Prueba a mano: GET /api/cron/shopify-acceso-automatico?dryRun=1&secret=...
//   Añade &desde=2026-11-01 para probar las reglas contra pedidos ya existentes.
//   El parámetro 'desde' SÓLO funciona en simulacro.
//   En simulacro no crea nada ni manda correos: dice qué haría.

export const config = { maxDuration: 60 };

const SURL = process.env.SUPABASE_URL || 'https://ydwouspzneacxfixlmmv.supabase.co';
const SKEY = process.env.SUPABASE_SERVICE_ROLE_KEY;
const BOT = process.env.TELEGRAM_BOT_TOKEN;
const CHAT = process.env.TELEGRAM_CAPACITACION_CHAT_ID;
const DOMINIO = 'https://os.innovaci.com.mx';
const MIN_ALERTA = 30;                    // minutos sin inscripción antes de avisar
const LIMITE = 25;                       // pedidos por corrida
const DESDE = process.env.SHOPIFY_AUTO_DESDE || '2026-12-03';  // no toca el historial

const baseUrl = () => String(process.env.APP_BASE_URL || DOMINIO).replace(/\/+$/, '');
const esc = (x) => String(x == null ? '' : x).replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
const H = () => ({ apikey: SKEY, Authorization: `Bearer ${SKEY}`, 'Content-Type': 'application/json' });

async function sbGet(path) {
  const r = await fetch(`${SURL}/rest/v1/${path}`, { headers: H() });
  if (!r.ok) throw new Error(`Supabase GET ${path} -> ${r.status}: ${(await r.text()).slice(0, 300)}`);
  return r.json();
}
async function sbPatch(path, body) {
  await fetch(`${SURL}/rest/v1/${path}`, { method: 'PATCH', headers: { ...H(), Prefer: 'return=minimal' }, body: JSON.stringify(body) }).catch(() => {});
}
async function sbRpc(fn, args) {
  const r = await fetch(`${SURL}/rest/v1/rpc/${fn}`, { method: 'POST', headers: H(), body: JSON.stringify(args) });
  if (!r.ok) throw new Error(`RPC ${fn} -> ${r.status}: ${(await r.text()).slice(0, 200)}`);
  return r.json();
}
async function telegram(texto) {
  if (!BOT || !CHAT) return false;
  const r = await fetch(`https://api.telegram.org/bot${BOT}/sendMessage`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ chat_id: CHAT, text: texto, parse_mode: 'HTML', disable_web_page_preview: true }),
  }).catch(() => null);
  return !!(r && r.ok);
}
const fechaGen = (f) => {
  if (!f) return 'abierta 24/7';
  try { return new Date(f + 'T12:00:00').toLocaleDateString('es-MX', { day: 'numeric', month: 'long', year: 'numeric' }); } catch (e) { return f; }
};
// Jp, 2026-12-29: el aviso completo de una compra pagada sale en cuanto queda
// inscrito el alumno, sin esperar a que Ventas capture la solicitud. Las
// inscripciones quedan con telegram_avisado_at, así academia-avisar-asignacion
// ya no lo repite después. Regresa false si no salió: entonces no se marca nada
// y el aviso sale al capturar la solicitud, como antes.
async function avisarAsistente(p, ids, nodoOk) {
  try {
    const ins = await sbGet(`academia_inscripciones?id=in.(${ids.join(',')})&select=id,folio,nivel_acceso,participante:participante_id(nombre,mail,telefono),generacion:generacion_id(clave,fecha_inicio,curso:curso_id(nombre))`);
    if (!ins.length) return false;
    const a = ins[0].participante || {};
    const L = ['🎓 <b>NUEVO ASISTENTE — compra pagada en la tienda</b>', ''];
    L.push(`Pedido: ${esc(p.numero)}${p.pasarela ? ' · ' + esc(p.pasarela) : ''}`);
    L.push(`Vendedor: ${p.atiende_nombre ? esc(p.atiende_nombre) : 'todavía nadie lo toma'}`, '');
    L.push(`👤 ${esc(a.nombre || '—')}${a.mail ? ' · ' + esc(a.mail) : ''}${a.telefono ? ' · ' + esc(a.telefono) : ''}`);
    for (const i of ins) {
      const g = i.generacion || {};
      L.push(`   ${esc(g.curso?.nombre || '—')} (${esc(g.clave || '—')}) · ${esc(fechaGen(g.fecha_inicio))}`);
      L.push(`   Acceso: ${esc(i.nivel_acceso || '—')}${i.folio ? ' · Folio ' + esc(i.folio) : ''}`);
    }
    L.push('', nodoOk ? '✅ Ya quedó inscrito en Odoo.' : '⚠️ No se pudo inscribir en Odoo. Revísenlo en Academia.');
    if (ins.some((i) => ['plus', 'premium'].includes(i.nivel_acceso))) L.push('🧪 Es PLUS: falta asignarle <b>laboratorio</b> a mano.');
    L.push('Los datos son de quien pagó: Ventas confirma si es el alumno.');
    L.push('Falta: grupo de WhatsApp y la factura (Ventas).');
    if (!(await telegram(L.join('\n')))) return false;
    await sbPatch(`academia_inscripciones?id=in.(${ids.join(',')})`, { telegram_avisado_at: new Date().toISOString() });
    return true;
  } catch (e) { return false; }
}
async function llamarInterno(ruta, body, secreto) {
  const r = await fetch(`${baseUrl()}${ruta}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${secreto}` },
    body: JSON.stringify(body),
  }).catch(() => null);
  if (!r) return { ok: false, error: 'sin respuesta' };
  const j = await r.json().catch(() => ({}));
  if (j && j.ok === undefined) j.ok = r.ok;
  return j;
}

// Un pedido con depósito bancario no está cobrado aunque Shopify lo marque:
// el cliente elige "depósito" y Shopify lo da por pagado al confirmarlo a mano.
const esDeposito = (pasarela) => /bank\s*deposit|dep[oó]sito|transfer/i.test(String(pasarela || ''));

// Por qué un pedido NO procede solo. null = procede.
function motivoRevision(p) {
  if (esDeposito(p.pasarela)) return 'Pago por depósito bancario: lo valida Ventas con comprobante.';
  const lineas = Array.isArray(p.lineas) ? p.lineas : [];
  if (!lineas.length) return 'El pedido llegó sin líneas.';
  const multi = lineas.find((l) => Number(l.cantidad || 1) > 1);
  if (multi) return `La línea "${String(multi.titulo || '').slice(0, 60)}" trae cantidad ${multi.cantidad}. Casi siempre el cliente quería cursos distintos y seleccionó mal: confírmenlo antes de dar acceso.`;
  return null;
}

export default async function handler(req, res) {
  try {
    const secreto = process.env.CRON_SECRET || process.env.SYNC_SECRET;
    const secretos = [process.env.CRON_SECRET, process.env.SYNC_SECRET].filter(Boolean);
    if (secretos.length) {
      const auth = req.headers['authorization'] || '';
      const dado = String(req.query?.secret || '');
      const cand = [dado, dado.replace(/ /g, '+'), auth.startsWith('Bearer ') ? auth.slice(7) : ''];
      if (!cand.some((c) => c && secretos.includes(c))) return res.status(401).json({ ok: false, error: 'No autorizado' });
    }
    if (!SKEY) return res.status(200).json({ ok: false, error: 'Falta SUPABASE_SERVICE_ROLE_KEY' });
    const dryRun = req.query?.dryRun === '1';

    // Sólo en simulacro se puede mirar hacia atrás del corte, para probar las
    // reglas contra pedidos reales sin tocar nada. En una corrida de verdad el
    // corte manda siempre: el historial no se procesa jamás por accidente.
    const desde = (dryRun && /^\d{4}-\d{2}-\d{2}$/.test(String(req.query?.desde || ''))) ? String(req.query.desde) : DESDE;

    // 1) Pedidos pagados, sin cancelar, que todavía no se procesan.
    const pedidos = await sbGet(
      // Nuevo o ya tomado por un vendedor, pero SIN solicitud de factura: con
      // solicitud, la inscripción sale por Facturación. Un descartado nunca
      // entra (duplicados y pruebas no deben recibir acceso).
      'shopify_pedidos?estado_pago=eq.paid&cancelado=is.false&acceso_auto_at=is.null'
      + '&estado=in.(nuevo,atendiendo)&solicitud_id=is.null'
      + `&creado_shopify=gte.${desde}`
      + '&select=id,numero,cliente_nombre,email,telefono,pasarela,lineas,estado,atiende_nombre,creado_shopify,revision_motivo'
      + `&order=creado_shopify.asc&limit=${LIMITE}`);

    // Aunque no haya pedidos nuevos, hay que revisar reembolsos: se sigue de largo.

    const mapa = {};
    (await sbGet('shopify_producto_map?select=clave,generacion_ids,nivel,concepto')).forEach((m) => { mapa[m.clave] = m; });

    const hechos = [], aRevisar = [], errores = [];

    for (const p of pedidos) {
      const motivo = motivoRevision(p);
      if (motivo) {
        // Se avisa sólo cuando el motivo es nuevo, no en cada corrida.
        if (dryRun || p.revision_motivo !== motivo) aRevisar.push({ pedido: p.numero, motivo });
        if (!dryRun && p.revision_motivo !== motivo) await sbPatch(`shopify_pedidos?id=eq.${p.id}`, { revision_motivo: motivo });
        continue;
      }

      // 2) Resolver cada línea contra el catálogo. Si UNA no se puede, el
      //    pedido entero se queda: medio acceso es peor que ninguno.
      const lineas = Array.isArray(p.lineas) ? p.lineas : [];
      const plan = [];
      let bloqueo = null;
      lineas.forEach((l, idx) => {
        const clave = l.sku || ('var-' + (l.variante_id || ''));
        const m = mapa[clave];
        if (!m) { bloqueo = bloqueo || `El producto "${String(l.titulo || '').slice(0, 60)}" (${clave}) no está en el catálogo de la app.`; return; }
        const gens = (m.generacion_ids || []).filter(Boolean);
        if (!gens.length) { bloqueo = bloqueo || `"${String(l.titulo || '').slice(0, 60)}" (${clave}) no tiene generación ligada.`; return; }
        gens.forEach((gid) => plan.push({ idx, generacion_id: gid, nivel: m.nivel || 'esencial', clave, titulo: l.titulo }));
      });
      if (bloqueo) {
        if (dryRun || p.revision_motivo !== bloqueo) aRevisar.push({ pedido: p.numero, motivo: bloqueo });
        if (!dryRun && p.revision_motivo !== bloqueo) await sbPatch(`shopify_pedidos?id=eq.${p.id}`, { revision_motivo: bloqueo });
        continue;
      }
      if (!plan.length) continue;

      if (dryRun) { hechos.push({ pedido: p.numero, cliente: p.cliente_nombre, inscripciones: plan.length, simulado: true }); continue; }

      // 3) Participante. OJO: el nombre de Shopify es el de QUIEN PAGÓ, no
      //    necesariamente el del alumno. Se da el acceso igual —el cliente ya
      //    pagó y quiere entrar— y se deja escrito en las observaciones para
      //    que Ventas lo confirme al adoptar la compra.
      let pid;
      // Jp, 2026-12-23: mismo teléfono con OTRO correo → no se adivina. Se detiene y
      // una persona le pregunta al cliente con cuál cuenta quiere el curso.
      try {
        const cta = await sbRpc('academia_cuenta_mismo_telefono', { p_mail: p.email || null, p_telefono: p.telefono || null });
        if (cta && cta.id) {
          const m = `Compró con ${p.email}, pero su teléfono ya tiene cuenta en la Academia con ${cta.mail} (${cta.nombre}). Pregúntenle con cuál correo quiere entrar; al enviar la solicitud la app les pide elegir.`;
          if (p.revision_motivo !== m) { aRevisar.push({ pedido: p.numero, motivo: m }); await sbPatch(`shopify_pedidos?id=eq.${p.id}`, { revision_motivo: m }); }
          continue;
        }
      } catch (e) { errores.push({ pedido: p.numero, error: 'cuenta: ' + e.message }); continue; }
      try {
        pid = await sbRpc('academia_find_or_create_participante', {
          p_nombre: (p.cliente_nombre || p.email || 'Sin nombre').trim(),
          p_mail: p.email || null, p_telefono: p.telefono || null, p_cliente_id: null,
        });
      } catch (e) { errores.push({ pedido: p.numero, error: 'participante: ' + e.message }); continue; }
      if (!pid) { errores.push({ pedido: p.numero, error: 'no se pudo resolver el participante' }); continue; }

      // Con un vendedor encima, puede que lo haya mandado a facturar o descartado
      // mientras corría esto, o que ya lo hayan inscrito a mano. Se vuelve a mirar.
      let yaAMano = new Set();
      try {
        const ahora = (await sbGet(`shopify_pedidos?id=eq.${p.id}&select=estado,solicitud_id,cancelado,estado_pago`))[0];
        if (!ahora || ahora.solicitud_id || ahora.cancelado || ahora.estado_pago !== 'paid' || !['nuevo', 'atendiendo'].includes(ahora.estado)) continue;
        yaAMano = new Set((await sbGet(`academia_inscripciones?participante_id=eq.${pid}&shopify_pedido_id=is.null&acceso_revocado_at=is.null`
          + `&created_at=gte.${encodeURIComponent(p.creado_shopify)}&select=generacion_id`)).map((x) => x.generacion_id));
      } catch (e) { errores.push({ pedido: p.numero, error: 'revisión previa: ' + e.message }); continue; }

      const nuevas = [], yaEstaban = [];
      let fallo = null;
      for (const it of plan) {
        if (yaAMano.has(it.generacion_id)) { yaEstaban.push(it.generacion_id); continue; }
        try {
          const gen = (await sbGet(`academia_generaciones?id=eq.${it.generacion_id}&select=clave,curso:curso_id(nombre,sistema:sistema_id(clave,codigo_clave))`))[0];
          if (!gen) { fallo = 'generación inexistente'; break; }
          // Mismo armado que hace la app: si la clave de la generación ya
          // empieza con el código del sistema, el folio se deduce sola; si no
          // (p.ej. D247-2026), hay que pasarle sistema+versión o el folio sale
          // sin prefijo y no se parece a los demás.
          const sis = String((gen.curso && gen.curso.sistema && (gen.curso.sistema.codigo_clave || gen.curso.sistema.clave)) || '').toUpperCase();
          const auto = !!(gen.clave && sis && gen.clave.toUpperCase().startsWith(sis + '-'));
          const ver = ((String((gen.curso && gen.curso.nombre) || '').match(new RegExp(sis + '\\s*(\\d{1,2})', 'i')) || [])[1]) || '';
          const folio = await sbRpc('academia_generar_folio', {
            p_sistema: auto ? '' : (sis + ver), p_generacion: gen.clave,
            p_acceso: it.nivel === 'plus' ? 'P' : (it.nivel === 'premium' ? 'R' : 'E'),
          });
          const fila = {
            participante_id: pid, generacion_id: it.generacion_id, nivel_acceso: it.nivel, tipo: 'entero',
            folio, origen: 'shopify_auto', shopify_pedido_id: p.id, shopify_linea: it.idx,
            observaciones: `Compra en la tienda ${p.numero} (${p.pasarela || 'pagado'}) · acceso dado automáticamente · `
              + `los datos son los de quien pagó: Ventas debe confirmar que el alumno sea esta misma persona`,
          };
          const r = await fetch(`${SURL}/rest/v1/academia_inscripciones`, {
            method: 'POST', headers: { ...H(), Prefer: 'return=representation' }, body: JSON.stringify(fila),
          });
          if (r.status === 409) { yaEstaban.push(it.generacion_id); continue; }  // el índice único hizo su trabajo
          if (!r.ok) { fallo = `${gen.clave}: ${(await r.text()).slice(0, 160)}`; break; }
          const creada = (await r.json())[0];
          if (creada) nuevas.push(creada.id);
        } catch (e) { fallo = String(e.message || e); break; }
      }

      if (fallo && !nuevas.length) { errores.push({ pedido: p.numero, error: fallo }); continue; }

      // 4) Nodo, y sólo si eso sale bien, los correos. Avisarle a alguien que
      //    ya tiene un curso al que no puede entrar es peor que no avisarle.
      let nodo = { ok: true, inscritos: 0 };
      if (nuevas.length) nodo = await llamarInterno('/api/odoo-inscribir', { inscripcion_ids: nuevas }, secreto);
      const correos = [];
      if (nodo && nodo.ok) {
        for (const insId of nuevas) {
          const acc = await llamarInterno('/api/odoo-acceso-alumno', { inscripcion_id: insId }, secreto);
          const bien = await llamarInterno('/api/academia-bienvenida-enviar', { inscripcion_id: insId, caso: acc.caso || null }, secreto);
          correos.push({ inscripcion: insId, acceso: !!acc.ok, bienvenida: !!bien.ok });
        }
      }

      await sbPatch(`shopify_pedidos?id=eq.${p.id}`, {
        acceso_auto_at: new Date().toISOString(),
        acceso_auto_resultado: { inscripciones: nuevas.length, ya_estaban: yaEstaban.length, nodo_ok: !!(nodo && nodo.ok), correos, fallo: fallo || null },
        acceso_auto_error: (nodo && nodo.ok) ? (fallo || null) : ('Nodo: ' + ((nodo && nodo.error) || 'falló')),
        revision_motivo: null,
      });

      // El laboratorio es reparto de recursos finitos (servidor, usuario, clave
      // RDP): eso no se automatiza. Pero un Plus que compró a medianoche y
      // nadie le asigna laboratorio es una queja segura, así que se avisa.
      const plus = plan.some((x) => x.nivel === 'plus' || x.nivel === 'premium');
      hechos.push({ pedido: p.numero, cliente: p.cliente_nombre, inscripciones: nuevas.length, nodo: !!(nodo && nodo.ok), plus,
        avisado: nuevas.length ? await avisarAsistente(p, nuevas, !!(nodo && nodo.ok)) : false });
    }

    // 4.5) Reembolsos y cancelaciones DESPUÉS de haber dado el acceso.
    // Jp, 2026-12-03: "los reembolsos no son en automático". Así que esto NO
    // revoca nada: avisa una sola vez y deja el botón en la pantalla de Ventas.
    // Un reembolso puede ser parcial o de una línea de varias, y quitarle el
    // curso a quien sigue teniendo derecho es peor que tardarse un día.
    let reembolsos = [];
    try {
      reembolsos = await sbGet(
        'shopify_pedidos?acceso_auto_at=not.is.null&accesos_revocados_at=is.null'
        + '&reembolso_detectado_at=is.null'
        + '&or=(estado_pago.ilike.*refund*,cancelado.is.true)'
        + '&select=id,numero,cliente_nombre,estado_pago,cancelado&limit=20');
      if (!dryRun) {
        for (const r of reembolsos) await sbPatch(`shopify_pedidos?id=eq.${r.id}`, { reembolso_detectado_at: new Date().toISOString() });
        if (reembolsos.length) {
          await telegram(`🔴 <b>Reembolso en un pedido que ya tenía acceso (${reembolsos.length})</b>\n`
            + reembolsos.map((r) => `• ${esc(r.numero)} — ${esc(r.cliente_nombre || '')} · ${r.cancelado ? 'pedido cancelado' : esc(r.estado_pago || 'reembolsado')}`).join('\n')
            + `\n\nEl alumno <b>sigue entrando a su curso</b>. Si el reembolso procedió, retírenle los accesos desde Pedidos de Shopify.\nEl sistema no lo hace solo a propósito: un reembolso puede ser parcial.`);
        }
      }
    } catch (e) { errores.push({ pedido: '(reembolsos)', error: String(e.message || e) }); }

    // 4.6) Pagados que siguen sin inscripción. Es la red de seguridad: pase lo
    // que pase arriba (o en Facturación), alguien se entera. Una vez por pedido.
    const sinAcceso = [];
    try {
      const antes = new Date(Date.now() - MIN_ALERTA * 60000).toISOString();
      const cand = await sbGet(
        'shopify_pedidos?estado_pago=eq.paid&cancelado=is.false&acceso_auto_at=is.null&alerta_sin_acceso_at=is.null'
        // Los que tienen revision_motivo ya se avisaron con su razón.
        + '&revision_motivo=is.null&estado=in.(nuevo,atendiendo,enviado_facturar)'
        + `&creado_shopify=gte.${desde}&updated_at=lte.${encodeURIComponent(antes)}&recibido_at=lte.${encodeURIComponent(antes)}`
        + '&select=id,numero,cliente_nombre,email,pasarela,lineas,estado,atiende_nombre,solicitud_id,creado_shopify&order=creado_shopify.asc&limit=30');
      for (const p of cand) {
        if (esDeposito(p.pasarela)) continue;            // ese pago lo valida Ventas
        // Sólo cursos: una membresía o un servicio no lleva generación.
        const gens = (Array.isArray(p.lineas) ? p.lineas : [])
          .flatMap((l) => ((mapa[l.sku || ('var-' + (l.variante_id || ''))] || {}).generacion_ids || []).filter(Boolean));
        if (!gens.length) continue;
        const o = [`shopify_pedido_id.eq.${p.id}`];
        if (p.solicitud_id) o.push(`origen_solicitud_id.eq.${p.solicitud_id}`);
        let ins = await sbGet(`academia_inscripciones?or=(${o.join(',')})&select=id&limit=1`);
        if (!ins.length && p.email) {                    // inscrito a mano, sin ligar al pedido
          ins = await sbGet(`academia_inscripciones?generacion_id=in.(${gens.join(',')})&created_at=gte.${encodeURIComponent(p.creado_shopify)}`
            + `&select=id,participante:participante_id!inner(mail)&participante.mail=ilike.${encodeURIComponent(p.email.trim())}&limit=1`);
        }
        if (!ins.length) sinAcceso.push(p);
      }
      if (!dryRun && sinAcceso.length) {
        const ok = await telegram(`⏰ <b>Pagaron y siguen sin curso (${sinAcceso.length})</b>\n`
          + sinAcceso.slice(0, 10).map((p) => `• ${esc(p.numero)} — ${esc(p.cliente_nombre || '')} · `
            + (p.estado === 'enviado_facturar' ? 'ya está en Facturación, falta inscribirlo' : p.atiende_nombre ? 'lo atiende ' + esc(p.atiende_nombre) : 'nadie lo ha tomado')).join('\n')
          + '\n\nInscríbanlo en Academia para que pueda entrar.');
        if (ok) for (const p of sinAcceso.slice(0, 10)) await sbPatch(`shopify_pedidos?id=eq.${p.id}`, { alerta_sin_acceso_at: new Date().toISOString() });
      }
    } catch (e) { errores.push({ pedido: '(sin acceso)', error: String(e.message || e) }); }

    // 5) Aviso. El silencio significa que todo salió bien.
    // Los que ya salieron con su aviso completo no se repiten en el resumen.
    const sinAviso = hechos.filter((h) => !h.avisado);
    if (!dryRun && (sinAviso.length || aRevisar.length || errores.length)) {
      const L = [];
      if (sinAviso.length) {
        L.push(`🛍 <b>Accesos dados desde la tienda (${sinAviso.length})</b>`);
        sinAviso.slice(0, 10).forEach((h) => L.push(`• ${esc(h.pedido)} — ${esc(h.cliente || '')} · ${h.inscripciones} curso(s)${h.plus ? ' · 🧪 PLUS' : ''}${h.nodo ? '' : ' · ⚠️ falló Nodo'}`));
        L.push('\nQuedan en Pedidos de Shopify para que Ventas haga la factura.');
        if (sinAviso.some((h) => h.plus)) L.push('🧪 Los marcados PLUS necesitan que Capacitación les asigne <b>laboratorio</b> a mano: eso no se da solo.');
      }
      if (aRevisar.length) {
        L.push(`\n⏸ <b>Pedidos que NO se procesaron solos (${aRevisar.length})</b>`);
        aRevisar.slice(0, 8).forEach((x) => L.push(`• ${esc(x.pedido)} — ${esc(x.motivo)}`));
      }
      if (errores.length) {
        L.push(`\n🔴 <b>Fallaron (${errores.length})</b>`);
        errores.slice(0, 8).forEach((x) => L.push(`• ${esc(x.pedido)} — ${esc(x.error)}`));
      }
      await telegram(L.join('\n'));
    }

    return res.status(200).json({ ok: true, dryRun, desde, revisados: pedidos.length, procederian: hechos.length, hechos, a_revisar: aRevisar, reembolsos: reembolsos.map((r) => r.numero), sin_acceso: sinAcceso.map((p) => p.numero), errores });
  } catch (e) {
    return res.status(500).json({ ok: false, error: String((e && e.message) || e) });
  }
}
