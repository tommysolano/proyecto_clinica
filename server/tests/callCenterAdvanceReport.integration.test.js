const test = require('node:test');
const assert = require('node:assert/strict');
const H = require('./_integrationHelpers');
const Appointment = require('../models/Appointment');
const Patient = require('../models/Patient');
const PatientCredit = require('../models/PatientCredit');
const Payment = require('../models/Payment');
const Clinic = require('../models/Clinic');
const User = require('../models/User');
const { list } = require('../controllers/callCenterAdvanceController');
const { invalidateCompanyCache } = require('../utils/companies');
test.before(H.startDb);
test.after(async () => { await H.stopDb(); invalidateCompanyCache(); });
test.beforeEach(async () => { await H.resetDb(); invalidateCompanyCache(); });
const ok = (r) => { assert.ok(r.statusCode < 400, JSON.stringify(r.payload)); return r.payload; };
async function seed() {
  const { clinicId } = await H.seedClinic();
  const company = new H.mongoose.Types.ObjectId();
  await Clinic.create({ _id: clinicId, name: 'Central', company });
  const user = await User.create({ name: 'Agente', email: 'agent@test.com', password: 'secret123', clinics: [{ clinic: clinicId, role: 'call_center' }] });
  const patient = await Patient.create({ clinic: clinicId, firstName: 'Ana', lastName: 'Vera' });
  const create = (extra = {}) => Appointment.create({ clinic: clinicId, patient: patient._id, date: new Date(2026, 11, 18, 12), startTime: '10:00', createdBy: user._id, createdByRole: 'call_center', advancePayment: 'abono', advanceAmount: 20, advanceReportedAt: new Date(2026, 11, 1, 12), ...extra });
  const query = (filters = {}, role = 'admin') => H.runController(list, { ...H.mockReq(clinicId, user._id, {}, { query: filters, role }), user });
  return { clinicId, company, user, patient, create, query };
}

test('lista abonos del CRM y todos sus estados con totales completos, sin crear dinero ni mezclar saldo a favor', async () => {
  const s = await seed();
  for (const status of ['pendiente', 'confirmada', 'asistida', 'completada', 'no_asistio', 'cancelada']) await s.create({ status });
  await s.create({ advancePayment: 'total', advanceAmount: 100 });
  await s.create({ advancePayment: '', advanceAmount: 0 });
  await s.create({ createdByRole: 'cajero', conversation: null });
  await PatientCredit.create({ clinic: s.clinicId, patient: s.patient._id, type: 'ANTICIPO', amount: 999 });
  const result = ok(await s.query({ limit: 2 }));
  assert.equal(result.rows.length, 2);
  assert.equal(result.total, 6);
  assert.deepEqual(result.summary, { count: 6, amount: 120, attended: 2, pending: 2, missed: 1, cancelled: 1 });
  assert.equal(ok(await s.query({ attendance: 'asistio' })).total, 2);
  assert.equal(ok(await s.query({ type: 'total' })).summary.amount, 100);
  assert.equal(ok(await s.query({ type: 'todos' })).total, 7);
  assert.equal(await PatientCredit.countDocuments(), 1);
  assert.equal(await Payment.countDocuments(), 0);
});

test('la fecha del abono y la fecha de cita se filtran por separado, incluyendo los extremos y el agente', async () => {
  const s = await seed();
  await s.create({ date: new Date(2026, 11, 18, 23, 59, 59, 999) });
  await s.create({ date: new Date(2026, 11, 19, 0), createdBy: new H.mongoose.Types.ObjectId() });
  const range = { from: '2026-12-18', to: '2026-12-18' };
  assert.equal(ok(await s.query(range)).total, 1);
  assert.equal(ok(await s.query({ ...range, dateBy: 'abono' })).total, 0);
  assert.equal(ok(await s.query({ from: '2026-12-01', to: '2026-12-01', dateBy: 'abono' })).total, 2);
  assert.equal(ok(await s.query({ agent: String(s.user._id) })).total, 1);
  assert.equal((await s.query({ from: '2026-02-31' })).statusCode, 400);
  assert.equal((await s.query({ attendance: 'inventado' })).statusCode, 400);
});

test('respeta la empresa para administración y el acceso global de call center; el abono puede venir de chat', async () => {
  const s = await seed();
  const other = await Clinic.create({ name: 'Otra empresa', company: new H.mongoose.Types.ObjectId() });
  await s.create();
  await s.create({ clinic: other._id });
  await s.create({ createdByRole: 'cajero', conversation: new H.mongoose.Types.ObjectId() });
  invalidateCompanyCache();
  assert.equal(ok(await s.query()).total, 2);
  assert.equal(ok(await s.query({}, 'call_center')).total, 3);
});

test('un abono anotado por call center en una cita creada por caja conserva su origen y no se convierte en saldo al editar', async () => {
  const s = await seed();
  const a = await s.create({ createdByRole: 'cajero', createdBy: new H.mongoose.Types.ObjectId(), advancePayment: '', advanceAmount: 0 });
  const advances = require('../services/appointmentAdvances');
  await advances.updateAppointment({ _id: a._id }, { advancePayment: 'abono', advanceAmount: 35, advanceMethod: 'efectivo' }, { role: 'call_center', user: s.user });
  let saved = await Appointment.findById(a._id);
  assert.equal(saved.advanceFromCrm, true);
  assert.equal(String(saved.advanceReportedBy), String(s.user._id));
  assert.equal(ok(await s.query({ agent: String(s.user._id) })).total, 1);
  await advances.updateAppointment({ _id: a._id }, { advanceAmount: 40 }, { role: 'cajero', user: s.user });
  saved = await Appointment.findById(a._id);
  assert.equal(saved.advanceFromCrm, true);
  assert.equal(ok(await s.query()).summary.amount, 40);
  assert.equal(await PatientCredit.countDocuments(), 0);
  assert.equal(await Payment.countDocuments(), 0);
});
