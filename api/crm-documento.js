// api/crm-documento.js
//
// Jp, 2026-10-13/14 — feature de documentos adjuntos ("que estos documentos
// queden integrados en la aplicación, pero que se repliquen en CRM").
//
// *** Corrección 2026-10-14, tras la primera prueba en vivo de Jp: ***
//   a) El create de Documents fallaba con "ACCESS_DENIED / Permission to
//      perform the operation is denied for id" — causa: faltaba el campo
//      assigned_user_id (Vtiger lo exige para casi cualquier create, igual
//      que ya se sabía por crm-crear-oportunidad.js). Corregido abajo,
//      mismo patrón: usuarios.crm_user_id del vendedor, o el usuario
//      "Analisis" (19x27) de respaldo si no está ligado.
//   b) Jp aclaró que el documento NO debe colgar de forma general de la
//      Cuenta/Oportunidad — debe quedar ligado al comentario ESPECÍFICO de
//      la bitácora con el que se sube (así se ve en el CRM: cada comentario
//      trae su propio archivo, como en la captura que mandó de la
//      Oportunidad de Jordi Enrique Ramos Rivera). Por eso este endpoint
//      ahora acepta un `crm_comentario_id` (el id de ModComments que ya se
//      creó al sincronizar esa actividad — ver api/crm-comentarios.js y
//      api/crm-agregar-comentario.js, los dos ya regresan ese id) y, si
//      viene, relaciona el Document a ESE comentario en vez de a la
//      Cuenta/Oportunidad completa.
//
// Flujo (ver index.html, función compartida subirDocumentoAdjunto):
//   1) El navegador sube el archivo directo a Supabase Storage (bucket
//      "crm-documentos") y guarda una fila en crm_documentos con
//      crm_sync_estatus='pendiente'.
//   2) Se sincroniza primero el comentario de la actividad al CRM (ya
//      existente) y se obtiene su id.
//   3) El navegador llama a este endpoint con el id de la fila de
//      crm_documentos Y el id del comentario. Este endpoint genera una URL
//      firmada de larga duración hacia el archivo en Storage, crea un
//      registro en el módulo "Documents" de Vtiger como "External URL"
//      apuntando a esa URL, y lo relaciona al comentario (o, si no hay
//      comentario, de respaldo a la Cuenta/Oportunidad — compatibilidad).
//
// POST { crm_documento_id (uuid de la fila en crm_documentos), crm_comentario_id?, vendedor_usuario_id? }
//   -> genera la URL firmada, crea el Document en Vtiger, lo relaciona,
//      actualiza crm_documentos.crm_sync_estatus/crm_documento_id/crm_comentario_id/crm_sync_error.
//
// Variables de entorno: las mismas que api/crm-comentarios.js —
// VTIGER_BASE_URL, VTIGER_USER, VTIGER_ACCESS_KEY, SUPABASE_URL,
// SUPABASE_SERVICE_ROLE_KEY.

const VTIGER_USUARIO_RESPALDO = '19x27'; // Analisis — mismo respaldo que los demás endpoints de Fase 3/4.

import crypto from 'node:crypto';

const VTIGER_BASE_URL = process.env.VTIGER_BASE_URL;
const VTIGER_USER = process.env.VTIGER_USER;
const VTIGER_ACCESS_KEY = process.env.VTIGER_ACCESS_KEY;
const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;

function md5(str) {
  return crypto.createHash('md5').update(str).digest('hex');
}

// Jp, 2026-12-04: el challenge de Vtiger es de un solo uso y vida corta; cuando
// se piden dos cosas casi al mismo tiempo (comentario + XML + PDF de una factura)
// uno de los logins choca y Vtiger responde INVALID_USER_CREDENTIALS aunque la
// contraseña sea correcta. Se reintenta con una pausa antes de darlo por perdido.
function vtDormir(ms) { return new Promise((r) => setTimeout(r, ms)); }
async function vtigerLoginConReintento(fn, intentos = 3) {
  let ultimo;
  for (let i = 0; i < intentos; i++) {
    try { return await fn(); }
    catch (e) {
      ultimo = e;
      const msg = String(e && e.message || e);
      if (!/INVALID_USER_CREDENTIALS|getchallenge|fetch failed|ECONNRESET|ETIMEDOUT/i.test(msg)) throw e;
      if (i < intentos - 1) await vtDormir(400 * Math.pow(3, i));
    }
  }
  throw ultimo;
}
async function vtigerLoginRaw() {
  const challengeUrl = `${VTIGER_BASE_URL}/webservice.php?operation=getchallenge&username=${encodeURIComponent(VTIGER_USER)}`;
  const challengeJson = await fetch(challengeUrl).then((r) => r.json());
  if (!challengeJson.success) throw new Error('getchallenge falló: ' + JSON.stringify(challengeJson));
  const token = challengeJson.result.token;
  const accessKeyHash = md5(token + VTIGER_ACCESS_KEY);
  const loginBody = new URLSearchParams({ operation: 'login', username: VTIGER_USER, accessKey: accessKeyHash });
  const loginJson = await fetch(`${VTIGER_BASE_URL}/webservice.php`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: loginBody,
  }).then((r) => r.json());
  if (!loginJson.success) throw new Error('login falló: ' + JSON.stringify(loginJson));
  return loginJson.result.sessionName;
}

function vtigerLogin() { return vtigerLoginConReintento(vtigerLoginRaw); }

function escaparVtigerQL(str) {
  return String(str).replace(/\\/g, '\\\\').replace(/'/g, "\\'");
}

async function resolverAccountIdCrm(numCliente) {
  const url = `${SUPABASE_URL}/rest/v1/stg_cuentas_crm_raw?account_no=eq.${encodeURIComponent(numCliente)}&select=crm_record_id`;
  const res = await fetch(url, {
    headers: { apikey: SUPABASE_SERVICE_ROLE_KEY, Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}` },
  });
  if (!res.ok) throw new Error('No se pudo consultar stg_cuentas_crm_raw: ' + (await res.text()));
  const rows = await res.json();
  return rows?.[0]?.crm_record_id || null;
}

async function obtenerFilaDocumento(id) {
  const url = `${SUPABASE_URL}/rest/v1/crm_documentos?id=eq.${encodeURIComponent(id)}&select=*`;
  const res = await fetch(url, {
    headers: { apikey: SUPABASE_SERVICE_ROLE_KEY, Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}` },
  });
  if (!res.ok) throw new Error('No se pudo consultar crm_documentos: ' + (await res.text()));
  const rows = await res.json();
  return rows?.[0] || null;
}

async function obtenerNumClienteDeCuenta(clienteCarteraId) {
  const url = `${SUPABASE_URL}/rest/v1/clientes_cartera?id=eq.${encodeURIComponent(clienteCarteraId)}&select=num_cliente`;
  const res = await fetch(url, {
    headers: { apikey: SUPABASE_SERVICE_ROLE_KEY, Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}` },
  });
  if (!res.ok) throw new Error('No se pudo consultar clientes_cartera: ' + (await res.text()));
  const rows = await res.json();
  return rows?.[0]?.num_cliente || null;
}

async function obtenerPotentialIdDeOportunidad(pipelineVendedorId) {
  const url = `${SUPABASE_URL}/rest/v1/pipeline_vendedor?id=eq.${encodeURIComponent(pipelineVendedorId)}&select=oportunidad_crm_id`;
  const res = await fetch(url, {
    headers: { apikey: SUPABASE_SERVICE_ROLE_KEY, Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}` },
  });
  if (!res.ok) throw new Error('No se pudo consultar pipeline_vendedor: ' + (await res.text()));
  const rows = await res.json();
  const oportunidadCrmId = rows?.[0]?.oportunidad_crm_id;
  if (!oportunidadCrmId) return null;
  const url2 = `${SUPABASE_URL}/rest/v1/oportunidades_crm?id=eq.${encodeURIComponent(oportunidadCrmId)}&select=crm_potentialid`;
  const res2 = await fetch(url2, {
    headers: { apikey: SUPABASE_SERVICE_ROLE_KEY, Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}` },
  });
  if (!res2.ok) throw new Error('No se pudo consultar oportunidades_crm: ' + (await res2.text()));
  const rows2 = await res2.json();
  return rows2?.[0]?.crm_potentialid || null;
}

async function crearUrlFirmada(storagePath) {
  // 7 días — suficiente para que quien revise el Document en Vtiger lo pueda
  // abrir; si se necesita más, se puede volver a generar llamando de nuevo.
  const url = `${SUPABASE_URL}/storage/v1/object/sign/crm-documentos/${storagePath}`;
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      apikey: SUPABASE_SERVICE_ROLE_KEY,
      Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ expiresIn: 60 * 60 * 24 * 7 }),
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok || !json.signedURL) throw new Error('No se pudo firmar la URL del archivo: ' + JSON.stringify(json));
  return `${SUPABASE_URL}/storage/v1${json.signedURL}`;
}

async function resolverAssignedUserId(vendedorUsuarioId) {
  if (!vendedorUsuarioId) return VTIGER_USUARIO_RESPALDO;
  const url = `${SUPABASE_URL}/rest/v1/usuarios?id=eq.${encodeURIComponent(vendedorUsuarioId)}&select=crm_user_id`;
  const res = await fetch(url, {
    headers: { apikey: SUPABASE_SERVICE_ROLE_KEY, Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}` },
  });
  if (!res.ok) return VTIGER_USUARIO_RESPALDO;
  const rows = await res.json().catch(() => []);
  return rows?.[0]?.crm_user_id || VTIGER_USUARIO_RESPALDO;
}

// Jp, 2026-10-21: "no funciona" — la réplica a Vtiger sigue fallando con
// ACCESS_DENIED incluso con un vendedor real y válido como assigned_user_id
// (Dulce Solano, 19x5), igual antes y después del fix de 2026-10-14 (ver
// crm_documentos.crm_sync_error en Supabase, mismo error exacto en todos los
// intentos). Eso descarta que sea un tema de datos/assigned_user_id — apunta
// a que (a) el usuario de integración de Vtiger (VTIGER_USER) no tiene
// permiso de Crear en el módulo Documents en su Rol/Perfil, o (b) el
// folderid 'T2' (adivinado, ver nota original) no es válido en esta
// instalación. Esta función consulta el "describe" del módulo Documents para
// adjuntar al error justo qué carpetas existen de verdad — así, si vuelve a
// fallar, el mensaje que ve Jp en la app ya trae la pista concreta en vez de
// tener que pedir que se revise Supabase a mano.
async function diagnosticarPermisosDocuments(sessionName) {
  try {
    const url = `${VTIGER_BASE_URL}/webservice.php?operation=describe&sessionName=${encodeURIComponent(sessionName)}&elementType=Documents`;
    const json = await fetch(url).then((r) => r.json());
    if (!json.success) return `No se pudo consultar describe(Documents): ${JSON.stringify(json.error || json)}`;
    const campoFolder = (json.result?.fields || []).find((f) => f.name === 'folderid');
    const carpetas = campoFolder?.picklistValues || campoFolder?.referenceTo || null;
    // Jp, 2026-12-07: el describe de Vtiger casi nunca expone folderid como
    // picklist, así que ese mensaje confundía más que ayudar. Ahora se dice
    // qué carpeta se usó de verdad y si se pudo leer una existente.
    const folderUsado = _folderIdCache ? `folderid leído de un documento real: ${_folderIdCache}` : 'no se pudo leer ningún folderid existente (se usó T2)';
    return carpetas
      ? `${folderUsado}. Carpetas según describe: ${JSON.stringify(carpetas).slice(0, 300)}`
      : `${folderUsado}. Si el folderid es correcto y aun así se niega, es permiso de Crear en el módulo Documents para el usuario de integración (Vtiger → Configuración → Roles).`;
  } catch (e) {
    return `No se pudo diagnosticar (describe falló): ${String(e?.message || e)}`;
  }
}

// Jp, 2026-12-07: el ACCESS_DENIED volvió, ahora 3 de 3 con Manuel, y siguió
// fallando incluso reintentando con el usuario de integración — así que NO es
// el assigned_user_id. Queda la otra sospecha vieja: el folderid 'T2' estaba
// adivinado. En vez de adivinar, se lee el folderid de un documento que YA
// existe en este Vtiger; si no se puede, se cae a 'T2' como antes.
let _folderIdCache = null;
async function obtenerFolderIdValido(sessionName) {
  if (_folderIdCache) return _folderIdCache;
  try {
    const q = encodeURIComponent('select folderid from Documents limit 1;');
    const url = `${VTIGER_BASE_URL}/webservice.php?operation=query&sessionName=${encodeURIComponent(sessionName)}&query=${q}`;
    const json = await fetch(url).then((r) => r.json());
    const f = json?.success && Array.isArray(json.result) ? json.result[0]?.folderid : null;
    if (f) { _folderIdCache = String(f); return _folderIdCache; }
  } catch (e) { /* se cae al valor de antes */ }
  return 'T2';
}

async function crearDocumentoVtiger(sessionName, nombreArchivo, urlFirmada, notas, assignedUserId) {
  const ext = (nombreArchivo.split('.').pop() || '').toLowerCase();
  const folderId = await obtenerFolderIdValido(sessionName);
  const record = {
    notes: notas || nombreArchivo,
    filename: nombreArchivo,
    filetype: ext || 'bin',
    filelocationtype: 'E', // E = External URL (no se sube el binario a Vtiger, solo se liga)
    fileurl: urlFirmada,
    filestatus: 1,
    folderid: folderId, // leído de un documento real de este Vtiger (antes era 'T2' adivinado)
    assigned_user_id: assignedUserId, // Jp, 2026-10-14: faltaba — causaba el ACCESS_DENIED del primer intento
  };
  const body = new URLSearchParams({ operation: 'create', sessionName, element: JSON.stringify(record), elementType: 'Documents' });
  const json = await fetch(`${VTIGER_BASE_URL}/webservice.php`, { method: 'POST', body }).then((r) => r.json());
  if (!json.success) throw new Error('create Documents falló: ' + JSON.stringify(json));
  return json.result;
}

async function relacionarDocumento(sessionName, crmId, documentoId) {
  const body = new URLSearchParams({ operation: 'addRelatedRecord', sessionName, id: crmId, relatedId: documentoId.id || documentoId.documentsid || documentoId });
  const json = await fetch(`${VTIGER_BASE_URL}/webservice.php`, { method: 'POST', body }).then((r) => r.json());
  if (!json.success) throw new Error('addRelatedRecord falló: ' + JSON.stringify(json));
  return json.result;
}

async function actualizarFilaDocumento(id, cambios) {
  const url = `${SUPABASE_URL}/rest/v1/crm_documentos?id=eq.${encodeURIComponent(id)}`;
  await fetch(url, {
    method: 'PATCH',
    headers: {
      apikey: SUPABASE_SERVICE_ROLE_KEY,
      Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`,
      'Content-Type': 'application/json',
      Prefer: 'return=minimal',
    },
    body: JSON.stringify(cambios),
  });
}

export default async function handler(req, res) {
  const auth = req.headers['authorization'];
  if (!auth) return res.status(401).json({ ok: false, error: 'No autorizado' });
  if (req.method !== 'POST') return res.status(405).json({ ok: false, error: 'Método no soportado' });

  try {
    const body = typeof req.body === 'string' ? JSON.parse(req.body) : (req.body || {});
    const { crm_documento_id, crm_comentario_id, vendedor_usuario_id } = body;
    if (!crm_documento_id) return res.status(400).json({ ok: false, error: 'Falta crm_documento_id' });

    const fila = await obtenerFilaDocumento(crm_documento_id);
    if (!fila) return res.status(404).json({ ok: false, error: 'No existe ese documento en crm_documentos' });

    // Jp, 2026-10-14: prioridad — si viene el id del comentario de bitácora
    // con el que se subió el archivo, el documento se relaciona a ESE
    // comentario (como en el CRM real). Si no viene (caso de respaldo, o
    // llamadas viejas), se cae al comportamiento anterior: relacionar de
    // forma general a la Cuenta/Oportunidad.
    let crmId = crm_comentario_id || null;
    let relacionadoAComentario = !!crm_comentario_id;
    if (!crmId) {
      if (fila.entidad_tipo === 'cuenta' && fila.cliente_cartera_id) {
        const numCliente = await obtenerNumClienteDeCuenta(fila.cliente_cartera_id);
        if (numCliente) crmId = await resolverAccountIdCrm(numCliente);
      } else if (fila.entidad_tipo === 'oportunidad' && fila.pipeline_vendedor_id) {
        crmId = await obtenerPotentialIdDeOportunidad(fila.pipeline_vendedor_id);
      }
    }

    const assignedUserId = await resolverAssignedUserId(vendedor_usuario_id || fila.subido_por);
    const urlFirmada = await crearUrlFirmada(fila.storage_path);
    const sessionName = await vtigerLogin();
    // Jp, 2026-12-07 (cotización VULCAFRIO): el create falló con ACCESS_DENIED
    // asignándolo al vendedor (19x25), después de 185 documentos suyos que sí
    // entraron. Vtiger niega de vez en cuando el assigned_user_id de un usuario
    // normal; el usuario de integración nunca es rechazado. Antes de darlo por
    // perdido se reintenta a su nombre: el documento SÍ llega al CRM, solo
    // queda asignado a "Innovaci OS" en lugar del vendedor, y se deja la nota.
    let documento, avisoAsignado = null;
    try {
      documento = await crearDocumentoVtiger(sessionName, fila.nombre_archivo, urlFirmada, `Subido desde App VENTAS`, assignedUserId);
    } catch (eCrear) {
      const msg = String(eCrear?.message || eCrear);
      const puedeReintentar = /ACCESS_DENIED/i.test(msg) && assignedUserId !== VTIGER_USUARIO_RESPALDO;
      if (puedeReintentar) {
        try {
          documento = await crearDocumentoVtiger(sessionName, fila.nombre_archivo, urlFirmada, `Subido desde App VENTAS`, VTIGER_USUARIO_RESPALDO);
          avisoAsignado = `Vtiger rechazó asignarlo a ${assignedUserId}; quedó a nombre del usuario de integración.`;
        } catch (e2) { /* se reporta abajo con el diagnóstico */ }
      }
      if (!documento) {
        const diagnostico = await diagnosticarPermisosDocuments(sessionName);
        throw new Error(`${msg} — ${diagnostico}`);
      }
    }

    let relacionError = null;
    if (crmId) {
      try {
        await relacionarDocumento(sessionName, crmId, documento);
      } catch (e) {
        relacionError = String(e?.message || e);
      }
    } else {
      relacionError = relacionadoAComentario
        ? null
        : 'No se encontró el registro de Vtiger (Cuenta/Oportunidad) para relacionar — el documento se creó suelto.';
    }

    await actualizarFilaDocumento(crm_documento_id, {
      crm_documento_id: documento.id || documento.documentsid || null,
      crm_comentario_id: crm_comentario_id || null,
      crm_sync_estatus: relacionError ? 'error' : 'ok',
      crm_sync_error: relacionError || avisoAsignado,
    });

    return res.status(200).json({ ok: true, crm_documento_id: documento.id || documento.documentsid || null, relacion_error: relacionError });
  } catch (err) {
    // Best-effort: si algo falla, el archivo ya quedó guardado en Supabase
    // Storage y la fila en crm_documentos — solo no se replicó a Vtiger.
    try {
      const body = typeof req.body === 'string' ? JSON.parse(req.body) : (req.body || {});
      if (body?.crm_documento_id) {
        await actualizarFilaDocumento(body.crm_documento_id, { crm_sync_estatus: 'error', crm_sync_error: String(err?.message || err) });
      }
    } catch (_) {}
    return res.status(500).json({ ok: false, error: String(err?.message || err) });
  }
}
