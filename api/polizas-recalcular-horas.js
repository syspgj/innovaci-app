// api/polizas-recalcular-horas.js
//
// Jp, 2026-12-15: recalcula las horas realmente consumidas de cada póliza a partir
// de los tickets que soporte levanta en 123FormBuilder (tabla servicios_historicos),
// sin depender de que Operaciones capture nada en la app.
//
// Llave de cruce: clientes_polizas.numero_proyecto_crm <-> servicios_historicos.poliza_numero,
// comparando SOLO LOS DÍGITOS (el número viene como "2563" o como "POL2563" según quién
// lo haya capturado). Se cuentan los tickets cuya fecha_realizado cae dentro del periodo
// de la póliza (fecha_inicio..fecha_vencimiento).
//
// Escribe en clientes_polizas (NO toca horas_consumidas, que es la captura manual):
//   horas_consumidas_calc  — suma de minutos_remoto (lo cobrado al banco de horas)
//   horas_conectadas_calc  — suma de (hora_fin - hora_inicio), el tiempo real de conexión
//   horas_declaradas_crm   — saldo que soporte declaró en el último ticket
//   horas_calc_tickets     — cuántos tickets se contaron
//   horas_calc_at          — cuándo se calculó
//   horas_calc_alerta      — OK / REVISAR / SIN DATO CRM / SIN HORAS CONTRATADAS
//
// REVISAR = lo que el cálculo dice que queda difiere en más de 30 min de lo que
// soporte declaró. Esos son los casos que Mesa de Control debe auditar.
//
// Toda la lógica vive en la función de Postgres polizas_recalcular_horas(uuid),
// así no hay que traerse 9,000 tickets al runtime.
//
// Protección: ?key=<CRON_SECRET> / Authorization: Bearer <CRON_SECRET> (cron),
//   o sesión de staff (director / mesa_control / gerente_operaciones / administracion).
// Parámetros: ?poliza=<uuid> recalcula una sola; sin parámetro, todas.
// Variables Vercel: SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, CRON_SECRET.
// NUNCA devuelve ni imprime claves.

const SURL = process.env.SUPABASE_URL || 'https://ydwouspzneacxfixlmmv.supabase.co';
const SKEY = process.env.SUPABASE_SERVICE_ROLE_KEY;
const SECRET = process.env.CRON_SECRET || process.env.SYNC_SECRET;
const ROLES_OK = ['director', 'mesa_control', 'gerente_operaciones', 'administracion'];

async function sbGet(path) {
  const r = await fetch(`${SURL}/rest/v1/${path}`, { headers: { apikey: SKEY, Authorization: `Bearer ${SKEY}` } });
  if (!r.ok) throw new Error(`Supabase GET ${path} -> ${r.status}: ${(await r.text()).slice(0, 300)}`);
  return r.json();
}

async function sbRpc(fn, args) {
  const r = await fetch(`${SURL}/rest/v1/rpc/${fn}`, {
    method: 'POST',
    headers: { apikey: SKEY, Authorization: `Bearer ${SKEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(args || {}),
  });
  if (!r.ok) throw new Error(`Supabase RPC ${fn} -> ${r.status}: ${(await r.text()).slice(0, 300)}`);
  return r.json();
}

export default async function handler(req, res) {
  try {
    if (!SKEY) return res.status(200).json({ ok: false, error: 'Falta SUPABASE_SERVICE_ROLE_KEY' });

    const bearer = (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
    const key = (req.query && req.query.key) || bearer;
    let autorizado = !!SECRET && key === SECRET;
    if (!autorizado && bearer) {
      try {
        const ur = await fetch(`${SURL}/auth/v1/user`, { headers: { Authorization: `Bearer ${bearer}`, apikey: SKEY } });
        if (ur.ok) {
          const u = await ur.json();
          const rows = await sbGet(`usuarios?id=eq.${u.id}&select=rol`);
          if (ROLES_OK.includes(rows[0]?.rol)) autorizado = true;
        }
      } catch (_) {}
    }
    if (!autorizado) return res.status(401).json({ ok: false, error: 'No autorizado' });

    const unaPoliza = (req.query && req.query.poliza) || null;
    const out = await sbRpc('polizas_recalcular_horas', { p_poliza_id: unaPoliza });
    const fila = Array.isArray(out) ? out[0] : out;

    // Resumen útil para el cron y para el botón manual.
    let resumen = null;
    if (!unaPoliza) {
      try {
        const hoy = new Date().toISOString().slice(0, 10);
        const vig = await sbGet(
          `clientes_polizas?select=horas_totales,horas_consumidas_calc,horas_calc_alerta` +
          `&horas_calc_at=not.is.null&fecha_vencimiento=gte.${hoy}&limit=2000`
        );
        let pasadas = 0, horasRegaladas = 0, revisar = 0;
        for (const p of vig) {
          if (p.horas_calc_alerta === 'REVISAR') revisar++;
          const tot = Number(p.horas_totales || 0), usa = Number(p.horas_consumidas_calc || 0);
          if (tot > 0 && usa > tot) { pasadas++; horasRegaladas += (usa - tot); }
        }
        resumen = {
          vigentes_con_calculo: vig.length,
          pasadas_del_banco: pasadas,
          horas_fuera_de_banco: Math.round(horasRegaladas * 100) / 100,
          vigentes_a_revisar: revisar,
        };
      } catch (_) {}
    }

    return res.status(200).json({
      ok: true,
      polizas_actualizadas: fila?.polizas ?? 0,
      con_alerta_revisar: fila?.con_alerta ?? 0,
      resumen,
    });
  } catch (e) {
    return res.status(200).json({ ok: false, error: String(e?.message || e) });
  }
}
