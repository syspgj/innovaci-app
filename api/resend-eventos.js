// api/resend-eventos.js
//
// Recibe de Resend que paso con cada correo de los comunicados: llego, reboto,
// lo marcaron como spam o la persona se dio de baja (Jp, 2026-12-29).
// Se enciende una vez desde Marketing > Comunicados > "Activar resultados", que
// crea el webhook y guarda su clave de firma en comunicados_config.
// Sin firma valida no se guarda nada. Los demas correos de la app se ignoran.
import crypto from 'crypto';

export const config = { api: { bodyParser: false } };
const SURL = process.env.SUPABASE_URL || 'https://ydwouspzneacxfixlmmv.supabase.co';
const SKEY = process.env.SUPABASE_SERVICE_ROLE_KEY;

async function sb(path, opt = {}) {
  const r = await fetch(`${SURL}/rest/v1/${path}`, { ...opt, headers: { apikey: SKEY, Authorization: `Bearer ${SKEY}`, 'Content-Type': 'application/json', ...(opt.headers || {}) } });
  if (!r.ok) throw new Error(`Supabase ${r.status}`);
  const t = await r.text(); return t ? JSON.parse(t) : [];
}
const leerCrudo = (req) => new Promise((ok, mal) => { const p = []; req.on('data', (c) => p.push(c)); req.on('end', () => ok(Buffer.concat(p))); req.on('error', mal); });

// Firma Svix: HMAC-SHA256 de "id.fecha.cuerpo" con la clave en base64.
export function firmaValida(secreto, h, crudo, ahora = Date.now()) {
  const id = h['svix-id'], ts = h['svix-timestamp'], firmas = String(h['svix-signature'] || '');
  if (!secreto || !id || !ts || Math.abs(ahora / 1000 - Number(ts)) > 300) return false;
  const k = Buffer.from(String(secreto).replace(/^whsec_/, ''), 'base64');
  const e = crypto.createHmac('sha256', k).update(`${id}.${ts}.`).update(crudo).digest();
  return firmas.split(' ').some((f) => { const [v, s] = f.split(','); const b = Buffer.from(s || '', 'base64'); return v === 'v1' && b.length === e.length && crypto.timingSafeEqual(b, e); });
}

export default async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ ok: false });
  try {
    const crudo = await leerCrudo(req);
    const [c] = await sb('comunicados_config?clave=eq.webhook_secreto&select=valor');
    if (!firmaValida(c && c.valor, req.headers, crudo)) return res.status(401).json({ ok: false });
    const ev = JSON.parse(crudo.toString('utf8')), d = ev.data || {}, cuando = ev.created_at || new Date().toISOString();

    if (ev.type === 'contact.updated') {
      if (d.unsubscribed !== true || !d.email) return res.status(200).json({ ok: true, ignorado: true });
      // La baja se apunta al ultimo comunicado que recibio esa persona.
      const correo = String(d.email).toLowerCase();
      const f = await sb(`comunicados_resultados?correo=eq.${encodeURIComponent(correo)}&select=comunicado_id,baja_at,com:comunicado_id(programado_para)`);
      if (f.some((x) => x.baja_at)) return res.status(200).json({ ok: true });
      const u = f.filter((x) => x.com && new Date(x.com.programado_para) <= new Date()).sort((a, b) => new Date(b.com.programado_para) - new Date(a.com.programado_para))[0];
      if (u) await sb(`comunicados_resultados?comunicado_id=eq.${u.comunicado_id}&correo=eq.${encodeURIComponent(correo)}`, { method: 'PATCH', body: JSON.stringify({ baja_at: cuando, updated_at: new Date().toISOString() }) });
      return res.status(200).json({ ok: true });
    }

    const b = d.bounce || {}, x = {
      'email.delivered': { entregado_at: cuando },
      'email.bounced': { rebote_at: cuando, rebote_tipo: b.type || 'Rebote', rebote_motivo: String(b.message || '').slice(0, 300) || null },
      'email.suppressed': { rebote_at: cuando, rebote_tipo: 'Suppressed', rebote_motivo: 'Ya había rebotado antes o lo marcó como spam.' },
      'email.failed': { rebote_at: cuando, rebote_tipo: 'Failed', rebote_motivo: String((d.failed && d.failed.reason) || '').slice(0, 300) || null },
      'email.complained': { spam_at: cuando },
    }[ev.type];
    const uuid = (v) => /^[0-9a-f-]{36}$/i.test(String(v || ''));
    if (!x || !(uuid(d.broadcast_id) || uuid(d.email_id))) return res.status(200).json({ ok: true, ignorado: true });
    const [com] = uuid(d.broadcast_id) ? await sb(`comunicados?broadcast_id=eq.${d.broadcast_id}&select=id&limit=1`) : await sb(`comunicados?envio_ids=cs.{${d.email_id}}&select=id&limit=1`);
    if (!com) return res.status(200).json({ ok: true, ignorado: true });
    const filas = [].concat(d.to || []).map((m) => ({ comunicado_id: com.id, correo: String(m).toLowerCase(), ...x, updated_at: new Date().toISOString() }));
    if (filas.length) await sb('comunicados_resultados?on_conflict=comunicado_id,correo', { method: 'POST', headers: { Prefer: 'resolution=merge-duplicates,return=minimal' }, body: JSON.stringify(filas) });
    return res.status(200).json({ ok: true });
  } catch (e) {
    console.error('resend-eventos', e && e.message);
    return res.status(500).json({ ok: false }); // Resend lo vuelve a intentar
  }
}
