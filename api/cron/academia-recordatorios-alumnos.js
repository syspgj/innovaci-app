// api/cron/academia-recordatorios-alumnos.js
//
// Correos automaticos a los alumnos (Jp, 2026-12-29). Diario, 9:00 am CDMX.
//
//  A) LABORATORIO (Plus y Premium, en vivo y 24/7): a la mitad del plazo, 3 dias
//     antes y el dia que se cierra. Sale tambien en fin de semana, porque la
//     fecha de cierre no se mueve. El reloj corre desde que Capacitacion le
//     asigna su empresa: en 24/7 un trigger copia esas fechas a la inscripcion.
//  B) AVANCE (Esencial 24/7): "¿como vas?", para que termine, presente su examen
//     y pida su constancia. Primero a los 15 dias, luego a los 30 y a los 60 dias
//     del anterior. Maximo 3. Solo dias habiles y hasta 25 correos por dia
//     (Resend gratis: 100 al dia para toda la app).
//
// Cada parte tiene su interruptor en academia_ajustes.correos_alumnos:
//   {"laboratorio":true,"avance":true,"avance_desde":"2027-01-07"}
// Plazos (Capacitacion, 2026-12-29, dias naturales): diplomado en vivo 15 tras la
// ultima sesion y 24/7 30 desde el acceso; taller y curso 15; empresarial 7.
// Lo enviado queda en academia_notificaciones_envios y se ve en la ficha.
// Prueba: ?dryRun=1 con la clave de cron. Baja de los de avance: ?baja=<id>.
export const config = { maxDuration: 60 };
const SURL = 'https://ydwouspzneacxfixlmmv.supabase.co';
const BASE = 'https://os.innovaci.com.mx';
const SKEY = process.env.SUPABASE_SERVICE_ROLE_KEY;
const FROM = process.env.ACADEMIA_BIENVENIDA_FROM || 'Academia Innovaci <academia@os.innovaci.com.mx>';
const CAPA = process.env.CAPACITACION_EMAIL || 'capacitacion@innovaci.com.mx';
const ACADEMIA = String(process.env.ACADEMIA_PUBLICA_URL || 'https://academia-innovaci.com').replace(/\/+$/, '');
const D = 86400000, MAX_AVANCE = 25;
const esc = (t) => String(t == null ? '' : t).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const hoyMx = () => new Date(Date.now() - 6 * 3600000).toISOString().slice(0, 10);
const suma = (f, n) => new Date(Date.parse(f + 'T00:00:00Z') + n * D).toISOString().slice(0, 10);
const entre = (a, b) => Math.round((Date.parse(b + 'T00:00:00Z') - Date.parse(a + 'T00:00:00Z')) / D);
const diaMx = (ts) => new Date(Date.parse(ts) - 6 * 3600000).toISOString().slice(0, 10);
const MES = ['enero', 'febrero', 'marzo', 'abril', 'mayo', 'junio', 'julio', 'agosto', 'septiembre', 'octubre', 'noviembre', 'diciembre'];
const DIA = ['domingo', 'lunes', 'martes', 'miércoles', 'jueves', 'viernes', 'sábado'];
const larga = (f) => `${DIA[new Date(f + 'T12:00:00Z').getUTCDay()]} ${Number(f.slice(8))} de ${MES[Number(f.slice(5, 7)) - 1]}`;
// Dias habiles: lunes a viernes, sin los descansos obligatorios de ley (LFT art. 74).
export function esLaboral(f) {
  const [y, m, d] = f.split('-').map(Number), w = new Date(f + 'T12:00:00Z').getUTCDay();
  if (w === 0 || w === 6 || ['01-01', '05-01', '09-16', '12-25'].includes(f.slice(5))) return false;
  const lunesN = (mes, n) => 1 + ((8 - new Date(Date.UTC(y, mes - 1, 1)).getUTCDay()) % 7) + (n - 1) * 7;
  return !((m === 2 && d === lunesN(2, 1)) || (m === 3 && d === lunesN(3, 3)) || (m === 11 && d === lunesN(11, 3)));
}

async function sb(path, opt = {}) {
  const r = await fetch(`${SURL}/rest/v1/${path}`, { ...opt, headers: { apikey: SKEY, Authorization: `Bearer ${SKEY}`, 'Content-Type': 'application/json', Prefer: 'return=representation', ...(opt.headers || {}) } });
  if (!r.ok) throw new Error(`Supabase ${r.status}: ${(await r.text()).slice(0, 200)}`);
  return r.status === 204 ? [] : r.json();
}
async function sbTodo(path) {
  const out = [];
  for (let i = 0; i < 20; i++) { const p = await sb(`${path}&order=id.asc&limit=1000&offset=${i * 1000}`); out.push(...p); if (p.length < 1000) break; }
  return out;
}

// ── Correos ──────────────────────────────────────────────────────────────────
const F = 'font-family:Montserrat,Arial,sans-serif;';
const P = (t) => `<p style="margin:0 0 16px;font-size:15px;line-height:1.65;">${t}</p>`;
const boton = (href, t) => `<table role="presentation" cellpadding="0" cellspacing="0" style="margin:4px 0 20px;"><tr><td style="background:#126F9B;border-radius:8px;"><a href="${esc(href)}" style="display:inline-block;padding:14px 26px;${F}font-size:15px;font-weight:700;color:#ffffff;text-decoration:none;">${t}</a></td></tr></table>`;
function marco(previo, titulo, cuerpo, pie) {
  return `<!DOCTYPE html><html lang="es"><body style="margin:0;background:#eef3f6;${F}color:#03202C;">
<div style="display:none;max-height:0;overflow:hidden;">${previo}</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr><td align="center" style="padding:24px 12px;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:560px;background:#ffffff;border-radius:14px;overflow:hidden;">
<tr><td style="padding:26px 30px 18px;border-bottom:4px solid #1B8FC5;"><img src="${BASE}/img/academia-logo.png" width="150" alt="Innovaci" style="display:block;border:0;"></td></tr>
<tr><td style="padding:28px 30px 10px;${F}"><h1 style="margin:0 0 16px;font-size:24px;line-height:1.25;color:#03202C;">${titulo}</h1>${cuerpo}</td></tr>
<tr><td style="padding:16px 30px 24px;border-top:1px solid #e3ebef;${F}font-size:12.5px;line-height:1.6;color:#4b6470;">${pie || '¿Tienes dudas o no puedes entrar? Responde a este correo y te ayudamos.'}<br><b style="color:#03202C;">Academia Innovaci</b></td></tr>
</table></td></tr></table></body></html>`;
}
const listaCursos = (cs) => cs.length === 1 ? `<b>${esc(cs[0])}</b>` : cs.slice(0, -1).map((c) => `<b>${esc(c)}</b>`).join(', ') + ` y <b>${esc(cs[cs.length - 1])}</b>`;
const cajaFecha = (fin, txt) => `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:0 0 18px;"><tr><td style="background:#e9f5fb;border-radius:10px;padding:16px 18px;${F}"><div style="font-size:13px;color:#4b6470;">${txt}</div><div style="font-size:19px;font-weight:700;color:#03202C;margin-top:3px;">${larga(fin)}, 5:00 de la tarde</div><div style="font-size:12px;color:#4b6470;margin-top:3px;">Hora de la Ciudad de México</div></td></tr></table>`;
export function correoLab(etapa, { nombre, cursos, fin, faltan }) {
  const hola = P(`Hola, <b>${esc(nombre)}</b>:`), c = listaCursos(cursos);
  const meta = P('Para obtener tu <b>constancia de acreditación</b> necesitas tener aprobado al menos el <b>80% de las prácticas</b>.');
  if (etapa === 'mitad') return { asunto: `Vas a la mitad: tu laboratorio cierra el ${larga(fin)}`, html: marco('Todavía tienes tiempo para tus prácticas.', 'Ya vas a la mitad de tu laboratorio',
    hola + P(`Tu laboratorio virtual de ${c} sigue abierto y te quedan <b>${faltan} días</b> para practicar.`) + cajaFecha(fin, 'Tu laboratorio cierra el') + meta + P('Si todavía no empiezas, aparta un rato esta semana. Ingresa con los datos de acceso que te envió Capacitación por mensaje.')) };
  if (etapa === 'tres') return { asunto: `Te ${faltan === 1 ? 'queda 1 día' : `quedan ${faltan} días`} de laboratorio`, html: marco('Aprovecha para terminar tus prácticas.', faltan === 1 ? 'Tu laboratorio cierra mañana' : `Te quedan ${faltan} días de laboratorio`,
    hola + P(`El acceso a tu laboratorio virtual de ${c} está por terminar.`) + cajaFecha(fin, 'Se cierra el') + meta + P('Después de esa fecha y hora ya no podrás ingresar a tu laboratorio. Si tienes dudas, escríbenos hoy para ayudarte.')) };
  return { asunto: 'Hoy cierra tu laboratorio, a las 5:00 de la tarde', html: marco('Es tu último día para practicar.', 'Hoy es tu último día de laboratorio',
    hola + P(`Tu laboratorio virtual de ${c} se cierra hoy.`) + cajaFecha(fin, 'Último momento para practicar') + P('Cuando cierre, revisaremos tus prácticas. Si tienes al menos el <b>80% aprobado</b>, te haremos llegar tu <b>constancia de acreditación</b>.') + P('¿Ya terminaste? Responde a este correo con un <b>“ya terminé”</b>.')) };
}
export function correoAvance(n, { nombre, cursos, id }) {
  const uno = cursos.length === 1, c = listaCursos(cursos);
  const asunto = n === 1 ? (uno ? `¿Cómo vas con tu curso?` : '¿Cómo vas con tus cursos?') : n === 2 ? 'Tu constancia te está esperando' : '¿Te ayudamos a terminar tu curso?';
  const intro = n === 1 ? `Queremos saber cómo vas con ${c}. Como es un curso 24/7, avanzas a tu ritmo.` : n === 2 ? `¿Ya terminaste ${c}? Te falta un paso para tener tu constancia.` : `Vimos que tu constancia de ${c} sigue pendiente. Si algo te detuvo, cuéntanos y te ayudamos.`;
  const paso = (i, t) => `<tr><td valign="top" style="padding:0 12px 12px 0;"><div style="width:26px;height:26px;border-radius:13px;background:#1B8FC5;color:#fff;font-size:13px;font-weight:700;line-height:26px;text-align:center;">${i}</div></td><td style="padding:2px 0 12px;${F}font-size:15px;line-height:1.55;">${t}</td></tr>`;
  const html = marco('Termina, presenta tu examen y pide tu constancia.', n === 1 ? '¿Cómo vas?' : n === 2 ? 'Ya casi tienes tu constancia' : '¿Te ayudamos a terminar?',
    P(`Hola, <b>${esc(nombre)}</b>:`) + P(intro) + P('<b>Para recibir tu constancia:</b>')
    + `<table role="presentation" cellpadding="0" cellspacing="0" style="margin:0 0 8px;">${paso(1, 'Termina las clases del curso.')}${paso(2, 'Presenta el examen. La calificación mínima es <b>80 de 100</b>.')}${paso(3, 'Responde a este correo con <b>una captura de tu calificación</b>.')}</table>`
    + boton(`${ACADEMIA}/web/login`, uno ? 'Seguir con mi curso' : 'Seguir con mis cursos'),
    `¿No recuerdas tu contraseña o tienes una duda? Responde a este correo y te ayudamos.<br><a href="${BASE}/api/cron/academia-recordatorios-alumnos?baja=${id}" style="color:#4b6470;">No quiero recibir más recordatorios de avance</a>`);
  return { asunto, html };
}

// ── Reglas ───────────────────────────────────────────────────────────────────
export function plazoLab(i) {
  const g = i.generacion || {}, c = g.curso || {}, cont = c.modalidad === '24_7';
  if (cont) return i.fecha_inicio_laboratorio && i.fecha_fin_laboratorio ? { ini: i.fecha_inicio_laboratorio, fin: i.fecha_fin_laboratorio } : null;
  const ext = !!i.practicas_extension;
  const fin = i.fecha_fin_laboratorio || (ext ? g.fecha_limite_practicas_extension : g.fecha_limite_practicas)
    || (g.fecha_fin && c.ventana_practicas_dias ? suma(g.fecha_fin, c.ventana_practicas_dias + (ext ? (c.practicas_extension_dias || 0) : 0)) : null);
  const ini = i.fecha_inicio_laboratorio || g.fecha_fin;
  return ini && fin ? { ini, fin } : null;
}
// A la mitad; 3 dias antes (o lo que quede, si un dia fallo el cron); el dia.
export function etapaLab({ ini, fin }, hoy) {
  const total = entre(ini, fin), faltan = entre(hoy, fin), van = entre(ini, hoy);
  if (total < 1 || faltan < 0 || van < 0) return null;
  if (faltan === 0) return 'hoy';
  if (faltan <= 3) return van > 0 ? 'tres' : null;
  // En plazos cortos (empresariales, 7 dias) la mitad cae pegada al de 3 dias: se omite.
  return total >= 10 && van >= Math.floor(total / 2) ? 'mitad' : null;
}
const ETQ = { mitad: 'a la mitad', tres: '3 días antes', hoy: 'último día' };
export const tipoLab = (e, fin) => `Correo automático: laboratorio ${ETQ[e]} (cierra ${fin})`;
const TIPO_AV = 'Correo automático: ¿cómo vas?', TIPO_BAJA = 'No quiere recordatorios de avance';
const vivo = (i) => !i.estatus_final && !i.acceso_revocado_at && !i.generacion?.archivado_manual && i.generacion?.clave !== 'DEMO-EJEMPLO' && !(i.constancias || []).length;
const correoOk = (i) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(i.participante?.mail || '').trim());

export function porMandar(insc, prac, hoy) {
  const P = {}, lab = {}, av = {};
  prac.forEach((p) => { P[p.inscripcion_id] = (P[p.inscripcion_id] || 0) + 1; });
  const bajas = new Set();
  insc.forEach((i) => { if ((i.avisos || []).some((a) => a.tipo === TIPO_BAJA)) bajas.add(String(i.participante?.mail || '').trim().toLowerCase()); });
  for (const i of insc) {
    if (!vivo(i) || !correoOk(i)) continue;
    const g = i.generacion, c = g?.curso; if (!c || /masterclass/i.test(c.nombre)) continue; // sin practicas ni examen
    const mail = i.participante.mail.trim().toLowerCase(), base = { mail: i.participante.mail.trim(), nombre: String(i.participante.nombre || '').replace(/\s+/g, ' ').trim() };
    if (i.nivel_acceso === 'plus' || i.nivel_acceso === 'premium') {
      const z = plazoLab(i), e = z && etapaLab(z, hoy); if (!e) continue;
      const tot = g.practicas_totales || c.practicas_totales || 0;
      if (tot && (P[i.id] || 0) >= tot) continue; // ya estan calificadas todas
      const tipo = tipoLab(e, z.fin);
      if ((i.avisos || []).some((a) => a.tipo === tipo)) continue;
      const k = `${mail}|${e}|${z.fin}`; // dos cursos con el mismo cierre: un solo correo
      (lab[k] = lab[k] || { ...base, etapa: e, fin: z.fin, faltan: entre(hoy, z.fin), tipo, cursos: [], ids: [] }).cursos.push(c.nombre); lab[k].ids.push(i.id);
    } else if (c.modalidad === '24_7' && i.odoo_inscrito_at && i.examen_calificacion == null && !bajas.has(mail)) {
      const x = av[mail] = av[mail] || { ...base, cursos: [], ids: [], alta: '9999', previos: [] };
      x.cursos.push(c.nombre); x.ids.push(i.id); const a = diaMx(i.created_at); if (a < x.alta) x.alta = a;
      (i.avisos || []).filter((a) => a.tipo.startsWith(TIPO_AV)).forEach((a) => { const d = diaMx(a.enviada_en); if (!x.previos.includes(d)) x.previos.push(d); });
    }
  }
  const avance = Object.values(av).map((x) => ({ ...x, n: x.previos.length + 1, ult: x.previos.sort().pop() }))
    .filter((x) => x.n <= 3 && (x.n === 1 ? entre(x.alta, hoy) >= 15 : entre(x.ult, hoy) >= (x.n === 2 ? 30 : 60)))
    .sort((a, b) => (a.alta < b.alta ? -1 : 1));
  return { lab: Object.values(lab), avance };
}

async function mandar(x, { asunto, html }, tipo) {
  // Se registra antes: si algo falla a la mitad es mejor no repetirle el correo.
  const filas = await sb('academia_notificaciones_envios', { method: 'POST', body: JSON.stringify(x.ids.map((inscripcion_id) => ({ inscripcion_id, tipo }))) });
  const r = await fetch('https://api.resend.com/emails', { method: 'POST', headers: { Authorization: `Bearer ${process.env.RESEND_API_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ from: FROM, to: [x.mail], reply_to: CAPA, subject: asunto, html }) }).catch((e) => ({ ok: false, text: async () => String(e) }));
  if (r.ok) return null;
  const err = (await r.text()).slice(0, 150);
  await sb(`academia_notificaciones_envios?id=in.(${filas.map((f) => f.id).join(',')})`, { method: 'DELETE' }).catch(() => {});
  return err;
}

async function baja(req, res) {
  const id = String(req.query.baja);
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  const pag = (h, p, b = '') => `<!doctype html><html lang="es"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>${h}</title></head><body style="margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#03202C;color:#fff;font-family:Montserrat,Arial,sans-serif;text-align:center;padding:24px;box-sizing:border-box"><div><h1 style="font-size:26px;margin:0 0 12px">${h}</h1><p style="font-size:16px;line-height:1.6;color:#9ADCF8;margin:0 0 20px">${p}</p>${b}</div></body></html>`;
  if (!/^[0-9a-f-]{36}$/i.test(id)) return res.status(404).send(pag('Liga no válida', 'Escríbenos a capacitacion@innovaci.com.mx.'));
  // Los antivirus abren las ligas solos: la baja se confirma con un boton.
  if (req.method !== 'POST') return res.status(200).send(pag('¿Dejar de recibir recordatorios?', 'Tu curso y tu acceso siguen igual.', `<form method="POST" action="?baja=${id}"><button style="background:#1B8FC5;color:#fff;border:0;border-radius:8px;padding:14px 26px;font-size:16px;font-weight:700;cursor:pointer">Sí, ya no me los manden</button></form>`));
  const [i] = await sb(`academia_inscripciones?id=eq.${id}&select=id,avisos:academia_notificaciones_envios(tipo)`);
  if (i && !i.avisos.some((a) => a.tipo === TIPO_BAJA)) await sb('academia_notificaciones_envios', { method: 'POST', body: JSON.stringify({ inscripcion_id: id, tipo: TIPO_BAJA }) });
  return res.status(200).send(pag('Listo', 'Ya no te mandaremos estos recordatorios.'));
}

export default async function handler(req, res) {
  try {
    if (!SKEY) return res.status(500).json({ ok: false, error: 'Falta SUPABASE_SERVICE_ROLE_KEY' });
    if (req.query?.baja) return await baja(req, res);
    const sec = [process.env.CRON_SECRET, process.env.SYNC_SECRET].filter(Boolean);
    if (!sec.includes(String(req.headers.authorization || '').replace(/^Bearer\s+/i, ''))) return res.status(401).json({ ok: false, error: 'No autorizado' });
    const dry = req.query?.dryRun === '1', hoy = hoyMx();
    const [aj] = await sb('academia_ajustes?clave=eq.correos_alumnos&select=valor');
    const cfg = aj?.valor || {};
    if (!dry && !cfg.laboratorio && !cfg.avance) return res.status(200).json({ ok: true, apagado: true });
    const [insc, prac] = await Promise.all([
      sbTodo('academia_inscripciones?estatus_final=is.null&acceso_revocado_at=is.null&select=id,created_at,nivel_acceso,estatus_final,acceso_revocado_at,odoo_inscrito_at,examen_calificacion,practicas_extension,fecha_inicio_laboratorio,fecha_fin_laboratorio,participante:participante_id(nombre,mail),generacion:generacion_id(*,curso:curso_id(nombre,tipo,modalidad,ventana_practicas_dias,practicas_extension_dias,practicas_totales)),constancias:academia_constancias(id),avisos:academia_notificaciones_envios(tipo,enviada_en)'),
      sbTodo('academia_practicas_sesiones?select=id,inscripcion_id'),
    ]);
    const r = porMandar(insc, prac, hoy);
    const avance = esLaboral(hoy) && hoy >= (cfg.avance_desde || '') ? r.avance.slice(0, MAX_AVANCE) : [];
    if (dry) return res.status(200).json({ ok: true, dryRun: true, hoy, cfg, laboratorio: r.lab.map((x) => ({ nombre: x.nombre, etapa: x.etapa, fin: x.fin, cursos: x.cursos })), avance_total: r.avance.length, avance_hoy: avance.length });
    const sal = { laboratorio: 0, avance: 0, errores: [] }, t0 = Date.now();
    const cola = [...(cfg.laboratorio ? r.lab.map((x) => ['laboratorio', x, correoLab(x.etapa, x), x.tipo]) : []), ...(cfg.avance ? avance.map((x) => ['avance', x, correoAvance(x.n, { ...x, id: x.ids[0] }), `${TIPO_AV} (${x.n} de 3)`]) : [])];
    for (const [que, x, c, tipo] of cola) {
      if (Date.now() - t0 > 50000) break;
      const e = await mandar(x, c, tipo); if (e) sal.errores.push(`${x.nombre}: ${e}`); else sal[que]++;
      await new Promise((s) => setTimeout(s, 550));
    }
    return res.status(200).json({ ok: true, hoy, ...sal });
  } catch (e) {
    console.error('academia-recordatorios-alumnos', e);
    return res.status(500).json({ ok: false, error: String(e?.message || e) });
  }
}
