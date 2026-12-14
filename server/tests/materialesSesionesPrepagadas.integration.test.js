/**
 * MATERIALES DE LAS SESIONES PREPAGADAS (14-12-2026). Un servicio con ítems vinculados
 * (p. ej. 2 guantes por sesión) se paga por adelantado: al cobrar sale solo lo de la sesión
 * de hoy; lo de las demás queda reservado a nombre del paciente y sale de inventario cada vez
 * que acude, de la bodega del punto de quien lo recibe. Ver utils/materialesDeSesion.js.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const H = require('./_integrationHelpers');
const kardex = require('../utils/kardex');

const PuntoEmision = require('../models/PuntoEmision');
const CashClosing = require('../models/CashClosing');
const Appointment = require('../models/Appointment');
const AppointmentServiceItem = require('../models/AppointmentServiceItem');
const Patient = require('../models/Patient');
const PatientItem = require('../models/PatientItem');
const Product = require('../models/Product');
const User = require('../models/User');
const sales = require('../controllers/saleController');
const appt = require('../controllers/appointmentController');
const patients = require('../controllers/patientController');

test.before(H.startDb);
test.after(H.stopDb);
test.beforeEach(H.resetDb);

async function seed() {
  const { clinicId } = await H.seedClinic();
  const bodega = await H.defaultWarehouse(clinicId);
  const cajero = await User.create({
    name: 'Carla', email: `carla${Date.now()}@t.com`, password: 'secreto123',
    clinics: [{ clinic: clinicId, role: 'cajero' }], canBill: true,
  });
  const punto = await PuntoEmision.create({ clinic: clinicId, establecimiento: '001', codigo: '009', usuario: cajero._id, activo: true, bodega: bodega._id });
  await CashClosing.create({ clinic: clinicId, date: new Date(), openedAt: new Date(), openedBy: cajero._id, puntoEmision: punto._id, status: 'ABIERTA' });
  const patient = await Patient.create({ clinic: clinicId, firstName: 'Ana', lastName: 'Pérez', cedula: '0102030405' });
  const guantes = await H.makeProduct(clinicId, { name: 'GUANTES', averageCost: 1 });
  await kardex.receiveStock({ clinicId, product: guantes._id, warehouse: bodega._id, quantity: 20, unitCost: 1 });
  const terapia = await H.makeProduct(clinicId, {
    name: 'Terapia física', category: 'servicio', unlimited: true, salePrice: 30, taxCategory: 'IVA_0', taxRate: 0,
    linkedItems: [{ product: guantes._id, quantity: 2 }],
  });
  const svc = await AppointmentServiceItem.create({
    clinic: clinicId, name: 'Terapia física', slug: AppointmentServiceItem.slugify('Terapia física'), product: terapia._id,
  });
  const nuevaCita = (extra = {}) => Appointment.create({
    clinic: clinicId, patient: patient._id, date: H.docDate(), startTime: '10:00', status: 'pendiente',
    reason: 'Terapia', serviceItem: svc._id, serviceName: 'Terapia física', ...extra,
  });
  const comoCajero = (body = {}, extra = {}) => {
    const req = H.mockReq(clinicId, cajero._id, body, { role: 'cajero', ...extra });
    req.user = { ...cajero.toObject(), _id: cajero._id };
    return req;
  };
  const cobrar = (cita, quantity) => H.runController(sales.createSale, comoCajero({
    date: H.docDate(), patient: String(patient._id), appointment: cita ? String(cita._id) : undefined,
    clientName: 'Ana Pérez', clientCedula: '0102030405', paymentMethod: 'efectivo',
    items: [{ product: String(terapia._id), quantity, prepaid: true }],
  }));
  const asistio = (cita) => H.runController(appt.markAttended, comoCajero({}, { role: 'marketing', params: { id: String(cita._id) } }));
  const stock = async () => (await Product.findById(guantes._id)).stock;
  const reserva = () => PatientItem.findOne({ patient: patient._id, prepaid: { $ne: null } });
  return { clinicId, bodega, cajero, patient, guantes, terapia, nuevaCita, comoCajero, cobrar, asistio, stock, reserva };
}

test('5 sesiones pagadas hoy: sale lo de hoy, el resto queda reservado y sale una sesión cada vez que acude', async () => {
  const s = await seed();
  const c1 = await s.nuevaCita();
  const v = await s.cobrar(c1, 5);
  assert.equal(v.statusCode, 201, JSON.stringify(v.payload));
  assert.equal(await s.stock(), 18, 'solo los guantes de la sesión de hoy');

  const r = await s.reserva();
  assert.ok(r, 'lo de las otras 4 sesiones queda a favor del paciente');
  assert.equal(r.mode, 'en_clinica');
  assert.equal(r.remaining, 8);
  assert.equal(r.perSession, 2);

  // La cita del cobro ya sacó lo suyo con la venta: «Asistió» no descuenta otra vez.
  assert.equal((await s.asistio(c1)).statusCode, 200);
  assert.equal(await s.stock(), 18);
  assert.equal((await s.reserva()).remaining, 8);

  const c2 = await s.nuevaCita({ startTime: '11:00' });
  const a2 = await s.asistio(c2);
  assert.equal(a2.statusCode, 200, JSON.stringify(a2.payload));
  assert.equal(await s.stock(), 16, 'acude: salen los guantes de una sesión');
  assert.equal((await s.reserva()).remaining, 6);

  // Volver a marcarla no descuenta dos veces.
  await s.asistio(c2);
  assert.equal(await s.stock(), 16);
  assert.equal((await s.reserva()).remaining, 6);
  assert.ok((await H.assertLedgerBalanced(s.clinicId)).balanced);
});

test('pagadas sin cita: no sale nada al cobrar; una cita futura asignada por adelantado tampoco descuenta', async () => {
  const s = await seed();
  const v = await s.cobrar(null, 2);
  assert.equal(v.statusCode, 201, JSON.stringify(v.payload));
  assert.equal(await s.stock(), 20);
  assert.equal((await s.reserva()).remaining, 4);

  const manana = new Date(Date.now() + 86400000); manana.setHours(12, 0, 0, 0);
  const futura = await s.nuevaCita({ date: manana });
  const asig = await H.runController(appt.assignDoctor, s.comoCajero({ steps: [{ kind: 'enfermeria' }] }, { params: { id: String(futura._id) } }));
  assert.equal(asig.statusCode, 200, JSON.stringify(asig.payload));
  assert.equal(await s.stock(), 20, 'aún no acude');

  const hoy = await s.nuevaCita({ startTime: '12:00' });
  await s.asistio(hoy);
  assert.equal(await s.stock(), 18);
  assert.equal((await s.reserva()).remaining, 2);
});

test('lo reservado no se entrega desde caja; anular la venta sin sesiones usadas anula la reserva', async () => {
  const s = await seed();
  const v = await s.cobrar(null, 3);
  const r = await s.reserva();
  const entregar = await H.runController(patients.applyPatientItem, s.comoCajero({ quantity: 1 }, {
    params: { id: String(s.patient._id), itemId: String(r._id) },
  }));
  assert.equal(entregar.statusCode, 409, 'es de las sesiones, no se entrega');
  assert.equal(await s.stock(), 20);

  const a = await H.runController(sales.cancelSale, s.comoCajero({}, { params: { id: String(v.payload._id) } }));
  assert.equal(a.statusCode, 200, JSON.stringify(a.payload));
  const anulada = await PatientItem.findById(r._id);
  assert.equal(anulada.status, 'anulado');
  assert.equal(anulada.remaining, 0);
  assert.equal(await s.stock(), 20);
});

test('anular la venta del día con la sesión de hoy servida no choca con la marca de esa sesión', async () => {
  const s = await seed();
  const c1 = await s.nuevaCita();
  const v = await s.cobrar(c1, 3);
  assert.equal(await s.stock(), 18);
  const a = await H.runController(sales.cancelSale, s.comoCajero({}, { params: { id: String(v.payload._id) } }));
  assert.equal(a.statusCode, 200, JSON.stringify(a.payload));
  assert.equal(await s.stock(), 20, 'vuelven los guantes de hoy');
  assert.equal((await PatientItem.findById((await PatientItem.findOne({ prepaid: { $ne: null } }))._id)).status, 'anulado');
});
