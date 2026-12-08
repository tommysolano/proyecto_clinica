/**
 * FACTURA DESDE LA AGENDA (oct-2026, en prueba): el super admin enciende
 * `User.canBill` a quien quiera; esa persona cobra la cita con una VENTA de
 * verdad (enlazada a la cita, con su contabilidad) y la agenda sabe qué citas
 * ya están cobradas. Sin el permiso, no se puede enlazar una venta a una cita.
 */
const test = require('node:test');
const PuntoEmision = require('../models/PuntoEmision');
const CashClosing = require('../models/CashClosing');
const assert = require('node:assert/strict');
const H = require('./_integrationHelpers');

const Appointment = require('../models/Appointment');
const Patient = require('../models/Patient');
const User = require('../models/User');
const Sale = require('../models/Sale');
const JournalEntry = require('../models/JournalEntry');
const sales = require('../controllers/saleController');
const appt = require('../controllers/appointmentController');
const users = require('../controllers/userController');
const patients = require('../controllers/patientController');

test.before(async () => { await H.startDb(); });
test.after(async () => { await H.stopDb(); });
test.beforeEach(async () => { await H.resetDb(); });

async function seed() {
  const { clinicId } = await H.seedClinic();
  const cajero = await User.create({
    name: 'Carla', email: 'carla@t.com', password: 'secreto123',
    clinics: [{ clinic: clinicId, role: 'cajero' }],
  });
  // Habilitado para facturar (canBill) = tiene punto de emisión y caja abierta (nov-2026:
  // sin punto no cobra). Así opera en producción quien cobra desde la agenda.
  const puntoCajero = await PuntoEmision.create({ clinic: clinicId, establecimiento: '001', codigo: '009', usuario: cajero._id,
    bodega: (await H.defaultWarehouse(clinicId))._id });
  await CashClosing.create({ clinic: clinicId, date: new Date(), openedAt: new Date(), openedBy: cajero._id, puntoEmision: puntoCajero._id, status: 'ABIERTA' });
  const patient = await Patient.create({
    clinic: clinicId, firstName: 'Ana', lastName: 'Pérez', cedula: '0102030405', email: 'ana@t.com', phone: '0991112233',
  });
  const cita = await Appointment.create({
    clinic: clinicId, patient: patient._id, date: H.docDate(), startTime: '10:00', status: 'pendiente', reason: 'Control',
  });
  const servicio = await H.makeProduct(clinicId, {
    name: 'Consulta general', category: 'servicio', unlimited: true, salePrice: 30,
  });
  return { clinicId, cajero, patient, cita, servicio };
}

const comoCajero = (clinicId, cajero, body = {}, extra = {}) => {
  const req = H.mockReq(clinicId, cajero._id, body, { role: 'cajero', ...extra });
  req.user = { ...cajero.toObject(), _id: cajero._id };
  return req;
};

const ventaDeCita = (clinicId, cajero, patient, cita, servicio, extra = {}) => H.runController(
  sales.createSale,
  comoCajero(clinicId, cajero, {
    date: H.docDate(),
    patient: String(patient._id),
    appointment: String(cita._id),
    clientName: 'Ana Pérez',
    clientCedula: '0102030405',
    items: [{ product: String(servicio._id), quantity: 1, unitPrice: 30 }],
    ...extra,
  })
);

test('sin el permiso, no se puede cobrar una cita; con él, la venta queda enlazada y contabilizada', async () => {
  const { clinicId, cajero, patient, cita, servicio } = await seed();

  const sin = await ventaDeCita(clinicId, cajero, patient, cita, servicio, { paymentMethod: 'efectivo' });
  assert.equal(sin.statusCode, 403);
  assert.equal(sin.payload.code, 'BILLING_DISABLED');
  assert.equal(await Sale.countDocuments({}), 0);

  // El super admin lo enciende.
  const r = await H.runController(users.setBillingPermission, H.mockReq(clinicId, cajero._id, { canBill: true }, {
    role: 'admin', params: { id: String(cajero._id) },
  }));
  assert.equal(r.payload.canBill, true);
  const conPermiso = await User.findById(cajero._id);

  // Pago DIVIDIDO: mitad efectivo, mitad a crédito.
  const v = await ventaDeCita(clinicId, conPermiso, patient, cita, servicio, {
    paymentMethod: 'mixto',
    payments: [{ method: 'efectivo', amount: 15 }, { method: 'credito', amount: 15 }],
    creditDays: 30,
  });
  assert.equal(v.statusCode, 201, JSON.stringify(v.payload));
  const venta = await Sale.findById(v.payload._id).lean();
  assert.equal(String(venta.appointment), String(cita._id));
  assert.equal(String(venta.patient), String(patient._id));
  assert.equal(venta.payments.length, 2);
  assert.ok(venta.journalEntry, 'la venta tiene su asiento contable');
  const asiento = await JournalEntry.findById(venta.journalEntry).lean();
  assert.ok(asiento, 'el asiento existe');
});

test('vende un producto sin receta y guarda qué doctor lo recomendó', async () => {
  const { clinicId, cajero, patient, cita } = await seed();
  await User.updateOne({ _id: cajero._id }, { $set: { canBill: true } });
  const conPermiso = await User.findById(cajero._id);
  const doctor = await User.create({
    name: 'Doctora Alba', email: 'doctora-alba@test.com', password: 'secreto123',
    clinics: [{ clinic: clinicId, role: 'ginecologia' }],
  });
  const producto = await H.makeProduct(clinicId, {
    name: 'Protector solar', category: 'insumo', salePrice: 30, stock: 10,
  });
  const venta = await ventaDeCita(clinicId, conPermiso, patient, cita, producto, {
    paymentMethod: 'efectivo', recommendedBy: String(doctor._id),
  });
  assert.equal(venta.statusCode, 201, JSON.stringify(venta.payload));
  const guardada = await Sale.findById(venta.payload._id).lean();
  assert.equal(String(guardada.recommendedBy), String(doctor._id));
  assert.equal(String(guardada.createdBy), String(cajero._id));
});

test('la agenda dice qué citas ya están cobradas (solo a quien cobra)', async () => {
  const { clinicId, cajero, patient, cita, servicio } = await seed();
  await User.updateOne({ _id: cajero._id }, { $set: { canBill: true } });
  const conPermiso = await User.findById(cajero._id);
  const v = await ventaDeCita(clinicId, conPermiso, patient, cita, servicio, { paymentMethod: 'efectivo' });
  assert.equal(v.statusCode, 201, JSON.stringify(v.payload));

  const lista = await H.runController(appt.getAppointments, comoCajero(clinicId, conPermiso, {}, { query: {} }));
  const fila = lista.payload.find((a) => String(a._id) === String(cita._id));
  assert.ok(fila.cobro, 'la cita trae su cobro');
  assert.equal(fila.cobro.total, Number(venta(v).total));
  assert.equal(fila.cobro.ventas.length, 1);
  // «Cobrado por»: quien registró y facturó la venta.
  assert.deepEqual(fila.cobro.cobradoPor, [conPermiso.name]);
  assert.equal(fila.cobro.ventas[0].cobradoPor, conPermiso.name);

  // A un doctor no se le manda.
  const doctor = await User.create({ name: 'Doc', email: 'doc@t.com', password: 'secreto123', clinics: [{ clinic: clinicId, role: 'doctor' }] });
  const reqDoc = H.mockReq(clinicId, doctor._id, {}, { role: 'doctor', query: {} });
  reqDoc.user = { ...doctor.toObject(), _id: doctor._id };
  const deDoctor = await H.runController(appt.getAppointments, reqDoc);
  assert.ok((deDoctor.payload || []).every((a) => !a.cobro));
});

function venta(r) { return r.payload; }

test('el super admin ve el personal de caja; la ficha da los datos de facturación sin el resto', async () => {
  const { clinicId, cajero, patient } = await seed();
  const lista = await H.runController(users.getBillingStaff, H.mockReq(clinicId, cajero._id, {}, { role: 'admin' }));
  assert.equal(lista.statusCode, 200);
  assert.ok(lista.payload.some((u) => u.name === 'Carla' && u.canBill === false));

  const req = comoCajero(clinicId, cajero, {}, { params: { id: String(patient._id) }, query: { withContact: '1' } });
  const ficha = await H.runController(patients.getPatient, req);
  assert.equal(ficha.statusCode, 200);
  assert.equal(ficha.payload.cedula, '0102030405');
  assert.equal(ficha.payload.email, 'ana@t.com');
  assert.deepEqual(
    Object.keys(ficha.payload).sort(),
    ['_id', 'address', 'cedula', 'email', 'firstName', 'lastName', 'phone'].sort()
  );
});

test('una cita cobrada permite un cobro adicional confirmado y muestra ambos en lista y detalle', async () => {
  const s = await seed();
  s.cajero.canBill = true;
  const first = await ventaDeCita(s.clinicId, s.cajero, s.patient, s.cita, s.servicio, { paymentMethod: 'efectivo', idempotencyKey: 'primera-visita' });
  assert.equal(first.statusCode, 201, JSON.stringify(first.payload));
  const entries = await JournalEntry.countDocuments({});
  const denied = await ventaDeCita(s.clinicId, s.cajero, s.patient, s.cita, s.servicio, { paymentMethod: 'efectivo', idempotencyKey: 'adicional' });
  assert.equal(denied.statusCode, 409);
  assert.equal(denied.payload.code, 'APPOINTMENT_ALREADY_CHARGED');
  assert.equal(denied.payload.cobro.ventas.length, 1);
  assert.equal(await Sale.countDocuments({}), 1);
  assert.equal(await JournalEntry.countDocuments({}), entries, 'el rechazo no mueve dinero');
  const second = await ventaDeCita(s.clinicId, s.cajero, s.patient, s.cita, s.servicio, { paymentMethod: 'efectivo', idempotencyKey: 'adicional', additionalChargeConfirmed: true });
  assert.equal(second.statusCode, 201, JSON.stringify(second.payload));
  assert.equal(second.payload.additionalAppointmentCharge, true);
  assert.deepEqual(second.payload.previousAppointmentSales.map(String), [String(first.payload._id)]);
  const repeated = await ventaDeCita(s.clinicId, s.cajero, s.patient, s.cita, s.servicio, { paymentMethod: 'efectivo', idempotencyKey: 'adicional' });
  assert.equal(repeated.statusCode, 200, 'reintentar la misma venta no exige un nuevo cobro');
  assert.equal(String(repeated.payload._id), String(second.payload._id));
  assert.equal(await Sale.countDocuments({}), 2);
  const detail = await H.runController(appt.getAppointment, comoCajero(s.clinicId, s.cajero, {}, { params: { id: String(s.cita._id) } }));
  assert.equal(detail.statusCode, 200, JSON.stringify(detail.payload));
  assert.equal(detail.payload.cobro.ventas.length, 2);
  assert.equal(detail.payload.cobro.total, 60);
  assert.equal(detail.payload.cobro.ventas.filter((v) => v.additionalAppointmentCharge).length, 1);
  const list = await H.runController(appt.getAppointments, comoCajero(s.clinicId, s.cajero, {}, { query: {} }));
  assert.equal(list.payload.find((a) => String(a._id) === String(s.cita._id)).cobro.ventas.length, 2);
});

test('dos cajas cobrando simultáneamente deben confirmar la segunda venta, y un doble envío no duplica', async () => {
  const s = await seed();
  s.cajero.canBill = true;
  const charge = (key) => ventaDeCita(s.clinicId, s.cajero, s.patient, s.cita, s.servicio, { paymentMethod: 'efectivo', idempotencyKey: key });
  const results = await Promise.all([charge('caja-uno'), charge('caja-dos')]);
  assert.deepEqual(results.map((r) => r.statusCode).sort(), [201, 409]);
  assert.equal(await Sale.countDocuments({}), 1);
  const first = results.find((r) => r.statusCode === 201);
  const key = (await Sale.findById(first.payload._id)).idempotencyKey;
  const retried = await Promise.all([charge(key), charge(key)]);
  assert.ok(retried.every((r) => r.statusCode === 200));
  assert.equal(await Sale.countDocuments({}), 1);
});

test('facturar a otra persona conserva el paciente, sus servicios y los datos fiscales del destinatario', async () => {
  const s = await seed();
  s.cajero.canBill = true;
  const buyer = await Patient.create({ clinic: s.clinicId, firstName: 'Madre', lastName: 'Pérez', cedula: '0912345678' });
  const response = await ventaDeCita(s.clinicId, s.cajero, s.patient, s.cita, s.servicio, {
    paymentMethod: 'efectivo', patient: undefined, clientName: 'Madre Pérez', clientCedula: buyer.cedula,
    clientEmail: 'madre@example.com', clientPhone: '0988887777', clientAddress: 'Dirección de la madre',
  });
  assert.equal(response.statusCode, 201, JSON.stringify(response.payload));
  const sale = await Sale.findById(response.payload._id).populate('patient').lean();
  assert.equal(String(sale.patient._id), String(s.patient._id), 'no se enlaza al paciente que coincide con la cédula del receptor');
  assert.equal(String(sale.items[0].product), String(s.servicio._id));
  assert.equal(sale.total, 30);
  const { _armarFactura } = require('../controllers/invoiceController');
  const build = (overrides = {}) => _armarFactura({ sale: { ...sale, ...overrides }, config: {}, clinic: null, serie: {}, secuencial: '000000001', claveAcceso: 'prueba', fechaEmision: H.docDate() }).factura;
  const invoice = build();
  assert.equal(invoice.infoFactura.identificacionComprador, buyer.cedula);
  assert.equal(invoice.infoFactura.razonSocialComprador, 'Madre Pérez');
  assert.equal(invoice.infoFactura.direccionComprador, 'Dirección de la madre');
  assert.ok(invoice.infoAdicional.some((i) => i.nombre === 'Email' && i.valor === 'madre@example.com'));
  const withoutContact = build({ clientEmail: '', clientPhone: '', clientAddress: '' });
  assert.equal(withoutContact.infoFactura.direccionComprador, undefined);
  assert.ok(!withoutContact.infoAdicional.some((i) => ['Email', 'Telefono'].includes(i.nombre)), 'no mezcla el contacto del paciente con el de otra persona');
  const wrongPatient = await ventaDeCita(s.clinicId, s.cajero, s.patient, s.cita, s.servicio, { paymentMethod: 'efectivo', patient: String(buyer._id), additionalChargeConfirmed: true });
  assert.equal(wrongPatient.statusCode, 400);
});

test('las ventas anuladas no impiden cobrar de nuevo la cita', async () => {
  const s = await seed();
  s.cajero.canBill = true;
  const first = await ventaDeCita(s.clinicId, s.cajero, s.patient, s.cita, s.servicio, { paymentMethod: 'efectivo' });
  await Sale.updateOne({ _id: first.payload._id }, { $set: { status: 'anulada' } });
  const second = await ventaDeCita(s.clinicId, s.cajero, s.patient, s.cita, s.servicio, { paymentMethod: 'efectivo' });
  assert.equal(second.statusCode, 201, JSON.stringify(second.payload));
  assert.equal(second.payload.additionalAppointmentCharge, false);
  assert.deepEqual(second.payload.previousAppointmentSales, []);
});
