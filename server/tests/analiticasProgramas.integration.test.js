/**
 * ANALÍTICAS DEL CRM POR PROGRAMA DE PUBLICIDAD (oct-2026).
 *
 * Programa = gasto por mes + anuncios (ids de las automatizaciones) + servicios
 * del inventario. Lo que se vigila: que cada cita creada desde el chat caiga en
 * su programa, que se cuente cómo terminó, y que el ingreso deje fuera los
 * canjes, los servicios que no generan ingresos y lo que no se atendió.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const H = require('./_integrationHelpers');

const Appointment = require('../models/Appointment');
const AppointmentServiceItem = require('../models/AppointmentServiceItem');
const Conversation = require('../models/Conversation');
const Patient = require('../models/Patient');
const Workflow = require('../models/Workflow');
require('../models/Clinic');
const ctrl = require('../controllers/adProgramController');
const { invalidateCompanyCache } = require('../utils/companies');

test.before(async () => { await H.startDb(); });
test.after(async () => { await H.stopDb(); invalidateCompanyCache(); });
test.beforeEach(async () => { await H.resetDb(); invalidateCompanyCache(); });

const ok = (r) => { assert.ok(r.statusCode < 400, JSON.stringify(r.payload)); return r.payload; };
const hoy = () => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};
const mes = () => hoy().slice(0, 7);

async function seed() {
  const { clinicId, userId } = await H.seedClinic();
  const detox = await AppointmentServiceItem.create({ clinic: clinicId, name: 'Detox Plus', slug: 'detox-plus' });
  const valoracion = await AppointmentServiceItem.create({ clinic: clinicId, name: 'Valoración', slug: 'valoracion' });
  const otro = await AppointmentServiceItem.create({ clinic: clinicId, name: 'Ecografía', slug: 'eco' });
  const patient = await Patient.create({ clinic: clinicId, firstName: 'Ana', lastName: 'Vera' });
  return { clinicId, userId, detox, valoracion, otro, patient };
}

const chat = (clinicId, patient, adId = '') => Conversation.create({
  clinic: clinicId, phone: `5939${Math.floor(Math.random() * 1e8)}`, patient: patient._id,
  attribution: { adId },
});

const cita = (clinicId, patient, conv, servicio, extra = {}) => Appointment.create({
  clinic: clinicId, patient: patient._id, conversation: conv._id, date: new Date(), startTime: '10:00',
  serviceItem: servicio._id, serviceName: servicio.name, ...extra,
});

const pedir = (clinicId, userId, body = {}, extra = {}) => H.mockReq(clinicId, userId, body, extra);

test('los anuncios de cada automatización se ofrecen en bloque', async () => {
  const { clinicId, userId } = await seed();
  await Workflow.create({
    clinic: clinicId, name: 'Detox anuncios', active: true,
    nodes: [{ id: 't', type: 'trigger', data: { triggers: [{ type: 'ctwa_ad', adFilter: '111, 222' }] } }],
  });
  await Workflow.create({
    clinic: clinicId, name: 'Sin anuncio', active: true,
    triggers: [{ type: 'keyword', keywords: ['hola'] }],
  });
  const fuentes = ok(await H.runController(ctrl.adSources, pedir(clinicId, userId)));
  assert.equal(fuentes.length, 1);
  assert.deepEqual(fuentes[0].adIds, ['111', '222']);
});

test('un anuncio no puede estar en dos programas', async () => {
  const { clinicId, userId } = await seed();
  ok(await H.runController(ctrl.create, pedir(clinicId, userId, { name: 'Detox', anuncios: [{ adId: '111' }] })));
  const r = await H.runController(ctrl.create, pedir(clinicId, userId, { name: 'Otro', anuncios: [{ adId: '111' }] }));
  assert.equal(r.statusCode, 400);
  assert.match(r.payload.message, /Detox/);
});

test('citas por programa: estados, ingresos, canjes y servicios sin ingreso', async () => {
  const { clinicId, userId, detox, valoracion, otro, patient } = await seed();
  const prog = ok(await H.runController(ctrl.create, pedir(clinicId, userId, {
    name: 'Detox',
    gastos: [{ mes: mes(), monto: 100 }, { mes: '2001-01', monto: 999 }],
    anuncios: [{ adId: 'AD1' }],
    servicios: [
      { serviceItem: String(detox._id), name: detox.name },
      { serviceItem: String(valoracion._id), name: valoracion.name, generaIngresos: false },
    ],
  })));

  const c1 = await chat(clinicId, patient, 'AD1');
  await cita(clinicId, patient, c1, detox, { status: 'completada', agreedValue: 80 });
  await cita(clinicId, patient, c1, detox, { status: 'asistida', agreedValue: 0, isCanje: true });
  await cita(clinicId, patient, c1, valoracion, { status: 'asistida', agreedValue: 20 });
  await cita(clinicId, patient, c1, detox, { status: 'cancelada', agreedValue: 50 });
  await cita(clinicId, patient, c1, detox, { status: 'no_asistio' });
  await cita(clinicId, patient, c1, detox, { status: 'pendiente', agreedValue: 40 });

  // Chat SIN anuncio pero con un servicio del programa: cae por servicio.
  const c2 = await chat(clinicId, patient, '');
  await cita(clinicId, patient, c2, detox, { status: 'pendiente' });
  // Chat sin anuncio y con un servicio de ningún programa: sin programa.
  await cita(clinicId, patient, c2, otro, { status: 'pendiente' });
  // Cita de la agenda (sin chat): no cuenta.
  await Appointment.create({ clinic: clinicId, patient: patient._id, date: new Date(), startTime: '11:00', serviceItem: detox._id });

  const r = ok(await H.runController(ctrl.analytics, pedir(clinicId, userId, {}, { query: { from: hoy(), to: hoy() } })));
  const p = r.programas.find((x) => String(x._id) === String(prog._id));
  assert.equal(p.citas, 7);
  assert.equal(p.efectivas, 3);
  assert.equal(p.canceladas, 1);
  assert.equal(p.noAsistio, 1);
  assert.equal(p.pendientes, 2);
  assert.equal(p.canjes, 1);
  assert.equal(p.sinIngreso, 1, 'la valoración no genera ingresos');
  assert.equal(p.ingresos, 80, 'solo lo atendido, sin canje ni servicio sin ingreso');
  assert.equal(p.valorAgendado, 120, 'lo que sigue en pie: 80 + 40');
  // Un solo día del rango: 100 ÷ días del mes (el gasto de 2001 no entra).
  const diasDelMes = new Date(new Date().getFullYear(), new Date().getMonth() + 1, 0).getDate();
  assert.equal(p.gasto, Math.round((100 / diasDelMes) * 100) / 100, 'gasto proporcional a los días');
  // Al gasto escrito se le suma el 22,5 % de impuestos, y los indicadores usan ese total.
  const total = Math.round((p.gasto + Math.round(p.gasto * 22.5) / 100) * 100) / 100;
  assert.equal(r.tasaImpuesto, 0.225);
  assert.equal(p.gastoTotal, total);
  assert.equal(p.costoPorCita, total / 7);
  assert.equal(p.costoPorEfectiva, total / 3);
  assert.equal(p.roi, (80 - total) / total);
  assert.equal(p.pesoPublicidad, total / 80);
  // Por anuncio: AD1 trajo 6 citas; la del servicio va en su propia fila.
  const ad1 = p.anuncios.find((a) => a.adId === 'AD1');
  assert.equal(ad1.citas, 6);
  assert.equal(ad1.efectivas, 3);
  assert.equal(ad1.chats, 1, 'el chat que llegó hoy por AD1');
  assert.equal(p.anuncios.find((a) => a.porServicio).citas, 1);
  assert.equal(p.chats, 1);
  assert.equal(p.citasDetalle.filter((d) => d.atribucion === 'servicio').length, 1);
  assert.equal(r.sinPrograma.citas, 1);
});

test('Todas las citas incluye agenda y sin programa sin duplicar las del chat ni atribuirlas a anuncios', async () => {
  const s = await seed();
  ok(await H.runController(ctrl.create, pedir(s.clinicId, s.userId, { name: 'Detox', anuncios: [{ adId: 'AD1' }], servicios: [{ serviceItem: String(s.detox._id), name: s.detox.name }] })));
  const conv = await chat(s.clinicId, s.patient, 'AD1');
  await cita(s.clinicId, s.patient, conv, s.detox, { status: 'completada', agreedValue: 80, createdByRole: 'marketing' });
  await cita(s.clinicId, s.patient, conv, s.detox, { conversation: null, status: 'asistida', agreedValue: 30, createdByRole: 'call_center' });
  await cita(s.clinicId, s.patient, conv, s.detox, { conversation: null, status: 'cancelada', agreedValue: 60, createdByRole: 'cajero' });
  const unassigned = await cita(s.clinicId, s.patient, conv, s.otro, { conversation: null, status: 'completada', agreedValue: 40 });
  const query = { from: hoy(), to: hoy() };
  const crm = ok(await H.runController(ctrl.analytics, pedir(s.clinicId, s.userId, {}, { query })));
  assert.equal(crm.origen, 'chat');
  assert.equal(crm.totales.citas, 1, 'el filtro real es el vínculo al chat, no el rol del creador');
  const all = ok(await H.runController(ctrl.analytics, pedir(s.clinicId, s.userId, {}, { query: { ...query, origen: 'todas' } })));
  assert.equal(all.totales.citas, 4);
  assert.equal(all.totales.efectivas, 3);
  assert.equal(all.totales.canceladas, 1);
  assert.equal(all.totales.ingresos, 150, 'incluye ingresos de las citas sin programa, excluye canceladas');
  assert.equal(all.programas[0].citas, 3);
  assert.equal(all.programas[0].anuncios.find((a) => a.adId === 'AD1').citas, 1);
  assert.equal(all.programas[0].anuncios.find((a) => a.porServicio).citas, 2);
  assert.equal(all.sinPrograma.citas, 1);
  assert.equal(String(all.sinPrograma.citasDetalle[0]._id), String(unassigned._id));
  assert.equal(all.sinPrograma.citasDetalle[0].conversation, null);
  assert.equal(all.sinPrograma.citasDetalle[0].origen, 'agenda');
  assert.equal(all.serie.reduce((n, d) => n + d.citas, 0), 4);
  assert.equal(all.serie.reduce((n, d) => n + d.efectivas, 0), 3);
  assert.deepEqual(all.chatsAnuncios, crm.chatsAnuncios);
  assert.equal(all.programas[0].gasto, crm.programas[0].gasto);
});

test('asistencias del programa incluyen servicios adicionales y coinciden con asistidas y completadas de la agenda', async () => {
  const s = await seed();
  const prog = ok(await H.runController(ctrl.create, pedir(s.clinicId, s.userId, {
    name: 'Detox', servicios: [{ serviceItem: String(s.detox._id), name: s.detox.name }],
  })));
  const conv = await chat(s.clinicId, s.patient);
  const appointments = [
    { serviceItem: s.detox._id, status: 'asistida' },
    { status: 'completada', additionalServices: [{ serviceItem: s.detox._id, name: s.detox.name }] },
    // El mismo servicio principal y adicional sigue siendo UNA asistencia.
    { serviceItem: s.detox._id, status: 'completada', additionalServices: [{ serviceItem: s.detox._id, name: s.detox.name }] },
    { status: 'no_asistio', additionalServices: [{ serviceItem: s.detox._id, name: s.detox.name }] },
    { status: 'cancelada', additionalServices: [{ serviceItem: s.detox._id, name: s.detox.name }] },
    { status: 'pendiente', additionalServices: [{ serviceItem: s.detox._id, name: s.detox.name }] },
  ];
  for (const appointment of appointments) {
    await cita(s.clinicId, s.patient, conv, s.otro, {
      conversation: null, agreedValue: 10, ...appointment,
      serviceName: appointment.serviceItem ? s.detox.name : s.otro.name,
    });
  }
  const result = ok(await H.runController(ctrl.analytics, pedir(s.clinicId, s.userId, {}, {
    query: { from: hoy(), to: hoy(), por: 'cita', origen: 'todas' },
  })));
  const calendar = ok(await H.runController(require('../controllers/appointmentController').getCalendarSummary,
    pedir(s.clinicId, s.userId, {}, { query: { startDate: hoy(), endDate: hoy(), service: String(s.detox._id), clinic: 'all' } })));
  const program = result.programas.find((p) => String(p._id) === String(prog._id));
  const calendarAttended = calendar.reduce((n, day) => n + day.estados.asistida + day.estados.completada, 0);
  assert.equal(calendarAttended, 3);
  assert.equal(program.efectivas, calendarAttended);
  assert.equal(program.citas, 6);
  assert.equal(program.canceladas, 1);
  assert.equal(program.noAsistio, 1);
  assert.equal(program.pendientes, 1);
  assert.equal(program.ingresos, 25, 'la visita con otro servicio reparte su valor entre ambos');
  assert.equal(result.totales.efectivas, 3);
  assert.equal(program.citasDetalle.length, 6);
  assert.equal(program.serie.reduce((n, day) => n + day.efectivas, 0), 3);
});

test('el chat también reconoce el servicio adicional por su nombre histórico, sin duplicar asistencias', async () => {
  const s = await seed();
  ok(await H.runController(ctrl.create, pedir(s.clinicId, s.userId, {
    name: 'Detox', servicios: [{ serviceItem: String(s.detox._id), name: s.detox.name }],
  })));
  const conv = await chat(s.clinicId, s.patient);
  await cita(s.clinicId, s.patient, conv, s.otro, {
    status: 'asistida', agreedValue: 20,
    additionalServices: [{ name: ' DETOX  PLUS ' }],
  });
  await cita(s.clinicId, s.patient, conv, s.otro, {
    status: 'completada', agreedValue: 20,
    additionalServices: [{ serviceItem: s.detox._id, name: s.detox.name }, { serviceItem: s.detox._id, name: s.detox.name }],
  });
  const result = ok(await H.runController(ctrl.analytics, pedir(s.clinicId, s.userId, {}, {
    query: { from: hoy(), to: hoy(), por: 'cita', origen: 'chat' },
  })));
  assert.equal(result.programas[0].efectivas, 2);
  assert.equal(result.programas[0].citas, 2);
  assert.equal(result.programas[0].ingresos, 40);
  assert.equal(result.sinPrograma.citas, 0);
});

test('Todas las citas funciona sin programas y respeta fecha de creación o fecha de cita', async () => {
  const s = await seed();
  await Appointment.create({ clinic: s.clinicId, patient: s.patient._id, date: new Date(), createdAt: new Date('2001-01-01'), startTime: '10:00', status: 'completada', agreedValue: 15 });
  const query = { from: hoy(), to: hoy(), origen: 'todas' };
  const creation = ok(await H.runController(ctrl.analytics, pedir(s.clinicId, s.userId, {}, { query })));
  assert.equal(creation.totales.citas, 0);
  const scheduled = ok(await H.runController(ctrl.analytics, pedir(s.clinicId, s.userId, {}, { query: { ...query, por: 'cita' } })));
  assert.equal(scheduled.totales.citas, 1);
  assert.equal(scheduled.programas.length, 0);
  assert.equal(scheduled.sinPrograma.citas, 1);
  assert.equal(scheduled.totales.ingresos, 15);
  assert.equal(scheduled.serie.reduce((n, d) => n + d.citas, 0), 1);
  const invalid = await H.runController(ctrl.analytics, pedir(s.clinicId, s.userId, {}, { query: { ...query, origen: 'desconocido' } }));
  assert.equal(invalid.statusCode, 400);
});

test('Todas las citas usa el alcance de la agenda y la sucursal real, aunque el CRM cambie la activa', async () => {
  const s = await seed();
  const Clinic = require('../models/Clinic');
  const companyA = new H.mongoose.Types.ObjectId(); const companyB = new H.mongoose.Types.ObjectId();
  await Clinic.create({ _id: s.clinicId, name: 'Ancla CRM', company: companyA });
  const branch = await Clinic.create({ name: 'Sucursal activa', company: companyB });
  const sister = await Clinic.create({ name: 'Sucursal hermana', company: companyB });
  for (const clinic of [s.clinicId, branch._id, sister._id]) await Appointment.create({ clinic, patient: s.patient._id, date: new Date(), startTime: '10:00' });
  const query = { from: hoy(), to: hoy(), origen: 'todas' };
  const req = pedir(s.clinicId, s.userId, {}, { query });
  req.userClinicId = branch._id;
  const admin = ok(await H.runController(ctrl.analytics, req));
  assert.equal(admin.totales.citas, 2, 'cuenta la empresa de la sede real, no solo el ancla CRM');
  const marketing = ok(await H.runController(ctrl.analytics, { ...req, role: 'marketing' }));
  // Dic-2026: la agenda de marketing es la de la empresa activa (como el super admin).
  assert.equal(marketing.totales.citas, 2, 'marketing tiene el alcance de su agenda: la empresa activa');
});

test('el gasto del mes se reparte por día y solo cuentan los días ya transcurridos', () => {
  const g = { gastos: [{ mes: '2026-10', monto: 775 }] };
  const hoy = new Date(2026, 9, 9, 15, 0);
  // Del 1 al 9 de octubre: 775 / 31 * 9 = 225.
  assert.deepEqual(ctrl._gastoDelRango(g, new Date(2026, 9, 1), new Date(2026, 9, 31, 23, 59), hoy), { gasto: 225, dias: 9 });
  // Un rango que termina en el futuro no suma los días que aún no pasan.
  assert.equal(ctrl._gastoDelRango(g, new Date(2026, 9, 1), new Date(2026, 11, 31), hoy).gasto, 225);
  // Mes completo ya pasado: entero.
  assert.equal(ctrl._gastoDelRango(g, new Date(2026, 9, 1), new Date(2026, 9, 31, 23, 59), new Date(2026, 10, 5)).gasto, 775);
});

test('el gasto mensual antiguo sigue corriendo en los meses siguientes sin cargarlo otra vez', () => {
  const p = { gastos: [{ mes: '2026-10', monto: 775 }] };
  // Noviembre no tiene registro: siguen los $25 al día de octubre.
  const r = ctrl._gastoDelRango(p, new Date(2026, 10, 1), new Date(2026, 10, 30, 23, 59), new Date(2026, 11, 5));
  assert.deepEqual(r, { gasto: 750, dias: 30 });
});

test('un cambio de tarifa rige desde su fecha y no altera los días anteriores', () => {
  const p = { tarifas: [{ desde: '2026-11-02', montoDiario: 35 }, { desde: '2026-10-01', montoDiario: 30 }] };
  const hoy = new Date(2026, 11, 20);
  // 1/11 a $30 + 2 al 30/11 (29 días) a $35.
  assert.deepEqual(ctrl._gastoDelRango(p, new Date(2026, 10, 1), new Date(2026, 10, 30, 23, 59), hoy), { gasto: 1045, dias: 30 });
  // Octubre entero sigue a $30.
  assert.equal(ctrl._gastoDelRango(p, new Date(2026, 9, 1), new Date(2026, 9, 31, 23, 59), hoy).gasto, 930);
  // Antes de la primera tarifa no hay gasto.
  assert.deepEqual(ctrl._gastoDelRango(p, new Date(2026, 8, 1), new Date(2026, 8, 30, 23, 59), hoy), { gasto: 0, dias: 0 });
  // Una tarifa de $0 pausa el gasto.
  const pausado = { tarifas: [...p.tarifas, { desde: '2026-11-10', montoDiario: 0 }] };
  assert.deepEqual(ctrl._gastoDelRango(pausado, new Date(2026, 10, 9), new Date(2026, 10, 12, 23, 59), hoy), { gasto: 35, dias: 1 });
});

test('historial de gasto: un cambio a mitad de mes muestra los dos valores y cuadra con lo gastado', () => {
  const p = { tarifas: [{ desde: '2026-11-20', montoDiario: 14 }, { desde: '2026-12-08', montoDiario: 20 }] };
  const hoy = new Date(2026, 11, 28, 12);
  const [dic, nov, ...resto] = ctrl._historialDeGasto(p, hoy);
  assert.equal(resto.length, 0);
  assert.deepEqual(dic.tramos, [
    { desde: '2026-12-01', hasta: '2026-12-07', dias: 7, montoDiario: 14, antes: null, subtotal: 98 },
    { desde: '2026-12-08', hasta: '2026-12-31', dias: 24, montoDiario: 20, antes: 14, subtotal: 480 },
  ]);
  assert.equal(dic.total, 578);
  assert.equal(dic.hastaHoy, 98 + 21 * 20);
  assert.deepEqual(nov.tramos.map((t) => [t.desde, t.hasta, t.dias, t.antes]), [['2026-11-20', '2026-11-30', 11, null]]);
  assert.equal(nov.total, nov.hastaHoy);
  // Un valor programado para el mes siguiente también se ve, sin gasto todavía.
  const [ene] = ctrl._historialDeGasto({ tarifas: [...p.tarifas, { desde: '2027-01-10', montoDiario: 25 }] }, hoy);
  assert.equal(ene.mes, '2027-01');
  assert.deepEqual(ene.tramos.map((t) => [t.montoDiario, t.dias]), [[20, 9], [25, 22]]);
  assert.equal(ene.hastaHoy, 0);
  assert.deepEqual(ctrl._historialDeGasto({}), []);
});

test('guardar tarifas: una por fecha, descarta fechas imposibles y reemplaza el gasto por mes', async () => {
  const { clinicId, userId } = await seed();
  const prog = ok(await H.runController(ctrl.create, pedir(clinicId, userId, { name: 'Detox', gastos: [{ mes: '2026-10', monto: 775 }] })));
  // Sin guardar todavía, el programa ya se lista con su tarifa derivada del mes.
  const [antes] = ok(await H.runController(ctrl.list, pedir(clinicId, userId)));
  assert.deepEqual(antes.tarifas.map((t) => [t.desde, t.montoDiario]), [['2026-10-01', 25]]);

  ok(await H.runController(ctrl.update, pedir(clinicId, userId, {
    name: 'Detox',
    tarifas: [
      { desde: '2026-11-02', montoDiario: 30 },
      { desde: '2026-11-02', montoDiario: 35 },
      { desde: '2026-02-31', montoDiario: 99 },
    ],
  }, { params: { id: String(prog._id) } })));
  const [despues] = ok(await H.runController(ctrl.list, pedir(clinicId, userId)));
  assert.deepEqual(despues.tarifas.map((t) => [t.desde, t.montoDiario]), [['2026-11-02', 35]]);
  assert.equal(despues.gastos.length, 0);
});

test('los ingresos son los servicios facturados en la cita, sin los productos, también en un canje', async () => {
  const { clinicId, userId, detox, patient } = await seed();
  const Sale = require('../models/Sale');
  const prog = ok(await H.runController(ctrl.create, pedir(clinicId, userId, { name: 'Detox', anuncios: [{ adId: 'AD1' }] })));
  const c = await chat(clinicId, patient, 'AD1');
  const venta = (appointment, total, status = 'completada') => Sale.collection.insertOne({
    clinic: clinicId, appointment, status, total,
    items: [{ category: 'servicio', lineTotal: total - 10 }, { category: 'producto', lineTotal: 10 }],
  });
  // Facturada por encima del valor escrito: manda la factura, sin el producto.
  const facturada = await cita(clinicId, patient, c, detox, { status: 'asistida', agreedValue: 20 });
  await venta(facturada._id, 150);
  // La venta anulada no cuenta: queda el valor escrito.
  const anulada = await cita(clinicId, patient, c, detox, { status: 'asistida', agreedValue: 40 });
  await venta(anulada._id, 500, 'anulada');
  // Visita de canje con un servicio de 20 y un producto de 10 facturados.
  const canje = await cita(clinicId, patient, c, detox, { status: 'asistida', isCanje: true });
  await venta(canje._id, 30);
  // Solo se facturó un producto: la visita no deja ingreso de servicio.
  const soloProducto = await cita(clinicId, patient, c, detox, { status: 'asistida' });
  await Sale.collection.insertOne({ clinic: clinicId, appointment: soloProducto._id, status: 'completada', total: 25,
    items: [{ category: 'insumo', lineTotal: 25 }] });
  // No asistió: su valor nunca suma.
  await cita(clinicId, patient, c, detox, { status: 'no_asistio', agreedValue: 99 });
  // Sin factura ni valor acordado: cuenta el abono.
  await cita(clinicId, patient, c, detox, { status: 'asistida', advancePayment: 'abono', advanceAmount: 15 });

  const r = ok(await H.runController(ctrl.analytics, pedir(clinicId, userId, {}, { query: { from: hoy(), to: hoy() } })));
  const p = r.programas.find((x) => String(x._id) === String(prog._id));
  assert.equal(p.ingresos, 140 + 40 + 20 + 0 + 15);
  assert.equal(p.canjes, 1);
});

test('los anuncios que traen citas y no son de ningún programa se listan para asignarlos', async () => {
  const { clinicId, userId, otro, patient } = await seed();
  ok(await H.runController(ctrl.create, pedir(clinicId, userId, { name: 'Detox', anuncios: [{ adId: 'AD1' }] })));
  const c = await chat(clinicId, patient, 'AD-SUELTO');
  await Conversation.updateOne({ _id: c._id }, { $set: { 'attribution.campaign': 'Promo octubre' } });
  await cita(clinicId, patient, c, otro, { status: 'asistida', agreedValue: 30 });

  const r = ok(await H.runController(ctrl.analytics, pedir(clinicId, userId, {}, { query: { from: hoy(), to: hoy() } })));
  assert.equal(r.anunciosSinPrograma.length, 1);
  assert.equal(r.anunciosSinPrograma[0].adId, 'AD-SUELTO');
  assert.equal(r.anunciosSinPrograma[0].titular, 'Promo octubre');
  assert.equal(r.anunciosSinPrograma[0].ingresos, 30);
});

test('los programas son de todo el CRM: se ven desde cualquier sucursal', async () => {
  const { clinicId, userId } = await seed();
  const Clinic = require('../models/Clinic');
  const lab = await Clinic.create({ name: 'Laboratorio', slug: `lab-${Date.now()}` });
  ok(await H.runController(ctrl.create, pedir(clinicId, userId, { name: 'Detox', anuncios: [{ adId: 'AD1' }] })));
  const lista = ok(await H.runController(ctrl.list, pedir(lab._id, userId)));
  assert.equal(lista.length, 1, 'el programa guardado en Central se ve desde Laboratorio');
  const r = await H.runController(ctrl.create, pedir(lab._id, userId, { name: 'Otro', anuncios: [{ adId: 'AD1' }] }));
  assert.equal(r.statusCode, 400, 'el anuncio sigue siendo de un solo programa');
});

test('chats de anuncios: en total, por anuncio (con o sin programa) y uno por uno', async () => {
  const { clinicId, userId, detox, patient } = await seed();
  ok(await H.runController(ctrl.create, pedir(clinicId, userId, { name: 'Detox', anuncios: [{ adId: 'AD1' }] })));
  const a = await chat(clinicId, patient, 'AD1');
  await chat(clinicId, patient, 'AD1');
  const suelto = await chat(clinicId, patient, 'AD-SUELTO');
  await Conversation.updateOne({ _id: suelto._id }, { $set: { 'attribution.campaign': 'Promo' } });
  await chat(clinicId, patient, ''); // sin anuncio: no cuenta
  await cita(clinicId, patient, a, detox, { status: 'asistida' });

  const r = ok(await H.runController(ctrl.analytics, pedir(clinicId, userId, {}, { query: { from: hoy(), to: hoy() } })));
  assert.equal(r.chatsAnuncios.total, 3);
  assert.equal(r.chatsAnuncios.conCita, 1);
  const ad1 = r.chatsAnuncios.anuncios.find((x) => x.adId === 'AD1');
  assert.equal(ad1.chats, 2);
  assert.equal(ad1.conCita, 1);
  assert.equal(ad1.programa, 'Detox');
  const s = r.chatsAnuncios.anuncios.find((x) => x.adId === 'AD-SUELTO');
  assert.equal(s.chats, 1);
  assert.equal(s.programaId, null);
  assert.equal(s.titular, 'Promo');
  // La serie del día: 3 chats y la cita del programa.
  const dia = r.serie.find((x) => x.fecha === hoy());
  assert.equal(dia.chats, 3);
  assert.equal(dia.citas, 1);
  assert.equal(dia.efectivas, 1);

  const lista = ok(await H.runController(ctrl.adChats, pedir(clinicId, userId, {}, { query: { from: hoy(), to: hoy(), adId: 'AD1' } })));
  assert.equal(lista.total, 2);
  const conCita = lista.chats.find((c) => String(c._id) === String(a._id));
  assert.equal(conCita.citas, 1);
  assert.equal(conCita.anuncios[0].programa, 'Detox');
  const todos = ok(await H.runController(ctrl.adChats, pedir(clinicId, userId, {}, { query: { from: hoy(), to: hoy() } })));
  assert.equal(todos.total, 3);
});
