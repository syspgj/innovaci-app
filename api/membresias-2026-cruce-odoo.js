// api/membresias-2026-cruce-odoo.js
//
// Jp, 2026-12-16 — Cruce histórico: las membresías 2026 (pre-Círculo) se
// vendieron ANTES de que existiera la App, así que sus cursos se asignaron
// directo en Odoo y nunca se registraron aquí. Este endpoint lee de Odoo a qué
// canales está inscrito cada socio y registra en la App las inscripciones que
// falten, para poder validar qué tiene cada quien antes de llamarlo a renovar.
//
// ⚠️ NO MANDA NINGUNA NOTIFICACIÓN AL ALUMNO. Es un cruce de datos histórico;
// el alumno ya lleva un año con sus cursos y un correo de bienvenida ahora solo
// lo confundiría (petición explícita de Jp). Para que eso se cumpla de verdad
// no basta con "no mandar correo desde aquí": las inscripciones se crean ya
// marcadas como atendidas y con `atencion.bienvenida_at` puesto, porque el cron
// api/cron/academia-inscribir-odoo.js tiene una segunda pasada que manda la
// bienvenida SOLO a las inscripciones con `odoo_inscrito_at` lleno y
// `atencion->>bienvenida_at` vacío — sin esa marca, este cruce dispararía
// correos de bienvenida y de accesos (con contraseña nueva) a los 24 socios
// dentro de la hora siguiente.
//
// Tampoco las toma el cron de "alumnos nuevos por atender" (filtra
// origen='facturacion') ni la primera pasada de inscribir-odoo (filtra
// odoo_inscrito_at vacío), porque se guarda origen='cruce_odoo_membresia' y
// odoo_inscrito_at lleno.
//
// Entrada (POST JSON o query):
//   modo=plan      → solo reporta qué crearía (default, no escribe nada)
//   modo=aplicar   → crea las inscripciones faltantes
//   nivel=esencial → nivel_acceso de las inscripciones creadas (default
//                    'esencial': las membresías viejas eran 24/7 sin laboratorio)
//   membresia=<uuid> → limita el cruce a una sola membresía
//
// Protección: ?key=<CRON_SECRET> / Authorization: Bearer <CRON_SECRET>, o
//   sesión de staff (director / mesa_control / gerente_operaciones /
//   administracion / capacitacion).
// Variables: ODOO_URL, ODOO_DB, ODOO_LOGIN, ODOO_API_KEY, SUPABASE_URL,
//            SUPABASE_SERVICE_ROLE_KEY, CRON_SECRET.
// NUNCA devuelve ni imprime la clave de Odoo.

export const config = { maxDuration: 60 };

const SURL = process.env.SUPABASE_URL || 'https://ydwouspzneacxfixlmmv.supabase.co';
const SKEY = process.env.SUPABASE_SERVICE_ROLE_KEY;
const SECRET = process.env.CRON_SECRET || process.env.SYNC_SECRET;
const ROLES_OK = ['director', 'mesa_control', 'gerente_operaciones', 'administracion', 'capacitacion'];

const H = () => ({ apikey: SKEY, Authorization: `Bearer ${SKEY}`, 'Content-Type': 'application/json' });

async function sbGet(path) {
  const r = await fetch(`${SURL}/rest/v1/${path}`, { headers: H() });
  if (!r.ok) throw new Error(`Supabase GET ${path} -> ${r.status}: ${(await r.text()).slice(0, 300)}`);
  return r.json();
}
async function sbInsert(tabla, rows) {
  const r = await fetch(`${SURL}/rest/v1/${tabla}`, {
    method: 'POST', headers: { ...H(), Prefer: 'return=representation' }, body: JSON.stringify(rows),
  });
  if (!r.ok) throw new Error(`Supabase INSERT ${tabla} -> ${r.status}: ${(await r.text()).slice(0, 300)}`);
  return r.json();
}
async function sbRpc(fn, args) {
  const r = await fetch(`${SURL}/rest/v1/rpc/${fn}`, { method: 'POST', headers: H(), body: JSON.stringify(args || {}) });
  if (!r.ok) throw new Error(`Supabase RPC ${fn} -> ${r.status}: ${(await r.text()).slice(0, 200)}`);
  return r.json();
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

export default async function handler(req, res) {
  try {
    if (!SKEY) return res.status(200).json({ ok: false, error: 'Falta SUPABASE_SERVICE_ROLE_KEY' });

    const bearer = (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
    const q = req.query || {};
    const body = (req.body && typeof req.body === 'object') ? req.body : {};
    const key = q.key || bearer;
    let autorizado = !!SECRET && key === SECRET;
    if (!autorizado && bearer) {
      try {
        const ur = await fetch(`${SURL}/auth/v1/user`, { headers: { Authorization: `Bearer ${bearer}`, apikey: SKEY } });
        if (ur.ok) {
          const u = await ur.json();
          const rows = await sbGet(`usuarios?id=eq.${u.id}&select=rol`);
          if (ROLES_OK.includes(rows[0]?.rol)) autorizado = true;
        }
      } catch (_) {}
    }
    if (!autorizado) return res.status(401).json({ ok: false, error: 'No autorizado' });

    const modo = String(body.modo || q.modo || 'plan').toLowerCase();
    const aplicar = modo === 'aplicar';
    const nivel = String(body.nivel || q.nivel || 'esencial').toLowerCase();
    if (!['esencial', 'plus', 'premium'].includes(nivel)) return res.status(200).json({ ok: false, error: 'nivel inválido' });
    const soloUna = body.membresia || q.membresia || null;

    const URL_ = String(process.env.ODOO_URL || '').trim().replace(/\/+$/, '');
    const DB = String(process.env.ODOO_DB || '').trim();
    const LOGIN = String(process.env.ODOO_LOGIN || '').trim();
    const KEY = String(process.env.ODOO_API_KEY || '').trim();
    if (!URL_ || !DB || !LOGIN || !KEY) return res.status(200).json({ ok: false, error: 'Odoo no está configurado en Vercel.' });

    // 1) Socios a cruzar — solo los que ya tienen ficha de asistente.
    const ms = await sbGet('membresias_2026?select=id,nombre,email,membresia,fecha_vencimiento,'
      + 'academia_participante_id,cliente_cartera_id'
      + (soloUna ? `&id=eq.${soloUna}` : '') + '&order=fecha_vencimiento.asc');
    const conFicha = ms.filter((m) => m.academia_participante_id);

    // 2) Mapa canal de Odoo -> generación de la App. Un canal con DOS
    //    generaciones es ambiguo: no se adivina, se reporta.
    const mapeos = await sbGet('academia_generacion_odoo?select=generacion_id,odoo_channel_id,odoo_nombre');
    const porCanal = {};
    for (const x of mapeos) {
      (porCanal[x.odoo_channel_id] = porCanal[x.odoo_channel_id] || []).push(x);
    }

    // 3) Generaciones (para folio y para nombrar el curso en el reporte).
    const gens = await sbGet('academia_generaciones?select=id,clave,curso:curso_id(nombre,sistema:sistema_id(clave))');
    const genPorId = {}; gens.forEach((g) => { genPorId[g.id] = g; });

    // 4) Inscripciones que ya existen, para no duplicar.
    const pids = [...new Set(conFicha.map((m) => m.academia_participante_id))];
    const yaTiene = {};
    if (pids.length) {
      const ins = await sbGet(`academia_inscripciones?participante_id=in.(${pids.join(',')})&select=participante_id,generacion_id`);
      ins.forEach((i) => { yaTiene[`${i.participante_id}|${i.generacion_id}`] = true; });
    }

    // 5) Odoo
    const uid = await rpcOdoo(URL_, 'common', 'authenticate', [DB, LOGIN, KEY, {}]);
    if (!uid) return res.status(200).json({ ok: false, error: 'Odoo rechazó el login/clave.' });
    const call = (model, m, a, kw) => rpcOdoo(URL_, 'object', 'execute_kw', [DB, uid, KEY, model, m, a, kw || {}]);

    const ahora = new Date().toISOString();
    const reporte = [];
    let creadas = 0;

    for (const m of conFicha) {
      const fila = { socio: m.nombre, membresia: m.membresia, vence: m.fecha_vencimiento, cursos_odoo: 0, nuevas: [], ya_estaban: [], sin_mapeo: [], ambiguos: [], aviso: null };
      const mail = String(m.email || '').trim();
      if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(mail)) { fila.aviso = 'Sin correo válido en la membresía'; reporte.push(fila); continue; }

      // Contacto de Odoo por correo (puede haber más de uno: se usan todos).
      let partners = [];
      try {
        partners = await call('res.partner', 'search_read', [[['email', '=ilike', mail]]],
          { fields: ['id', 'name'], limit: 10, context: { active_test: false } });
      } catch (e) { fila.aviso = 'Odoo: ' + String(e.message || e).slice(0, 120); reporte.push(fila); continue; }
      if (!partners.length) { fila.aviso = 'No existe contacto en Odoo con ese correo'; reporte.push(fila); continue; }
      const pids_odoo = partners.map((p) => p.id);

      // Canales a los que está inscrito.
      let membresias_canal = [];
      try {
        membresias_canal = await call('slide.channel.partner', 'search_read', [[['partner_id', 'in', pids_odoo]]],
          { fields: ['channel_id', 'partner_id'], limit: 200 });
      } catch (e) { fila.aviso = 'Odoo (canales): ' + String(e.message || e).slice(0, 120); reporte.push(fila); continue; }
      fila.cursos_odoo = membresias_canal.length;
      if (!membresias_canal.length) { fila.aviso = 'En Odoo no aparece inscrito a ningún curso'; reporte.push(fila); continue; }

      for (const mc of membresias_canal) {
        const canalId = Array.isArray(mc.channel_id) ? mc.channel_id[0] : mc.channel_id;
        const canalNombre = Array.isArray(mc.channel_id) ? mc.channel_id[1] : String(canalId);
        const partnerId = Array.isArray(mc.partner_id) ? mc.partner_id[0] : mc.partner_id;
        const cand = porCanal[canalId] || [];
        if (!cand.length) { fila.sin_mapeo.push(canalNombre); continue; }
        if (cand.length > 1) { fila.ambiguos.push(`${canalNombre} (${cand.length} generaciones ligadas)`); continue; }
        const genId = cand[0].generacion_id;
        const g = genPorId[genId];
        const etiqueta = g ? `${g.curso?.nombre || ''} · ${g.clave || ''}`.trim() : canalNombre;
        if (yaTiene[`${m.academia_participante_id}|${genId}`]) { fila.ya_estaban.push(etiqueta); continue; }

        if (!aplicar) { fila.nuevas.push(etiqueta); continue; }

        // Folio con el mismo generador que usa el resto de la App.
        let folio = null;
        try {
          folio = await sbRpc('academia_generar_folio', {
            p_sistema: g?.curso?.sistema?.clave || 'INN',
            p_generacion: g?.clave || 'HIST',
            p_acceso: nivel,
          });
        } catch (e) { fila.ambiguos.push(`${etiqueta}: no se pudo generar folio — ${String(e.message || e).slice(0, 80)}`); continue; }

        try {
          await sbInsert('academia_inscripciones', [{
            participante_id: m.academia_participante_id,
            generacion_id: genId,
            nivel_acceso: nivel,
            folio,
            origen: 'cruce_odoo_membresia',
            // Ya está en Odoo: que el cron de inscripción no lo vuelva a intentar.
            odoo_inscrito_at: ahora,
            odoo_channel_id: canalId,
            odoo_partner_id: partnerId,
            // Ya atendido: no entra a la cola de "alumnos nuevos por atender".
            atendido_at: ahora,
            atendido_por: 'Cruce histórico de membresías 2026',
            // ⚠️ Marca que EVITA el correo de bienvenida/accesos automático.
            atencion: {
              bienvenida_at: ahora,
              bienvenida_por: 'Cruce histórico — no se envió correo al alumno',
              cruce_odoo_historico: true,
            },
            observaciones: `Registrado desde Odoo el ${ahora.slice(0, 10)} por el cruce de membresías 2026 `
              + `(canal ${canalId}). La inscripción es anterior a la App; no se notificó al alumno.`,
          }]);
          yaTiene[`${m.academia_participante_id}|${genId}`] = true;
          fila.nuevas.push(etiqueta);
          creadas++;
        } catch (e) {
          fila.ambiguos.push(`${etiqueta}: no se pudo crear — ${String(e.message || e).slice(0, 120)}`);
        }
      }
      reporte.push(fila);
    }

    return res.status(200).json({
      ok: true,
      modo: aplicar ? 'aplicar' : 'plan',
      nivel_usado: nivel,
      socios_revisados: conFicha.length,
      socios_sin_ficha: ms.length - conFicha.length,
      inscripciones_creadas: aplicar ? creadas : 0,
      inscripciones_por_crear: aplicar ? 0 : reporte.reduce((s, f) => s + f.nuevas.length, 0),
      sin_notificar: true,
      reporte,
    });
  } catch (e) {
    return res.status(200).json({ ok: false, error: String((e && e.message) || e) });
  }
}
