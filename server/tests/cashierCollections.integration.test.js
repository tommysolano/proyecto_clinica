const test = require('node:test');
const assert = require('node:assert/strict');
const H = require('./_integrationHelpers');
const sale = require('../controllers/saleController');
const reports = require('../controllers/accountingReportsController');
const Sale = require('../models/Sale');
const Payment = require('../models/Payment');
const User = require('../models/User');
const PuntoEmision = require('../models/PuntoEmision');
const Invoice = require('../models/Invoice');
const mongoose = require('mongoose');

test.before(async () => { await H.startDb(); });
test.after(async () => { await H.stopDb(); });
test.beforeEach(async () => { await H.resetDb(); });

test('cobros por cajero suma pagos mixtos y el abono posterior, sin sumar crédito como dinero', async () => {
  const { clinicId, userId } = await H.seedClinic();
  const product = await H.makeProduct(clinicId, { category: 'servicio', salePrice: 100, unlimited: true, taxCategory: 'IVA_0' });
  const created = await H.runController(sale.createSale, H.mockReq(clinicId, userId, {
    items: [{ product: product._id, quantity: 1, unitPrice: 100 }],
    payments: [{ method: 'efectivo', amount: 60 }, { method: 'credito', amount: 40 }],
  }));
  assert.equal(created.statusCode, 201, JSON.stringify(created.payload));
  await PuntoEmision.create({ clinic: clinicId, usuario: userId, establecimiento: '001', codigo: '001' });
  const day = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Guayaquil', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
  const query = { startDate: day, endDate: day };
  const before = await H.runController(reports.collectionsByCashier, H.mockReq(clinicId, userId, {}, { query }));
  assert.equal(before.statusCode, 200, JSON.stringify(before.payload));
  assert.equal(before.payload.total, 60);
  for (const paymentMethod of ['tarjeta', 'transferencia']) {
    const invalid = await H.runController(sale.collectSale, H.mockReq(clinicId, userId,
      { amount: 40, paymentMethod }, { params: { id: created.payload._id } }));
    assert.equal(invalid.statusCode, 400, JSON.stringify(invalid.payload));
  }
  assert.equal((await Sale.findById(created.payload._id)).balance, 40);
  const collected = await H.runController(sale.collectSale, H.mockReq(clinicId, userId,
    { amount: 40, paymentMethod: 'efectivo' }, { params: { id: created.payload._id } }));
  assert.equal(collected.statusCode, 200, JSON.stringify(collected.payload));
  const after = await H.runController(reports.collectionsByCashier, H.mockReq(clinicId, userId, {}, { query }));
  assert.equal(after.statusCode, 200, JSON.stringify(after.payload));
  assert.equal(after.payload.total, 100);
  assert.equal(after.payload.events.length, 2);
  assert.equal(after.payload.summary[0].byMethod.EFECTIVO, 100);
});

test('incluye administradores con punto y excluye completamente cobros de personal sin punto', async () => {
  const { clinicId, userId } = await H.seedClinic();
  const andres = new mongoose.Types.ObjectId();
  const andreina = new mongoose.Types.ObjectId();
  await User.collection.insertMany([
    { _id: userId, name: 'Carla', email: 'carla@test.local', clinics: [{ clinic: clinicId, role: 'administrador' }] },
    { _id: andres, name: 'Andres', email: 'andres@test.local', clinics: [{ clinic: clinicId, role: 'administrador' }] },
    { _id: andreina, name: 'Andreina', email: 'andreina@test.local', clinics: [{ clinic: clinicId, role: 'call_center' }] },
  ]);
  await PuntoEmision.create([
    { clinic: clinicId, usuario: userId, establecimiento: '001', codigo: '001' },
    { clinic: clinicId, usuario: andres, establecimiento: '002', codigo: '001', activo: false },
  ]);
  const date = new Date('2026-12-10T12:00:00-05:00');
  await Payment.create({ clinic: clinicId, number: 'AC-2026-000004', type: 'COBRO', date,
    method: 'TRANSFERENCIA', total: 5, partyModel: 'Patient', appointment: new mongoose.Types.ObjectId(), createdBy: andreina });
  await Sale.collection.insertMany([
    { clinic: clinicId, saleNumber: 'MIXTA', createdBy: andreina, cashier: userId, createdAt: date, status: 'completada', total: 100,
      payments: [{ method: 'efectivo', amount: 30 }, { method: 'tarjeta', amount: 30 }, { method: 'credito', amount: 20 }, { method: 'anticipo', amount: 20 }],
      items: [{ product: new mongoose.Types.ObjectId(), productName: 'Consulta', quantity: 1, lineTotal: 100 }] },
    { clinic: clinicId, saleNumber: 'ANULADA', cashier: userId, createdAt: date, status: 'anulada', total: 500, paymentMethod: 'efectivo' },
  ]);
  await Invoice.collection.insertMany([
    { clinic: clinicId, createdBy: andres, createdAt: date, estado: 'AUTORIZADO', importeTotal: 100 },
    { clinic: clinicId, createdBy: andres, createdAt: date, estado: 'ANULADA', importeTotal: 900 },
  ]);
  const r = await H.runController(reports.collectionsByCashier, H.mockReq(clinicId, userId, {}, { query: { startDate: '2026-12-01', endDate: '2026-12-22' } }));
  assert.equal(r.statusCode, 200, JSON.stringify(r.payload));
  const d = r.payload;
  assert.equal(d.total, 60);
  assert.equal(d.cashierTotal, 60);
  assert.equal(d.otherTotal, undefined);
  assert.deepEqual(d.summary.map((x) => x.name), ['Carla', 'Andres']);
  assert.equal(d.summary[1].count, 0);
  assert.equal(d.summary[1].invoicedTotal, 100);
  assert.equal(d.summary[1].invoiceCount, 1);
  assert.equal(d.otherSummary, undefined);
  assert.equal(d.events.find((e) => e.number === 'AC-2026-000004'), undefined);
  assert.equal(JSON.stringify(d).includes('Andreina'), false);
  assert.equal(d.products.length, 1);
  assert.equal(d.products[0].total, 100); // not repeated once per payment
  assert.equal(d.products[0].cashierName, 'Carla');
});

test('respeta sucursales, centros y límites del día de Ecuador independientemente del servidor', async () => {
  const { clinicId, userId } = await H.seedClinic();
  await PuntoEmision.create({ clinic: clinicId, usuario: userId, establecimiento: '001', codigo: '001' });
  const branch = new mongoose.Types.ObjectId();
  const center = new mongoose.Types.ObjectId();
  const otherCenter = new mongoose.Types.ObjectId();
  const foreign = new mongoose.Types.ObjectId();
  const insert = (clinic, number, date, costCenter, total = 10) => ({ clinic, number, date: new Date(date), costCenter,
    type: 'COBRO', status: 'REGISTRADO', partyModel: 'Patient', method: 'EFECTIVO', total, createdBy: userId });
  await Payment.create([
    insert(clinicId, 'FIRST', '2026-12-10T05:00:00.000Z', center),
    insert(clinicId, 'LAST', '2026-12-11T04:59:59.999Z', center),
    insert(clinicId, 'BEFORE', '2026-12-10T04:59:59.999Z', center, 500),
    insert(clinicId, 'AFTER', '2026-12-11T05:00:00.000Z', center, 500),
    insert(clinicId, 'OTHER-CENTER', '2026-12-10T15:00:00Z', otherCenter),
    insert(branch, 'NEW-BRANCH', '2026-12-10T15:00:00Z', null),
    insert(foreign, 'FOREIGN', '2026-12-10T15:00:00Z', center, 1000),
  ]);
  const query = { startDate: '2026-12-10', endDate: '2026-12-10' };
  const request = H.mockReq(clinicId, userId, {}, { query });
  request.userClinicId = branch;
  request.costCenterScope = { $in: [center] };
  const scoped = await H.runController(reports.collectionsByCashier, request);
  assert.equal(scoped.statusCode, 200, JSON.stringify(scoped.payload));
  assert.equal(scoped.payload.total, 30);
  request.companyClinicIds = [clinicId, branch];
  const company = await H.runController(reports.collectionsByCashier, request);
  assert.equal(company.payload.total, 40);
  request.query = { startDate: '2026-12-11', endDate: '2026-12-10' };
  assert.equal((await H.runController(reports.collectionsByCashier, request)).statusCode, 400);
});

test('incluye antiguos titulares aunque la asignación y sus documentos sean anteriores al período', async () => {
  const { clinicId, userId } = await H.seedClinic();
  const former = new mongoose.Types.ObjectId();
  const formerOpener = new mongoose.Types.ObjectId();
  const neverAssigned = new mongoose.Types.ObjectId();
  await User.collection.insertMany([
    { _id: userId, name: 'Titular actual', email: 'actual@test.local' },
    { _id: former, name: 'Carla antigua titular', email: 'anterior@test.local' },
    { _id: formerOpener, name: 'Antigua apertura de caja', email: 'caja@test.local' },
    { _id: neverAssigned, name: 'Andreina', email: 'call@test.local' },
  ]);
  const point = await PuntoEmision.create({ clinic: clinicId, usuario: userId, establecimiento: '001', codigo: '002' });
  await Invoice.collection.insertOne({ clinic: clinicId, createdBy: former, puntoEmision: point._id,
    createdAt: new Date('2026-01-10T15:00:00Z'), estado: 'AUTORIZADO', importeTotal: 40 });
  await require('../models/CashClosing').collection.insertOne({ clinic: clinicId, openedBy: formerOpener,
    puntoEmision: point._id, date: new Date('2026-01-10T15:00:00Z') });
  // A selected cashier is not evidence of assignment: only the actual operator is.
  await Sale.collection.insertOne({ clinic: clinicId, createdBy: userId, cashier: neverAssigned,
    puntoEmision: point._id, createdAt: new Date('2026-01-10T15:00:00Z'), status: 'completada', total: 1 });
  await Payment.create([
    { clinic: clinicId, number: 'COBRO-ANTIGUA', type: 'COBRO', date: new Date('2026-12-10T15:00:00Z'),
      method: 'TRANSFERENCIA', total: 25, partyModel: 'Patient', createdBy: former },
    { clinic: clinicId, number: 'COBRO-CALL', type: 'COBRO', date: new Date('2026-12-10T15:00:00Z'),
      method: 'TRANSFERENCIA', total: 5, partyModel: 'Patient', createdBy: neverAssigned },
  ]);
  const request = H.mockReq(clinicId, userId, {}, { query: { startDate: '2026-12-01', endDate: '2026-12-22' } });
  const r = await H.runController(reports.collectionsByCashier, request);
  assert.equal(r.statusCode, 200, JSON.stringify(r.payload));
  assert.equal(r.payload.summary.length, 3);
  assert.equal(r.payload.total, 25);
  assert.equal(r.payload.events.length, 1);
  const row = r.payload.summary.find((s) => s.cashier === String(former));
  assert.equal(row.points[0].series, '001-002');
  assert.equal(row.points[0].historical, true);
  assert.equal(row.invoiceCount, 0); // past invoices prove assignment, not period revenue
  assert.equal(JSON.stringify(r.payload).includes('Andreina'), false);
});
