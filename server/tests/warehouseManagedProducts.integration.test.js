const test = require('node:test');
const assert = require('node:assert/strict');
const { Writable } = require('node:stream');
const ExcelJS = require('exceljs');
const H = require('./_integrationHelpers');
const ctrl = require('../controllers/inventoryAdvancedController');
const Warehouse = require('../models/Warehouse');
const Product = require('../models/Product');
const Clinic = require('../models/Clinic');
const InventoryCategory = require('../models/InventoryCategory');
const InventoryLayer = require('../models/InventoryLayer');
const PhysicalCount = require('../models/PhysicalCount');
const InventoryMovement = require('../models/InventoryMovement');
const kardex = require('../utils/kardex');
const { invalidateCompanyCache } = require('../utils/companies');

test.before(H.startDb);
test.after(async () => { await H.stopDb(); invalidateCompanyCache(); });
test.beforeEach(async () => { await H.resetDb(); invalidateCompanyCache(); });
const ok = (r) => { assert.ok(r.statusCode < 400, JSON.stringify(r.payload)); return r.payload; };

async function setup() {
  const { clinicId, userId } = await H.seedClinic();
  const sister = new H.mongoose.Types.ObjectId();
  const foreign = new H.mongoose.Types.ObjectId();
  const company = new H.mongoose.Types.ObjectId();
  await Clinic.collection.insertMany([{ _id: clinicId, name: 'Central', company },
    { _id: sister, name: 'Sucursal', company }, { _id: foreign, name: 'Ajena', company: new H.mongoose.Types.ObjectId() }]);
  const a = await Warehouse.create({ clinic: clinicId, code: 'A', name: 'Bodega A' });
  const b = await Warehouse.create({ clinic: clinicId, code: 'B', name: 'Bodega B' });
  const categories = await InventoryCategory.create([
    { clinic: clinicId, code: 'C1', name: 'Categoría 1', kind: 'INVENTARIO' },
    { clinic: clinicId, code: 'C2', name: 'Categoría 2', kind: 'INVENTARIO' },
  ]);
  const products = [];
  for (let i = 0; i < 4; i++) products.push(await H.makeProduct(clinicId, {
    code: `P${i + 1}`, name: `Producto ${i + 1}`, inventoryCategory: categories[i % 2]._id,
  }));
  for (const [i, quantity] of [10, 7, 4, 3].entries()) await kardex.receiveStock({
    clinicId, product: products[i]._id, warehouse: a._id, quantity, unitCost: 2, date: H.docDate(), userId,
  });
  await kardex.receiveStock({ clinicId, product: products[2]._id, warehouse: b._id, quantity: 5, unitCost: 2, userId });
  const req = (body = {}, id = a._id) => H.mockReq(clinicId, userId, body, { params: { id: String(id) } });
  const configure = (selection) => H.runController(ctrl.updateWarehouse, req({ managedProducts: selection }));
  const start = (category = null) => H.runController(ctrl.startCount, req({ warehouse: String(a._id), category, date: H.docDate().toISOString().slice(0, 10) }));
  const confirm = (count) => H.runController(ctrl.confirmCount, req({}, count._id));
  const stock = async (product, warehouse = a) => (await kardex.currentStock({ clinicId, product: product._id, warehouse: warehouse._id })).qty;
  return { clinicId, userId, sister, foreign, a, b, products, categories, req, configure, start, confirm, stock };
}

async function download(s, count) {
  const chunks = [];
  const res = new Writable({ write(chunk, encoding, cb) { chunks.push(Buffer.from(chunk)); cb(); } });
  res.setHeader = () => {};
  res.status = () => res;
  res.json = (payload) => { throw new Error(JSON.stringify(payload)); };
  const done = new Promise((resolve) => res.on('finish', resolve));
  await ctrl.downloadCountSheet(s.req({}, count._id), res);
  await done;
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load(Buffer.concat(chunks));
  return workbook;
}

const sheetCodes = (workbook, sheet = 'Toma fisica') => {
  const codes = [];
  workbook.getWorksheet(sheet).eachRow((row, index) => { if (index > 1) codes.push(row.getCell(1).value); });
  return codes;
};
async function upload(s, count, workbook) {
  const req = s.req({}, count._id);
  req.file = { buffer: Buffer.from(await workbook.xlsx.writeBuffer()) };
  return H.runController(ctrl.uploadCountSheet, req);
}
function fill(workbook, quantities = [8, 6]) {
  workbook.getWorksheet('Toma fisica').eachRow((row, index) => { if (index > 1) row.getCell(5).value = quantities[index - 2]; });
}

test('parametriza productos de la empresa sin modificar existencias y rechaza servicios o productos ajenos', async () => {
  const s = await setup();
  const sisterProduct = await H.makeProduct(s.sister, { code: 'SIS' });
  const selection = [s.products[0]._id, sisterProduct._id, s.products[0]._id].map(String);
  const saved = ok(await s.configure(selection));
  assert.equal(saved.managedProducts.length, 2);
  assert.equal(await s.stock(s.products[2]), 4);
  const service = await H.makeProduct(s.clinicId, { category: 'servicio' });
  const other = await H.makeProduct(s.foreign);
  const unlimited = await H.makeProduct(s.clinicId, { unlimited: true });
  const composite = await H.makeProduct(s.clinicId, { isComposite: true });
  for (const value of [[service._id], [other._id], [unlimited._id], [composite._id], ['incorrecto'], 'all']) {
    assert.equal((await s.configure(value)).statusCode, 400);
  }
  const catalog = ok(await H.runController(ctrl.warehouseProducts, s.req()));
  assert.ok(catalog.products.some((p) => String(p._id) === String(sisterProduct._id)));
  assert.ok(!catalog.products.some((p) => String(p._id) === String(other._id)));
  assert.ok(catalog.products.every((p) => p.stock === undefined && p.purchasePrice === undefined));
  assert.equal((ok(await s.configure(null))).managedProducts, null);
});

test('el Excel contiene solo habilitados; confirmar deja los demás en cero únicamente en esa bodega', async () => {
  const s = await setup();
  ok(await s.configure(s.products.slice(0, 2).map((p) => String(p._id))));
  const count = ok(await s.start());
  assert.deepEqual(count.selectionSummary, { toCount: 2, pending: 2, automaticZeros: 2, zerosWithStock: 2 });
  const wb = await download(s, count);
  assert.deepEqual(sheetCodes(wb), ['P1', 'P2']);
  assert.deepEqual(sheetCodes(wb, 'Productos a cero'), ['P3', 'P4']);
  fill(wb);
  const result = ok(await upload(s, count, wb));
  assert.equal(result.resumen.enCero, 2);
  assert.equal(await s.stock(s.products[2]), 4, 'cargar no mueve inventario');
  ok(await s.confirm(count));
  assert.deepEqual(await Promise.all(s.products.map((p) => s.stock(p))), [8, 6, 0, 0]);
  assert.equal(await s.stock(s.products[2], s.b), 5);
  assert.equal((await Product.findById(s.products[2]._id)).stock, 5);
  assert.ok((await H.assertLedgerBalanced(s.clinicId)).balanced);
  const movements = await InventoryMovement.countDocuments({ sourceModel: 'PhysicalCount', sourceRef: count._id });
  assert.equal((await s.confirm(count)).statusCode, 400);
  assert.equal(await InventoryMovement.countDocuments({ sourceModel: 'PhysicalCount', sourceRef: count._id }), movements);
});

test('por categoría conserva los habilitados de otras categorías y pone en cero todos los excluidos', async () => {
  const s = await setup();
  ok(await s.configure(s.products.slice(0, 2).map((p) => String(p._id))));
  const count = ok(await s.start(String(s.categories[0]._id)));
  const wb = await download(s, count);
  assert.deepEqual(sheetCodes(wb), ['P1']);
  fill(wb, [9]);
  ok(await upload(s, count, wb));
  ok(await s.confirm(count));
  assert.deepEqual(await Promise.all(s.products.map((p) => s.stock(p))), [9, 7, 0, 0]);
});

for (const invalid of ['blank', 'missing', 'negative', 'text', 'duplicate', 'unknown', 'excluded']) {
  test(`rechaza un Excel ${invalid} completo sin guardar cantidades parciales`, async () => {
    const s = await setup();
    ok(await s.configure(s.products.slice(0, 2).map((p) => String(p._id))));
    const count = ok(await s.start());
    const wb = await download(s, count);
    fill(wb);
    const ws = wb.getWorksheet('Toma fisica');
    if (invalid === 'blank') ws.getRow(3).getCell(5).value = null;
    if (invalid === 'missing') ws.spliceRows(3, 1);
    if (invalid === 'negative') ws.getRow(3).getCell(5).value = -1;
    if (invalid === 'text') ws.getRow(3).getCell(5).value = 'no contado';
    if (invalid === 'duplicate') ws.addRow(['P1', '', '', '', '', 99]);
    if (invalid === 'unknown') ws.addRow(['AJENO', '', '', '', '', 0]);
    if (invalid === 'excluded') ws.addRow(['P3', '', '', '', '', 0]);
    assert.equal((await upload(s, count, wb)).statusCode, 400);
    const fresh = await PhysicalCount.findById(count._id);
    assert.ok(fresh.items.filter((it) => !it.automaticZero).every((it) => !it.counted));
    assert.equal((await s.confirm(count)).statusCode, 400);
    assert.equal(await s.stock(s.products[0]), 10);
  });
}

test('no se puede cambiar un cero automático desde la edición de cantidades', async () => {
  const s = await setup();
  ok(await s.configure([String(s.products[0]._id)]));
  const count = ok(await s.start());
  const r = await H.runController(ctrl.updateCount, s.req({ items: [{ product: String(s.products[2]._id), countedQty: 4 }] }, count._id));
  assert.equal(r.statusCode, 400);
  assert.equal((await PhysicalCount.findById(count._id)).items.find((it) => String(it.product) === String(s.products[2]._id)).countedQty, 0);
});

test('cambiar la configuración conserva la selección de una toma ya iniciada', async () => {
  const s = await setup();
  ok(await s.configure([String(s.products[0]._id)]));
  const count = ok(await s.start());
  ok(await s.configure([String(s.products[1]._id)]));
  assert.deepEqual(sheetCodes(await download(s, count)), ['P1']);
  const next = ok(await s.start());
  assert.deepEqual(sheetCodes(await download(s, next)), ['P2']);
});

test('una selección vacía excluye todo; cero automático usa el saldo actual aunque haya movimientos posteriores', async () => {
  const s = await setup();
  ok(await s.configure([]));
  const count = ok(await s.start());
  assert.deepEqual(sheetCodes(await download(s, count)), []);
  await kardex.receiveStock({ clinicId: s.clinicId, product: s.products[2]._id, warehouse: s.a._id,
    quantity: 2, unitCost: 2, userId: s.userId });
  const confirmed = ok(await s.confirm(count));
  assert.equal(confirmed.items.find((it) => String(it.product) === String(s.products[2]._id)).quantityBeforeZero, 6);
  assert.deepEqual(await Promise.all(s.products.map((p) => s.stock(p))), [0, 0, 0, 0]);
  assert.equal(await s.stock(s.products[2], s.b), 5);
});

test('acepta cero explícito y coma decimal; un archivo incompleto posterior no reutiliza las cantidades anteriores', async () => {
  const s = await setup();
  ok(await s.configure(s.products.slice(0, 2).map((p) => String(p._id))));
  const count = ok(await s.start());
  const wb = await download(s, count);
  fill(wb, [0, '2,5']);
  ok(await upload(s, count, wb));
  wb.getWorksheet('Toma fisica').getRow(2).getCell(5).value = null;
  assert.equal((await upload(s, count, wb)).statusCode, 400);
  const saved = await PhysicalCount.findById(count._id);
  assert.equal(saved.items.find((it) => String(it.product) === String(s.products[0]._id)).countedQty, 0);
  ok(await s.confirm(count));
  assert.deepEqual(await Promise.all(s.products.map((p) => s.stock(p))), [0, 2.5, 0, 0]);
});

test('los excluidos inhabilitados y los saldos negativos también quedan en cero', async () => {
  const s = await setup();
  await Product.updateOne({ _id: s.products[2]._id }, { $set: { disabled: true } });
  await InventoryLayer.create({ clinic: s.clinicId, product: s.products[3]._id, warehouse: s.a._id,
    qtyInitial: -5, qtyRemaining: -5, unitCost: 2, date: H.docDate() });
  ok(await s.configure(s.products.slice(0, 2).map((p) => String(p._id))));
  const count = ok(await s.start());
  const wb = await download(s, count);
  assert.deepEqual(sheetCodes(wb), ['P1', 'P2']);
  fill(wb);
  ok(await upload(s, count, wb));
  ok(await s.confirm(count));
  assert.deepEqual(await Promise.all(s.products.map((p) => s.stock(p))), [8, 6, 0, 0]);
});
