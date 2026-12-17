/**
 * DOS CITAS EL MISMO DÍA, UN SUERO CADA UNA (17-12-2026).
 *
 * Caso real: en el Control Hepático se escogió «de la ficha» el suero que había escrito el
 * Biogástrico. Las dos citas quedaron con la misma receta: corregir una cambió la otra y a
 * enfermería le salía dos veces el mismo suero.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const H = require('./_integrationHelpers');

const Appointment = require('../models/Appointment');
const ClinicalRecord = require('../models/ClinicalRecord');
const Patient = require('../models/Patient');
const User = require('../models/User');
const appt = require('../controllers/appointmentController');

test.before(async () => { await H.startDb(); });
test.after(async () => { await H.stopDb(); });
test.beforeEach(async () => { await H.resetDb(); });

const ok = (r) => { assert.ok(r.statusCode < 400, JSON.stringify(r.payload)); return r.payload; };
const R7 = { code: 'PTHEGA01', name: 'R7 2ML AMP', grupo: 'ampolla', quantity: 2 };
const GASTRYUM = { code: 'AMGARY01', name: 'GASTRYUM 2ML AMP', grupo: 'ampolla', quantity: 2 };
const base = { name: 'Cloruro', volumeMl: 250 };

async function seed({ diasSegunda = 0 } = {}) {
  const { clinicId, userId } = await H.seedClinic();
  const patient = await Patient.create({ clinic: clinicId, firstName: 'Ana', lastName: 'Pérez', cedula: '0102030405' });
  const enf = await User.create({
    name: 'Enf', email: 'enf@t.com', password: 'secreto123', clinics: [{ clinic: clinicId, role: 'enfermero' }],
  });
  const cita = (startTime, serviceName, dias = 0) => Appointment.create({
    clinic: clinicId, patient: patient._id, date: H.docDate(dias), startTime, serviceName, status: 'pendiente',
  });
  const bio = await cita('10:30', 'Biogástrico');
  const hep = await cita('10:20', 'Control hepático', diasSegunda);
  const asignar = (c, paso, extra = []) => H.runController(appt.assignDoctor, H.mockReq(clinicId, userId, {
    steps: paso ? [{ kind: 'enfermeria', user: String(enf._id), ...paso }, ...extra] : [],
  }, { role: 'cajero', params: { id: String(c._id) } }));
  return { clinicId, userId, patient, bio, hep, asignar };
}
const sueroDe = async (c) => {
  const a = await Appointment.findById(c._id).lean();
  return String(a.turns.find((t) => t.kind === 'enfermeria')?.serumFollowUp || '');
};
const receta = async (patient, id) => {
  const rec = await ClinicalRecord.findOne({ patient: patient._id }).lean();
  const fu = (rec?.followUps || []).find((f) => String(f._id) === id);
  return fu?.recetaItems.filter((i) => i.isSerum).map((i) => i.serumComponents.map((c) => c.code).join('+'));
};
/** Deja las dos citas con la misma receta, como quedaban antes del arreglo. */
async function compartir(s) {
  ok(await s.asignar(s.bio, { serum: { base, components: [R7] } }));
  const id = await sueroDe(s.bio);
  ok(await s.asignar(s.hep, { serum: { base, components: [GASTRYUM] } }));
  const propio = await sueroDe(s.hep);
  await Appointment.updateOne({ _id: s.hep._id, 'turns.kind': 'enfermeria' }, {
    $set: { 'turns.$.serumFollowUp': id, 'turns.$.serum': { base, components: [R7] } },
  });
  await ClinicalRecord.updateOne({ patient: s.patient._id }, { $pull: { followUps: { _id: propio } } });
  return id;
}

test('no se puede escoger el suero que ya tiene otra cita del mismo día', async () => {
  const s = await seed();
  ok(await s.asignar(s.bio, { serum: { base, components: [R7] } }));
  const id = await sueroDe(s.bio);

  const r = await s.asignar(s.hep, { serum: { base, components: [R7] }, serumFollowUp: id });
  assert.equal(r.statusCode, 409);
  assert.equal(r.payload.code, 'SUERO_DE_OTRA_CITA');
  assert.match(r.payload.message, /10:30 \(Biogástrico\)/);
  assert.equal((await Appointment.findById(s.hep._id).lean()).status, 'pendiente', 'no se guardó a medias');

  const comoAdicional = await s.asignar(s.hep, {
    serum: { base, components: [GASTRYUM] }, extraSerums: [{ serum: { base, components: [R7] }, serumFollowUp: id }],
  });
  assert.equal(comoAdicional.statusCode, 409);

  const lista = ok(await H.runController(appt.getSuerosDeOtrasCitas,
    H.mockReq(s.clinicId, s.userId, {}, { role: 'cajero', params: { id: String(s.hep._id) }, query: { sueros: id } })));
  assert.match(lista.ocupados[id], /Biogástrico/);

  // Uno nuevo para la segunda: cada cita el suyo.
  ok(await s.asignar(s.hep, { serum: { base, components: [GASTRYUM] } }));
  assert.notEqual(await sueroDe(s.hep), id);
  // Y reabrir la primera con el suyo no se bloquea.
  ok(await s.asignar(s.bio, { serum: { base, components: [R7] }, serumFollowUp: id }));
});

test('corregir el suero compartido solo cambia el de esa cita', async () => {
  const s = await seed();
  const id = await compartir(s);
  const r = ok(await s.asignar(s.bio, { serum: { base, components: [GASTRYUM] }, serumFollowUp: id, serumTocado: true }));
  const nuevo = await sueroDe(s.bio);
  assert.notEqual(nuevo, id);
  assert.deepEqual(await receta(s.patient, nuevo), ['AMGARY01']);
  assert.equal(await sueroDe(s.hep), id);
  assert.deepEqual(await receta(s.patient, id), ['PTHEGA01'], 'el de la otra cita no cambió');
  assert.match(JSON.stringify(r), /Control hepático/, 'se avisa');
});

test('quitar el suero, o borrar la cita, no se lo borra a la otra', async () => {
  const s = await seed();
  const id = await compartir(s);
  ok(await s.asignar(s.hep, { nurseInstructions: 'Tomar signos' }));
  assert.deepEqual(await receta(s.patient, id), ['PTHEGA01']);

  const t = await seed2();
  ok(await H.runController(appt.deleteAppointment,
    H.mockReq(t.clinicId, t.userId, {}, { role: 'admin', params: { id: String(t.hep._id) } })));
  assert.deepEqual(await receta(t.patient, t.id), ['PTHEGA01']);

  // Sin nadie más que lo use, al borrar la cita sí se va.
  ok(await H.runController(appt.deleteAppointment,
    H.mockReq(t.clinicId, t.userId, {}, { role: 'admin', params: { id: String(t.bio._id) } })));
  assert.equal(await receta(t.patient, t.id), undefined);
});
async function seed2() {
  await H.resetDb();
  const t = await seed();
  return { ...t, id: await compartir(t) };
}

test('varias sesiones en días distintos siguen compartiendo la receta', async () => {
  const s = await seed({ diasSegunda: 7 });
  const rec = await ClinicalRecord.create({
    clinic: s.clinicId, patient: s.patient._id, createdBy: s.userId,
    followUps: [{
      fecha: new Date(), descripcion: 'Consulta', createdBy: s.userId, createdByRole: 'doctor',
      recetaItems: [{ name: 'Suero del doctor', quantity: 5, isSerum: true, serumBase: base, serumComponents: [R7] }],
    }],
  });
  const id = String(rec.followUps[0]._id);
  ok(await s.asignar(s.bio, { serum: { base, components: [R7] }, serumFollowUp: id }));
  ok(await s.asignar(s.hep, { serum: { base, components: [R7] }, serumFollowUp: id }));
  // Corregirla sigue corrigiendo las sesiones que faltan, no abre otra.
  ok(await s.asignar(s.bio, { serum: { base, components: [GASTRYUM] }, serumFollowUp: id, serumTocado: true }));
  assert.equal(await sueroDe(s.bio), id);
  assert.deepEqual(await receta(s.patient, id), ['AMGARY01']);
});

test('una cita atrasada sin cerrar, o ya atendida, no retiene el suero', async () => {
  const s = await seed();
  ok(await s.asignar(s.bio, { serum: { base, components: [R7] } }));
  const id = await sueroDe(s.bio);
  await Appointment.updateOne({ _id: s.bio._id }, { $set: { date: H.docDate(-3) } });
  ok(await s.asignar(s.hep, { serum: { base, components: [R7] }, serumFollowUp: id }));
  assert.equal(await sueroDe(s.hep), id);

  const t = await seed2();
  await Appointment.updateMany({ _id: t.hep._id }, { $set: { status: 'completada' } });
  ok(await t.asignar(t.bio, { serum: { base, components: [GASTRYUM] }, serumFollowUp: t.id, serumTocado: true }));
  assert.equal(await sueroDe(t.bio), t.id);
});
