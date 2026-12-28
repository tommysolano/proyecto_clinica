const test = require('node:test');
const assert = require('node:assert/strict');
const H = require('./_integrationHelpers');
const Patient = require('../models/Patient');
const Appointment = require('../models/Appointment');
const Service = require('../models/AppointmentServiceItem');
const Product = require('../models/Product');
const Prepaid = require('../models/PrepaidService');
const PatientItem = require('../models/PatientItem');
const sales = require('../controllers/saleController');
const appointments = require('../controllers/appointmentController');

test.before(H.startDb);
test.after(H.stopDb);
test.beforeEach(async () => { await H.resetDb(); require('../utils/companies').invalidateCompanyCache(); });

async function seed({ alreadyAttended = false } = {}) {
  const { clinicId } = await H.seedClinic();
  const warehouse = await H.defaultWarehouse(clinicId);
  const cashier = await require('../models/User').create({ name: 'Caja', email: 'assignment@test.com', password: 'password123', canBill: true, clinics: [{ clinic: clinicId, role: 'cajero' }] });
  const point = await require('../models/PuntoEmision').create({ clinic: clinicId, establecimiento: '001', codigo: '008', usuario: cashier._id, bodega: warehouse._id });
  await require('../models/CashClosing').create({ clinic: clinicId, date: new Date(), openedAt: new Date(), openedBy: cashier._id, puntoEmision: point._id, status: 'ABIERTA' });
  const buyer = await Patient.create({ clinic: clinicId, firstName: 'Cristhian', lastName: 'Vera', cedula: '0102030405' });
  const wife = await Patient.create({ clinic: clinicId, firstName: 'Mery', lastName: 'Bueno', cedula: '0102030406' });
  const vial = await H.makeProduct(clinicId, { name: 'Vial', averageCost: 2 });
  const kardex = require('../utils/kardex');
  await kardex.receiveStock({ clinicId, product: vial._id, warehouse: warehouse._id, quantity: 20, unitCost: 2 });
  const child = await H.makeProduct(clinicId, { name: 'DETOX completo', category: 'servicio', unlimited: true, salePrice: 29, taxRate: 0, taxCategory: 'IVA_0', linkedItems: [{ product: vial._id, quantity: 1 }] });
  // In this promotion the price is per session: 2 x (29 - 9.50) = 39.
  const promo = await H.makeProduct(clinicId, { name: '2 DETOX PLUS', category: 'servicio', unlimited: true, salePrice: 29, discountType: 'amount', discountValue: 9.5, taxRate: 0, taxCategory: 'IVA_0', packageSessions: [{ product: child._id, quantity: 1 }] });
  const childService = await Service.create({ clinic: clinicId, name: child.name, slug: 'single', product: child._id });
  const promoService = await Service.create({ clinic: clinicId, name: promo.name, slug: 'promo', product: promo._id });
  const create = (patient, service, extra = {}) => Appointment.create({ clinic: clinicId, patient: patient._id, serviceItem: service._id, serviceName: service.name, date: H.docDate(), startTime: '13:00', reason: 'Atencion', status: alreadyAttended ? 'completada' : 'pendiente', ...extra });
  const primary = await create(buyer, promoService);
  const secondary = await create(wife, childService, alreadyAttended ? {} : { date: H.docDate(1) });
  const req = (body = {}, extra = {}) => { const r = H.mockReq(clinicId, cashier._id, body, { role: 'cajero', ...extra }); r.user = cashier.toObject(); return r; };
  const allocation = () => ({ product: String(child._id), appointment: String(secondary._id), patient: String(wife._id), quantity: 1 });
  const body = (sessionAssignments = [allocation()]) => ({ patient: String(buyer._id), appointment: String(primary._id), clientName: 'Cristhian Vera', clientCedula: buyer.cedula, paymentMethod: 'efectivo', items: [{ product: String(promo._id), quantity: 2, sessionAssignments }] });
  return { clinicId, warehouse, cashier, buyer, wife, vial, child, promo, primary, secondary, req, allocation, body, kardex };
}

test('two promotional units generate two complete sessions split across the couple, without billing them twice', async () => {
  const s = await seed({ alreadyAttended: true });
  const plan = await H.makeProduct(s.clinicId, { name: 'Plan Vital', category: 'servicio', unlimited: true, salePrice: 29, taxRate: 0, taxCategory: 'IVA_0' });
  const planService = await Service.create({ clinic: s.clinicId, name: plan.name, slug: 'plan', product: plan._id });
  s.secondary.additionalServices.push({ serviceItem: s.secondary.serviceItem });
  s.secondary.serviceItem = planService._id;
  await s.secondary.save();
  const body = s.body();
  body.items.push({ product: String(plan._id), quantity: 1, appointment: String(s.secondary._id), patient: String(s.wife._id) });
  for (const a of [s.primary, s.secondary]) {
    await s.kardex.issueStock({ clinicId: s.clinicId, product: s.vial._id, warehouse: s.warehouse._id, quantity: 1 });
    await require('../models/CareApplication').collection.insertOne({ appointment: a._id, patient: a.patient, status: 'confirmed', materials: [{ product: s.vial._id, quantityConsumed: 1 }] });
  }
  const preview = await H.runController(sales.previewDiscounts, s.req(body));
  assert.equal(preview.statusCode, 200, JSON.stringify(preview.payload));
  const sale = await H.runController(sales.createSale, s.req(body));
  assert.equal(sale.statusCode, 201, JSON.stringify(sale.payload));
  assert.equal(sale.payload.total, 68);
  const packages = await Prepaid.find({ sale: sale.payload._id });
  assert.equal(packages.length, 2);
  assert.equal(packages.reduce((sum, p) => sum + p.quantity, 0), 2);
  assert.ok(packages.every((p) => p.quantity === 1 && p.purchaseQuantity === 2 && p.uses.length === 1));
  assert.equal((await Product.findById(s.vial._id)).stock, 18, 'nursing already deducted both vials');
  const rows = [s.primary.toObject(), s.secondary.toObject()];
  await require('../utils/sesionesPrepagadas').enriquecerCitas(rows, { disponibles: true });
  assert.deepEqual(rows.map((a) => [a.sesiones[0].n, a.sesiones[0].total]), [[1, 1], [1, 1]], 'cada paciente tiene una sola sesión');
  await require('../utils/valorAtendido').anotarValorAtendido(rows);
  assert.deepEqual(rows.map((a) => a._atendido.total), [19.5, 48.5]);
  assert.deepEqual(rows.map((a) => Object.values(a._atendido.porServicio).reduce((sum, value) => sum + value, 0)), [19.5, 48.5]);
  const charged = await require('../services/appointmentCharges').attachAppointmentCharges(s.req(), rows);
  assert.equal(charged[1].coberturaSesiones[0].saleNumber, sale.payload.saleNumber);
  assert.equal(charged[1].coberturaSesiones[0].paymentStatus, 'Pagada');
  assert.ok((await H.assertLedgerBalanced(s.clinicId)).balanced);
});

test('two sessions split across two visits of the SAME patient are numbered 1 of 2 and 2 of 2', async () => {
  const s = await seed({ alreadyAttended: true });
  await Appointment.updateOne({ _id: s.secondary._id }, { patient: s.buyer._id, startTime: '15:00' });
  const sale = await H.runController(sales.createSale, s.req(s.body([{ ...s.allocation(), patient: String(s.buyer._id) }])));
  assert.equal(sale.statusCode, 201, JSON.stringify(sale.payload));
  // Cada cita por separado, como cuando la agenda solo muestra un día.
  for (const [id, n] of [[s.primary._id, 1], [s.secondary._id, 2]]) {
    const [row] = await require('../utils/sesionesPrepagadas').enriquecerCitas([await Appointment.findById(id).lean()]);
    assert.deepEqual(row.sesiones.map((x) => [x.n, x.total]), [[n, 2]]);
  }
});

test('a session assigned to a future appointment reserves its supplies and only consumes them on attendance', async () => {
  const s = await seed();
  const sale = await H.runController(sales.createSale, s.req(s.body()));
  assert.equal(sale.statusCode, 201, JSON.stringify(sale.payload));
  const received = await Prepaid.findOne({ sale: sale.payload._id, patient: s.wife._id });
  assert.equal(received.quantity, 1);
  assert.equal(received.uses[0].materialsAtSale, false);
  assert.equal((await PatientItem.findOne({ prepaid: received._id })).remaining, 1);
  assert.equal((await Product.findById(s.vial._id)).stock, 19);
  await Appointment.updateOne({ _id: s.secondary._id }, { date: H.docDate() });
  const attend = await H.runController(appointments.markAttended, s.req({}, { role: 'marketing', params: { id: String(s.secondary._id) } }));
  assert.equal(attend.statusCode, 200, JSON.stringify(attend.payload));
  assert.equal((await Product.findById(s.vial._id)).stock, 18);
  assert.equal((await PatientItem.findOne({ prepaid: received._id })).remaining, 0);
});

test('rejects too many sessions, wrong patient or service, repeated allocation and cancelled appointments atomically', async () => {
  const s = await seed();
  for (const rows of [
    [{ ...s.allocation(), quantity: 3 }],
    [{ ...s.allocation(), patient: String(s.buyer._id) }],
    [{ ...s.allocation(), product: String(s.promo._id) }],
    [s.allocation(), s.allocation()],
  ]) {
    const r = await H.runController(sales.createSale, s.req(s.body(rows)));
    assert.equal(r.statusCode, 400, JSON.stringify(r.payload));
  }
  await Appointment.updateOne({ _id: s.secondary._id }, { status: 'cancelada' });
  assert.equal((await H.runController(sales.createSale, s.req(s.body()))).statusCode, 400);
  assert.equal(await require('../models/Sale').countDocuments(), 0);
  assert.equal(await Prepaid.countDocuments(), 0);
});
