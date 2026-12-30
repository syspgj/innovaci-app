// api/cron/suscripciones-seguimiento.js
//
// Jp, 2026-12-29: "hay que hacerlo frecuentemente y presionar a los vendedores
// para que serie que no se renueve, contacten al cliente para ver qué pasó".
//
// En días laborales (lunes a viernes, sin festivos), 8:20 a. m. CDMX: un correo a cada vendedor con los clientes
// que tienen que pagar y a los que todavía no les habla (o ya les toca volver a
// hablar). Primero los de más dinero. Los lunes (o martes si el
// lunes es festivo), resumen a Dirección.
//
// SOLO sale si Dirección lo encendió en Suscripciones → 🎯 Renovaciones
// (suscripciones_ajustes.aviso_diario.activo).
//
// Las reglas son las mismas de la pantalla (index.html, suscAnalizarRenovaciones):
// si cambian allá, hay que cambiarlas aquí.
//
// GET (cron, CRON_SECRET) · POST {prueba:true} con sesión de Dirección: manda un
// ejemplo solo a Dirección. Sin variables nuevas (RESEND_API_KEY, SUPABASE_*).

const URL_ = process.env.SUPABASE_URL || 'https://ydwouspzneacxfixlmmv.supabase.co';
const KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;
const RESEND = process.env.RESEND_API_KEY;
const FROM = process.env.REPORTE_FROM_EMAIL || 'Innovaci OS <reportes@innovaci.com.mx>';
const JP = 'joss@innovaci.com.mx';
const APP = 'https://os.innovaci.com.mx';

const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const pesos = (n) => '$' + Number(n || 0).toLocaleString('es-MX', { maximumFractionDigits: 0 });
const fecha = (f) => (f ? String(f).slice(0, 10).split('-').reverse().join('/') : '—');
const hoyMx = () => new Date(Date.now() - 6 * 3600000).toISOString().slice(0, 10);
const dif = (a, b) => Math.round((Date.parse(a) - Date.parse(b)) / 86400000);
function mas(f, m, d = 0) {
  const [y, mo, da] = f.split('-').map(Number);
  const ult = new Date(Date.UTC(y, mo + m, 0)).getUTCDate();
  const x = new Date(Date.UTC(y, mo - 1 + m, Math.min(da, ult)));
  x.setUTCDate(x.getUTCDate() + d);
  return x.toISOString().slice(0, 10);
}
// Días de descanso obligatorio en México (Ley Federal del Trabajo, art. 74).
export function esFestivo(f) {
  const [y, m, d] = f.split('-').map(Number);
  if (['01-01', '05-01', '09-16', '12-25'].includes(f.slice(5))) return true;
  const lunesN = (mes, n) => { const w = new Date(Date.UTC(y, mes - 1, 1)).getUTCDay(); return 1 + ((8 - w) % 7) + (n - 1) * 7; };
  return (m === 2 && d === lunesN(2, 1)) || (m === 3 && d === lunesN(3, 3)) || (m === 11 && d === lunesN(11, 3));
}
export const diaSem = (f) => new Date(f + 'T12:00:00Z').getUTCDay();
export const esLaboral = (f) => diaSem(f) >= 1 && diaSem(f) <= 5 && !esFestivo(f);

async function leer(path) {
  let out = [];
  for (let i = 0; i < 20; i++) {
    const r = await fetch(`${URL_}/rest/v1/${path}`, { headers: { apikey: KEY, Authorization: `Bearer ${KEY}`, Range: `${i * 1000}-${i * 1000 + 999}` } });
    if (!r.ok) throw new Error(`Supabase ${r.status}: ${(await r.text()).slice(0, 200)}`);
    const d = await r.json(); out = out.concat(d); if (d.length < 1000) break;
  }
  return out;
}
async function correo(to, subject, html, bcc) {
  const r = await fetch('https://api.resend.com/emails', { method: 'POST', headers: { Authorization: `Bearer ${RESEND}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ from: FROM, to: [to], ...(bcc ? { bcc: [bcc] } : {}), subject, html }) });
  if (!r.ok) throw new Error(`Resend ${r.status}: ${(await r.text()).slice(0, 200)}`);
}

export function toca(s) {
  const v = s.fecha_proxima_renovacion; if (!v) return null;
  if (s.renta) return v;
  const p = (s.periodicidad || '').toLowerCase(), m = p === 'anual' ? 12 : p === 'semestral' ? 6 : 0;
  if (!m || !s.fecha_ultima_renovacion) return v;
  const x = mas(s.fecha_ultima_renovacion, m);
  return x < v && dif(v, x) <= 62 ? x : v;
}
// Series de la empresa que renta un cliente: se le cobran a él, así que le tocan a
// su vendedor. Igual que rentasPorCobrar en index.html.
export function conRentas(S, det, enProceso) {
  return S.map((s) => {
    const d = det[s.id];
    if (!s.interna || !d || d.uso !== 'cliente' || !d.cliente_id || ['cancelar', 'suspendida'].includes(d.plan) || enProceso.has(s.numserie)) return s;
    return { ...s, interna: false, renta: true, sin_costo: false, cliente_id: d.cliente_id, fecha_proxima_renovacion: d.hasta || s.fecha_proxima_renovacion, monto: null, rfc_reportado: null, razon_social_reportada: null };
  });
}
export function pendientes(todas, hoy, rfcDe = {}, nomDe = {}) {
  const n0 = (x) => String(x || '').toUpperCase().replace(/[^A-ZÑ&0-9]/g, '');
  const llaves = (s) => [...new Set([s.cliente_id, ...[n0(s.rfc_reportado), n0(rfcDe[s.cliente_id])].filter((x) => x.length >= 12 && !/^X[AE]XX/.test(x)), ((x) => (x.length >= 7 ? 'N:' + x : null))(n0(nomDe[s.cliente_id] || s.razon_social_reportada))].filter(Boolean))];
  const vivas = todas.filter((s) => !s.historico && !s.sin_costo && !s.interna && s.numserie && s.tipo_producto !== 'diplomado');
  const pc = {};
  vivas.forEach((s) => llaves(s).forEach((k) => (pc[k] = pc[k] || []).push(s)));
  const nueva = (s) => {
    if (s.renta || !s.version || !s.sistema_id || /asist/i.test(s.producto || '')) return false;
    return llaves(s).flatMap((k) => pc[k]).some((n) => n.id !== s.id && !n.renta && n.sistema_id === s.sistema_id && parseFloat(n.version) > parseFloat(s.version) &&
      (!s.fecha_ultima_renovacion || !n.fecha_ultima_renovacion || n.fecha_ultima_renovacion >= s.fecha_ultima_renovacion));
  };
  const out = [];
  vivas.forEach((s) => {
    if (nueva(s)) return;
    const t = toca(s); if (!t) return;
    if (s.estado === 'no_renovada' && (s.notas_seguimiento || '').trim() && (s.evidencia_url || '').trim()) return;
    const dias = dif(t, hoy);
    if (dias > 30 || dias < -120 || ((s.periodicidad || '').toLowerCase() === 'mensual' && dias > 0)) return;
    const seg = s.seg_at && s.seg_at.slice(0, 10) >= mas(t, 0, -45);
    out.push({ s, toca: t, dias, falta: !seg || (s.seg_proximo && s.seg_proximo <= hoy) });
  });
  return out.sort((a, b) => (b.s.renta ? 1 : 0) - (a.s.renta ? 1 : 0) || (b.s.monto || 0) - (a.s.monto || 0) || a.dias - b.dias);
}

const CORTO = { NOI: 'NOI', COI: 'COI', SAE: 'SAE', BANCO: 'Banco', PROD: 'PROD', FE: 'FACTURe', CAJA: 'Caja', NOI_ASISTENTE: 'NOI Asistente' };
const marco = (t, sub, cuerpo) => `<div style="font-family:Arial,Helvetica,sans-serif;max-width:600px;margin:0 auto;color:#1A2332;"><div style="background:#03202C;color:#fff;padding:20px 22px;border-radius:12px 12px 0 0;"><div style="font-size:19px;font-weight:700;">${t}</div><div style="font-size:13px;color:#9ADCF8;margin-top:4px;">${sub}</div></div><div style="border:1px solid #e3e9ee;border-top:none;border-radius:0 0 12px 12px;padding:18px 22px;">${cuerpo}<div style="text-align:center;margin:20px 0 6px;"><a href="${APP}" style="background:#126F9B;color:#fff;text-decoration:none;padding:12px 24px;border-radius:8px;font-size:14px;font-weight:700;">Abrir Renovaciones</a></div></div></div>`;

function htmlVendedor(nombre, L, cta, sis) {
  const f = L.filter((x) => x.falta), top = f.slice(0, 15), total = f.reduce((t, x) => t + (+x.s.monto || 0), 0);
  const fila = (x) => {
    const c = cta[x.s.cliente_id] || {}, tel = c.telefono_whatsapp || c.telefono;
    const q = `${CORTO[(sis[x.s.sistema_id] || {}).clave] || x.s.producto || ''}${x.s.version ? ' ' + x.s.version : ''}`;
    return `<div style="padding:11px 0;border-bottom:1px solid #eee;"><div style="font-size:14px;font-weight:700;">${esc(c.razon_social || x.s.razon_social_reportada)} ${x.s.monto ? `<span style="color:#1a7a4a;">${pesos(x.s.monto)}</span>` : ''}</div><div style="font-size:12.5px;color:#5b6b7a;margin-top:2px;">${x.s.renta ? '🤝 Se la rentamos · ' : ''}${esc(q)} · ${esc(x.s.numserie)}${tel ? ' · 📱 ' + esc(tel) : ''}</div><div style="font-size:12.5px;margin-top:2px;color:${x.dias < 0 ? '#C0392B' : '#B8740A'};font-weight:700;">${x.dias < 0 ? `Tocaba pagar hace ${-x.dias} días (${fecha(x.toca)})` : x.dias === 0 ? 'Toca pagar hoy' : `Toca pagar en ${x.dias} días (${fecha(x.toca)})`}</div>${x.s.seg_nota ? `<div style="font-size:12px;color:#5b6b7a;margin-top:2px;">Lo último: ${esc(x.s.seg_nota)}</div>` : ''}</div>`;
  };
  return marco(`Hoy te toca hablarle a ${f.length} cliente${f.length === 1 ? '' : 's'}`, `${pesos(total)} por renovar`, `<p style="font-size:14px;line-height:1.55;margin:0 0 8px;">Hola ${esc((nombre || '').split(' ')[0])}. Estos clientes tienen que renovar y falta saber qué van a hacer. Háblales y anota en la app qué te dijeron.</p>${top.map(fila).join('')}${f.length > 15 ? `<p style="font-size:12.5px;color:#5b6b7a;">Y ${f.length - 15} más en la app.</p>` : ''}`);
}
// Series de la empresa que vencen pronto o que toca revisar. Solo va a Dirección.
function propiasPorVer(S, det, hoy) {
  return S.filter((s) => s.interna && !s.historico && !s.sin_costo).map((s) => ({ s, d: det[s.id] || {} })).filter(({ s, d }) => {
    const v = s.fecha_proxima_renovacion, n = v ? dif(v, hoy) : null;
    if (d.plan === 'suspendida') return d.revisar_el && d.revisar_el <= hoy;
    return (d.plan !== 'cancelar' && n !== null && n >= 0 && n <= 15 && d.plan !== 'renovar') || (d.hasta && d.hasta <= hoy);
  });
}
const RES = { va_a_renovar: 'Sí va a renovar', ya_pago: 'Dice que ya pagó', vacaciones: 'De vacaciones', lo_piensa: 'Lo está pensando', no_contesta: 'No contestó', no_quiere: 'Ya no quiere' };
function htmlExtra(seg, cta, propias) {
  const li = (a) => `<div style="font-size:13px;padding:8px 0;border-bottom:1px solid #eee;">${a}</div>`;
  const h = (t) => `<div style="font-size:14px;font-weight:700;margin:20px 0 4px;">${t}</div>`;
  return h('Qué dijeron los clientes en 7 días') + (seg.length ? seg.slice(0, 25).map((x) => li(`<b>${esc((cta[x.cliente_id] || {}).razon_social || 'Cliente')}</b>: ${esc(RES[x.resultado] || x.resultado)}${x.nota ? ' — ' + esc(x.nota) : ''}<br><span style="color:#5b6b7a;font-size:12px;">${esc(x.usuario_nombre)}</span>`)).join('') + (seg.length > 25 ? li(`Y ${seg.length - 25} más en la app.`) : '') : li('Nadie anotó contactos esta semana.')) +
    (propias.length ? h('🏢 Suscripciones de la empresa por decidir') + propias.map(({ s, d }) => li(`<b>${esc(s.producto || '')}</b> · ${esc(s.numserie)} · ${esc(s.razon_social_reportada || '')}<br><span style="color:#5b6b7a;font-size:12px;">Vence el ${fecha(s.fecha_proxima_renovacion)}${d.quien ? ' · la usa ' + esc(d.quien) : ''}</span>`)).join('') : '');
}
function htmlResumen(g, viejo, extra = '') {
  const td = 'padding:9px 6px;border-bottom:1px solid #eee;font-size:13.5px;';
  return marco('Renovaciones de la semana', 'Cómo va cada vendedor', `${viejo ? `<p style="font-size:13px;background:#FFF4E0;border-radius:8px;padding:10px 12px;">📥 Hace ${viejo} días que no se sube el Excel del portal. Súbelo para saber quién ya pagó.</p>` : ''}<table style="width:100%;border-collapse:collapse;"><tr style="text-align:left;color:#5b6b7a;font-size:12px;"><th style="padding:6px;">Vendedor</th><th>Por atender</th><th>En juego</th><th>Sin hablarles</th></tr>${g.map((x) => `<tr><td style="${td}font-weight:700;">${esc(x.n)}</td><td style="${td}">${x.t}</td><td style="${td}">${pesos(x.m)}</td><td style="${td}color:${x.f ? '#C0392B' : '#1a7a4a'};font-weight:700;">${x.f}</td></tr>`).join('')}</table>${extra}`);
}

export default async function handler(req, res) {
  let prueba = false;
  const auth = req.headers.authorization || '';
  if (req.method === 'POST') {
    const u = await fetch(`${URL_}/auth/v1/user`, { headers: { Authorization: auth, apikey: KEY } }).then((r) => (r.ok ? r.json() : null)).catch(() => null);
    const p = u && (await leer(`usuarios?id=eq.${u.id}&select=rol`))[0];
    if (!p || !['director', 'administracion'].includes(p.rol)) return res.status(401).json({ ok: false, error: 'Solo Dirección' });
    prueba = true;
  } else {
    const k = [process.env.CRON_SECRET, process.env.SYNC_SECRET].filter(Boolean);
    if (!k.length || !k.some((c) => auth === `Bearer ${c}`)) return res.status(401).json({ ok: false, error: 'No autorizado' });
  }
  try {
    if (!RESEND) return res.status(200).json({ ok: false, error: 'Falta RESEND_API_KEY' });
    const aj = Object.fromEntries((await leer('suscripciones_ajustes?select=clave,valor')).map((x) => [x.clave, x.valor]));
    if (!prueba && !(aj.aviso_diario && aj.aviso_diario.activo)) return res.status(200).json({ ok: true, apagado: true });
    const hoy = hoyMx();
    if (!prueba && !esLaboral(hoy)) return res.status(200).json({ ok: true, descanso: true });
    const [S, C, U, Z] = await Promise.all([
      leer('suscripciones_cartera?historico=eq.false&select=*&order=id'), leer('clientes_cartera?select=id,razon_social,rfc,vendedor_asignado,telefono,telefono_whatsapp&order=id'),
      leer('usuarios?activo=eq.true&select=id,nombre,email,rol'), leer('suscripciones_sistemas?select=id,clave')]);
    const det = Object.fromEntries((await leer('suscripciones_internas?select=*')).map((x) => [x.suscripcion_id, x]));
    const enProceso = new Set((await leer('compras_solicitudes?aspel=not.is.null&estado=in.(solicitada,autorizada,pagada)&select=aspel')).map((x) => x.aspel.serie).filter(Boolean));
    const cta = Object.fromEntries(C.map((c) => [c.id, c])), usr = Object.fromEntries(U.map((u) => [u.id, u])), sis = Object.fromEntries(Z.map((z) => [z.id, z]));
    const por = {};
    pendientes(conRentas(S, det, enProceso), hoy, Object.fromEntries(C.map((c) => [c.id, c.rfc])), Object.fromEntries(C.map((c) => [c.id, c.razon_social]))).forEach((x) => { const v = (cta[x.s.cliente_id] || {}).vendedor_asignado; const k = v && usr[v] ? v : 'sin'; (por[k] = por[k] || []).push(x); });
    const g = Object.entries(por).map(([k, L]) => ({ n: k === 'sin' ? '⚠ Sin vendedor' : usr[k].nombre, t: L.length, m: L.reduce((t, x) => t + (+x.s.monto || 0), 0), f: L.filter((x) => x.falta).length })).sort((a, b) => b.m - a.m);
    const viejo = aj.ultimo_portal && aj.ultimo_portal.fecha ? dif(hoy, aj.ultimo_portal.fecha) : 99, avisoViejo = viejo > 7 ? viejo : 0;
    const enviados = [], errores = [];
    const claves = Object.keys(por).filter((k) => k !== 'sin' && por[k].some((x) => x.falta));
    for (const k of prueba ? claves.slice(0, 1) : claves) {
      const n = por[k].filter((x) => x.falta).length;
      try {
        if (prueba) await correo(JP, `[EJEMPLO para ${usr[k].nombre}] 🎯 Hoy te toca hablarle a ${n} clientes`, htmlVendedor(usr[k].nombre, por[k], cta, sis));
        else if (usr[k].email) await correo(usr[k].email, `🎯 Hoy te toca hablarle a ${n} cliente${n === 1 ? '' : 's'}`, htmlVendedor(usr[k].nombre, por[k], cta, sis), JP);
        enviados.push(usr[k].nombre);
      } catch (e) { errores.push(`${usr[k].nombre}: ${e.message}`); }
    }
    const tocaResumen = diaSem(hoy) === 1 || (diaSem(hoy) === 2 && esFestivo(mas(hoy, 0, -1)));
    if (prueba || tocaResumen) { try {
      const seg = await leer(`suscripciones_seguimiento?created_at=gte.${mas(hoy, 0, -7)}&select=cliente_id,resultado,nota,usuario_nombre,created_at&order=created_at.desc`);
      const extra = htmlExtra(seg, cta, propiasPorVer(S, det, hoy));
      await correo(JP, `${prueba ? '[EJEMPLO] ' : ''}📊 Renovaciones: cómo va cada vendedor`, htmlResumen(g, avisoViejo, extra)); } catch (e) { errores.push(e.message); } }
    return res.status(200).json({ ok: !errores.length, enviados, error: errores.join(' · ') || undefined });
  } catch (e) { return res.status(200).json({ ok: false, error: String((e && e.message) || e) }); }
}
