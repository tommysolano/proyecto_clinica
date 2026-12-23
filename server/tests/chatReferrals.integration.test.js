const test = require('node:test');
const assert = require('node:assert/strict');
const H = require('./_integrationHelpers');
const Clinic = require('../models/Clinic');
const Patient = require('../models/Patient');
const User = require('../models/User');
const Conversation = require('../models/Conversation');
const Appointment = require('../models/Appointment');
const AppointmentServiceItem = require('../models/AppointmentServiceItem');
const ClinicalRecord = require('../models/ClinicalRecord');
const Referral = require('../models/Referral');
const CommissionRule = require('../models/CommissionRule');
const chat = require('../controllers/chatController');
const commissions = require('../controllers/commissionController');
const { derivacionesPendientes } = require('../services/pendientesDelPaciente');
const { invalidateCompanyCache } = require('../utils/companies');

test.before(H.startDb);
test.after(H.stopDb);
test.beforeEach(async () => { await H.resetDb(); invalidateCompanyCache(); });
test.afterEach(invalidateCompanyCache);

async function fixture() {
  const { clinicId, userId } = await H.seedClinic();
  await Clinic.create({ _id: clinicId, name: 'Central' });
  const patient = await Patient.create({ clinic: clinicId, firstName: 'Ana' });
  const other = await Patient.create({ clinic: clinicId, firstName: 'Luis' });
  const doctor = await User.create({ name: 'Matthew', email: 'm@test.com', password: 'test12345', clinics: [{ clinic: clinicId, role: 'doctor' }] });
  const lastDoctor = await User.create({ name: 'Otro médico', email: 'other@test.com', password: 'test12345', clinics: [{ clinic: clinicId, role: 'doctor' }] });
  const service = await AppointmentServiceItem.create({ clinic: clinicId, name: 'Electrocardiograma', slug: 'ecg' });
  const secondService = await AppointmentServiceItem.create({ clinic: clinicId, name: 'Consulta general', slug: 'consulta' });
  const conv = await Conversation.create({ clinic: clinicId, phone: '593999999999', patient: patient._id });
  const source = async (p, svc, writer = doctor) => {
    const followUp = new H.mongoose.Types.ObjectId();
    await ClinicalRecord.updateOne({ patient: p._id }, {
      $setOnInsert: { clinic: clinicId, patient: p._id },
      $push: { followUps: { _id: followUp, fecha: H.docDate(-1), createdBy: writer._id,
        recetaItems: [{ name: svc.name, serviceItem: svc._id, isService: true }] } },
    }, { upsert: true });
    return Appointment.create({ clinic: clinicId, patient: p._id, doctor: lastDoctor._id,
      date: H.docDate(-1), startTime: '09:00', status: 'completada',
      turns: [{ user: writer._id, status: 'completado', followUp }],
    });
  };
  const origin = await source(patient, service);
  const date = H.docDate(1).toISOString().slice(0, 10);
  const row = (patch = {}) => ({ date, startTime: '10:00', clinic: String(clinicId),
    serviceItem: String(service._id), derivationOf: String(origin._id), ...patch });
  const book = (appointments, extra = {}) => H.runController(chat.createAppointmentFromChat,
    H.mockReq(clinicId, userId, { appointments, ...extra }, { role: 'call_center', params: { id: String(conv._id) } }));
  return { clinicId, userId, patient, other, doctor, lastDoctor, service, secondService, origin, date, row, book, source };
}

test('desde CRM guarda el vínculo, desaparece de pendientes y genera comisión para el autor al realizarse', async () => {
  const f = await fixture();
  assert.equal((await derivacionesPendientes(f.patient._id)).length, 1);
  const result = await f.book([f.row({ advancePayment: 'abono', advanceAmount: 5, advanceMethod: 'efectivo' })]);
  assert.equal(result.statusCode, 201, JSON.stringify(result.payload));
  const apt = await Appointment.findOne({ derivationSource: f.origin._id });
  assert.ok(apt);
  assert.equal(apt.origin, 'referral');
  assert.equal(String(apt.patient), String(f.patient._id));
  assert.equal(apt.advanceAmount, 5, 'conserva los datos de anticipo del CRM');
  const referral = await Referral.findById(apt.referral);
  assert.equal(String(referral.fromDoctor), String(f.doctor._id), 'no atribuye al último médico de la consulta');
  assert.equal(String(referral.appointment), String(apt._id));
  assert.equal(referral.status, 'agendada');
  assert.equal((await derivacionesPendientes(f.patient._id)).length, 0);
  await Appointment.updateOne({ _id: apt._id }, { $set: { status: 'completada', doctor: f.lastDoctor._id } });
  await CommissionRule.create({ clinic: f.clinicId, name: 'Derivación ECG', targetType: 'user',
    user: f.doctor._id, users: [f.doctor._id], doctorServiceDoctor: f.doctor._id,
    managedFromDoctorCommissions: true, doctorCommissionScope: 'referral',
    appointmentService: f.service._id, trigger: 'referral', amountType: 'fixed', amount: 3 });
  const calc = await commissions._calcularComisionesDoctores(f.clinicId,
    { doctor: String(f.doctor._id), clinic: String(f.clinicId), start: f.date, end: f.date });
  const lines = calc.lineas.filter(l => l.kind === 'derivacion' && l.apptId === String(apt._id));
  assert.equal(lines.length, 1);
  assert.equal(lines[0].amount, 3);
});

test('una tanda puede vincular derivaciones de distintos pacientes y médicos', async () => {
  const f = await fixture();
  const otherOrigin = await f.source(f.other, f.service, f.lastDoctor);
  const result = await f.book([f.row(), f.row({ patientId: String(f.other._id), derivationOf: String(otherOrigin._id) })]);
  assert.equal(result.statusCode, 201, JSON.stringify(result.payload));
  const refs = await Referral.find().sort({ fromDoctor: 1 });
  assert.equal(refs.length, 2);
  const otherRef = refs.find(r => String(r.patient) === String(f.other._id));
  assert.equal(String(otherRef.fromDoctor), String(f.lastDoctor._id));
  assert.equal(await Appointment.countDocuments({ conversation: result.payload.conversation._id }), 2);
});

test('rechaza derivaciones de otro paciente, otro servicio, inválidas o repetidas antes de crear citas', async () => {
  const f = await fixture();
  for (const invalid of [
    { patientId: String(f.other._id) }, { serviceItem: String(f.secondService._id) }, { derivationOf: 'invalido' },
    { derivationOf: String(new H.mongoose.Types.ObjectId()) },
  ]) {
    const result = await f.book([f.row({ derivationOf: undefined, startTime: '11:00' }), f.row(invalid)]);
    assert.equal(result.statusCode, 400, JSON.stringify(result.payload));
    assert.equal(await Appointment.countDocuments({ conversation: { $ne: null } }), 0);
    assert.equal(await Referral.countDocuments(), 0);
  }
  const repeated = await f.book([f.row(), f.row({ startTime: '12:00' })]);
  assert.equal(repeated.statusCode, 400);
  assert.equal(await Referral.countDocuments(), 0);
});

test('una derivación ya agendada se rechaza y crear sin derivación sigue funcionando', async () => {
  const f = await fixture();
  assert.equal((await f.book([f.row()])).statusCode, 201);
  const result = await f.book([f.row({ startTime: '12:00' })]);
  assert.equal(result.statusCode, 400);
  assert.equal(await Referral.countDocuments(), 1);
  const regular = await f.book([f.row({ startTime: '13:00', serviceItem: String(f.secondService._id), derivationOf: undefined })]);
  assert.equal(regular.statusCode, 201, JSON.stringify(regular.payload));
  const apt = await Appointment.findOne({ startTime: '13:00' });
  assert.equal(apt.referral, null);
  assert.equal(apt.derivationSource, null);
});

test('si falla la derivación se revierte también la cita y no queda un vínculo incompleto', async () => {
  const f = await fixture();
  const save = Referral.prototype.save;
  Referral.prototype.save = async () => { throw new Error('Fallo simulado de derivación'); };
  try {
    const result = await f.book([f.row()]);
    assert.equal(result.statusCode, 500);
    assert.equal(await Appointment.countDocuments({ conversation: { $ne: null } }), 0);
    assert.equal(await Referral.countDocuments(), 0);
  } finally { Referral.prototype.save = save; }
});

test('admite otra sucursal de la misma empresa y rechaza mezclar empresas', async () => {
  const f = await fixture();
  const Company = require('../models/Company');
  const company = await Company.create({ name: 'Shiluv' });
  const outside = await Company.create({ name: 'Otra empresa' });
  await Clinic.updateOne({ _id: f.clinicId }, { $set: { company: company._id } });
  const branch = await Clinic.create({ name: 'Sucursal', company: company._id });
  const other = await Clinic.create({ name: 'Ajena', company: outside._id });
  invalidateCompanyCache();
  const rejected = await f.book([f.row({ clinic: String(other._id) })]);
  assert.equal(rejected.statusCode, 400, JSON.stringify(rejected.payload));
  assert.equal(await Referral.countDocuments(), 0);
  const accepted = await f.book([f.row({ clinic: String(branch._id) })]);
  assert.equal(accepted.statusCode, 201, JSON.stringify(accepted.payload));
  const referral = await Referral.findOne();
  assert.equal(String(referral.clinic), String(branch._id));
  assert.equal(String(referral.fromDoctor), String(f.doctor._id));
});

test('también conserva la derivación en el formato de una sola cita', async () => {
  const f = await fixture();
  const result = await f.book(undefined, f.row());
  assert.equal(result.statusCode, 201, JSON.stringify(result.payload));
  const appointment = await Appointment.findOne({ derivationSource: f.origin._id });
  assert.ok(appointment?.referral);
});
