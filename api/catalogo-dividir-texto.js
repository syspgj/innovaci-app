// api/catalogo-dividir-texto.js
//
// Toma el texto "crudo" de la descripción de un producto (normalmente el que
// viene de Shopify, que es un solo bloque) y lo divide, con IA, en los campos
// estructurados del catálogo interno: descripción comercial, qué incluye y
// requisitos del cliente. Es una sugerencia: Dirección revisa y edita antes de
// guardar.
//
// Entrada (POST JSON): { texto }
// Salida: { ok:true, datos:{ descripcion_comercial, incluye, requisitos } }
//
// No requiere variables nuevas (ANTHROPIC_API_KEY, SUPABASE_URL y
// SUPABASE_SERVICE_ROLE_KEY ya existen). Opcional: ANTHROPIC_MODEL.

const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_SERVICE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;
const ANTHROPIC_API_KEY = process.env.ANTHROPIC_API_KEY;
const MODELO = process.env.ANTHROPIC_MODEL || 'claude-sonnet-4-5';

export const config = { api: { bodyParser: { sizeLimit: '2mb' } } };

async function sesionValida(req) {
  const auth = req.headers.authorization || '';
  const token = auth.startsWith('Bearer ') ? auth.slice(7) : '';
  if (!token) return false;
  const r = await fetch(`${SUPABASE_URL}/auth/v1/user`, {
    headers: { Authorization: `Bearer ${token}`, apikey: SUPABASE_SERVICE_KEY },
  });
  return r.ok;
}

const PROMPT = `Eres asistente de catálogo de una empresa mexicana de software Aspel/Siigo y capacitación.
Abajo viene el texto de la descripción de UN producto o servicio (normalmente un solo bloque, como el de una tienda Shopify, a veces con HTML o emojis).
Divídelo en tres campos para el catálogo interno. Responde SOLO con un objeto JSON, sin markdown ni texto adicional:
{"descripcion_comercial":"resumen comercial breve del producto, 1 a 3 frases, o null","incluye":"lo que incluye el producto/servicio, un punto por línea empezando con '- ', o null","requisitos":"lo que el cliente debe tener listo o cumplir, un punto por línea con '- ', o null"}
Reglas: quita etiquetas HTML y emojis decorativos; no inventes nada (si un campo no está en el texto, pon null); conserva las palabras del texto original lo más posible; no incluyas precios ni llamados a la acción de venta en "incluye".

TEXTO:
`;

export default async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ ok: false, error: 'Método no permitido' });
  try {
    if (!(await sesionValida(req))) return res.status(401).json({ ok: false, error: 'Sesión no válida' });
    const texto = String((req.body && req.body.texto) || '').trim();
    if (!texto) return res.status(400).json({ ok: false, error: 'Falta el texto' });
    if (!ANTHROPIC_API_KEY) return res.status(500).json({ ok: false, error: 'Falta ANTHROPIC_API_KEY' });

    const r = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-api-key': ANTHROPIC_API_KEY,
        'anthropic-version': '2023-06-01',
      },
      body: JSON.stringify({
        model: MODELO,
        max_tokens: 1500,
        messages: [{ role: 'user', content: [{ type: 'text', text: PROMPT + texto.slice(0, 12000) }] }],
      }),
    });
    const j = await r.json();
    if (!r.ok) return res.status(502).json({ ok: false, error: j?.error?.message || 'Error al llamar a Claude' });

    const salida = (j.content || []).map((c) => c.text || '').join('').trim();
    const limpio = salida.replace(/^```(?:json)?/i, '').replace(/```$/, '').trim();
    let d;
    try {
      d = JSON.parse(limpio);
    } catch (e) {
      return res.status(502).json({ ok: false, error: 'No pude interpretar la división del texto' });
    }
    const limpiar = (v, n) => (v == null ? null : String(v).trim().slice(0, n) || null);
    return res.status(200).json({
      ok: true,
      datos: {
        descripcion_comercial: limpiar(d.descripcion_comercial, 1000),
        incluye: limpiar(d.incluye, 2000),
        requisitos: limpiar(d.requisitos, 2000),
      },
    });
  } catch (e) {
    return res.status(500).json({ ok: false, error: String(e?.message || e) });
  }
}
