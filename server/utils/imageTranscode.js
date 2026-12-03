/**
 * Deja una imagen en un formato que WhatsApp Cloud API SÍ entrega.
 *
 * EL PROBLEMA (dic-2026). Un mensaje guardado con la imagen del catálogo salía
 * en rojo con el error 131053 en cada envío, y en el propio CRM la miniatura se
 * veía rota. Meta solo entrega imágenes **JPEG o PNG de hasta 5 MB**; con
 * cualquier otra cosa (WebP, GIF, BMP, TIFF, AVIF, HEIC de iPhone, o un JPEG de
 * más de 5 MB) hace lo mismo que con los videos HEVC: ACEPTA la subida, devuelve
 * un media id, responde 200 al enviar… y después, al entregarlo, marca el
 * mensaje `failed` con 131053. El agente lo ve salir y volverse rojo.
 *
 * Por eso se mira el FORMATO REAL por los bytes (el MIME que manda el navegador
 * o el nombre del archivo pueden mentir: un HEIC renombrado a .jpg llega como
 * image/jpeg) y, si no es JPEG/PNG dentro del tamaño, se convierte con ffmpeg.
 *
 * HEIC/HEIF no se puede convertir aquí: el ffmpeg del servidor no trae demuxer
 * HEIF. Se rechaza con un mensaje que dice qué hacer, al subirlo (cuando el
 * usuario aún puede hacer algo) y antes de enviarlo (en vez de un 131053).
 */
const { spawn } = require('child_process');
const os = require('os');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { resolveFfmpegPath } = require('./audioTranscode');

// Tope REAL de Meta para imágenes: 5 MB.
const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
// Lado mayor al convertir: de sobra para verse en un teléfono.
const MAX_SIDE = 2048;

/** Formato real de la imagen por sus primeros bytes ('' si no se reconoce). */
function sniffImageFormat(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 4) return '';
  const b = buffer;
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'jpeg';
  if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return 'png';
  if (buffer.length < 12) return '';
  if (b.toString('ascii', 0, 4) === 'GIF8') return 'gif';
  if (b.toString('ascii', 0, 4) === 'RIFF' && b.toString('ascii', 8, 12) === 'WEBP') return 'webp';
  if (b[0] === 0x42 && b[1] === 0x4d) return 'bmp';
  if ((b[0] === 0x49 && b[1] === 0x49 && b[2] === 0x2a && b[3] === 0x00)
    || (b[0] === 0x4d && b[1] === 0x4d && b[2] === 0x00 && b[3] === 0x2a)) return 'tiff';
  if (b.toString('ascii', 4, 8) === 'ftyp') {
    const brand = b.toString('ascii', 8, 12).toLowerCase();
    if (brand === 'avif' || brand === 'avis') return 'avif';
    if (['heic', 'heix', 'heim', 'heis', 'hevc', 'hevx', 'mif1', 'msf1'].includes(brand)) return 'heic';
  }
  return '';
}

const MIME_OF = { jpeg: 'image/jpeg', png: 'image/png' };

function runFfmpeg(ffmpeg, args, timeoutMs = 60000) {
  return new Promise((resolve) => {
    const proc = spawn(ffmpeg, args);
    let stderr = '';
    const timer = setTimeout(() => {
      try { proc.kill('SIGKILL'); } catch { /* noop */ }
      resolve({ ok: false, error: 'La conversión de la imagen tardó demasiado' });
    }, timeoutMs);
    timer.unref?.();
    proc.stderr.on('data', (d) => {
      stderr += d.toString();
      if (stderr.length > 50_000) stderr = stderr.slice(-20_000);
    });
    proc.on('error', (e) => { clearTimeout(timer); resolve({ ok: false, error: e.message }); });
    proc.on('close', (code) => {
      clearTimeout(timer);
      resolve(code === 0 ? { ok: true } : { ok: false, error: stderr.split('\n').filter(Boolean).slice(-2).join(' ').slice(0, 200) });
    });
  });
}

async function convertir(ffmpeg, inPath, outPath, { png, side }) {
  const scale = `scale='min(${side},iw)':'min(${side},ih)':force_original_aspect_ratio=decrease`;
  const args = ['-hide_banner', '-loglevel', 'error', '-y', '-i', inPath, '-frames:v', '1'];
  if (png) {
    args.push('-vf', scale, '-c:v', 'png', outPath);
  } else {
    // JPEG no tiene transparencia: se aplana sobre BLANCO (con el negro por
    // defecto un logo con fondo transparente saldría sobre negro).
    args.push(
      '-filter_complex',
      `[0:v]${scale},format=rgba[fg];[fg]split[a][b];[a]drawbox=c=white:t=fill[bg];[bg][b]overlay=format=auto,format=yuvj420p`,
      '-q:v', '3', outPath,
    );
  }
  const r = await runFfmpeg(ffmpeg, args);
  if (!r.ok) return r;
  const out = await fs.promises.readFile(outPath).catch(() => null);
  if (!out || !out.length) return { ok: false, error: 'ffmpeg no produjo imagen' };
  return { ok: true, buffer: out };
}

/**
 * @returns {Promise<{ok:true, buffer:Buffer, mimeType:string, transcoded:boolean, reason:string}
 *                  |{ok:false, error:string, format:string}>}
 */
async function toWhatsappImageBuffer(buffer, mimeType) {
  if (!Buffer.isBuffer(buffer) || !buffer.length) return { ok: false, error: 'La imagen no es válida', format: '' };
  const format = sniffImageFormat(buffer);

  if ((format === 'jpeg' || format === 'png') && buffer.length <= MAX_IMAGE_BYTES) {
    // Ya vale. Se corrige el MIME si venía mal etiquetado (p. ej. un PNG como image/jpeg).
    const real = MIME_OF[format];
    const cleanMime = String(mimeType || '').split(';')[0].toLowerCase();
    return { ok: true, buffer, mimeType: real, transcoded: false, reason: cleanMime === real ? '' : `MIME ${cleanMime || '?'} corregido a ${real}` };
  }

  if (format === 'heic') {
    return {
      ok: false,
      format,
      error: 'La imagen está en formato HEIC (iPhone) y WhatsApp no la entrega. Guárdala como JPG o PNG (o hazle una captura) y vuelve a subirla.',
    };
  }

  const reason = format === 'jpeg' || format === 'png'
    ? 'pesa más de 5 MB'
    : `el formato ${format ? format.toUpperCase() : (mimeType || 'desconocido')} no lo entrega WhatsApp (solo JPG/PNG)`;

  const ffmpeg = resolveFfmpegPath();
  if (!ffmpeg) {
    return { ok: false, format, error: 'Este servidor no puede convertir imágenes. Sube un JPG o PNG de menos de 5 MB.' };
  }

  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'img-'));
  const tag = crypto.randomBytes(4).toString('hex');
  const inPath = path.join(dir, `in-${tag}`);
  try {
    await fs.promises.writeFile(inPath, buffer);
    // Lo que puede traer transparencia se intenta primero como PNG (la conserva);
    // si no cabe en 5 MB, o si es foto, JPEG. Se reduce el lado si aún no cabe.
    const intentos = [];
    if (['png', 'gif', 'webp', 'tiff', 'bmp'].includes(format)) intentos.push({ png: true, side: MAX_SIDE });
    intentos.push({ png: false, side: MAX_SIDE }, { png: false, side: 1280 });
    let lastError = '';
    for (const it of intentos) {
      const outPath = path.join(dir, `out-${tag}-${it.side}.${it.png ? 'png' : 'jpg'}`);
      const r = await convertir(ffmpeg, inPath, outPath, it);
      if (!r.ok) { lastError = r.error; continue; }
      if (r.buffer.length > MAX_IMAGE_BYTES) { lastError = 'sigue pesando más de 5 MB'; continue; }
      return { ok: true, buffer: r.buffer, mimeType: it.png ? 'image/png' : 'image/jpeg', transcoded: true, reason };
    }
    console.warn('[imagen] no se pudo convertir (%s): %s', format || mimeType, lastError);
    return { ok: false, format, error: 'No se pudo convertir la imagen a un formato que WhatsApp entregue. Guárdala como JPG o PNG y vuelve a subirla.' };
  } finally {
    fs.promises.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

module.exports = { toWhatsappImageBuffer, sniffImageFormat, MAX_IMAGE_BYTES };
