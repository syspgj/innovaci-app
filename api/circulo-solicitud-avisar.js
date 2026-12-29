// api/circulo-solicitud-avisar.js
//
// Jp, 2026-12-01: cuando un socio manda una solicitud desde el portal de
// Círculo (registro a un evento en vivo, Laboratorio Virtual, sesión
// académica, acompañante, crédito), Capacitación no se enteraba de nada:
// la solicitud sólo aparecía si alguien entraba a circulo-admin. Ahora el
// portal llama a este endpoint justo después de insertar y el aviso cae en
// el canal de Telegram de Capacitación.
//
// Es best-effort: si Telegram falla, la solicitud YA quedó guardada y el
// portal no muestra ningún error — lo que no puede pasar es que el socio
// crea que no se registró.
//
// Cómo se usa:
//   1. Coloca este archivo en  api/circulo-solicitud-avisar.js  del repo.
//   2. No lleva entrada en vercel.json (no es un cron).
//   3. Variables ya existentes en Vercel:
//        SUPABASE_SERVICE_ROLE_KEY
//        TELEGRAM_BOT_TOKEN
//        TELEGRAM_CAPACITACION_CHAT_ID   <- canal "Diplomados y Cursos Coordinación"
//
// Entrada (POST JSON): { membresia_id }  ó  { solicitud_id, reenviar? } (alta pedida por Ventas)
// Salida: { ok:true, enviados:N }
//
// Se recibe la MEMBRESÍA y no el id de la solicitud a propósito: el socio
// entra al portal como anónimo y no tiene permiso de lectura sobre
// circulo_beneficios_uso, así que no puede recuperar el id que acaba de
// insertar. Aquí, con la llave de servicio, se buscan sus solicitudes
// recién creadas que sigan en 'solicitado' y sin avisar. telegram_avisado_at
// es el candado: nunca se manda dos veces la misma.

const SURL = 'https://ydwouspzneacxfixlmmv.supabase.co';
const SKEY = process.env.SUPABASE_SERVICE_ROLE_KEY;
const BOT = process.env.TELEGRAM_BOT_TOKEN;
const CHAT = process.env.TELEGRAM_CAPACITACION_CHAT_ID;

const TIPO_LABEL = {
  evento_en_vivo: '🎥 Registro a evento en vivo',
  laboratorio: '🧪 Laboratorio Virtual',
  sesion_academica: '👩‍🏫 Sesión académica privada',
  acompanante: '🎁 Beneficio de acompañante',
  credito_referido: '💳 Crédito Innovaci',
};
const PLAN_LABEL = { socio: 'Socio', socio_pro: 'Socio Pro' };

// Prioridad: un registro a un evento en vivo con fecha encima no puede
// esperar — el curso se da y el socio se queda fuera.
const URGENTES = new Set(['evento_en_vivo', 'laboratorio']);

function esc(s) {
  return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

async function sbGet(path) {
  const r = await fetch(`${SURL}/rest/v1/${path}`, {
    headers: { apikey: SKEY, authorization: `Bearer ${SKEY}` },
  });
  if (!r.ok) throw new Error(`Supabase ${path}: ${r.status} ${(await r.text()).slice(0, 200)}`);
  return r.json();
}

async function sbPatch(path, body) {
  await fetch(`${SURL}/rest/v1/${path}`, {
    method: 'PATCH',
    headers: { apikey: SKEY, authorization: `Bearer ${SKEY}`, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

async function telegram(texto) {
  const r = await fetch(`https://api.telegram.org/bot${BOT}/sendMessage`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ chat_id: CHAT, text: texto, parse_mode: 'HTML', disable_web_page_preview: true }),
  });
  if (!r.ok) throw new Error('Telegram: ' + (await r.text()).slice(0, 300));
}

function fmtFecha(iso) {
  if (!iso) return '';
  const [a, m, d] = String(iso).slice(0, 10).split('-');
  const MES = ['enero','febrero','marzo','abril','mayo','junio','julio','agosto','septiembre','octubre','noviembre','diciembre'];
  return `${Number(d)} de ${MES[Number(m) - 1] || ''} de ${a}`;
}

// Jp, 2026-12-29: además de los beneficios del portal ({ membresia_id }), este
// endpoint avisa las SOLICITUDES DE ALTA que manda Ventas ({ solicitud_id }).
// Ese camino se había perdido al reemplazar el archivo el 01/12: por eso salía
// "Falta membresia_id". El cron de vercel.json (cada hora, GET) manda las que
// se hayan quedado sin avisar, para que ninguna dependa de un solo intento.
async function sesionValida(req) {
  const auth = req.headers.authorization || '';
  const token = auth.startsWith('Bearer ') ? auth.slice(7) : '';
  if (!token) return false;
  const r = await fetch(`${SURL}/auth/v1/user`, { headers: { Authorization: `Bearer ${token}`, apikey: SKEY } });
  return r.ok;
}

async function avisarAlta(s) {
  const lineas = [
    '🌐 <b>Nueva alta en Círculo Innovaci</b>', '',
    `👤 <b>${esc(s.nombre)}</b>`,
    `🏢 ${esc(s.empresa || '—')}`,
    `✉️ ${esc(s.email || '—')}${s.telefono ? ` · 📱 ${esc(s.telefono)}` : ''}`,
    `📘 Círculo de <b>${esc(s.especialidad || '—')}</b> · serie ${esc(s.numserie || '—')}`,
    `🙋 Lo pidió ${esc(s.solicitado_por_nombre || 'Ventas')}${s.autorizado_por_nombre ? ` · ✅ autorizó ${esc(s.autorizado_por_nombre)}` : ' · ✅ serie verificada'}`,
  ];
  if (s.notas) lineas.push(`📝 ${esc(s.notas)}`);
  lineas.push('', 'Entra a <b>Círculo → Solicitudes de alta</b> para darle acceso.');
  await telegram(lineas.join('\n'));
  await sbPatch(`circulo_altas_solicitud?id=eq.${s.id}`, { telegram_avisado_at: new Date().toISOString() });
}

async function avisarAltasPendientes() {
  const desde = new Date(Date.now() - 15 * 86400000).toISOString();
  const l = await sbGet(`circulo_altas_solicitud?estado=eq.pendiente_capacitacion&telegram_avisado_at=is.null&created_at=gte.${encodeURIComponent(desde)}&select=*&order=created_at.asc&limit=20`);
  let n = 0;
  for (const s of l || []) { try { await avisarAlta(s); n++; } catch (e) { console.error('alta Círculo', s.id, e && e.message); } }
  return n;
}

export default async function handler(req, res) {
  if (req.method === 'GET') {
    const claves = [process.env.CRON_SECRET, process.env.SYNC_SECRET].filter(Boolean);
    if (!claves.length || !claves.some((k) => req.headers.authorization === `Bearer ${k}`)) return res.status(401).json({ ok: false, error: 'No autorizado' });
    try { return res.status(200).json({ ok: true, enviados: await avisarAltasPendientes() }); }
    catch (e) { return res.status(200).json({ ok: false, error: String((e && e.message) || e) }); }
  }
  if (req.method !== 'POST') return res.status(405).json({ ok: false, error: 'Método no permitido' });
  try {
    const sid = (req.body || {}).solicitud_id;
    if (sid) {
      if (!/^[0-9a-f-]{36}$/i.test(String(sid))) return res.status(400).json({ ok: false, error: 'Solicitud no válida' });
      if (!SKEY || !BOT || !CHAT) return res.status(200).json({ ok: false, error: 'Falta configurar Telegram' });
      if (!(await sesionValida(req))) return res.status(401).json({ ok: false, error: 'Sesión no válida' });
      try {
        const s = (await sbGet(`circulo_altas_solicitud?id=eq.${sid}&select=*`))[0];
        if (!s) return res.status(200).json({ ok: false, error: 'No encontré la solicitud' });
        if (s.estado !== 'pendiente_capacitacion') return res.status(200).json({ ok: false, error: 'La solicitud no está con Capacitación' });
        if (!s.telegram_avisado_at || req.body.reenviar) await avisarAlta(s);
        await avisarAltasPendientes();
        return res.status(200).json({ ok: true });
      } catch (e) { return res.status(200).json({ ok: false, error: String((e && e.message) || e).slice(0, 200) }); }
    }
    const mid = (req.body || {}).membresia_id;
    if (!mid || !/^[0-9a-f-]{36}$/i.test(String(mid))) return res.status(400).json({ ok: false, error: 'Falta membresia_id' });
    if (!SKEY || !BOT || !CHAT) return res.status(200).json({ ok: true, enviados: 0, motivo: 'faltan variables' });

    const desde = new Date(Date.now() - 10 * 60 * 1000).toISOString();
    const pendientes = await sbGet(
      `circulo_beneficios_uso?membresia_id=eq.${mid}&estado=eq.solicitado&telegram_avisado_at=is.null` +
      `&created_at=gte.${encodeURIComponent(desde)}` +
      `&select=id,tipo,detalle,estado,created_at,quiere_laboratorio,generacion_id,` +
      `circulo_membresias(nombre,email,telefono,numero_miembro,especialidad,plan)&order=created_at.asc`
    );
    if (!pendientes || !pendientes.length) return res.status(200).json({ ok: true, enviados: 0 });

    let enviados = 0;
    for (const b of pendientes) {
      try {
        await avisarDeUna(b);
        enviados++;
      } catch (e) {
        // Una que falle no debe impedir las demás.
        console.error('aviso Círculo', b.id, e && e.message);
      }
    }
    return res.status(200).json({ ok: true, enviados });
  } catch (e) {
    // Nunca se le devuelve un error al socio por esto: la solicitud ya quedó.
    return res.status(200).json({ ok: true, enviados: 0, motivo: String((e && e.message) || e) });
  }
}

async function avisarDeUna(b) {
    const m = b.circulo_membresias || {};
    let fechaCurso = '';
    if (b.generacion_id) {
      try {
        const g = await sbGet(`academia_generaciones?id=eq.${b.generacion_id}&select=fecha_inicio`);
        if (g && g[0] && g[0].fecha_inicio) fechaCurso = g[0].fecha_inicio;
      } catch (e) { /* el aviso vale igual sin la fecha */ }
    }

    const urgente = URGENTES.has(b.tipo);
    let encabezado = `<b>${esc(TIPO_LABEL[b.tipo] || b.tipo)}</b>`;
    if (urgente) {
      // Si el curso es en los próximos 7 días, va marcado: hay que atenderlo hoy.
      let dias = null;
      if (fechaCurso) {
        const hoy = new Date().toISOString().slice(0, 10);
        dias = Math.round((new Date(fechaCurso + 'T00:00:00Z') - new Date(hoy + 'T00:00:00Z')) / 86400000);
      }
      if (dias !== null && dias <= 7) {
        encabezado = `🔴 <b>URGENTE — ${esc(TIPO_LABEL[b.tipo] || b.tipo)}</b>\n` +
          `El curso ${dias <= 0 ? '<b>es hoy o ya empezó</b>' : dias === 1 ? '<b>es mañana</b>' : `empieza <b>en ${dias} días</b>`} — dale acceso hoy.`;
      }
    }

    const lineas = [
      encabezado,
      '',
      `👤 <b>${esc(m.nombre || 'Socio')}</b>${m.numero_miembro ? ` (${esc(m.numero_miembro)})` : ''}`,
      `${esc(PLAN_LABEL[m.plan] || m.plan || '')} · ${esc(m.especialidad || '')}`,
      `✉️ ${esc(m.email || '—')}${m.telefono ? ` · 📱 ${esc(m.telefono)}` : ''}`,
      '',
      `📚 ${esc(b.detalle || '—')}`,
    ];
    if (fechaCurso) lineas.push(`🗓 Inicia el ${esc(fmtFecha(fechaCurso))}`);
    if (b.quiere_laboratorio) lineas.push('🧪 También pidió <b>Laboratorio Virtual</b> para este curso.');
    lineas.push('');
    lineas.push('Entra a <b>Círculo → Solicitudes</b> para validarlo y darle acceso.');

  await telegram(lineas.join('\n'));
  await sbPatch(`circulo_beneficios_uso?id=eq.${b.id}`, { telegram_avisado_at: new Date().toISOString() });
}
