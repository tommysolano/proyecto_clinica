const test = require('node:test');
const assert = require('node:assert/strict');
const H = require('./_integrationHelpers');
const Sale = require('../models/Sale');
const CostCenter = require('../models/CostCenter');
const ServiceCategory = require('../models/ServiceCategory');
const controller = require('../controllers/salesReportsController');

test.before(H.startDb);
test.after(H.stopDb);
test.beforeEach(H.resetDb);

async function fixture() {
  const clinic = new H.mongoose.Types.ObjectId();
  const branch = new H.mongoose.Types.ObjectId();
  const outside = new H.mongoose.Types.ObjectId();
  const a = await H.makeProduct(clinic, { code: 'A', name: 'Producto A', salePrice: 10 });
  const b = await H.makeProduct(clinic, { code: 'B', name: 'Servicio B', category: 'servicio', salePrice: 20 });
  const central = await CostCenter.create({ clinic, code: '1', name: 'Central' });
  const extension = await CostCenter.create({ clinic, code: '2', name: 'Extensión' });
  const line = (product, quantity) => ({ product: product._id, productName: product.name, productCode: product.code,
    quantity, unitPrice: product.salePrice, subtotal: quantity * product.salePrice, taxRate: 0,
    taxBase: quantity * product.salePrice, lineTotal: quantity * product.salePrice });
  const sale = (costCenter, items, extra = {}) => Sale.create({ clinic, costCenter,
    items, subtotal: items.reduce((sum, it) => sum + it.subtotal, 0), taxAmount: 0,
    total: items.reduce((sum, it) => sum + it.subtotal, 0), paymentMethod: 'efectivo',
    status: 'completada', createdAt: new Date('2026-11-15T17:00:00Z'), ...extra });
  await sale(central._id, [line(a, 2), line(a, 3), line(b, 1)]);
  await sale(extension._id, [line(a, 4)], { clinic: branch });
  await sale(null, [line(b, 0.5)]);
  await sale(central._id, [line(a, 100)], { status: 'anulada' });
  await sale(central._id, [line(a, 200)], { createdAt: new Date('2026-10-15T17:00:00Z') });
  await sale(central._id, [line(a, 300)], { clinic: outside });
  const run = async (query = {}, scope = {}) => {
    const req = { ...H.mockReq(clinic, null, {}, { query: {
      startDate: '2026-11-01', endDate: '2026-11-30', ...query,
    } }), companyClinicIds: [String(clinic), String(branch)], ...scope };
    const result = await H.runController(controller.summary, req);
    assert.equal(result.statusCode, 200, JSON.stringify(result.payload));
    return result.payload;
  };
  return { clinic, branch, a, b, central, extension, line, sale, run };
}

test('separa servicios e insumos y suma por centro sin duplicar líneas ni contar anulaciones, otros períodos o empresas', async () => {
  const f = await fixture();
  const result = await f.run();
  const { servicios, insumos } = result.unitsByType;
  // Insumos: solo el Producto A.
  assert.deepEqual(insumos.items.map((p) => p.productId), [String(f.a._id)]);
  assert.equal(insumos.totalUnits, 9);
  assert.equal(insumos.items[0].byCostCenter[String(f.central._id)], 5);
  assert.equal(insumos.items[0].byCostCenter[String(f.extension._id)], 4);
  assert.equal(insumos.centers.find((c) => c.id === String(f.central._id)).quantity, 5);
  // Servicios: solo el Servicio B, aunque comparta venta con el producto.
  assert.deepEqual(servicios.items.map((p) => p.productId), [String(f.b._id)]);
  assert.equal(servicios.totalUnits, 1.5);
  assert.equal(servicios.items[0].byCostCenter['sin-centro'], 0.5);
  assert.equal(servicios.centers.find((c) => c.id === String(f.central._id)).quantity, 1);
  assert.equal(servicios.centers.some((c) => c.id === String(f.extension._id)), false);
  assert.equal(result.general.total, 120, 'el resumen monetario conserva su cálculo');
  assert.equal(result.byEmissionPoint.reduce((sum, p) => sum + p.total, 0), 120);
});

test('el filtro de ítems y categorías suma solo las líneas seleccionadas de las ventas mixtas', async () => {
  const f = await fixture();
  const vacio = { centers: [], items: [], totalUnits: 0 };
  const selected = (await f.run({ products: String(f.a._id) })).unitsByType;
  assert.equal(selected.insumos.totalUnits, 9);
  assert.deepEqual(selected.servicios, vacio);
  const category = await ServiceCategory.create({ clinic: f.clinic, name: 'Servicios', products: [f.b._id] });
  const filtered = (await f.run({ categories: String(category._id) })).unitsByType;
  assert.equal(filtered.servicios.totalUnits, 1.5);
  assert.deepEqual(filtered.insumos, vacio);
});

test('respeta el alcance por sucursal y devuelve un resumen vacío cuando no hay ventas', async () => {
  const f = await fixture();
  const { servicios, insumos } = (await f.run({}, { companyClinicIds: null, costCenterScope: String(f.central._id) })).unitsByType;
  assert.equal(insumos.totalUnits, 5);
  assert.equal(servicios.totalUnits, 1);
  assert.equal(insumos.centers.length, 1);
  const vacio = { centers: [], items: [], totalUnits: 0 };
  const empty = await f.run({ startDate: '2026-12-01', endDate: '2026-12-31' });
  assert.deepEqual(empty.unitsByType, { servicios: vacio, insumos: vacio });
});

test('centros distintos con el mismo nombre conservan sus unidades separadas', async () => {
  const f = await fixture();
  const other = await CostCenter.create({ clinic: f.clinic, code: '3', name: 'Central' });
  await f.sale(other._id, [f.line(f.a, 0.1), f.line(f.a, 0.2)]);
  const { insumos } = (await f.run()).unitsByType;
  assert.equal(insumos.centers.length, 3);
  assert.equal(insumos.centers.find((c) => c.id === String(other._id)).quantity, 0.3);
  assert.equal(insumos.totalUnits, 9.3);
});
