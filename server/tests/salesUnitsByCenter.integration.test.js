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

test('suma unidades por ítem y centro sin duplicar líneas ni contar anulaciones, otros períodos o empresas', async () => {
  const f = await fixture();
  const result = await f.run();
  const units = result.unitsByCostCenter;
  assert.equal(units.totalUnits, 10.5);
  assert.equal(units.items.length, 2);
  const a = units.items.find(p => p.productId === String(f.a._id));
  assert.equal(a.quantity, 9);
  assert.equal(a.byCostCenter[String(f.central._id)], 5);
  assert.equal(a.byCostCenter[String(f.extension._id)], 4);
  const b = units.items.find(p => p.productId === String(f.b._id));
  assert.equal(b.quantity, 1.5);
  assert.equal(b.byCostCenter['sin-centro'], 0.5);
  assert.equal(units.centers.find(c => c.id === String(f.central._id)).quantity, 6);
  assert.equal(result.general.total, 120, 'el resumen monetario conserva su cálculo');
  assert.equal(result.byEmissionPoint.reduce((sum, p) => sum + p.total, 0), 120);
});

test('el filtro de ítems y categorías suma solo las líneas seleccionadas de las ventas mixtas', async () => {
  const f = await fixture();
  const selected = await f.run({ products: String(f.a._id) });
  assert.equal(selected.unitsByCostCenter.totalUnits, 9);
  assert.equal(selected.unitsByCostCenter.items.length, 1);
  assert.equal(selected.unitsByCostCenter.centers.some(c => c.id === 'sin-centro'), false);
  const category = await ServiceCategory.create({ clinic: f.clinic, name: 'Servicios', products: [f.b._id] });
  const filtered = await f.run({ categories: String(category._id) });
  assert.equal(filtered.unitsByCostCenter.totalUnits, 1.5);
  assert.equal(filtered.unitsByCostCenter.items[0].productId, String(f.b._id));
});

test('respeta el alcance por sucursal y devuelve un resumen vacío cuando no hay ventas', async () => {
  const f = await fixture();
  const result = await f.run({}, { companyClinicIds: null, costCenterScope: String(f.central._id) });
  assert.equal(result.unitsByCostCenter.totalUnits, 6);
  assert.equal(result.unitsByCostCenter.centers.length, 1);
  const empty = await f.run({ startDate: '2026-12-01', endDate: '2026-12-31' });
  assert.deepEqual(empty.unitsByCostCenter, { centers: [], items: [], totalUnits: 0 });
});

test('centros distintos con el mismo nombre conservan sus unidades separadas', async () => {
  const f = await fixture();
  const other = await CostCenter.create({ clinic: f.clinic, code: '3', name: 'Central' });
  await f.sale(other._id, [f.line(f.a, 0.1), f.line(f.a, 0.2)]);
  const units = (await f.run()).unitsByCostCenter;
  assert.equal(units.centers.length, 4);
  assert.equal(units.centers.find(c => c.id === String(other._id)).quantity, 0.3);
  assert.equal(units.totalUnits, 10.8);
});
