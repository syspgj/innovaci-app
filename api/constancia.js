// api/constancia.js
//
// Liga propia para descargar una constancia (Jp, 2026-12-29):
//   https://os.innovaci.com.mx/constancia/<FOLIO>
// Abre el PDF directo, sin paginas de terceros y sin vencimiento. Antes se
// mandaba una liga de Supabase de 7 dias y Capacitacion la acortaba en TinyURL.
// El folio trae 5 letras al azar, asi que no se puede adivinar el de otra persona.
const SURL = 'https://ydwouspzneacxfixlmmv.supabase.co';
const SKEY = process.env.SUPABASE_SERVICE_ROLE_KEY;

function aviso(res, codigo, titulo, texto) {
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  return res.status(codigo).send(`<!doctype html><html lang="es"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>${titulo}</title></head>
<body style="margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#03202C;color:#fff;font-family:Montserrat,'Segoe UI',Arial,sans-serif;text-align:center;padding:24px;box-sizing:border-box">
<div><h1 style="font-size:26px;margin:0 0 12px">${titulo}</h1><p style="font-size:16px;line-height:1.6;color:#9ADCF8;margin:0">${texto}</p></div></body></html>`);
}
const AYUDA = 'Escríbenos a <a style="color:#fff" href="mailto:capacitacion@innovaci.com.mx">capacitacion@innovaci.com.mx</a> y te ayudamos.';

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Robots-Tag', 'noindex');
  try {
    const folio = String((req.query && req.query.folio) || '').trim().toUpperCase();
    if (!/^[A-Z0-9][A-Z0-9_.+-]{5,79}$/.test(folio)) return aviso(res, 404, 'No encontramos esa constancia', AYUDA);
    const H = { apikey: SKEY, Authorization: `Bearer ${SKEY}` };
    const r = await fetch(`${SURL}/rest/v1/academia_constancias?folio=eq.${encodeURIComponent(folio)}&select=folio,pdf_path,estatus&limit=1`, { headers: H });
    if (!r.ok) throw new Error('consulta ' + r.status);
    const [c] = await r.json();
    if (!c || !c.pdf_path) return aviso(res, 404, 'No encontramos esa constancia', AYUDA);
    if (c.estatus !== 'vigente') return aviso(res, 410, 'Esta constancia ya no está vigente', AYUDA);
    const p = await fetch(`${SURL}/storage/v1/object/constancias-pdf/${encodeURIComponent(c.pdf_path)}`, { headers: H });
    if (!p.ok) throw new Error('pdf ' + p.status);
    const pdf = Buffer.from(await p.arrayBuffer());
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `inline; filename="Constancia ${c.folio}.pdf"`);
    return res.status(200).send(pdf);
  } catch (e) {
    console.error('constancia', e && e.message);
    return aviso(res, 500, 'No se pudo abrir tu constancia', 'Intenta otra vez en unos minutos. ' + AYUDA);
  }
}
