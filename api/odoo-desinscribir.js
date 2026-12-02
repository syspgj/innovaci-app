// api/odoo-desinscribir.js
//
// Jp, 2026-12-02 — la operación inversa de odoo-inscribir, que no existía.
// Quita al alumno del curso en Odoo (borra su slide.channel.partner) cuando
// su acceso venció: el año de las grabaciones o la membresía de Círculo.
//
// ADVERTENCIA, decidida a conciencia con Jp: al quitar el slide.channel.partner
// el alumno PIERDE SU AVANCE en Odoo. Si vuelve a contratar, su barra de
// progreso arranca de cero. Se acepta porque el expediente académico real
// —asistencias, prácticas, calificación, constancias— vive en esta app, no en
// Odoo. No se desactiva el usuario de portal: eso le quitaría también los
// cursos que sí tiene vigentes.
//
// Se marca academia_inscripciones.acceso_revocado_at / acceso_revocado_motivo
// para que siempre se pueda reconstruir qué se quitó, cuándo y por qué regla.
// Es REVERSIBLE: volver a darle acceso es el botón "Inscribir en Odoo" de
// siempre (odoo-inscribir), que además limpia la marca de revocado.
//
// Entrada (POST JSON): { inscripcion_ids:[...], motivo, confirmar:true }
//   'confirmar' es obligatorio a propósito: es una operación destructiva y no
//   debe poder dispararse por una llamada mal armada.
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
async function sbPatch(path, body) {
  await fetch(`${SURL}/rest/v1/${path}`, {
    method: 'PATCH',
    headers: { apikey: SKEY, Authorization: `Bearer ${SKEY}`, 'Content-Type': 'application/json', Prefer: 'return=minimal' },
    body: JSON.stringify(body),
  }).catch(() => {});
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
    if (body.confirmar !== true) {
      return res.status(400).json({ ok: false, error: 'Falta confirmar:true — esta operación le quita el acceso al alumno y borra su avance en Odoo.' });
    }
    const ids = Array.isArray(body.inscripcion_ids) ? body.inscripcion_ids.filter((x) => uuidRe.test(String(x))) : [];
    if (!ids.length) return res.status(400).json({ ok: false, error: 'Falta inscripcion_ids' });
    if (ids.length > 50) return res.status(400).json({ ok: false, error: 'Máximo 50 por llamada' });
    const motivo = String(body.motivo || 'Acceso vencido').slice(0, 200);

    const URL_ = String(process.env.ODOO_URL || '').trim().replace(/\/+$/, '');
    const DB = String(process.env.ODOO_DB || '').trim();
    const LOGIN = String(process.env.ODOO_LOGIN || '').trim();
    const KEY = String(process.env.ODOO_API_KEY || '').trim();
    if (!URL_ || !DB || !LOGIN || !KEY) return res.status(200).json({ ok: false, error: 'Odoo no está configurado en Vercel.' });
    const uid = await rpc(URL_, 'common', 'authenticate', [DB, LOGIN, KEY, {}]);
    if (!uid) return res.status(200).json({ ok: false, error: 'Odoo rechazó el login/clave.' });
    const call = (modelo, metodo, args, kw) => rpc(URL_, 'object', 'execute_kw', [DB, uid, KEY, modelo, metodo, args, kw || {}]);

    const filas = await sbGet(
      `academia_inscripciones?id=in.(${ids.join(',')})`
      + '&select=id,folio,odoo_partner_id,odoo_inscrito_at,participante:participante_id(nombre,mail),generacion_id');

    const ahora = new Date().toISOString();
    const hechos = [], errores = [];

    for (const f of filas) {
      try {
        // Los cursos de Odoo ligados a ESA generación.
        const ligas = await sbGet(`academia_generacion_odoo?generacion_id=eq.${f.generacion_id}&select=odoo_channel_id`);
        const canales = (ligas || []).map((x) => x.odoo_channel_id).filter(Boolean);

        let pid = f.odoo_partner_id;
        if (!pid) {
          const mail = (f.participante && f.participante.mail) || '';
          if (mail) {
            const p = await call('res.partner', 'search_read', [[['email', '=ilike', mail]]], { fields: ['id'], limit: 1 });
            pid = p && p[0] && p[0].id;
          }
        }

        let quitados = 0;
        if (pid && canales.length) {
          const miembros = await call('slide.channel.partner', 'search_read',
            [[['partner_id', '=', pid], ['channel_id', 'in', canales]]], { fields: ['id'] });
          const mids = (miembros || []).map((m) => m.id);
          if (mids.length) { await call('slide.channel.partner', 'unlink', [mids]); quitados = mids.length; }
        }

        // Se marca aunque no hubiera nada que quitar: el resultado buscado
        // —que no tenga acceso— se cumple igual, y así no se reintenta en vano.
        await sbPatch(`academia_inscripciones?id=eq.${f.id}`, {
          acceso_revocado_at: ahora,
          acceso_revocado_motivo: motivo,
          odoo_inscrito_at: null,
        });
        hechos.push({ id: f.id, folio: f.folio, alumno: f.participante?.nombre, cursos_quitados: quitados });
      } catch (e) {
        errores.push({ id: f.id, folio: f.folio, alumno: f.participante?.nombre, error: String((e && e.message) || e) });
      }
    }

    return res.status(200).json({ ok: true, revocadas: hechos.length, hechos, errores });
  } catch (e) {
    return res.status(500).json({ ok: false, error: String((e && e.message) || e) });
  }
}
