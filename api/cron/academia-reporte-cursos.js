// api/cron/academia-reporte-cursos.js
//
// Jp, 2026-12-08: reporte diario a las 6:00 PM CDMX (00:00 UTC) con el estado
// de los cursos EN VIVO que vienen o acaban de pasar: cuántos alumnos hay por
// nivel (esencial / plus) y cuántos ya quedaron listos — registro, grupo de
// WhatsApp y accesos al laboratorio. Va por correo a Capacitación y al canal
// de Telegram, para no tener que entrar a la app a revisarlo.
//
// Qué cuenta como "listo":
//   registro → atencion.registro   · grupo WhatsApp → atencion.whatsapp
//   accesos al laboratorio → atencion.accesos, y SOLO aplica a plus/premium:
//   el acceso esencial no incluye laboratorio, así que no se cuenta como hueco.
//
// Env: SUPABASE_SERVICE_ROLE_KEY, RESEND_API_KEY, TELEGRAM_BOT_TOKEN,
//      TELEGRAM_CAPACITACION_CHAT_ID, CRON_SECRET/SYNC_SECRET (opcional),
//      CAPACITACION_EMAIL, ACADEMIA_FROM_EMAIL (opcionales).
// Prueba a mano: GET /api/cron/academia-reporte-cursos?dryRun=1
// Ventana: ?dias=14 (default) para cuántos días hacia adelante mira.

const SURL = 'https://ydwouspzneacxfixlmmv.supabase.co';
const JP_BCC_EMAIL = 'joss@innovaci.com.mx';
const esc = (x) => String(x == null ? '' : x).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

// Hoy en CDMX (UTC-6 todo el año desde 2022).
function hoyCdmx() {
  return new Date(Date.now() - 6 * 3600 * 1000).toISOString().slice(0, 10);
}
function diasEntre(a, b) {
  return Math.round((new Date(b + 'T00:00:00Z') - new Date(a + 'T00:00:00Z')) / 86400000);
}
function cuando(hoy, inicio) {
  const d = diasEntre(hoy, inicio);
  if (d === 0) return { txt: 'HOY', urgente: true };
  if (d === 1) return { txt: 'mañana', urgente: true };
  if (d > 1) return { txt: `en ${d} días`, urgente: d <= 3 };
  if (d === -1) return { txt: 'ayer', urgente: false };
  return { txt: `hace ${-d} días`, urgente: false };
}

// Dias habiles: lunes a viernes, sin los descansos obligatorios de ley (LFT art. 74).
export function esLaboral(f) {
  const [y, m, d] = f.split('-').map(Number), w = new Date(f + 'T12:00:00Z').getUTCDay();
  if (w === 0 || w === 6 || ['01-01', '05-01', '09-16', '12-25'].includes(f.slice(5))) return false;
  const lunesN = (mes, n) => 1 + ((8 - new Date(Date.UTC(y, mes - 1, 1)).getUTCDay()) % 7) + (n - 1) * 7;
  return !((m === 2 && d === lunesN(2, 1)) || (m === 3 && d === lunesN(3, 3)) || (m === 11 && d === lunesN(11, 3)));
}
const hoyLaboral = () => esLaboral(new Date(Date.now() - 6 * 3600000).toISOString().slice(0, 10));

async function sbGet(skey, path) {
  const r = await fetch(`${SURL}/rest/v1/${path}`, { headers: { apikey: skey, Authorization: `Bearer ${skey}` } });
  if (!r.ok) throw new Error(`Supabase ${r.status}: ${(await r.text()).slice(0, 300)}`);
  return r.json();
}

export default async function handler(req, res) {
  try {
    const secretos = [process.env.CRON_SECRET, process.env.SYNC_SECRET].filter(Boolean);
    if (secretos.length) {
      const auth = (req.headers['authorization'] || '').replace(/^Bearer\s+/i, '');
      const q = String(req.query?.secret || '').replace(/\+/g, ' ');
      if (!secretos.includes(auth) && !secretos.includes(q)) return res.status(401).json({ ok: false, error: 'No autorizado' });
    }
    const skey = process.env.SUPABASE_SERVICE_ROLE_KEY;
    if (!skey) return res.status(200).json({ ok: false, error: 'Falta SUPABASE_SERVICE_ROLE_KEY' });
    const dryRun = req.query?.dryRun === '1';
    if (!hoyLaboral() && req.query?.dryRun !== '1') return res.status(200).json({ ok: true, enviado: false, motivo: 'fin de semana o festivo' });
    const dias = Math.max(1, Math.min(90, parseInt(req.query?.dias || '14', 10) || 14));

    const hoy = hoyCdmx();
    const desde = new Date(new Date(hoy + 'T00:00:00Z').getTime() - 2 * 86400000).toISOString().slice(0, 10);
    const hasta = new Date(new Date(hoy + 'T00:00:00Z').getTime() + dias * 86400000).toISOString().slice(0, 10);

    const gens = await sbGet(skey,
      `academia_generaciones?fecha_inicio=lte.${hasta}&fecha_fin=gte.${desde}&order=fecha_inicio.asc&limit=100`
      + `&select=id,clave,fecha_inicio,fecha_fin,whatsapp_grupo_url,curso:curso_id(nombre,modalidad)`);
    const envivo = (gens || []).filter((g) => g.curso && g.curso.modalidad === 'en_vivo');
    if (!envivo.length) return res.status(200).json({ ok: true, generaciones: 0, enviado: false, motivo: 'sin cursos en vivo en la ventana' });

    const ids = envivo.map((g) => g.id);
    const insc = await sbGet(skey,
      `academia_inscripciones?generacion_id=in.(${ids.join(',')})&estatus_final=is.null&acceso_revocado_at=is.null&limit=2000`
      + `&select=id,generacion_id,nivel_acceso,atencion`);

    const porGen = {};
    (insc || []).forEach((i) => {
      const g = (porGen[i.generacion_id] = porGen[i.generacion_id] || { total: 0, esencial: 0, plus: 0, reg: 0, wa: 0, lab: 0, labAplica: 0 });
      const at = i.atencion || {};
      const esEsencial = (i.nivel_acceso || 'esencial') === 'esencial';
      g.total++;
      if (esEsencial) g.esencial++; else g.plus++;
      if (at.registro) g.reg++;
      if (at.whatsapp) g.wa++;
      if (!esEsencial) { g.labAplica++; if (at.accesos) g.lab++; }
    });

    const filas = envivo.map((g) => {
      const c = porGen[g.id] || { total: 0, esencial: 0, plus: 0, reg: 0, wa: 0, lab: 0, labAplica: 0 };
      return { ...g, ...c, cuando: cuando(hoy, g.fecha_inicio) };
    }).filter((f) => f.total > 0);

    if (!filas.length) return res.status(200).json({ ok: true, generaciones: envivo.length, enviado: false, motivo: 'sin inscritos' });

    const totAlumnos = filas.reduce((a, f) => a + f.total, 0);
    const pend = (f) => (f.total - f.reg) + (f.total - f.wa) + (f.labAplica - f.lab);
    const totPend = filas.reduce((a, f) => a + pend(f), 0);

    // ── Correo ────────────────────────────────────────────────────────────
    const barra = (hecho, de) => {
      if (!de) return '<span style="color:#9ca3af;">no aplica</span>';
      const ok = hecho >= de;
      return `<b style="color:${ok ? '#1e8449' : '#c0392b'};">${hecho}/${de}</b>${ok ? ' ✓' : ` <span style="color:#c0392b;">(faltan ${de - hecho})</span>`}`;
    };
    const trs = filas.map((f) => `<tr>
      <td style="padding:9px;border-top:1px solid #e5e7eb;">
        <b>${esc(f.curso.nombre)}</b><br>
        <span style="color:#6b7280;font-size:12px;">${esc(f.clave)} · ${esc(f.fecha_inicio)} · <b style="color:${f.cuando.urgente ? '#c0392b' : '#6b7280'};">${f.cuando.txt}</b></span>
      </td>
      <td style="padding:9px;border-top:1px solid #e5e7eb;text-align:center;font-size:13px;">
        <b style="font-size:16px;">${f.total}</b><br>
        <span style="color:#6b7280;font-size:12px;">${f.esencial} esencial · ${f.plus} plus</span>
      </td>
      <td style="padding:9px;border-top:1px solid #e5e7eb;text-align:center;font-size:13px;">${barra(f.reg, f.total)}</td>
      <td style="padding:9px;border-top:1px solid #e5e7eb;text-align:center;font-size:13px;">${barra(f.wa, f.total)}</td>
      <td style="padding:9px;border-top:1px solid #e5e7eb;text-align:center;font-size:13px;">${barra(f.lab, f.labAplica)}</td>
    </tr>`).join('');

    const html = `<div style="font-family:Arial,sans-serif;max-width:760px;margin:0 auto;color:#111827;">
      <h2 style="color:#0d2b45;margin-bottom:2px;">🎓 Cursos en vivo — corte de las 6:00 PM</h2>
      <p style="margin-top:0;color:#4b5563;">${filas.length} curso${filas.length === 1 ? '' : 's'} con ${totAlumnos} alumno${totAlumnos === 1 ? '' : 's'}.
        ${totPend ? `<b style="color:#c0392b;">${totPend} pendiente${totPend === 1 ? '' : 's'} por resolver.</b>` : '<b style="color:#1e8449;">Todo listo.</b>'}</p>
      <table style="width:100%;border-collapse:collapse;font-size:13px;">
        <thead><tr style="background:#f3f4f6;text-align:left;">
          <th style="padding:9px;">Curso</th>
          <th style="padding:9px;text-align:center;">Alumnos</th>
          <th style="padding:9px;text-align:center;">Registro</th>
          <th style="padding:9px;text-align:center;">Grupo WhatsApp</th>
          <th style="padding:9px;text-align:center;">Laboratorio</th>
        </tr></thead>
        <tbody>${trs}</tbody>
      </table>
      <p style="color:#6b7280;font-size:12px;margin-top:12px;">El laboratorio solo cuenta para los de acceso plus: el esencial no lo incluye, por eso ahí dice "no aplica".</p>
      <p style="margin-top:14px;"><a href="https://os.innovaci.com.mx" style="background:#0f8b8d;color:#fff;padding:9px 16px;border-radius:6px;text-decoration:none;font-weight:bold;">Abrir Academia</a></p>
    </div>`;
    const subject = `🎓 Cursos en vivo: ${totAlumnos} alumnos${totPend ? ` · ${totPend} pendientes` : ' · todo listo'}`;

    // ── Telegram ──────────────────────────────────────────────────────────
    const T = [];
    T.push('🎓 CURSOS EN VIVO — corte 6:00 PM');
    T.push('');
    filas.forEach((f) => {
      T.push(`${f.cuando.urgente ? '🔴' : '•'} ${f.curso.nombre} (${f.clave}) — ${f.cuando.txt}`);
      T.push(`   ${f.total} alumnos: ${f.esencial} esencial · ${f.plus} plus`);
      const faltas = [];
      if (f.reg < f.total) faltas.push(`registro ${f.reg}/${f.total}`);
      if (f.wa < f.total) faltas.push(`grupo WhatsApp ${f.wa}/${f.total}`);
      if (f.labAplica && f.lab < f.labAplica) faltas.push(`laboratorio ${f.lab}/${f.labAplica}`);
      T.push(faltas.length ? `   ⚠️ Falta: ${faltas.join(' · ')}` : '   ✅ Todo listo');
      T.push('');
    });
    T.push(totPend ? `Total pendiente: ${totPend}. Revisar en Academia → Resumen.` : 'Sin pendientes.');
    const texto = T.join('\n');

    if (dryRun) return res.status(200).json({ ok: true, dryRun: true, hoy, generaciones: filas.length, alumnos: totAlumnos, pendientes: totPend, subject, texto });

    const resultado = { correo: null, telegram: null };
    const resendKey = process.env.RESEND_API_KEY;
    if (resendKey) {
      const er = await fetch('https://api.resend.com/emails', {
        method: 'POST',
        headers: { Authorization: `Bearer ${resendKey}`, 'content-type': 'application/json' },
        body: JSON.stringify({
          from: process.env.ACADEMIA_FROM_EMAIL || 'Innovaci OS <reportes@innovaci.com.mx>',
          to: [process.env.CAPACITACION_EMAIL || 'capacitacion@innovaci.com.mx'],
          bcc: [JP_BCC_EMAIL],
          subject, html,
        }),
      });
      resultado.correo = er.ok ? 'ok' : 'error: ' + (await er.text()).slice(0, 200);
    } else resultado.correo = 'sin RESEND_API_KEY';

    const bot = process.env.TELEGRAM_BOT_TOKEN, chat = process.env.TELEGRAM_CAPACITACION_CHAT_ID;
    if (bot && chat) {
      const tr = await fetch(`https://api.telegram.org/bot${bot}/sendMessage`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ chat_id: chat, text: texto, disable_web_page_preview: true }),
      });
      resultado.telegram = tr.ok ? 'ok' : 'error: ' + (await tr.text()).slice(0, 200);
    } else resultado.telegram = 'faltan TELEGRAM_BOT_TOKEN o TELEGRAM_CAPACITACION_CHAT_ID';

    return res.status(200).json({ ok: true, generaciones: filas.length, alumnos: totAlumnos, pendientes: totPend, ...resultado });
  } catch (e) {
    return res.status(200).json({ ok: false, error: String(e?.message || e) });
  }
}
