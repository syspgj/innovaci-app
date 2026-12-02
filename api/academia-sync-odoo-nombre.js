// api/academia-sync-odoo-nombre.js
//
// Jp, 2026-12-02 — el hueco que destapó el caso de Edith Chafino (pedido #1819).
//
// odoo-inscribir crea el res.partner UNA vez, con el nombre que tenía el
// participante en ese momento, y nunca lo vuelve a tocar. Así que cuando en la
// app se corrige el nombre, el correo o el teléfono del asistente —con el botón
// "Editar participante"— el alumno sigue apareciendo en Nodo con los datos
// viejos. En el caso de Edith, el usuario de Nodo quedó con el nombre de otra
// persona y el correo de ella.
//
// Esto empuja los datos de academia_participantes al res.partner de Odoo.
// No crea partners ni inscribe en cursos: eso es odoo-inscribir. Sólo corrige
// lo que ya existe, y nunca al revés (Odoo no le gana a la app).
//
// Entrada (POST JSON), una de las dos:
//   { participante_ids: ["uuid", ...] }
//   { inscripcion_ids:  ["uuid", ...] }   -> resuelve a sus participantes
// Autorización: sesión de la app (Bearer) o CRON_SECRET/SYNC_SECRET.
// NUNCA devuelve ni imprime la clave de Odoo.

export const config = { maxDuration: 60 };

const SURL = process.env.SUPABASE_URL || 'https://ydwouspzneacxfixlmmv.supabase.co';
const SKEY = process.env.SUPABASE_SERVICE_ROLE_KEY;
const uuidRe = /^[0-9a-f-]{36}$/i;

async function autorizado(req) {
  const auth = req.headers.authorization || '';
  const token = auth.startsWith('Bearer ') ? auth.slice(7) : '';
  if (!token) return false;
  const secretos = [process.env.SYNC_SECRET, process.env.CRON_SECRET].filter(Boolean);
  if (secretos.includes(token)) return true;
  const r = await fetch(`${SURL}/auth/v1/user`, { headers: { Authorization: `Bearer ${token}`, apikey: SKEY } });
  return r.ok;
}
async function sbGet(path) {
  const r = await fetch(`${SURL}/rest/v1/${path}`, { headers: { apikey: SKEY, Authorization: `Bearer ${SKEY}` } });
  if (!r.ok) throw new Error(`Supabase GET ${path} -> ${r.status}: ${(await r.text()).slice(0, 300)}`);
  return r.json();
}
async function rpc(url, service, method, args) {
  const r = await fetch(`${url}/jsonrpc`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', method: 'call', params: { service, method, args }, id: Date.now() }),
  });
  const j = await r.json().catch(() => ({}));
  if (j.error) throw new Error((j.error.data && j.error.data.message) || j.error.message || 'Error de Odoo');
  return j.result;
}

export default async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ ok: false, error: 'Método no permitido' });
  try {
    if (!SKEY) return res.status(200).json({ ok: false, error: 'Falta SUPABASE_SERVICE_ROLE_KEY' });
    if (!(await autorizado(req))) return res.status(401).json({ ok: false, error: 'No autorizado' });

    const body = req.body && typeof req.body === 'object' ? req.body : JSON.parse(req.body || '{}');

    let pIds = Array.isArray(body.participante_ids) ? body.participante_ids.filter((x) => uuidRe.test(String(x))) : [];
    const iIds = Array.isArray(body.inscripcion_ids) ? body.inscripcion_ids.filter((x) => uuidRe.test(String(x))) : [];

    // Si vinieron inscripciones, se resuelven a participantes (sin duplicar).
    if (iIds.length) {
      const filas = await sbGet(`academia_inscripciones?id=in.(${iIds.join(',')})&select=participante_id`);
      pIds = pIds.concat((filas || []).map((f) => f.participante_id).filter(Boolean));
    }
    pIds = [...new Set(pIds)];
    if (!pIds.length) return res.status(400).json({ ok: false, error: 'Falta participante_ids o inscripcion_ids' });
    if (pIds.length > 100) return res.status(400).json({ ok: false, error: 'Máximo 100 por llamada' });

    const URL_ = String(process.env.ODOO_URL || '').trim().replace(/\/+$/, '');
    const DB = String(process.env.ODOO_DB || '').trim();
    const LOGIN = String(process.env.ODOO_LOGIN || '').trim();
    const KEY = String(process.env.ODOO_API_KEY || '').trim();
    if (!URL_ || !DB || !LOGIN || !KEY) return res.status(200).json({ ok: false, error: 'Odoo no está configurado en Vercel.' });
    const uid = await rpc(URL_, 'common', 'authenticate', [DB, LOGIN, KEY, {}]);
    if (!uid) return res.status(200).json({ ok: false, error: 'Odoo rechazó el login/clave.' });
    const call = (modelo, metodo, args, kw) => rpc(URL_, 'object', 'execute_kw', [DB, uid, KEY, modelo, metodo, args, kw || {}]);

    const personas = await sbGet(`academia_participantes?id=in.(${pIds.join(',')})&select=id,nombre,mail,telefono`);

    const hechos = [], sin_partner = [], errores = [];

    for (const p of personas) {
      try {
        // El partner se localiza primero por el id que guardó la inscripción
        // (es el vínculo fuerte) y, si no hay, por correo.
        let pid = null;
        const ins = await sbGet(`academia_inscripciones?participante_id=eq.${p.id}&odoo_partner_id=not.is.null&select=odoo_partner_id&limit=1`);
        if (ins && ins[0]) pid = ins[0].odoo_partner_id;
        if (!pid && p.mail) {
          const f = await call('res.partner', 'search_read', [[['email', '=ilike', p.mail]]], { fields: ['id'], limit: 1 });
          pid = f && f[0] && f[0].id;
        }
        if (!pid) { sin_partner.push({ id: p.id, nombre: p.nombre, mail: p.mail }); continue; }

        const actual = await call('res.partner', 'read', [[pid]], { fields: ['name', 'email', 'phone'] });
        const a = (actual && actual[0]) || {};

        const vals = {};
        if (p.nombre && String(a.name || '') !== p.nombre) vals.name = p.nombre;
        if (p.mail && String(a.email || '').toLowerCase() !== String(p.mail).toLowerCase()) vals.email = p.mail;
        if (p.telefono && String(a.phone || '') !== String(p.telefono)) vals.phone = String(p.telefono);

        if (!Object.keys(vals).length) {
          hechos.push({ id: p.id, nombre: p.nombre, partner_id: pid, cambios: null, nota: 'ya estaba igual' });
          continue;
        }
        await call('res.partner', 'write', [[pid], vals]);
        hechos.push({ id: p.id, nombre: p.nombre, partner_id: pid, antes: { name: a.name, email: a.email, phone: a.phone }, cambios: vals });
      } catch (e) {
        errores.push({ id: p.id, nombre: p.nombre, error: String((e && e.message) || e) });
      }
    }

    return res.status(200).json({ ok: true, actualizados: hechos.filter((h) => h.cambios).length, hechos, sin_partner, errores });
  } catch (e) {
    return res.status(500).json({ ok: false, error: String((e && e.message) || e) });
  }
}
