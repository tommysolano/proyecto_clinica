/**
 * REPORTE DE COSTOS DE VENTA (nov-2026, pedido de la contadora; réplica del de Contífico).
 *
 * Mes + categoría → por producto: cantidad, ventas sin IVA, costo HISTÓRICO y margen.
 *  - Venta del sistema: el costo es la salida de kardex (FIFO) de esa venta.
 *  - Venta importada de Contífico (sin salida propia): el costo promedio que Contífico usó ese día.
 *  - Las anuladas y los productos de otra categoría no entran.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const H = require('./_integrationHelpers');

const sale = require('../controllers/saleController');
const purchase = require('../controllers/purchaseInvoiceController');
const Sale = require('../models/Sale');
const InventoryMovement = require('../models/InventoryMovement');
const InventoryCategory = require('../models/InventoryCategory');
const { buildCostosVenta } = require('../services/costosVentaReport');

test.before(async () => { await H.startDb(); });
test.after(async () => { await H.stopDb(); });
test.beforeEach(async () => { await H.resetDb(); });

const ok = (r, code = 200) => { assert.equal(r.statusCode, code, JSON.stringify(r.payload)); return r.payload; };
const diaEc = (d) => new Date(d).toLocaleDateString('en-CA', { timeZone: 'America/Guayaquil' });

test('costo por categoría: kardex en ventas propias, promedio de Contífico en importadas', async () => {
  const { clinicId, userId } = await H.seedClinic();
  // Con las mismas cuentas que la categoría por defecto de los tests (la compra las exige).
  const base = await H.makeProduct(clinicId, { code: 'BASE' });
  const def = await InventoryCategory.findById(base.inventoryCategory).lean();
  const cuentas = { assetAccount: def.assetAccount, expenseAccount: def.expenseAccount, incomeAccount: def.incomeAccount };
  const gotas = await InventoryCategory.create({ clinic: clinicId, code: 'GOT', name: 'GOTAS - HOMEOPATICAS', kind: 'INVENTARIO', ...cuentas });
  const otra = await InventoryCategory.create({ clinic: clinicId, code: 'TAB', name: 'TABLETAS', kind: 'INVENTARIO', ...cuentas });
  const acido = await H.makeProduct(clinicId, { code: 'PTACURI01', name: 'ACIDO URICO', salePrice: 15, stock: 0, inventoryCategory: gotas._id, taxCategory: 'IVA_0' });
  const arnica = await H.makeProduct(clinicId, { code: 'PTARN01', name: 'ARNICA', salePrice: 15, stock: 0, inventoryCategory: gotas._id, taxCategory: 'IVA_0' });
  const tableta = await H.makeProduct(clinicId, { code: 'TAB01', name: 'TABLETA', salePrice: 10, stock: 0, inventoryCategory: otra._id });
  const sup = await H.makeSupplier(clinicId);

  // Compra 10 @ 8 de ÁCIDO ÚRICO y 5 tabletas: capas FIFO con costo.
  ok(await H.runController(purchase.create, H.mockReq(clinicId, userId, {
    supplier: sup._id, fechaEmision: H.docDate(), serie: '001-001-000000901',
    items: [
      { warehouse: (await H.defaultWarehouse(clinicId))._id, description: 'Acido', product: acido._id, quantity: 10, unitPrice: 8, ivaRate: 0, subtotal: 80 },
      { warehouse: (await H.defaultWarehouse(clinicId))._id, description: 'Tableta', product: tableta._id, quantity: 5, unitPrice: 3, ivaRate: 0, subtotal: 15 },
    ],
  })), 201);

  // Venta del sistema: 3 ácido @ 15 + 1 tableta (otra categoría).
  ok(await H.runController(sale.createSale, H.mockReq(clinicId, userId, {
    items: [{ product: acido._id, quantity: 3, unitPrice: 15 }, { product: tableta._id, quantity: 1, unitPrice: 10 }],
    paymentMethod: 'efectivo', date: H.docDate(),
  })), 201);

  // Venta importada de Contífico (sin salida propia) de 2 árnicas, y la salida de Contífico de
  // ese día con su costo promedio 7.80.
  const hoy = H.docDate();
  await Sale.create({
    clinic: clinicId, saleNumber: '001-002-000000100', status: 'completada', createdAt: hoy, total: 30, subtotal: 30, taxAmount: 0, paymentMethod: 'efectivo',
    items: [{ product: arnica._id, productCode: 'PTARN01', productName: 'ARNICA', quantity: 2, unitPrice: 15, taxBase: 30, taxAmount: 0, lineTotal: 30, subtotal: 30, taxCategory: 'IVA_0', taxRate: 0 }],
  });
  await InventoryMovement.create({
    clinic: clinicId, product: arnica._id, type: 'salida', quantity: 2, unitCost: 7.8, totalCost: 15.6,
    movementDate: new Date(`${diaEc(hoy)}T00:00:00.000Z`), sourceModel: 'ContificoRecord', reason: 'TARJETA DE CREDITO',
  });
  // Una anulada no cuenta.
  await Sale.create({
    clinic: clinicId, saleNumber: '001-002-000000101', status: 'anulada', createdAt: hoy, total: 150, subtotal: 150, taxAmount: 0, paymentMethod: 'efectivo',
    items: [{ product: arnica._id, productCode: 'PTARN01', productName: 'ARNICA', quantity: 10, unitPrice: 15, taxBase: 150, subtotal: 150 }],
  });

  const [y, m] = diaEc(hoy).split('-');
  const d = await buildCostosVenta([String(clinicId)], { month: m, year: y, category: String(gotas._id) });

  assert.deepEqual(d.productos.map((p) => p.codigo), ['PTACURI01', 'PTARN01'], 'solo los de la categoría');
  const a = d.productos.find((p) => p.codigo === 'PTACURI01');
  assert.equal(a.cantidad, 3);
  assert.equal(a.ventas, 45);
  assert.equal(a.costo, 24, 'costo del kardex: 3 × 8');
  assert.equal(a.margen, 21);
  assert.equal(a.pctCosto, 53.33);
  assert.equal(a.pvpPromedio, 15);
  assert.equal(a.costoPromedio, 8);
  assert.equal(a.estimado, false);

  const b = d.productos.find((p) => p.codigo === 'PTARN01');
  assert.equal(b.cantidad, 2, 'la anulada no suma');
  assert.equal(b.ventas, 30);
  assert.equal(b.costo, 15.6, 'promedio de Contífico de ese día: 2 × 7.80');
  assert.equal(b.estimado, false);

  assert.deepEqual(d.totales, { cantidad: 5, ventas: 75, costo: 39.6, margen: 35.4, pctCosto: 52.8 });

  // Sin categoría: todas, agrupadas con subtotal por categoría.
  const todas = await buildCostosVenta([String(clinicId)], { month: m, year: y });
  assert.deepEqual(todas.categorias.map((c) => c.categoria).sort(), ['GOTAS - HOMEOPATICAS', 'TABLETAS']);
  assert.equal(todas.categorias.find((c) => c.categoria === 'TABLETAS').totales.costo, 3);
});

test('sin mes ni fechas: pide el período', async () => {
  await assert.rejects(() => buildCostosVenta([String(new H.mongoose.Types.ObjectId())], {}), /mes/);
});
