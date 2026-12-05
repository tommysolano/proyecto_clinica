/**
 * Almacén de los adjuntos del chat — FUERA del documento del mensaje.
 *
 * POR QUÉ EXISTE ESTE ARCHIVO
 * ---------------------------
 * Hasta ahora, la media que ENTRABA por WhatsApp (fotos, notas de voz, videos,
 * documentos) se guardaba como data URL base64 DENTRO del propio mensaje. Medido
 * en producción: 114 mensajes acumulaban 73 MB de los 83 MB de toda la colección,
 * y `GET /chats/:id/messages` devolvía esos bytes al navegador en CADA apertura
 * del chat. Una conversación de 16 mensajes con un solo video pesaba 6.8 MB de
 * JSON: el chat tardaba una eternidad en abrir y a menudo directamente fallaba
 * ("Error al cargar mensajes"), dejando al call center sin poder atender.
 *
 * Ahora los bytes se guardan UNA vez en ChatGalleryImage y el mensaje solo lleva
 * la URL pública (`/api/public/media/:id`). Eso cambia el chat de "descargar 6.8 MB
 * de JSON antes de pintar nada" a "pintar el texto al instante y que el navegador
 * cargue el video aparte, con caché y peticiones por rango" — que es exactamente
 * como se comporta WhatsApp Web.
 */

const { parseDataUrl } = require('./dataUrl');

function mediaKindOf(mimeType) {
  const kind = String(mimeType || '').toLowerCase().split('/')[0];
  return ['image', 'video', 'audio'].includes(kind) ? kind : 'document';
}

function storedMediaId(url) {
  return String(url || '').match(/^(?:https?:\/\/[^/]+)?\/api\/public\/media\/([a-f\d]{24})(?:[?#].*)?$/i)?.[1]?.toLowerCase() || null;
}

// El tipo enviado por el cliente puede estar mal (la galería clasificaba los
// PDF como imagen). Se usa el archivo de ESTA clínica, sin descargar sus bytes.
// También corrige la presentación de mensajes antiguos sin cambiar su estado.
async function normalizeStoredMessageMedia(messages, clinicId) {
  const ids = [...new Set(messages.map((m) => storedMediaId(m.mediaUrl)).filter(Boolean))];
  if (!ids.length) return messages;
  const docs = await require('../models/ChatGalleryImage').find({ _id: { $in: ids }, clinic: clinicId })
    .select('_id mimeType name size').lean();
  const byId = new Map(docs.map((d) => [String(d._id), d]));
  return messages.map((message) => {
    const doc = byId.get(storedMediaId(message.mediaUrl));
    if (!doc) return message;
    const plain = typeof message.toObject === 'function' ? message.toObject() : message;
    const mediaType = mediaKindOf(doc.mimeType);
    return { ...plain, mediaType, mediaName: doc.name || plain.mediaName || '', mediaSize: doc.size || plain.mediaSize || 0,
      ...(mediaType === 'document' && plain.body === '[media]' ? { body: `📎 ${doc.name || 'Archivo'}` } : {}),
    };
  });
}

/** ¿Es un data URL inline (los bytes viajan dentro del propio campo)? */
function isInlineDataUrl(url) {
  return typeof url === 'string' && url.startsWith('data:');
}

/**
 * URL pública de un adjunto ya almacenado. Relativa a propósito cuando no hay
 * PUBLIC_API_URL: el frontend se sirve desde el mismo origen que la API, y el
 * gateway QR localiza el adjunto por el id de la ruta (no necesita el host).
 * Instagram y los gateways de WhatsApp leen los bytes propios por el id;
 * los flujos que publican una URL para Meta deben construirla absoluta.
 */
function mediaUrlForId(id) {
  const base = String(process.env.PUBLIC_API_URL || '')
    .replace(/\/+$/, '')
    .replace(/\/api$/, '');
  return `${base}/api/public/media/${id}`;
}

/**
 * Guarda los bytes de un data URL en el almacén y devuelve su URL pública.
 * Devuelve `null` si el data URL no se puede parsear (el llamador decide qué
 * hacer: normalmente conservar el original antes que perder el archivo).
 *
 * `kind` separa los usos que comparten colección:
 *   - 'gallery'    → la galería que el agente elige a mano (uploadGallery)
 *   - 'attachment' → adjunto subido para enviar (mensajes guardados, composer)
 *   - 'inbound'    → lo que MANDA el contacto; nunca debe aparecer en la galería
 */
/**
 * DURACIÓN de un audio ya guardado en disco, medida con ffmpeg (o null).
 *
 * Los audios RECIBIDOS no traían duración y la burbuja dependía del cálculo
 * del navegador, que en el iPhone salía disparatado (oct-2026, ver
 * `rangoPedido` en mediaController). Nunca lanza: sin duración el audio se
 * guarda igual.
 */
async function medirDuracionAudio(storageKey) {
  try {
    const { probeAudioDurationSec, resolveFfmpegPath } = require('./audioTranscode');
    const ffmpeg = resolveFfmpegPath();
    if (!ffmpeg) return null;
    const ruta = require('./mediaStore').absolutePath(storageKey);
    return await probeAudioDurationSec(ffmpeg, ruta);
  } catch {
    return null;
  }
}

async function storeBufferMedia({ clinicId, buffer, mimeType, name, kind = 'inbound', createdBy = null, duration }) {
  if (!Buffer.isBuffer(buffer) || !buffer.length) return null;
  const mongoose = require('mongoose');
  const mediaStore = require('./mediaStore');
  const ChatGalleryImage = require('../models/ChatGalleryImage');

  const cleanMimeType = String(mimeType || 'application/octet-stream').split(';')[0].toLowerCase();

  // El id se genera aquí porque forma parte del nombre del archivo. Se escribe a
  // disco ANTES de crear el documento: si la escritura falla no queda un registro
  // en Mongo apuntando a un archivo inexistente. Al revés (documento sin archivo)
  // sería un adjunto roto; así, lo peor que puede pasar es un archivo huérfano.
  const _id = new mongoose.Types.ObjectId();
  const { storageKey } = await mediaStore.write({ id: _id, buffer, mimeType: cleanMimeType });

  const doc = await ChatGalleryImage.create({
    _id,
    clinic: clinicId,
    name: String(name || `adjunto_${Date.now()}`).slice(0, 200),
    storageKey,
    mimeType: cleanMimeType,
    size: buffer.length,
    kind,
    ...(createdBy ? { createdBy } : {}),
  });
  // Audio: su duración real viaja con el resultado para guardarla en el mensaje.
  // Si quien llama ya la midió (la nota de voz convertida), no se repite.
  const audio = cleanMimeType.startsWith('audio/');
  const medida = audio ? (duration ?? await medirDuracionAudio(storageKey)) : null;
  return { id: doc._id, url: mediaUrlForId(doc._id), size: doc.size, ...(audio ? { duration: medida } : {}) };
}

async function storeInlineMedia({ clinicId, dataUrl, name, kind = 'inbound', createdBy = null }) {
  const parsed = parseDataUrl(dataUrl);
  if (!parsed) return null;
  return storeBufferMedia({
    clinicId,
    buffer: Buffer.from(parsed.b64, 'base64'),
    mimeType: parsed.mimeType,
    name,
    kind,
    createdBy,
  });
}

/**
 * Si `dataUrl` es inline lo mueve al almacén y devuelve su URL pública; si ya es
 * una URL la devuelve tal cual. Nunca lanza: ante un fallo del almacén se
 * devuelve el valor original — es preferible un mensaje pesado a perder la foto
 * o la nota de voz de un paciente.
 */
async function externalizeMedia({ clinicId, dataUrl, name, kind = 'inbound', createdBy = null }) {
  if (!isInlineDataUrl(dataUrl)) return { url: dataUrl || null, size: 0 };
  try {
    const stored = await storeInlineMedia({ clinicId, dataUrl, name, kind, createdBy });
    if (stored) return stored;
  } catch (err) {
    console.error('[chatMedia] no se pudo externalizar el adjunto: %s', err.message);
  }
  return { url: dataUrl, size: 0 };
}

/**
 * Copia del mensaje apta para viajar por socket.io. Un mensaje con media inline
 * (los que quedan de antes de la migración) pesa MEGAS, y `emitToCallCenter` lo
 * difunde a TODAS las pestañas del call center a la vez: un solo audio de 7 MB
 * congelaba las cinco pantallas del equipo. El adjunto se pide aparte por su URL.
 */
function sanitizeMessageForSocket(msg) {
  if (!msg) return msg;
  const plain = typeof msg.toObject === 'function' ? msg.toObject() : { ...msg };
  if (isInlineDataUrl(plain.mediaUrl)) {
    plain.mediaUrl = legacyInlineMediaUrl(plain._id);
  }
  return plain;
}

/**
 * URL desde la que se sirve un adjunto que TODAVÍA está inline dentro del mensaje
 * (los anteriores a la migración). Va por la ruta pública, igual que el resto de
 * adjuntos del chat: un `<img>`/`<video>` no manda la cabecera Authorization, así
 * que una ruta autenticada no podría pintarlos. Mismo modelo que
 * `/api/public/media/:id`: el ObjectId es la clave opaca.
 * Ver `mediaController.serveMessageMedia`.
 */
function legacyInlineMediaUrl(messageId) {
  return `/api/public/message-media/${messageId}`;
}

module.exports = {
  mediaKindOf,
  normalizeStoredMessageMedia,
  externalizeMedia,
  isInlineDataUrl,
  legacyInlineMediaUrl,
  mediaUrlForId,
  sanitizeMessageForSocket,
  storeBufferMedia,
  storeInlineMedia,
};
