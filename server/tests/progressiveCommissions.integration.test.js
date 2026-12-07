const test = require('node:test');
const assert = require('node:assert/strict');
const H = require('./_integrationHelpers');
const Clinic = require('../models/Clinic');
const User = require('../models/User');
const Patient = require('../models/Patient');
const Appointment = require('../models/Appointment');
const CommissionRule = require('../models/CommissionRule');
const ctrl = require('../controllers/commissionController');
test.before(H.startDb); test.after(H.stopDb); test.beforeEach(H.resetDb);
const ok = (r) => { assert.ok(r.statusCode < 400, JSON.stringify(r.payload)); return r.payload; };
test('los bloques de Comisiones suman lo mismo que el informe completo sin duplicar citas compartidas', async () => {
  const clinic = await Clinic.create({ name: 'Pruebas de carga' });
  const patient = await Patient.create({ clinic: clinic._id, firstName: 'Ana', lastName: 'Prueba' });
  const doctors = await User.create(Array.from({ length: 7 }, (_, i) => ({ name: `Doctor ${i}`, email: `doc${i}@test.com`, password: '123456', clinics: [{ clinic: clinic._id, role: 'doctor' }] })));
  await CommissionRule.create(doctors.map((d) => ({ clinic: clinic._id, name: 'Tarifa por paciente', targetType: 'user', user: d._id,
    doctorServiceDoctor: d._id, managedFromDoctorCommissions: true, doctorCommissionScope: 'patient', amountType: 'fixed', amount: 3 })));
  await Appointment.create(doctors.map((d) => ({ clinic: clinic._id, patient: patient._id, doctor: d._id, date: H.docDate(), startTime: '10:00', status: 'completada', agreedValue: 20 })));
  await Appointment.create({ clinic: clinic._id, patient: patient._id, doctor: doctors[6]._id, date: H.docDate(), startTime: '11:00', status: 'completada', agreedValue: 30,
    turns: [{ kind: 'doctor', user: doctors[0]._id, status: 'completado' }, { kind: 'doctor', user: doctors[6]._id, status: 'completado' }] });
  const start = H.docDate(-1).toISOString().slice(0, 10), end = H.docDate(1).toISOString().slice(0, 10);
  const get = (query) => H.runController(ctrl.doctorSummary, H.mockReq(clinic._id, doctors[0]._id, {}, { query: { clinic: 'all', start, end, ...query } }));
  const full = ok(await get({}));
  const { mergeCommissionPage } = await import('../../client/src/utils/progressiveCommissions.js');
  let merged = null;
  for (let page = 1; page <= 3; page++) {
    const r = ok(await get({ paged: '1', page: String(page), limit: '3' }));
    assert.equal(r.pagination.total, 7); assert.ok(r.doctors.length <= 3);
    merged = mergeCommissionPage(merged, r);
  }
  assert.deepEqual(merged.totals, full.totals);
  assert.deepEqual(new Set(merged.doctors.map((d) => d.doctorId)), new Set(full.doctors.map((d) => d.doctorId)));
  const repeated = mergeCommissionPage(merged, ok(await get({ paged: '1', page: '3', limit: '3' })));
  assert.deepEqual(repeated.totals, full.totals);
  const empty = ok(await get({ paged: '1', page: '99', limit: '3' }));
  assert.equal(empty.doctors.length, 0);
});
