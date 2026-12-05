/**
 * UN DOCTOR POR CADA SERVICIO DE LA CITA (dic-2026).
 *
 * La clínica no podía sacar métricas de cada doctor: los turnos no decían qué
 * servicio hacía cada uno. Ahora cada servicio de la visita dice quién lo
 * atiende (uno o varios doctores, o enfermería) y los turnos salen de ahí.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const H = require('./_integrationHelpers');

const Appointment = require('../models/Appointment');
const Clinic = require('../models/Clinic');
const Patient = require('../models/Patient');
const User = require('../models/User');
const AppointmentServiceItem = require('../models/AppointmentServiceItem');
const appt = require('../controllers/appointmentController');
const { crearCitaAtencionInmediata } = require('../utils/walkInAppointment');

test.before(async () => { await H.startDb(); });
test.after(async () => { await H.stopDb(); });
test.beforeEach(async () => { await H.resetDb(); });

async function seed({ status = 'pendiente', extras = true } = {}) {
  const { clinicId, userId } = await H.seedClinic();
  await Clinic.create({ _id: clinicId, name: 'Central', nombreComercial: 'Central', active: true });
  const patient = await Patient.create({ clinic: clinicId, firstName: 'Ana', lastName: 'Pérez' });
  const mk = (name, email) => User.create({ name, email, password: 'secreto123', clinics: [{ clinic: clinicId, role: 'doctor' }] });
  const drA = await mk('Doctor A', 'a@t.com');
  const drB = await mk('Doctor B', 'b@t.com');
  const drC = await mk('Doctor C', 'c@t.com');
  const consulta = await AppointmentServiceItem.create({ clinic: clinicId, name: 'Consulta', slug: 'consulta' });
  const eco = await AppointmentServiceItem.create({ clinic: clinicId, name: 'Eco 360', slug: 'eco 360' });
  const suero = await AppointmentServiceItem.create({ clinic: clinicId, name: 'Sueroterapia', slug: 'sueroterapia' });
  const cita = await Appointment.create({
    clinic: clinicId, patient: patient._id, date: H.docDate(), startTime: '09:00', status,
    serviceItem: consulta._id, serviceName: 'Consulta',
    additionalServices: extras ? [{ serviceItem: eco._id, name: 'Eco 360' }, { serviceItem: suero._id, name: 'Sueroterapia' }] : [],
  });
  return { clinicId, userId, patient, drA, drB, drC, consulta, eco, suero, cita };
}

const asignar = (s, body, role = 'admin') => H.runController(appt.assignDoctor, H.mockReq(s.clinicId, s.userId, body, { role, params: { id: String(s.cita._id) } }));
const id = (x) => String(x._id);

test('cada servicio con su doctor: un turno por doctor y la lista guardada', async () => {
  const s = await seed();
  const r = await asignar(s, {
    steps: [{ kind: 'doctor', user: id(s.drA) }],
    serviceAttendants: [
      { serviceItem: id(s.consulta), kind: 'doctor', doctors: [id(s.drA)] },
      { serviceItem: id(s.eco), kind: 'doctor', doctors: [id(s.drB), id(s.drA)] },
      { serviceItem: id(s.suero), kind: 'enfermeria' },
    ],
  });
  assert.ok(r.statusCode < 400, JSON.stringify(r.payload));
  const c = await Appointment.findById(s.cita._id).lean();
  const docs = c.turns.filter((t) => t.kind === 'doctor').map((t) => String(t.user));
  assert.deepEqual(docs, [id(s.drA), id(s.drB)], 'el doctor B entra solo a la cola, A una sola vez');
  const porServicio = Object.fromEntries(c.serviceAttendants.map((a) => [a.name, { kind: a.kind, doctors: a.doctors.map(String) }]));
  assert.deepEqual(porServicio['Consulta'], { kind: 'doctor', doctors: [id(s.drA)] });
  assert.deepEqual(porServicio['Eco 360'], { kind: 'doctor', doctors: [id(s.drB), id(s.drA)] });
  assert.deepEqual(porServicio['Sueroterapia'], { kind: 'enfermeria', doctors: [] });
});

test('obligatorio: falta un servicio, falta el doctor, o un doctor sin servicio', async () => {
  const s = await seed();
  let r = await asignar(s, {
    steps: [{ kind: 'doctor', user: id(s.drA) }],
    serviceAttendants: [{ serviceItem: id(s.consulta), kind: 'doctor', doctors: [id(s.drA)] }],
  });
  assert.equal(r.statusCode, 400);
  assert.match(r.payload.message, /Eco 360/);

  r = await asignar(s, {
    steps: [],
    serviceAttendants: [
      { serviceItem: id(s.consulta), kind: 'doctor', doctors: [] },
      { serviceItem: id(s.eco), kind: 'enfermeria' },
      { serviceItem: id(s.suero), kind: 'enfermeria' },
    ],
  });
  assert.equal(r.statusCode, 400);
  assert.match(r.payload.message, /doctor que atiende «Consulta»/);

  r = await asignar(s, {
    steps: [{ kind: 'doctor', user: id(s.drA) }, { kind: 'doctor', user: id(s.drC) }],
    serviceAttendants: [
      { serviceItem: id(s.consulta), kind: 'doctor', doctors: [id(s.drA)] },
      { serviceItem: id(s.eco), kind: 'doctor', doctors: [id(s.drA)] },
      { serviceItem: id(s.suero), kind: 'enfermeria' },
    ],
  });
  assert.equal(r.statusCode, 400, 'el doctor C no atiende ningún servicio');

  // Varios doctores sin decir qué hace cada uno: no se adivina.
  r = await asignar(s, { steps: [{ kind: 'doctor', user: id(s.drA) }, { kind: 'doctor', user: id(s.drB) }] });
  assert.equal(r.statusCode, 400);
  assert.match(r.payload.message, /qué servicio atiende cada doctor/);
});

test('sin lista y con un solo doctor (odontología, pantallas viejas): todo es de él', async () => {
  const s = await seed();
  const r = await asignar(s, { steps: [{ kind: 'doctor', user: id(s.drA) }] });
  assert.ok(r.statusCode < 400, JSON.stringify(r.payload));
  const c = await Appointment.findById(s.cita._id).lean();
  assert.equal(c.serviceAttendants.length, 3);
  assert.ok(c.serviceAttendants.every((a) => a.kind === 'doctor' && String(a.doctors[0]) === id(s.drA)));
});

test('añadir un servicio a una cita terminada pide su doctor y le abre turno cerrado', async () => {
  const s = await seed({ status: 'pendiente', extras: false });
  let r = await asignar(s, {
    steps: [{ kind: 'doctor', user: id(s.drA) }],
    serviceAttendants: [{ serviceItem: id(s.consulta), kind: 'doctor', doctors: [id(s.drA)] }],
  });
  assert.ok(r.statusCode < 400, JSON.stringify(r.payload));
  // El doctor A atiende y la cita termina.
  await Appointment.updateOne({ _id: s.cita._id }, { $set: { status: 'completada', 'turns.0.status': 'completado', 'turns.0.completedAt': new Date() } });

  const cambiar = (body) => H.runController(appt.updateServiceAndValue, H.mockReq(s.clinicId, s.userId, body, { role: 'admin', params: { id: String(s.cita._id) } }));
  r = await cambiar({ additionalServices: [id(s.eco)] });
  assert.equal(r.statusCode, 400, 'sin decir quién atiende la eco no se guarda');
  assert.match(r.payload.message, /Eco 360/);

  // Quitarle a A la consulta que ya atendió no vale.
  r = await cambiar({
    additionalServices: [id(s.eco)],
    serviceAttendants: [
      { serviceItem: id(s.consulta), kind: 'doctor', doctors: [id(s.drB)] },
      { serviceItem: id(s.eco), kind: 'doctor', doctors: [id(s.drB)] },
    ],
  });
  assert.equal(r.statusCode, 400);

  r = await cambiar({
    additionalServices: [id(s.eco)],
    serviceAttendants: [
      { serviceItem: id(s.consulta), kind: 'doctor', doctors: [id(s.drA)] },
      { serviceItem: id(s.eco), kind: 'doctor', doctors: [id(s.drB)] },
    ],
  });
  assert.ok(r.statusCode < 400, JSON.stringify(r.payload));
  const c = await Appointment.findById(s.cita._id).lean();
  const turnoB = c.turns.find((t) => String(t.user) === id(s.drB));
  assert.equal(turnoB?.status, 'completado', 'la cita ya terminó: el turno de B nace cerrado');
  assert.equal(c.serviceAttendants.find((a) => a.name === 'Eco 360').doctors.map(String)[0], id(s.drB));
});

test('cambiar el doctor desde el formulario mueve sus servicios', async () => {
  const s = await seed();
  await asignar(s, {
    steps: [{ kind: 'doctor', user: id(s.drA) }],
    serviceAttendants: [
      { serviceItem: id(s.consulta), kind: 'doctor', doctors: [id(s.drA)] },
      { serviceItem: id(s.eco), kind: 'doctor', doctors: [id(s.drA)] },
      { serviceItem: id(s.suero), kind: 'enfermeria' },
    ],
  });
  const { fijarDoctorDeLaCita } = require('../utils/appointmentTurns');
  const doc = await Appointment.findById(s.cita._id);
  fijarDoctorDeLaCita(doc, s.drC._id, { por: s.userId });
  await doc.save();
  const c = await Appointment.findById(s.cita._id).lean();
  assert.deepEqual(
    c.serviceAttendants.filter((a) => a.kind === 'doctor').map((a) => a.doctors.map(String)),
    [[id(s.drC)], [id(s.drC)]],
  );
});

test('atención sin cita: el servicio queda a nombre de quien escribió el seguimiento', async () => {
  const s = await seed();
  const apt = await crearCitaAtencionInmediata({ Appointment,
    clinicId: s.clinicId, patientId: s.patient._id, user: s.drB, role: 'doctor',
    serviceItem: s.eco._id, serviceName: 'Eco 360', estado: 'cerrada',
  });
  const c = await Appointment.findById(apt._id).lean();
  assert.equal(c.serviceAttendants.length, 1);
  assert.equal(String(c.serviceAttendants[0].doctors[0]), id(s.drB));
});

test('métricas por doctor: cada uno sus servicios, el compartido con valor completo y diciendo con quién', async () => {
  const s = await seed();
  await asignar(s, {
    steps: [{ kind: 'doctor', user: id(s.drA) }],
    serviceAttendants: [
      { serviceItem: id(s.consulta), kind: 'doctor', doctors: [id(s.drA)] },
      { serviceItem: id(s.eco), kind: 'doctor', doctors: [id(s.drA), id(s.drB)] },
      { serviceItem: id(s.suero), kind: 'enfermeria' },
    ],
  });
  // Sin factura: el valor escrito ($90) se reparte entre los 3 servicios.
  await Appointment.updateOne({ _id: s.cita._id }, { $set: { status: 'completada', agreedValue: 90 } });
  const reports = require('../controllers/reportController');
  const ymd = H.docDate().toLocaleDateString('en-CA', { timeZone: 'America/Guayaquil' });
  const r = await H.runController(reports.doctorServices, H.mockReq(s.clinicId, s.userId, {}, {
    role: 'admin', query: { startDate: ymd, endDate: ymd },
  }));
  assert.ok(r.statusCode < 400, JSON.stringify(r.payload));
  const porNombre = Object.fromEntries(r.payload.doctores.map((d) => [d.doctor, d]));
  assert.equal(porNombre['Doctor A'].servicios, 2);
  assert.equal(porNombre['Doctor A'].valor, 60);
  assert.equal(porNombre['Doctor B'].servicios, 1);
  assert.equal(porNombre['Doctor B'].valor, 30, 'el servicio compartido vale completo para cada uno');
  const ecoB = porNombre['Doctor B'].porServicio.find((p) => p.servicio === 'Eco 360');
  assert.deepEqual(ecoB.conQuien, ['Doctor A']);
  assert.equal(porNombre['Doctor B'].detalle[0].conOtros[0], 'Doctor A');
  // Los totales cuentan cada servicio una vez.
  assert.deepEqual(r.payload.totales, { citas: 1, servicios: 3, valor: 90, sinValor: 0 });
});
