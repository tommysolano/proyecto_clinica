import test from 'node:test';
import assert from 'node:assert/strict';
import { applyPurchasePrices, withPurchasePrice, withPurchaseWarehouse, withPurchaseInventoryDefaults } from '../src/utils/purchaseInvoiceDefaults.js';

const item = (extra = {}) => ({ _uid: 'row1', product: 'product1', lineType: 'INVENTARIO', quantity: 2, unitPrice: 3, _fallbackPrice: 3, ...extra });

test('el precio sugerido conserva precisión y recalcula el descuento porcentual', () => {
  const result = applyPurchasePrices([item({ _descPct: 10 })], [{ product: 'product1', unitPrice: 4.1234 }], [['row1', 'product1']]);
  assert.equal(result[0].unitPrice, 4.1234);
  assert.equal(result[0].discount, 0.82);
  assert.equal(withPurchasePrice(result[0], 0).discount, 0);
});

test('una respuesta tardía respeta precios manuales, facturas cargadas y productos cambiados', () => {
  const manual = item({ _priceProtected: true, unitPrice: 8 });
  const changed = item({ _uid: 'row2', product: 'other', unitPrice: 12 });
  const addedLater = item({ _uid: 'row3', unitPrice: 13 });
  const rows = [manual, changed, addedLater];
  assert.deepEqual(applyPurchasePrices(rows, [{ product: 'product1', unitPrice: 4 }], [['row1', 'product1'], ['row2', 'product1']]), rows);
});

test('sin historial usa el respaldo del producto y un precio histórico cero sí se aplica', () => {
  assert.equal(applyPurchasePrices([item({ unitPrice: 99 })], [], [['row1', 'product1']])[0].unitPrice, 3);
  assert.equal(applyPurchasePrices([item()], [{ product: 'product1', unitPrice: 0 }], [['row1', 'product1']])[0].unitPrice, 0);
});

test('al aplicar bodega propone su centro solo en líneas sin un centro elegido', () => {
  assert.equal(withPurchaseWarehouse(item(), 'warehouse', 'default-center').costCenter, 'default-center');
  const result = withPurchaseWarehouse(item({ costCenter: 'chosen-center' }), 'warehouse', 'default-center');
  assert.equal(result.warehouse, 'warehouse');
  assert.equal(result.costCenter, 'chosen-center');
});

test('los valores masivos afectan solo inventario y sirven para productos nuevos, incluido IVA cero', () => {
  const warehouses = [{ _id: 'wh', costCenter: { _id: 'cc' } }];
  const defaults = { warehouse: 'wh', ivaRate: 0 };
  const rows = [item({ ivaRate: 15 }), item({ _uid: 'row2', ivaRate: 5 }), item({ lineType: 'GASTO', ivaRate: 15 }), item({ lineType: 'ACTIVO_FIJO', ivaRate: 5 })];
  const result = rows.map((row) => withPurchaseInventoryDefaults(row, defaults, warehouses));
  assert.deepEqual(result.slice(0, 2).map((row) => [row.warehouse, row.ivaRate, row.costCenter]), [['wh', 0, 'cc'], ['wh', 0, 'cc']]);
  assert.deepEqual(result.slice(2), rows.slice(2));
  assert.equal(withPurchaseInventoryDefaults(item(), defaults, warehouses).ivaRate, 0);
  // Aplicar solo IVA conserva una bodega elegida individualmente.
  assert.equal(withPurchaseInventoryDefaults(item({ warehouse: 'other' }), { ivaRate: 5 }, warehouses).warehouse, 'other');
});
