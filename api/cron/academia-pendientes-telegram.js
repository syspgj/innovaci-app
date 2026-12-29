// api/cron/academia-pendientes-telegram.js
//
// Resumen diario a Telegram (canal "Capacitación INN") con TODOS los pendientes
// de Capacitación, no solo los de Círculo Innovaci.
//
// Jp, 2026-12-01: "el reporte que llega a Telegram solo trae Círculo Innovaci y
// no los demás pendientes — alumnos nuevos, pendientes de notificar, de
// inscribir en Nodo". Causa: ese reporte (api/cron/academia-nuevos-asistentes)
// se manda por CORREO con Resend a capacitacion@innovaci.com.mx, nunca por
// Telegram; el único que iba a Telegram era el de Círculo. Esto lo arregla.
//
// Tres bloques:
//   1) Alumnos nuevos por atender  (atendido_at is null)
//   2) Pendientes de inscribir en Nodo/Odoo  (odoo_inscrito_at is null)
//   3) Fallas de inscripción en Nodo  (odoo_error no nulo) — se listan aparte
//
// Env (ya existen, las usa Círculo): SUPABASE_SERVICE_ROLE_KEY,
//   TELEGRAM_BOT_TOKEN, TELEGRAM_CAPACITACION_CHAT_ID, CRON_SECRET (opcional)
// Prueba a mano: GET /api/cron/academia-pendientes-telegram?dryRun=1

const SURL = 'https://ydwouspzneacxfixlmmv.supabase.co';
const esc = (x) => String(x == null ? '' : x).replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));

// Dias habiles: lunes a viernes, sin los descansos obligatorios de ley (LFT art. 74).
export function esLaboral(f) {
  const [y, m, d] = f.split('-').map(Number), w = new Date(f + 'T12:00:00Z').getUTCDay();
  if (w === 0 || w === 6 || ['01-01', '05-01', '09-16', '12-25'].includes(f.slice(5))) return false;
  const lunesN = (mes, n) => 1 + ((8 - new Date(Date.UTC(y, mes - 1, 1)).getUTCDay()) % 7) + (n - 1) * 7;
  return !((m === 2 && d === lunesN(2, 1)) || (m === 3 && d === lunesN(3, 3)) || (m === 11 && d === lunesN(11, 3)));
}
const hoyLaboral = () => esLaboral(new Date(Date.now() - 6 * 3600000).toISOString().slice(0, 10));

async function sbGet(path, skey) {
  const r = await fetch(`${SURL}/rest/v1/${path}`, { headers: { apikey: skey, Authorization: `Bearer ${skey}` } });
  if (!r.ok) throw new Error(`Supabase ${r.status}: ${(await r.text()).slice(0, 300)}`);
  return r.json();
}

async function mandarTelegram(token, chatId, texto) {
  const r = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ chat_id: chatId, text: texto, parse_mode: 'HTML', disable_web_page_preview: true }),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || j.ok === false) throw new Error('Telegram: ' + JSON.stringify(j).slice(0, 300));
  return j;
}

const SEL = 'id,nivel_acceso,folio,created_at,atendido_at,odoo_inscrito_at,odoo_error,origen,vendedor_nombre_original,contactado_at,espera_motivo'
  + ',estatus_final,acceso_revocado_at'
  + ',participante:participante_id(nombre,mail)'
  + ',generacion:generacion_id(clave,archivado_manual,fecha_fin,curso:curso_id(nombre,modalidad))'
  + ',atencion,fecha_fin_laboratorio'
  + ',constancias:academia_constancias(id)';

// Jp, 2026-12-09: el aviso listaba como pendientes a alumnos que ya cerraron su
// historia. Hugo Mejía (no acreditado, curso de agosto) salía como "nuevo por
// atender", e Isabel Marroquín —generación archivada y constancia ya emitida—
// como "por inscribir en Odoo". Un pendiente de Capacitación es alguien a quien
// todavía le falta algo; estos cuatro casos ya no:
//   · tiene estatus final (acreditado / no acreditado / lo que sea),
//   · se le revocó el acceso,
//   · su generación está archivada,
//   · ya se le emitió constancia.
function sigueVivo(x) {
  if (x.estatus_final) return false;
  if (x.acceso_revocado_at) return false;
  if (x.generacion && x.generacion.archivado_manual) return false;
  if ((x.constancias || []).length) return false;
  return true;
}

// Jp, 2026-12-29: salian 118 "por atender" y 95 eran alumnos 24/7 de agosto a
// octubre que ya estan estudiando a su ritmo: no hay nada que hacer hasta que
// pidan su constancia. Un 24/7 Esencial ya inscrito solo es pendiente si es
// reciente y no le salio la bienvenida; un Plus 24/7, si no tiene laboratorio.
function faltaAtender(x) {
  const g = x.generacion || {};
  if (g.clave === 'DEMO-EJEMPLO') return false;
  if (g.curso?.modalidad === '24_7' && x.odoo_inscrito_at) {
    if (x.nivel_acceso === 'esencial') return !x.atencion?.bienvenida_at && !x.atencion?.registro && dias(x.created_at) <= 14;
    return !x.fecha_fin_laboratorio;
  }
  if (g.fecha_fin && g.fecha_fin < new Date(Date.now() - 6 * 3600000).toISOString().slice(0, 10)) return false; // el curso ya paso
  return true;
}
// Plus 24/7 sin fechas: sin ellas no corre su plazo ni le llegan recordatorios.
const sinLab = (x) => x.generacion?.curso?.modalidad === '24_7' && x.nivel_acceso !== 'esencial' && !x.fecha_fin_laboratorio && x.generacion?.clave !== 'DEMO-EJEMPLO';

function dias(x) { return Math.floor((Date.now() - new Date(x).getTime()) / 86400000); }

// Una línea por alumno; marca en rojo lo que ya lleva 2+ días esperando.
function linea(x) {
  const p = x.participante || {}, g = x.generacion || {};
  const d = dias(x.created_at);
  const edad = d >= 2 ? `⚠️ hace ${d} días` : d === 1 ? 'ayer' : 'hoy';
  const curso = g.curso?.nombre || g.clave || 'sin generación';
  return `• <b>${esc(p.nombre || 'sin nombre')}</b> — ${esc(curso)}`
    + `\n   ${esc(x.nivel_acceso || '')}${x.folio ? ' · ' + esc(x.folio) : ''} · ${edad}`;
}

function bloque(titulo, filas, tope) {
  if (!filas.length) return '';
  const muestra = filas.slice(0, tope).map(linea).join('\n');
  const resto = filas.length > tope ? `\n   …y ${filas.length - tope} más` : '';
  return `\n\n<b>${titulo} (${filas.length})</b>\n${muestra}${resto}`;
}

export default async function handler(req, res) {
  try {
    const cronSecret = process.env.CRON_SECRET;
    if (cronSecret) {
      const auth = req.headers['authorization'] || '';
      if (auth !== `Bearer ${cronSecret}` && req.query?.secret !== cronSecret) {
        return res.status(401).json({ ok: false, error: 'No autorizado' });
      }
    }
    const skey = process.env.SUPABASE_SERVICE_ROLE_KEY;
    const token = process.env.TELEGRAM_BOT_TOKEN;
    const chatId = process.env.TELEGRAM_CAPACITACION_CHAT_ID;
    if (!skey) return res.status(200).json({ ok: false, error: 'Falta SUPABASE_SERVICE_ROLE_KEY' });
    const dryRun = req.query?.dryRun === '1';
    if (!hoyLaboral() && req.query?.dryRun !== '1') return res.status(200).json({ ok: true, enviado: false, motivo: 'fin de semana o festivo' });
    if (!dryRun && (!token || !chatId)) {
      return res.status(200).json({ ok: false, error: 'Faltan TELEGRAM_BOT_TOKEN o TELEGRAM_CAPACITACION_CHAT_ID' });
    }

    // Solo lo vivo: inscripciones de los últimos 120 días, para no arrastrar historia.
    const desde = new Date(Date.now() - 120 * 86400000).toISOString().slice(0, 10);
    const rows = await sbGet(
      `academia_inscripciones?created_at=gte.${desde}&order=created_at.asc&limit=1000&select=${SEL}`,
      skey
    );

    // Pendiente "sin tocar" vs "esperando al cliente": no es lo mismo que nadie lo
    // haya atendido a que ya le escribimos y falte que el cliente conteste.
    const vivos = rows.filter(sigueVivo);
    const cerrados = rows.length - vivos.length;
    const labs = vivos.filter(sinLab);
    const sinAtender = vivos.filter((x) => !x.atendido_at && !x.contactado_at && faltaAtender(x) && !sinLab(x));
    const esperando = vivos.filter((x) => !x.atendido_at && x.contactado_at && !sinLab(x));
    const demo = (x) => x.generacion?.clave === 'DEMO-EJEMPLO';
    const sinNodo = vivos.filter((x) => !x.odoo_inscrito_at && !x.odoo_error && !demo(x));
    const conError = vivos.filter((x) => !x.odoo_inscrito_at && x.odoo_error && !demo(x));

    if (!labs.length && !sinAtender.length && !esperando.length && !sinNodo.length && !conError.length) {
      return res.status(200).json({ ok: true, pendientes: 0, enviado: false });
    }

    let texto = '🎓 <b>Pendientes de Capacitación</b>';
    texto += bloque('🆕 Alumnos nuevos por atender', sinAtender, 10);
    texto += bloque('🧪 Plus 24/7 sin laboratorio: asígnale empresa y fechas', labs, 10);
    if (esperando.length) {
      // Los que ya se contactaron: se listan aparte y se resalta a quién ya hay que insistirle.
      const viejos = esperando.filter((x) => dias(x.contactado_at) >= 3);
      texto += `\n\n<b>⏳ Esperando respuesta del cliente (${esperando.length})</b>`
        + (viejos.length ? `\n   ${viejos.length} con 3+ días sin contestar — conviene insistir` : '')
        + '\n' + esperando.slice(0, 8).map((x) => {
            const p = x.participante || {};
            return `• <b>${esc(p.nombre || '')}</b> — ${esc(x.espera_motivo || 'sin nota')} · hace ${dias(x.contactado_at)} d`;
          }).join('\n')
        + (esperando.length > 8 ? `\n   …y ${esperando.length - 8} más` : '');
    }
    texto += bloque('📘 Por inscribir en Nodo', sinNodo, 10);
    if (conError.length) {
      texto += `\n\n<b>❌ Fallaron al inscribir en Nodo (${conError.length})</b>\n`
        + conError.slice(0, 5).map((x) => `• <b>${esc(x.participante?.nombre || '')}</b> — ${esc(String(x.odoo_error).slice(0, 90))}`).join('\n');
    }
    texto += '\n\nSe marcan como atendidos en Academia → Resumen.\nhttps://os.innovaci.com.mx';

    const resumen = { sin_laboratorio: labs.length, sin_atender: sinAtender.length, esperando: esperando.length, sin_nodo: sinNodo.length, con_error: conError.length, cerrados_excluidos: cerrados };
    if (dryRun) return res.status(200).json({ ok: true, dryRun: true, ...resumen, texto });

    await mandarTelegram(token, chatId, texto);
    return res.status(200).json({ ok: true, enviado: true, ...resumen });
  } catch (e) {
    return res.status(200).json({ ok: false, error: String((e && e.message) || e) });
  }
}
