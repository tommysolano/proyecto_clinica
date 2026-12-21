const test = require('node:test');
const assert = require('node:assert/strict');
const H = require('./_integrationHelpers');
const purchase = require('../controllers/purchaseInvoiceController');
const inventory = require('../controllers/inventoryAdvancedController');
const Warehouse = require('../models/Warehouse');
const PhysicalCount = require('../models/PhysicalCount');
const InventoryLayer = require('../models/InventoryLayer');
const InventoryMovement = require('../models/InventoryMovement');
const PurchaseInvoice = require('../models/PurchaseInvoice');
const JournalEntry = require('../models/JournalEntry');
const Product = require('../models/Product');
const kardex = require('../utils/kardex');
const history = require('../services/kardexService');

test.before(H.startDb);
test.after(H.stopDb);
test.beforeEach(H.resetDb);
const ok = (r) => { assert.ok(r.statusCode < 400, JSON.stringify(r.payload)); return r.payload; };
async function setup() {
  const { clinicId, userId } = await H.seedClinic({ date: H.docDate() });
  const A = await Warehouse.create({ clinic: clinicId, code: 'A', name: 'Principal' });
  const B = await Warehouse.create({ clinic: clinicId, code: 'B', name: 'Farmacia' });
  const product = await H.makeProduct(clinicId, { stock: 0 });
  const supplier = await H.makeSupplier(clinicId);
  const run = (ctrl, body = {}, params = {}, query = {}) => H.runController(ctrl, H.mockReq(clinicId, userId, body, { params, query }));
  const buy = (qty, warehouse) => run(purchase.create, { supplier: supplier._id, fechaEmision: H.docDate(), items: [{ lineType: 'INVENTARIO', product: product._id, warehouse, description: 'Insumo', quantity: qty, unitPrice: 5, ivaRate: 0 }] });
  const stock = (wh) => kardex.currentStock({ clinicId, product: product._id, warehouse: wh._id });
  return { clinicId, userId, A, B, product, run, buy, stock };
}

test('compra sin bodega se rechaza sin factura, asiento, capas ni existencias parciales', async () => {
  const s = await setup();
  const r = await s.buy(10);
  assert.equal(r.statusCode, 400);
  assert.match(r.payload.message, /bodega/);
  assert.equal(await PurchaseInvoice.countDocuments(), 0);
  assert.equal(await InventoryLayer.countDocuments(), 0);
  assert.equal(await JournalEntry.countDocuments({ sourceModel: 'PurchaseInvoice' }), 0);
  assert.equal((await Product.findById(s.product._id)).stock, 0);
});

test('compra, traslado, conteo y movimientos posteriores mantienen un solo saldo por bodega', async () => {
  const s = await setup();
  ok(await s.buy(10, s.A._id));
  assert.equal((await s.stock(s.A)).qty, 10);
  assert.equal((await s.stock(s.B)).qty, 0);
  ok(await s.run(inventory.transferStock, { product: s.product._id, fromWarehouse: s.A._id, toWarehouse: s.B._id, quantity: 4 }));
  const count = ok(await s.run(inventory.startCount, { warehouse: s.A._id }));
  ok(await s.run(inventory.updateCount, { items: [{ product: s.product._id, countedQty: 5 }] }, { id: count._id }));
  // Después de contar 5, entran 3 y se traslada 1 (la bodega pasa a 8). Al aprobar, la bodega
  // queda en lo CONTADO (dic-2026, pedido del usuario): 5, no 5 + 3 − 1.
  ok(await s.buy(3, s.A._id));
  const purchaseMovements = await InventoryMovement.find({ sourceModel: 'PurchaseInvoice' }).sort({ createdAt: 1 });
  assert.deepEqual(purchaseMovements.map((m) => m.balanceAfter), [10, 9], 'las compras guardan el saldo de su bodega, no el global');
  ok(await s.run(inventory.transferStock, { product: s.product._id, fromWarehouse: s.A._id, toWarehouse: s.B._id, quantity: 1 }));
  ok(await s.run(inventory.confirmCount, {}, { id: count._id }));
  assert.equal((await s.stock(s.A)).qty, 5);
  assert.equal((await s.stock(s.B)).qty, 5);
  assert.equal((await Product.findById(s.product._id)).stock, 10);
  const view = ok(await s.run(inventory.warehouseStock));
  assert.equal(view.find((r) => String(r.product._id) === String(s.product._id)).totalQty, 10);
  assert.equal((await history.buildKardex(s.clinicId, { product: s.product._id, warehouse: s.A._id })).saldoFinal.qty, 5);
  ok(await s.run(inventory.transferStock, { product: s.product._id, fromWarehouse: s.B._id, toWarehouse: s.A._id, quantity: 2 }));
  assert.equal((await s.stock(s.A)).qty, 7);
  assert.equal((await s.stock(s.B)).qty, 3);
  const saved = await PhysicalCount.findById(count._id);
  assert.equal(saved.items.find((i) => String(i.product) === String(s.product._id)).countedQty, 5, 'el conteo es evidencia histórica, no otra existencia actual');
  assert.equal(await InventoryMovement.countDocuments({ sourceModel: 'PhysicalCount', sourceRef: count._id }), 1);
  assert.equal((await s.run(inventory.confirmCount, {}, { id: count._id })).statusCode, 400);
});

test('un producto marcado sin contar nunca ajusta el inventario aunque conserve una cantidad digitada', async () => {
  const s = await setup();
  ok(await s.buy(10, s.A._id));
  const count = ok(await s.run(inventory.startCount, { warehouse: s.A._id }));
  ok(await s.run(inventory.updateCount, { items: [{ product: s.product._id, countedQty: 0, counted: false }] }, { id: count._id }));
  ok(await s.run(inventory.confirmCount, {}, { id: count._id }));
  assert.equal((await s.stock(s.A)).qty, 10);
  assert.equal(await InventoryMovement.countDocuments({ sourceModel: 'PhysicalCount' }), 0);
});

test('no acepta conteos negativos o no numéricos', async () => {
  const s = await setup();
  const count = ok(await s.run(inventory.startCount, { warehouse: s.A._id }));
  for (const countedQty of [-1, 'abc']) {
    const r = await s.run(inventory.updateCount, { items: [{ product: s.product._id, countedQty }] }, { id: count._id });
    assert.equal(r.statusCode, 400);
  }
});
