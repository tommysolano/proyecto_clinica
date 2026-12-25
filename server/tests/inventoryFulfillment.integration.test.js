const test = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const H = require('./_integrationHelpers');
const kardex = require('../utils/kardex');
const purchase = require('../controllers/purchaseInvoiceController');
const sales = require('../controllers/saleController');
const patients = require('../controllers/patientController');
const balances = require('../controllers/patientBalancesController');
const Product = require('../models/Product');
const PatientItem = require('../models/PatientItem');
const InventoryLayer = require('../models/InventoryLayer');
const InventoryMovement = require('../models/InventoryMovement');
const Patient = require('../models/Patient');
const PatientCredit = require('../models/PatientCredit');
const JournalEntry = require('../models/JournalEntry');

test.before(H.startDb);
test.after(H.stopDb);
test.beforeEach(H.resetDb);
// «Entregar» saca de la bodega del punto de emisión de quien entrega (14-12-2026).
// Se crea después de las ventas: con punto, cobrar exige caja abierta.
const conPunto = (s) => require('../models/PuntoEmision').create({ clinic: s.clinicId, establecimiento: '001', codigo: '009',
  usuario: s.userId, activo: true, bodega: s.warehouse._id });
const ok = (r) => { assert.ok(r.statusCode < 400, JSON.stringify(r.payload)); return r.payload; };
async function setup() {
  const { clinicId, userId } = await H.seedClinic();
  const warehouse = await H.defaultWarehouse(clinicId);
  const product = await H.makeProduct(clinicId, { stock: 0, price: 10, taxRate: 0, taxCategory: 'IVA_0' });
  const supplier = await H.makeSupplier(clinicId);
  const patient = await Patient.create({ clinic: clinicId, firstName: 'Paciente', lastName: 'Prueba' });
  const run = (controller, body = {}, extra = {}) => H.runController(controller, H.mockReq(clinicId, userId, body, extra));
  const buy = (quantity = 10) => run(purchase.create, { supplier: supplier._id, fechaEmision: H.docDate(),
    items: [{ lineType: 'INVENTARIO', product: product._id, warehouse: warehouse._id, description: 'Insumo', quantity, unitPrice: 2, ivaRate: 0 }] });
  const sell = (quantity, delivery = 'llevado') => run(sales.createSale, { patient: patient._id, warehouse: warehouse._id,
    paymentMethod: 'efectivo', items: [{ product: product._id, quantity, delivery }] });
  return { clinicId, userId, warehouse, product, patient, run, buy, sell };
}

test('editar una compra consumida ajusta solo la diferencia, conserva consumos y permite anular la venta después', async () => {
  const s = await setup(); const invoice = ok(await s.buy()); ok(await s.sell(3));
  const extra = { params: { id: String(invoice._id) } };
  ok(await s.run(purchase.update, { notes: 'Corrección sin movimiento físico' }, extra));
  assert.equal((await Product.findById(s.product._id)).stock, 7);
  assert.equal(await InventoryLayer.countDocuments({ sourceRef: invoice._id }), 1);
  const items = invoice.items.map((i) => ({ ...i.toObject(), quantity: 12 }));
  ok(await s.run(purchase.update, { items }, extra));
  assert.equal((await Product.findById(s.product._id)).stock, 9);
  const movementCount = await InventoryMovement.countDocuments({ sourceRef: invoice._id });
  ok(await s.run(purchase.update, { items }, extra));
  assert.equal((await Product.findById(s.product._id)).stock, 9);
  assert.equal(await InventoryMovement.countDocuments({ sourceRef: invoice._id }), movementCount);
  const cancel = await s.run(purchase.void, {}, extra);
  assert.equal(cancel.statusCode, 409);
  const sale = await require('../models/Sale').findOne({ clinic: s.clinicId });
  ok(await s.run(sales.cancelSale, {}, { params: { id: String(sale._id) } }));
  assert.equal((await Product.findById(s.product._id)).stock, 12);
  assert.ok((await H.assertLedgerBalanced(s.clinicId)).balanced);
});

test('corregir costo y cantidad por debajo del consumo conserva el faltante, el valor y la reversibilidad', async () => {
  const s = await setup(); const invoice = ok(await s.buy()); const sale = ok(await s.sell(3));
  const extra = { params: { id: String(invoice._id) } };
  const items = invoice.items.map((i) => ({ ...i.toObject(), quantity: 2, unitPrice: 5 }));
  ok(await s.run(purchase.update, { items }, extra));
  let stock = await kardex.currentStock({ clinicId: s.clinicId, product: s.product._id, warehouse: s.warehouse._id });
  assert.equal(stock.qty, -1);
  assert.equal(stock.value, 4); // compra corregida 10 menos costo histórico vendido 6
  ok(await s.run(purchase.update, { items }, extra));
  assert.equal((await Product.findById(s.product._id)).stock, -1);
  ok(await s.run(sales.cancelSale, {}, { params: { id: String(sale._id) } }));
  stock = await kardex.currentStock({ clinicId: s.clinicId, product: s.product._id, warehouse: s.warehouse._id });
  assert.equal(stock.qty, 2); assert.equal(stock.value, 10);
  assert.ok((await H.assertLedgerBalanced(s.clinicId)).balanced);
});

test('corregir una compra trasladada no repone lo que ya está en la otra bodega', async () => {
  const s = await setup(); const invoice = ok(await s.buy());
  const other = await require('../models/Warehouse').create({ clinic: s.clinicId, code: 'OTRA', name: 'Otra' });
  ok(await s.run(require('../controllers/inventoryAdvancedController').transferStock, {
    product: s.product._id, fromWarehouse: s.warehouse._id, toWarehouse: other._id, quantity: 4,
  }));
  ok(await s.run(purchase.update, { items: invoice.items.map((i) => ({ ...i.toObject(), quantity: 12 })) },
    { params: { id: String(invoice._id) } }));
  assert.equal((await kardex.currentStock({ clinicId: s.clinicId, product: s.product._id, warehouse: s.warehouse._id })).qty, 8);
  assert.equal((await kardex.currentStock({ clinicId: s.clinicId, product: s.product._id, warehouse: other._id })).qty, 4);
  assert.equal((await Product.findById(s.product._id)).stock, 12);
  assert.ok((await H.assertLedgerBalanced(s.clinicId)).balanced);
});

test('un faltante queda en negativo, la siguiente compra lo compensa y anular la venta restaura exactamente las capas', async () => {
  const s = await setup(); ok(await s.buy(2)); const sale = ok(await s.sell(5));
  assert.equal((await Product.findById(s.product._id)).stock, -3);
  const out = await InventoryMovement.findOne({ sourceModel: 'Sale', sourceRef: sale._id, type: 'salida' });
  assert.equal(out.layerConsumption.reduce((n, c) => n + c.qty, 0), 5);
  ok(await s.buy(10)); assert.equal((await Product.findById(s.product._id)).stock, 7);
  ok(await s.run(sales.cancelSale, {}, { params: { id: String(sale._id) } }));
  assert.equal((await Product.findById(s.product._id)).stock, 12);
  assert.ok((await H.assertLedgerBalanced(s.clinicId)).balanced);
});

test('tres precancelados no bloquean vender las diez existencias; la entrega posterior se registra una sola vez', async () => {
  const s = await setup(); ok(await s.buy()); ok(await s.sell(3, 'en_clinica'));
  assert.equal((await Product.findById(s.product._id)).stock, 10);
  const item = await PatientItem.findOne({ patient: s.patient._id });
  ok(await s.sell(10)); assert.equal((await Product.findById(s.product._id)).stock, 0);
  await conPunto(s);
  const body = { quantity: 2, operationId: 'entrega-uno' };
  const extra = { params: { id: String(s.patient._id), itemId: String(item._id) }, path: '/entregar' };
  // mockReq no incluye path; lo colocamos como lo entrega Express.
  const deliver = async () => { const req = H.mockReq(s.clinicId, s.userId, body, extra); req.path = '/entregar'; return H.runController(patients.applyPatientItem, req); };
  const result = ok(await deliver()); assert.ok(result.warnings.length);
  ok(await deliver());
  const saved = await PatientItem.findById(item._id);
  assert.equal(saved.remaining, 1); assert.equal(saved.uses.length, 1); assert.equal(saved.uses[0].action, 'entregar');
  assert.equal((await Product.findById(s.product._id)).stock, -2);
  assert.equal(await JournalEntry.countDocuments({ sourceModel: 'PatientItem', sourceRef: item._id }), 1);
  assert.ok((await H.assertLedgerBalanced(s.clinicId)).balanced);
});

test('el stock de empresa suma las sucursales y no crea aperturas al agotarse una de ellas', async () => {
  const s = await setup(); const other = new mongoose.Types.ObjectId();
  await kardex.receiveStock({ clinicId: s.clinicId, product: s.product._id, quantity: 4, unitCost: 2 });
  await kardex.receiveStock({ clinicId: other, product: s.product._id, quantity: 6, unitCost: 2 });
  await kardex.issueStock({ clinicId: s.clinicId, product: s.product._id, quantity: 4 });
  assert.equal((await Product.findById(s.product._id)).stock, 6);
  await require('../utils/inventoryStock').ensureOpeningStock(s.product._id);
  assert.equal(await InventoryLayer.countDocuments({ sourceModel: 'Opening' }), 0);
});

test('la salida de venta guarda el saldo de su bodega aunque haya existencias en otra', async () => {
  const s = await setup();
  ok(await s.buy(10));
  const other = await require('../models/Warehouse').create({ clinic: s.clinicId, code: 'OTRA', name: 'Otra' });
  await kardex.receiveStock({ clinicId: s.clinicId, product: s.product._id, warehouse: other._id,
    quantity: 5, unitCost: 2 });
  const sale = ok(await s.sell(2));
  const movement = await InventoryMovement.findOne({ sourceModel: 'Sale', sourceRef: sale._id, type: 'salida' });
  assert.equal((await kardex.currentStock({ clinicId: s.clinicId, product: s.product._id, warehouse: s.warehouse._id })).qty, 8);
  assert.equal((await Product.findById(s.product._id)).stock, 13);
  assert.equal(movement.balanceAfter, 8);
});

test('la consulta separa dinero y productos, pagina y excluye registros de otra empresa', async () => {
  const s = await setup(); ok(await s.sell(3, 'en_clinica'));
  await PatientCredit.create({ clinic: s.clinicId, patient: s.patient._id, amount: 30, type: 'ANTICIPO' });
  await PatientCredit.create({ clinic: new mongoose.Types.ObjectId(), patient: new mongoose.Types.ObjectId(), amount: 999, type: 'ANTICIPO' });
  const money = ok(await s.run(balances.list, {}, { query: { type: 'money', limit: '1' } }));
  assert.equal(money.total, 1); assert.equal(money.totalRemaining, 30);
  const items = ok(await s.run(balances.list, {}, { query: { type: 'items' } }));
  assert.equal(items.total, 1); assert.equal(items.rows[0].remaining, 3);
  const forbidden = await s.run(balances.list, {}, { query: { clinic: String(new mongoose.Types.ObjectId()) } });
  assert.equal(forbidden.statusCode, 403);
});

test('reconciliar solo corrige el resumen desde las capas, sin cambiar existencias ni asignar bodegas', async () => {
  const s = await setup(); ok(await s.buy());
  const consistency = require('../controllers/inventoryConsistencyController');
  await Product.updateOne({ _id: s.product._id }, { stock: 99 });
  const before = await InventoryLayer.find().lean();
  const rows = ok(await s.run(consistency.list)).rows;
  assert.equal(rows[0].shown, 99); assert.equal(rows[0].ledger, 10);
  ok(await s.run(consistency.recalculate, { products: [String(s.product._id)] }));
  assert.equal((await Product.findById(s.product._id)).stock, 10);
  assert.deepEqual(await InventoryLayer.find().lean(), before);
});

test('ajustar a cero registra la diferencia negativa y conserva intacta la otra bodega', async () => {
  const s = await setup(); ok(await s.buy(10));
  const otherWarehouse = await require('../models/Warehouse').create({ clinic: s.clinicId, code: 'OTRA', name: 'Otra' });
  await kardex.receiveStock({ clinicId: s.clinicId, product: s.product._id, warehouse: otherWarehouse._id, quantity: 5, unitCost: 2 });
  const movement = ok(await s.run(require('../controllers/productController').createMovement, { product: s.product._id,
    warehouse: s.warehouse._id, type: 'ajuste', quantity: 0, reason: 'Conteo físico' }));
  assert.equal(movement.quantity, -10);
  assert.equal((await kardex.currentStock({ clinicId: s.clinicId, product: s.product._id, warehouse: otherWarehouse._id })).qty, 5);
  assert.equal((await Product.findById(s.product._id)).stock, 5);
});

test('entregar un producto no consume los insumos vinculados de su aplicación', async () => {
  const s = await setup(); ok(await s.buy());
  const linked = await H.makeProduct(s.clinicId, { stock: 4 });
  await Product.updateOne({ _id: s.product._id }, { linkedItems: [{ product: linked._id, quantity: 1 }] });
  ok(await s.sell(1, 'en_clinica')); await conPunto(s);
  const item = await PatientItem.findOne({ patient: s.patient._id });
  const req = H.mockReq(s.clinicId, s.userId, { quantity: 1, operationId: 'solo-entrega' },
    { params: { id: String(s.patient._id), itemId: String(item._id) } }); req.path = '/entregar';
  ok(await H.runController(patients.applyPatientItem, req));
  assert.equal((await Product.findById(linked._id)).stock, 4);
  assert.equal((await Product.findById(s.product._id)).stock, 9);
});

test('dos entregas simultáneas no gastan más unidades que las pendientes', async () => {
  const s = await setup(); ok(await s.buy()); ok(await s.sell(3, 'en_clinica')); await conPunto(s);
  const item = await PatientItem.findOne({ patient: s.patient._id });
  const results = await Promise.all(['primera', 'segunda'].map((operationId) => {
    const req = H.mockReq(s.clinicId, s.userId, { quantity: 2, operationId },
      { params: { id: String(s.patient._id), itemId: String(item._id) } }); req.path = '/entregar';
    return H.runController(patients.applyPatientItem, req);
  }));
  assert.deepEqual(results.map((r) => r.statusCode).sort(), [200, 400]);
  assert.equal((await PatientItem.findById(item._id)).remaining, 1);
  assert.equal((await Product.findById(s.product._id)).stock, 8);
  assert.equal(await JournalEntry.countDocuments({ sourceModel: 'PatientItem' }), 1);
});

test('servicios muestra por separado sesiones usadas, agendadas y libres, devolviendo las canceladas', async () => {
  const s = await setup();
  const Appointment = require('../models/Appointment');
  const appointments = await Appointment.create(['asistida', 'pendiente', 'cancelada'].map((status) => ({
    clinic: s.clinicId, patient: s.patient._id, date: H.docDate(), startTime: '10:00', status,
  })));
  await require('../models/PrepaidService').create({ clinic: s.clinicId, patient: s.patient._id,
    product: s.product._id, productName: 'Terapia prepagada', sale: new mongoose.Types.ObjectId(), quantity: 3,
    uses: appointments.map((a) => ({ appointment: a._id, clinic: s.clinicId })),
  });
  const data = ok(await s.run(balances.list, {}, { query: { type: 'services' } }));
  assert.equal(data.total, 1); assert.equal(data.rows[0].used, 1); assert.equal(data.rows[0].scheduled, 1);
  assert.equal(data.rows[0].remaining, 1);
});

test('Excel exporta todos los resultados filtrados de la misma consulta', async () => {
  const s = await setup(); ok(await s.sell(3, 'en_clinica'));
  const express = require('express'); const app = express();
  app.get('/balances', (req, res) => { req.clinicId = s.clinicId; req.role = 'contabilidad'; req.user = {}; return balances.list(req, res); });
  const server = app.listen(0, '127.0.0.1');
  try {
    await new Promise((resolve) => server.once('listening', resolve));
    const response = await fetch(`http://127.0.0.1:${server.address().port}/balances?type=items&format=xlsx&search=PRUEBA`);
    assert.equal(response.status, 200); assert.match(response.headers.get('content-type'), /spreadsheetml/);
    const wb = new (require('exceljs').Workbook)(); await wb.xlsx.load(Buffer.from(await response.arrayBuffer()));
    assert.equal(wb.worksheets[0].rowCount, 2); assert.equal(wb.worksheets[0].getCell('G2').value, 3);
  } finally { await new Promise((resolve) => server.close(resolve)); }
});

test('rutas conceden consulta a contabilidad y asistente, y restringen las entregas a caja o administración', () => {
  const router = require('../routes/patients');
  const guard = (path, method, role, isSuperAdmin = false) => {
    let allowed = false;
    const route = router.stack.find((layer) => layer.route?.path === path && layer.route.methods[method]);
    route.route.stack[0].handle({ role, user: { isSuperAdmin } }, { status() { return this; }, json() {} }, () => { allowed = true; });
    return allowed;
  };
  for (const role of ['admin', 'contabilidad', 'asistente_contable', 'cajero']) assert.equal(guard('/balances', 'get', role), true);
  assert.equal(guard('/balances', 'get', 'doctor'), false);
  assert.equal(guard('/:id/items/:itemId/entregar', 'post', 'asistente_contable'), false);
  assert.equal(guard('/:id/items/:itemId/entregar', 'post', 'enfermero'), false);
  assert.equal(guard('/:id/items/:itemId/entregar', 'post', 'cajero'), true);
  assert.equal(guard('/:id/items/:itemId/entregar', 'post', 'doctor', true), true);
});

test('un saldo inicial sin capas se reconoce una sola vez al registrar un movimiento manual', async () => {
  const s = await setup(); await Product.updateOne({ _id: s.product._id }, { stock: 10 });
  ok(await s.run(require('../controllers/productController').createMovement, { product: s.product._id,
    type: 'entrada', quantity: 2, reason: 'Ingreso adicional' }));
  assert.equal((await Product.findById(s.product._id)).stock, 12);
  assert.equal(await InventoryLayer.countDocuments({ sourceModel: 'Opening' }), 1);
});

test('la venta usa la bodega de su punto de caja cuando el formulario no envía otra', async () => {
  const s = await setup(); ok(await s.buy());
  const point = await require('../models/PuntoEmision').create({ clinic: s.clinicId, usuario: s.userId,
    establecimiento: '001', codigo: '001', bodega: s.warehouse._id });
  await require('../models/CashClosing').create({ clinic: s.clinicId, date: H.docDate(), status: 'ABIERTA',
    openedBy: s.userId, puntoEmision: point._id });
  const sale = ok(await s.run(sales.createSale, { patient: s.patient._id, paymentMethod: 'efectivo',
    items: [{ product: s.product._id, quantity: 2 }] }));
  assert.equal(String(sale.warehouse), String(s.warehouse._id));
  const movement = await InventoryMovement.findOne({ sourceModel: 'Sale', sourceRef: sale._id, type: 'salida' });
  assert.equal(String(movement.warehouse), String(s.warehouse._id));
  assert.equal((await Product.findById(s.product._id)).stock, 8);
});
