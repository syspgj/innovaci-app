// api/academia-evaluaciones-check.js
//
// Vigilante diario de constancias (Jp, 2026-12-29): que a Capacitacion no se le
// pase subir asistencias ni calificaciones, ni entregar una constancia.
// Este archivo estaba programado en vercel.json pero no existia, asi que el
// aviso de evaluaciones nunca salio.
//
// A las 7:00 am en dias habiles (sin sabado, domingo ni festivos) manda al Telegram de Capacitacion y por correo:
//   1) Clases que ya pasaron y no tienen la asistencia capturada.
//   2) Plus/Premium EN VIVO con laboratorio vencido y practicas sin calificar
//      (los 24/7 no: su constancia se atiende cuando el alumno la pide).
//   3) Laboratorios 24/7 ya cerrados sin confirmar si se le aviso al alumno.
//   4) Constancias listas que no se han entregado, y por que.
// Si algo lleva 2 dias o mas, el correo va con copia a Direccion.
// Sin pendientes no manda nada. Prueba: ?dryRun=1 con la clave de cron.
export const config = { maxDuration: 60 };
const SURL = 'https://ydwouspzneacxfixlmmv.supabase.co';
const DIRECCION = 'joss@innovaci.com.mx';
const esc = (x) => String(x == null ? '' : x).replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
const D = 86400000;
const suma = (f, n) => new Date(Date.parse(f + 'T00:00:00Z') + n * D).toISOString().slice(0, 10);
const entre = (a, b) => Math.round((Date.parse(b + 'T00:00:00Z') - Date.parse(a + 'T00:00:00Z')) / D);
// Dias habiles: lunes a viernes, sin los descansos obligatorios de ley (LFT art. 74).
export function esLaboral(f) {
  const [y, m, d] = f.split('-').map(Number), w = new Date(f + 'T12:00:00Z').getUTCDay();
  if (w === 0 || w === 6 || ['01-01', '05-01', '09-16', '12-25'].includes(f.slice(5))) return false;
  const lunesN = (mes, n) => 1 + ((8 - new Date(Date.UTC(y, mes - 1, 1)).getUTCDay()) % 7) + (n - 1) * 7;
  return !((m === 2 && d === lunesN(2, 1)) || (m === 3 && d === lunesN(3, 3)) || (m === 11 && d === lunesN(11, 3)));
}
const hace = (n) => (n <= 0 ? 'hoy' : n === 1 ? 'desde ayer' : `hace ${n} días`);

async function sb(path) {
  const k = process.env.SUPABASE_SERVICE_ROLE_KEY, out = [];
  for (let i = 0; i < 20; i++) {
    const r = await fetch(`${SURL}/rest/v1/${path}&order=id.asc&limit=1000&offset=${i * 1000}`, { headers: { apikey: k, Authorization: `Bearer ${k}` } });
    if (!r.ok) throw new Error(`Supabase ${r.status}: ${(await r.text()).slice(0, 200)}`);
    const p = await r.json(); out.push(...p); if (p.length < 1000) break;
  }
  return out;
}
// Misma regla que academiaVigenciaInfo en index.html.
export function venceLab(g, i) {
  if (i.fecha_fin_laboratorio) return i.fecha_fin_laboratorio;
  const ext = !!i.practicas_extension, c = g.curso || {};
  const exp = ext ? g.fecha_limite_practicas_extension : g.fecha_limite_practicas;
  if (exp) return exp;
  if (!c.ventana_practicas_dias) return null;
  const cont = c.modalidad === '24_7' || !g.fecha_fin;
  const base = cont ? String(i.atencion?.acceso_enviado_at || i.odoo_inscrito_at || i.created_at || '').slice(0, 10) : g.fecha_fin;
  return base ? suma(base, c.ventana_practicas_dias + (ext ? (c.practicas_extension_dias || 0) : 0)) : null;
}
// Dias habiles cumplidos despues del vencimiento: el plazo son 3 (72 horas).
export function habiles(desde, hoy) {
  let n = 0;
  for (let f = suma(desde, 1); f <= hoy; f = suma(f, 1)) { const d = new Date(f + 'T00:00:00Z').getUTCDay(); if (d && d !== 6) n++; }
  return n;
}
// Misma regla que academiaLabAvisado en index.html.
export function avisado(i) {
  return (i.avisos || []).some((a) => /^Laboratorio vencido: /.test(a.tipo) || (/laboratorio/i.test(a.tipo) && /^(Vigencia|Correo autom)/.test(a.tipo) && String(a.enviada_en).slice(0, 10) > (i.fecha_inicio_laboratorio || '')) || (a.tipo === 'Fin de vigencia' && String(a.enviada_en).slice(0, 10) >= i.fecha_fin_laboratorio));
}
export function calcular({ insc, asis, prac, ses, cons }, hoy) {
  const A = {}, P = {}, S = {};
  asis.forEach((a) => { if (a.asistio !== null) (A[a.inscripcion_id] = A[a.inscripcion_id] || new Set()).add(a.numero_sesion); });
  prac.forEach((p) => { P[p.inscripcion_id] = (P[p.inscripcion_id] || 0) + 1; });
  ses.forEach((s) => { (S[s.generacion_id] = S[s.generacion_id] || []).push(s); });
  const G = {}, evaluar = [], confirmar = [];
  for (const i of insc) {
    const g = i.generacion, c = g?.curso;
    if (!g || !c || i.estatus_final || i.acceso_revocado_at || g.archivado_manual || g.clave === 'DEMO-EJEMPLO' || (i.constancias || []).length) continue;
    if (c.modalidad !== '24_7' && g.fecha_fin) {
      let pas = (S[g.id] || []).filter((s) => s.fecha && s.fecha < hoy);
      if (!(S[g.id] || []).length && g.fecha_fin < hoy) pas = [{ numero_sesion: null, fecha: g.fecha_fin }];
      const faltan = pas.filter((s) => (s.numero_sesion == null ? !A[i.id] : !A[i.id]?.has(s.numero_sesion)) && entre(s.fecha, hoy) <= 45);
      if (faltan.length) {
        const x = G[g.id] = G[g.id] || { curso: c.nombre, clave: g.clave, alumnos: new Set(), fecha: faltan[0].fecha };
        x.alumnos.add(i.id); faltan.forEach((s) => { if (s.fecha < x.fecha) x.fecha = s.fecha; });
      }
    }
    if (c.modalidad === '24_7' && i.nivel_acceso !== 'esencial' && i.fecha_fin_laboratorio && i.fecha_fin_laboratorio < hoy && !avisado(i)) confirmar.push({ nombre: i.participante?.nombre, dias: entre(i.fecha_fin_laboratorio, hoy) });
    if (c.modalidad !== '24_7' && (i.nivel_acceso === 'plus' || i.nivel_acceso === 'premium')) {
      const total = g.practicas_totales || c.practicas_totales || 0, v = venceLab(g, i);
      if (total && v && v < hoy && (P[i.id] || 0) < total) evaluar.push({ nombre: i.participante?.nombre, clave: g.clave, vence: v, marcadas: P[i.id] || 0, total, habiles: habiles(v, hoy), dias: entre(v, hoy) });
    }
  }
  const asistencia = Object.values(G).map((x) => ({ ...x, alumnos: x.alumnos.size, dias: entre(x.fecha, hoy) })).sort((a, b) => b.dias - a.dias);
  evaluar.sort((a, b) => b.dias - a.dias);
  const entregar = cons.filter((k) => !k.enviada && k.estatus === 'vigente' && k.inscripcion?.generacion?.clave !== 'DEMO-EJEMPLO').map((k) => ({
    nombre: k.inscripcion?.participante?.nombre, clave: k.inscripcion?.generacion?.clave, dias: entre(new Date(Date.parse(k.created_at) - 6 * 3600000).toISOString().slice(0, 10), hoy),
    motivo: !k.pdf_path ? 'falta generar el PDF' : k.inscripcion?.estatus_final ? 'está marcado como no acreditado, revisar' : (k.correo_error || '') })).filter((k) => k.dias >= 1).sort((a, b) => b.dias - a.dias);
  const urgente = asistencia.some((x) => x.dias >= 2) || evaluar.some((x) => x.habiles > 3) || entregar.some((x) => x.dias >= 2);
  return { asistencia, evaluar, confirmar, entregar, urgente };
}
export function texto(r) {
  const L = ['🎓 <b>Constancias: qué falta hoy</b>'];
  const lista = (t, xs, f) => { if (!xs.length) return; L.push('', `<b>${t} (${xs.length})</b>`); xs.slice(0, 10).forEach((x) => L.push('• ' + f(x))); if (xs.length > 10) L.push(`…y ${xs.length - 10} más`); };
  lista('📋 Falta subir la asistencia', r.asistencia, (x) => `${x.dias >= 2 ? '🔴 ' : ''}<b>${esc(x.curso)}</b> (${esc(x.clave)}): ${x.alumnos} alumno${x.alumnos === 1 ? '' : 's'}, la clase fue ${x.dias === 1 ? 'ayer' : hace(x.dias)}`);
  lista('📝 Falta calificar prácticas', r.evaluar, (x) => `${x.habiles > 3 ? '🔴 ' : ''}<b>${esc(x.nombre)}</b> (${esc(x.clave)}): ${x.marcadas} de ${x.total}, venció ${x.dias === 1 ? 'ayer' : hace(x.dias)}`);
  if (r.confirmar.length) L.push('', `<b>🧪 Laboratorios cerrados sin confirmar aviso (${r.confirmar.length})</b>`, 'Entra a la app: ahí sale la lista para contestarla.');
  // Por curso y motivo: 29 renglones de la misma generacion no se leen.
  const gr = {};
  r.entregar.forEach((x) => { const k = x.clave + '|' + x.motivo; (gr[k] = gr[k] || { ...x, n: 0, noms: [] }).n++; gr[k].noms.push(x.nombre); gr[k].dias = Math.max(gr[k].dias, x.dias); });
  const g = Object.values(gr);
  if (g.length) { L.push('', `<b>📄 Constancias sin entregar (${r.entregar.length})</b>`); g.slice(0, 10).forEach((x) => L.push(`• ${x.dias >= 2 ? '🔴 ' : ''}<b>${esc(x.clave)}</b>: ${x.n === 1 ? esc(x.noms[0]) : x.n + ' personas'}, ${hace(x.dias)}${x.motivo ? '. ' + esc(x.motivo[0].toUpperCase() + x.motivo.slice(1)) + (x.n > 1 && x.n <= 5 ? ': ' + x.noms.map(esc).join(', ') : '') : ''}`)); }
  L.push('', 'Las que ya están listas se mandan por correo desde Academia, en 📜 Constancias.', 'https://os.innovaci.com.mx');
  return L.join('\n');
}

export default async function handler(req, res) {
  try {
    const sec = [process.env.CRON_SECRET, process.env.SYNC_SECRET].filter(Boolean);
    const t = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
    if (!sec.includes(t)) return res.status(401).json({ ok: false, error: 'No autorizado' });
    const ahora = new Date(Date.now() - 6 * 3600000), hoy = ahora.toISOString().slice(0, 10), dry = req.query?.dryRun === '1';
    if (!esLaboral(hoy) && !dry) return res.status(200).json({ ok: true, enviado: false, motivo: 'fin de semana o festivo' });
    const [insc, asis, prac, ses, cons] = await Promise.all([
      sb('academia_inscripciones?estatus_final=is.null&acceso_revocado_at=is.null&select=*,participante:participante_id(nombre),generacion:generacion_id(*,curso:curso_id(*)),constancias:academia_constancias(id),avisos:academia_notificaciones_envios(tipo,enviada_en)'),
      sb('academia_asistencias?select=id,inscripcion_id,numero_sesion,asistio'),
      sb('academia_practicas_sesiones?select=id,inscripcion_id'),
      sb('academia_generacion_sesiones?select=id,generacion_id,numero_sesion,fecha'),
      sb('academia_constancias?enviada=not.is.true&select=id,enviada,estatus,pdf_path,correo_error,created_at,inscripcion:inscripcion_id(estatus_final,participante:participante_id(nombre),generacion:generacion_id(clave))'),
    ]);
    const r = calcular({ insc, asis, prac, ses, cons }, hoy);
    const total = r.asistencia.length + r.evaluar.length + r.confirmar.length + r.entregar.length;
    if (!total) return res.status(200).json({ ok: true, pendientes: 0, enviado: false });
    const txt = texto(r);
    if (dry) return res.status(200).json({ ok: true, dryRun: true, urgente: r.urgente, texto: txt });
    const sal = {};
    const bot = process.env.TELEGRAM_BOT_TOKEN, chat = process.env.TELEGRAM_CAPACITACION_CHAT_ID;
    if (bot && chat) {
      const x = await fetch(`https://api.telegram.org/bot${bot}/sendMessage`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ chat_id: chat, text: txt, parse_mode: 'HTML', disable_web_page_preview: true }) });
      sal.telegram = x.ok ? 'ok' : (await x.text()).slice(0, 150);
    }
    if (process.env.RESEND_API_KEY) {
      const x = await fetch('https://api.resend.com/emails', { method: 'POST', headers: { Authorization: `Bearer ${process.env.RESEND_API_KEY}`, 'content-type': 'application/json' }, body: JSON.stringify({
        from: process.env.ACADEMIA_FROM_EMAIL || 'Innovaci OS <reportes@innovaci.com.mx>', to: [process.env.CAPACITACION_EMAIL || 'capacitacion@innovaci.com.mx'], ...(r.urgente ? { cc: [DIRECCION] } : {}),
        subject: `${r.urgente ? '🔴 ' : ''}Constancias: ${total} pendiente${total === 1 ? '' : 's'}`, html: `<div style="font-family:Arial,sans-serif;font-size:14px;line-height:1.7;color:#03202C;max-width:640px">${txt.replace(/\n/g, '<br>')}</div>` }) });
      sal.correo = x.ok ? 'ok' : (await x.text()).slice(0, 150);
    }
    return res.status(200).json({ ok: true, pendientes: total, urgente: r.urgente, ...sal });
  } catch (e) {
    console.error('academia-evaluaciones-check', e);
    return res.status(500).json({ ok: false, error: String(e?.message || e) });
  }
}
