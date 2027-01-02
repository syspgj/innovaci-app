// api/ventas-calendario-sync.js
//
// Corre una vez al día (Vercel Cron). Revisa las ventas de timbres y
// pólizas registradas en fact_ingresos y, para cada una que todavía no
// tenga su recordatorio programado, calcula la fecha de vencimiento
// estimada (venta + 12 meses) y la fecha de aviso (vencimiento - N días),
// y la deja anotada en ventas_calendario_recordatorios.
//
// Cuando la fecha de aviso de un recordatorio pendiente ya llegó (hoy o
// antes), crea el evento en el calendario compartido de Ventas vía la API
// de Google Calendar (autenticado como cuenta de servicio) y marca el
// recordatorio como 'creado'.
//
// Variables de entorno requeridas (Vercel → Project Settings → Environment
// Variables):
//   SUPABASE_URL
//   SUPABASE_SERVICE_ROLE_KEY
//   GOOGLE_CALENDAR_SERVICE_ACCOUNT_EMAIL   (de la cuenta de servicio)
//   GOOGLE_CALENDAR_SERVICE_ACCOUNT_KEY     (private_key del JSON, con \n literales está bien, se reemplazan abajo)
//   VENTAS_GOOGLE_CALENDAR_ID               (el calendario de la cuenta de Gmail de ventas, compartido con la cuenta de servicio;
//                                            nombre distinto de GOOGLE_CALENDAR_ID porque ese ya existía para otra integración)
//   VENTAS_CALENDARIO_CRON_SECRET           (cadena inventada, igual patrón que TELEGRAM_WEBHOOK_SECRET; protege el endpoint)

import crypto from 'crypto';

export const config = { maxDuration: 60 };

// Jp, 2027-01-02: máximo de eventos por corrida, para no inundar el calendario
// de Ventas el primer día. Lo que no cabe sale al día siguiente.
const MAX_EVENTOS_POR_DIA = 15;

// ─── Config: qué rubros disparan cada tipo de recordatorio ─────────────────
// Jp, 2026-10-29 — se agregan Resguardo y Círculo Innovaci como tipos
// propios (antes "POLIZA RESGUARDO" caía en el bucket genérico de
// "poliza", y "CIRCULO INNOVACI" no generaba ningún recordatorio).
// Confirmado contra fact_ingresos.rubro (valores reales, no supuestos):
// existen tanto "POLIZA RESGUARDO" (8 facturas) como la variante suelta
// "RESGUARDO" (1 factura) — se incluyen las dos en el tipo nuevo. Para
// Círculo Innovaci el rubro real es "CIRCULO INNOVACI" (70 facturas).
// Mismo supuesto de 12 meses de vigencia que ya se usaba para
// timbres/pólizas (Jp: "más adelante lo sofisticamos" si la vigencia real
// de Resguardo o Círculo llega a ser distinta).
const CONFIG_RECORDATORIOS = {
  timbres: {
    rubros: ['TIMBRES'],
    meses_vigencia: 12,
    dias_anticipacion: 15,
    etiqueta: 'Renovación de timbres',
    emoji: '📠',
  },
  poliza: {
    rubros: ['POLIZA', 'POLIZA ASPEL', 'POLIZA TOTAL O ALIADO'],
    meses_vigencia: 12,
    dias_anticipacion: 15,
    etiqueta: 'Renovación de póliza',
    emoji: '🛡️',
  },
  resguardo: {
    rubros: ['POLIZA RESGUARDO', 'RESGUARDO'],
    meses_vigencia: 12,
    dias_anticipacion: 15,
    etiqueta: 'Renovación de Resguardo',
    emoji: '💾',
  },
  circulo: {
    rubros: ['CIRCULO INNOVACI'],
    meses_vigencia: 12,
    dias_anticipacion: 15,
    etiqueta: 'Renovación de membresía Círculo Innovaci',
    emoji: '🌐',
  },
};

const normal = (t) => String(t || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toUpperCase().replace(/[^A-Z0-9]+/g, ' ').trim();

// Nombre que encabeza el evento. Si quien vendió ya no está en el equipo, usa al
// vendedor asignado en Cartera; si tampoco hay, lo dice para que Jp lo reparta
// (nunca se asigna solo).
function nombreVendedor(v, asignadoId, usuarios) {
  const n = normal(v);
  const vivo = n && usuarios.find((u) => u.activo && normal(u.nombre).split(' ')[0] === n.split(' ')[0]);
  if (vivo) return vivo.nombre;
  const asignado = asignadoId && usuarios.find((u) => u.activo && u.id === asignadoId);
  if (asignado) return asignado.nombre;
  return n ? `Sin vendedor (antes ${v})` : 'Sin vendedor';
}

// De todas las ventas de un tipo deja solo la más reciente de cada cliente. Un
// mismo cliente puede venir unas veces ligado a Cartera y otras solo con el
// nombre, así que basta con que coincida cualquiera de los dos.
function ventasVigentesDe(ventas) {
  const vistos = new Set(), out = [];
  const orden = ventas.filter((v) => v.fecha).sort((a, b) => (a.fecha < b.fecha ? 1 : a.fecha > b.fecha ? -1 : 0));
  for (const v of orden) {
    const llaves = [v.cliente_cartera_id && 'id:' + v.cliente_cartera_id, normal(v.cliente) && 'n:' + normal(v.cliente)].filter(Boolean);
    if (!llaves.length) continue;
    const superada = llaves.some((k) => vistos.has(k));
    llaves.forEach((k) => vistos.add(k));
    if (!superada && !/\bMENSUAL\b/i.test(v.concepto || '')) out.push(v);
  }
  return out;
}

function sumarMeses(fechaISO, meses) {
  const d = new Date(fechaISO + 'T00:00:00Z');
  d.setUTCMonth(d.getUTCMonth() + meses);
  return d.toISOString().slice(0, 10);
}

function restarDias(fechaISO, dias) {
  const d = new Date(fechaISO + 'T00:00:00Z');
  d.setUTCDate(d.getUTCDate() - dias);
  return d.toISOString().slice(0, 10);
}

function sumarUnDia(fechaISO) {
  const d = new Date(fechaISO + 'T00:00:00Z');
  d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString().slice(0, 10);
}

function fmtMoneda(n) {
  const num = Number(n || 0);
  return num.toLocaleString('es-MX', { style: 'currency', currency: 'MXN', minimumFractionDigits: 2 });
}

function fmtFechaLarga(fechaISO) {
  const d = new Date(fechaISO + 'T00:00:00Z');
  return d.toLocaleDateString('es-MX', { year: 'numeric', month: 'long', day: 'numeric', timeZone: 'UTC' });
}

// ─── Autenticación con Google (cuenta de servicio, sin librerías externas) ──
async function obtenerAccessTokenGoogle() {
  const email = process.env.GOOGLE_CALENDAR_SERVICE_ACCOUNT_EMAIL;
  const keyRaw = process.env.GOOGLE_CALENDAR_SERVICE_ACCOUNT_KEY || '';
  const privateKey = keyRaw.replace(/\\n/g, '\n');
  if (!email || !privateKey) throw new Error('Faltan GOOGLE_CALENDAR_SERVICE_ACCOUNT_EMAIL/KEY en las variables de entorno.');

  const now = Math.floor(Date.now() / 1000);
  const header = { alg: 'RS256', typ: 'JWT' };
  const claim = {
    iss: email,
    scope: 'https://www.googleapis.com/auth/calendar.events',
    aud: 'https://oauth2.googleapis.com/token',
    exp: now + 3600,
    iat: now,
  };
  const b64url = (obj) => Buffer.from(JSON.stringify(obj)).toString('base64url');
  const unsigned = `${b64url(header)}.${b64url(claim)}`;
  const signer = crypto.createSign('RSA-SHA256');
  signer.update(unsigned);
  signer.end();
  const signature = signer.sign(privateKey).toString('base64url');
  const jwt = `${unsigned}.${signature}`;

  const resp = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion: jwt,
    }),
  });
  const data = await resp.json();
  if (!resp.ok) throw new Error('No se pudo autenticar con Google Calendar: ' + JSON.stringify(data));
  return data.access_token;
}

async function crearEventoCalendar(accessToken, calendarId, evento) {
  const resp = await fetch(
    `https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(calendarId)}/events`,
    {
      method: 'POST',
      headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(evento),
    }
  );
  const data = await resp.json();
  // El id del evento sale del recordatorio: si ya existía, no se duplica.
  if (resp.status === 409) return { id: evento.id };
  if (!resp.ok) throw new Error('Error creando evento en Calendar: ' + JSON.stringify(data));
  return data;
}

// ─── Supabase (REST directo, sin SDK, con la service role key) ─────────────
const SB_URL = process.env.SUPABASE_URL;
const SB_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;

async function sb(path, options = {}) {
  const resp = await fetch(`${SB_URL}/rest/v1/${path}`, {
    ...options,
    headers: {
      apikey: SB_KEY,
      Authorization: `Bearer ${SB_KEY}`,
      'Content-Type': 'application/json',
      Prefer: options.prefer || 'return=representation',
      ...(options.headers || {}),
    },
  });
  if (!resp.ok) {
    const text = await resp.text();
    throw new Error(`Supabase ${path} → ${resp.status}: ${text}`);
  }
  // Jp, 2027-01-02 — ESTE era el error: con "return=minimal" Supabase contesta
  // vacío y resp.json() tronaba. Cada día se guardaba UN recordatorio, se caía
  // y nunca llegaba a crear eventos en el calendario.
  const texto = await resp.text();
  return texto ? JSON.parse(texto) : null;
}

export default async function handler(req, res) {
  // Protección simple del endpoint (igual patrón que TELEGRAM_WEBHOOK_SECRET)
  //
  // Jp, 2026-10-29 — bug encontrado al auditar este mismo patrón en otros
  // 4 crons (sync-crm-accounts/oportunidades/proyectos,
  // ventas-calendario-sync): Vercel Cron manda su propio header
  // "authorization: Bearer <CRON_SECRET>" en cada corrida programada, pero
  // este endpoint solo aceptaba "x-cron-secret" o "?secret=" (los que se
  // usan al probar a mano) — así que CADA corrida automática fallaba con
  // 401 en silencio desde que se creó (2026-10-02). Confirmado: la tabla
  // ventas_calendario_recordatorios tiene 0 filas pese a estar programado
  // diario desde esa fecha — nunca se sembraron ni las ~186 filas
  // iniciales. Se acepta ahora también el header authorization contra
  // VENTAS_CALENDARIO_CRON_SECRET o contra CRON_SECRET (no se sabe cuál de
  // los dos manda Vercel en esta cuenta sin ver los valores reales).
  const secretEsperado = process.env.VENTAS_CALENDARIO_CRON_SECRET;
  const secretRecibido = req.headers['x-cron-secret'] || req.query?.secret;
  const authHeader = req.headers['authorization'];
  const autorizadoPorHeader =
    (secretEsperado && authHeader === `Bearer ${secretEsperado}`) ||
    (process.env.CRON_SECRET && authHeader === `Bearer ${process.env.CRON_SECRET}`);
  if (secretEsperado && secretRecibido !== secretEsperado && !autorizadoPorHeader) {
    res.status(401).json({ error: 'No autorizado' });
    return;
  }

  const resultado = { detectadas: 0, nuevas: 0, superados: 0, eventos_creados: 0, en_espera: 0, errores: [] };

  try {
    const hoyISO = new Date().toISOString().slice(0, 10);

    for (const [tipo, cfg] of Object.entries(CONFIG_RECORDATORIOS)) {
      // 1) Detectar ventas nuevas de este tipo que aún no tienen fila en ventas_calendario_recordatorios
      const rubrosFiltro = cfg.rubros.map((r) => `"${r}"`).join(',');
      const ventas = (await sb(
        `fact_ingresos?select=id,fecha,cliente,cliente_cartera_id,vendedor,rubro,total,concepto,estatus&historico=is.false&rubro=in.(${encodeURIComponent(rubrosFiltro)})&order=fecha.desc`
      )).filter((v) => v.estatus !== 'CANCELADA');
      resultado.detectadas += ventas.length;

      // Solo interesa la compra más reciente de cada cliente: las anteriores ya
      // fueron superadas por esa renovación.
      const ventasVigentes = ventasVigentesDe(ventas);
      const idsVigentes = new Set(ventasVigentes.map((v) => v.id));

      const yaRegistradas = await sb(
        `ventas_calendario_recordatorios?select=id,fact_ingreso_id,estado&origen_tipo=eq.${tipo}`
      );
      const idsRegistrados = new Set(yaRegistradas.map((r) => r.fact_ingreso_id));

      // El cliente ya renovó (o se canceló la factura): su aviso viejo ya no sale.
      const superados = yaRegistradas.filter((r) => ['pendiente', 'error'].includes(r.estado) && !idsVigentes.has(r.fact_ingreso_id));
      if (superados.length) {
        await sb(`ventas_calendario_recordatorios?id=in.(${superados.map((r) => r.id).join(',')})`, {
          method: 'PATCH',
          prefer: 'return=minimal',
          body: JSON.stringify({ estado: 'superado', actualizado_en: new Date().toISOString() }),
        });
        resultado.superados += superados.length;
      }

      const nuevas = ventasVigentes.filter((v) => !idsRegistrados.has(v.id)).map((v) => {
        const fechaVencimiento = sumarMeses(v.fecha, cfg.meses_vigencia);
        return {
          origen_tipo: tipo,
          fact_ingreso_id: v.id,
          cliente: v.cliente,
          cliente_cartera_id: v.cliente_cartera_id,
          vendedor: v.vendedor,
          rubro: v.rubro,
          monto: v.total,
          fecha_venta: v.fecha,
          fecha_vencimiento_estimada: fechaVencimiento,
          fecha_recordatorio: restarDias(fechaVencimiento, cfg.dias_anticipacion),
          dias_anticipacion: cfg.dias_anticipacion,
        };
      });
      if (nuevas.length) {
        await sb('ventas_calendario_recordatorios?on_conflict=fact_ingreso_id', {
          method: 'POST',
          prefer: 'return=minimal,resolution=ignore-duplicates',
          body: JSON.stringify(nuevas),
        });
        resultado.nuevas += nuevas.length;
      }
    }

    // 2) Crear en Calendar los recordatorios pendientes cuya fecha ya llegó
    // (los que fallaron antes se reintentan).
    const porSalir = await sb(
      `ventas_calendario_recordatorios?select=*&estado=in.(pendiente,error)&fecha_recordatorio=lte.${hoyISO}&order=fecha_vencimiento_estimada.asc,id.asc`
    );
    const pendientes = porSalir.slice(0, MAX_EVENTOS_POR_DIA);
    resultado.en_espera = porSalir.length - pendientes.length;

    if (pendientes.length > 0) {
      const accessToken = await obtenerAccessTokenGoogle();
      const calendarId = process.env.VENTAS_GOOGLE_CALENDAR_ID;
      if (!calendarId) throw new Error('Falta VENTAS_GOOGLE_CALENDAR_ID en las variables de entorno.');

      const usuarios = await sb('usuarios?select=id,nombre,activo&rol=in.(vendedor,telemarketing,director)');
      const idsCartera = [...new Set(pendientes.map((r) => r.cliente_cartera_id).filter(Boolean))];
      const cuentas = idsCartera.length ? await sb(`clientes_cartera?select=id,vendedor_asignado&id=in.(${idsCartera.join(',')})`) : [];
      const asignado = Object.fromEntries(cuentas.map((c) => [c.id, c.vendedor_asignado]));

      for (const rec of pendientes) {
        const cfg = CONFIG_RECORDATORIOS[rec.origen_tipo];
        // Jp, 2026-10-29 — confirmó la nomenclatura: primero el vendedor
        // (para saber de un vistazo de quién es la cuenta), luego el
        // motivo del recordatorio, luego el cliente. Ya estaba así desde
        // que se construyó — se deja igual, solo se documenta.
        const vendedorNombre = nombreVendedor(rec.vendedor, asignado[rec.cliente_cartera_id], usuarios);
        const titulo = `${cfg?.emoji || '📞'} ${vendedorNombre} — ${cfg?.etiqueta || 'Renovación'}: ${rec.cliente || 'cliente'}`;
        const descripcion = [
          `Cliente: ${rec.cliente || '—'}`,
          `Vendedor: ${vendedorNombre}`,
          `Venta original: ${fmtFechaLarga(rec.fecha_venta)} (${fmtMoneda(rec.monto)}, rubro ${rec.rubro})`,
          `Vencimiento estimado: ${fmtFechaLarga(rec.fecha_vencimiento_estimada)}`,
          '',
          'Generado automáticamente por Innovaci OS — da seguimiento con el cliente para la renovación.',
        ].join('\n');

        try {
          // Si el aviso va atrasado, el evento se pone HOY (en una fecha pasada nadie lo vería).
          const dia = rec.fecha_recordatorio < hoyISO ? hoyISO : rec.fecha_recordatorio;
          const evento = await crearEventoCalendar(accessToken, calendarId, {
            id: String(rec.id).replace(/-/g, ''),
            summary: titulo,
            description: descripcion,
            start: { date: dia },
            end: { date: sumarUnDia(dia) },
            // Jp, 2026-10-29 — pidió "recordatorios o alertas de
            // recordatorios": antes se usaba useDefault:true, que depende
            // de la configuración personal de notificaciones de cada
            // quien tenga abierto el calendario compartido (podía no
            // avisar nada si alguien las tiene apagadas). Ahora se fuerzan
            // explícitas en el evento mismo — popup y correo el mismo día
            // que aparece el evento (que ya es 15 días antes del
            // vencimiento) — así el aviso llega sí o sí, sin depender de
            // la configuración de nadie.
            reminders: {
              useDefault: false,
              overrides: [
                { method: 'popup', minutes: 0 },
                { method: 'email', minutes: 0 },
              ],
            },
          });
          await sb(`ventas_calendario_recordatorios?id=eq.${rec.id}`, {
            method: 'PATCH',
            prefer: 'return=minimal',
            body: JSON.stringify({
              estado: 'creado',
              error_detalle: null,
              google_event_id: evento.id,
              actualizado_en: new Date().toISOString(),
            }),
          });
          resultado.eventos_creados++;
        } catch (e) {
          await sb(`ventas_calendario_recordatorios?id=eq.${rec.id}`, {
            method: 'PATCH',
            prefer: 'return=minimal',
            body: JSON.stringify({
              estado: 'error',
              error_detalle: String(e.message || e).slice(0, 500),
              actualizado_en: new Date().toISOString(),
            }),
          });
          resultado.errores.push({ id: rec.id, error: String(e.message || e) });
        }
      }
    }

    console.log('ventas-calendario-sync', JSON.stringify(resultado));
    res.status(200).json({ ok: true, ...resultado });
  } catch (e) {
    console.error('ventas-calendario-sync FALLÓ:', e.message || e);
    res.status(500).json({ ok: false, error: String(e.message || e), ...resultado });
  }
}
