/**
 * Envío de media por Cloud API (Meta): se SUBEN los bytes a /media y se manda por
 * `media id`, no por link. Así Meta no depende de poder descargar nuestra URL
 * pública — la causa típica de "media que se marca enviada pero nunca llega" (el
 * texto va inline y llega; la media por link no, si Meta no alcanza el enlace).
 * Y si la subida a Meta falla (media muy grande), el envío es ok:false (fallido),
 * no un "enviado" en falso.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const H = require('./_integrationHelpers');
const wa = require('../utils/whatsappCloud');
const ChatGalleryImage = require('../models/ChatGalleryImage');

test.before(async () => { await H.startDb(); });
test.after(async () => { await H.stopDb(); });
test.beforeEach(async () => { await H.resetDb(); });

const creds = { accessToken: 'TOKEN', phoneNumberId: '123', apiVersion: 'v23.0' };

test('Cloud sendMedia: sube los bytes a Meta y envía por media id (no por link)', async () => {
  const { clinicId } = await H.seedClinic();
  const img = await ChatGalleryImage.create({
    clinic: clinicId, name: 'foto.png',
    dataUrl: 'data:image/png;base64,iVBORw0KGgo=', mimeType: 'image/png',
  });

  const calls = [];
  const origFetch = global.fetch;
  global.fetch = async (url, opts) => {
    calls.push({ url: String(url), opts });
    if (String(url).endsWith('/media')) return { ok: true, json: async () => ({ id: 'MEDIA_ID_1' }) };
    return { ok: true, json: async () => ({ messages: [{ id: 'wamid.OUT1' }] }) };
  };
  try {
    const r = await wa.sendMedia(creds, '593999999999', `https://x/api/public/media/${img._id}`, 'hola', 'image');
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.ok(calls[0].url.endsWith('/123/media'), `1ª llamada = upload /media, fue ${calls[0].url}`);
    assert.ok(calls[1].url.endsWith('/123/messages'), `2ª llamada = /messages, fue ${calls[1].url}`);
    const body = JSON.parse(calls[1].opts.body);
    assert.equal(body.type, 'image');
    assert.equal(body.image.id, 'MEDIA_ID_1', 'se envía por media id');
    assert.equal(body.image.link, undefined, 'NO por link');
    assert.equal(body.image.caption, 'hola');
  } finally {
    global.fetch = origFetch;
  }
});

test('Cloud sendMedia: un DOCUMENTO se sube por id y viaja con su nombre de archivo', async () => {
  const { clinicId } = await H.seedClinic();
  const doc = await ChatGalleryImage.create({
    clinic: clinicId, name: 'contrato-2026.pdf',
    dataUrl: 'data:application/pdf;base64,JVBERi0xLjQK', mimeType: 'application/pdf',
  });

  const calls = [];
  const origFetch = global.fetch;
  global.fetch = async (url, opts) => {
    calls.push({ url: String(url), opts });
    if (String(url).endsWith('/media')) return { ok: true, json: async () => ({ id: 'MEDIA_DOC' }) };
    return { ok: true, json: async () => ({ messages: [{ id: 'wamid.DOC' }] }) };
  };
  try {
    const r = await wa.sendMedia(creds, '593999999999', `https://x/api/public/media/${doc._id}`, 'aquí el contrato', 'document');
    assert.equal(r.ok, true, JSON.stringify(r));
    const body = JSON.parse(calls[1].opts.body);
    assert.equal(body.type, 'document');
    assert.equal(body.document.id, 'MEDIA_DOC', 'se envía por id');
    assert.equal(body.document.filename, 'contrato-2026.pdf', 'el documento lleva su nombre de archivo');
    assert.equal(body.document.caption, 'aquí el contrato');
  } finally {
    global.fetch = origFetch;
  }
});

test('metaUploadMime: los TEXTOS no soportados por Meta (CSV, JSON, XML…) se degradan a text/plain', () => {
  // Imagen/video/audio y documentos ya soportados: intactos.
  assert.equal(wa.metaUploadMime('image/png'), 'image/png');
  assert.equal(wa.metaUploadMime('audio/ogg'), 'audio/ogg; codecs=opus');
  assert.equal(wa.metaUploadMime('application/pdf'), 'application/pdf');
  assert.equal(wa.metaUploadMime('application/vnd.ms-excel'), 'application/vnd.ms-excel');
  // Textos que Meta rechaza (#100) → text/plain.
  assert.equal(wa.metaUploadMime('text/csv'), 'text/plain');
  assert.equal(wa.metaUploadMime('text/csv; charset=utf-8'), 'text/plain');
  assert.equal(wa.metaUploadMime('application/json'), 'text/plain');
  assert.equal(wa.metaUploadMime('text/tab-separated-values'), 'text/plain');
  assert.equal(wa.metaUploadMime('application/xml'), 'text/plain');
  // Binario exótico: se deja como está (Meta lo rechazará y el envío será fallido, no "enviado").
  assert.equal(wa.metaUploadMime('application/zip'), 'application/zip');
});

test('Cloud audio: reconvierte, especifica Opus y no reutiliza una subida antigua', async () => {
  const { makeOffsetOgg, oggPages } = require('./_audioTimelineFixture');
  const originalAudio = makeOffsetOgg();
  const { clinicId } = await H.seedClinic();
  const audio = await ChatGalleryImage.create({
    clinic: clinicId, name: 'voz.ogg', mimeType: 'audio/ogg',
    dataUrl: `data:audio/ogg;base64,${originalAudio.toString('base64')}`,
    metaMediaIds: { '123': { id: 'MEDIA_ANTERIOR', at: new Date() } },
  });
  const calls = [];
  const original = global.fetch;
  global.fetch = async (url, opts) => {
    calls.push({ url: String(url), opts });
    if (String(url).endsWith('/media')) return { ok: true, json: async () => ({ id: 'MEDIA_NUEVA' }) };
    return { ok: true, json: async () => ({ messages: [{ id: 'wamid.AUDIO' }] }) };
  };
  try {
    const r = await wa.sendMedia(creds, '593999999999', `https://x/api/public/media/${audio._id}`, '', 'audio');
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(calls[0].opts.body.get('type'), 'audio/ogg; codecs=opus');
    assert.equal(calls[0].opts.body.get('file').type, 'audio/ogg; codecs=opus');
    const uploaded = Buffer.from(await calls[0].opts.body.get('file').arrayBuffer());
    const firstAudioPage = oggPages(uploaded)[2];
    assert.equal(firstAudioPage.granule, BigInt(firstAudioPage.packets * 960),
      'los paquetes Opus de 20 ms deben comenzar en cero, sin desfase negativo');
    assert.equal(JSON.parse(calls[1].opts.body).audio.id, 'MEDIA_NUEVA');
  } finally { global.fetch = original; }
});

test('Cloud audio: no envia ni sube archivos dañados etiquetados como Ogg', async () => {
  await H.seedClinic();
  let called = false;
  const original = global.fetch;
  global.fetch = async () => { called = true; throw new Error('No debe llamar a Meta'); };
  try {
    const r = await wa.sendMedia(creds, '593999999999', 'data:audio/ogg;base64,bm8gZXMgYXVkaW8=', '', 'audio');
    assert.equal(r.ok, false);
    assert.equal(r.errorCode, 'audio_invalid');
    assert.equal(called, false);
  } finally { global.fetch = original; }
});

test('Cloud sendMedia: un CSV se sube como text/plain (Meta lo acepta) pero conserva su nombre .csv', async () => {
  const { clinicId } = await H.seedClinic();
  const csv = await ChatGalleryImage.create({
    clinic: clinicId, name: 'reco prueba.csv',
    dataUrl: 'data:text/csv;base64,YSxiLGMKMSwyLDMK', mimeType: 'text/csv',
  });

  const calls = [];
  const origFetch = global.fetch;
  global.fetch = async (url, opts) => {
    calls.push({ url: String(url), opts });
    if (String(url).endsWith('/media')) return { ok: true, json: async () => ({ id: 'MEDIA_CSV' }) };
    return { ok: true, json: async () => ({ messages: [{ id: 'wamid.CSV' }] }) };
  };
  try {
    const r = await wa.sendMedia(creds, '593999999999', `https://x/api/public/media/${csv._id}`, '', 'document');
    assert.equal(r.ok, true, JSON.stringify(r));
    // La subida usa text/plain (no text/csv, que Meta rechaza con #100).
    assert.equal(calls[0].opts.body.get('type'), 'text/plain', 'el CSV se sube como text/plain');
    const body = JSON.parse(calls[1].opts.body);
    assert.equal(body.type, 'document');
    assert.equal(body.document.id, 'MEDIA_CSV');
    assert.equal(body.document.filename, 'reco prueba.csv', 'el contacto lo recibe con su nombre real .csv');
  } finally {
    global.fetch = origFetch;
  }
});

test('Cloud sendMedia: un data URL inline también se SUBE a Meta y se envía por id', async () => {
  await H.seedClinic();
  const calls = [];
  const origFetch = global.fetch;
  global.fetch = async (url, opts) => {
    calls.push({ url: String(url), opts });
    if (String(url).endsWith('/media')) return { ok: true, json: async () => ({ id: 'MEDIA_ID_DATA' }) };
    return { ok: true, json: async () => ({ messages: [{ id: 'wamid.OUT2' }] }) };
  };
  try {
    const r = await wa.sendMedia(creds, '593999999999', 'data:image/png;base64,iVBORw0KGgo=', 'pie', 'image');
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.ok(calls[0].url.endsWith('/123/media'), 'primero sube los bytes del data URL');
    const body = JSON.parse(calls[1].opts.body);
    assert.equal(body.image.id, 'MEDIA_ID_DATA', 'se envía por media id');
    assert.equal(body.image.link, undefined, 'NO por link');
  } finally {
    global.fetch = origFetch;
  }
});

test('Cloud sendMedia: media propia ILEGIBLE → ok:false (NO cae al link que mentiría "enviado")', async () => {
  await H.seedClinic();
  const fakeId = 'a'.repeat(24); // ObjectId válido pero inexistente
  const origFetch = global.fetch;
  let messagesCalled = false;
  global.fetch = async (url) => {
    if (String(url).endsWith('/messages')) messagesCalled = true;
    return { ok: true, json: async () => ({ messages: [{ id: 'x' }] }) };
  };
  try {
    const r = await wa.sendMedia(creds, '593999999999', `https://x/api/public/media/${fakeId}`, '', 'image');
    assert.equal(r.ok, false, 'media propia que no se puede leer ⇒ falla, no "enviado"');
    assert.equal(messagesCalled, false, 'NO se llama a /messages con un link que Meta no podría entregar');
  } finally {
    global.fetch = origFetch;
  }
});

test('Cloud sendMedia: si la subida a Meta falla (media muy grande) → ok:false, no "enviado"', async () => {
  const { clinicId } = await H.seedClinic();
  const img = await ChatGalleryImage.create({
    clinic: clinicId, name: 'big.mp4',
    dataUrl: 'data:video/mp4;base64,AAAABBBB', mimeType: 'video/mp4',
  });

  const origFetch = global.fetch;
  global.fetch = async (url) => {
    if (String(url).endsWith('/media')) {
      return { ok: false, status: 400, json: async () => ({ error: { message: 'Media file size too big.' } }) };
    }
    return { ok: true, json: async () => ({ messages: [{ id: 'x' }] }) };
  };
  try {
    const r = await wa.sendMedia(creds, '593999999999', `https://x/api/public/media/${img._id}`, '', 'video');
    assert.equal(r.ok, false, 'subida fallida ⇒ ok:false (el envío se marca fallido)');
    assert.match(String(r.error || ''), /too big/i);
  } finally {
    global.fetch = origFetch;
  }
});
