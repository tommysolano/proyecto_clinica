const test = require('node:test');
const assert = require('node:assert/strict');
const H = require('./_integrationHelpers');
const Appointment = require('../models/Appointment');
const Patient = require('../models/Patient');
const ClinicalRecord = require('../models/ClinicalRecord');
const User = require('../models/User');
const appt = require('../controllers/appointmentController');
const clinical = require('../controllers/clinicalRecordController');

test.before(async () => H.startDb());
test.after(async () => H.stopDb());
test.beforeEach(async () => H.resetDb());
const ok = (r) => { assert.ok(r.statusCode < 400, JSON.stringify(r.payload)); return r.payload; };

async function seed({ extras = false, sequential = false, shared = false } = {}) {
  const { clinicId, userId } = await H.seedClinic();
  const patient = await Patient.create({ clinic: clinicId, firstName: 'Ana', lastName: 'Perez' });
  await ClinicalRecord.create({ clinic: clinicId, patient: patient._id, createdBy: userId });
  const nurse = await User.create({ name: 'Enfermera', email: 'nurse@test.com', password: 'secreto123',
    clinics: [{ clinic: clinicId, role: 'enfermero' }] });
  const other = await User.create({ name: 'Otra enfermera', email: 'other@test.com', password: 'secreto123',
    clinics: [{ clinic: clinicId, role: 'enfermero' }] });
  const appointment = await Appointment.create({ clinic: clinicId, patient: patient._id,
    date: H.docDate(), startTime: '10:00', status: 'pendiente' });
  const serum = { base: { volumeMl: 250 }, components: [{ name: 'APIMEL 2ML AMP', quantity: 1 }] };
  const first = { kind: 'enfermeria', users: shared ? [nurse._id, other._id] : [nurse._id], serum,
    ...(extras ? { extraSerums: [{ serum }] } : {}) };
  ok(await H.runController(appt.assignDoctor, H.mockReq(clinicId, userId, {
    steps: sequential ? [first, { kind: 'enfermeria', user: other._id, serum }] : [first],
  }, { params: { id: String(appointment._id) } })));
  ok(await H.runController(appt.nurseClaim, H.mockReq(clinicId, nurse._id, {},
    { role: 'enfermero', params: { id: String(appointment._id) } })));
  const a = await Appointment.findById(appointment._id).lean();
  const refs = [a.turns[0].serumFollowUp, ...(a.turns[0].extraSerums || []).map((s) => s.serumFollowUp)];
  const record = await ClinicalRecord.findOne({ patient: patient._id }).lean();
  const recipes = refs.map((ref) => {
    const fu = record.followUps.find((f) => String(f._id) === String(ref));
    return { patientId: String(patient._id), followUpId: String(fu._id), itemId: String(fu.recetaItems[0]._id) };
  });
  const request = (body = {}, role = 'enfermero') => H.mockReq(clinicId, nurse._id, body,
    { role, params: { id: String(appointment._id) } });
  const action = async (index = 0, applied = false) => ok(await H.runController(
    applied ? clinical.administerSerum : clinical.registerSerumNotApplied,
    H.mockReq(clinicId, nurse._id, applied ? { baseVolumeMl: 250 } : { reason: 'No se pudo canalizar' },
      { role: 'enfermero', params: recipes[index] })));
  return { clinicId, nurse, other, patient, appointment, recipes, request, action };
}

test('bloquea terminar sin acción, incluso cerrar para todos o como administrador, sin escribir un parte', async () => {
  const s = await seed({ shared: true });
  for (const role of ['enfermero', 'admin']) {
    const r = await H.runController(appt.nurseComplete, s.request({ terminarParaTodos: true }, role));
    assert.equal(r.statusCode, 409);
    assert.equal(r.payload.code, 'NURSING_SERUM_ACTION_REQUIRED');
  }
  const a = await Appointment.findById(s.appointment._id).lean();
  assert.equal(a.status, 'asistida');
  assert.ok(a.turns.every((t) => t.status === 'pendiente'));
  const rec = await ClinicalRecord.findOne({ patient: s.patient._id }).lean();
  assert.equal(rec.followUps.filter((f) => f.kind === 'enfermeria').length, 0);
});

for (const applied of [false, true]) {
  test(`permite terminar después de registrar ${applied ? 'Administrar' : 'No se pudo aplicar'}`, async () => {
    const s = await seed();
    await s.action(0, applied);
    ok(await H.runController(appt.nurseComplete, s.request()));
    assert.equal((await Appointment.findById(s.appointment._id)).status, 'completada');
  });
}

test('cada suero adicional requiere una acción; una sola acción no resuelve dos recetas', async () => {
  const s = await seed({ extras: true });
  await s.action();
  const blocked = await H.runController(appt.nurseComplete, s.request());
  assert.equal(blocked.statusCode, 409);
  assert.equal(blocked.payload.pendingSerums.length, 1);
  await s.action(1);
  ok(await H.runController(appt.nurseComplete, s.request()));
});

test('una acción de otra visita no permite cerrar; una dosis actual basta para una receta de varias dosis', async () => {
  const s = await seed();
  const rec = await ClinicalRecord.findOne({ patient: s.patient._id });
  const item = rec.followUps.id(s.recipes[0].followUpId).recetaItems.id(s.recipes[0].itemId);
  item.quantity = 7;
  item.administrations.push({ at: H.docDate(-1), by: s.nurse._id });
  item.noAplicaciones.push({ at: H.docDate(-1), by: s.nurse._id, reason: 'Anterior' });
  await rec.save();
  assert.equal((await H.runController(appt.nurseComplete, s.request())).statusCode, 409);
  await s.action(0, true);
  ok(await H.runController(appt.nurseComplete, s.request()));
});

test('guardar un seguimiento de enfermería no evita el bloqueo ni cierra la cita', async () => {
  const s = await seed();
  ok(await H.runController(clinical.addFollowUp, H.mockReq(s.clinicId, s.nurse._id,
    { appointmentId: String(s.appointment._id), descripcion: 'Nota de enfermería' },
    { role: 'enfermero', params: { patientId: String(s.patient._id) } })));
  const a = await Appointment.findById(s.appointment._id);
  assert.equal(a.status, 'asistida');
  assert.equal(a.turns[0].status, 'pendiente');
});

test('resolver el bloque actual no exige aplicar por adelantado el suero del siguiente bloque', async () => {
  const s = await seed({ sequential: true });
  await s.action();
  ok(await H.runController(clinical.addFollowUp, H.mockReq(s.clinicId, s.other._id,
    { appointmentId: String(s.appointment._id), descripcion: 'Nota anticipada' },
    { role: 'enfermero', params: { patientId: String(s.patient._id) } })));
  assert.ok((await Appointment.findById(s.appointment._id)).turns.every((t) => t.status === 'pendiente'));
  ok(await H.runController(appt.nurseComplete, s.request({ terminarParaTodos: true })));
  const a = await Appointment.findById(s.appointment._id);
  assert.equal(a.status, 'asistida');
  assert.equal(a.turns[1].status, 'pendiente');
  const r = await H.runController(appt.nurseComplete, H.mockReq(s.clinicId, s.other._id, {},
    { role: 'enfermero', params: { id: String(a._id) } }));
  assert.equal(r.statusCode, 409);
});
