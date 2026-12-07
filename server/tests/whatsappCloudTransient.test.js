/**
 * CAÍDAS MOMENTÁNEAS DE META NO DEBEN DEJAR EL MENSAJE «NO SE ENVIÓ».
 *
 * CASO REAL (dic-2026): dos plantillas por «Recepcion 4» quedaron fallidas en el
 * mismo minuto con «(#2) Service temporarily unavailable» y «(#131000) Something
 * went wrong». Son tropiezos de Meta: la respuesta no trae wamid (no aceptó el
 * mensaje) y reintentar a los segundos lo envía sin duplicar.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const wa = require('../utils/whatsappCloud');

const creds = { accessToken: 'tok', phoneNumberId: '123' };
const payload = { messaging_product: 'whatsapp', to: '593999999999', type: 'text', text: { body: 'hola' } };
const NO_WAIT = { retryDelaysMs: [0, 0] };
const realFetch = global.fetch;

function mockFetch(responses) {
  let calls = 0;
  global.fetch = async () => {
    const r = responses[Math.min(calls, responses.length - 1)];
    calls += 1;
    if (r instanceof Error) throw r;
    return { ok: r.status < 400, status: r.status, json: async () => r.body };
  };
  return () => calls;
}

const metaErr = (status, code, message) => ({ status, body: { error: { code, message } } });
const okResp = { status: 200, body: { messages: [{ id: 'wamid.X' }] } };

test.after(() => { global.fetch = realFetch; });

test('#2 «Service temporarily unavailable» se reintenta y sale', async () => {
  const calls = mockFetch([metaErr(503, 2, '(#2) Service temporarily unavailable'), okResp]);
  const r = await wa.postToMeta(creds, payload, NO_WAIT);
  assert.equal(r.ok, true);
  assert.equal(r.data.messages[0].id, 'wamid.X');
  assert.equal(calls(), 2);
});

test('#131000 «Something went wrong» se reintenta hasta 3 intentos y luego queda marcado transitorio', async () => {
  const calls = mockFetch([metaErr(500, 131000, '(#131000) Something went wrong')]);
  const r = await wa.postToMeta(creds, payload, NO_WAIT);
  assert.equal(r.ok, false);
  assert.equal(r.transient, true);
  assert.equal(r.data.error.code, 131000, 'el código de Meta se conserva para la burbuja');
  assert.equal(calls(), 3);
});

test('un error DEL MENSAJE (ventana 24h, 131047) no se reintenta', async () => {
  const calls = mockFetch([metaErr(400, 131047, 'Re-engagement message')]);
  const r = await wa.postToMeta(creds, payload, NO_WAIT);
  assert.equal(r.ok, false);
  assert.equal(r.transient, false);
  assert.equal(calls(), 1);
});

test('límite de ritmo (130429) no se reintenta en segundos', async () => {
  const calls = mockFetch([metaErr(400, 130429, 'Rate limit hit')]);
  const r = await wa.postToMeta(creds, payload, NO_WAIT);
  assert.equal(r.transient, false);
  assert.equal(calls(), 1);
});

test('is_transient de Meta se respeta aunque el código no esté en la lista', async () => {
  const calls = mockFetch([{ status: 500, body: { error: { code: 99999, is_transient: true, message: 'x' } } }, okResp]);
  const r = await wa.postToMeta(creds, payload, NO_WAIT);
  assert.equal(r.ok, true);
  assert.equal(calls(), 2);
});

test('error de red al CONECTAR se reintenta; un corte a mitad (ECONNRESET) no (podría duplicar)', async () => {
  const refused = Object.assign(new Error('fetch failed'), { cause: { code: 'ECONNREFUSED' } });
  let calls = mockFetch([refused, okResp]);
  assert.equal((await wa.postToMeta(creds, payload, NO_WAIT)).ok, true);
  assert.equal(calls(), 2);

  const reset = Object.assign(new Error('fetch failed'), { cause: { code: 'ECONNRESET' } });
  calls = mockFetch([reset, okResp]);
  const r = await wa.postToMeta(creds, payload, NO_WAIT);
  assert.equal(r.ok, false);
  assert.equal(calls(), 1);
});
