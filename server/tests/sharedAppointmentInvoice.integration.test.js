const test = require('node:test');
const assert = require('node:assert/strict');
const H = require('./_integrationHelpers');
const User = require('../models/User');
const Patient = require('../models/Patient');
const Appointment = require('../models/Appointment');
const Service = require('../models/AppointmentServiceItem');
const Sale = require('../models/Sale');
const Invoice = require('../models/Invoice');
const Prepaid = require('../models/PrepaidService');
const sales = require('../controllers/saleController');
const patients = require('../controllers/patientController');
const charges = require('../services/appointmentCharges');
const links = require('../services/saleAppointmentLinks');
const { facturadoPorCita } = require('../utils/valorFacturado');

test.before(H.startDb);
test.after(H.stopDb);
test.beforeEach(async () => { await H.resetDb(); require('../utils/companies').invalidateCompanyCache(); });

async function seed() {
  const { clinicId } = await H.seedClinic();
  const user = await User.create({ name: 'Caja', email: 'shared@test.com', password: 'password123', canBill: true,
    clinics: [{ clinic: clinicId, role: 'cajero' }] });
  const point = await require('../models/PuntoEmision').create({ clinic: clinicId, establecimiento: '001', codigo: '008', usuario: user._id });
  await require('../models/CashClosing').create({ clinic: clinicId, date: new Date(), openedAt: new Date(), openedBy: user._id, puntoEmision: point._id, status: 'ABIERTA' });
  const husband = await Patient.create({ clinic: clinicId, firstName: 'Juan', lastName: 'Perez', cedula: '0102030405' });
  const wife = await Patient.create({ clinic: clinicId, firstName: 'Ana', lastName: 'Perez', cedula: '0102030406' });
  const products = await Promise.all([30, 50].map((price, i) => H.makeProduct(clinicId, { name: `Servicio ${i}`, category: 'servicio', unlimited: true, salePrice: price, taxCategory: 'IVA_0', taxRate: 0 })));
  const serviceItems = await Promise.all(products.map((p, i) => Service.create({ clinic: clinicId, name: p.name, slug: `shared-${i}`, product: p._id })));
  const appointments = await Promise.all([husband, wife].map((patient, i) => Appointment.create({ clinic: clinicId, patient: patient._id, date: H.docDate(), startTime: '10:00', status: 'pendiente', serviceItem: serviceItems[i]._id, serviceName: serviceItems[i].name, reason: 'Atencion' })));
  const req = (body = {}, extra = {}) => { const r = H.mockReq(clinicId, user._id, body, { role: 'cajero', ...extra }); r.user = user.toObject(); return r; };
  const items = () => products.map((p, i) => ({ product: String(p._id), quantity: 1, ...(i ? { appointment: String(appointments[1]._id), patient: String(wife._id) } : {}) }));
  const body = (extra = {}) => ({ patient: String(husband._id), appointment: String(appointments[0]._id), clientName: 'Juan Perez', clientCedula: husband.cedula, paymentMethod: 'efectivo', items: items(), ...extra });
  return { clinicId, user, husband, wife, products, serviceItems, appointments, req, items, body };
}

test('one fiscal invoice covers two patients; agenda, history and commissions use only their own lines', async () => {
  const s = await seed();
  const result = await H.runController(sales.createSale, s.req(s.body()));
  assert.equal(result.statusCode, 201, JSON.stringify(result.payload));
  assert.equal(await Sale.countDocuments(), 1);
  assert.equal(await Invoice.countDocuments(), 1);
  const sale = await Sale.findById(result.payload._id).lean();
  assert.equal(sale.total, 80);
  await H.assertLedgerBalanced(s.clinicId);
  assert.equal(sale.clientName, 'Juan Perez');
  assert.equal(String(sale.items[1].patient), String(s.wife._id));
  const rows = await charges.attachAppointmentCharges(s.req(), s.appointments.map((a) => a.toObject()));
  assert.deepEqual(rows.map((a) => a.cobro.total), [30, 50]);
  assert.equal(rows[0].cobro.ventas[0].invoice._id.toString(), rows[1].cobro.ventas[0].invoice._id.toString());
  assert.equal(rows[1].cobro.ventas[0].items[0].name, s.products[1].name);
  const fact = await facturadoPorCita(s.appointments.map((a) => a._id));
  assert.deepEqual(s.appointments.map((a) => fact.get(String(a._id)).total), [30, 50]);
  await require('../utils/valorAtendido').anotarValorAtendido(rows);
  assert.deepEqual(rows.map((a) => a._atendido.total), [30, 50]);
  const history = await H.runController(patients.getPatientInvoices, s.req({}, { params: { id: String(s.wife._id) } }));
  assert.equal(history.statusCode, 200, JSON.stringify(history.payload));
  assert.equal(history.payload[0].attributedTotal, 50);
  assert.equal(history.payload[0].total, 80);
  assert.equal(history.payload[0].beneficiaryOnly, true);
  assert.equal(history.payload[0].items.length, 1);
  assert.equal(history.payload[0].paymentStatus, 'Pagada');
});

test('rejects mismatched services, patients, cancellation, repeated quantities and unauthorized clinics atomically', async () => {
  const s = await seed();
  const bad = [
    [{ ...s.items()[1], product: String(s.products[0]._id) }],
    [{ ...s.items()[1], patient: String(s.husband._id) }],
    [{ ...s.items()[1], quantity: 2 }],
    [s.items()[1], s.items()[1]],
  ];
  for (const items of bad) {
    const r = await H.runController(sales.createSale, s.req(s.body({ items })));
    assert.equal(r.statusCode, 400, JSON.stringify(r.payload));
    assert.equal(await Sale.countDocuments(), 0);
  }
  await Appointment.updateOne({ _id: s.appointments[1]._id }, { status: 'cancelada' });
  assert.equal((await H.runController(sales.createSale, s.req(s.body()))).statusCode, 400);
  const Company = require('../models/Company');
  const Clinic = require('../models/Clinic');
  const ownCompany = await Company.create({ name: 'Own' });
  const foreignCompany = await Company.create({ name: 'Other' });
  await Clinic.create({ _id: s.clinicId, name: 'Own branch', company: ownCompany._id });
  const foreignClinic = await Clinic.create({ name: 'Foreign branch', company: foreignCompany._id });
  require('../utils/companies').invalidateCompanyCache();
  await Appointment.updateOne({ _id: s.appointments[1]._id }, { status: 'pendiente', clinic: foreignClinic._id });
  assert.equal((await H.runController(sales.createSale, s.req(s.body()))).statusCode, 404);
  assert.equal(await Invoice.countDocuments(), 0);
});

test('concurrent billing cannot silently charge the secondary appointment twice; cancellation removes both links', async () => {
  const s = await seed();
  const results = await Promise.all([1, 2].map(() => H.runController(sales.createSale, s.req(s.body()))));
  assert.deepEqual(results.map((r) => r.statusCode).sort(), [201, 409]);
  assert.equal(await Sale.countDocuments(), 1);
  const sale = await Sale.findOne();
  const r = await H.runController(sales.cancelSale, s.req({ reason: 'Prueba de anulacion' }, { role: 'admin', params: { id: String(sale._id) } }));
  assert.equal(r.statusCode, 200, JSON.stringify(r.payload));
  const rows = await charges.attachAppointmentCharges(s.req(), s.appointments.map((a) => a.toObject()));
  assert.ok(rows.every((a) => !a.cobro));
  assert.equal((await facturadoPorCita(s.appointments.map((a) => a._id))).size, 0);
});

test('credit remains pending on both appointments and updates after collection', async () => {
  const s = await seed();
  const r = await H.runController(sales.createSale, s.req(s.body({ paymentMethod: 'credito', creditDays: 30 })));
  assert.equal(r.statusCode, 201, JSON.stringify(r.payload));
  const rows = await charges.attachAppointmentCharges(s.req(), s.appointments.map((a) => a.toObject()));
  assert.ok(rows.every((a) => a.cobro.ventas[0].paymentStatus === 'Pendiente de pago'));
  assert.ok(rows.every((a) => a.cobro.ventas[0].balance === 80));
  const collect = await H.runController(sales.collectSale, s.req({ amount: 80, method: 'efectivo' }, { params: { id: String(r.payload._id) } }));
  assert.equal(collect.statusCode, 200, JSON.stringify(collect.payload));
  const paid = await charges.attachAppointmentCharges(s.req(), s.appointments.map((a) => a.toObject()));
  assert.ok(paid.every((a) => a.cobro.ventas[0].paymentStatus === 'Pagada'));
});

test('services consumed by nursing create rights for the beneficiary, not the invoice holder', async () => {
  const s = await seed();
  await require('../models/Product').updateOne({ _id: s.products[1]._id }, { 'applicationConfig.mode': 'application' });
  const r = await H.runController(sales.createSale, s.req(s.body()));
  assert.equal(r.statusCode, 201, JSON.stringify(r.payload));
  const prepaid = await Prepaid.findOne({ sale: r.payload._id });
  assert.equal(String(prepaid.patient), String(s.wife._id));
  assert.equal(String(prepaid.uses[0].appointment), String(s.appointments[1]._id));
});

test('picker and line assignments require billing permission; independent sales also support multiple appointments', async () => {
  const s = await seed();
  const denied = s.req(s.body()); denied.user.canBill = false;
  assert.equal((await H.runController(sales.createSale, denied)).statusCode, 403);
  const picker = await H.runController(links.listBillableAppointments, s.req({}, { query: { patient: String(s.wife._id), product: String(s.products[1]._id) } }));
  assert.equal(picker.statusCode, 200, JSON.stringify(picker.payload));
  assert.equal(picker.payload.length, 1);
  const items = s.items(); items[0].appointment = String(s.appointments[0]._id);
  const r = await H.runController(sales.createSale, s.req(s.body({ appointment: undefined, items })));
  assert.equal(r.statusCode, 201, JSON.stringify(r.payload));
  assert.deepEqual((await charges.attachAppointmentCharges(s.req(), s.appointments.map((a) => a.toObject()))).map((a) => a.cobro.total), [30, 50]);
});

test('partial coverage stays partial and deleting a secondary billed appointment is blocked', async () => {
  const s = await seed();
  await Appointment.updateOne({ _id: s.appointments[1]._id }, { additionalServices: [{ serviceItem: s.serviceItems[0]._id, name: s.serviceItems[0].name }] });
  const r = await H.runController(sales.createSale, s.req(s.body()));
  assert.equal(r.statusCode, 201, JSON.stringify(r.payload));
  const appointments = await Appointment.find({ _id: { $in: s.appointments.map((a) => a._id) } }).lean();
  const rows = await charges.attachAppointmentCharges(s.req(), appointments);
  assert.equal(rows.find((a) => String(a._id) === String(s.appointments[1]._id)).cobro.cubreTodo, false);
  const deleted = await H.runController(require('../controllers/appointmentController').deleteAppointment,
    s.req({}, { role: 'admin', params: { id: String(s.appointments[1]._id) } }));
  assert.equal(deleted.statusCode, 409, JSON.stringify(deleted.payload));
  assert.ok(await Appointment.exists({ _id: s.appointments[1]._id }));
});

test('one product for two patients preserves each line price and service values', async () => {
  const s = await seed();
  await Appointment.updateOne({ _id: s.appointments[1]._id }, { serviceItem: s.serviceItems[0]._id, serviceName: s.serviceItems[0].name });
  await require('../models/Product').updateOne({ _id: s.products[0]._id }, { 'applicationConfig.mode': 'application', salePrices: [{ name: 'Normal', price: 30 }, { name: 'Especial', price: 20 }] });
  const items = [{ product: String(s.products[0]._id), quantity: 1, unitPrice: 30 },
    { product: String(s.products[0]._id), quantity: 1, unitPrice: 20, appointment: String(s.appointments[1]._id), patient: String(s.wife._id) }];
  const result = await H.runController(sales.createSale, s.req(s.body({ items })));
  assert.equal(result.statusCode, 201, JSON.stringify(result.payload));
  const rows = s.appointments.map((a) => a.toObject());
  rows[1].serviceItem = s.serviceItems[0]._id;
  await require('../utils/valorAtendido').anotarValorAtendido(rows);
  assert.deepEqual(rows.map((a) => a._atendido.total), [30, 20]);
  const packages = await Prepaid.find({ sale: result.payload._id });
  assert.equal(packages.length, 2);
  assert.deepEqual(packages.map((p) => String(p.patient)).sort(), [String(s.husband._id), String(s.wife._id)].sort());
});

test('birthday discounts use each service beneficiary and the preview matches the final invoice', async () => {
  const s = await seed();
  const today = new Date(Date.now() - 5 * 3600000);
  await Patient.updateOne({ _id: s.wife._id }, { birthDate: new Date(Date.UTC(1990, today.getUTCMonth(), today.getUTCDate())) });
  await require('../models/Discount').create({ clinic: s.clinicId, name: 'Cumpleanos', type: 'percentage', value: 10, scope: 'all', audience: 'cumpleanos' });
  const preview = await H.runController(sales.previewDiscounts, s.req(s.body()));
  assert.equal(preview.statusCode, 200, JSON.stringify(preview.payload));
  assert.deepEqual(preview.payload.items.map((i) => i.discount), [0, 5]);
  const result = await H.runController(sales.createSale, s.req(s.body({ discountPreview: [0, 5] })));
  assert.equal(result.statusCode, 201, JSON.stringify(result.payload));
  assert.equal(result.payload.total, 75);
  const rows = await charges.attachAppointmentCharges(s.req(), s.appointments.map((a) => a.toObject()));
  assert.deepEqual(rows.map((a) => a.cobro.total), [30, 45]);
});
