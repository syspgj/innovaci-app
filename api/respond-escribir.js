// api/respond-escribir.js
//
// Jp, 2026-12-31 — escribe en Respond.io el nombre y correo correctos del
// contacto y qué cursos tiene. Etapa 2: el contacto de prueba de Jp y un lote
// de 10 (candado IDS_PERMITIDOS, aquí en el servidor). No manda mensajes a nadie.
//
// POST /api/respond-escribir  { accion: 'ver' | 'escribir' | 'deshacer', respond_id }
// Solo Dirección (sesión de Supabase con rol director).
//
// Formato tomado del SDK oficial @respond-io/typescript-sdk 1.4.0:
//   GET  /contact/{id}                 PUT /contact/{id}  { firstName, custom_fields:[{name,value}] }
//   POST y DELETE /contact/{id}/tag    ["etiqueta"]
//   GET y POST /space/custom_field     { name, slug, description, dataType }
//   POST /space/tag                    { name }
//
// Reglas:
//   · Correo: solo se llena si está vacío. Si es distinto, se avisa y no se toca.
//   · Si el nombre de Respond no se parece al del alumno, no se toca: hay
//     teléfonos que usa otra persona (quien compró, la oficina, un familiar).
//   · "Alumno" = está inscrito pero no hay señal de que él haya pagado (Círculo,
//     cortesía, beneficio, curso de empresa o pedido a nombre de otra persona).
//   · Antes de escribir se guarda copia en respond_escrituras, para deshacer.

export const config = { maxDuration: 60 };

const RESPOND_TOKEN = process.env.RESPOND_API_TOKEN;
const RESPOND_BASE = (process.env.RESPOND_API_BASE || 'https://api.respond.io/v2').replace(/\/+$/, '');
const SURL = process.env.SUPABASE_URL;
const SKEY = process.env.SUPABASE_SERVICE_ROLE_KEY;

const IDS_PERMITIDOS = [379841166, // contacto de prueba de Jp
  510302753, 409151813, 409659396, 425570592, 432015745, 450176519, 531411858, 568044835, 547795607, 400613257]; // lote de 10

const CAMPOS = {
  compro_curso: 'Sí = compró. Alumno = está inscrito, pero no pagó él. Lo llena Innovaci OS.',
  cursos_comprados: 'Cursos que compró. Lo llena Innovaci OS.',
  cursos_alumno: 'Cursos en los que está inscrito sin haberlos comprado él. Lo llena Innovaci OS.',
  ultima_compra: 'Fecha de su última compra de curso (año-mes-día). Lo llena Innovaci OS.',
};
const TAG_COMPRO = 'COMPRÓ CURSO';
const TAG_ALUMNO = 'ALUMNO';

// ── Supabase ─────────────────────────────────────────────────────────────
const cab = { 'Content-Type': 'application/json', apikey: SKEY, Authorization: `Bearer ${SKEY}` };
async function sb(metodo, ruta, cuerpo) {
  const r = await fetch(`${SURL}/rest/v1/${ruta}`, { method: metodo, headers: { ...cab, Prefer: 'return=representation' }, body: cuerpo ? JSON.stringify(cuerpo) : undefined });
  if (!r.ok) throw new Error(`La base de datos contestó ${r.status}.`);
  const t = await r.text();
  return t ? JSON.parse(t) : [];
}
async function sbTodo(ruta) {
  const out = [];
  for (let i = 0; i < 20; i++) {
    const l = await sb('GET', `${ruta}&order=id.asc&limit=1000&offset=${i * 1000}`);
    out.push(...l);
    if (l.length < 1000) break;
  }
  return out;
}

// ── Respond.io ───────────────────────────────────────────────────────────
const espera = (ms) => new Promise((r) => setTimeout(r, ms));
async function respond(metodo, ruta, cuerpo) {
  for (let i = 0; ; i++) {
    const r = await fetch(RESPOND_BASE + ruta, {
      method: metodo,
      headers: { Authorization: `Bearer ${RESPOND_TOKEN}`, Accept: 'application/json', 'Content-Type': 'application/json' },
      body: cuerpo === undefined ? undefined : JSON.stringify(cuerpo),
      signal: AbortSignal.timeout(15000),
    });
    if (r.status === 429 && i < 3) { await espera(1000 * Math.min(Number(r.headers.get('retry-after')) || 1, 8)); continue; }
    const t = await r.text();
    let j = null; try { j = JSON.parse(t); } catch (_) { /* no era JSON */ }
    return { ok: r.ok, status: r.status, j, msg: String((j && (j.message || (j.error && j.error.message))) || t || '').slice(0, 200) };
  }
}
async function leer(id) {
  const r = await respond('GET', `/contact/${encodeURIComponent('id:' + id)}`);
  if (!r.ok) throw new Error(`Respond no devolvió el contacto (${r.status}): ${r.msg}`);
  return r.j;
}

// ── Textos ───────────────────────────────────────────────────────────────
const tel10 = (t) => { const d = String(t || '').replace(/\D/g, ''); return d.length >= 10 ? d.slice(-10) : ''; };
const mail = (m) => String(m || '').trim().toLowerCase();
const plano = (t) => String(t || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/\s+/g, ' ').trim();
const PARTICULAS = new Set(['de', 'del', 'la', 'las', 'los', 'y']);
export function partirNombre(n) {
  const p = String(n || '').replace(/\s+/g, ' ').trim().split(' ').map((w, i) => {
    if (i && PARTICULAS.has(w.toLowerCase())) return w.toLowerCase();
    // Solo se arreglan las palabras TODO EN MAYÚSCULAS o todo en minúsculas.
    return w.length > 1 && !w.includes('.') && (w === w.toUpperCase() || w === w.toLowerCase()) ? w[0].toUpperCase() + w.slice(1).toLowerCase() : w;
  });
  const k = p.length >= 3 ? p.length - 2 : 1;
  return { firstName: p.slice(0, k).join(' '), lastName: p.slice(k).join(' ') };
}
// ¿El nombre de Respond puede ser esta persona? Basta una palabra igual o un
// diminutivo que empiece igual (Cris / Cristina).
export function mismaPersona(enRespond, enApp) {
  const w = (t) => plano(t).replace(/[^a-z ]/g, ' ').split(' ').filter((x) => x.length >= 3 && !PARTICULAS.has(x));
  const A = w(enRespond); const B = w(enApp);
  // "María López" y "María Pérez" no son la misma: un nombre muy común no basta.
  const comun = new Set(['maria', 'jose', 'juan', 'luis', 'ana', 'guadalupe']);
  return A.some((x) => B.some((y) => (x === y && (A.length === 1 || !comun.has(x))) || (x.slice(0, 3) === y.slice(0, 3) && A.length === 1)));
}

// ── Qué cursos tiene y si los compró él ──────────────────────────────────
export function esCompra(i, persona) {
  const c = i.generacion && i.generacion.curso;
  if (!c || c.tipo === 'empresarial' || i.tipo === 'cortesia' || ['circulo', 'beneficio_noi'].includes(i.origen)) return false;
  if (i.pedido) {
    const p = i.pedido;
    if (p.cancelado) return false;
    return (!!mail(p.email) && mail(p.email) === mail(persona.mail))
      || (!!tel10(p.telefono) && tel10(p.telefono) === tel10(persona.telefono))
      || (!!plano(p.cliente_nombre) && plano(p.cliente_nombre) === plano(persona.nombre));
  }
  const as = i.solicitud && i.solicitud.academia && i.solicitud.academia.asistentes;
  if (Array.isArray(as) && as.length > 1) return false; // alguien compró para varios
  return true;
}
export function resumir(inscripciones, persona) {
  const comprados = new Set(); const alumno = new Set(); let ultima = '';
  for (const i of inscripciones) {
    const g = i.generacion;
    if (!g || !g.curso || /PRUEBA|DEMO/i.test(g.clave || '') || i.acceso_revocado_at) continue;
    const curso = g.curso.nombre.replace(/\s+/g, ' ').trim();
    if (esCompra(i, persona)) {
      comprados.add(curso);
      const f = (i.pedido && i.pedido.creado_shopify) || (i.solicitud && i.solicitud.created_at) || '';
      if (f) { const d = new Date(f).toLocaleDateString('en-CA', { timeZone: 'America/Mexico_City' }); if (d > ultima) ultima = d; }
    } else alumno.add(curso);
  }
  for (const c of comprados) alumno.delete(c);
  return { comprados: [...comprados].sort(), alumno: [...alumno].sort(), ultima };
}

async function armarPlan(contacto) {
  const t = tel10(contacto.phone); const m = mail(contacto.email);
  const todos = await sbTodo('academia_participantes?select=id,nombre,mail,telefono');
  const suyos = todos.filter((p) => (t && tel10(p.telefono) === t) || (m && mail(p.mail) === m));
  if (!suyos.length) return { error: 'Ese contacto no aparece como alumno en Academia.' };
  if (new Set(suyos.map((p) => plano(p.nombre))).size > 1) return { error: 'Ese teléfono o correo lo comparten varios alumnos. Hay que revisarlo a mano.' };
  const persona = suyos.find((p) => mail(p.mail)) || suyos[0];
  const actual = [contacto.firstName, contacto.lastName].filter(Boolean).join(' ');
  if (!mismaPersona(actual, persona.nombre)) return { error: `En Respond se llama "${actual}" y el alumno es "${persona.nombre.trim()}". Parecen personas distintas: no lo toco.` };
  const ins = await sb('GET', `academia_inscripciones?participante_id=in.(${suyos.map((p) => p.id).join(',')})&select=id,tipo,origen,acceso_revocado_at,generacion_id,shopify_pedido_id,origen_solicitud_id`);
  const ids = (k) => [...new Set(ins.map((i) => i[k]).filter(Boolean))];
  const traer = (tabla, l, sel) => (l.length ? sb('GET', `${tabla}?id=in.(${l.join(',')})&select=${sel}`) : []);
  const [gens, peds, sols] = await Promise.all([
    traer('academia_generaciones', ids('generacion_id'), 'id,clave,curso_id'),
    traer('shopify_pedidos', ids('shopify_pedido_id'), 'id,email,telefono,cliente_nombre,cancelado,creado_shopify'),
    traer('solicitudes_factura', ids('origen_solicitud_id'), 'id,created_at,academia'),
  ]);
  const cursos = await traer('academia_cursos', [...new Set(gens.map((g) => g.curso_id))], 'id,nombre,tipo');
  const por = (l) => Object.fromEntries(l.map((x) => [x.id, x]));
  const G = por(gens); const C = por(cursos); const P = por(peds); const S = por(sols);
  const r = resumir(ins.map((i) => ({ ...i, generacion: G[i.generacion_id] && { ...G[i.generacion_id], curso: C[G[i.generacion_id].curso_id] }, pedido: P[i.shopify_pedido_id], solicitud: S[i.origen_solicitud_id] })), persona);
  if (!r.comprados.length && !r.alumno.length) return { error: 'Ese alumno no tiene cursos activos.' };

  const avisos = [];
  const envio = { ...partirNombre(persona.nombre) };
  // Mismo nombre, solo cambian acentos: se queda el de Respond si está bien escrito.
  if (plano(actual) === plano(persona.nombre) && actual !== actual.toUpperCase() && actual !== actual.toLowerCase()) { envio.firstName = contacto.firstName || ''; envio.lastName = contacto.lastName || ''; }
  if (mail(persona.mail) && !m) envio.email = mail(persona.mail);
  else if (mail(persona.mail) && m !== mail(persona.mail)) avisos.push('El correo de Respond es distinto al de la app. No lo cambio.');
  envio.custom_fields = [
    { name: 'compro_curso', value: r.comprados.length ? 'Sí' : 'Alumno' },
    { name: 'cursos_comprados', value: r.comprados.join(', ') || null },
    { name: 'cursos_alumno', value: r.alumno.join(', ') || null },
    { name: 'ultima_compra', value: r.ultima || null },
  ];
  return { envio, tag: r.comprados.length ? TAG_COMPRO : TAG_ALUMNO, avisos };
}

// ── Escribir ─────────────────────────────────────────────────────────────
async function asegurarCampos() {
  const hay = new Set(); let cursor = '';
  for (let i = 0; i < 10; i++) {
    const r = await respond('GET', `/space/custom_field?limit=50${cursor ? '&cursorId=' + cursor : ''}`);
    if (!r.ok) throw new Error(`Respond no dejó ver los campos (${r.status}): ${r.msg}`);
    const items = (r.j && r.j.items) || [];
    items.forEach((c) => { if (c.name) hay.add(c.name); if (c.slug) hay.add(c.slug); });
    const sig = r.j && r.j.pagination && r.j.pagination.next;
    const mm = sig && String(sig).match(/cursorId=(-?\d+)/);
    if (!items.length || !mm || mm[1] === cursor) break;
    cursor = mm[1];
  }
  const creados = [];
  for (const [name, description] of Object.entries(CAMPOS)) {
    if (hay.has(name)) continue;
    const r = await respond('POST', '/space/custom_field', { name, slug: name, description, dataType: 'text' });
    if (!r.ok) throw new Error(`No se pudo crear el campo "${name}" (${r.status}): ${r.msg}`);
    creados.push(name);
  }
  return creados;
}
async function ponerTag(ruta, tag) {
  let r = await respond('POST', `${ruta}/tag`, [tag]);
  if (!r.ok) { await respond('POST', '/space/tag', { name: tag }); r = await respond('POST', `${ruta}/tag`, [tag]); }
  return r;
}
const campo = (c, n) => { const f = ((c && c.custom_fields) || []).find((x) => x.name === n); return f && f.value != null && f.value !== '' ? f.value : null; };
const foto = (c) => ({ firstName: c.firstName || '', lastName: c.lastName || '', phone: c.phone || null, email: c.email || null, language: c.language || null, countryCode: c.countryCode || null, lifecycle: c.lifecycle || null, tags: c.tags || [], custom_fields: c.custom_fields || [] });

// Compara cómo quedó contra lo esperado: lo pedido cambió y lo demás sigue igual.
export function revisar(antes, envio, tag, despues) {
  const mal = [];
  for (const k of ['firstName', 'lastName', 'email']) {
    const debe = k in envio ? envio[k] : antes[k];
    if ((debe || '') !== (despues[k] || '')) mal.push(`${k} no quedó como se esperaba`);
  }
  for (const f of envio.custom_fields) if ((f.value || null) !== campo(despues, f.name)) mal.push(`El campo ${f.name} no quedó como se esperaba`);
  for (const f of antes.custom_fields) if (!(f.name in CAMPOS) && campo(antes, f.name) !== campo(despues, f.name)) mal.push(`Cambió el campo ${f.name}, que no se debía tocar`);
  for (const k of ['phone', 'lifecycle', 'language', 'countryCode']) if ((antes[k] || null) !== (despues[k] || null)) mal.push(`Cambió ${k}, que no se debía tocar`);
  if (tag && !despues.tags.includes(tag)) mal.push(`Falta la etiqueta ${tag}`);
  for (const x of antes.tags) if (!despues.tags.includes(x)) mal.push(`Se perdió la etiqueta ${x}`);
  return mal;
}

export default async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ ok: false, error: 'Método no soportado' });
  const auth = req.headers.authorization || '';
  if (!auth.startsWith('Bearer ')) return res.status(401).json({ ok: false, error: 'No autorizado' });
  try {
    const u = await fetch(`${SURL}/auth/v1/user`, { headers: { apikey: SKEY, Authorization: auth } });
    if (!u.ok) return res.status(401).json({ ok: false, error: 'Tu sesión venció. Vuelve a entrar.' });
    const uid = (await u.json()).id;
    const [usr] = await sb('GET', `usuarios?id=eq.${uid}&select=id,nombre,rol,activo`);
    if (!usr || usr.rol !== 'director' || usr.activo === false) return res.status(403).json({ ok: false, error: 'Solo Dirección puede usar esto.' });
    if (!RESPOND_TOKEN) return res.status(200).json({ ok: false, error: 'Falta la clave de Respond en Vercel.' });

    const b = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body || {});
    const id = Number(b.respond_id || IDS_PERMITIDOS[0]);
    if (!IDS_PERMITIDOS.includes(id)) return res.status(403).json({ ok: false, error: 'Ese contacto no está en la lista de prueba.' });
    const ruta = `/contact/${encodeURIComponent('id:' + id)}`;
    const quien = { hecho_por: usr.id, hecho_por_nombre: usr.nombre };

    if (b.accion === 'deshacer') {
      const [ult] = await sb('GET', `respond_escrituras?respond_id=eq.${id}&accion=eq.escribir&deshecho_at=is.null&order=created_at.asc&limit=1`);
      if (!ult) return res.status(200).json({ ok: false, error: 'No hay nada que deshacer.' });
      // Se vuelve a la copia más vieja: así estaba antes de la primera prueba.
      const a = ult.antes;
      const envio = { firstName: a.firstName || a.lastName || 'Sin nombre', lastName: a.lastName || null, email: a.email || null, custom_fields: Object.keys(CAMPOS).map((name) => ({ name, value: campo(a, name) })) };
      const ahora = foto(await leer(id));
      // Si la prueba borró algo que no debía, también se regresa.
      for (const f of a.custom_fields || []) if (!(f.name in CAMPOS) && campo(a, f.name) !== campo(ahora, f.name)) envio.custom_fields.push({ name: f.name, value: f.value });
      for (const k of ['phone', 'language', 'countryCode']) if (a[k] && a[k] !== ahora[k]) envio[k] = a[k];
      const r = await respond('PUT', ruta, envio);
      if (!r.ok) return res.status(200).json({ ok: false, error: `Respond no aceptó el cambio (${r.status}): ${r.msg}` });
      const quitar = [TAG_COMPRO, TAG_ALUMNO].filter((x) => !(a.tags || []).includes(x));
      const presentes = quitar.filter((x) => ahora.tags.includes(x));
      if (presentes.length) await respond('DELETE', `${ruta}/tag`, presentes);
      await espera(1500);
      const despues = foto(await leer(id));
      const avisos = revisar(a, envio, null, despues);
      if (quitar.some((x) => despues.tags.includes(x))) avisos.push('No se quitó la etiqueta de la prueba');
      await sb('POST', 'respond_escrituras', { respond_id: id, accion: 'deshacer', antes: ahora, enviado: envio, despues, avisos, ok: !avisos.length, ...quien });
      if (!avisos.length) await sb('PATCH', `respond_escrituras?respond_id=eq.${id}&accion=eq.escribir&deshecho_at=is.null`, { deshecho_at: new Date().toISOString() });
      return res.status(200).json({ ok: true, accion: 'deshacer', antes: ahora, despues, avisos });
    }

    if (!['ver', 'escribir'].includes(b.accion)) return res.status(400).json({ ok: false, error: 'Acción no válida.' });
    const antes = foto(await leer(id));
    const plan = await armarPlan(antes);
    if (plan.error) return res.status(200).json({ ok: false, error: plan.error });
    if (b.accion === 'ver') return res.status(200).json({ ok: true, accion: 'ver', antes, envio: plan.envio, tag: plan.tag, avisos: plan.avisos });

    const [reg] = await sb('POST', 'respond_escrituras', { respond_id: id, accion: 'escribir', antes, enviado: { ...plan.envio, tag: plan.tag }, ...quien });
    const creados = await asegurarCampos();
    const r = await respond('PUT', ruta, plan.envio);
    if (!r.ok) {
      await sb('PATCH', `respond_escrituras?id=eq.${reg.id}`, { avisos: [`${r.status}: ${r.msg}`] });
      return res.status(200).json({ ok: false, error: `Respond no aceptó el cambio (${r.status}): ${r.msg}`, creados });
    }
    const avisos = [...plan.avisos];
    const tg = await ponerTag(ruta, plan.tag);
    if (!tg.ok) avisos.push(`La etiqueta no se pudo poner (${tg.status}): ${tg.msg}`);
    await espera(1500);
    const despues = foto(await leer(id));
    const fallas = revisar(antes, plan.envio, plan.tag, despues);
    avisos.push(...fallas);
    await sb('PATCH', `respond_escrituras?id=eq.${reg.id}`, { despues, avisos, ok: !fallas.length });
    return res.status(200).json({ ok: true, accion: 'escribir', antes, envio: plan.envio, tag: plan.tag, despues, creados, avisos });
  } catch (e) {
    return res.status(500).json({ ok: false, error: String((e && e.message) || e).slice(0, 250) });
  }
}
