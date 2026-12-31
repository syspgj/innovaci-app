// api/comunicados.js — comunicados por correo a la base instalada (Jp, 2026-12-23).
//
// Usa Resend Broadcasts: es aparte de los correos de accesos y bienvenidas (no
// gasta su límite) y Resend se encarga de las bajas. Sólo Dirección.
//
// Acciones (POST JSON):
//   ver        { clave }                    -> html de muestra
//   lista      { clave }                    -> a quién le toca
//   excluir    { clave, correo, quitar }    -> saca o regresa a alguien
//   prueba     { clave }                    -> correo de prueba a quien lo pide
//   revisar    { clave }                    -> compara la lista contra Resend
//   cargar     { clave, segment_id, agregar[], quitar[] }  (máx. 40 por llamada)
//   programar  { clave, segment_id, para }  -> crea el envío programado
//   estado     { clave }                    -> estado real en Resend
//   cancelar   { clave }                    -> cancela uno programado
//   resultados { clave }                    -> a quién le llegó, rebotes, spam y bajas
//   listas     {}                           -> clientes por nivel de atención y alumnos
//   vista      { datos }                    -> muestra de un correo sin guardarlo
//   guardar    { clave?, datos }            -> crea o cambia un correo escrito en la pantalla
//   borrar     { clave }                    -> borra uno que no se ha enviado
//   activar_resultados {}                   -> crea el aviso de Resend (una sola vez)
// NUNCA devuelve ni imprime claves.

export const config = { maxDuration: 60 };
const SURL = process.env.SUPABASE_URL || 'https://ydwouspzneacxfixlmmv.supabase.co';
const SKEY = process.env.SUPABASE_SERVICE_ROLE_KEY;
// Los comunicados necesitan una clave con permiso completo (contactos y
// Broadcasts). Va aparte para no tocar la que usan los correos de accesos.
const RESEND = process.env.RESEND_COMUNICADOS_KEY || process.env.RESEND_API_KEY;
const SEGMENTOS = { polizas: 'OS Polizas vigentes', cursos: 'OS Cursos 2026', niveles: 'OS Comunicados por nivel' };
const LOTE = 40;
const mailRe = /^[a-z0-9._%+-]+@[a-z0-9-]+(\.[a-z0-9-]+)*\.[a-z]{2,}$/;
const H = () => ({ apikey: SKEY, Authorization: `Bearer ${SKEY}`, 'Content-Type': 'application/json' });
const espera = (ms) => new Promise((r) => setTimeout(r, ms));

async function sbGet(path) {
  const r = await fetch(`${SURL}/rest/v1/${path}`, { headers: H() });
  if (!r.ok) throw new Error(`No se pudo leer la base (${r.status}).`);
  return r.json();
}
async function sbTodo(path) {
  const out = [];
  for (let i = 0; i < 20; i++) {
    const f = await sbGet(`${path}&order=id&limit=1000&offset=${i * 1000}`);
    out.push(...f);
    if (f.length < 1000) return out;
  }
  throw new Error('La lista es demasiado grande.');
}
async function sbPatch(filtro, cambios) {
  const r = await fetch(`${SURL}/rest/v1/comunicados?${filtro}`, {
    method: 'PATCH', headers: { ...H(), Prefer: 'return=representation' },
    body: JSON.stringify({ ...cambios, updated_at: new Date().toISOString() }),
  });
  if (!r.ok) throw new Error(`No se pudo guardar (${r.status}).`);
  return r.json();
}

async function director(req) {
  const auth = req.headers.authorization || '';
  if (!auth.startsWith('Bearer ')) return null;
  const r = await fetch(`${SURL}/auth/v1/user`, { headers: { Authorization: auth, apikey: SKEY } });
  const u = r.ok ? await r.json() : null;
  if (!u || !/^[0-9a-f-]{36}$/i.test(String(u.id || ''))) return null;
  const f = await sbGet(`usuarios?id=eq.${u.id}&select=rol,activo,nombre,email&limit=1`);
  if (!f[0] || f[0].rol !== 'director' || f[0].activo === false) return null;
  return { email: u.email || f[0].email, nombre: f[0].nombre || u.email };
}

// Resend permite 10 llamadas por segundo para toda la cuenta; aquí se usan
// menos para no estorbar a los correos de accesos.
async function resend(metodo, ruta, cuerpo) {
  for (let i = 0; ; i++) {
    const r = await fetch(`https://api.resend.com${ruta}`, {
      method: metodo, headers: { Authorization: `Bearer ${RESEND}`, 'Content-Type': 'application/json' },
      ...(cuerpo ? { body: JSON.stringify(cuerpo) } : {}),
    });
    const j = await r.json().catch(() => ({}));
    if (r.status === 429 && !/quota/.test(j.name || '') && i < 4) { await espera(1000 * (i + 1)); continue; }
    return { ok: r.ok, status: r.status, j, nombre: j.name || '', mensaje: j.message || `Resend respondió ${r.status}` };
  }
}
function errorResend(r) {
  if (r.nombre === 'restricted_api_key') return process.env.RESEND_COMUNICADOS_KEY
    ? 'La clave RESEND_COMUNICADOS_KEY que está en Vercel no tiene permiso completo. En Resend debe decir "Full access".'
    : 'Falta la clave para comunicados. Crea en Resend una clave con permiso "Full access" y ponla en Vercel con el nombre RESEND_COMUNICADOS_KEY. Después hay que volver a desplegar.';
  if (/invalid/i.test(r.mensaje) && /api key/i.test(r.mensaje)) return 'Resend no reconoce la clave que está en Vercel. Revisa que se haya copiado completa.';
  if (/quota/.test(r.nombre)) return 'Resend dice que se llegó al límite de tu plan. ' + r.mensaje;
  return 'Resend: ' + r.mensaje;
}

// ---------------------------------------------------------------- plantillas
// Placeholders de Resend: {{{contact.first_name|...}}} y {{{RESEND_UNSUBSCRIBE_URL}}}.
// En las pruebas y vistas previas se sustituyen.
const BASE = 'https://os.innovaci.com.mx';
const SALUDO = 'Hola, {{{contact.first_name|qué gusto saludarte}}}:';
const BAJA = '{{{RESEND_UNSUBSCRIBE_URL}}}';

const P = (t, extra) => `<p style="margin:0 0 18px;font-size:16px;line-height:1.65;color:#24404F;${extra || ''}">${t}</p>`;

const DE = {
  polizas: { from: 'Grupo Innovaci <avisos@os.innovaci.com.mx>', replyTo: 'joss@innovaci.com.mx', firma: 'Tu equipo de Grupo Innovaci', motivo: 'Recibes este correo porque eres cliente de Grupo Innovaci.' },
  cursos: { from: 'Academia Innovaci <academia@os.innovaci.com.mx>', replyTo: 'capacitacion@innovaci.com.mx', firma: 'Tu equipo de Academia Innovaci', motivo: 'Recibes este correo porque tomaste un curso con Academia Innovaci.' },
  // Interno: lo firma Josué y no lleva liga de baja.
  equipo: { from: 'Josué Peña <direccion@os.innovaci.com.mx>', replyTo: 'joss@innovaci.com.mx', firma: 'Con cariño, Josué', motivo: '' },
};
// Cada comunicado: párrafos, y opcionalmente lista (con palomitas), más
// (párrafos después de la lista) y frase (la grande del final).
const PLANTILLAS = {
  'navidad-2026-polizas': {
    ...DE.polizas, imagen: '/img/navidad-2026-polizas.jpg', alt: 'Feliz Navidad y un gran 2027. Grupo Innovaci',
    previo: 'Es tiempo de brindar, no de timbrar.',
    parrafos: [
      'Gracias por dejarnos cuidar tus sistemas este año. Detrás de cada llamada y cada soporte hay un equipo que trabaja con gusto para que tu empresa no se detenga.',
      'Hoy las facturas y las nóminas pueden esperar un poquito. Te deseamos una Navidad tranquila, con los tuyos.',
    ],
    frase: ['Es tiempo de brindar,', 'no de timbrar.'],
  },
  'navidad-2026-cursos': {
    ...DE.cursos, imagen: '/img/navidad-2026-cursos.jpg', alt: '¡Felices fiestas! Tu 2026 valió la pena. Academia Innovaci',
    previo: 'Es tiempo de brindar, no de timbrar.',
    parrafos: [
      'Este 2026 te diste tiempo para aprender, y eso vale mucho. Gracias por hacerlo con nosotros.',
      'Hoy cierra el sistema, apaga la computadora y disfruta a tu familia. Las pólizas y las nóminas ahí van a seguir.',
    ],
    frase: ['Es tiempo de brindar,', 'no de timbrar.'],
  },
  'fin-de-ano-2026-polizas': {
    ...DE.polizas, imagen: '/img/fin-de-ano-2026.jpg', alt: '¡Feliz Año Nuevo! Gracias por este 2026. Grupo Innovaci', conVideo: true, antesVideo: 'Te preparamos este video:',
    previo: 'Y por cada factura que no quiso timbrar.',
    parrafos: [
      'Gracias por dejarnos estar ahí este año: en cada descuadre, en cada recibo de nómina mal timbrado y en cada factura que simplemente no quiso timbrar.',
      'Cada vez que nos llamaste, nos diste tu confianza. Eso no lo damos por hecho.',
      'En 2027 queremos seguir a tu lado. Tú ocúpate de hacer crecer tu empresa; nosotros te ayudamos con tus sistemas.',
    ],
    frase: ['El futuro no se espera.', 'Se construye.'],
  },
  'fin-de-ano-2026-cursos': {
    ...DE.cursos, imagen: '/img/fin-de-ano-2026.jpg', alt: '¡Feliz Año Nuevo! Gracias por este 2026. Academia Innovaci', conVideo: true, antesVideo: 'Te preparamos este video:',
    previo: 'Por cada duda que dejó de serlo.',
    parrafos: [
      'Gracias por dejarnos acompañarte este año: en la póliza que por fin cuadró, en el recibo de nómina que ya no salió mal y en esa duda que dejó de serlo.',
      'Aprender cuando hay cierres, declaraciones y mil pendientes no es fácil. Tú lo hiciste.',
      'En 2027 queremos seguir aprendiendo contigo.',
    ],
    frase: ['El futuro no se espera.', 'Se construye.'],
  },
  'reyes-2027-polizas': {
    ...DE.polizas, imagen: '/img/reyes-2027.jpg', alt: 'Queridos Reyes Magos: esta es nuestra lista. Grupo Innovaci',
    previo: 'Y un poquito de descanso, si se puede.',
    parrafos: ['Así se vería la carta a los Reyes de quien lleva la contabilidad o la nómina. Dinos si le falta algo:'],
    lista: ['Que todo cuadre.', 'Que las nóminas salgan a la primera.', 'Que los clientes entreguen sus documentos a tiempo.', 'Que nadie pida cancelar una factura a fin de mes.', 'Y un poquito de descanso.'],
    mas: ['Lo del descanso se lo dejamos a los Reyes. Con tus sistemas, aquí estamos nosotros.'],
    frase: ['¡Feliz Día de Reyes!', ''],
  },
  'reyes-2027-cursos': {
    ...DE.cursos, imagen: '/img/reyes-2027.jpg', alt: 'Queridos Reyes Magos: esta es nuestra lista. Academia Innovaci',
    previo: 'Y tiempo para terminar ese curso pendiente.',
    parrafos: ['Así se vería la carta a los Reyes de quien vive entre pólizas y nóminas. Dinos si le falta algo:'],
    lista: ['Que la balanza cuadre a la primera.', 'Que la nómina salga sin sorpresas.', 'Que Excel no se cierre sin guardar.', 'Tiempo para terminar ese curso pendiente.', 'Y un poquito de descanso.'],
    mas: ['Lo del descanso se lo dejamos a los Reyes. Con lo demás, aquí estamos para ayudarte a aprenderlo.'],
    frase: ['¡Feliz Día de Reyes!', ''],
  },
};
Object.assign(PLANTILLAS, {
  'navidad-2026-equipo': {
    ...DE.equipo, imagen: '/img/navidad-2026-equipo.jpg', alt: 'Feliz Navidad, equipo. Hoy el correo es para ti',
    previo: 'Un minuto, sin pendientes.',
    parrafos: [
      'Durante el año hablamos de clientes, de pendientes y de metas. Muy pocas veces nos detenemos a decir lo importante: <strong style="color:#03202C;">gracias</strong>.',
      'Gracias por los días buenos y también por los difíciles. Por contestar una llamada más cuando ya querías irte. Por explicar lo mismo por tercera vez con paciencia. Por lo que hiciste cuando nadie te estaba viendo.',
    ],
    mas: [
      'Hoy deja el trabajo para después. Abraza a los tuyos, ríete mucho, come rico y descansa. Te lo ganaste.',
    ],
    frase: ['Innovaci no son los sistemas.', 'Es su gente.'],
  },
  'fin-de-ano-2026-equipo': {
    ...DE.equipo, imagen: '/img/fin-de-ano-2026-equipo.jpg', alt: 'Gracias por este 2026. Esto lo hicimos juntos', conVideo: true,
    previo: 'Yo sí lo veo, y te lo agradezco.',
    parrafos: [
      'Se acaba el 2026 y hay algo que quiero decirte antes de que termine.',
      'Este año tuvo de todo: días en que las cosas salieron a la primera y días en que hubo que volver a empezar. En todos hubo alguien de este equipo sacándolas adelante. <strong style="color:#03202C;">Una de esas personas fuiste tú.</strong>',
      'Detrás de cada cliente que hoy confía en nosotros hay un pedacito de tu trabajo. A veces no se nota, y a veces no lo decimos. Hoy sí: yo lo veo, y te lo agradezco.',
    ],
    mas: [
      'Para 2027 te deseo salud, tiempo con la gente que quieres y muchos motivos para sentir orgullo de ti.',
    ],
    frase: ['Gracias por este año.', 'Vamos juntos por el que sigue.'],
  },
});
// Encuestas a clientes (Jp, 2026-12-29). Resend cambia {{{contact.email}}} por el
// correo de cada quien: así se sabe quién contestó. Va después de # para que no
// quede en registros de visitas. En pruebas y vista previa se pone PRUEBA.
const CORREO = '{{{contact.email}}}';
Object.assign(PLANTILLAS, {
  'encuesta-2026-polizas': {
    ...DE.polizas, imagen: '/img/encuesta-2026.jpg', alt: 'Queremos escucharte. ¿Cómo lo hicimos en 2026? Grupo Innovaci',
    previo: 'Son unos 4 minutos y nos ayudan a darte un mejor servicio.',
    parrafos: [
      'Queremos empezar 2027 haciendo mejor las cosas, y nadie lo sabe mejor que tú: ¿cómo te atendimos en 2026?',
      'Te preparamos una encuesta de unos <strong style="color:#03202C;">4 minutos</strong>. Dinos lo bueno y también lo que hay que arreglar. Eso último nos sirve todavía más.',
    ],
    boton: ['Contestar la encuesta', `https://grupoinnovaci.typeform.com/to/q1Tub1ns#cliente=${CORREO}`],
    mas: ['Sabremos que la respuesta es tuya, para poder darte seguimiento. Y si prefieres platicarlo, al final puedes pedir que te llamemos.'],
  },
  'encuesta-2026-cursos': {
    ...DE.cursos, imagen: '/img/encuesta-2026.jpg', alt: 'Queremos escucharte. ¿Cómo te fue con tu curso? Academia Innovaci',
    previo: 'Son unos 3 minutos. Ayúdanos a preparar los cursos de 2027.',
    parrafos: [
      'Estamos preparando los cursos de 2027 y queremos hacerlos contigo: ¿cómo te fue con el tuyo y qué te gustaría aprender ahora?',
      'Son unos <strong style="color:#03202C;">3 minutos</strong>. Si todavía no lo empiezas o lo dejaste a medias, también nos interesa saber por qué.',
    ],
    boton: ['Contestar la encuesta', `https://grupoinnovaci.typeform.com/to/wEiVp6e5#alumno=${CORREO}`],
    mas: ['Sabremos que la respuesta es tuya, para poder darte seguimiento. Si necesitas ayuda con tu curso, al final puedes pedir que te contactemos.'],
  },
});
// Outlook ignora los márgenes de tablas y ligas, y el relleno de los botones: el
// espacio va en un renglón vacío (ESP) y el relleno del botón en mso-padding-alt.
const ESP = (h) => `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0"><tr><td height="${h}" style="height:${h}px;font-size:1px;line-height:${h}px;mso-line-height-rule:exactly;">&nbsp;</td></tr></table>`;
const BOTON = ([t, u]) => `${ESP(6)}<table role="presentation" cellpadding="0" cellspacing="0" border="0"><tr><td align="center" valign="middle" bgcolor="#126F9B" style="background:#126F9B;border-radius:10px;mso-padding-alt:15px 30px;"><a href="${u}" style="display:inline-block;padding:15px 30px;mso-padding-alt:0;font-size:16px;line-height:20px;font-weight:700;color:#ffffff;text-decoration:none;">${t}</a></td></tr></table>${ESP(26)}`;
const escH = (t) => String(t == null ? '' : t).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const VIDEO = (u) => `${ESP(4)}<a href="${escH(u)}" style="display:block;text-decoration:none;"><img src="${BASE}/img/video-equipo.jpg" width="528" alt="&#9654; Mira el video" style="display:block;width:100%;height:auto;border:0;border-radius:12px;background:#063042;color:#ffffff;font-size:20px;font-weight:700;"></a>${ESP(24)}`;
const LISTA = (l) => `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#FBF6EA;border:1px solid #EBDDBB;border-radius:12px;"><tr><td style="padding:12px 22px;"><table role="presentation" width="100%" cellpadding="0" cellspacing="0">${l.map((t) => `<tr><td width="34" valign="top" style="padding:9px 0;font-size:18px;line-height:1.4;font-weight:700;color:#B07A1E;">&#10003;</td><td style="padding:9px 0;font-size:16px;line-height:1.5;font-weight:600;color:#03202C;">${t}</td></tr>`).join('')}</table></td></tr></table>${ESP(22)}`;
const FRASE = ([a, b]) => `${ESP(8)}<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#03202C;border-radius:12px;"><tr><td align="center" style="padding:24px 18px;font-size:22px;line-height:1.35;font-weight:700;color:#ffffff;">${a}${b ? `<br><span style="color:#F1C76B;">${b}</span>` : ''}</td></tr></table>${ESP(26)}`;

// ------------------------------------------- correos escritos en la pantalla
// Jp, 2026-12-29. Se guardan en la base (contenido + niveles) y salen con el
// mismo diseño. Todo el texto se limpia: sólo **negritas** se convierte.
const NIVELES = ['N1', 'N2', 'N3', 'N4', 'N5', 'OTRAS', 'RESG', 'VENC', 'CURSOS'];
const LIMITES = { titulo: 90, asunto: 150, previo: 150, encabezado: 110, mensaje: 5000, lista: 2500, mas: 3000, boton: 50, liga: 500 };
function limpiarDatos(d) {
  const o = {};
  for (const k of Object.keys(LIMITES)) {
    o[k] = String((d && d[k]) || '').replace(/\r\n?/g, '\n').replace(/[{}]{2,}/g, '').trim();
    if (o[k].length > LIMITES[k]) return { error: `Un texto es demasiado largo (máximo ${LIMITES[k]} letras).` };
    if (!['mensaje', 'lista', 'mas'].includes(k)) o[k] = o[k].replace(/\s+/g, ' ');
  }
  o.sin_resguardo = !!(d && d.sin_resguardo);
  o.niveles = NIVELES.filter((n) => Array.isArray(d && d.niveles) && d.niveles.includes(n));
  if (o.liga) {
    let u; try { u = new URL(o.liga); } catch (e) { u = null; }
    if (!u || !['https:', 'mailto:'].includes(u.protocol)) return { error: 'La liga del botón no es válida. Debe empezar con https://' };
    o.liga = u.href;
  }
  if (!!o.boton !== !!o.liga) return { error: o.boton ? 'Falta la liga del botón. Ponla, o borra el texto del botón.' : 'Falta el texto del botón. Ponlo, o borra la liga.' };
  if (!o.mensaje) return { error: 'Falta el mensaje.' };
  return { o };
}
function plantillaDe(c, niveles) {
  const t = (v) => escH(v).replace(/\*\*([^*\n]+)\*\*/g, '<strong style="color:#03202C;">$1</strong>');
  const parrafos = (v) => String(v || '').split(/\n\s*\n/).map((q) => t(q.trim()).replace(/\n/g, '<br>')).filter(Boolean);
  const lista = String(c.lista || '').split('\n').map((q) => t(q.replace(/^\s*[•\-–✓]\s*/, '').trim())).filter(Boolean);
  const alumnos = (niveles || []).length === 1 && niveles[0] === 'CURSOS';
  return {
    ...(alumnos ? DE.cursos : DE.polizas), encabezado: t(c.encabezado), previo: escH(c.previo || c.asunto),
    parrafos: parrafos(c.mensaje), lista: lista.length ? lista : null, mas: parrafos(c.mas),
    boton: c.boton ? [escH(c.boton), escH(c.liga)] : null, botonAlFinal: true,
  };
}
const CABEZA = (p) => p.imagen
  ? `<img src="${BASE}${p.imagen}" width="600" alt="${p.alt}" style="display:block;width:100%;max-width:600px;height:auto;border:0;color:#ffffff;font-size:22px;font-weight:700;">`
  : `<table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr><td style="padding:30px 36px 28px;border-bottom:5px solid #00B5B0;"><img src="${BASE}/img/logo-correo-blanco.png" width="150" alt="Innovaci" style="display:block;width:150px;height:auto;border:0;color:#ffffff;font-size:20px;font-weight:700;">${p.encabezado ? `<div style="margin-top:22px;font-size:26px;line-height:1.3;font-weight:700;color:#ffffff;">${p.encabezado}</div>` : ''}</td></tr></table>`;

// `clave` es la de una plantilla fija, o la plantilla ya armada.
function htmlDe(clave, x = {}) {
  const p = typeof clave === 'string' ? PLANTILLAS[clave] : clave;
  if (!p) return null;
  const interno = !p.motivo;
  return `<!doctype html><html lang="es"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>
<body style="margin:0;padding:0;background:#E9F1F5;">
<div style="display:none;max-height:0;overflow:hidden;opacity:0;">${p.previo}</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#E9F1F5;"><tr><td align="center" style="padding:24px 12px;">
<table role="presentation" width="600" cellpadding="0" cellspacing="0" style="width:100%;max-width:600px;background:#ffffff;border-radius:14px;overflow:hidden;font-family:Montserrat,'Segoe UI',Arial,sans-serif;">
<tr><td style="background:#03202C;">${CABEZA(p)}</td></tr>
<tr><td style="padding:34px 36px 26px;">
${P(SALUDO, 'font-size:18px;font-weight:700;color:#03202C;')}
${p.parrafos.map((t) => P(t)).join('\n')}
${p.boton && !p.botonAlFinal ? BOTON(p.boton) : ''}${p.lista ? LISTA(p.lista) : ''}${p.conVideo && x.video ? (p.antesVideo ? P(p.antesVideo, 'margin:0 0 10px;') : '') + VIDEO(x.video) : ''}${(p.mas || []).map((t) => P(t)).join('\n')}
${p.boton && p.botonAlFinal ? BOTON(p.boton) : ''}${p.frase ? FRASE(p.frase) : ''}
${P(`<em>${p.firma}</em>`, `margin:${p.frase ? 0 : 26}px 0 0;color:#126F9B;font-weight:600;`)}
</td></tr>
<tr><td style="padding:18px 36px 26px;border-top:1px solid #E3EDF2;font-size:12px;line-height:1.6;color:#5E7986;">
${interno ? 'Correo interno del equipo de Grupo Innovaci.' : `${p.motivo}<br>Si prefieres no recibir nuestros comunicados, <a href="${BAJA}" style="color:#126F9B;">date de baja aquí</a>. Tus accesos y tu servicio no cambian.`}
</td></tr></table></td></tr></table></body></html>`;
}

function htmlMuestra(clave, nombre, x) {
  const h = htmlDe(clave, x);
  return h && h.replace(SALUDO, `Hola, ${nombre || 'qué gusto saludarte'}:`).replace(BAJA, '#').replace(CORREO, 'PRUEBA');
}

// ---------------------------------------------------------------- nombres
// Cada título necesita su punto o un espacio después: "C. ADRIANA" sí, "CARLOS" no.
const TITULOS = /^(?:(?:C\.\s*P\.|C\.?\s?P\.?(?=\s)|L\.\s*C\.|(?:LIC|LCDO|LCDA|ING|ARQ|DR|DRA|MTRO|MTRA|SR|SRA|SRITA|C)(?:\.|(?=\s)))\s*)+/i;
const ACENTOS = { jose: 'José', maria: 'María', jesus: 'Jesús', angel: 'Ángel', andres: 'Andrés', monica: 'Mónica', veronica: 'Verónica', adrian: 'Adrián', ruben: 'Rubén', raul: 'Raúl', cesar: 'César', victor: 'Víctor', hector: 'Héctor', oscar: 'Óscar', martin: 'Martín', sofia: 'Sofía', lucia: 'Lucía', angelica: 'Angélica', barbara: 'Bárbara', ivan: 'Iván', ramon: 'Ramón', nestor: 'Néstor', ines: 'Inés', alvaro: 'Álvaro', german: 'Germán', gaudalupe: 'Guadalupe' };
const EMPRESA = /\b(S\.?A|S\.?C|DE C\.?V|INGENIERIA|TEXTILES?|FIDEICOMISO|REACTIVOS|LIMPIEZA|GRUPO|COMERCIAL\w*|SERVICIOS|INDUSTRIAS?|CORPORATIVO|DESPACHO|CONSULTOR\w*|ASESORES|DE MEXICO|DEPARTAMENTO|CONTABILIDAD|RECURSOS|ADMINISTRACION|NOMINAS?|COMPRAS|SISTEMAS|ASOCIACION|ESTAMBRES|DISTRIBUIDORA|CONSTRUCTORA|TRANSPORTES)\b/;
const plano = (t) => String(t || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '');
function primerNombre(completo) {
  let t = String(completo || '').replace(/\s+/g, ' ').trim();
  if (!t || /[0-9@&\-/]/.test(t) || EMPRESA.test(plano(t).toUpperCase())) return '';
  t = t.replace(TITULOS, '').trim();
  const pal = t.split(' ').filter(Boolean);
  if (pal.length < 2) return ''; // una sola palabra suele ser una empresa
  const n = pal[0].replace(/[.,]/g, '');
  if (n.length < 3 || !/^[A-Za-zÁÉÍÓÚÜÑáéíóúüñÀÈÌÒÙàèìòù']+$/.test(n)) return '';
  const k = plano(n).toLowerCase();
  return ACENTOS[k] && (plano(n) === n) ? ACENTOS[k] : n[0].toUpperCase() + n.slice(1).toLowerCase();
}
function correoDe(t) {
  const m = String(t || '').trim().toLowerCase().split(/[\s,;/]+/).find((x) => mailRe.test(x));
  return m || '';
}

// ---------------------------------------------------------------- a quién
// Jp, 2026-12-29: la lista se arma con lo que haya en la app cada vez. Las
// pólizas nuevas y renovadas entran solas desde el CRM, pero a quien no renueva
// nadie le cambia el estatus: sale solo a los 30 días de vencida su póliza.
const GRACIA_DIAS = 30;
const hoyMx = () => new Date(Date.now() - 6 * 3600000).toISOString().slice(0, 10);
const haceDias = (n) => new Date(Date.parse(hoyMx() + 'T00:00:00Z') - n * 86400000).toISOString().slice(0, 10);
const siguePoliza = (p) => !p.fecha_vencimiento || p.fecha_vencimiento >= haceDias(GRACIA_DIAS);

async function listaPolizas() {
  const pol = (await sbTodo('clientes_polizas?estatus=eq.VIGENTE&select=id,cliente_nombre,contacto_correo,fecha_vencimiento,cuenta:clientes_cartera!cliente_cartera_id(razon_social,contacto_principal,correo_principal,email,no_contactar)')).filter(siguePoliza);
  const m = new Map(); let sinCorreo = 0;
  for (const p of pol) {
    const c = p.cuenta || {};
    if (c.no_contactar) continue;
    const deCuenta = correoDe(c.correo_principal) || correoDe(c.email);
    const correo = correoDe(p.contacto_correo) || deCuenta;
    if (!correo) { sinCorreo++; continue; }
    // El nombre sólo se usa si el correo es el de ese contacto.
    const nombre = correo === deCuenta ? primerNombre(c.contacto_principal) : '';
    const ya = m.get(correo);
    if (!ya) m.set(correo, { correo, nombre, quien: c.razon_social || p.cliente_nombre || '' });
    else if (nombre && ya.nombre && ya.nombre !== nombre) ya.nombre = ''; // un correo para dos personas
  }
  return { filas: [...m.values()], sinCorreo };
}
// Una fila por cliente, en el nivel más alto de sus pólizas vigentes.
async function listasPorNivel() {
  const [pol, cur] = await Promise.all([
    sbTodo('clientes_polizas?estatus=eq.VIGENTE&select=id,cliente_nombre,cliente_cartera_id,contacto_correo,contacto_telefono,vendedor,fecha_vencimiento,plan:polizas_catalogo!poliza_catalogo_id(nombre,categoria,prioridad_codigo),cuenta:clientes_cartera!cliente_cartera_id(razon_social,contacto_principal,correo_principal,email,no_contactar)'),
    listaCursos(),
  ]);
  const hoy = hoyMx(), m = new Map();
  for (const p of pol) {
    const c = p.cuenta || {}, k = p.cliente_cartera_id || plano(p.cliente_nombre).toUpperCase(), plan = p.plan || {};
    if (/cuenta de prueba/i.test(p.cliente_nombre || '')) continue;
    const x = m.get(k) || m.set(k, { quien: c.razon_social || p.cliente_nombre || '', correo: '', telefono: '', vendedor: '', no_contactar: !!c.no_contactar, pols: [] }).get(k);
    const deCuenta = correoDe(c.correo_principal) || correoDe(c.email), correo = correoDe(p.contacto_correo) || deCuenta;
    x.telefono = x.telefono || p.contacto_telefono || ''; x.vendedor = x.vendedor || p.vendedor || '';
    x.pols.push({ correo, contacto: correo && correo === deCuenta ? primerNombre(c.contacto_principal) : '', nombre: plan.nombre || 'Sin plan', vence: p.fecha_vencimiento, viva: !p.fecha_vencimiento || p.fecha_vencimiento >= hoy, grupo: plan.categoria === 'RESGUARDO' ? 'RESG' : plan.prioridad_codigo || 'OTRAS' });
  }
  const orden = ['N1', 'N2', 'N3', 'N4', 'N5', 'OTRAS', 'RESG'], g = {};
  for (const x of m.values()) {
    const vivas = x.pols.filter((p) => p.viva), usa = vivas.length ? vivas : x.pols;
    usa.sort((a, b) => orden.indexOf(a.grupo) - orden.indexOf(b.grupo));
    // El correo es el de su póliza más alta; si ésa no tiene, el de otra.
    const cc = usa.find((p) => p.correo) || x.pols.find((p) => p.correo) || {};
    x.correo = cc.correo || ''; x.nombre = cc.contacto || '';
    x.resguardo = vivas.some((p) => p.grupo === 'RESG');
    const { pols, ...d } = x;
    (g[vivas.length ? usa[0].grupo : 'VENC'] = g[vivas.length ? usa[0].grupo : 'VENC'] || []).push({ ...d, poliza: [...new Set(usa.map((p) => p.nombre))].join(' + '), vence: usa[0].vence });
  }
  g.CURSOS = cur.filas.map((x) => ({ quien: x.quien, correo: x.correo, nombre: x.nombre, telefono: '', vendedor: '', poliza: '', vence: null }));
  for (const k of Object.keys(g)) g[k].sort((a, b) => a.quien.localeCompare(b.quien, 'es'));
  return g;
}
async function listaCursos() {
  const [ins, ped] = await Promise.all([
    sbTodo('academia_inscripciones?select=id,created_at,generacion:generacion_id(fecha_inicio),participante:participante_id(nombre,mail,cuenta:clientes_cartera!cliente_cartera_id(no_contactar))'),
    sbTodo('shopify_pedidos?creado_shopify=gte.2026-01-01&select=id,cliente_nombre,email,cancelado,reembolso_detectado_at'),
  ]);
  const m = new Map(); let sinCorreo = 0;
  for (const i of ins) {
    const p = i.participante; if (!p) continue;
    const fecha = (i.generacion && i.generacion.fecha_inicio) || String(i.created_at).slice(0, 10);
    if (fecha < '2026-01-01' || (p.cuenta && p.cuenta.no_contactar)) continue;
    const correo = correoDe(p.mail);
    if (!correo) { sinCorreo++; continue; }
    if (!m.has(correo)) m.set(correo, { correo, nombre: primerNombre(p.nombre), quien: p.nombre || '' });
  }
  for (const p of ped) {
    const correo = correoDe(p.email);
    if (!correo || p.cancelado || p.reembolso_detectado_at || m.has(correo)) continue;
    m.set(correo, { correo, nombre: primerNombre(p.cliente_nombre), quien: p.cliente_nombre || '' });
  }
  return { filas: [...m.values()], sinCorreo };
}
// El equipo: activos en nómina con correo, menos quien manda el mensaje.
async function listaEquipo(com, yo) {
  const e = await sbGet('nomina_empleados?activo=is.true&select=id,nombre,puesto,correo&order=orden');
  const fuera = new Set(com.excluidos || []); let sinCorreo = 0; const filas = [];
  for (const p of e) {
    const correo = correoDe(p.correo);
    if (!correo) { sinCorreo++; continue; }
    if (correo === String(yo).toLowerCase()) continue;
    filas.push({ id: p.id, correo, nombre: primerNombre(p.nombre) || String(p.nombre).split(' ')[0], quien: p.nombre, puesto: p.puesto || '', excluido: fuera.has(correo) });
  }
  return { filas, van: filas.filter((f) => !f.excluido), repetidos: 0, sinCorreo };
}
function videoValido(t) {
  const v = String(t || '').trim();
  if (!v) return '';
  try { const u = new URL(v); return u.protocol === 'https:' && u.hostname.includes('.') && v.length < 500 ? u.href : null; } catch (e) { return null; }
}

// oEmbed de YouTube contesta con error cuando el video es privado o no existe.
// Si YouTube no contesta, no se detiene nada.
// Devuelve '' si el video se puede ver, o el aviso de qué arreglar.
// oEmbed también contesta 401 cuando el video es público pero tiene apagado
// "Permitir la inserción": por eso, antes de decir "privado", se mira su página.
async function problemaDelVideo(url) {
  const u = new URL(url);
  if (!/(^|\.)(youtube\.com|youtu\.be)$/i.test(u.hostname)) return '';
  try {
    const r = await fetch(`https://www.youtube.com/oembed?format=json&url=${encodeURIComponent(url)}`, { signal: AbortSignal.timeout(6000) });
    if ([400, 404].includes(r.status)) return 'YouTube dice que ese video no existe: lo borraron o el enlace está mal. Copia el enlace del video correcto y ponlo en "Poner el video".';
    if (![401, 403].includes(r.status)) return '';
    const id = u.searchParams.get('v') || u.pathname.split('/').filter(Boolean).pop() || '';
    const w = await fetch(`https://www.youtube.com/watch?v=${encodeURIComponent(id)}&hl=es`, { headers: { 'Accept-Language': 'es-MX,es;q=0.9' }, signal: AbortSignal.timeout(8000) });
    const html = w.ok ? await w.text() : '';
    const estado = (html.match(/"playabilityStatus":\{"status":"([A-Z_]+)"/) || [])[1];
    if (estado === 'OK' && /"isPrivate":false/.test(html)) return '';
    if (/"isPrivate":true/.test(html) || /"reason":"[^"]*(privado|private)/i.test(html)) return 'YouTube dice que ese video está privado y nadie lo va a poder ver. En YouTube Studio cámbialo a "No listado" y vuelve a intentarlo.';
    return 'No pude confirmar que ese video se pueda ver. En YouTube Studio revisa dos cosas: que esté en "Público" o "No listado", y que "Permitir la inserción" esté encendido (Detalles → Mostrar más). Luego vuelve a intentarlo.';
  } catch (e) { return ''; }
}

// ------------------------------------------------------------- resultados
const EVENTOS = ['email.delivered', 'email.bounced', 'email.suppressed', 'email.failed', 'email.complained', 'contact.updated'];
async function sbUpsert(tabla, conflicto, filas, modo = 'merge') {
  for (let i = 0; i < filas.length; i += 500) {
    const r = await fetch(`${SURL}/rest/v1/${tabla}?on_conflict=${conflicto}`, { method: 'POST', headers: { ...H(), Prefer: `resolution=${modo}-duplicates,return=minimal` }, body: JSON.stringify(filas.slice(i, i + 500)) });
    if (!r.ok) throw new Error(`No se pudo guardar (${r.status}).`);
  }
}
async function sbResultados(q) {
  const out = [];
  for (let i = 0; i < 10; i++) { const f = await sbGet(`comunicados_resultados?${q}&order=correo.asc&limit=1000&offset=${i * 1000}`); out.push(...f); if (f.length < 1000) break; }
  return out;
}
const resultadosActivos = async () => (await sbGet('comunicados_config?clave=eq.webhook_secreto&select=clave')).length > 0;
// Deja apuntado a quién se le mandó: así se sabe también de quién no hay noticia.
const apuntar = (com, van) => sbUpsert('comunicados_resultados', 'comunicado_id,correo', van.map((x) => ({ comunicado_id: com.id, correo: x.correo, quien: x.quien || null })), 'ignore');

async function activarResultados() {
  const endpoint = `${BASE}/api/resend-eventos`;
  if (await resultadosActivos()) return { ok: true, ya: true };
  const l = await resend('GET', '/webhooks');
  if (!l.ok) return { ok: false, error: errorResend(l) };
  // Si quedó uno sin clave guardada, ya no sirve: se quita sólo ese.
  for (const w of (l.j.data || []).filter((x) => x.endpoint === endpoint)) await resend('DELETE', `/webhooks/${w.id}`);
  const c = await resend('POST', '/webhooks', { endpoint, events: EVENTOS });
  if (!c.ok || !c.j.signing_secret) return { ok: false, error: c.ok ? 'Resend no devolvió la clave de firma. Vuelve a intentarlo.' : errorResend(c) };
  await sbUpsert('comunicados_config', 'clave', [{ clave: 'webhook_secreto', valor: c.j.signing_secret }]);
  return { ok: true };
}

async function resultadosDe(com, yo) {
  const equipo = com.grupo === 'equipo';
  const leer = () => sbResultados(`comunicado_id=eq.${com.id}&select=correo,quien,entregado_at,rebote_at,rebote_tipo,rebote_motivo,spam_at,baja_at`);
  const contactos = !equipo && !com.niveles && com.segment_id ? await contactosDe(com.segment_id) : [];
  let filas = await leer();
  if (!com.niveles && filas.length < (com.destinatarios || 0)) {
    // Envíos de antes de guardar resultados: se arma con el grupo de Resend.
    const nom = new Map((equipo ? await listaEquipo(com, yo) : await calcular(com)).filas.map((x) => [x.correo, x.quien]));
    const cs = equipo ? [...nom.keys()] : contactos.map((c) => String(c.email).toLowerCase());
    if (cs.length) { await apuntar(com, cs.map((correo) => ({ correo, quien: nom.get(correo) }))); filas = await leer(); }
  }
  const por = new Map(filas.map((x) => [x.correo, x]));

  // Se completa con la lista de correos de Resend (sirve para lo que pasó antes
  // de activar los avisos). Si Resend ahí no incluye los comunicados, no suma nada.
  let after = '', detalle = 0; const cambios = new Map(), corte = new Date(com.programado_at || com.programado_para).getTime() - 3600000, ids = new Set(com.envio_ids || []);
  if (filas.some((x) => !x.entregado_at && !x.rebote_at)) for (let i = 0; i < 25; i++) {
    const r = await resend('GET', `/emails?limit=100${after ? '&after=' + after : ''}`);
    if (!r.ok) break;
    const d = r.j.data || [];
    for (const e of d) {
      if (!(equipo ? ids.has(e.id) : e.subject === com.asunto)) continue;
      for (const m of [].concat(e.to || [])) {
        const x = por.get(String(m).toLowerCase()); if (!x) continue;
        const k = String(e.last_event || '').replace(/^email\./, ''), t = e.created_at || com.programado_para; let n = null;
        if (['delivered', 'opened', 'clicked'].includes(k) && !x.entregado_at) n = { entregado_at: t };
        else if (['bounced', 'suppressed', 'failed'].includes(k) && !x.rebote_at) n = { rebote_at: t, rebote_tipo: k };
        else if (k === 'complained' && !x.spam_at) n = { spam_at: t, entregado_at: x.entregado_at || t };
        if (n || k) detalle++;
        if (n) { Object.assign(x, n); cambios.set(x.correo, x); }
      }
    }
    if (!r.j.has_more || !d.length || new Date(d[d.length - 1].created_at).getTime() < corte) break;
    after = d[d.length - 1].id; await espera(150);
  }

  // Bajas: se cuentan una sola vez, en el último comunicado que recibió el grupo.
  const bajas = contactos.filter((c) => c.unsubscribed).map((c) => String(c.email).toLowerCase()).filter((m) => por.has(m) && !por.get(m).baja_at);
  if (bajas.length) {
    const otros = await sbGet(`comunicados?grupo=eq.${com.grupo}&niveles=is.null&estado=in.(programado,enviado)&programado_para=lte.${new Date().toISOString()}&select=id&order=programado_para.desc&limit=1`);
    if (otros[0] && otros[0].id === com.id) {
      const ya = new Set((await sbResultados('baja_at=not.is.null&select=correo')).map((x) => x.correo));
      for (const m of bajas) if (!ya.has(m)) { const x = por.get(m); x.baja_at = new Date().toISOString(); cambios.set(m, x); }
    }
  }
  if (cambios.size) await sbUpsert('comunicados_resultados', 'comunicado_id,correo', [...cambios.values()].map((x) => ({ ...x, comunicado_id: com.id, updated_at: new Date().toISOString() })));
  return { filas: [...por.values()], detalle };
}

// A quién le toca un correo escrito en la pantalla: los niveles elegidos.
async function filasDeNiveles(com) {
  const g = await listasPorNivel(), m = new Map(); let sinCorreo = 0, repetidos = 0;
  for (const n of NIVELES.filter((k) => (com.niveles || []).includes(k))) for (const x of g[n] || []) {
    if (x.no_contactar || (com.contenido && com.contenido.sin_resguardo && x.resguardo)) continue;
    if (!x.correo) { sinCorreo++; continue; }
    const ya = m.get(x.correo);
    if (!ya) m.set(x.correo, { correo: x.correo, nombre: x.nombre || '', quien: x.quien });
    else { repetidos++; if (x.nombre && ya.nombre && ya.nombre !== x.nombre) ya.nombre = ''; }
  }
  return { filas: [...m.values()], sinCorreo, repetidos };
}
// Todos los correos por nivel usan el mismo grupo de Resend, que se vuelve a
// cargar cada vez. Mientras uno esté por salir no se puede cargar otro: le
// llegaría a la gente equivocada.
async function otroPorSalir(com) {
  const o = await sbGet(`comunicados?niveles=not.is.null&id=neq.${com.id}&estado=in.(programando,programado,revisar)&select=titulo,estado,programado_para`);
  const v = o.find((x) => x.estado !== 'programado' || new Date(x.programado_para).getTime() > Date.now() - 30 * 60000);
  return v ? (v.estado === 'programado'
    ? `Primero tiene que salir "${v.titulo}". Los correos que escribes tú se programan de uno en uno. Espera media hora después de que salga, o cancélalo.`
    : `"${v.titulo}" se quedó a medias. Hay que revisarlo en Resend antes de programar otro.`) : '';
}

async function calcular(com) {
  const [pol, cur, noCta, noPros] = await Promise.all([
    com.niveles ? filasDeNiveles(com) : listaPolizas(), com.grupo === 'cursos' ? listaCursos() : null,
    sbTodo('clientes_cartera?no_contactar=is.true&select=id,correo_principal,email'),
    sbTodo('prospectos?no_contactar=is.true&select=id,email'),
  ]);
  const vetados = new Set([...noCta.flatMap((c) => [correoDe(c.correo_principal), correoDe(c.email)]), ...noPros.map((p) => correoDe(p.email))].filter(Boolean));
  const enPol = new Set(pol.filas.map((f) => f.correo));
  const base = com.grupo === 'cursos' ? cur : pol;
  const fuera = new Set(com.excluidos || []);
  let repetidos = com.niveles ? base.repetidos : 0;
  const filas = base.filas.filter((f) => {
    if (vetados.has(f.correo) || /@(.+\.)?innovaci\.com\.mx$/.test(f.correo)) return false;
    // Quien está en los dos grupos recibe sólo el de pólizas.
    if (com.grupo === 'cursos' && enPol.has(f.correo)) { repetidos++; return false; }
    return true;
  }).map((f) => ({ ...f, excluido: fuera.has(f.correo) })).sort((a, b) => a.quien.localeCompare(b.quien, 'es'));
  return { filas, van: filas.filter((f) => !f.excluido), repetidos, sinCorreo: base.sinCorreo };
}

async function contactosDe(seg) {
  const out = []; let after = '';
  for (let i = 0; i < 60; i++) {
    const r = await resend('GET', `/contacts?segment_id=${seg}&limit=100${after ? '&after=' + after : ''}`);
    if (!r.ok) throw new Error(errorResend(r));
    const d = r.j.data || []; out.push(...d);
    if (!r.j.has_more || !d.length) return out;
    after = d[d.length - 1].id;
  }
  throw new Error('El grupo en Resend es demasiado grande.');
}
async function segmentoDe(grupo) {
  const l = await resend('GET', '/segments');
  if (!l.ok) throw new Error(errorResend(l));
  const s = (l.j.data || []).find((x) => x.name === SEGMENTOS[grupo]);
  if (s) return s.id;
  const c = await resend('POST', '/segments', { name: SEGMENTOS[grupo] });
  // El plan gratis deja 3 grupos. Si ya no cabe otro, se usa el que Resend trae
  // de fábrica ("General"), sólo si está vacío o si ya lo veníamos usando.
  if (!c.ok && grupo === 'niveles') {
    const gen = (l.j.data || []).find((x) => x.name === 'General');
    if (gen) {
      const nuestro = (await sbGet(`comunicados?niveles=not.is.null&segment_id=eq.${gen.id}&select=id&limit=1`)).length > 0;
      if (nuestro || !(await contactosDe(gen.id)).length) return gen.id;
    }
    throw new Error('Resend no dejó crear el grupo para estos correos. El plan gratis permite 3. ' + errorResend(c));
  }
  if (!c.ok || !c.j.id) throw new Error(errorResend(c));
  return c.j.id;
}
async function comparar(com, seg) {
  const { van } = await calcular(com);
  const alla = await contactosDe(seg);
  const quiero = new Set(van.map((f) => f.correo));
  const hay = new Set(alla.map((c) => String(c.email).toLowerCase()));
  return {
    van, agregar: van.filter((f) => !hay.has(f.correo)).map((f) => f.correo), quitar: [...hay].filter((m) => !quiero.has(m)),
    bajas: alla.filter((c) => c.unsubscribed && quiero.has(String(c.email).toLowerCase())).length,
    correosBaja: alla.filter((c) => c.unsubscribed).map((c) => String(c.email).toLowerCase()),
  };
}

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  const mal = (error, c) => res.status(c || 200).json({ ok: false, error });
  if (req.method !== 'POST') return mal('Método no permitido', 405);
  try {
    if (!SKEY) return mal('Falta configurar la base en Vercel.');
    const u = await director(req);
    if (!u) return mal('Sólo Dirección puede usar los comunicados.', 403);
    const b = req.body && typeof req.body === 'object' ? req.body : JSON.parse(req.body || '{}');
    if (b.accion === 'listas') return res.status(200).json({ ok: true, grupos: await listasPorNivel(), hoy: hoyMx(), gracia: GRACIA_DIAS });
    if (b.accion === 'activar_resultados') return RESEND ? res.status(200).json(await activarResultados()) : mal('Falta la clave de Resend en Vercel.');
    if (b.accion === 'vista') {
      const d = limpiarDatos(b.datos);
      return d.error ? mal(d.error) : res.status(200).json({ ok: true, html: htmlMuestra(plantillaDe(d.o, d.o.niveles), 'Laura') });
    }
    if (b.accion === 'guardar') {
      const d = limpiarDatos(b.datos);
      if (d.error) return mal(d.error);
      const { titulo, asunto, niveles, ...contenido } = d.o;
      if (!titulo) return mal('Ponle un nombre para que lo reconozcas en la lista.');
      if (!asunto) return mal('Falta el asunto.');
      if (!niveles.length) return mal('Elige por lo menos una lista de clientes.');
      if (b.clave) {
        if (!/^propio-[a-z0-9-]{4,40}$/.test(b.clave)) return mal('Ese correo no se puede cambiar.', 400);
        const ya = (await sbGet(`comunicados?clave=eq.${b.clave}&niveles=not.is.null&select=id,asunto,contenido`))[0];
        if (!ya) return mal('Ese correo ya no existe.', 404);
        const texto = (a, c) => JSON.stringify([a, ...['previo', 'encabezado', 'mensaje', 'lista', 'mas', 'boton', 'liga'].map((k) => (c || {})[k] || '')]);
        const cambio = texto(ya.asunto, ya.contenido) !== texto(asunto, contenido);
        const t = await sbPatch(`id=eq.${ya.id}&estado=eq.borrador`, { titulo, asunto, niveles, contenido, ...(cambio ? { prueba_at: null, prueba_a: null } : {}) });
        if (!t.length) return mal('Ya está programado o enviado. Cancélalo primero para cambiarlo.');
        return res.status(200).json({ ok: true, clave: b.clave });
      }
      // Quien ya se quitó a mano de las otras listas empieza fuera también aquí.
      const previos = await sbGet('comunicados?niveles=is.null&grupo=in.(polizas,cursos)&select=excluidos');
      const clave = `propio-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
      const r = await fetch(`${SURL}/rest/v1/comunicados`, { method: 'POST', headers: { ...H(), Prefer: 'return=minimal' },
        body: JSON.stringify({ clave, titulo, asunto, grupo: 'polizas', niveles, contenido, excluidos: [...new Set(previos.flatMap((x) => x.excluidos || []))] }) });
      return r.ok ? res.status(200).json({ ok: true, clave }) : mal(`No se pudo guardar (${r.status}).`);
    }
    const clave = String(b.clave || '');
    if (!/^[a-z0-9-]{3,80}$/.test(clave)) return mal('Ese comunicado no existe.', 400);
    const com = (await sbGet(`comunicados?clave=eq.${clave}&select=*`))[0];
    if (!com) return mal('Ese comunicado no está registrado.', 404);
    const propio = !!com.niveles;
    if (!propio && !Object.hasOwn(PLANTILLAS, clave)) return mal('Ese comunicado no existe.', 400);
    const p = propio ? plantillaDe({ ...com.contenido, asunto: com.asunto }, com.niveles) : PLANTILLAS[clave];
    const f = `id=eq.${com.id}`;
    const editable = com.estado === 'borrador';

    const equipo = com.grupo === 'equipo';

    if (b.accion === 'ver') {
      if (!equipo) return res.status(200).json({ ok: true, html: htmlMuestra(p, 'Laura', { video: com.video_url }) });
      const l = await listaEquipo(com, u.email);
      const q = l.van[0] || {};
      return res.status(200).json({ ok: true, html: htmlMuestra(p, q.nombre, { video: com.video_url }) });
    }

    if (b.accion === 'borrar') {
      if (!propio) return mal('Este correo no se puede borrar.', 400);
      const r = await fetch(`${SURL}/rest/v1/comunicados?${f}&estado=eq.borrador&niveles=not.is.null`, { method: 'DELETE', headers: { ...H(), Prefer: 'return=representation' } });
      const t = r.ok ? await r.json() : [];
      return t.length ? res.status(200).json({ ok: true }) : mal('Sólo se puede borrar uno que no se ha programado ni enviado.');
    }

    if (b.accion === 'guardar_video') {
      if (!p.conVideo) return mal('Este correo no lleva video.', 400);
      if (!editable) return mal('Ya está programado o enviado. Cancélalo primero para cambiarlo.');
      const v = videoValido(b.video);
      if (v === null) return mal('La liga del video no es válida. Debe empezar con https://');
      // Si cambia el video hay que volver a probar que la liga abra.
      await sbPatch(f, { video_url: v || null, ...((v || null) !== (com.video_url || null) ? { prueba_at: null, prueba_a: null } : {}) });
      return res.status(200).json({ ok: true });
    }

    if (b.accion === 'lista') {
      const c = equipo ? await listaEquipo(com, u.email) : await calcular(com);
      return res.status(200).json({ ok: true, filas: c.filas, van: c.van.length, repetidos: c.repetidos, sin_correo: c.sinCorreo });
    }

    if (b.accion === 'excluir') {
      // Quitar a alguien vale para todos los comunicados de ese grupo: todos
      // comparten la misma lista en Resend. Si ya hay uno programado que aún no
      // sale, no se toca, para que no cambie a quién le llega.
      const donde = propio ? f : `grupo=eq.${com.grupo}&niveles=is.null`;
      const hermanos = await sbGet(`comunicados?${donde}&select=id,titulo,estado,programado_para`);
      const vivo = hermanos.find((x) => x.estado === 'programando' || (x.estado === 'programado' && new Date(x.programado_para) > new Date()));
      if (vivo) return mal(`"${vivo.titulo}" ya está programado con esta lista. Cancélalo primero, haz el cambio y vuelve a programarlo.`);
      const correo = correoDe(b.correo);
      if (!correo) return mal('Correo no válido.', 400);
      const s = new Set(com.excluidos || []);
      if (b.quitar) s.add(correo); else s.delete(correo);
      await sbPatch(donde, { excluidos: [...s] });
      return res.status(200).json({ ok: true });
    }

    if (!RESEND) return mal('Falta la clave de Resend en Vercel.');

    // Un video privado se vería como "Video privado" en el correo de todos.
    if (p.conVideo && com.video_url && ['prueba', 'programar'].includes(b.accion)) {
      const problema = await problemaDelVideo(com.video_url);
      if (problema) return mal(problema);
    }

    if (b.accion === 'prueba') {
      const r = await resend('POST', '/emails', { from: p.from, to: [u.email], reply_to: p.replyTo, subject: `[PRUEBA] ${com.asunto}`, html: htmlMuestra(p, primerNombre(u.nombre), { video: com.video_url }) });
      if (!r.ok) return mal(errorResend(r));
      await sbPatch(f, { prueba_at: new Date().toISOString(), prueba_a: u.email });
      return res.status(200).json({ ok: true, a: u.email });
    }

    if (equipo && ['revisar', 'cargar'].includes(b.accion)) return mal('Los correos del equipo no usan lista en Resend.', 400);

    if (propio && ['revisar', 'cargar', 'programar'].includes(b.accion)) {
      const o = await otroPorSalir(com);
      if (o) return mal(o);
    }

    if (b.accion === 'revisar') {
      if (!editable) return mal('Este comunicado ya está programado o enviado.');
      const seg = await segmentoDe(propio ? 'niveles' : com.grupo);
      if (propio) await sbPatch(f, { segment_id: seg });
      const d = await comparar(com, seg);
      return res.status(200).json({ ok: true, segment_id: seg, van: d.van.length, agregar: d.agregar, quitar: d.quitar, bajas: d.bajas });
    }

    if (b.accion === 'cargar') {
      if (!editable) return mal('Este comunicado ya está programado o enviado.');
      const seg = await segmentoDe(propio ? 'niveles' : com.grupo);
      const pide = (Array.isArray(b.agregar) ? b.agregar : []).map(correoDe).filter(Boolean);
      const saca = (Array.isArray(b.quitar) ? b.quitar : []).map(correoDe).filter(Boolean);
      if (pide.length + saca.length > LOTE) return mal(`Máximo ${LOTE} por llamada.`, 400);
      // Sólo entra quien de verdad está en la lista, aunque el navegador pida otra cosa.
      const { van } = await calcular(com);
      const ok = new Map(van.map((x) => [x.correo, x]));
      const fallas = [];
      const uno = async (correo) => {
        const e = encodeURIComponent(correo);
        // Primero se intenta con el contacto que ya exista: así nunca se toca
        // si se había dado de baja. Si no existe, se crea.
        const a = await resend('POST', `/contacts/${e}/segments/${seg}`);
        if (a.ok) return;
        if (a.nombre === 'restricted_api_key') throw new Error(errorResend(a));
        const n = ok.get(correo).nombre;
        const c = await resend('POST', '/contacts', { email: correo, ...(n ? { first_name: n } : {}), segments: [{ id: seg }] });
        if (!c.ok) fallas.push({ correo, error: c.mensaje });
      };
      const tareas = [...pide.filter((m) => ok.has(m)).map((m) => () => uno(m)),
        ...saca.filter((m) => !ok.has(m)).map((m) => async () => {
          const r = await resend('DELETE', `/contacts/${encodeURIComponent(m)}/segments/${seg}`);
          if (!r.ok) fallas.push({ correo: m, error: r.mensaje });
        })];
      for (let i = 0; i < tareas.length; i += 3) {
        const t0 = Date.now();
        await Promise.all(tareas.slice(i, i + 3).map((t) => t()));
        if (i + 3 < tareas.length) await espera(Math.max(0, 900 - (Date.now() - t0)));
      }
      return res.status(200).json({ ok: true, fallas });
    }

    if (b.accion === 'programar') {
      if (!editable) return mal('Este comunicado ya está programado o enviado. No se manda dos veces.');
      if (!com.prueba_at) return mal('Primero mándate la prueba y revísala.');
      const para = new Date(b.para);
      const falta = para.getTime() - Date.now();
      if (!(falta > 4 * 60000)) return mal('Elige una hora que sea al menos 5 minutos después de ahora.');
      if (falta > 30 * 86400000) return mal('Elige una fecha dentro de los próximos 30 días.');
      if (equipo) {
        const { van } = await listaEquipo(com, u.email);
        if (!van.length) return mal('La lista está vacía.');
        const t = await sbPatch(`${f}&estado=eq.borrador`, { estado: 'programando', ultimo_error: null });
        if (!t.length) return mal('Este comunicado ya se está programando.');
        let r;
        try {
          // Un solo pedido con todos: o entran todos o no entra ninguno.
          r = await resend('POST', '/emails/batch', van.map((x) => ({ from: p.from, to: [x.correo], reply_to: p.replyTo, subject: com.asunto, html: htmlMuestra(p, x.nombre, { video: com.video_url }), scheduled_at: para.toISOString() })));
        } catch (e) { r = null; }
        const ids = r && r.ok ? (r.j.data || []).map((x) => x.id).filter(Boolean) : [];
        if (!r || r.status >= 500 || (r.ok && ids.length !== van.length)) {
          await sbPatch(f, { estado: 'revisar', envio_ids: ids, ultimo_error: 'Resend no confirmó si quedaron programados todos.' });
          return mal('Resend no confirmó. Revisa en Resend, sección Emails, antes de intentarlo otra vez.');
        }
        if (!r.ok) { await sbPatch(f, { estado: 'borrador', ultimo_error: r.mensaje }); return mal(errorResend(r)); }
        await sbPatch(f, { estado: 'programado', envio_ids: ids, destinatarios: van.length, programado_para: para.toISOString(), programado_por: u.nombre, programado_at: new Date().toISOString() });
        await apuntar(com, van).catch(() => {});
        return res.status(200).json({ ok: true, destinatarios: van.length, no_cargados: [], bajas: 0 });
      }
      const seg = await segmentoDe(propio ? 'niveles' : com.grupo);
      const d = await comparar(com, seg);
      if (!d.van.length) return mal('La lista está vacía.');
      if (d.quitar.length) return mal(`En Resend sobran ${d.quitar.length} correos que no van en esta lista. Vuelve a pulsar Programar para corregirlo.`);
      if (d.agregar.length > Math.max(3, d.van.length * 0.05)) return mal(`Faltan ${d.agregar.length} correos por cargar. Vuelve a pulsar Programar.`);
      const total = d.van.length - d.agregar.length - d.bajas;
      // Candado contra doble envío: sólo una llamada logra pasar de borrador.
      const toma = await sbPatch(`${f}&estado=eq.borrador`, { estado: 'programando', segment_id: seg, ultimo_error: null });
      if (!toma.length) return mal('Este comunicado ya se está programando.');
      let r;
      try {
        r = await resend('POST', '/broadcasts', { segment_id: seg, from: p.from, reply_to: p.replyTo, subject: com.asunto, name: com.titulo, html: htmlDe(p, { video: com.video_url }), send: true, scheduled_at: para.toISOString() });
      } catch (e) { r = null; }
      if (!r || r.status >= 500 || (r.ok && !r.j.id)) {
        await sbPatch(f, { estado: 'revisar', ultimo_error: 'Resend no confirmó si quedó programado.' });
        return mal('Resend no confirmó. Revisa en Resend, sección Broadcasts, antes de intentarlo otra vez.');
      }
      if (!r.ok) {
        await sbPatch(f, { estado: 'borrador', ultimo_error: r.mensaje });
        return mal(errorResend(r));
      }
      await sbPatch(f, { estado: 'programado', broadcast_id: r.j.id, destinatarios: total, programado_para: para.toISOString(), programado_por: u.nombre, programado_at: new Date().toISOString() });
      const sin = new Set([...d.agregar, ...d.correosBaja]);
      await apuntar(com, d.van.filter((x) => !sin.has(x.correo))).catch(() => {});
      return res.status(200).json({ ok: true, destinatarios: total, no_cargados: d.agregar, bajas: d.bajas });
    }

    if (b.accion === 'resultados') {
      if (!['programado', 'enviado'].includes(com.estado) || new Date(com.programado_para) > new Date()) return mal('Este comunicado todavía no sale.');
      const r = await resultadosDe(com, u.email);
      return res.status(200).json({ ok: true, ...r, activos: await resultadosActivos(), destinatarios: com.destinatarios });
    }

    if (b.accion === 'estado') {
      if (equipo) {
        const ya = com.estado === 'programado' && new Date(com.programado_para) < new Date();
        if (ya) await sbPatch(f, { estado: 'enviado' });
        return res.status(200).json({ ok: true, estado: ya ? 'enviado' : com.estado });
      }
      if (!com.broadcast_id) return res.status(200).json({ ok: true, estado: com.estado });
      const r = await resend('GET', `/broadcasts/${com.broadcast_id}`);
      if (!r.ok) return mal(errorResend(r));
      if (r.j.status === 'sent' && com.estado === 'programado') await sbPatch(f, { estado: 'enviado' });
      return res.status(200).json({ ok: true, estado: r.j.status === 'sent' ? 'enviado' : com.estado, resend: r.j.status, enviado_at: r.j.sent_at || null });
    }

    if (equipo && b.accion === 'cancelar') {
      if (com.estado !== 'programado') return mal('No hay un envío programado que cancelar.');
      if (new Date(com.programado_para) - Date.now() < 60000) return mal('Ya empezó a enviarse. No se puede cancelar.');
      const quedan = []; let err = null;
      for (const id of com.envio_ids || []) {
        const r = await resend('POST', `/emails/${id}/cancel`);
        if (!r.ok) { quedan.push(id); err = r; }
        await espera(200);
      }
      if (quedan.length) {
        await sbPatch(f, { envio_ids: quedan, ultimo_error: `No se pudieron cancelar ${quedan.length}.` });
        return mal(`No se pudieron cancelar ${quedan.length} de ${(com.envio_ids || []).length} correos. Vuelve a intentarlo. ${errorResend(err)}`);
      }
      await sbPatch(f, { estado: 'borrador', envio_ids: null, programado_para: null, destinatarios: null, cancelado_por: u.nombre, cancelado_at: new Date().toISOString() });
      return res.status(200).json({ ok: true });
    }

    if (b.accion === 'cancelar') {
      if (com.estado !== 'programado' || !com.broadcast_id) return mal('No hay un envío programado que cancelar.');
      const e = await resend('GET', `/broadcasts/${com.broadcast_id}`);
      if (!e.ok) return mal(errorResend(e));
      if (e.j.status !== 'scheduled') return mal('Ya empezó a enviarse. No se puede cancelar desde aquí.');
      const r = await resend('DELETE', `/broadcasts/${com.broadcast_id}`);
      if (!r.ok) return mal(errorResend(r));
      await sbPatch(f, { estado: 'borrador', broadcast_id: null, programado_para: null, destinatarios: null, cancelado_por: u.nombre, cancelado_at: new Date().toISOString() });
      return res.status(200).json({ ok: true });
    }
    return mal('Acción no válida.', 400);
  } catch (e) {
    return mal(String((e && e.message) || e), 500);
  }
}
