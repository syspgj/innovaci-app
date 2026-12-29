// api/rh-encuesta-abrir.js
//
// Liga del correo de la encuesta del equipo (Jp, 2026-12-29). Hasta la hora de
// cierre manda a la encuesta en Typeform; después enseña que ya cerró. Existe
// porque el plan de Typeform no permite programar el cierre.
//
// GET ?e=<id de nomina_empleados>. No consulta ni muestra datos de nadie: el id
// solo se pasa a la encuesta, igual que antes en la liga directa.
// Variables opcionales: RH_ENCUESTA_URL, RH_ENCUESTA_CIERRE_ISO.

const FORM_URL = String(process.env.RH_ENCUESTA_URL || 'https://grupoinnovaci.typeform.com/to/Tc6WdF2J').replace(/\/+$/, '');
const CIERRE = new Date(process.env.RH_ENCUESTA_CIERRE_ISO || '2027-01-04T14:00:00-06:00').getTime();

export default function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  if (Date.now() < CIERRE) {
    const e = String((req.query && req.query.e) || '');
    const id = /^[0-9a-f-]{36}$/i.test(e) ? `?empleado=${e}` : '';
    res.setHeader('Location', FORM_URL + id);
    return res.status(302).end();
  }
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  return res.status(200).send(`<!doctype html><html lang="es"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Encuesta cerrada</title></head>
<body style="margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#03202C;color:#fff;font-family:Montserrat,'Segoe UI',Arial,sans-serif;text-align:center;padding:24px;box-sizing:border-box">
<div><h1 style="font-size:26px;margin:0 0 12px">La encuesta ya cerró</h1><p style="font-size:16px;line-height:1.6;color:#9ADCF8;margin:0">Cerró el lunes 4 de enero a las 2:00 de la tarde.<br>Si no alcanzaste a contestarla, dile a Josué.</p></div></body></html>`);
}
