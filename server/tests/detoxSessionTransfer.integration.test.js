const test = require('node:test');
const assert = require('node:assert/strict');
const H = require('./_integrationHelpers');
const Product = require('../models/Product');
const Patient = require('../models/Patient');
const User = require('../models/User');
const Appointment = require('../models/Appointment');
const Service = require('../models/AppointmentServiceItem');
const Prepaid = require('../models/PrepaidService');
const PatientItem = require('../models/PatientItem');
const Sale = require('../models/Sale');
const Invoice = require('../models/Invoice');
const Movement = require('../models/InventoryMovement');
const sales = require('../controllers/saleController');
const patients = require('../controllers/patientController');
const appointments = require('../controllers/appointmentController');
const sessions = require('../utils/sesionesPrepagadas');
const materials = require('../utils/materialesDeSesion');
const { anotarValorAtendido } = require('../utils/valorAtendido');

test.before(H.startDb);
test.after(H.stopDb);
test.beforeEach(async () => { await H.resetDb(); require('../utils/companies').invalidateCompanyCache(); });

async function seed({ withAppointment = true, credit = false } = {}) {
  const { clinicId } = await H.seedClinic();
  const warehouse = await H.defaultWarehouse(clinicId);
  const cashier = await User.create({ name: 'Caja', email: 'detox-session@test.com', password: 'password123', canBill: true,
    clinics: [{ clinic: clinicId, role: 'cajero' }] });
  const point = await require('../models/PuntoEmision').create({ clinic: clinicId, establecimiento: '001', codigo: '008', usuario: cashier._id, activo: true, bodega: warehouse._id });
  await require('../models/CashClosing').create({ clinic: clinicId, date: new Date(), openedAt: new Date(), openedBy: cashier._id, puntoEmision: point._id, status: 'ABIERTA' });
  const buyer = await Patient.create({ clinic: clinicId, firstName: 'Juan', lastName: 'Perez', cedula: '0102030405' });
  const recipient = await Patient.create({ clinic: clinicId, firstName: 'Ana', lastName: 'Perez', cedula: '0102030406' });
  const vial = await H.makeProduct(clinicId, { name: 'Vial DETOX', averageCost: 2 });
  await require('../utils/kardex').receiveStock({ clinicId, product: vial._id, warehouse: warehouse._id, quantity: 20, unitCost: 2 });
  const individual = await H.makeProduct(clinicId, { name: 'DETOX PLUS (hidroterapia y sueroterapia)', category: 'servicio', unlimited: true,
    salePrice: 29, taxRate: 0, taxCategory: 'IVA_0', linkedItems: [{ product: vial._id, quantity: 1 }] });
  const bundle = await H.makeProduct(clinicId, { name: '2 DETOX PLUS', category: 'servicio', unlimited: true, salePrice: 58,
    discountType: 'amount', discountValue: 19, taxRate: 0, taxCategory: 'IVA_0', packageSessions: [{ product: individual._id, quantity: 2 }] });
  const individualService = await Service.create({ clinic: clinicId, name: individual.name, slug: 'detox-single', product: individual._id });
  const bundleService = await Service.create({ clinic: clinicId, name: bundle.name, slug: 'detox-bundle', product: bundle._id });
  const createAppointment = (patient, extra = {}) => Appointment.create({ clinic: clinicId, patient: patient._id,
    date: H.docDate(), startTime: '11:00', reason: 'DETOX completo', status: 'pendiente',
    serviceItem: individualService._id, serviceName: individualService.name, ...extra });
  const req = (body = {}, extra = {}) => {
    const r = H.mockReq(clinicId, cashier._id, body, { role: 'cajero', ...extra }); r.user = cashier.toObject(); return r;
  };
  const originalAppointment = withAppointment ? await createAppointment(buyer, { serviceItem: bundleService._id, serviceName: bundleService.name }) : null;
  const saleResult = await H.runController(sales.createSale, req({ patient: String(buyer._id), appointment: originalAppointment ? String(originalAppointment._id) : undefined,
    clientName: 'Juan Perez', clientCedula: buyer.cedula, paymentMethod: credit ? 'credito' : 'efectivo', creditDays: 30,
    items: [{ product: String(bundle._id), quantity: 1 }],
  }));
  assert.equal(saleResult.statusCode, 201, JSON.stringify(saleResult.payload));
  const sale = await Sale.findById(saleResult.payload._id);
  await Invoice.updateOne({ _id: sale.invoice }, { estab: '001', ptoEmi: '008', secuencial: '42', estado: 'CREADA' });
  const prepaid = await Prepaid.findOne({ sale: sale._id });
  const transfer = (quantity = 1, extra = {}) => H.runController(patients.transferPrepaid, req({
    toPatient: String(recipient._id), quantity, reason: 'Regala un DETOX completo', ...extra,
  }, { params: { id: String(buyer._id), packageId: String(prepaid._id) } }));
  const attend = (a) => H.runController(appointments.markAttended, req({}, { role: 'marketing', params: { id: String(a._id) } }));
  const history = (patient, extra = {}) => H.runController(patients.getPatientInvoices, req({}, { params: { id: String(patient._id) }, ...extra }));
  const read = (a, extra = {}) => H.runController(appointments.getAppointment, req({}, { params: { id: String(a._id) }, ...extra }));
  const stock = async () => (await Product.findById(vial._id)).stock;
  return { clinicId, warehouse, cashier, buyer, recipient, vial, individual, bundle, individualService,
    originalAppointment, sale, prepaid, req, createAppointment, transfer, attend, history, read, stock };
}

test('buy two complete DETOX sessions, attend one and transfer the other with its supplies and original invoice', async () => {
  const s = await seed();
  assert.equal(s.sale.total, 39);
  assert.equal(await s.stock(), 19);
  assert.equal((await s.attend(s.originalAppointment)).statusCode, 200);
  assert.equal(await s.stock(), 19);
  const beforeMovements = await Movement.countDocuments();
  assert.equal((await s.transfer()).statusCode, 200);
  const received = await Prepaid.findOne({ patient: s.recipient._id });
  const oldReserve = await PatientItem.findOne({ prepaid: s.prepaid._id });
  const newReserve = await PatientItem.findOne({ prepaid: received._id });
  assert.equal(oldReserve.remaining, 0);
  assert.equal(newReserve.remaining, 1);
  assert.equal(String(newReserve.patient), String(s.recipient._id));
  assert.equal(String(received.sale), String(s.sale._id));
  assert.equal(String(received.saleItem), String(s.sale.items[0]._id));
  assert.equal(await Movement.countDocuments(), beforeMovements, 'cession does not move inventory');
  assert.equal(await s.stock(), 19);
  const history = await s.history(s.recipient);
  assert.equal(history.statusCode, 200, JSON.stringify(history.payload));
  assert.equal(history.payload.length, 1);
  assert.equal(history.payload[0].coverageOnly, true);
  assert.equal(history.payload[0].invoice.numero, '001-008-000000042');
  assert.equal(history.payload[0].clientName, 'Juan Perez');
  assert.equal(history.payload[0].sessionCoverage[0].quantity, 1);
  assert.equal(history.payload[0].sessionCoverage[0].cedidoPor.nombre, `${s.buyer.firstName} ${s.buyer.lastName}`);
  const a = await s.createAppointment(s.recipient);
  assert.equal((await s.attend(a)).statusCode, 200);
  assert.equal(await s.stock(), 18, 'only the vial of the complete second session is consumed');
  assert.equal((await PatientItem.findById(newReserve._id)).remaining, 0);
  const detail = await s.read(a);
  assert.equal(detail.statusCode, 200, JSON.stringify(detail.payload));
  assert.equal(detail.payload.cobro, undefined, 'a covered session is not another sale');
  assert.equal(detail.payload.coberturaSesiones[0].invoice.number, '001-008-000000042');
  assert.equal(detail.payload.coberturaSesiones[0].cedidoPor.nombre, `${s.buyer.firstName} ${s.buyer.lastName}`);
  assert.equal(detail.payload.coberturaSesiones[0].reserved, false);
  assert.equal(detail.payload.sesiones.length, 1);
  assert.equal((await s.attend(a)).statusCode, 200);
  assert.equal(await s.stock(), 18, 'attendance is idempotent');
  assert.equal(await Sale.countDocuments(), 1);
  assert.equal(await Invoice.countDocuments(), 1);
  const valued = [await Appointment.findById(s.originalAppointment._id).lean(), await Appointment.findById(a._id).lean()];
  await anotarValorAtendido(valued);
  assert.deepEqual(valued.map((row) => row._atendido.total), [19.5, 19.5]);
  const filtered = [await Appointment.findById(a._id).lean()];
  await anotarValorAtendido(filtered);
  assert.equal(filtered[0]._atendido.total, 19.5, 'filtering to the recipient cannot assign the whole invoice to one session');
  assert.ok((await H.assertLedgerBalanced(s.clinicId)).balanced);
  const cancel = await H.runController(sales.cancelSale, s.req({}, { params: { id: String(s.sale._id) } }));
  assert.ok([400, 409].includes(cancel.statusCode), JSON.stringify(cancel.payload));
});

test('future reservations can be cancelled and rebooked without losing or double consuming the transferred session', async () => {
  const s = await seed({ withAppointment: false });
  assert.equal((await s.transfer()).statusCode, 200);
  const received = await Prepaid.findOne({ patient: s.recipient._id });
  const future = await s.createAppointment(s.recipient, { date: H.docDate(1) });
  const available = await s.read(future);
  assert.equal(available.payload.coberturaDisponible[0].invoice.number, '001-008-000000042');
  assert.equal(available.payload.coberturaDisponible[0].available, true);
  assert.equal(available.payload.coberturaSesiones, undefined, 'availability does not claim the session is reserved');
  const assign = await H.runController(appointments.assignDoctor, s.req({ steps: [{ kind: 'enfermeria' }] }, { params: { id: String(future._id) } }));
  assert.equal(assign.statusCode, 200, JSON.stringify(assign.payload));
  assert.equal(await s.stock(), 20);
  const reserved = await s.read(future);
  assert.equal(reserved.payload.coberturaSesiones[0].reserved, true);
  assert.equal(reserved.payload.coberturaDisponible, undefined);
  const rejected = await H.runController(patients.transferPrepaid, s.req({ toPatient: String(s.buyer._id), quantity: 1, reason: 'Otra cesion' }, { params: { id: String(s.recipient._id), packageId: String(received._id) } }));
  assert.equal(rejected.statusCode, 400);
  await Appointment.updateOne({ _id: future._id }, { status: 'cancelada' });
  assert.equal((await s.read(future)).payload.coberturaSesiones, undefined);
  const next = await s.createAppointment(s.recipient);
  assert.equal((await s.attend(next)).statusCode, 200);
  assert.equal(await s.stock(), 19);
  const remaining = (await sessions.paquetesDelPaciente(s.recipient._id, [s.clinicId]))[0];
  assert.equal(remaining.usadas, 1);
  assert.equal(remaining.quedan, 0);
});

test('cession is atomic if reserves are inconsistent and validates complete session quantities', async () => {
  const s = await seed({ withAppointment: false });
  for (const quantity of [0, -1, 0.5, 1.4, 3]) assert.equal((await s.transfer(quantity)).statusCode, 400);
  const reserve = await PatientItem.findOne({ prepaid: s.prepaid._id });
  await PatientItem.updateOne({ _id: reserve._id }, { remaining: 0 });
  assert.equal((await s.transfer()).statusCode, 409);
  assert.equal((await Prepaid.findById(s.prepaid._id)).quantity, 2);
  assert.equal((await Prepaid.findById(s.prepaid._id)).transfers.length, 0);
  assert.equal(await Prepaid.countDocuments({ patient: s.recipient._id }), 0);
  assert.equal(await PatientItem.countDocuments({ patient: s.recipient._id }), 0);
  assert.equal(await s.stock(), 20);
});

test('concurrent attempts and retries of the same cession create one recipient package and one reserve', async () => {
  const s = await seed({ withAppointment: false });
  const results = await Promise.all([s.transfer(1, { transferKey: 'same-submit' }), s.transfer(1, { transferKey: 'same-submit' })]);
  assert.deepEqual(results.map((r) => r.statusCode), [200, 200]);
  assert.equal((await s.transfer(1, { transferKey: 'same-submit' })).statusCode, 200);
  assert.equal(await Prepaid.countDocuments({ patient: s.recipient._id }), 1);
  assert.equal(await PatientItem.countDocuments({ patient: s.recipient._id }), 1);
  assert.equal((await Prepaid.findById(s.prepaid._id)).quantity, 1);
  assert.equal((await Prepaid.findById(s.prepaid._id)).transfers.length, 1);
  assert.equal((await s.transfer(2, { transferKey: 'same-submit' })).statusCode, 409);
  assert.equal(await s.stock(), 20);
});

test('the last free session cannot be transferred twice or consumed twice concurrently', async () => {
  const s = await seed();
  const results = await Promise.all([s.transfer(), s.transfer()]);
  assert.deepEqual(results.map((r) => r.statusCode).sort(), [200, 400]);
  const received = await Prepaid.findOne({ patient: s.recipient._id });
  const a = await s.createAppointment(s.recipient, { status: 'asistida' });
  await sessions.usarEnCita(a, s.cashier._id);
  await Promise.all([1, 2].map(() => materials.consumirSesion({ prepaidId: received._id, apt: a, warehouseId: s.warehouse._id, userId: s.cashier._id })));
  assert.equal(await s.stock(), 18);
  const reserve = await PatientItem.findOne({ prepaid: received._id });
  assert.equal(reserve.uses.filter((u) => u.operationId === `cita:${a._id}`).length, 1);
});

test('cancelling an unused sale voids ceded sessions and their reserves, preserving the invoice history', async () => {
  const s = await seed({ withAppointment: false });
  assert.equal((await s.transfer()).statusCode, 200);
  const cancel = await H.runController(sales.cancelSale, s.req({}, { params: { id: String(s.sale._id) } }));
  assert.equal(cancel.statusCode, 200, JSON.stringify(cancel.payload));
  assert.ok((await Prepaid.find({ sale: s.sale._id })).every((p) => p.status === 'anulado'));
  assert.ok((await PatientItem.find({ sale: s.sale._id })).every((p) => p.status === 'anulado' && p.remaining === 0));
  assert.equal((await s.transfer()).statusCode, 404);
  const a = await s.createAppointment(s.recipient);
  await sessions.usarEnCita(a, s.cashier._id);
  assert.equal((await s.read(a)).payload.coberturaSesiones, undefined);
  const history = await s.history(s.recipient);
  assert.equal(history.payload.length, 1);
  assert.equal(history.payload[0].status, 'anulada');
  assert.equal(history.payload[0].sessionCoverage[0].status, 'anulado');
  assert.equal(await s.stock(), 20);
});

test('origin receipts respect company boundaries and are not exposed to clinical roles', async () => {
  const s = await seed({ withAppointment: false });
  assert.equal((await s.transfer()).statusCode, 200);
  const a = await s.createAppointment(s.recipient);
  assert.equal((await s.attend(a)).statusCode, 200);
  const clinical = await require('../services/appointmentCharges').attachAppointmentCharges(s.req({}, { role: 'doctor' }), [a.toObject()]);
  assert.equal(clinical[0].coberturaSesiones, undefined);
  const Company = require('../models/Company'); const Clinic = require('../models/Clinic');
  const own = await Company.create({ name: 'Own' }); const other = await Company.create({ name: 'Other' });
  await Clinic.create({ _id: s.clinicId, name: 'Own branch', company: own._id });
  const foreignClinic = await Clinic.create({ name: 'Foreign branch', company: other._id });
  require('../utils/companies').invalidateCompanyCache();
  const foreignReq = s.req({}, { params: { id: String(s.recipient._id) } }); foreignReq.clinicId = foreignClinic._id;
  const foreign = await H.runController(patients.getPatientInvoices, foreignReq);
  assert.equal(foreign.statusCode, 200);
  // Dic-2026: la facturación del paciente se VE desde cualquier empresa, marcada con la suya…
  assert.ok(foreign.payload.length > 0);
  assert.ok(foreign.payload.every((v) => v.otraEmpresa === true && v.company === 'Own'));
  // …pero las sesiones solo se ceden en la empresa que las vendió.
  const foreignTransfer = s.req({ toPatient: String(s.recipient._id), quantity: 1, reason: 'Cross company' }, { params: { id: String(s.buyer._id), packageId: String(s.prepaid._id) } }); foreignTransfer.clinicId = foreignClinic._id;
  assert.equal((await H.runController(patients.transferPrepaid, foreignTransfer)).statusCode, 404);
});

test('the original invoice payment state remains visible after cession and collection', async () => {
  const s = await seed({ withAppointment: false, credit: true });
  assert.equal((await s.transfer()).statusCode, 200);
  const a = await s.createAppointment(s.recipient);
  assert.equal((await s.attend(a)).statusCode, 200);
  assert.equal((await s.read(a)).payload.coberturaSesiones[0].paymentStatus, 'Pendiente de pago');
  assert.equal((await s.history(s.recipient)).payload[0].balance, 39);
  const collected = await H.runController(sales.collectSale, s.req({ amount: 39, paymentMethod: 'efectivo' }, { params: { id: String(s.sale._id) } }));
  assert.equal(collected.statusCode, 200, JSON.stringify(collected.payload));
  assert.equal((await s.read(a)).payload.coberturaSesiones[0].paymentStatus, 'Pagada');
  assert.equal((await s.history(s.recipient)).payload[0].paymentStatus, 'Pagada');
  assert.equal(await Sale.countDocuments(), 1);
});

test('a second cession keeps the original invoice and moves only the unconsumed reserve', async () => {
  const s = await seed({ withAppointment: false });
  assert.equal((await s.transfer()).statusCode, 200);
  const received = await Prepaid.findOne({ patient: s.recipient._id });
  const third = await Patient.create({ clinic: s.clinicId, firstName: 'Luis', lastName: 'Mora', cedula: '0911111111' });
  const next = await H.runController(patients.transferPrepaid, s.req({ toPatient: String(third._id), quantity: 1, reason: 'Regala la sesion' }, {
    params: { id: String(s.recipient._id), packageId: String(received._id) },
  }));
  assert.equal(next.statusCode, 200, JSON.stringify(next.payload));
  assert.equal((await Prepaid.findById(received._id)).quantity, 0);
  assert.equal((await PatientItem.findOne({ prepaid: received._id })).remaining, 0);
  const thirdPackage = await Prepaid.findOne({ patient: third._id });
  assert.equal(String(thirdPackage.saleItem), String(s.sale.items[0]._id));
  const a = await s.createAppointment(third);
  assert.equal((await s.attend(a)).statusCode, 200);
  assert.equal(await s.stock(), 19);
  const detail = await s.read(a);
  assert.equal(detail.payload.coberturaSesiones[0].clientName, 'Juan Perez');
  assert.equal(detail.payload.coberturaSesiones[0].cedidoPor.nombre, `${s.recipient.firstName} ${s.recipient.lastName}`);
  const valued = [await Appointment.findById(a._id).lean()];
  await anotarValorAtendido(valued);
  assert.equal(valued[0]._atendido.total, 19.5);
});

test('a legacy package without reserved materials retains its invoice and never discounts historical stock twice', async () => {
  const s = await seed({ withAppointment: false });
  // Legacy purchases deducted supplies at sale time and have no reserve documents.
  await PatientItem.deleteMany({ prepaid: s.prepaid._id });
  assert.equal((await s.transfer()).statusCode, 200);
  const a = await s.createAppointment(s.recipient);
  assert.equal((await s.attend(a)).statusCode, 200);
  assert.equal(await s.stock(), 20, 'no new reserve or stock movement is invented');
  assert.equal((await s.read(a)).payload.coberturaSesiones[0].invoice.number, '001-008-000000042');
});

test('same-service sale lines with different prices keep their session values after cession', async () => {
  const s = await seed({ withAppointment: false });
  await Product.updateOne({ _id: s.individual._id }, { salePrices: [{ name: 'Normal', price: 29 }, { name: 'Especial', price: 20 }] });
  const result = await H.runController(sales.createSale, s.req({ patient: String(s.buyer._id), clientName: 'Juan Perez',
    clientCedula: s.buyer.cedula, paymentMethod: 'efectivo', items: [
      { product: String(s.individual._id), quantity: 2, prepaid: true, unitPrice: 29 },
      { product: String(s.individual._id), quantity: 3, prepaid: true, unitPrice: 20 },
    ],
  }));
  assert.equal(result.statusCode, 201, JSON.stringify(result.payload));
  const sale = await Sale.findById(result.payload._id);
  const cheaper = await Prepaid.findOne({ sale: sale._id, saleItem: sale.items[1]._id });
  const ceded = await H.runController(patients.transferPrepaid, s.req({ toPatient: String(s.recipient._id), quantity: 1, reason: 'De la compra especial' }, {
    params: { id: String(s.buyer._id), packageId: String(cheaper._id) },
  }));
  assert.equal(ceded.statusCode, 200, JSON.stringify(ceded.payload));
  const a = await s.createAppointment(s.recipient);
  assert.equal((await s.attend(a)).statusCode, 200);
  const valued = [await Appointment.findById(a._id).lean()];
  await anotarValorAtendido(valued);
  assert.equal(valued[0]._atendido.total, 20);
});

test('the buyer can use the second complete session later, even after removing the product package configuration', async () => {
  const s = await seed();
  assert.equal((await s.attend(s.originalAppointment)).statusCode, 200);
  await Product.updateOne({ _id: s.bundle._id }, { packageSessions: [], salePrice: 100 });
  const future = await s.createAppointment(s.buyer, { date: H.docDate(1) });
  const detail = await s.read(future);
  assert.equal(detail.payload.coberturaDisponible[0].sessions, 1);
  assert.equal(detail.payload.coberturaDisponible[0].invoice.number, '001-008-000000042');
  assert.equal(await s.stock(), 19);
  await Appointment.updateOne({ _id: future._id }, { date: H.docDate() });
  assert.equal((await s.attend(future)).statusCode, 200);
  assert.equal(await s.stock(), 18);
  const ownPackages = await sessions.paquetesDelPaciente(s.buyer._id, [s.clinicId]);
  assert.equal(ownPackages[0].usadas, 2);
  assert.equal(ownPackages[0].quedan, 0);
  const valued = [await Appointment.findById(future._id).lean()];
  await anotarValorAtendido(valued);
  assert.equal(valued[0]._atendido.total, 19.5, 'the original price is retained');
  assert.equal(await Sale.countDocuments(), 1);
});
