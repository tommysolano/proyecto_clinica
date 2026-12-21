const test = require('node:test');
const assert = require('node:assert/strict');
const H = require('./_integrationHelpers');
const Appointment = require('../models/Appointment');
const Service = require('../models/AppointmentServiceItem');
const Patient = require('../models/Patient');
const Conversation = require('../models/Conversation');
const Product = require('../models/Product');
const Sale = require('../models/Sale');
const ctrl = require('../controllers/adProgramController');
const agenda = require('../controllers/appointmentController');
const { invalidateCompanyCache } = require('../utils/companies');

test.before(H.startDb);
test.after(async () => { await H.stopDb(); invalidateCompanyCache(); });
test.beforeEach(async () => { await H.resetDb(); invalidateCompanyCache(); });
const ok = (r) => { assert.ok(r.statusCode < 400, JSON.stringify(r.payload)); return r.payload; };

async function seed() {
  const { clinicId, userId } = await H.seedClinic();
  const patient = await Patient.create({ clinic: clinicId, firstName: 'Prueba', lastName: 'Conciliacion' });
  const a = await Service.create({ clinic: clinicId, name: 'Servicio A', slug: 'a' });
  const b = await Service.create({ clinic: clinicId, name: 'Servicio B', slug: 'b' });
  const req = (body = {}, query = {}) => H.mockReq(clinicId, userId, body, { query });
  const program = (name, services, extra = {}) => H.runController(ctrl.create, req({
    name, servicios: services.map((s) => ({ serviceItem: String(s._id), name: s.name })), ...extra,
  })).then(ok);
  const pa = await program('Programa A', [a]);
  const pb = await program('Programa B', [b], { anuncios: [{ adId: 'AD-B' }] });
  const conv = await Conversation.create({ clinic: clinicId, patient: patient._id, phone: '593999999999', attribution: { adId: 'AD-B' } });
  const create = (date, service, extra = {}) => Appointment.create({
    clinic: clinicId, patient: patient._id, date, startTime: '10:00', status: 'completada',
    serviceItem: service?._id, serviceName: service?.name, agreedValue: 10, ...extra,
  });
  const report = (from, to, extra = {}) => H.runController(ctrl.analytics,
    req({}, { from, to, origen: 'todas', por: 'cita', ...extra })).then(ok);
  return { clinicId, userId, patient, a, b, pa, pb, conv, req, create, report, program };
}

test('16 comparaciones de fecha/servicio concilian estados, totales y los identificadores exactos de las citas', async () => {
  const s = await seed();
  await s.create(new Date(2026, 10, 30, 12), s.a);
  await s.create(new Date(2026, 11, 1, 0), s.a, { status: 'asistida' });
  await s.create(new Date(2026, 11, 10, 12), s.b, { additionalServices: [{ serviceItem: s.a._id, name: s.a.name }] });
  await s.create(new Date(2026, 11, 11, 12), s.a, { conversation: s.conv._id });
  await s.create(new Date(2026, 11, 12, 12), s.a, { additionalServices: [{ serviceItem: s.a._id, name: s.a.name }] });
  await s.create(new Date(2026, 11, 13, 12), null, { services: [{ product: s.a._id, name: s.a.name }] });
  await s.create(new Date(2026, 11, 18, 23, 59, 59, 999), s.b);
  await s.create(new Date(2026, 11, 19, 0), s.a, { status: 'pendiente' });
  await s.create(new Date(2026, 11, 20, 12), s.a, { status: 'cancelada' });
  await s.create(new Date(2026, 11, 21, 12), s.b, { status: 'no_asistio' });
  const ranges = [
    ['2026-11-01', '2026-11-30'], ['2026-12-01', '2026-12-01'],
    ['2026-12-10', '2026-12-10'], ['2026-12-11', '2026-12-11'],
    ['2026-12-12', '2026-12-12'], ['2026-12-13', '2026-12-13'],
    ['2026-12-01', '2026-12-18'], ['2026-12-01', '2026-12-31'],
  ];
  for (const [from, to] of ranges) {
    const r = await s.report(from, to);
    for (const [service, prog] of [[s.a, s.pa], [s.b, s.pb]]) {
      const query = { startDate: from, endDate: to, service: String(service._id), clinic: 'all' };
      const days = ok(await H.runController(agenda.getCalendarSummary, s.req({}, query)));
      const program = r.programas.find((p) => String(p._id) === String(prog._id));
      const summary = days.reduce((acc, d) => {
        for (const [state, count] of Object.entries(d.estados)) acc[state] = (acc[state] || 0) + count;
        acc.total += d.total;
        return acc;
      }, { total: 0 });
      const label = `${from} a ${to}, ${service.name}`;
      assert.equal(program.efectivas, (summary.asistida || 0) + (summary.completada || 0), label);
      assert.equal(program.citas, summary.total, label);
      assert.equal(program.canceladas, summary.cancelada || 0, label);
      assert.equal(program.noAsistio, summary.no_asistio || 0, label);
      assert.equal(program.pendientes, (summary.pendiente || 0) + (summary.confirmada || 0), label);
      const list = ok(await H.runController(agenda.getAppointments, s.req({}, query)));
      assert.deepEqual(program.citasDetalle.map((c) => String(c._id)).sort(), list.map((c) => String(c._id)).sort(), label);
      assert.equal(program.serie.reduce((n, d) => n + d.efectivas, 0), program.efectivas, label);
    }
    const unique = ok(await H.runController(agenda.getCalendarSummary, s.req({}, { startDate: from, endDate: to, clinic: 'all' })));
    assert.equal(r.totales.citas, unique.reduce((n, d) => n + d.total, 0));
    assert.equal(r.totales.efectivas, unique.reduce((n, d) => n + d.asistida, 0));
    assert.equal(+r.totales.ingresos.toFixed(2), +[...r.programas, r.sinPrograma].reduce((n, p) => n + p.ingresos, 0).toFixed(2));
  }
});

test('una factura de varios servicios reparte importes reales y los productos se cuentan una sola vez', async () => {
  const s = await seed();
  const products = await Product.create([
    { clinic: s.clinicId, code: 'A', name: 'Servicio A', category: 'servicio', salePrice: 20 },
    { clinic: s.clinicId, code: 'B', name: 'Servicio B', category: 'servicio', salePrice: 60 },
    { clinic: s.clinicId, code: 'P', name: 'Producto', salePrice: 30 },
  ]);
  await Service.updateOne({ _id: s.a._id }, { product: products[0]._id });
  await Service.updateOne({ _id: s.b._id }, { product: products[1]._id });
  const date = '2026-12-10';
  const appointment = await s.create(new Date(2026, 11, 10, 12), s.a, {
    additionalServices: [{ serviceItem: s.b._id, name: s.b.name }],
  });
  await Sale.collection.insertOne({
    clinic: s.clinicId, appointment: appointment._id, status: 'completada', total: 110,
    items: products.map((p, i) => ({ product: p._id, category: i < 2 ? 'servicio' : 'producto', lineTotal: p.salePrice })),
  });
  const r = await s.report(date, date);
  assert.equal(r.programas.find((p) => p.name === 'Programa A').ingresos, 50);
  assert.equal(r.programas.find((p) => p.name === 'Programa B').ingresos, 60);
  assert.equal(r.totales.ingresos, 110);
  assert.equal(r.totales.efectivas, 1);
  ok(await H.runController(ctrl.update, {
    ...s.req({ name: 'Programa A', servicios: [{ serviceItem: String(s.a._id), name: s.a.name, generaIngresos: false }] }),
    params: { id: String(s.pa._id) },
  }));
  const withFreeService = await s.report(date, date);
  assert.equal(withFreeService.programas.find((p) => p.name === 'Programa A').ingresos, 30, 'los productos facturados permanecen aunque el servicio no genere ingresos');
  assert.equal(withFreeService.totales.ingresos, 90);
});

test('un servicio compartido entre programas cuenta una asistencia por programa y conserva cada centavo', async () => {
  const s = await seed();
  await s.program('Programa C', [s.a]);
  await s.program('Programa D', [s.a]);
  await s.create(new Date(2026, 11, 10, 12), s.a, { agreedValue: 0.01 });
  const r = await s.report('2026-12-10', '2026-12-10');
  const matching = r.programas.filter((p) => ['Programa A', 'Programa C', 'Programa D'].includes(p.name));
  assert.deepEqual(matching.map((p) => p.efectivas), [1, 1, 1]);
  assert.equal(r.totales.efectivas, 1);
  assert.equal(r.totales.ingresos, 0.01);
  assert.equal(matching.reduce((n, p) => n + p.ingresos, 0), 0.01);
});

test('varios servicios de un mismo programa no duplican la visita y los servicios sin ingreso se excluyen por separado', async () => {
  const s = await seed();
  ok(await H.runController(ctrl.update, {
    ...s.req({ name: 'Programa A', servicios: [
      { serviceItem: String(s.a._id), name: s.a.name, generaIngresos: false },
      { serviceItem: String(s.b._id), name: s.b.name },
    ] }), params: { id: String(s.pa._id) },
  }));
  await s.create(new Date(2026, 11, 10, 12), s.a, { agreedValue: 100, additionalServices: [{ serviceItem: s.b._id, name: s.b.name }] });
  const r = await s.report('2026-12-10', '2026-12-10');
  const p = r.programas.find((p) => p.name === 'Programa A');
  assert.equal(p.efectivas, 1);
  assert.equal(p.ingresos, 25);
  assert.equal(r.programas.find((p) => p.name === 'Programa B').ingresos, 25);
  assert.equal(r.totales.ingresos, 50);
});
