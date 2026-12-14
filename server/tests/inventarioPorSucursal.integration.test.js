/**
 * CADA BODEGA Y SUS MOVIMIENTOS SON DE SU SUCURSAL (14-12-2026). Ver utils/sucursalDeBodega.js.
 *
 * Empresa con Matriz (Central) y Extensión. BOD006 (distribución) es de Matriz; BOD004 de
 * Extensión. Una venta hecha desde Matriz con la bodega de Extensión deja su salida a nombre de
 * Extensión, y anularla igual devuelve el stock. La toma física de BOD004 hecha desde Matriz ve
 * todos los faltantes de esa bodega. Se puede trasladar de BOD006 a BOD004. Y la solicitud de
 * traslado escoge a qué bodega se pide, viendo su stock.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const H = require('./_integrationHelpers');
const kardex = require('../utils/kardex');

const Company = require('../models/Company');
const Clinic = require('../models/Clinic');
const User = require('../models/User');
const Warehouse = require('../models/Warehouse');
const PuntoEmision = require('../models/PuntoEmision');
const CashClosing = require('../models/CashClosing');
const InventoryLayer = require('../models/InventoryLayer');
const InventoryMovement = require('../models/InventoryMovement');
const Product = require('../models/Product');
const TransferRequest = require('../models/TransferRequest');
const sales = require('../controllers/saleController');
const inv = require('../controllers/inventoryAdvancedController');
const solicitudes = require('../controllers/transferRequestController');
const { invalidateCompanyCache, ensureCompanyCache } = require('../utils/companies');
const { olvidar } = require('../utils/sucursalDeBodega');

test.before(H.startDb);
test.after(H.stopDb);
test.beforeEach(async () => { await H.resetDb(); olvidar(); invalidateCompanyCache(); });

const ok = (r) => { assert.ok(r.statusCode < 400, JSON.stringify(r.payload)); return r.payload; };

async function setup() {
  const { clinicId: matrizId, userId: adminId } = await H.seedClinic();
  const empresa = await Company.create({ name: 'Empresa clínica', isDefault: true });
  await Clinic.create({ _id: matrizId, name: 'Central', company: empresa._id });
  const extension = await Clinic.create({ name: 'Extensión', company: empresa._id });
  invalidateCompanyCache();
  await ensureCompanyCache();
  const distribucion = await Warehouse.create({ clinic: matrizId, code: 'BOD006', name: 'Centro de distribución' });
  const bodExt = await Warehouse.create({ clinic: extension._id, code: 'BOD004', name: 'Extensión' });
  const gasas = await H.makeProduct(matrizId, { name: 'Gasas', code: 'GAS', price: 10, taxRate: 0, taxCategory: 'IVA_0', averageCost: 2 });
  await kardex.receiveStock({ clinicId: matrizId, product: gasas._id, warehouse: distribucion._id, quantity: 20, unitCost: 2 });
  await kardex.receiveStock({ clinicId: matrizId, product: gasas._id, warehouse: bodExt._id, quantity: 3, unitCost: 2 });
  const comoAdmin = (body = {}, extra = {}) => ({ ...H.mockReq(matrizId, adminId, body, extra), user: { _id: adminId, name: 'Admin' } });
  return { matrizId, adminId, extension, distribucion, bodExt, gasas, comoAdmin };
}

/** Cajera que vende desde Matriz con un punto cuya bodega es la de Extensión. */
async function cajeraConBodegaDeExtension(s) {
  const cajera = await User.create({ name: 'Cajera', email: `cajera${Date.now()}@t.com`, password: 'secreto123',
    clinics: [{ clinic: s.matrizId, role: 'cajero' }], canBill: true });
  const punto = await PuntoEmision.create({ clinic: s.matrizId, establecimiento: '002', codigo: '001', usuario: cajera._id, activo: true, bodega: s.bodExt._id });
  await CashClosing.create({ clinic: s.matrizId, date: new Date(), openedAt: new Date(), openedBy: cajera._id, puntoEmision: punto._id, status: 'ABIERTA' });
  const req = (body = {}, extra = {}) => {
    const r = H.mockReq(s.matrizId, cajera._id, body, { role: 'cajero', ...extra });
    r.user = { ...cajera.toObject(), _id: cajera._id };
    return r;
  };
  return { cajera, punto, req };
}

const enBodega = async (s, wh) => (await kardex.currentStock({ clinicId: s.matrizId, product: s.gasas._id, warehouse: wh._id })).qty;

test('las capas y movimientos llevan la sucursal de su bodega, no la de quien los hace', async () => {
  const s = await setup();
  const capas = await InventoryLayer.find({ product: s.gasas._id }).lean();
  assert.equal(String(capas.find((c) => String(c.warehouse) === String(s.bodExt._id)).clinic), String(s.extension._id));
  assert.equal(String(capas.find((c) => String(c.warehouse) === String(s.distribucion._id)).clinic), String(s.matrizId));
});

test('venta desde Matriz con la bodega de Extensión: la salida es de Extensión y anularla devuelve el stock', async () => {
  const s = await setup();
  const c = await cajeraConBodegaDeExtension(s);
  const v = await H.runController(sales.createSale, c.req({ date: H.docDate(), paymentMethod: 'efectivo',
    items: [{ product: String(s.gasas._id), quantity: 5 }] }));
  assert.equal(v.statusCode, 201, JSON.stringify(v.payload));
  assert.equal(await enBodega(s, s.bodExt), -2, 'sin stock no bloquea: queda el faltante en la bodega');
  const salida = await InventoryMovement.findOne({ sourceModel: 'Sale', sourceRef: v.payload._id, type: 'salida' }).lean();
  assert.equal(String(salida.clinic), String(s.extension._id), 'la salida es de la sucursal de la bodega');
  const deficit = await InventoryLayer.findOne({ warehouse: s.bodExt._id, qtyRemaining: { $lt: 0 } }).lean();
  assert.equal(String(deficit.clinic), String(s.extension._id));

  const a = await H.runController(sales.cancelSale, c.req({}, { params: { id: String(v.payload._id) } }));
  assert.equal(a.statusCode, 200, JSON.stringify(a.payload));
  assert.equal(await enBodega(s, s.bodExt), 3, 'anular la encuentra y devuelve el stock');
});

test('la toma física de la bodega de Extensión hecha desde Matriz ve sus faltantes y queda igual a lo contado', async () => {
  const s = await setup();
  const c = await cajeraConBodegaDeExtension(s);
  ok(await H.runController(sales.createSale, c.req({ date: H.docDate(), paymentMethod: 'efectivo',
    items: [{ product: String(s.gasas._id), quantity: 7 }] })));
  assert.equal(await enBodega(s, s.bodExt), -4);

  const pc = ok(await H.runController(inv.startCount, s.comoAdmin({ warehouse: String(s.bodExt._id) })));
  assert.equal(pc.items.find((i) => String(i.product) === String(s.gasas._id)).systemQty, -4, 'el snapshot ve el faltante');
  ok(await H.runController(inv.updateCount, s.comoAdmin({ items: [{ product: String(s.gasas._id), countedQty: 6 }] }, { params: { id: String(pc._id) } })));
  ok(await H.runController(inv.confirmCount, s.comoAdmin({}, { params: { id: String(pc._id) } })));
  assert.equal(await enBodega(s, s.bodExt), 6, 'el sistema queda igual a lo contado');
  assert.equal(await enBodega(s, s.distribucion), 20, 'la otra bodega no se toca');
});

test('se traslada de la bodega de distribución (Matriz) a la de Extensión; cada pata con su sucursal', async () => {
  const s = await setup();
  const r = await H.runController(inv.transferStock, s.comoAdmin({ fromWarehouse: String(s.distribucion._id), toWarehouse: String(s.bodExt._id),
    items: [{ product: String(s.gasas._id), quantity: 4 }] }));
  assert.ok(r.statusCode < 400, JSON.stringify(r.payload));
  assert.equal(await enBodega(s, s.distribucion), 16);
  assert.equal(await enBodega(s, s.bodExt), 7);
  const patas = await InventoryMovement.find({ type: 'traslado' }).lean();
  assert.equal(String(patas.find((m) => String(m.warehouse) === String(s.distribucion._id)).clinic), String(s.matrizId));
  assert.equal(String(patas.find((m) => String(m.warehouse) === String(s.bodExt._id)).clinic), String(s.extension._id));
  assert.equal((await Product.findById(s.gasas._id)).stock, 23, 'el total no cambia');
});

test('la solicitud escoge a qué bodega se pide, ve su stock y el código es único en la empresa', async () => {
  const s = await setup();
  const c = await cajeraConBodegaDeExtension(s);
  const ctx = ok(await H.runController(solicitudes.context, c.req()));
  assert.deepEqual(ctx.bodegas.map((w) => w.code), ['BOD006'], 'puede pedir a las demás bodegas, no a la suya');

  const stock = ok(await H.runController(solicitudes.stock, c.req({}, { query: { products: String(s.gasas._id) } })));
  assert.equal(stock[String(s.distribucion._id)][String(s.gasas._id)], 20);
  assert.equal(stock[String(s.bodExt._id)][String(s.gasas._id)], 3);

  const propia = await H.runController(solicitudes.create, c.req({ fromWarehouse: String(s.bodExt._id), items: [{ product: String(s.gasas._id), quantity: 2 }] }));
  assert.equal(propia.statusCode, 400, 'no se pide a la propia bodega');

  const sol = ok(await H.runController(solicitudes.create, c.req({ fromWarehouse: String(s.distribucion._id),
    items: [{ product: String(s.gasas._id), quantity: 5 }] })));
  assert.equal(String(sol.fromWarehouse._id), String(s.distribucion._id), 'queda pedida a esa bodega');
  assert.equal(sol.code, 'SOL-000001');

  ok(await H.runController(solicitudes.approve, s.comoAdmin({ fromWarehouse: String(sol.fromWarehouse._id) }, { params: { id: String(sol._id) } })));
  assert.equal(await enBodega(s, s.distribucion), 15);
  assert.equal(await enBodega(s, s.bodExt), 8);

  // Una solicitud antigua con otro código: la numeración de la empresa sigue después de la mayor.
  await TransferRequest.create({ clinic: s.matrizId, code: 'SOL-000040', toWarehouse: s.distribucion._id,
    requestedBy: new mongoose.Types.ObjectId(), items: [] });
  const otra = ok(await H.runController(solicitudes.create, c.req({ fromWarehouse: String(s.distribucion._id),
    items: [{ product: String(s.gasas._id), quantity: 1 }] })));
  assert.equal(otra.code, 'SOL-000002', 'el contador de la empresa ya existe: sigue su secuencia');
});
