/**
 * La imagen que WhatsApp no podía entregar (error 131053, dic-2026).
 *
 * Meta solo entrega imágenes JPEG/PNG ≤ 5 MB. Un WebP, GIF, HEIC o un JPEG
 * enorme lo acepta al subirlo y lo rechaza al entregarlo: el mensaje guardado
 * con la imagen del catálogo salía en rojo en cada envío. Aquí se generan
 * imágenes REALES con ffmpeg y se comprueba que se normalizan.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const it = require('../utils/imageTranscode');
const { resolveFfmpegPath } = require('../utils/audioTranscode');

const ffmpeg = resolveFfmpegPath();

/** Genera una imagen de prueba y devuelve sus bytes (null si ffmpeg no puede). */
function generar(ext, { size = '320x240', extra = [], src } = {}) {
  if (!ffmpeg) return null;
  const out = path.join(os.tmpdir(), `itest_${crypto.randomBytes(6).toString('hex')}.${ext}`);
  const r = spawnSync(ffmpeg, ['-y', '-f', 'lavfi', '-i', src || `testsrc=size=${size}:rate=1`, '-frames:v', '1', ...extra, out], { encoding: 'utf8' });
  if (r.status !== 0 || !fs.existsSync(out)) return null;
  const buf = fs.readFileSync(out);
  fs.unlinkSync(out);
  return buf;
}

test('sniffImageFormat reconoce el formato por los bytes, no por el MIME', () => {
  assert.equal(it.sniffImageFormat(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0, 0, 0, 0, 0])), 'jpeg');
  assert.equal(it.sniffImageFormat(Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from('ftypheic'), Buffer.alloc(8)])), 'heic');
  assert.equal(it.sniffImageFormat(Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WEBP')])), 'webp');
  assert.equal(it.sniffImageFormat(Buffer.from('no es imagen')), '');
});

test('un JPEG válido pasa tal cual', async (t) => {
  const jpg = generar('jpg');
  if (!jpg) return t.skip('ffmpeg no disponible');
  const r = await it.toWhatsappImageBuffer(jpg, 'image/jpeg');
  assert.equal(r.ok, true);
  assert.equal(r.transcoded, false);
  assert.equal(r.buffer, jpg);
});

test('un PNG etiquetado como image/jpeg corrige el MIME sin convertir', async (t) => {
  const png = generar('png');
  if (!png) return t.skip('ffmpeg no disponible');
  const r = await it.toWhatsappImageBuffer(png, 'image/jpeg');
  assert.equal(r.ok, true);
  assert.equal(r.transcoded, false);
  assert.equal(r.mimeType, 'image/png');
});

test('un WebP se convierte a PNG/JPEG (la causa del 131053)', async (t) => {
  const webp = generar('webp');
  if (!webp) return t.skip('ffmpeg no codifica webp');
  const r = await it.toWhatsappImageBuffer(webp, 'image/webp');
  assert.equal(r.ok, true, r.error);
  assert.equal(r.transcoded, true);
  assert.ok(['jpeg', 'png'].includes(it.sniffImageFormat(r.buffer)));
  assert.ok(['image/jpeg', 'image/png'].includes(r.mimeType));
});

test('un GIF se convierte', async (t) => {
  const gif = generar('gif');
  if (!gif) return t.skip('ffmpeg no codifica gif');
  const r = await it.toWhatsappImageBuffer(gif, 'image/gif');
  assert.equal(r.ok, true, r.error);
  assert.ok(['jpeg', 'png'].includes(it.sniffImageFormat(r.buffer)));
});

test('un PNG de más de 5 MB se reduce por debajo del tope', async (t) => {
  // Ruido aleatorio: no se comprime, así que a 2000x1500 supera los 5 MB.
  const png = generar('png', { src: "nullsrc=s=2000x1500,format=rgba,geq=r='random(1)*255':g='random(2)*255':b='random(3)*255':a='255'", extra: ['-pix_fmt', 'rgba'] });
  if (!png) return t.skip('ffmpeg no disponible');
  if (png.length <= it.MAX_IMAGE_BYTES) return t.skip('la muestra no superó 5 MB');
  const r = await it.toWhatsappImageBuffer(png, 'image/png');
  assert.equal(r.ok, true, r.error);
  assert.ok(r.buffer.length <= it.MAX_IMAGE_BYTES);
  assert.equal(it.sniffImageFormat(r.buffer), 'jpeg');
});

test('un HEIC se rechaza con un mensaje que dice qué hacer', async () => {
  const heic = Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from('ftypheic'), Buffer.alloc(64)]);
  const r = await it.toWhatsappImageBuffer(heic, 'image/jpeg');
  assert.equal(r.ok, false);
  assert.match(r.error, /HEIC/);
  assert.match(r.error, /JPG o PNG/);
});

test('Cloud sendMedia: un WebP se SUBE a Meta ya convertido, y un HEIC no llega a enviarse', async (t) => {
  const webp = generar('webp');
  if (!webp) return t.skip('ffmpeg no codifica webp');
  const wa = require('../utils/whatsappCloud');
  const creds = { accessToken: 'tok', phoneNumberId: '123' };
  const calls = [];
  const origFetch = global.fetch;
  global.fetch = async (url, opts) => {
    calls.push({ url: String(url), opts });
    if (String(url).endsWith('/media')) return { ok: true, json: async () => ({ id: 'MID' }) };
    return { ok: true, json: async () => ({ messages: [{ id: 'wamid.X' }] }) };
  };
  try {
    const r = await wa.sendMedia(creds, '593999999999', `data:image/webp;base64,${webp.toString('base64')}`, 'catálogo', 'image');
    assert.equal(r.ok, true, JSON.stringify(r));
    const tipo = calls[0].opts.body.get('type');
    assert.ok(['image/png', 'image/jpeg'].includes(tipo), `subió ${tipo}`);

    calls.length = 0;
    const heic = Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from('ftypheic'), Buffer.alloc(64)]);
    const h = await wa.sendMedia(creds, '593999999999', `data:image/jpeg;base64,${heic.toString('base64')}`, '', 'image');
    assert.equal(h.ok, false);
    assert.equal(h.errorCode, 'image_format_no_soportado');
    assert.equal(calls.length, 0, 'no se sube ni se envía nada a Meta');
  } finally {
    global.fetch = origFetch;
  }
});
