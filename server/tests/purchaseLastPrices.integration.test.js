const test = require('node:test');
const assert = require('node:assert/strict');
const { Types } = require('mongoose');
const { startDb, stopDb, resetDb, mockReq, runController } = require('./_integrationHelpers');
const PurchaseInvoice = require('../models/PurchaseInvoice');
const { lastPrices } = require('../controllers/purchaseInvoiceController');

test.before(startDb);
test.after(stopDb);
test.beforeEach(resetDb);

const id = () => new Types.ObjectId();
const line = (product, unitPrice, extra = {}) => ({ product, unitPrice, description: 'Producto', quantity: 1, subtotal: unitPrice, ...extra });
const invoice = (clinic, supplier, date, items, extra = {}) => PurchaseInvoice.create({
  clinic, supplier, fechaEmision: new Date(date), items, ...extra,
});
const lookup = (clinic, supplier, products, extra = {}) => runController(lastPrices,
  { ...mockReq(clinic, id(), {}, { query: { supplier: String(supplier), products: products.map(String).join(',') } }), ...extra });

test('propone el precio de la última factura válida del mismo proveedor y producto', async () => {
  const clinic = id(), supplier = id(), product = id(), second = id();
  await invoice(clinic, supplier, '2026-01-01', [line(product, 3.25), line(second, 9)]);
  await invoice(clinic, supplier, '2026-02-01', [line(product, 4), line(product, 4.1234)], { status: 'PAGADA' });
  await invoice(clinic, supplier, '2026-03-01', [line(product, 99)], { status: 'ANULADA' });
  await invoice(clinic, supplier, '2026-04-01', [line(product, 98)], { status: 'POR_AUTORIZAR' });
  await invoice(clinic, supplier, '2026-05-01', [line(product, 97)], { docType: 'NOTA_CREDITO_REC' });
  await invoice(clinic, id(), '2026-06-01', [line(product, 96)]);
  await invoice(id(), supplier, '2026-07-01', [line(product, 95)]);
  const result = await lookup(clinic, supplier, [product, second, id()]);
  assert.equal(result.statusCode, 200);
  assert.deepEqual(result.payload.map((p) => [p.product, p.unitPrice]), [[String(product), 4.1234], [String(second), 9]]);
});

test('refleja correcciones y anulaciones sin dejar un precio obsoleto; admite precio cero', async () => {
  const clinic = id(), supplier = id(), product = id();
  await invoice(clinic, supplier, '2026-01-01', [line(product, 5)]);
  const latest = await invoice(clinic, supplier, '2026-02-01', [line(product, 7)]);
  await PurchaseInvoice.updateOne({ _id: latest._id }, { $set: { 'items.0.unitPrice': 0 } });
  assert.equal((await lookup(clinic, supplier, [product])).payload[0].unitPrice, 0);
  await PurchaseInvoice.updateOne({ _id: latest._id }, { status: 'ANULADA' });
  assert.equal((await lookup(clinic, supplier, [product])).payload[0].unitPrice, 5);
});

test('respeta el alcance contable del centro y las compras de la sucursal activa', async () => {
  const archive = id(), branch = id(), supplier = id(), product = id(), center = id();
  await invoice(archive, supplier, '2026-01-01', [line(product, 4, { costCenter: center })]);
  await invoice(archive, supplier, '2026-03-01', [line(product, 99, { costCenter: id() })]);
  const scope = { costCenterScope: center, userClinicId: String(branch) };
  assert.equal((await lookup(archive, supplier, [product], scope)).payload[0].unitPrice, 4);
  await invoice(branch, supplier, '2026-02-01', [line(product, 6)]);
  assert.equal((await lookup(archive, supplier, [product], scope)).payload[0].unitPrice, 6);
});

test('rechaza consultas con identificadores inválidos o sin productos', async () => {
  assert.equal((await lookup(id(), 'incorrecto', [id()])).statusCode, 400);
  assert.equal((await lookup(id(), id(), [])).statusCode, 400);
  assert.equal((await lookup(id(), id(), Array.from({ length: 101 }, id))).statusCode, 400);
});
