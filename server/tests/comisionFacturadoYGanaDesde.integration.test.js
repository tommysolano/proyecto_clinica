process.env.JWT_SECRET = 'test-secret';
process.env.NODE_ENV = 'test';

/**
 * COMISIONES DE DOCTORES (nov-2026):
 *  - El VALOR de la cita es lo FACTURADO (venta enlazada) cuando existe: desde la facturación
 *    electrónica ya no se escribe `agreedValue` y el «generado» se quedaba en el 29-10.
 *  - «GANA DESDE»: atendido antes de esa hora, la comisión por paciente/servicio paga $0.
 */
const test = require('node:test');
const assert = require('node:assert');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');

const Appointment = require('../models/Appointment');
const Clinic = require('../models/Clinic');
const Patient = require('../models/Patient');
const User = require('../models/User');
const Sale = require('../models/Sale');
const CommissionRule = require('../models/CommissionRule');
const ctrl = require('../controllers/commissionController');
const { facturadoPorCita } = require('../utils/valorFacturado');

let mongod;
test.before(async () => {
  mongod = await MongoMemoryServer.create();
  await mongoose.connect(mongod.getUri());
  await CommissionRule.syncIndexes();
});
test.after(async () => {
  await mongoose.disconnect();
  await mongod.stop();
});
test.beforeEach(async () => {
  for (const c of Object.values(mongoose.connection.collections)) await c.deleteMany({});
});

const reqDe = (clinicId, extra = {}) => ({
  clinicId,
  user: { _id: new mongoose.Types.ObjectId(), isSuperAdmin: true },
  query: {}, body: {}, params: {},
  ...extra,
});
const llamar = async (fn, req) => {
  let payload = null;
  let code = 200;
  const res = {
    json: (p) => { payload = p; },
    status: (s) => { code = s; return { json: (p) => { payload = p; } }; },
  };
  await fn(req, res);
  return { payload, code };
};
// Fecha a una hora de Ecuador (UTC-5).
const ec = (d, hhmm) => new Date(`2026-11-${String(d).padStart(2, '0')}T${hhmm}:00-05:00`);

async function escenario() {
  const sede = await Clinic.create({ name: 'Extensión', nombreComercial: 'Extensión', active: true });
  const doctor = await User.create({
    name: 'Dra. Prueba', email: `dra${Date.now()}@test.com`, password: '123456',
    clinics: [{ clinic: sede._id, role: 'doctor' }],
  });
  const paciente = await Patient.create({ clinic: sede._id, firstName: 'Ana', lastName: 'P' });
  const cita = (extra) => Appointment.create({
    clinic: sede._id, patient: paciente._id, doctor: doctor._id, date: ec(3, '12:00'),
    status: 'completada', serviceName: 'CONSULTA', ...extra,
  });
  const vender = (apt, lineas, total) => Sale.create({
    clinic: sede._id, saleNumber: `V-${Math.random().toString(36).slice(2, 8)}`, appointment: apt._id,
    items: lineas.map(([category, lineTotal]) => ({ product: new mongoose.Types.ObjectId(), productName: category, category, quantity: 1, unitPrice: lineTotal, lineTotal, subtotal: lineTotal })),
    subtotal: total, taxAmount: 0, total, paymentMethod: 'efectivo', status: 'completada',
  });
  return { sede, doctor, cita, vender };
}

test('el valor generado usa lo facturado (servicios) y, sin ventas, lo escrito', async () => {
  const { sede, doctor, cita, vender } = await escenario();
  // Antigua: valor escrito, sin venta.
  await cita({ startTime: '09:00', agreedValue: 30 });
  // Nueva: sin valor escrito, facturada con un servicio de $40 y un producto de $15.
  const nueva = await cita({ startTime: '10:00' });
  await vender(nueva, [['servicio', 40], ['insumo', 15]], 55);
  // Una venta anulada no cuenta.
  const anulada = await cita({ startTime: '11:00' });
  const v = await vender(anulada, [['servicio', 99]], 99);
  await Sale.updateOne({ _id: v._id }, { $set: { status: 'anulada' } });

  const mapa = await facturadoPorCita([nueva._id, anulada._id]);
  const { porProducto, ...facturado } = mapa.get(String(nueva._id));
  assert.deepStrictEqual(facturado, { servicios: 40, serviciosSinIva: 40, productos: 15, total: 55, ventas: 1 });
  // Solo las líneas de servicio quedan por producto (base del % de cada servicio).
  assert.deepStrictEqual(Object.values(porProducto).map((p) => p.importe), [40]);
  assert.strictEqual(mapa.has(String(anulada._id)), false);

  const r = await llamar(ctrl.doctorSummary, reqDe(sede._id, { query: { start: '2026-11-01', end: '2026-11-30', clinic: 'all' } }));
  const fila = r.payload.doctors.find((d) => d.doctorId === String(doctor._id));
  // Los $30 escritos + los $40 del servicio facturado; ni el producto ni la venta anulada.
  assert.strictEqual(fila.servicesGenerated, 70);
  assert.strictEqual(fila.servicesWithoutValue, 1, 'la cita con la venta anulada no tiene valor');
  assert.strictEqual(fila.commissionTotal, 0, 'mostrar lo generado no crea comisiones');

  // Una comisión del 10 % se calcula sobre lo facturado.
  const rejected = await llamar(ctrl.saveDoctorPatientRule, reqDe(sede._id, { body: { doctor: String(doctor._id), clinics: [String(sede._id)], amountType: 'percent', value: 10 } }));
  assert.strictEqual(rejected.code, 400);
  const r2 = await llamar(ctrl.doctorSummary, reqDe(sede._id, { query: { start: '2026-11-01', end: '2026-11-30', clinic: 'all' } }));
  const f2 = r2.payload.doctors.find((d) => d.doctorId === String(doctor._id));
  assert.strictEqual(f2.patientCommission, null);

  // El detalle de citas dice «facturado».
  const det = await llamar(ctrl.doctorAppointments, reqDe(sede._id, { query: { start: '2026-11-01', end: '2026-11-30', clinic: 'all', doctor: String(doctor._id) } }));
  const filaNueva = det.payload.appointments.find((a) => a._id === String(nueva._id) || a.id === String(nueva._id));
  assert.strictEqual(filaNueva.payment.invoicedValue, 40);
  assert.strictEqual(det.payload.totals.payments, 70);
});

test('«gana desde»: antes de esa hora no paga; cuenta la hora en que atendió el doctor', async () => {
  const { sede, doctor, cita } = await escenario();
  const g = await llamar(ctrl.saveDoctorPatientRule, reqDe(sede._id, {
    body: { doctor: String(doctor._id), clinics: [String(sede._id)], amountType: 'fixed', value: 5, minStartTime: '12:30' },
  }));
  assert.strictEqual(g.code, 200, JSON.stringify(g.payload));
  assert.strictEqual(g.payload.minStartTime, '12:30');

  // Agendada a las 12:00 pero el doctor la atendió a las 12:45 → paga.
  await cita({ startTime: '12:00', agreedValue: 20, turns: [{ user: doctor._id, kind: 'doctor', status: 'completado', startedAt: ec(3, '12:45'), completedAt: ec(3, '13:00') }] });
  // Atendida a las 11:10 → no paga.
  await cita({ startTime: '11:00', agreedValue: 20, turns: [{ user: doctor._id, kind: 'doctor', status: 'completado', startedAt: ec(3, '11:10'), completedAt: ec(3, '11:30') }] });
  // Sin turnos con hora: cuenta la hora de la cita (14:00 → paga).
  await cita({ startTime: '14:00', agreedValue: 20 });

  const r = await llamar(ctrl.doctorSummary, reqDe(sede._id, { query: { start: '2026-11-01', end: '2026-11-30', clinic: 'all' } }));
  const fila = r.payload.doctors.find((d) => d.doctorId === String(doctor._id));
  assert.strictEqual(fila.patientCommission.earned, 10, 'dos de tres citas pagan $5');
  assert.strictEqual(fila.patientCommission.beforeTime, 1);
  assert.strictEqual(fila.patientCommission.minStartTime, '12:30');

  // Hora inválida → 400.
  const mala = await llamar(ctrl.saveDoctorPatientRule, reqDe(sede._id, {
    body: { doctor: String(doctor._id), clinics: [String(sede._id)], amountType: 'fixed', value: 5, minStartTime: '25:99' },
  }));
  assert.strictEqual(mala.code, 400);
});

test('porcentaje por servicio «sin IVA»: utiliza el IVA del precio histórico de inventario', async () => {
  const { sede, doctor, cita } = await escenario();
  const Product = require('../models/Product');
  const AppointmentServiceItem = require('../models/AppointmentServiceItem');
  // Facturada: servicio de $100 + IVA 15 % = $115.
  const conIva = await cita({ startTime: '09:00' });
  await Sale.create({
    clinic: sede._id, saleNumber: 'V-IVA15', appointment: conIva._id,
    items: [{ product: new mongoose.Types.ObjectId(), productName: 'ESTETICA', category: 'servicio', quantity: 1, unitPrice: 115, taxRate: 15, taxCategory: 'IVA_15', taxBase: 100, taxAmount: 15, lineTotal: 115, subtotal: 100 }],
    subtotal: 100, taxAmount: 15, total: 115, paymentMethod: 'efectivo', status: 'completada',
  });
  // Facturada con IVA 0 %: $40, no cambia.
  const sinIva = await cita({ startTime: '10:00' });
  await Sale.create({
    clinic: sede._id, saleNumber: 'V-IVA0', appointment: sinIva._id,
    items: [{ product: new mongoose.Types.ObjectId(), productName: 'CONSULTA', category: 'servicio', quantity: 1, unitPrice: 40, taxRate: 0, taxCategory: 'IVA_0', taxBase: 40, taxAmount: 0, lineTotal: 40, subtotal: 40 }],
    subtotal: 40, taxAmount: 0, total: 40, paymentMethod: 'efectivo', status: 'completada',
  });
  // Antigua sin factura: $57,50 escritos de un servicio cuyo producto lleva IVA 15 % → base 50.
  const prod = await Product.create({ clinic: sede._id, name: 'LASER', code: 'LAS-1', category: 'servicio', type: 'servicio', price: 57.5, salePrice: 57.5, taxRate: 15, taxCategory: 'IVA_15', createdAt: new Date('2026-01-01') });
  const svc = await AppointmentServiceItem.create({ clinic: sede._id, name: 'LASER', slug: 'laser', product: prod._id });
  await cita({ startTime: '11:00', agreedValue: 57.5, serviceItem: svc._id, serviceName: 'LASER' });
  const taxed = await Product.create({ clinic: sede._id, name: 'Estética', code: 'EST', category: 'servicio', salePrice: 115, taxRate: 15, taxCategory: 'IVA_15', createdAt: new Date('2026-01-01') });
  const untaxed = await Product.create({ clinic: sede._id, name: 'Consulta', code: 'CONS', category: 'servicio', salePrice: 40, taxRate: 0, taxCategory: 'IVA_0', createdAt: new Date('2026-01-01') });
  const s1 = await AppointmentServiceItem.create({ clinic: sede._id, name: 'Estética', slug: 'estetica', product: taxed._id });
  const s2 = await AppointmentServiceItem.create({ clinic: sede._id, name: 'Consulta', slug: 'consulta', product: untaxed._id });
  await Appointment.updateOne({ _id: conIva._id }, { serviceItem: s1._id, serviceName: s1.name });
  await Appointment.updateOne({ _id: sinIva._id }, { serviceItem: s2._id, serviceName: s2.name });

  const ganado = async () => {
    const r = await llamar(ctrl.doctorSummary, reqDe(sede._id, { query: { start: '2026-11-01', end: '2026-11-30', clinic: 'all' } }));
    return r.payload.doctors.find((d) => d.doctorId === String(doctor._id));
  };
  const guardar = async (extra) => {
    let result;
    for (const service of [s1, s2, svc]) result = await llamar(ctrl.saveDoctorServiceRule, reqDe(sede._id, { body: { doctor: String(doctor._id), service: String(service._id), clinics: [String(sede._id)], amountType: 'percent', value: 10, ...extra } }));
    return result;
  };

  await guardar({});
  assert.strictEqual((await ganado()).commissionTotal, 21.25, '10 % de inventario 115 + 40 + 57,50');

  const g = await guardar({ percentWithoutVat: true });
  assert.strictEqual(g.code, 200, JSON.stringify(g.payload));
  const pc = await ganado();
  assert.strictEqual(pc.commissionTotal, 19, '10 % de inventario sin IVA: 100 + 40 + 50');
  assert.ok(pc.services.every((s) => s.commission.percentWithoutVat));
});
