const test = require('node:test');
const assert = require('node:assert/strict');
const H = require('./_integrationHelpers');
const Product = require('../models/Product');
const PurchaseInvoice = require('../models/PurchaseInvoice');
const Clinic = require('../models/Clinic');
const Company = require('../models/Company');
const products = require('../controllers/productController');
const { refreshCompanyCache, invalidateCompanyCache } = require('../utils/companies');

test.before(H.startDb);
test.after(async () => { await H.stopDb(); invalidateCompanyCache(); });
test.beforeEach(async () => { await H.resetDb(); invalidateCompanyCache(); });
const id = () => new H.mongoose.Types.ObjectId();
const item = (product, unitPrice, extra = {}) => ({ product: product._id, description: product.name, quantity: 1, unitPrice, subtotal: unitPrice, ...extra });
const purchase = (clinic, createdAt, items, extra = {}) => PurchaseInvoice.create({
  clinic, supplier: id(), fechaEmision: new Date(createdAt), createdAt: new Date(createdAt), items, ...extra,
});
const list = (clinic, query = {}) => H.runController(products.getProducts,
  H.mockReq(clinic, id(), {}, { query: { includeLastPurchasePrice: 'true', ...query } }));
const product = (clinic, name, extra = {}) => Product.create({ clinic, name, code: name, category: 'insumo', salePrice: 10, purchasePrice: 999, ...extra });

test('productos y servicios muestran el último precio ingresado, incluso de una factura atrasada y otro proveedor', async () => {
  const clinic = id();
  const physical = await product(clinic, 'Producto');
  const service = await product(clinic, 'Servicio', { category: 'servicio', unlimited: true });
  const withoutPurchases = await product(clinic, 'Sin compras');
  await purchase(clinic, '2026-01-01', [item(physical, 3), item(service, 7)]);
  await purchase(clinic, '2026-02-01', [item(physical, 4), item(physical, 4.1234), item(service, 0)], { fechaEmision: new Date('2025-12-01') });
  const result = await list(clinic);
  assert.equal(result.statusCode, 200, JSON.stringify(result.payload));
  const prices = new Map(result.payload.map((p) => [String(p._id), p.lastPurchasePrice]));
  assert.equal(prices.get(String(physical._id)), 4.1234);
  assert.equal(prices.get(String(service._id)), 0, 'el precio cero es distinto de no tener compras');
  assert.equal(prices.get(String(withoutPurchases._id)), null, 'no usa el costo manual o importado como última compra');
  assert.equal((await Product.findById(physical._id)).purchasePrice, 999, 'consultar no cambia el catálogo');
  const plain = await list(clinic, { includeLastPurchasePrice: undefined });
  assert.equal(Object.hasOwn(plain.payload[0], 'lastPurchasePrice'), false, 'otros selectores no consultan el historial');
});

test('solo director general, contabilidad, asistente contable y super admin reciben costos', async () => {
  const clinic = id(), p = await product(clinic, 'Privado', { averageCost: 12.34 });
  await purchase(clinic, '2026-01-01', [item(p, 7.25)]);
  const { VALID_ROLES } = require('../constants/roles');
  for (const role of VALID_ROLES) {
    const allowed = ['admin', 'contabilidad', 'asistente_contable'].includes(role);
    for (const query of [
      { includeLastPurchasePrice: 'true' },
      { includeLastPurchasePrice: 'true', paged: '1', limit: '1' },
      { ligero: '1', includeLastPurchasePrice: 'true' },
    ]) {
      const req = H.mockReq(clinic, id(), {}, { role, query });
      // Un rol administrativo en otra sede no habilita los costos en la sesión actual.
      req.user.clinics = [{ clinic, role: 'admin' }];
      const result = await H.runController(products.getProducts, req);
      assert.equal(result.statusCode, 200, `${role}: ${JSON.stringify(result.payload)}`);
      const row = result.payload.items?.[0] || result.payload[0];
      assert.equal(row.salePrice, 10, role);
      for (const field of ['purchasePrice', 'averageCost', 'lastPurchasePrice']) {
        assert.equal(Object.hasOwn(row, field), allowed, `${role}: ${field}`);
      }
      if (allowed) assert.equal(row.lastPurchasePrice, 7.25);
    }
    const detail = await H.runController(products.getProduct,
      H.mockReq(clinic, id(), {}, { role, params: { id: String(p._id) } }));
    assert.equal(detail.statusCode, 200);
    const row = JSON.parse(JSON.stringify(detail.payload));
    assert.equal(row.salePrice, 10);
    assert.equal(Object.hasOwn(row, 'purchasePrice'), allowed, role);
    assert.equal(Object.hasOwn(row, 'averageCost'), allowed, role);
  }
  const req = H.mockReq(clinic, id(), {}, { role: 'cajero', query: { includeLastPurchasePrice: 'true' } });
  req.user.isSuperAdmin = true;
  const result = await H.runController(products.getProducts, req);
  assert.equal(result.payload[0].purchasePrice, 999);
  assert.equal(result.payload[0].averageCost, 12.34);
  assert.equal(result.payload[0].lastPurchasePrice, 7.25);
});

test('editar sin acceso a costos conserva los importes guardados y censura la respuesta', async () => {
  const clinic = id(), p = await product(clinic, 'Privado', { averageCost: 12.34 });
  const req = H.mockReq(clinic, id(), {
    name: 'Nombre corregido', purchasePrice: 0, averageCost: 0,
  }, { role: 'administrador', params: { id: String(p._id) } });
  const result = await H.runController(products.updateProduct, req);
  assert.equal(result.statusCode, 200, JSON.stringify(result.payload));
  assert.equal(result.payload.name, 'Nombre corregido');
  assert.equal(Object.hasOwn(result.payload, 'purchasePrice'), false);
  const stored = await Product.findById(p._id);
  assert.equal(stored.purchasePrice, 999);
  assert.equal(stored.averageCost, 12.34);
  assert.equal(stored.salePrice, 10);
  const disabled = await H.runController(products.setProductDisabled,
    H.mockReq(clinic, id(), { disabled: true }, { role: 'administrador', params: { id: String(p._id) } }));
  assert.equal(disabled.statusCode, 200, JSON.stringify(disabled.payload));
  assert.equal(Object.hasOwn(disabled.payload, 'purchasePrice'), false);
  assert.equal(Object.hasOwn(disabled.payload, 'averageCost'), false);
});

test('refleja correcciones y anulaciones y excluye documentos pendientes, notas de crédito y líneas sin compra', async () => {
  const clinic = id(), p = await product(clinic, 'Producto');
  const earlier = await purchase(clinic, '2026-01-01', [item(p, 5)]);
  const latest = await purchase(clinic, '2026-02-01', [item(p, 8)], { status: 'PAGADA' });
  await purchase(clinic, '2026-03-01', [item(p, 99)], { status: 'ANULADA' });
  await purchase(clinic, '2026-04-01', [item(p, 98)], { status: 'POR_AUTORIZAR' });
  await purchase(clinic, '2026-05-01', [item(p, 97)], { docType: 'NOTA_CREDITO_REC' });
  await purchase(clinic, '2026-06-01', [item(p, 96, { quantity: 0 }), item(p, -1)]);
  const price = async () => (await list(clinic)).payload[0].lastPurchasePrice;
  assert.equal(await price(), 8);
  await PurchaseInvoice.updateOne({ _id: latest._id }, { $set: { 'items.0.unitPrice': 6.75 } });
  assert.equal(await price(), 6.75);
  await PurchaseInvoice.updateOne({ _id: latest._id }, { $set: { status: 'ANULADA' } });
  assert.equal(await price(), 5);
  await PurchaseInvoice.updateOne({ _id: earlier._id }, { $set: { status: 'ANULADA' } });
  assert.equal(await price(), null);
});

test('el historial respeta el catálogo compartido de la empresa y conserva filtros y paginación', async () => {
  const company = await Company.create({ name: 'Empresa' });
  const other = await Company.create({ name: 'Otra empresa' });
  const central = await Clinic.create({ name: 'Central', company: company._id });
  const branch = await Clinic.create({ name: 'Sucursal', company: company._id });
  const outside = await Clinic.create({ name: 'Ajena', company: other._id });
  const p = await product(central._id, 'Producto A');
  await product(central._id, 'Producto B');
  await product(outside._id, 'Producto C');
  await purchase(central._id, '2026-01-01', [item(p, 3)]);
  await purchase(branch._id, '2026-02-01', [item(p, 4)]);
  await purchase(outside._id, '2026-03-01', [item(p, 99)]);
  await refreshCompanyCache();
  const result = await list(branch._id, { paged: '1', page: '1', limit: '1', search: 'Producto' });
  assert.equal(result.statusCode, 200, JSON.stringify(result.payload));
  assert.equal(result.payload.pagination.total, 2);
  assert.equal(result.payload.items.length, 1);
  assert.equal(result.payload.items[0].lastPurchasePrice, 4);
  const second = await list(branch._id, { paged: '1', page: '2', limit: '1', search: 'Producto' });
  assert.equal(second.payload.items[0].lastPurchasePrice, null);
});
