/**
 * Envío real de adjuntos por Messenger/Instagram (antes solo mandaban texto,
 * cualquier imagen/video/audio/documento se descartaba en silencio). El Send
 * API de Meta no admite texto+adjunto en una sola llamada (a diferencia de
 * WhatsApp): con ambos, se manda el adjunto primero y el texto como una
 * segunda llamada. Se mockea `fetch` global — no se llama a Meta de verdad.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const H = require('./_integrationHelpers');

const Conversation = require('../models/Conversation');
const CallCenterConfig = require('../models/CallCenterConfig');
const MessageTemplate = require('../models/MessageTemplate');
const Patient = require('../models/Patient');
const { encryptSecret } = require('../utils/secretCrypto');
const messaging = require('../utils/messaging');

test.before(async () => { await H.startDb(); });
test.after(async () => { await H.stopDb(); });
test.beforeEach(async () => { await H.resetDb(); });

async function seedChannel(clinicId, channel) {
  await CallCenterConfig.create({
    clinic: clinicId,
    [channel]: { enabled: true, pageId: 'PAGE1', pageAccessToken: encryptSecret('PAGE_TOKEN_123'), verifyToken: 'v', appSecret: 's' },
  });
  return Conversation.create({
    clinic: clinicId,
    phone: '1000200030004000',
    externalUserId: '1000200030004000',
    channel,
  });
}

function installFetchMock(responder) {
  const calls = [];
  const original = global.fetch;
  global.fetch = async (url, opts) => {
    const body = JSON.parse(opts.body);
    calls.push({ url, body });
    return responder(body, calls.length);
  };
  return { calls, restore: () => { global.fetch = original; } };
}

test('Messenger: adjunto + texto se mandan como DOS llamadas (Meta no admite ambos en una)', async () => {
  const { clinicId } = await H.seedClinic();
  const conv = await seedChannel(clinicId, 'messenger');
  const mock = installFetchMock(async () => ({ ok: true, json: async () => ({ recipient_id: 'PSID', message_id: 'mid_1' }) }));
  try {
    const r = await messaging.send({
      clinicId, channel: 'messenger', conversation: conv, to: conv.phone,
      body: 'Aquí tienes la foto', mediaUrl: 'https://example.com/public/media/abc.jpg', mediaType: 'image',
      sentBy: null, background: false,
    });
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(mock.calls.length, 2, 'debe hacer 2 llamadas a Meta (adjunto + texto)');
    assert.deepEqual(mock.calls[0].body.message.attachment, {
      type: 'image',
      payload: { url: 'https://example.com/public/media/abc.jpg' },
    });
    assert.equal(mock.calls[0].body.messaging_type, 'RESPONSE');
    assert.equal(mock.calls[1].body.message.text, 'Aquí tienes la foto');
  } finally {
    mock.restore();
  }
});

test('Instagram: solo adjunto (sin texto) manda UNA sola llamada con attachment', async () => {
  const { clinicId } = await H.seedClinic();
  const conv = await seedChannel(clinicId, 'instagram');
  const mock = installFetchMock(async () => ({ ok: true, json: async () => ({ recipient_id: 'IGSID', message_id: 'mid_2' }) }));
  try {
    const r = await messaging.send({
      clinicId, channel: 'instagram', conversation: conv, to: conv.phone,
      body: '', mediaUrl: 'https://example.com/public/media/nota.m4a', mediaType: 'audio',
      background: false,
    });
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(mock.calls.length, 1);
    assert.equal(mock.calls[0].body.message.attachment.type, 'audio');
    // Instagram no manda messaging_type (a diferencia de Messenger).
    assert.equal(mock.calls[0].body.messaging_type, undefined);
  } finally {
    mock.restore();
  }
});

test('documento (PDF) se mapea al tipo "file" que espera el Send API de Meta', async () => {
  const { clinicId } = await H.seedClinic();
  const conv = await seedChannel(clinicId, 'messenger');
  const mock = installFetchMock(async () => ({ ok: true, json: async () => ({ recipient_id: 'PSID', message_id: 'mid_3' }) }));
  try {
    await messaging.send({
      clinicId, channel: 'messenger', conversation: conv, to: conv.phone,
      body: '', mediaUrl: 'https://example.com/public/media/ficha.pdf', mediaType: 'document',
      background: false,
    });
    assert.equal(mock.calls[0].body.message.attachment.type, 'file');
  } finally {
    mock.restore();
  }
});

test('si Meta rechaza el adjunto, el mensaje queda FALLIDO y NO se intenta mandar el texto', async () => {
  const { clinicId } = await H.seedClinic();
  const conv = await seedChannel(clinicId, 'messenger');
  const mock = installFetchMock(async (body) => {
    if (body.message?.attachment) {
      return { ok: false, status: 400, json: async () => ({ error: { message: 'Unsupported attachment type' } }) };
    }
    return { ok: true, json: async () => ({ recipient_id: 'PSID', message_id: 'mid_4' }) };
  });
  try {
    const r = await messaging.send({
      clinicId, channel: 'messenger', conversation: conv, to: conv.phone,
      body: 'texto que no debe salir', mediaUrl: 'https://example.com/public/media/x.bin', mediaType: 'document',
      background: false,
    });
    assert.equal(r.ok, false);
    assert.equal(r.message.deliveryStatus, 'failed');
    assert.match(r.message.errorMessage, /Unsupported attachment type/);
    assert.equal(mock.calls.length, 1, 'no debe llamar una segunda vez a mandar el texto');
  } finally {
    mock.restore();
  }
});

test('canal no configurado (sin token) falla claro, sin llamar a Meta', async () => {
  const { clinicId } = await H.seedClinic();
  const conv = await Conversation.create({ clinic: clinicId, phone: '1', externalUserId: '1', channel: 'messenger' });
  const mock = installFetchMock(async () => { throw new Error('no debería llamarse'); });
  try {
    const r = await messaging.send({
      clinicId, channel: 'messenger', conversation: conv, to: conv.phone,
      body: 'hola', background: false,
    });
    assert.equal(r.ok, false);
    assert.equal(mock.calls.length, 0);
  } finally {
    mock.restore();
  }
});

test('Messenger: "plantilla" con cabecera de imagen manda el adjunto y luego el texto con la variable resuelta (Meta no tiene HSM fuera de WhatsApp)', async () => {
  const { clinicId } = await H.seedClinic();
  const conv = await seedChannel(clinicId, 'messenger');
  await MessageTemplate.create({
    clinic: clinicId,
    channel: 'whatsapp',
    name: 'recordatorio',
    status: 'approved',
    headerType: 'image',
    headerMediaUrl: 'https://example.com/public/media/header.jpg',
    body: 'Hola {{nombre}}, este es tu recordatorio.',
  });
  const patient = await Patient.create({ clinic: clinicId, firstName: 'Marta', lastName: 'Ruiz', phone: '0990000000' });

  const mock = installFetchMock(async () => ({ ok: true, json: async () => ({ recipient_id: 'PSID', message_id: 'mid_t1' }) }));
  try {
    const r = await messaging.send({
      clinicId, channel: 'messenger', conversation: conv, to: conv.phone, patient,
      template: { name: 'recordatorio', language: 'es' },
      background: false,
    });
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(mock.calls.length, 2, 'debe mandar la cabecera (adjunto) y el texto en dos llamadas');
    assert.deepEqual(mock.calls[0].body.message.attachment, {
      type: 'image',
      payload: { url: 'https://example.com/public/media/header.jpg' },
    });
    // Patient.firstName se normaliza a MAYÚSCULAS en el modelo (setter propio).
    assert.equal(mock.calls[1].body.message.text, 'Hola MARTA, este es tu recordatorio.');
  } finally {
    mock.restore();
  }
});


test('Instagram: grabación de navegador y reintento entregan por HTTP M4A/AAC, nunca Ogg ni MP3', async () => {
  const { spawnSync } = require('node:child_process');
  const express = require('express');
  const { once } = require('node:events');
  const { resolveFfmpegPath } = require('../utils/audioTranscode');
  const chat = require('../controllers/chatController');
  const media = require('../controllers/mediaController');
  const { clinicId, userId } = await H.seedClinic();
  const conv = await seedChannel(clinicId, 'instagram');
  // 76 s: misma duración que la nota del incidente. Chrome graba WebM/Opus.
  const generated = spawnSync(resolveFfmpegPath(), ['-f', 'lavfi', '-i', 'sine=frequency=440:duration=76', '-c:a', 'libopus', '-f', 'webm', 'pipe:1']);
  assert.equal(generated.status, 0);
  const app = express();
  app.get('/api/public/media/:id', media.serve);
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  const previousBase = process.env.PUBLIC_API_URL;
  process.env.PUBLIC_API_URL = `${base}/api`;
  const nativeFetch = global.fetch;
  // Meta sigue simulado, pero descarga los bytes desde el endpoint HTTP REAL.
  const mock = installFetchMock(async (body, callNumber) => {
    const attachment = body.message.attachment;
    if (!attachment) return { ok: true, json: async () => ({ message_id: `mid_text_${callNumber}` }) };
    assert.equal(attachment.type, 'audio');
    const response = await nativeFetch(attachment.payload.url);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('content-type'), 'audio/mp4');
    const bytes = Buffer.from(await response.arrayBuffer());
    assert.equal(Number(response.headers.get('content-length')), bytes.length);
    assert.equal(bytes.subarray(4, 8).toString(), 'ftyp', 'contenedor MP4/M4A real');
    assert.ok(bytes.indexOf('moov') < bytes.indexOf('mdat'), 'cabecera disponible antes del audio para descarga progresiva');
    const probe = spawnSync(resolveFfmpegPath(), ['-i', 'pipe:0', '-f', 'null', '-'], { input: bytes });
    assert.equal(probe.status, 0, String(probe.stderr));
    assert.match(probe.stderr.toString(), /Audio: aac \(LC\)/, 'codec AAC-LC admitido por Instagram');
    assert.match(probe.stderr.toString(), /Duration: 00:01:16\./);
    const range = await nativeFetch(attachment.payload.url, { headers: { Range: 'bytes=0-63' } });
    assert.equal(range.status, 206);
    assert.deepEqual(Buffer.from(await range.arrayBuffer()), bytes.subarray(0, 64));
    return { ok: true, json: async () => ({ message_id: `mid_audio_${callNumber}` }) };
  });
  try {
    const uploadReq = H.mockReq(clinicId, userId, { name: 'nota.webm' });
    uploadReq.file = { buffer: generated.stdout, mimetype: 'audio/webm;codecs=opus', originalname: 'nota.webm' };
    const uploaded = await H.runController(chat.uploadSavedReplyMedia, uploadReq);
    assert.equal(uploaded.statusCode, 201, JSON.stringify(uploaded.payload));
    const originalUrl = uploaded.payload.url;
    const original = await nativeFetch(originalUrl);
    assert.equal(original.headers.get('content-type'), 'audio/ogg');
    await original.arrayBuffer();
    // Mismo endpoint y modo en segundo plano usados por enviar y «Reintentar».
    for (let attempt = 0; attempt < 2; attempt++) {
      const sent = await H.runController(chat.sendMessage, H.mockReq(clinicId, userId, {
        body: attempt ? '[nota de voz]' : '', mediaUrl: originalUrl, mediaType: 'audio',
      }, { params: { id: String(conv._id) } }));
      assert.equal(sent.statusCode, 201, JSON.stringify(sent.payload));
      await H.waitForStatus(sent.payload._id, 'sent', 10000);
      assert.notEqual(mock.calls[attempt].body.message.attachment.payload.url, originalUrl);
    }
  } finally {
    mock.restore();
    if (previousBase === undefined) delete process.env.PUBLIC_API_URL;
    else process.env.PUBLIC_API_URL = previousBase;
    await new Promise((resolve) => server.close(resolve));
  }
});

test('Instagram no llama a Meta si el audio local está dañado', async () => {
  const { clinicId } = await H.seedClinic();
  const conv = await seedChannel(clinicId, 'instagram');
  const stored = await require('../utils/chatMedia').storeBufferMedia({ clinicId, buffer: Buffer.from('OggS corrupto'), mimeType: 'audio/ogg', name: 'roto.ogg' });
  const mock = installFetchMock(async () => { throw new Error('No debe llamar a Meta'); });
  try {
    const result = await messaging.send({ clinicId, channel: 'instagram', conversation: conv, to: conv.phone, body: '', mediaUrl: `https://example.com/api/public/media/${stored.id}`, mediaType: 'audio', background: false });
    assert.equal(result.ok, false);
    assert.equal(result.message.deliveryStatus, 'failed');
    assert.match(result.message.errorMessage, /convertir el audio para Instagram/);
    assert.equal(mock.calls.length, 0);
  } finally { mock.restore(); }
});
