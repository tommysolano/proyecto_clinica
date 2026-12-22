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

for (const applied of [true, false]) {
  test(`receta corregida: ignora la línea histórica completa y exige resolver los dos sueros actuales (${applied ? 'aplicados' : 'no aplicados'})`, async () => {
    const s = await seed({ extras: true });
    const rec = await ClinicalRecord.findOne({ patient: s.patient._id });
    const original = rec.followUps.id(s.recipes[0].followUpId).recetaItems.id(s.recipes[0].itemId);
    original.quantity = 4;
    original.administrations.push({ at: H.docDate(-7), by: s.nurse._id });
    await rec.save();
    // Corregir una receta de cuatro dosis tras la primera conserva esa dosis
    // en una línea cerrada y crea otra línea para las tres restantes.
    const { reescribirSueroDelSeguimiento } = require('../utils/sueroDeCita');
    assert.equal(await reescribirSueroDelSeguimiento({ patientId: s.patient._id,
      followUpId: s.recipes[0].followUpId, linea: { serumBase: { name: 'Cloruro', volumeMl: 250 },
        serumComponents: [{ name: 'APIMEL 2ML AMP', quantity: 2 }] } }), 'reescrito');
    const split = await ClinicalRecord.findOne({ patient: s.patient._id });
    const items = split.followUps.id(s.recipes[0].followUpId).recetaItems;
    assert.equal(items[0].quantity, 1);
    assert.equal(items[1].quantity, 3);
    s.recipes[0].itemId = String(items[1]._id);

    let blocked = await H.runController(appt.nurseComplete, s.request());
    assert.equal(blocked.statusCode, 409);
    assert.equal(blocked.payload.pendingSerums.length, 2, 'solo los dos sueros actuales, no la línea histórica');
    await s.action(1, true);
    blocked = await H.runController(appt.nurseComplete, s.request());
    assert.equal(blocked.statusCode, 409);
    assert.equal(blocked.payload.pendingSerums.length, 1);
    assert.equal(blocked.payload.pendingSerums[0].itemId, s.recipes[0].itemId);
    await s.action(0, applied);
    ok(await H.runController(appt.nurseComplete, s.request()));
    assert.equal((await Appointment.findById(s.appointment._id)).status, 'completada');
    const final = await ClinicalRecord.findOne({ patient: s.patient._id });
    const historical = final.followUps.id(s.recipes[0].followUpId).recetaItems[0];
    assert.equal(historical.administrations.length, 1, 'no se vuelve a aplicar la dosis antigua');
    assert.equal(historical.administrations[0].at.getTime(), H.docDate(-7).getTime());
  });
}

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

// ── PASO COMPARTIDO: uno hace la hidroterapia y otro pone el suero (16-12-2026) ──
async function compartida({ pasos } = {}) {
  const { clinicId, userId } = await H.seedClinic();
  const patient = await Patient.create({ clinic: clinicId, firstName: 'Ana', lastName: 'Perez' });
  await ClinicalRecord.create({ clinic: clinicId, patient: patient._id, createdBy: userId });
  const crear = (name) => User.create({ name, email: `${name.toLowerCase()}@test.com`, password: 'secreto123',
    clinics: [{ clinic: clinicId, role: 'enfermero' }] });
  const enrique = await crear('Enrique'); const emmily = await crear('Emmily');
  const cita = await Appointment.create({ clinic: clinicId, patient: patient._id, date: H.docDate(), startTime: '10:00', status: 'pendiente' });
  const serum = { base: { volumeMl: 100 }, components: [{ name: 'DETOX PLUS', quantity: 1 }] };
  const asignar = async (steps) => ok(await H.runController(appt.assignDoctor,
    H.mockReq(clinicId, userId, { steps }, { params: { id: String(cita._id) } })));
  await asignar(pasos ? pasos({ enrique, emmily, serum })
    : [{ kind: 'enfermeria', users: [enrique._id, emmily._id], serum, hidroterapia: true }]);
  const como = (fn, user, body = {}) => H.runController(fn, H.mockReq(clinicId, user._id, body,
    { role: 'enfermero', params: { id: String(cita._id) } }));
  const leer = () => Appointment.findById(cita._id).lean();
  const ficha = () => ClinicalRecord.findOne({ patient: patient._id }).lean();
  const ponerSuero = async (user) => {
    const ref = String((await leer()).turns.find((t) => t.serumFollowUp).serumFollowUp);
    const fu = (await ficha()).followUps.find((f) => String(f._id) === ref);
    return ok(await H.runController(clinical.administerSerum, H.mockReq(clinicId, user._id, { baseVolumeMl: 100 },
      { role: 'enfermero', params: { patientId: String(patient._id), followUpId: ref, itemId: String(fu.recetaItems[0]._id) } })));
  };
  const parteDe = async (user) => (await ficha()).followUps.find((f) => f.kind === 'enfermeria' && String(f.createdBy) === String(user._id));
  return { clinicId, userId, patient, cita, enrique, emmily, serum, asignar, como, leer, ficha, ponerSuero, parteDe };
}

test('quien hizo la hidroterapia cierra su parte sin registrar el suero, y le queda a su compañera', async () => {
  const s = await compartida();
  ok(await s.como(appt.nurseClaim, s.enrique));
  ok(await s.como(appt.marcarHidroterapia, s.enrique, { realizada: true }));
  ok(await s.como(appt.nurseComplete, s.enrique));

  let a = await s.leer();
  assert.equal(a.status, 'asistida'); assert.equal(String(a.currentTurnUser), String(s.emmily._id));
  const suero = (await s.ficha()).followUps.find((f) => String(f._id) === String(a.turns[1].serumFollowUp));
  assert.equal(suero.recetaItems[0].administrations.length, 0, 'nadie figura poniendo el suero');
  const suyo = await s.parteDe(s.enrique);
  assert.equal(suyo.aplicaciones.length, 0); assert.equal(suyo.observaciones, 'Hidroterapia: realizada.');

  // Ella es la última del paso: a ella sí se le exige.
  ok(await s.como(appt.nurseClaim, s.emmily));
  const r = await s.como(appt.nurseComplete, s.emmily, { dejarSueroPendiente: true });
  assert.equal(r.statusCode, 409); assert.equal(r.payload.code, 'NURSING_SERUM_ACTION_REQUIRED');
  await s.ponerSuero(s.emmily);
  ok(await s.como(appt.nurseComplete, s.emmily));
  a = await s.leer(); assert.equal(a.status, 'completada');
  const deElla = await s.parteDe(s.emmily);
  assert.equal(deElla.aplicaciones[0].byName, 'Emmily');
  assert.match(deElla.observaciones, /Hidroterapia: realizada por Enrique\.$/);
});

test('sin hidroterapia marcada se pregunta antes de dejarle el suero al compañero; para todos no se puede', async () => {
  const s = await compartida();
  ok(await s.como(appt.nurseClaim, s.enrique));
  const r = await s.como(appt.nurseComplete, s.enrique);
  assert.equal(r.statusCode, 409); assert.equal(r.payload.code, 'NURSING_SERUM_LEFT_TO_PARTNER');
  assert.match(r.payload.message, /Emmily/);
  assert.ok((await s.leer()).turns.every((t) => t.status === 'pendiente'));
  const todos = await s.como(appt.nurseComplete, s.enrique, { terminarParaTodos: true, dejarSueroPendiente: true });
  assert.equal(todos.payload.code, 'NURSING_SERUM_ACTION_REQUIRED');
  ok(await s.como(appt.nurseComplete, s.enrique, { dejarSueroPendiente: true }));
  assert.equal((await s.parteDe(s.enrique)).observaciones, 'Servicio aplicado por enfermería.', 'aún la puede hacer su compañera');
});

test('reasignar después no vuelve a pedir la hidroterapia que ya hizo el compañero', async () => {
  const s = await compartida();
  ok(await s.como(appt.nurseClaim, s.enrique));
  ok(await s.como(appt.marcarHidroterapia, s.enrique, { realizada: true }));
  ok(await s.como(appt.nurseComplete, s.enrique));
  const antes = (await s.leer()).turns[1];
  await s.asignar([{ kind: 'enfermeria', users: [s.emmily._id], hidroterapia: true, serumFollowUpId: String(antes.serumFollowUp), nurseInstructions: 'despacio' }]);
  const suyo = (await s.leer()).turns.find((t) => String(t.user) === String(s.emmily._id));
  assert.equal(suyo.hidroterapia.realizada, true); assert.equal(String(suyo.hidroterapia.realizadaBy), String(s.enrique._id));
});

test('en pasos separados, el suero de serie no se le pide a quien solo hace la hidroterapia', async () => {
  const s = await compartida({ pasos: ({ enrique, emmily }) => [
    { kind: 'enfermeria', user: enrique._id, hidroterapia: true }, { kind: 'enfermeria', user: emmily._id }] });
  const rec = await ClinicalRecord.findOne({ patient: s.patient._id });
  rec.followUps.push({ createdBy: s.userId, descripcion: 'Suero de serie', recetaItems: [{ name: 'DETOX', isSerum: true, quantity: 1 }] });
  await rec.save();
  await Appointment.updateOne({ _id: s.cita._id }, { $set: { autoSerumFollowUp: rec.followUps.at(-1)._id, serumStatus: null } });
  ok(await s.como(appt.nurseClaim, s.enrique));
  ok(await s.como(appt.nurseComplete, s.enrique));
  ok(await s.como(appt.nurseClaim, s.emmily));
  assert.equal((await s.como(appt.nurseComplete, s.emmily)).payload.code, 'NURSING_SERUM_ACTION_REQUIRED');
});
