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
test.before(async () => H.startDb());
test.after(async () => { await H.stopDb(); invalidateCompanyCache(); });
test.beforeEach(async () => { await H.resetDb(); invalidateCompanyCache(); });

async function seed() {
  const { clinicId } = await H.seedClinic();
  await Clinic.create({ _id: clinicId, name: 'Central' });
  const user = await User.create({ name: 'Call center', email: 'call@test.com', password: 'secret123', clinics: [{ clinic: clinicId, role: 'call_center' }] });
  const patient = await Patient.create({ clinic: clinicId, firstName: 'Paciente', lastName: 'Prueba', cedula: '0102030405' });
  const product = await H.makeProduct(clinicId, { name: 'Consulta', category: 'servicio', unlimited: true, salePrice: 50, taxCategory: 'IVA_0', taxRate: 0 });
  const service = await Service.create({ clinic: clinicId, name: 'Consulta', slug: 'consulta', product: product._id });
  const req = (body = {}, extra = {}) => ({ ...H.mockReq(clinicId, user._id, body, { role: 'call_center', ...extra }), user });
  const create = (extra = {}) => H.runController(appts.createAppointment, req({ patient: patient._id, serviceItem: String(service._id), date: H.docDate(1).toLocaleDateString('en-CA', { timeZone: 'America/Guayaquil' }), startTime: '10:00', agreedValue: 50, advancePayment: 'total', advanceMethod: 'efectivo', ...extra }));
  const bill = (a, payments = [{ method: 'anticipo', amount: 50 }]) => {
    const r = req({ date: H.docDate(), patient: String(patient._id), appointment: String(a._id), clientName: 'Paciente Prueba', clientCedula: patient.cedula, items: [{ product: String(product._id), quantity: 1 }], payments }, { role: 'admin' });
    r.user = { ...user.toObject(), canBill: false, isSuperAdmin: true };
    return H.runController(sales.createSale, r);
  };
  return { clinicId, user, patient, product, service, req, create, bill };
}

test('call center crea una cita prepagada: saldo y asiento, sin factura; se aplica al cobrar una sola vez', async () => {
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
