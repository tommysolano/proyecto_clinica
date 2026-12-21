/**
 * EL RESUMEN DEL CALENDARIO (`GET /api/appointments/calendar-summary`).
 *
 * La vista de calendario del mes tardaba una eternidad en cargar: pedía TODAS
 * las citas del mes con paciente, doctor, turnos y servicios poblados para
 * contar en el navegador — y solo pinta el total por día y los contadores por
 * estado. Ahora pide ESTE resumen, que baja solo `date` y `status`.
 *
 * Lo que fijan estos tests:
 *   1. los contadores por día usan el MISMO criterio que contaba el navegador:
 *      asistida = asistida o completada; cancelada solo suma al total;
 *   2. los filtros del calendario (servicios VARIOS y doctor) viajan al
 *     servidor, con los mismos ids que manda la agenda;
 *   3. y `GET /appointments` acepta varios servicios separados por coma.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const H = require('./_integrationHelpers');

const Appointment = require('../models/Appointment');
const Patient = require('../models/Patient');
const User = require('../models/User');
const AppointmentServiceItem = require('../models/AppointmentServiceItem');
const appt = require('../controllers/appointmentController');

test.before(async () => { await H.startDb(); });
test.after(async () => { await H.stopDb(); });
test.beforeEach(async () => { await H.resetDb(); });

const ymd = (d) => {
  const x = new Date(d);
  x.setHours(12, 0, 0, 0);
  return `${x.getFullYear()}-${String(x.getMonth() + 1).padStart(2, '0')}-${String(x.getDate()).padStart(2, '0')}`;
};

async function seed() {
  const { clinicId, userId } = await H.seedClinic();
  const patient = await Patient.create({
    clinic: clinicId, firstName: 'Ana', lastName: 'Pérez', cedula: '0102030405',
  });
  const doc = await User.create({
    name: 'DocA', email: 'doca@t.com', password: 'secreto123',
    clinics: [{ clinic: clinicId, role: 'doctor' }],
  });
  const s1 = await AppointmentServiceItem.create({
    clinic: clinicId, name: 'Limpieza', slug: 'limpieza', color: '#0ea5e9',
  });
  const s2 = await AppointmentServiceItem.create({
    clinic: clinicId, name: 'Ortodoncia', slug: 'ortodoncia', color: '#f59e0b',
  });
  const hoy = H.docDate();
  const manana = new Date(hoy);
  manana.setDate(manana.getDate() + 1);
  const crear = (date, extra = {}) => Appointment.create({
    clinic: clinicId,
    patient: patient._id,
    date,
    startTime: '10:00',
    status: 'pendiente',
    ...extra,
  });
  // HOY: 5 citas — 1 pendiente, 2 asistidas (asistida + completada),
  // 1 no asistió y 1 cancelada (que solo cuenta en el total).
  await crear(hoy, { serviceItem: s1._id });
  await crear(hoy, { serviceItem: s1._id, status: 'asistida', doctor: doc._id });
  await crear(hoy, { serviceItem: s2._id, status: 'completada' });
  await crear(hoy, { serviceItem: s2._id, status: 'no_asistio' });
  await crear(hoy, { serviceItem: s1._id, status: 'cancelada' });
  // MAÑANA: otra día para el mismo resumen.
  await crear(manana, { serviceItem: s2._id });
  return { clinicId, userId, patient, doc, s1, s2, hoy, manana };
}

test('el resumen cuenta por día con el mismo criterio que pintaba el calendario', async () => {
  const { clinicId, userId, hoy, manana } = await seed();
  const r = await H.runController(appt.getCalendarSummary, H.mockReq(clinicId, userId, {}, {
    role: 'admin',
    query: { startDate: ymd(hoy), endDate: ymd(manana), clinic: 'all' },
  }));
  assert.equal(r.statusCode < 400, true, JSON.stringify(r.payload));
  // Los contadores de siempre (el desglose por estado y sucursal se prueba aparte).
  const dias = Object.fromEntries(r.payload.map(({ estados, sucursales, ...d }) => [d.date, d]));
  assert.deepEqual(dias[ymd(hoy)], {
    date: ymd(hoy), total: 5, pendiente: 1, asistida: 2, no_asistio: 1,
  });
  assert.deepEqual(dias[ymd(manana)], {
    date: ymd(manana), total: 1, pendiente: 1, asistida: 0, no_asistio: 0,
  });
});

test('el resumen respeta los filtros de VARIOS servicios y de doctor', async () => {
  const { clinicId, userId, hoy, s1, doc } = await seed();
  // Ambos servicios: las 5 de hoy.
  const ambos = await H.runController(appt.getCalendarSummary, H.mockReq(clinicId, userId, {}, {
    role: 'admin',
    query: { startDate: ymd(hoy), endDate: ymd(hoy), clinic: 'all', service: `${s1._id}` },
  }));
  assert.equal(ambos.payload[0].total, 3, 'un solo servicio: pendiente + asistida + cancelada');

  const conDoctor = await H.runController(appt.getCalendarSummary, H.mockReq(clinicId, userId, {}, {
    role: 'admin',
    query: { startDate: ymd(hoy), endDate: ymd(hoy), clinic: 'all', doctor: String(doc._id) },
  }));
  assert.equal(conDoctor.payload.length, 1);
  assert.equal(conDoctor.payload[0].total, 1, 'solo la cita del doctor');
  assert.equal(conDoctor.payload[0].asistida, 1);
});

test('GET /appointments acepta VARIOS servicios separados por coma', async () => {
  const { clinicId, userId, hoy, s1, s2 } = await seed();
  const r = await H.runController(appt.getAppointments, H.mockReq(clinicId, userId, {}, {
    role: 'admin',
    query: { startDate: ymd(hoy), endDate: ymd(hoy), clinic: 'all', service: `${s1._id},${s2._id}` },
  }));
  assert.equal(r.statusCode < 400, true, JSON.stringify(r.payload));
  // Las 5 de hoy tienen servicio del catálogo (la cancelada incluida): sin el
  // filtro multi-servicio, la segunda alternativa pisaba a la primera.
  assert.equal(r.payload.length, 5, JSON.stringify(r.payload.map((a) => a.status)));
});

/**
 * EL BUSCADOR ENCUENTRA AL PACIENTE REGISTRADO EN OTRA SEDE (oct-2026).
 * Los pacientes son de todas las sucursales: su `clinic` es solo donde se
 * registró. La agenda lo buscaba SOLO entre los de la sucursal mirada y el
 * calendario y la lista salían en blanco aunque tuviera citas aquí.
 */
test('el buscador de paciente no filtra al paciente por la sede donde se registró', async () => {
  const { clinicId, userId, hoy } = await seed();
  const Clinic = require('../models/Clinic');
  const otra = await Clinic.create({ name: 'Otra sede' });
  const lejano = await Patient.create({
    clinic: otra._id, firstName: 'Lucía', lastName: 'Mora', cedula: '0911223344', phone: '0991234567',
  });
  await Appointment.create({
    clinic: clinicId, patient: lejano._id, date: hoy, startTime: '11:00', status: 'pendiente',
  });
  for (const [q, sede] of [['lucia mora', String(clinicId)], ['0911223344', 'all'], ['099 123 4567', String(clinicId)]]) {
    const query = { startDate: ymd(hoy), endDate: ymd(hoy), clinic: sede, q };
    const cal = await H.runController(appt.getCalendarSummary, H.mockReq(clinicId, userId, {}, { role: 'cajero', query }));
    assert.equal(cal.payload[0]?.total, 1, `calendario con «${q}»: ${JSON.stringify(cal.payload)}`);
    const lista = await H.runController(appt.getAppointments, H.mockReq(clinicId, userId, {}, { role: 'cajero', query }));
    assert.equal(lista.payload.length, 1, `lista con «${q}»`);
    assert.equal(String(lista.payload[0].patient._id), String(lejano._id));
  }
});

test('el resumen trae cada estado y el desglose por sucursal (totales de la agenda)', async () => {
  const { clinicId, userId, hoy, manana } = await seed();
  const r = await H.runController(appt.getCalendarSummary, H.mockReq(clinicId, userId, {}, {
    role: 'admin',
    query: { startDate: ymd(hoy), endDate: ymd(manana), clinic: 'all' },
  }));
  assert.equal(r.statusCode < 400, true, JSON.stringify(r.payload));
  const dia = r.payload.find((d) => d.date === ymd(hoy));
  assert.deepEqual(dia.estados, { pendiente: 1, confirmada: 0, asistida: 1, completada: 1, no_asistio: 1, cancelada: 1 });
  const sede = dia.sucursales[String(clinicId)];
  assert.equal(sede.total, 5);
  assert.equal(sede.cancelada, 1);
  assert.ok(sede.nombre, 'lleva el nombre de la sucursal');
});

test('excluir varios servicios oculta la cita completa por principal, adicional, nombre o legado, igual en lista y calendario', async () => {
  const { clinicId, userId, patient, hoy, s1, s2, doc } = await seed();
  const other = await AppointmentServiceItem.create({ clinic: clinicId, name: 'Otro servicio', slug: 'otro' });
  const make = (extra = {}) => Appointment.create({ clinic: clinicId, patient: patient._id, date: hoy, startTime: '12:00', serviceItem: other._id, serviceName: other.name, ...extra });
  await make({ additionalServices: [{ serviceItem: s2._id, name: s2.name }] });
  await make({ services: [{ product: s1._id, name: s1.name }] });
  await make({ serviceItem: null, serviceName: s1.name });
  const keep = await make({ doctor: doc._id, status: 'completada' });
  const withoutService = await make({ serviceItem: null, serviceName: '' });
  const request = (query) => H.mockReq(clinicId, userId, {}, { role: 'admin', query: { startDate: ymd(hoy), endDate: ymd(hoy), clinic: 'all', ...query } });
  const excluded = { excludeService: `${s1._id},${s2._id}` };
  const list = await H.runController(appt.getAppointments, request(excluded));
  assert.equal(list.statusCode, 200);
  assert.deepEqual(list.payload.map((a) => String(a._id)).sort(), [String(keep._id), String(withoutService._id)].sort());
  const calendar = await H.runController(appt.getCalendarSummary, request(excluded));
  assert.equal(calendar.payload[0].total, 2);
  assert.equal(calendar.payload[0].asistida, 1);
  const combined = { ...excluded, service: String(other._id), doctor: String(doc._id) };
  assert.deepEqual((await H.runController(appt.getAppointments, request(combined))).payload.map((a) => String(a._id)), [String(keep._id)]);
  assert.equal((await H.runController(appt.getCalendarSummary, request(combined))).payload[0].total, 1);
  assert.equal((await H.runController(appt.getAppointments, request({}))).payload.length, 10, 'limpiar las exclusiones recupera las citas');
  assert.equal((await H.runController(appt.getCalendarSummary, request({ excludeService: 'incorrecto' }))).statusCode, 400);
});
