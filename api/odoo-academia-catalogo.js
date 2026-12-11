// api/odoo-academia-catalogo.js
//
// Jp, 2026-12-11 — Deja listo el catálogo público de Academia en Odoo.
//
// El problema que resuelve: el sitio tenía 62 cursos y la vitrina vacía. No
// era que faltara publicarlos — 59 decían "PUBLICADO" — sino que TODOS tenían
// "Mostrar curso a: Asistentes del curso". En Odoo "publicado" sólo significa
// que el curso está activo; la visibilidad es otra cosa y es la que decide
// quién lo ve. Encima, en los cursos nuevos el contenido se carga sin
// publicar: el diplomado de COI tenía 18 h 50 min de material y cero
// lecciones visibles.
//
// Hacerlo a mano son más de 150 clics y un contenido que se te pase es un
// alumno que pagó $3,999 y le falta una sesión. Por eso se hace desde aquí.
//
// QUÉ TOCA, y nada más eso:
//   Los cursos de Odoo que están ligados a una generación de la app Y a un
//   producto de Shopify (o sea, los que de verdad se venden), quitando:
//     · los empresariales y de cliente  → nunca públicos, llevan el nombre
//       del cliente y eso no se expone
//     · los grupos con fecha (GMAY26, Noviembre, Diciembre)
//     · las masterclass (son el gancho gratuito, no catálogo)
//     · el Cierre de Año y el Aguinaldo EN VIVO, porque ya tienen su gemelo
//       24/7 y se verían dos fichas casi iguales
//
// QUÉ HACE con cada uno:
//   1. Publica las diapositivas que estén sin publicar.
//   2. visibility=public + enroll=invite → la ficha y el temario se ven,
//      pero el contenido sigue bajo llave y nadie se auto-inscribe.
//      Capacitación sigue siendo quien inscribe.
//   3. Publica el curso en el sitio.
//   4. Le pone etiqueta de Sistema (NOI, COI, SAE…) y, si aplica, de
//      Temporada, para que el catálogo tenga filtros de verdad.
//
// accion: 'plan' (por omisión) NO escribe nada — devuelve exactamente qué
// haría. 'aplicar' lo ejecuta.
//
// NUNCA devuelve ni imprime claves.

export const config = { maxDuration: 300 };

const SURL = process.env.SUPABASE_URL || 'https://ydwouspzneacxfixlmmv.supabase.co';
const SKEY = process.env.SUPABASE_SERVICE_ROLE_KEY;

const H = () => ({ apikey: SKEY, Authorization: `Bearer ${SKEY}`, 'Content-Type': 'application/json' });
const norm = (s) => String(s == null ? '' : s);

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
async function rpcOdoo(url, service, method, args) {
  const r = await fetch(`${url}/jsonrpc`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', method: 'call', params: { service, method, args }, id: Date.now() }),
  });
  const j = await r.json().catch(() => ({}));
  if (j.error) throw new Error((j.error.data && j.error.data.message) || j.error.message || 'Error de Odoo');
  return j.result;
}

// ─── La regla ───────────────────────────────────────────────────────────────
// Se decide por el NOMBRE del curso en Odoo, que es lo único que describe de
// verdad qué es. Los datos de la app sólo dicen si se vende o no.
const FUERA = [
  { re: /empresarial/i, motivo: 'empresarial / de cliente' },
  { re: /gmay\s*26|noviembre|diciembre/i, motivo: 'grupo con fecha' },
  { re: /masterclass|massterclas/i, motivo: 'masterclass (gancho gratuito)' },
];
function decidir(nombre) {
  const n = norm(nombre);
  for (const f of FUERA) if (f.re.test(n)) return { entra: false, motivo: f.motivo };
  const es247 = /24\s*\/\s*7/.test(n);
  // El Cierre de Año y el Aguinaldo en vivo ya tienen su gemelo 24/7.
  if (!es247 && /(cierre de a|aguinaldo)/i.test(n)) {
    return { entra: false, motivo: 'versión en vivo; ya existe la 24/7' };
  }
  return { entra: true, motivo: es247 ? '24/7' : 'permanente' };
}

const SISTEMAS = [
  { tag: 'Siigo Fiscal', re: /siigo\s+fiscal/i },
  { tag: 'NOI', re: /\bNOI\b/i },
  { tag: 'COI', re: /\bCOI\b/i },
  { tag: 'SAE', re: /\bSAE\b/i },
  { tag: 'BANCO', re: /\bBANCO\b/i },
  { tag: 'PROD', re: /\bPROD\b/i },
];
const TEMPORADAS = [
  { tag: 'Cierre de año', re: /cierre de a/i },
  { tag: 'Aguinaldo', re: /aguinaldo/i },
  { tag: 'PTU', re: /\bPTU\b/i },
  { tag: 'DIOT', re: /\bDIOT\b/i },
];
function sistemaDe(n) { const m = SISTEMAS.find((s) => s.re.test(norm(n))); return m ? m.tag : null; }
function temporadaDe(n) { const m = TEMPORADAS.find((s) => s.re.test(norm(n))); return m ? m.tag : null; }

export default async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ ok: false, error: 'Método no permitido' });
  try {
    if (!SKEY) return res.status(200).json({ ok: false, error: 'Falta SUPABASE_SERVICE_ROLE_KEY' });
    const u = await usuarioDeSesion(req);
    if (!u) return res.status(401).json({ ok: false, error: 'No autorizado' });

    const body = req.body && typeof req.body === 'object' ? req.body : JSON.parse(req.body || '{}');
    const aplicar = String(body.accion || 'plan') === 'aplicar';

    const URL_ = String(process.env.ODOO_URL || '').trim().replace(/\/+$/, '');
    const DB = String(process.env.ODOO_DB || '').trim();
    const LOGIN = String(process.env.ODOO_LOGIN || '').trim();
    const KEY = String(process.env.ODOO_API_KEY || '').trim();
    if (!(URL_ && DB && LOGIN && KEY)) return res.status(200).json({ ok: false, error: 'Faltan los datos de conexión a Odoo en el servidor.' });

    // ── 1. Qué cursos se venden, según la app ──────────────────────────────
    const [ligas, mapa] = await Promise.all([
      sbGet('academia_generacion_odoo?select=generacion_id,odoo_channel_id,odoo_nombre'),
      sbGet('shopify_producto_map?select=clave,variante,precio,generacion_ids'),
    ]);
    const genConVenta = new Set();
    (mapa || []).forEach((m) => (m.generacion_ids || []).forEach((g) => genConVenta.add(String(g))));

    const porCanal = new Map();
    (ligas || []).forEach((l) => {
      const cid = Number(l.odoo_channel_id);
      if (!cid) return;
      const vende = genConVenta.has(String(l.generacion_id));
      const prev = porCanal.get(cid);
      if (!prev) porCanal.set(cid, { canal: cid, nombre: l.odoo_nombre, vende });
      else if (vende) prev.vende = true;
    });

    const entran = [], fuera = [];
    for (const c of porCanal.values()) {
      if (!c.vende) { fuera.push({ ...c, motivo: 'no está ligado a ningún producto de Shopify' }); continue; }
      const d = decidir(c.nombre);
      (d.entra ? entran : fuera).push({ ...c, motivo: d.motivo, sistema: sistemaDe(c.nombre), temporada: temporadaDe(c.nombre) });
    }
    entran.sort((a, b) => a.canal - b.canal);

    // ── 2. Odoo ────────────────────────────────────────────────────────────
    const uid = await rpcOdoo(URL_, 'common', 'authenticate', [DB, LOGIN, KEY, {}]);
    const call = (m, me, a, kw) => rpcOdoo(URL_, 'object', 'execute_kw', [DB, uid, KEY, m, me, a, kw || {}]);

    const ids = entran.map((e) => e.canal);
    const canales = ids.length
      ? await call('slide.channel', 'read', [ids], { fields: ['id', 'name', 'visibility', 'enroll', 'is_published', 'tag_ids'] })
      : [];
    const porId = new Map(canales.map((c) => [c.id, c]));

    // Diapositivas sin publicar, por curso.
    const sinPublicar = ids.length
      ? await call('slide.slide', 'search_read', [[['channel_id', 'in', ids], ['is_published', '=', false]]], { fields: ['id', 'channel_id', 'name'], limit: 2000 })
      : [];
    const slidesPorCanal = new Map();
    sinPublicar.forEach((s) => {
      const cid = Array.isArray(s.channel_id) ? s.channel_id[0] : s.channel_id;
      if (!slidesPorCanal.has(cid)) slidesPorCanal.set(cid, []);
      slidesPorCanal.get(cid).push(s.id);
    });

    // Etiquetas que harían falta.
    const sistemasNec = [...new Set(entran.map((e) => e.sistema).filter(Boolean))];
    const temporadasNec = [...new Set(entran.map((e) => e.temporada).filter(Boolean))];

    const plan = entran.map((e) => {
      const c = porId.get(e.canal) || {};
      const slides = slidesPorCanal.get(e.canal) || [];
      return {
        canal: e.canal,
        nombre: c.name || e.nombre,
        motivo: e.motivo,
        publicar_contenidos: slides.length,
        visibilidad: c.visibility === 'public' ? 'ya está en Todos' : `${c.visibility} → public`,
        inscripcion: c.enroll === 'invite' ? 'ya está por invitación' : `${c.enroll} → invite`,
        publicar_curso: c.is_published ? 'ya publicado' : 'se publica',
        etiqueta_sistema: e.sistema,
        etiqueta_temporada: e.temporada,
      };
    });

    const resumen = {
      cursos_que_entran: entran.length,
      cursos_fuera: fuera.length,
      contenidos_a_publicar: sinPublicar.length,
      etiquetas_sistema: sistemasNec,
      etiquetas_temporada: temporadasNec,
    };

    if (!aplicar) {
      return res.status(200).json({ ok: true, modo: 'plan', resumen, plan, fuera, nota: 'No se tocó nada. Manda accion:"aplicar" para ejecutarlo.' });
    }

    // ── 3. Aplicar ─────────────────────────────────────────────────────────
    const hecho = [];
    const fallas = [];

    // 3a. Grupos de etiquetas y etiquetas.
    const tagIdPorNombre = new Map();
    async function grupo(nombre) {
      const ya = await call('slide.channel.tag.group', 'search_read', [[['name', '=', nombre]]], { fields: ['id'], limit: 1 });
      if (ya && ya[0]) return ya[0].id;
      return call('slide.channel.tag.group', 'create', [{ name: nombre, is_published: true }]);
    }
    async function etiqueta(nombre, grupoId) {
      const ya = await call('slide.channel.tag', 'search_read', [[['name', '=', nombre], ['group_id', '=', grupoId]]], { fields: ['id'], limit: 1 });
      if (ya && ya[0]) return ya[0].id;
      return call('slide.channel.tag', 'create', [{ name: nombre, group_id: grupoId }]);
    }
    try {
      const gSis = await grupo('Sistema');
      for (const s of sistemasNec) tagIdPorNombre.set('S:' + s, await etiqueta(s, gSis));
      if (temporadasNec.length) {
        const gTem = await grupo('Temporada');
        for (const t of temporadasNec) tagIdPorNombre.set('T:' + t, await etiqueta(t, gTem));
      }
      hecho.push({ paso: 'etiquetas', sistema: sistemasNec, temporada: temporadasNec });
    } catch (e) {
      fallas.push({ paso: 'etiquetas', error: String((e && e.message) || e) });
    }

    // 3b. Curso por curso.
    for (const e of entran) {
      const c = porId.get(e.canal);
      if (!c) { fallas.push({ canal: e.canal, error: 'el curso ya no existe en Odoo' }); continue; }
      const r = { canal: e.canal, nombre: c.name };
      try {
        const slides = slidesPorCanal.get(e.canal) || [];
        if (slides.length) {
          await call('slide.slide', 'write', [slides, { is_published: true }]);
          r.contenidos_publicados = slides.length;
        }
        const vals = {};
        if (c.visibility !== 'public') vals.visibility = 'public';
        if (c.enroll !== 'invite') vals.enroll = 'invite';
        if (!c.is_published) vals.is_published = true;
        const tags = [];
        if (e.sistema && tagIdPorNombre.has('S:' + e.sistema)) tags.push(tagIdPorNombre.get('S:' + e.sistema));
        if (e.temporada && tagIdPorNombre.has('T:' + e.temporada)) tags.push(tagIdPorNombre.get('T:' + e.temporada));
        const nuevas = tags.filter((t) => !(c.tag_ids || []).includes(t));
        if (nuevas.length) vals.tag_ids = [[4, nuevas[0]]].concat(nuevas.slice(1).map((t) => [4, t]));
        if (Object.keys(vals).length) {
          await call('slide.channel', 'write', [[e.canal], vals]);
          r.ajustes = Object.keys(vals);
        }
        hecho.push(r);
      } catch (err) {
        fallas.push({ canal: e.canal, nombre: c.name, error: String((err && err.message) || err) });
      }
    }

    return res.status(200).json({
      ok: fallas.length === 0, modo: 'aplicar', resumen,
      publicados: hecho.filter((h) => h.canal).length,
      contenidos_publicados: hecho.reduce((a, h) => a + (h.contenidos_publicados || 0), 0),
      hecho, fallas,
    });
  } catch (e) {
    return res.status(500).json({ ok: false, error: String((e && e.message) || e) });
  }
}
