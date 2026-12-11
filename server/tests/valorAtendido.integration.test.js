/**
 * VALOR ATENDIDO CON SESIONES PREPAGADAS (dic-2026).
 *
 * María paga 5 sesiones de $50 ($250) en la primera cita. En las métricas, esa
 * cita vale $50 —y dice «dejó prepagado 5 sesiones = $250»— y la segunda vale
 * $50 —«sesión 2 de 5»—. La suma no cuenta nada dos veces.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const H = require('./_integrationHelpers');

const PuntoEmision = require('../models/PuntoEmision');
const CashClosing = require('../models/CashClosing');
const Appointment = require('../models/Appointment');
const AppointmentServiceItem = require('../models/AppointmentServiceItem');
const Patient = require('../models/Patient');
const User = require('../models/User');
const sales = require('../controllers/saleController');
const appt = require('../controllers/appointmentController');
const { anotarValorAtendido } = require('../utils/valorAtendido');

test.before(async () => { await H.startDb(); });
test.after(async () => { await H.stopDb(); });
test.beforeEach(async () => { await H.resetDb(); });

async function seed() {
  const { clinicId } = await H.seedClinic();
  const cajero = await User.create({
    name: 'Carla', email: `carla${Date.now()}@t.com`, password: 'secreto123',
    clinics: [{ clinic: clinicId, role: 'cajero' }], canBill: true,
  });
  const punto = await PuntoEmision.create({ clinic: clinicId, establecimiento: '001', codigo: '009', usuario: cajero._id });
  await CashClosing.create({ clinic: clinicId, date: new Date(), openedAt: new Date(), openedBy: cajero._id, puntoEmision: punto._id, status: 'ABIERTA' });
  const patient = await Patient.create({ clinic: clinicId, firstName: 'María', lastName: 'López', cedula: '0102030405' });
  const suero = await H.makeProduct(clinicId, { name: 'Plasma', category: 'servicio', unlimited: true, salePrice: 50, taxCategory: 'IVA_0', taxRate: 0 });
  const svc = await AppointmentServiceItem.create({ clinic: clinicId, name: 'Plasma', slug: 'plasma', product: suero._id });
  const nuevaCita = (extra = {}) => Appointment.create({
    clinic: clinicId, patient: patient._id, date: H.docDate(), startTime: '10:00', status: 'pendiente',
    serviceItem: svc._id, serviceName: 'Plasma', ...extra,
  });
  const req = (body = {}, extra = {}) => {
    const r = H.mockReq(clinicId, cajero._id, body, { role: 'cajero', ...extra });
    r.user = { ...cajero.toObject(), _id: cajero._id };
    return r;
  };
  return { clinicId, patient, suero, svc, nuevaCita, req };
}

test('el paquete de 5 sesiones: cada cita vale su sesión y la primera dice lo que dejó prepagado', async () => {
  const s = await seed();
  const c1 = await s.nuevaCita();
  const v = await H.runController(sales.createSale, s.req({
    date: H.docDate(), patient: String(s.patient._id), appointment: String(c1._id),
    clientName: 'María López', clientCedula: '0102030405', paymentMethod: 'efectivo',
    items: [{ product: String(s.suero._id), quantity: 5, prepaid: true }],
  }));
  assert.equal(v.statusCode, 201, JSON.stringify(v.payload));
  await H.runController(appt.markAttended, s.req({}, { role: 'marketing', params: { id: String(c1._id) } }));
  const c2 = await s.nuevaCita({ startTime: '11:00' });
  await H.runController(appt.markAttended, s.req({}, { role: 'marketing', params: { id: String(c2._id) } }));

  const citas = await Appointment.find({ _id: { $in: [c1._id, c2._id] } }).sort({ startTime: 1 }).lean();
  await anotarValorAtendido(citas);
  const [a1, a2] = citas.map((c) => c._atendido);

  assert.equal(a1.total, 50, 'la cita del cobro vale SU sesión');
  assert.deepEqual(a1.prepagoDejado, [{ producto: 'Plasma', sesiones: 5, total: 250 }]);
  assert.equal(a1.porServicio[String(s.svc._id)], 50);

  assert.equal(a2.total, 50, 'la segunda sesión vale su parte, no $0');
  assert.equal(a2.sesionesPrepagadas.length, 1);
  assert.equal(a2.sesionesPrepagadas[0].n, 2);
  assert.equal(a2.sesionesPrepagadas[0].de, 5);
  assert.equal(a2.porServicio[String(s.svc._id)], 50);
});

test('una cita normal vale lo facturado; sin factura, el valor escrito', async () => {
  const s = await seed();
  const c1 = await s.nuevaCita();
  await H.runController(sales.createSale, s.req({
    date: H.docDate(), patient: String(s.patient._id), appointment: String(c1._id),
    clientName: 'María López', clientCedula: '0102030405', paymentMethod: 'efectivo',
    items: [{ product: String(s.suero._id), quantity: 1 }],
  }));
  const c2 = await s.nuevaCita({ startTime: '12:00', agreedValue: 30 });
  const c3 = await s.nuevaCita({ startTime: '13:00' });
  const citas = await Appointment.find({ _id: { $in: [c1._id, c2._id, c3._id] } }).sort({ startTime: 1 }).lean();
  await anotarValorAtendido(citas);
  assert.equal(citas[0]._atendido.total, 50);
  assert.equal(citas[1]._atendido.total, 30);
  assert.equal(citas[2]._atendido.total, null, 'sin nada: «sin valor»');
});
