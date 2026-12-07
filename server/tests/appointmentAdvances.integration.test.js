const test = require('node:test');
const assert = require('node:assert/strict');
const H = require('./_integrationHelpers');
const Appointment = require('../models/Appointment');
const Patient = require('../models/Patient');
const User = require('../models/User');
const Payment = require('../models/Payment');
const PatientCredit = require('../models/PatientCredit');
const CashClosing = require('../models/CashClosing');
const Punto = require('../models/PuntoEmision');
const Clinic = require('../models/Clinic');
const Service = require('../models/AppointmentServiceItem');
const Sale = require('../models/Sale');
const appts = require('../controllers/appointmentController');
const patients = require('../controllers/patientController');
const sales = require('../controllers/saleController');
const caja = require('../controllers/cashClosingController');
const advances = require('../services/appointmentAdvances');
const { saldoDisponible } = require('../utils/saldoAFavor');
const { invalidateCompanyCache } = require('../utils/companies');
const Conversation = require('../models/Conversation');
const Message = require('../models/Message');
const review = require('../controllers/appointmentAdvanceReviewController');
test.before(async () => H.startDb());
test.after(async () => { await H.stopDb(); invalidateCompanyCache(); });
test.beforeEach(async () => { await H.resetDb(); invalidateCompanyCache(); });

async function seed({ role = 'admin' } = {}) {
  const { clinicId } = await H.seedClinic();
  await Clinic.create({ _id: clinicId, name: 'Central' });
  const user = await User.create({ name: 'Call center', email: 'call@test.com', password: 'secret123', clinics: [{ clinic: clinicId, role: 'call_center' }] });
  const patient = await Patient.create({ clinic: clinicId, firstName: 'Paciente', lastName: 'Prueba', cedula: '0102030405' });
  const product = await H.makeProduct(clinicId, { name: 'Consulta', category: 'servicio', unlimited: true, salePrice: 50, taxCategory: 'IVA_0', taxRate: 0 });
  const service = await Service.create({ clinic: clinicId, name: 'Consulta', slug: 'consulta', product: product._id });
  const req = (body = {}, extra = {}) => ({ ...H.mockReq(clinicId, user._id, body, { role, ...extra }), user });
  const create = (extra = {}) => H.runController(appts.createAppointment, req({ patient: patient._id, serviceItem: String(service._id), date: H.docDate(1).toLocaleDateString('en-CA', { timeZone: 'America/Guayaquil' }), startTime: '10:00', agreedValue: 50, advancePayment: 'total', advanceMethod: 'efectivo', ...extra }));
  const bill = (a, payments = [{ method: 'anticipo', amount: 50 }]) => {
    const r = req({ date: H.docDate(), patient: String(patient._id), appointment: String(a._id), clientName: 'Paciente Prueba', clientCedula: patient.cedula, items: [{ product: String(product._id), quantity: 1 }], payments }, { role: 'admin' });
    r.user = { ...user.toObject(), canBill: false, isSuperAdmin: true };
    return H.runController(sales.createSale, r);
  };
  return { clinicId, user, patient, product, service, req, create, bill };
}

test('caja registra un anticipo verificado: saldo y asiento, sin factura; se aplica al cobrar una sola vez', async () => {
  const s = await seed();
  const created = await s.create();
  assert.equal(created.statusCode, 201, JSON.stringify(created.payload));
  const a = await Appointment.findById(created.payload._id);
  assert.ok(a.advancePaymentRef);
  assert.equal(await saldoDisponible(s.clinicId, s.patient._id), 50);
  assert.equal(await Payment.countDocuments(), 1);
  assert.equal(await Sale.countDocuments(), 0);
  const receipt = await Payment.findById(a.advancePaymentRef);
  assert.equal(receipt.total, 50);
  assert.equal(receipt.method, 'EFECTIVO');
  assert.equal(await H.accountBalanceByCode(s.clinicId, '1.1.01.01'), 50);
  const profile = await H.runController(patients.getSaldoAFavor, s.req({}, { params: { id: String(s.patient._id) } }));
  assert.equal(profile.payload.saldo, 50);
  assert.equal(profile.payload.pendingAdvances.length, 0);
  const updated = await H.runController(appts.updateAppointment, s.req({ reason: 'Nueva observación', agreedValue: 50, advancePayment: 'total', advanceMethod: 'efectivo', advancePaymentRef: s.patient._id, $set: { advancePaymentRef: s.patient._id, advanceAmount: 999 } }, { params: { id: String(a._id) } }));
  assert.equal(updated.statusCode, 200, JSON.stringify(updated.payload));
  assert.equal(await Payment.countDocuments(), 1, 'editar o reenviar los mismos datos no duplica');
  assert.equal(String((await Appointment.findById(a._id)).advancePaymentRef), String(a.advancePaymentRef), 'el enlace contable no se puede inyectar por el formulario');
  const sold = await s.bill(a);
  assert.equal(sold.statusCode, 201, JSON.stringify(sold.payload));
  assert.equal(await saldoDisponible(s.clinicId, s.patient._id), 0);
  assert.equal(await H.accountBalanceByCode(s.clinicId, '1.1.01.01'), 50, 'no se recibe efectivo dos veces');
  const edit = await H.runController(appts.updateServiceAndValue, s.req({ agreedValue: 60, advancePayment: 'total', advanceMethod: 'efectivo' }, { role: 'admin', params: { id: String(a._id) } }));
  assert.equal(edit.statusCode, 400, JSON.stringify(edit.payload));
  assert.equal(await saldoDisponible(s.clinicId, s.patient._id), 0);
  assert.equal((await H.assertLedgerBalanced(s.clinicId)).balanced, true);
});

test('anticipo sin método queda pendiente, bloquea otro cobro y puede verificarse sin duplicarse', async () => {
  const s = await seed();
  const created = await s.create({ advanceMethod: '' });
  assert.equal(created.statusCode, 201);
  const a = await Appointment.findById(created.payload._id);
  assert.equal(await saldoDisponible(s.clinicId, s.patient._id), 0);
  assert.equal((await advances.pending(s.clinicId, s.patient._id)).length, 1);
  const denied = await s.bill(a, [{ method: 'efectivo', amount: 50 }]);
  assert.equal(denied.statusCode, 409, JSON.stringify(denied.payload));
  assert.equal(await Sale.countDocuments(), 0);
  a.advanceMethod = 'transferencia';
  await advances.saveAppointment(a, s.req(), { confirmLegacy: true });
  const again = await Appointment.findById(a._id);
  await advances.saveAppointment(again, s.req(), { confirmLegacy: true });
  assert.equal(await Payment.countDocuments(), 1);
  assert.equal(await saldoDisponible(s.clinicId, s.patient._id), 50);
  assert.equal(await H.accountBalanceByCode(s.clinicId, '1.1.01.03'), 50);
  assert.equal((await advances.pending(s.clinicId, s.patient._id)).length, 0);
});

test('corregir un abono no consumido revierte y vuelve a registrar; los cambios fallidos son atómicos', async () => {
  const s = await seed();
  const created = await s.create({ advancePayment: 'abono', advanceAmount: 20 });
  const a = await Appointment.findById(created.payload._id);
  a.advanceAmount = 30;
  await advances.saveAppointment(a, s.req());
  assert.equal(await saldoDisponible(s.clinicId, s.patient._id), 30);
  assert.equal(await Payment.countDocuments({ status: 'REGISTRADO' }), 1);
  assert.equal(await Payment.countDocuments({ status: 'ANULADO' }), 1);
  const other = await Patient.create({ clinic: s.clinicId, firstName: 'Otro paciente' });
  const doc = await Appointment.findById(a._id);
  doc.patient = other._id;
  await assert.rejects(advances.saveAppointment(doc, s.req()), /antes de cambiar el paciente/);
  assert.equal(String((await Appointment.findById(a._id)).patient), String(s.patient._id));
  assert.equal(await saldoDisponible(s.clinicId, s.patient._id), 30);
  assert.equal((await H.assertLedgerBalanced(s.clinicId)).balanced, true);
});

test('caja cerrada impide registrar dinero de un punto; con caja abierta el anticipo entra en el cuadre', async () => {
  const s = await seed();
  const p = await Punto.create({ clinic: s.clinicId, establecimiento: '001', codigo: '009', usuario: s.user._id });
  const failed = await s.create();
  assert.equal(failed.statusCode, 409, JSON.stringify(failed.payload));
  assert.equal(await Appointment.countDocuments(), 0);
  assert.equal(await Payment.countDocuments(), 0);
  const box = await CashClosing.create({ clinic: s.clinicId, date: H.docDate(), openedAt: new Date(), openedBy: s.user._id, puntoEmision: p._id, status: 'ABIERTA' });
  const created = await s.create();
  assert.equal(created.statusCode, 201, JSON.stringify(created.payload));
  const current = await H.runController(caja.current, s.req({}, { role: 'admin' }));
  assert.equal(current.payload.live.expectedCash, 50);
  assert.equal(current.payload.live.byMethod.efectivo, 50);
  const status = await H.runController(caja.sessionStatus, s.req());
  assert.equal(String(status.payload.open._id), String(box._id));
  assert.ok(status.payload.puntoEmision);
});

test('los prepagos históricos ya facturados no se convierten en saldo nuevo', async () => {
  const s = await seed();
  const created = await s.create({ advancePayment: '', advanceMethod: '' });
  const a = await Appointment.findById(created.payload._id);
  const sale = await s.bill(a, [{ method: 'efectivo', amount: 50 }]);
  assert.equal(sale.statusCode, 201, JSON.stringify(sale.payload));
  await Appointment.updateOne({ _id: a._id }, { $set: { advancePayment: 'total', advanceAmount: 50, advanceMethod: 'efectivo' } });
  assert.equal((await advances.pending(s.clinicId, s.patient._id)).length, 0);
  const historical = await Appointment.findById(a._id);
  await assert.rejects(advances.saveAppointment(historical, s.req(), { confirmLegacy: true }), /ya tiene una venta/);
  assert.equal(await saldoDisponible(s.clinicId, s.patient._id), 0);
  assert.equal(await PatientCredit.countDocuments(), 0);
});

test('dos verificaciones simultáneas de un anticipo solo crean un cobro y un saldo', async () => {
  const s = await seed();
  const c = await s.create({ advanceMethod: '' });
  const [a, b] = await Promise.all([Appointment.findById(c.payload._id), Appointment.findById(c.payload._id)]);
  a.advanceMethod = 'efectivo'; b.advanceMethod = 'efectivo';
  const result = await Promise.allSettled([advances.saveAppointment(a, s.req(), { confirmLegacy: true }), advances.saveAppointment(b, s.req(), { confirmLegacy: true })]);
  assert.ok(result.some((r) => r.status === 'fulfilled'));
  assert.equal(await Payment.countDocuments({ status: 'REGISTRADO' }), 1);
  assert.equal(await saldoDisponible(s.clinicId, s.patient._id), 50);
  assert.equal(await H.accountBalanceByCode(s.clinicId, '1.1.01.01'), 50);
});

test('anular el anticipo desde Cobros también quita la marca de pagado de la cita', async () => {
  const s = await seed();
  const c = await s.create();
  const a = await Appointment.findById(c.payload._id);
  const r = await H.runController(require('../controllers/paymentController').void, s.req({}, { role: 'admin', params: { id: String(a.advancePaymentRef) } }));
  assert.equal(r.statusCode, 200, JSON.stringify(r.payload));
  const after = await Appointment.findById(a._id);
  assert.equal(after.advancePayment, '');
  assert.equal(after.paidInAdvance, false);
  assert.equal(await saldoDisponible(s.clinicId, s.patient._id), 0);
  assert.equal(await H.accountBalanceByCode(s.clinicId, '1.1.01.01'), 0);
});

test('crear el prepago con doctor asignado conserva la cola y no duplica el recibo al guardar otra vez', async () => {
  const s = await seed();
  const doctor = await User.create({ name: 'Doctora', email: 'doctor@t.com', password: 'secret123', clinics: [{ clinic: s.clinicId, role: 'doctor' }] });
  const c = await s.create({ steps: [{ kind: 'doctor', user: String(doctor._id) }] });
  assert.equal(c.statusCode, 201, JSON.stringify(c.payload));
  const a = await Appointment.findById(c.payload._id);
  assert.equal(a.turns.length, 1);
  assert.ok(a.advancePaymentRef);
  assert.equal(await Payment.countDocuments(), 1);
  assert.equal(await saldoDisponible(s.clinicId, s.patient._id), 50);
});

test('reagendar en otra sucursal de la misma empresa conserva el anticipo y no lo cobra otra vez', async () => {
  const s = await seed();
  const company = new H.mongoose.Types.ObjectId();
  await Clinic.updateOne({ _id: s.clinicId }, { $set: { company } });
  const branch = await Clinic.create({ name: 'Extensión', company });
  invalidateCompanyCache();
  const c = await s.create();
  const a = await Appointment.findById(c.payload._id);
  a.clinic = branch._id;
  await advances.saveAppointment(a, s.req());
  assert.equal(await Payment.countDocuments(), 1);
  assert.equal(await saldoDisponible(branch._id, s.patient._id), 50);
  const foreign = await Clinic.create({ name: 'Otra empresa', company: new H.mongoose.Types.ObjectId() });
  invalidateCompanyCache();
  const b = await Appointment.findById(a._id);
  b.clinic = foreign._id;
  await assert.rejects(advances.saveAppointment(b, s.req()), /antes de cambiar/);
});

async function reportedPayment() {
  const s = await seed({ role: 'call_center' });
  const conversation = await Conversation.create({ clinic: s.clinicId, patient: s.patient._id, phone: '593999001122', contactName: 'Paciente Prueba' });
  const c = await s.create({ advanceMethod: 'transferencia' });
  assert.equal(c.statusCode, 201, JSON.stringify(c.payload));
  const appointment = await Appointment.findById(c.payload._id);
  appointment.conversation = conversation._id;
  await appointment.save();
  await Message.create({ clinic: s.clinicId, conversation: conversation._id, direction: 'in', body: 'Adjunto mi pago', mediaType: 'image', mediaUrl: '/api/public/media/receipt' });
  const request = (body = {}, extra = {}) => s.req({ conversation: String(conversation._id), amount: 50, advanceMethod: 'transferencia', reviewed: true, ...body },
    { role: 'cajero', params: { id: String(s.patient._id), appointmentId: String(appointment._id) }, query: {}, ...extra });
  return { ...s, conversation, appointment, request };
}

test('el pago nuevo de call center espera revisión del chat; confirmar crea un único saldo y conserva responsable y origen', async () => {
  const s = await reportedPayment();
  assert.equal(s.appointment.advancePaymentRef, null);
  assert.equal(await saldoDisponible(s.clinicId, s.patient._id), 0);
  assert.equal((await advances.pending(s.clinicId, s.patient._id)).length, 1);
  const chat = await H.runController(review.chat, s.request());
  assert.equal(chat.statusCode, 200, JSON.stringify(chat.payload));
  assert.equal(String(chat.payload.conversation), String(s.conversation._id));
  assert.equal(chat.payload.messages[0].mediaType, 'image');
  assert.equal(chat.payload.messages[0].mediaUrl, '/api/public/media/receipt');
  const confirmed = await H.runController(review.confirm, s.request());
  assert.equal(confirmed.statusCode, 200, JSON.stringify(confirmed.payload));
  assert.equal(await saldoDisponible(s.clinicId, s.patient._id), 50);
  const a = await Appointment.findById(s.appointment._id);
  assert.equal(String(a.advanceVerifiedBy), String(s.user._id));
  assert.equal(String(a.advanceVerifiedConversation), String(s.conversation._id));
  assert.ok(a.advanceVerifiedAt);
  const again = await H.runController(review.confirm, s.request());
  assert.equal(again.statusCode, 200);
  assert.equal(again.payload.alreadyConfirmed, true);
  assert.equal(await Payment.countDocuments(), 1);
  assert.equal((await advances.pending(s.clinicId, s.patient._id)).length, 0);
  const edit = await Appointment.findById(a._id);
  edit.advanceAmount = 30;
  await assert.rejects(advances.saveAppointment(edit, s.req()), /ya fue confirmado/);
  assert.equal(await saldoDisponible(s.clinicId, s.patient._id), 50);
});

test('el corte es medianoche de Ecuador: la fecha del pago manda y editar notas no reactiva pendientes antiguos', async () => {
  const s = await seed({ role: 'call_center' });
  const c = await s.create({ advanceMethod: '' });
  const old = await Appointment.findById(c.payload._id);
  const before = new Date('2026-12-07T04:59:59.999Z');
  await Appointment.collection.updateOne({ _id: old._id }, { $set: { createdAt: before, advanceReportedAt: before, date: H.docDate(30) } });
  assert.equal((await advances.pending(s.clinicId, s.patient._id)).length, 0);
  const notes = await Appointment.findById(old._id);
  notes.reason = 'Corrijo solamente una observación';
  await advances.saveAppointment(notes, s.req());
  assert.equal((await advances.pending(s.clinicId, s.patient._id)).length, 0);
  const billed = await s.bill(notes, [{ method: 'efectivo', amount: 50 }]);
  assert.equal(billed.statusCode, 201, JSON.stringify(billed.payload));
  assert.equal(await saldoDisponible(s.clinicId, s.patient._id), 0);
  await Sale.deleteMany({});
  await Appointment.collection.updateOne({ _id: old._id }, { $set: { advanceReportedAt: advances.REVIEW_START, date: H.docDate(-30) } });
  assert.equal((await advances.pending(s.clinicId, s.patient._id)).length, 1, 'incluye el instante inicial aunque la cita tenga fecha pasada');
  await Appointment.collection.updateOne({ _id: old._id }, { $set: { advanceReportedAt: null, createdAt: before } });
  assert.equal((await advances.pending(s.clinicId, s.patient._id)).length, 0);
  await Appointment.collection.updateOne({ _id: old._id }, { $set: { createdAt: advances.REVIEW_START } });
  assert.equal((await advances.pending(s.clinicId, s.patient._id)).length, 1, 'compatibilidad con pagos del día sin el campo nuevo');
});

test('corregir la forma de pago desde agenda no evita la verificación pendiente del call center', async () => {
  const s = await seed({ role: 'call_center' });
  const c = await s.create();
  const a = await Appointment.findById(c.payload._id);
  assert.equal(a.advanceNeedsReview, true);
  a.advanceMethod = 'transferencia';
  await advances.saveAppointment(a, s.req({}, { role: 'cajero' }));
  assert.equal(await Payment.countDocuments(), 0);
  assert.equal(await saldoDisponible(s.clinicId, s.patient._id), 0);
  // Registros de hoy anteriores a este campo también conservan el origen CRM.
  await Appointment.updateOne({ _id: a._id }, { $unset: { advanceNeedsReview: 1 } });
  const older = await Appointment.findById(a._id);
  older.advanceMethod = 'tarjeta_credito';
  await advances.saveAppointment(older, s.req({}, { role: 'cajero' }));
  assert.equal(await Payment.countDocuments(), 0);
});

test('la revisión no permite chats ajenos, pacientes ni empresas distintos, y exige importe y verificación explícita', async () => {
  const s = await reportedPayment();
  const stranger = await Conversation.create({ clinic: s.clinicId, phone: '593999999777' });
  assert.equal((await H.runController(review.chat, s.request({}, { query: { conversation: String(stranger._id) } }))).statusCode, 403);
  assert.equal((await H.runController(review.confirm, s.request({ conversation: String(stranger._id) }))).statusCode, 403);
  assert.equal((await H.runController(review.confirm, s.request({ reviewed: false }))).statusCode, 400);
  assert.equal((await H.runController(review.confirm, s.request({ amount: 35 }))).statusCode, 409);
  const foreign = await Clinic.create({ name: 'Otra empresa', company: new H.mongoose.Types.ObjectId() });
  invalidateCompanyCache();
  assert.equal((await H.runController(review.chat, { ...s.request(), clinicId: foreign._id })).statusCode, 404);
  assert.equal(await Payment.countDocuments(), 0);
});

test('la revisión usa el chat de origen aunque quien pagó haya agendado para otra persona', async () => {
  const s = await reportedPayment();
  const parent = await Patient.create({ clinic: s.clinicId, firstName: 'Madre del paciente' });
  await Conversation.updateOne({ _id: s.conversation._id }, { $set: { patient: parent._id } });
  const r = await H.runController(review.chat, s.request());
  assert.equal(r.statusCode, 200);
  assert.equal(String(r.payload.conversation), String(s.conversation._id));
});

test('mensajes con la misma fecha se paginan sin perder adjuntos y leer no envía mensajes ni limpia pendientes', async () => {
  const s = await reportedPayment();
  await Message.insertMany(Array.from({ length: 90 }, (_, i) => ({ clinic: s.clinicId, conversation: s.conversation._id, direction: 'in', body: `Mensaje ${i}`, createdAt: new Date() })));
  const first = await H.runController(review.chat, s.request());
  assert.equal(first.payload.messages.length, 80);
  assert.ok(first.payload.next);
  const second = await H.runController(review.chat, s.request({}, { query: { before: first.payload.next } }));
  assert.equal(second.payload.messages.length, 11);
  assert.equal(second.payload.next, null);
  const ids = [...first.payload.messages, ...second.payload.messages].map((m) => String(m._id));
  assert.equal(new Set(ids).size, 91);
  assert.equal(await Payment.countDocuments(), 0);
  assert.equal(await Message.countDocuments({ direction: 'out' }), 0);
});

test('dos revisiones simultáneas no duplican el saldo confirmado', async () => {
  const s = await reportedPayment();
  const results = await Promise.all([H.runController(review.confirm, s.request()), H.runController(review.confirm, s.request())]);
  assert.ok(results.some((r) => r.statusCode === 200), JSON.stringify(results));
  assert.equal(await Payment.countDocuments({ status: 'REGISTRADO' }), 1);
  assert.equal(await saldoDisponible(s.clinicId, s.patient._id), 50);
});

test('sin chat de origen se elige un chat del paciente; no se confirma sin conversación ni mensajes', async () => {
  const s = await reportedPayment();
  await Appointment.updateOne({ _id: s.appointment._id }, { $set: { conversation: null } });
  const second = await Conversation.create({ clinic: s.clinicId, patient: s.patient._id, phone: '593999887766' });
  const choices = await H.runController(review.chat, s.request({}, { query: {} }));
  assert.equal(choices.payload.conversations.length, 2);
  assert.equal(choices.payload.conversation, null);
  const noMessages = await H.runController(review.confirm, s.request({ conversation: String(second._id) }));
  assert.equal(noMessages.statusCode, 409);
  const selected = await H.runController(review.confirm, s.request());
  assert.equal(selected.statusCode, 200, JSON.stringify(selected.payload));
});

test('API permite revisar a caja y contabilidad sin conceder envío de mensajes; solo roles financieros confirman', async () => {
  const s = await reportedPayment();
  const express = require('express');
  const jwt = require('jsonwebtoken');
  const oldSecret = process.env.JWT_SECRET;
  process.env.JWT_SECRET = 'test-payment-chat-review';
  const app = express();
  app.use(express.json());
  app.use('/api/patients', require('../routes/patients'));
  app.use('/api/chats', require('../routes/chats'));
  const server = await new Promise((resolve) => { const listener = app.listen(0, '127.0.0.1', () => resolve(listener)); });
  try {
    for (const role of ['cajero', 'contabilidad', 'asistente_contable', 'administrador', 'admin', 'call_center', 'doctor']) {
      const user = await User.create({ name: role, email: `${role}@review.test`, password: 'secret123', clinics: [{ clinic: s.clinicId, role }] });
      const token = jwt.sign({ id: String(user._id), clinicId: String(s.clinicId) }, process.env.JWT_SECRET);
      const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
      const base = `http://127.0.0.1:${server.address().port}`;
      const url = `/api/patients/${s.patient._id}/appointment-advances/${s.appointment._id}`;
      const chat = await fetch(`${base}${url}/chat`, { headers });
      assert.equal(chat.status, role === 'doctor' ? 403 : 200, role);
      if (['cajero', 'contabilidad', 'asistente_contable'].includes(role)) {
        const send = await fetch(`${base}/api/chats/${s.conversation._id}/messages`, { method: 'POST', headers, body: JSON.stringify({ body: 'No autorizado' }) });
        assert.equal(send.status, 403, `${role} no envía`);
      }
      if (['call_center', 'doctor'].includes(role)) {
        const confirm = await fetch(`${base}${url}/confirm`, { method: 'POST', headers, body: JSON.stringify(s.request().body) });
        assert.equal(confirm.status, 403, `${role} no acredita`);
      }
    }
    assert.equal(await Payment.countDocuments(), 0);
    assert.equal(await Message.countDocuments({ direction: 'out' }), 0);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    if (oldSecret === undefined) delete process.env.JWT_SECRET; else process.env.JWT_SECRET = oldSecret;
  }
});

test('la agenda no puede inyectar fecha de corte, chat de origen ni autor de una verificación', async () => {
  const s = await reportedPayment();
  const old = new Date('2026-12-06T12:00:00-05:00');
  await Appointment.collection.updateOne({ _id: s.appointment._id }, { $set: { createdAt: old, advanceReportedAt: old } });
  const r = await H.runController(appts.updateAppointment, s.req({ reason: 'Cambio de observaciones', createdAt: new Date(),
    advanceReportedAt: new Date(), advanceNeedsReview: false, advanceVerifiedAt: new Date(), advanceVerifiedBy: s.user._id,
    advanceVerifiedConversation: s.patient._id, conversation: s.patient._id, advancePaymentRef: s.patient._id,
    $set: { advanceReportedAt: new Date() }, 'advanceVerifiedBy.name': 'Falso',
  }, { params: { id: String(s.appointment._id) } }));
  assert.equal(r.statusCode, 200, JSON.stringify(r.payload));
  const after = await Appointment.findById(s.appointment._id);
  assert.equal(after.advanceReportedAt.getTime(), old.getTime());
  assert.equal(after.createdAt.getTime(), old.getTime());
  assert.equal(String(after.conversation), String(s.conversation._id));
  assert.equal(after.advanceNeedsReview, true);
  assert.equal(after.advanceVerifiedAt, null);
  assert.equal(after.advanceVerifiedBy, null);
  assert.equal(after.advancePaymentRef, null);
  assert.equal((await advances.pending(s.clinicId, s.patient._id)).length, 0);
});

test('un anticipo antiguo sin registro contable no se acredita al reenviar el formulario; un pago nuevo en una cita antigua sí queda por verificar', async () => {
  const s = await seed();
  const c = await s.create({ advanceMethod: '' });
  const old = new Date('2026-12-06T12:00:00-05:00');
  await Appointment.collection.updateOne({ _id: c.payload._id }, { $set: { createdAt: old, advanceReportedAt: old, advanceMethod: 'transferencia' } });
  await advances.updateAppointment({ _id: c.payload._id }, { reason: 'Mismo importe', advanceAmount: 50, advanceMethod: 'transferencia' }, s.req());
  assert.equal(await Payment.countDocuments(), 0);
  assert.equal((await advances.pending(s.clinicId, s.patient._id)).length, 0);
  await advances.updateAppointment({ _id: c.payload._id }, { advanceAmount: 25, advanceMethod: 'transferencia' }, s.req({}, { role: 'call_center' }));
  assert.equal(await Payment.countDocuments(), 0);
  const pending = await advances.pending(s.clinicId, s.patient._id);
  assert.equal(pending.length, 1);
  assert.equal(pending[0].advanceAmount, 25);
  assert.ok(pending[0].advanceReportedAt >= advances.REVIEW_START);
});
