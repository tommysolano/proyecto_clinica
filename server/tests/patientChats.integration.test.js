const test = require('node:test');
const assert = require('node:assert/strict');
const H = require('./_integrationHelpers');
const chat = require('../controllers/chatController');
const router = require('../routes/chats');
const Conversation = require('../models/Conversation');
const Patient = require('../models/Patient');
const Clinic = require('../models/Clinic');
const User = require('../models/User');
const WhatsappAccount = require('../models/WhatsappAccount');
const callCenterScope = require('../middleware/callCenterScope');
const { clearCache } = require('../utils/callCenterClinic');
const oid = () => new H.mongoose.Types.ObjectId();

test.before(async () => { await H.startDb(); });
test.after(async () => { await H.stopDb(); clearCache(); });
test.beforeEach(async () => { await H.resetDb(); clearCache(); });

async function seed() {
  const clinic = await Clinic.create({ name: 'Call center' });
  const userId = oid();
  const patient = await Patient.create({ clinic: clinic._id, firstName: 'Ana', lastName: 'Pérez', phone: '0991234567' });
  const req = (role = 'call_center', patientId = patient._id) => H.mockReq(clinic._id, userId, {}, { role, params: { patientId: String(patientId) } });
  return { clinic, patient, userId, req };
}

test('lista cero, uno y varios chats vinculados, incluidos cerrados; no busca por teléfono ni crea chats', async () => {
  const s = await seed();
  assert.deepEqual((await H.runController(chat.listPatientConversations, s.req())).payload.items, []);
  const first = await Conversation.create({ clinic: s.clinic._id, patient: s.patient._id, phone: '593991234567', lastMessageAt: new Date('2026-01-01') });
  assert.equal((await H.runController(chat.listPatientConversations, s.req())).payload.items.length, 1);
  const second = await Conversation.create({ clinic: s.clinic._id, patient: s.patient._id, phone: 'ig-ana', channel: 'instagram', externalUsername: 'ana', status: 'closed', lastMessageAt: new Date('2026-02-01') });
  await Conversation.create({ clinic: s.clinic._id, patient: oid(), phone: '593998888888' });
  await Conversation.create({ clinic: s.clinic._id, phone: '0991234567' });
  await Conversation.create({ clinic: oid(), patient: s.patient._id, phone: '593991234567' });
  const result = await H.runController(chat.listPatientConversations, s.req());
  assert.equal(result.statusCode, 200, JSON.stringify(result.payload));
  assert.deepEqual(result.payload.items.map((r) => String(r._id)), [String(second._id), String(first._id)]);
  assert.equal(await Conversation.countDocuments(), 5);
});

test('incluye datos para distinguir canal, agente y número de atención sin exponer credenciales', async () => {
  const s = await seed();
  const agent = await User.create({ name: 'Asesora Ana', email: 'agent@t.com', password: 'secret123', clinics: [{ clinic: s.clinic._id, role: 'call_center' }] });
  const account = await WhatsappAccount.create({ label: 'Número principal', connectionType: 'qr', connectedPhone: '593999999999', accessToken: 'no-exponer' });
  await Conversation.create({ clinic: s.clinic._id, patient: s.patient._id, phone: '593991234567', assignedTo: agent._id, whatsappAccount: account._id });
  const result = await H.runController(chat.listPatientConversations, s.req());
  assert.equal(result.statusCode, 200, JSON.stringify(result.payload));
  assert.equal(result.payload.items[0].assignedTo.name, 'Asesora Ana');
  assert.equal(result.payload.items[0].whatsappAccount.label, 'Número principal');
  assert.equal(result.payload.items[0].whatsappAccount.accessToken, undefined);
  assert.equal(result.payload.items[0].assignedTo.password, undefined);
});

test('el acceso desde el paciente conserva los candados de workflow y la visibilidad de la bandeja', async () => {
  const s = await seed();
  const otherAgent = oid();
  const shared = await Conversation.create({ clinic: s.clinic._id, patient: s.patient._id, phone: '1', assignedTo: otherAgent });
  const mine = await Conversation.create({ clinic: s.clinic._id, patient: s.patient._id, phone: '2', workflowRestrictedTo: s.userId, workflowRestrictionActive: true });
  await Conversation.create({ clinic: s.clinic._id, patient: s.patient._id, phone: '3', workflowRestrictedTo: otherAgent, workflowRestrictionActive: true });
  const result = await H.runController(chat.listPatientConversations, s.req());
  assert.deepEqual(new Set(result.payload.items.map((r) => String(r._id))), new Set([String(shared._id), String(mine._id)]));
  for (const role of ['admin', 'administrador', 'marketing']) assert.equal((await H.runController(chat.listPatientConversations, s.req(role))).payload.items.length, 3);
});

test('usa la sede global del CRM aunque el perfil se abra desde otra sucursal', async () => {
  const s = await seed();
  const branch = await Clinic.create({ name: 'Otra sucursal' });
  await Conversation.create({ clinic: s.clinic._id, patient: s.patient._id, phone: '593991234567' });
  const req = s.req(); req.clinicId = branch._id;
  let next = false;
  await callCenterScope(req, {}, () => { next = true; });
  assert.equal(next, true);
  const result = await H.runController(chat.listPatientConversations, req);
  assert.equal(result.statusCode, 200, JSON.stringify(result.payload));
  assert.equal(result.payload.items.length, 1);
});

test('valida pacientes y protege la ruta y el controlador para roles sin acceso al CRM', async () => {
  const s = await seed();
  assert.equal((await H.runController(chat.listPatientConversations, s.req('admin', 'inválido'))).statusCode, 400);
  assert.equal((await H.runController(chat.listPatientConversations, s.req('admin', oid()))).statusCode, 404);
  const route = router.stack.find((l) => l.route?.path === '/patient/:patientId').route;
  for (const role of ['doctor', 'cajero', 'enfermero', 'contabilidad']) {
    assert.equal((await H.runController(chat.listPatientConversations, s.req(role))).statusCode, 403);
    let allowed = false;
    let status;
    const res = { status(c) { status = c; return this; }, json() {} };
    route.stack[0].handle(s.req(role), res, () => { allowed = true; });
    assert.equal(allowed, false);
    assert.equal(status, 403);
  }
  const req = s.req('doctor'); req.user.isSuperAdmin = true;
  assert.equal((await H.runController(chat.listPatientConversations, req)).statusCode, 200);
});
