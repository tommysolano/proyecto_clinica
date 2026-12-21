const test = require('node:test');
const assert = require('node:assert/strict');
const H = require('./_integrationHelpers');
const CashClosing = require('../models/CashClosing');
const Patient = require('../models/Patient');
const User = require('../models/User');
const Clinic = require('../models/Clinic');
const Punto = require('../models/PuntoEmision');
const Sale = require('../models/Sale');
const Appointment = require('../models/Appointment');
const PatientCredit = require('../models/PatientCredit');
const paymentCtrl = require('../controllers/paymentController');
const cash = require('../controllers/cashClosingController');
const { cashSessionPatientCredits } = require('../services/cashSessionPatientCredits');
const { invalidateCompanyCache } = require('../utils/companies');

test.before(H.startDb);
test.after(async () => { await H.stopDb(); invalidateCompanyCache(); });
test.beforeEach(async () => { await H.resetDb(); invalidateCompanyCache(); });
const ok = (r) => { assert.ok(r.statusCode < 400, JSON.stringify(r.payload)); return r.payload; };
async function seed() {
  const { clinicId } = await H.seedClinic();
  await Clinic.create({ _id: clinicId, name: 'Central' });
  const user = await User.create({ name: 'Cajera', email: 'caja@test.com', password: 'secret123', clinics: [{ clinic: clinicId, role: 'cajero' }] });
  const point = await Punto.create({ clinic: clinicId, establecimiento: '001', codigo: '009', usuario: user._id });
  const patient = await Patient.create({ clinic: clinicId, firstName: 'Ana', lastName: 'Vera' });
  const box = await CashClosing.create({ clinic: clinicId, date: H.docDate(), openedAt: new Date(Date.now() - 60000), openedBy: user._id, puntoEmision: point._id, openingBalance: 10, status: 'ABIERTA' });
  const req = (body = {}, extra = {}) => ({ ...H.mockReq(clinicId, user._id, body, { role: 'cajero', ...extra }), user });
  const receive = (amount, creator = user._id) => H.runController(paymentCtrl.create, {
    ...req({ type: 'COBRO', method: 'EFECTIVO', date: new Date(), partyModel: 'Patient', partyRef: String(patient._id), advanceAmount: amount, applications: [] }),
    user: { _id: creator },
  }).then(ok);
  return { clinicId, user, point, patient, box, req, receive };
}

test('el saldo recibido se muestra por cajero, ya está en el efectivo esperado y se conserva al cerrar', async () => {
  const s = await seed();
  await s.receive(150);
  await s.receive(75, new H.mongoose.Types.ObjectId());
  await Appointment.create({ clinic: s.clinicId, patient: s.patient._id, date: H.docDate(1), startTime: '10:00', createdByRole: 'call_center', advancePayment: 'abono', advanceAmount: 90 });
  const params = { id: String(s.box._id) };
  const summary = ok(await H.runController(cash.closingSummary, s.req({}, { params })));
  assert.equal(summary.live.patientCredits.total, 150);
  assert.equal(summary.live.patientCredits.byMethod.efectivo, 150);
  assert.equal(summary.live.patientCredits.rows[0].patient, `${s.patient.firstName} ${s.patient.lastName}`);
  assert.equal(summary.live.expectedCash, 160, 'fondo 10 + entrada real 150, sin sumarla dos veces');
  ok(await H.runController(cash.close, s.req({ countedCash: 160 }, { params })));
  const closed = await CashClosing.findById(s.box._id);
  assert.equal(closed.difference, 0);
  assert.equal(closed.patientCredits.total, 150);
  const detail = ok(await H.runController(cash.detail, s.req({}, { params })));
  assert.equal(detail.patientCredits.total, 150);
  assert.equal(detail.totals.total, 0, 'el saldo recibido no se convierte en venta facturada');
});

test('anular el cobro elimina el saldo recibido y devuelve el esperado al fondo inicial', async () => {
  const s = await seed();
  const payment = await s.receive(40);
  ok(await H.runController(paymentCtrl.void, s.req({}, { params: { id: String(payment._id) } })));
  const report = ok(await H.runController(cash.closingSummary, s.req({}, { params: { id: String(s.box._id) } })));
  assert.equal(report.live.patientCredits.total, 0);
  assert.equal(report.live.expectedCash, 10);
});

test('el excedente mixto no inventa un medio y excluye aplicaciones, notas de crédito y otros puntos o turnos', async () => {
  const s = await seed();
  const make = async (extra = {}) => {
    const sale = { _id: new H.mongoose.Types.ObjectId(), clinic: s.clinicId, puntoEmision: s.point._id, createdBy: s.user._id, createdAt: new Date(), saleNumber: 'V-1', status: 'completada', total: 100, payments: [{ method: 'efectivo', amount: 80 }, { method: 'tarjeta', amount: 50 }], ...extra };
    await Sale.collection.insertOne(sale);
    await PatientCredit.create({ clinic: s.clinicId, patient: s.patient._id, sale: sale._id, type: 'ANTICIPO', amount: 30 });
    return sale;
  };
  const sale = await make();
  await make({ puntoEmision: new H.mongoose.Types.ObjectId() });
  await make({ createdAt: new Date(Date.now() - 120000) });
  await make({ status: 'anulada' });
  await PatientCredit.create({ clinic: s.clinicId, patient: s.patient._id, sale: sale._id, type: 'APLICACION', amount: -10 });
  await PatientCredit.create({ clinic: s.clinicId, patient: s.patient._id, sale: sale._id, creditNote: new H.mongoose.Types.ObjectId(), type: 'ANTICIPO', amount: 99 });
  const report = await cashSessionPatientCredits({ clinics: [s.clinicId], start: s.box.openedAt, end: new Date(), point: s.point._id, owner: s.user._id });
  assert.equal(report.total, 30);
  assert.equal(report.count, 1);
  assert.equal(report.byMethod.mixto, 30);
  assert.equal(report.byMethod.efectivo, undefined);
  assert.deepEqual(report.rows[0].methods, ['efectivo', 'tarjeta']);
});
