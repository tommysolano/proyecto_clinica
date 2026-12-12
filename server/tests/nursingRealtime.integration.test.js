const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const jwt = require('jsonwebtoken');
const H = require('./_integrationHelpers');
const User = require('../models/User');
const Clinic = require('../models/Clinic');
const realtime = require('../realtime');
let server; let io; let base;
const previousSecret = process.env.JWT_SECRET;

test.before(async () => {
  await H.startDb();
  process.env.JWT_SECRET = 'nursing-realtime-isolated-test';
  server = http.createServer(); io = realtime.init(server);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${server.address().port}/socket.io/?EIO=4&transport=polling`;
});
test.after(async () => {
  await new Promise((resolve) => io.close(resolve));
  if (previousSecret === undefined) delete process.env.JWT_SECRET;
  else process.env.JWT_SECRET = previousSecret;
  await H.stopDb();
});
test.beforeEach(async () => {
  io.disconnectSockets(true);
  await H.resetDb();
  require('../utils/companies').invalidateCompanyCache();
});

async function connect() {
  const central = await Clinic.create({ name: 'Central' });
  const extension = await Clinic.create({ name: 'Extensión' });
  const nurse = await User.create({ name: 'Enrique prueba', email: 'enrique@test.invalid', password: 'prueba123',
    worksInAllClinics: true, activeClinicId: extension._id, clinics: [{ clinic: central._id, role: 'enfermero' }] });
  const opening = await (await fetch(base)).text();
  const engineId = JSON.parse(opening.slice(1)).sid;
  const url = `${base}&sid=${engineId}`;
  const token = jwt.sign({ id: String(nurse._id), clinicId: String(central._id) }, process.env.JWT_SECRET);
  await fetch(url, { method: 'POST', body: `40${JSON.stringify({ token })}` });
  const ack = await (await fetch(url, { signal: AbortSignal.timeout(5000) })).text();
  assert.ok(ack.startsWith('40'), ack);
  const socket = [...io.of('/').sockets.values()].find((s) => String(s.data.user._id) === String(nurse._id));
  assert.ok(socket);
  return { central, extension, nurse, socket, url };
}

test('sesión antigua de Central escucha inmediatamente la sede de trabajo que usa la agenda', async () => {
  const s = await connect();
  assert.ok(s.socket.rooms.has(`clinic:${s.extension._id}`));
  assert.ok(s.socket.rooms.has(`clinic:${s.extension._id}:role:enfermero`));
  assert.ok(!s.socket.rooms.has(`clinic:${s.central._id}`));
  realtime.emitToClinic(s.extension._id, 'appointment:updated', { _id: 'asignacion' });
  const event = await (await fetch(s.url, { signal: AbortSignal.timeout(5000) })).text();
  assert.match(event, /appointment:updated/);
});

test('cambiar la sede de trabajo actualiza todas sus sesiones y solicita refrescar la agenda', async () => {
  const s = await connect();
  s.nurse.activeClinicId = s.central._id; await s.nurse.save();
  realtime.refreshNursingRooms(s.nurse, s.central._id);
  assert.ok(s.socket.rooms.has(`clinic:${s.central._id}:role:enfermero`));
  assert.ok(!s.socket.rooms.has(`clinic:${s.extension._id}`));
  const event = await (await fetch(s.url, { signal: AbortSignal.timeout(5000) })).text();
  assert.match(event, /appointments:refresh/);
  await fetch(s.url, { method: 'POST', body: `42${JSON.stringify(['switch-clinic', String(s.extension._id)])}` });
  assert.ok(!s.socket.rooms.has(`clinic:${s.extension._id}`), 'un evento del navegador no cambia las salas autenticadas');
});
