const test = require('node:test');
const assert = require('node:assert/strict');
const H = require('./_integrationHelpers');
const ctrl = require('../controllers/appointmentController');
const router = require('../routes/appointments');
const Appointment = require('../models/Appointment');
const Patient = require('../models/Patient');
const Clinic = require('../models/Clinic');
const { invalidateCompanyCache } = require('../utils/companies');

test.before(async () => { await H.startDb(); });
test.after(async () => { await H.stopDb(); invalidateCompanyCache(); });
test.beforeEach(async () => { await H.resetDb(); invalidateCompanyCache(); });

async function seed() {
  const { clinicId, userId } = await H.seedClinic();
  await Clinic.create({ _id: clinicId, name: 'Central' });
  const patient = await Patient.create({ clinic: clinicId, firstName: 'Paciente', lastName: 'Prueba' });
  const appointment = await Appointment.create({ clinic: clinicId, patient: patient._id,
    date: new Date(), startTime: '10:00', status: 'pendiente' });
  const req = (role, body = {}, superAdmin = false) => {
    const request = H.mockReq(clinicId, userId, body, { role, params: { id: String(appointment._id) } });
    request.user.isSuperAdmin = superAdmin;
    return request;
  };
  return { appointment, req };
}

test('call center puede confirmar y marcar ausencia; solo administración, marketing y cajeros marcan asistencia', () => {
  for (const path of ['/:id/confirm', '/:id/attended', '/:id/no-show']) {
    const route = router.stack.find((l) => l.route?.path === path && l.route.methods.post).route;
    const guard = route.stack[0].handle;
    for (const role of ['admin', 'administrador', 'marketing', 'call_center', 'cajero', 'enfermero', 'doctor', 'contabilidad']) {
      let allowed = false;
      let status;
      const res = { status(c) { status = c; return this; }, json() {} };
      guard({ role, user: {} }, res, () => { allowed = true; });
      assert.equal(allowed, ['admin', 'administrador', 'marketing', 'cajero'].includes(role) || (role === 'call_center' && path !== '/:id/attended'), `${path}: ${role}`);
      if (!allowed) assert.equal(status, 403);
    }
    let superAllowed = false;
    guard({ role: 'call_center', user: { isSuperAdmin: true } }, {}, () => { superAllowed = true; });
    assert.equal(superAllowed, true);
  }
});

test('los controladores también impiden cambiar estado sin permiso, sin modificar la cita', async () => {
  const { appointment, req } = await seed();
  for (const role of ['call_center', 'enfermero', 'doctor']) {
    for (const method of role === 'call_center' ? [ctrl.markAttended] : [ctrl.markConfirmed, ctrl.markAttended, ctrl.markNoShow]) {
      const response = await H.runController(method, req(role));
      assert.equal(response.statusCode, 403, `${role}: ${JSON.stringify(response.payload)}`);
      assert.equal(response.payload.code, 'APPOINTMENT_STATUS_FORBIDDEN');
    }
  }
  const saved = await Appointment.findById(appointment._id).lean();
  assert.equal(saved.status, 'pendiente');
  assert.equal(saved.arrivedAt, null);
});

test('administrador, director general, marketing, cajero y superadmin pueden confirmar, marcar asistencia y ausencia', async () => {
  const { appointment, req } = await seed();
  for (const [role, superAdmin] of [['admin', false], ['administrador', false], ['marketing', false], ['cajero', false], ['call_center', true]]) {
    for (const [method, expected] of [[ctrl.markConfirmed, 'confirmada'], [ctrl.markAttended, 'asistida'], [ctrl.markNoShow, 'no_asistio']]) {
      await Appointment.updateOne({ _id: appointment._id }, { $set: { status: 'pendiente' } });
      const response = await H.runController(method, req(role, {}, superAdmin));
      assert.equal(response.statusCode, 200, JSON.stringify(response.payload));
      assert.equal((await Appointment.findById(appointment._id)).status, expected);
    }
  }
});

test('PUT impide a call center marcar asistida o completada y conserva edición de otros datos', async () => {
  const { appointment, req } = await seed();
  for (const role of ['call_center']) {
    for (const status of ['asistida', 'completada']) {
      const response = await H.runController(ctrl.updateAppointment, req(role, { status, reason: 'Cambio rechazado' }));
      assert.equal(response.statusCode, 403, JSON.stringify(response.payload));
      assert.equal(response.payload.code, 'APPOINTMENT_STATUS_FORBIDDEN');
    }
    const response = await H.runController(ctrl.updateAppointment, req(role, { status: 'pendiente', reason: 'Control' }));
    assert.equal(response.statusCode, 200, JSON.stringify(response.payload));
  }
  const saved = await Appointment.findById(appointment._id);
  assert.equal(saved.status, 'pendiente');
  assert.equal(saved.reason, 'Control');
});

test('PUT permite cambiar estado a los roles autorizados', async () => {
  const { appointment, req } = await seed();
  for (const [role, superAdmin] of [['admin', false], ['administrador', false], ['marketing', false], ['cajero', false], ['call_center', true]]) {
    await Appointment.updateOne({ _id: appointment._id }, { $set: { status: 'pendiente' } });
    const response = await H.runController(ctrl.updateAppointment, req(role, { status: 'cancelada' }, superAdmin));
    assert.equal(response.statusCode, 200, JSON.stringify(response.payload));
    assert.equal((await Appointment.findById(appointment._id)).status, 'cancelada');
  }
});

test('call center no puede eludir el permiso al crear una cita como completada', async () => {
  const { req } = await seed();
  const response = await H.runController(ctrl.createAppointment, req('call_center', { status: 'completada' }));
  assert.equal(response.statusCode, 403);
  assert.equal(response.payload.code, 'APPOINTMENT_STATUS_FORBIDDEN');
});

test('call center y cajero pueden reagendar citas canceladas o ausentes y reabrirlas como pendientes', async () => {
  const { appointment, req } = await seed();
  const tomorrow = new Date(Date.now() + 86400000).toLocaleDateString('en-CA', { timeZone: 'America/Guayaquil' });
  for (const role of ['call_center', 'cajero']) for (const status of ['cancelada', 'no_asistio']) {
    await Appointment.updateOne({ _id: appointment._id }, { $set: { status, date: appointment.date, startTime: '10:00' } });
    const response = await H.runController(ctrl.updateAppointment, req(role, { date: tomorrow, startTime: '12:00' }));
    assert.equal(response.statusCode, 200, JSON.stringify(response.payload));
    const saved = await Appointment.findById(appointment._id);
    assert.equal(saved.status, 'pendiente');
    assert.equal(saved.startTime, '12:00');
  }
});

test('call center puede cambiar a pendiente, confirmada, cancelada y no asistió desde la edición', async () => {
  const { appointment, req } = await seed();
  for (const status of ['confirmada', 'cancelada', 'no_asistio', 'pendiente']) {
    const response = await H.runController(ctrl.updateAppointment, req('call_center', { status, reason: 'Control' }));
    assert.equal(response.statusCode, 200, JSON.stringify(response.payload));
    assert.equal((await Appointment.findById(appointment._id)).status, status);
  }
  for (const [method, status] of [[ctrl.markConfirmed, 'confirmada'], [ctrl.markNoShow, 'no_asistio']]) {
    const response = await H.runController(method, req('call_center'));
    assert.equal(response.statusCode, 200, JSON.stringify(response.payload));
    assert.equal((await Appointment.findById(appointment._id)).status, status);
  }
});

test('call center puede editar una cita ya asistida sin cambiar su estado ni la hora de llegada', async () => {
  const { appointment, req } = await seed();
  const arrivedAt = new Date();
  await Appointment.updateOne({ _id: appointment._id }, { $set: { status: 'asistida', arrivedAt } });
  const response = await H.runController(ctrl.updateAppointment, req('call_center', { status: 'asistida', reason: 'Corrección del motivo' }));
  assert.equal(response.statusCode, 200, JSON.stringify(response.payload));
  const saved = await Appointment.findById(appointment._id);
  assert.equal(saved.status, 'asistida');
  assert.equal(saved.reason, 'Corrección del motivo');
  assert.equal(saved.arrivedAt.getTime(), arrivedAt.getTime());
});

test('cajero puede poner cualquier estado desde la edición', async () => {
  const { appointment, req } = await seed();
  for (const status of ['confirmada', 'cancelada', 'no_asistio', 'pendiente', 'asistida', 'completada']) {
    const response = await H.runController(ctrl.updateAppointment, req('cajero', { status, reason: 'Control' }));
    assert.equal(response.statusCode, 200, JSON.stringify(response.payload));
    assert.equal((await Appointment.findById(appointment._id)).status, status);
  }
});
