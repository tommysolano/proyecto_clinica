/**
 * CONTABILIDAD POR SUCURSAL: una empresa, tres centros de costo.
 *
 * Todo lo de Contífico vive en Central. Central, Extensión y Laboratorio están ligadas a
 * su centro (Clinic.accountingCostCenter) y cada una debe ver SUS documentos; «Toda la
 * empresa» los ve todos. Caso real: en Laboratorio, Compras salía vacío.
 *
 * Y el centro de una compra de bodega: Contífico no lo pone en el documento, solo en el
 * asiento de la compra. services/contificoCostCenters lo toma de ahí.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const zlib = require('node:zlib');
const H = require('./_integrationHelpers');

const scopeMiddleware = require('../middleware/accountingScope');
const purchases = require('../controllers/purchaseInvoiceController');
const sales = require('../controllers/saleController');
const invoices = require('../controllers/invoiceController');
const subledger = require('../controllers/subledgerController');
const costCenters = require('../controllers/costCenterController');

const Clinic = require('../models/Clinic');
const CostCenter = require('../models/CostCenter');
const PurchaseInvoice = require('../models/PurchaseInvoice');
const Sale = require('../models/Sale');
const Invoice = require('../models/Invoice');
const Payable = require('../models/Payable');
const Payment = require('../models/Payment');
const payments = require('../controllers/paymentController');
const Record = require('../models/ContificoRecord');
const JournalEntry = require('../models/JournalEntry');

const { ObjectId } = H.mongoose.Types;

test.before(async () => { await H.startDb(); });
test.after(async () => { await H.stopDb(); });
test.beforeEach(async () => { await H.resetDb(); });

async function seedCompany() {
  const central = new ObjectId();
  const [ccCentral, ccLab] = [new ObjectId(), new ObjectId()];
  await CostCenter.collection.insertMany([
    { _id: ccCentral, clinic: central, code: '1', name: 'CC CENTRAL', active: true },
    { _id: ccLab, clinic: central, code: '5', name: 'CC LABORATORIO', active: true },
  ]);
  const lab = new ObjectId();
  const odonto = new ObjectId();
  await Clinic.collection.insertMany([
    { _id: central, name: 'Central', active: true, accountingCostCenter: ccCentral },
    { _id: lab, name: 'Laboratorio', active: true, accountingCostCenter: ccLab },
    { _id: odonto, name: 'Odontología', active: true },
  ]);
  return { central, lab, odonto, ccCentral, ccLab };
}

/** Pasa la petición por el middleware de alcance y luego por el controller. */
async function scoped(handler, clinicId, { query = {}, company = false, scope = null, method = 'GET' } = {}) {
  const header = scope || (company ? 'company' : null);
  const req = H.mockReq(String(clinicId), new ObjectId(), {}, {
    query, headers: header ? { 'x-accounting-scope': header } : {} });
  req.method = method;
  req.path = '/';
  await new Promise((resolve, reject) => scopeMiddleware()(req, {}, (error) => (error ? reject(error) : resolve())));
  return { req, out: await H.runController(handler, req) };
}

const purchaseDoc = (clinic, serie, center, extra = {}) => ({
  clinic, serie, supplier: new ObjectId(), docType: 'FACTURA', fechaEmision: new Date('2026-09-10T12:00:00Z'),
  total: 100, balance: 0, status: 'PAGADA', costCenter: center,
  items: [{ description: 'x', quantity: 1, unitPrice: 100, subtotal: 100, costCenter: center }], ...extra,
});

test('cada sucursal ligada ve las compras, ventas y cartera de su centro; la empresa, todas', async () => {
  const { central, lab, ccCentral, ccLab } = await seedCompany();
  await PurchaseInvoice.collection.insertMany([
    purchaseDoc(central, '001-001-1', ccCentral),
    purchaseDoc(central, '001-001-2', ccLab),
    purchaseDoc(central, '001-001-3', null),
    purchaseDoc(lab, '001-001-4', ccLab),
  ]);
  await Payment.collection.insertMany([
    { clinic: central, type: 'COBRO', costCenter: ccLab, number: 'LAB-CTF', partyName: 'Paciente Lab', date: new Date() },
    { clinic: lab, type: 'COBRO', costCenter: ccLab, number: 'LAB-LOCAL', partyName: 'Paciente Lab', date: new Date() },
    { clinic: central, type: 'COBRO', costCenter: ccCentral, number: 'CENTRAL', partyName: 'Paciente Central', date: new Date() },
  ]);
  await Sale.collection.insertMany([
    { clinic: central, status: 'completada', total: 10, costCenter: ccLab, createdAt: new Date() },
    { clinic: central, status: 'completada', total: 20, costCenter: ccCentral, createdAt: new Date() },
    { clinic: lab, status: 'completada', total: 30, costCenter: null, createdAt: new Date() },
  ]);
  await Invoice.collection.insertMany([
    { clinic: central, costCenter: ccLab, estado: 'AUTORIZADO', claveAcceso: 'lab-importada', createdAt: new Date() },
    { clinic: central, costCenter: ccCentral, estado: 'AUTORIZADO', claveAcceso: 'central-importada', createdAt: new Date() },
    { clinic: lab, costCenter: null, estado: 'AUTORIZADO', claveAcceso: 'lab-local', createdAt: new Date() },
  ]);
  await Payable.collection.insertOne({ clinic: central, status: 'ABIERTO', balance: 5, total: 5,
    costCenter: ccLab, party: { name: 'Proveedor' }, issueDate: new Date(), number: '1' });

  const labPurchases = (await scoped(purchases.list, lab)).out.payload;
  assert.deepEqual(labPurchases.items.map((p) => p.serie).sort(), ['001-001-2', '001-001-4']);
  const centralPurchases = (await scoped(purchases.list, central)).out.payload;
  assert.deepEqual(centralPurchases.items.map((p) => p.serie), ['001-001-1']);
  // Toda la empresa: incluso la compra que Contífico dejó sin centro.
  assert.equal((await scoped(purchases.list, lab, { company: true })).out.payload.total, 4);
  assert.equal((await scoped(purchases.list, lab, { query: { q: '001-001-4' } })).out.payload.total, 1);
  assert.equal((await scoped(payments.list, lab, { query: { q: 'Paciente Lab' } })).out.payload.total, 2);

  assert.deepEqual((await scoped(sales.getSales, lab)).out.payload.sales.map((s) => s.total).sort((a, b) => a - b), [10, 30]);
  assert.deepEqual((await scoped(sales.getSales, central)).out.payload.sales.map((s) => s.total), [20]);
  assert.equal((await scoped(sales.getSales, lab, { company: true })).out.payload.total, 3);
  assert.deepEqual((await scoped(invoices.list, lab)).out.payload.invoices.map((i) => i.claveAcceso).sort(),
    ['lab-importada', 'lab-local']);
  assert.equal((await scoped(subledger.list, lab, { query: { side: 'AP' } })).out.payload.length, 1);
  assert.equal((await scoped(subledger.list, central, { query: { side: 'AP' } })).out.payload.length, 0);

  const scope = (await scoped(costCenters.scope, lab)).out.payload;
  assert.equal(scope.linked, true);
  assert.equal(scope.costCenter.name, 'CC LABORATORIO');
});

test('el selector lee el centro de OTRA sucursal sin cambiar de sucursal (solo lecturas)', async () => {
  const { central, lab, odonto, ccCentral, ccLab } = await seedCompany();
  await Clinic.collection.updateMany({}, { $set: { company: new ObjectId() } });
  require('../utils/companies').invalidateCompanyCache();
  await Sale.collection.insertMany([
    { clinic: central, status: 'completada', total: 10, costCenter: ccLab, createdAt: new Date() },
    { clinic: central, status: 'completada', total: 20, costCenter: ccCentral, createdAt: new Date() },
    { clinic: lab, status: 'completada', total: 30, costCenter: null, createdAt: new Date() },
  ]);
  const totals = async (clinicId, options) => (await scoped(sales.getSales, clinicId, options)).out.payload.sales
    .map((s) => s.total).sort((a, b) => a - b);

  // Desde Central, el centro de Laboratorio: lo mismo que ve Laboratorio.
  assert.deepEqual(await totals(central, { scope: `clinic:${lab}` }), [10, 30]);
  // Desde Laboratorio, el centro de Central; y el propio, como antes.
  assert.deepEqual(await totals(lab, { scope: `clinic:${central}` }), [20]);
  assert.deepEqual(await totals(lab, { scope: `clinic:${lab}` }), [10, 30]);
  // Una sucursal sin centro o un id cualquiera no se pueden elegir: se ve la empresa.
  assert.deepEqual(await totals(central, { scope: `clinic:${odonto}` }), [10, 20, 30]);
  assert.deepEqual(await totals(central, { scope: 'clinic:basura' }), [10, 20, 30]);

  // Lo que se escribe sigue en la sucursal activa, con su propio centro.
  const req = H.mockReq(String(central), new ObjectId(), {}, { headers: { 'x-accounting-scope': `clinic:${lab}` } });
  req.method = 'POST';
  req.path = '/';
  await new Promise((resolve, reject) => scopeMiddleware()(req, {}, (error) => (error ? reject(error) : resolve())));
  assert.equal(String(req.costCenterScope), String(ccCentral));
  assert.equal(req.userClinicId, String(central));

  // El selector ofrece la empresa y el centro de cada sucursal ligada, y marca el elegido.
  const scope = (await scoped(costCenters.scope, central, { scope: `clinic:${lab}` })).out.payload;
  assert.equal(scope.selected, `clinic:${lab}`);
  assert.equal(scope.costCenter.name, 'CC LABORATORIO');
  assert.deepEqual(scope.options.map((o) => o.costCenter.name), ['CC CENTRAL', 'CC LABORATORIO']);
  assert.equal((await scoped(costCenters.scope, central, { company: true })).out.payload.selected, 'company');
});

test('una sucursal sin centro ligado conserva sus propios datos', async () => {
  const { central, odonto } = await seedCompany();
  await PurchaseInvoice.collection.insertOne(purchaseDoc(central, '001-001-9', null));
  const { req, out } = await scoped(purchases.list, odonto);
  assert.equal(req.clinicId, String(odonto));
  assert.equal(out.payload.total, 0);
  assert.equal((await scoped(costCenters.scope, odonto)).out.payload.linked, false);
});

test('en las rutas de solo lectura, una escritura sigue en la sucursal activa', async () => {
  const { lab } = await seedCompany();
  const req = H.mockReq(String(lab), new ObjectId());
  req.method = 'POST';
  req.path = '/';
  await new Promise((resolve) => scopeMiddleware({ reads: true })(req, {}, resolve));
  assert.equal(req.clinicId, String(lab));
  assert.equal(req.costCenterScope, undefined);
});

