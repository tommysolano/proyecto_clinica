const test = require('node:test');
const assert = require('node:assert/strict');
const H = require('./_integrationHelpers');
const products = require('../controllers/productController');
const suppliers = require('../controllers/supplierController');
const users = require('../controllers/userController');
const referrals = require('../controllers/referralController');
const quotations = require('../controllers/quotationController');
const User = require('../models/User');
require('../models/Clinic');
const Product = require('../models/Product');
const Patient = require('../models/Patient');
const Supplier = require('../models/Supplier');
const Referral = require('../models/Referral');
const Quotation = require('../models/Quotation');
test.before(H.startDb); test.after(H.stopDb); test.beforeEach(H.resetDb);
const ok = (r) => { assert.ok(r.statusCode < 400, JSON.stringify(r.payload)); return r.payload; };

test('las páginas de productos respetan búsqueda, sucursal y respuesta antigua de selectores', async () => {
  const { clinicId, userId } = await H.seedClinic();
  const other = new H.mongoose.Types.ObjectId();
  await Product.collection.insertMany(Array.from({ length: 85 }, (_, i) => ({ clinic: i === 84 ? other : clinicId, code: `P${i}`, name: `Producto ${String(i).padStart(3, '0')}`, active: true, category: 'insumo', stock: i })));
  const get = (query) => H.runController(products.getProducts, H.mockReq(clinicId, userId, {}, { query }));
  const legacy = ok(await get({})); assert.equal(legacy.length, 84);
  const a = ok(await get({ paged: '1', page: '1', limit: '40' }));
  const b = ok(await get({ paged: '1', page: '2', limit: '40' }));
  const c = ok(await get({ paged: '1', page: '3', limit: '40' }));
  assert.equal(a.pagination.total, 84); assert.equal(a.items.length, 40); assert.equal(c.items.length, 4);
  assert.equal(new Set([...a.items, ...b.items, ...c.items].map((p) => String(p._id))).size, 84);
  const searched = ok(await get({ paged: '1', search: 'Producto 083' }));
  assert.equal(searched.items.length, 1); assert.equal(searched.items[0].code, 'P83');
});

test('usuarios y personas mantienen el alcance y no descargan todo al pedir una página', async () => {
  const { clinicId, userId } = await H.seedClinic();
  await User.collection.insertMany(Array.from({ length: 53 }, (_, i) => ({ name: `Empleado ${i}`, email: `staff${i}@test.com`, password: 'private', clinics: [{ clinic: clinicId, role: 'doctor' }] })));
  await Supplier.collection.insertMany(Array.from({ length: 63 }, (_, i) => ({ clinic: clinicId, ruc: `ID${i}`, razonSocial: `Persona ${i}`, roles: ['CLIENTE'] })));
  const req = H.mockReq(clinicId, userId, {}, { query: { paged: '1', limit: '20', page: '2' } });
  const u = ok(await H.runController(users.getUsers, req));
  assert.equal(u.items.length, 20); assert.equal(u.pagination.total, 53); assert.ok(u.items.every((p) => !p.password));
  const s = ok(await H.runController(suppliers.list, req));
  assert.equal(s.items.length, 20); assert.equal(s.pagination.total, 63);
});

test('derivaciones busca a un paciente fuera de la primera página sin ampliar permisos del doctor', async () => {
  const { clinicId, userId } = await H.seedClinic();
  const patient = await Patient.create({ clinic: clinicId, firstName: 'Ana [especial]', lastName: 'Paciente' });
  const other = new H.mongoose.Types.ObjectId();
  await Referral.collection.insertMany(Array.from({ length: 50 }, (_, i) => ({ clinic: clinicId, patient: patient._id, fromDoctor: i === 49 ? other : userId, date: H.docDate(i), status: 'pendiente' })));
  const r = ok(await H.runController(referrals.list, H.mockReq(clinicId, userId, {}, { role: 'doctor', query: { paged: '1', q: '[especial]', limit: '10', page: '2' } })));
  assert.equal(r.items.length, 10); assert.equal(r.pagination.total, 49);
  assert.ok(r.items.every((x) => String(x.fromDoctor?._id || x.fromDoctor) !== String(other)));
});

test('cotizaciones conserva indicadores del filtro completo al cargar por partes', async () => {
  const { clinicId, userId } = await H.seedClinic();
  await Quotation.collection.insertMany(Array.from({ length: 57 }, (_, i) => ({ clinic: clinicId, quotationNumber: `COT-${i}`, clientName: `Cliente ${i}`, total: 10, status: i < 7 ? 'aceptada' : 'borrador' })));
  const r = ok(await H.runController(quotations.list, H.mockReq(clinicId, userId, {}, { query: { paged: '1', limit: '20', q: 'Cliente 56' } })));
  assert.equal(r.items.length, 1); assert.equal(r.pagination.total, 1);
  assert.equal(r.stats.count, 57); assert.equal(r.stats.amount, 570); assert.equal(r.stats.accepted, 7);
});

test('tratamientos filtra alertas y avance antes de paginar, conservando sus virtuales', async () => {
  const { clinicId, userId } = await H.seedClinic();
  const Treatment = require('../models/Treatment');
  const ctrl = require('../controllers/treatmentController');
  const patient = await Patient.create({ clinic: clinicId, firstName: 'Paciente' });
  const product = await H.makeProduct(clinicId);
  await Treatment.create(Array.from({ length: 43 }, (_, i) => ({ clinic: clinicId, patient: patient._id, name: `Tratamiento ${i}`, status: 'activo',
    lastActivityAt: H.docDate(i < 41 ? 0 : -28), items: [{ product: product._id, quantity: 2, completed: i === 42 ? 2 : 0 }] })));
  const get = (query) => H.runController(ctrl.list, H.mockReq(clinicId, userId, {}, { query: { paged: '1', ...query } }));
  const warning = ok(await get({ alert: 'warning', limit: '1' }));
  assert.equal(warning.pagination.total, 1); assert.equal(warning.items[0].abandonAlert, 'warning');
  const completed = ok(await get({ alert: 'completed' }));
  assert.equal(completed.pagination.total, 1); assert.equal(completed.items[0].progress, 100);
  const conflict = ok(await get({ alert: 'completed', status: 'activo' }));
  assert.equal(conflict.pagination.total, 0);
  const zero = ok(await get({ alert: 'zero', limit: '20', page: '3' }));
  assert.equal(zero.pagination.total, 42); assert.equal(zero.items.length, 2);
});

test('solicitudes prioriza pendientes en todas las paginas y conserva el alcance del solicitante', async () => {
  const { clinicId, userId } = await H.seedClinic();
  require('../models/PuntoEmision');
  const Model = require('../models/TransferRequest');
  const ctrl = require('../controllers/transferRequestController');
  await Model.collection.insertMany(Array.from({ length: 46 }, (_, i) => ({ clinic: clinicId, requestedBy: i === 45 ? new H.mongoose.Types.ObjectId() : userId,
    status: i < 4 ? 'PENDIENTE' : 'APROBADA', createdAt: H.docDate(i), code: `SOL-${i}` })));
  const get = (page) => H.runController(ctrl.list, H.mockReq(clinicId, userId, {}, { role: 'cajero', query: { paged: '1', page: String(page), limit: '3' } }));
  const first = ok(await get(1)), second = ok(await get(2));
  assert.equal(first.pagination.total, 45); assert.ok(first.items.every((r) => r.status === 'PENDIENTE'));
  assert.equal(second.items[0].status, 'PENDIENTE'); assert.equal(second.items[1].status, 'APROBADA');
});

test('cartera pagina documentos sin alterar saldo global, antiguedad ni alcance de sucursal', async () => {
  const { clinicId, userId } = await H.seedClinic();
  const Model = require('../models/Receivable');
  const ctrl = require('../controllers/subledgerController');
  await Model.collection.insertMany(Array.from({ length: 54 }, (_, i) => ({ clinic: i === 53 ? new H.mongoose.Types.ObjectId() : clinicId,
    party: { name: `Cliente ${i}` }, number: `F${i}`, balance: 10, total: 10, issueDate: H.docDate(-40), status: 'ABIERTO' })));
  const req = H.mockReq(clinicId, userId, {}, { query: { paged: '1', page: '2', limit: '20' } });
  const docs = ok(await H.runController(ctrl.list, req));
  assert.equal(docs.items.length, 20); assert.equal(docs.pagination.total, 53); assert.equal(docs.stats.balance, 530);
  const aging = ok(await H.runController(ctrl.aging, req));
  assert.equal(aging.items.length, 20); assert.equal(aging.pagination.total, 53); assert.equal(aging.stats.total, 530);
  const cards = ok(await H.runController(ctrl.cartera, req));
  const full = ok(await H.runController(ctrl.cartera, H.mockReq(clinicId, userId, {}, { query: {} })));
  assert.equal(cards.items.length, 20); assert.equal(cards.pagination.total, 53); assert.equal(cards.stats.total, 530);
  assert.deepEqual(cards.items, full.partes.slice(20, 40));
  const noOverdue = ok(await H.runController(ctrl.cartera, H.mockReq(clinicId, userId, {}, { query: { paged: '1', filter: 'porVencer' } })));
  assert.equal(noOverdue.pagination.total, 0); assert.equal(noOverdue.stats.total, 530);
});

test('historiales financieros paginan documentos completos y mantienen permisos y totales', async () => {
  const { clinicId, userId } = await H.seedClinic();
  require('../models/PuntoEmision');
  const cases = [['CardSettlement', 'cardSettlementController'], ['CreditCardBatch', 'creditCardBatchController'], ['CashDeposit', 'cashDepositController'], ['CashClosing', 'cashClosingController']];
  for (const [name, controller] of cases) {
    const Model = require(`../models/${name}`);
    await Model.collection.insertMany(Array.from({ length: 47 }, (_, i) => ({ clinic: i === 46 ? new H.mongoose.Types.ObjectId() : clinicId,
      status: 'CONTABILIZADO', total: 10, date: H.docDate(i), issueDate: H.docDate(i), closeDate: H.docDate(i), openedBy: userId })));
    const req = H.mockReq(clinicId, userId, {}, { role: 'cajero', query: { clinic: String(clinicId), paged: '1', page: '2', limit: '20' } });
    const result = ok(await H.runController(require(`../controllers/${controller}`).list, req));
    assert.equal(result.items.length, 20, name); assert.equal(result.pagination.total, 46, name);
    if (name === 'CashDeposit') assert.equal(result.stats.total, 460);
  }
});

test('bodegas conserva el resumen global y tomas fisicas carga detalle solo al abrirlo', async () => {
  const { clinicId, userId } = await H.seedClinic();
  const ctrl = require('../controllers/inventoryAdvancedController');
  const Warehouse = require('../models/Warehouse');
  const InventoryLayer = require('../models/InventoryLayer');
  const PhysicalCount = require('../models/PhysicalCount');
  const warehouse = await Warehouse.create({ clinic: clinicId, code: 'B01', name: 'Principal' });
  const products = await Product.collection.insertMany(Array.from({ length: 52 }, (_, i) => ({ clinic: clinicId, code: `S${i}`, name: `Stock ${String(i).padStart(3, '0')}`, category: 'insumo' })));
  await InventoryLayer.collection.insertMany(Object.values(products.insertedIds).map((product) => ({ clinic: clinicId, warehouse: warehouse._id, product, qtyRemaining: 2, unitCost: 3 })));
  const req = H.mockReq(clinicId, userId, {}, { query: { paged: '1', limit: '20', page: '2' } });
  const stock = ok(await H.runController(ctrl.warehouseStock, req));
  assert.equal(stock.items.length, 20); assert.equal(stock.pagination.total, 52);
  assert.equal(stock.stats.warehouses[0].qty, 104); assert.equal(stock.stats.products, 52);
  const count = await PhysicalCount.collection.insertOne({ clinic: clinicId, warehouse: warehouse._id, code: 'TF-01', status: 'CONFIRMADO',
    items: [{ product: products.insertedIds[0], counted: true, countedQty: 2, unitCost: 3, adjustmentValue: 0 }] });
  const listed = ok(await H.runController(ctrl.listCounts, req));
  assert.equal(listed.pagination.total, 1);
  const summary = ok(await H.runController(ctrl.listCounts, H.mockReq(clinicId, userId, {}, { query: { paged: '1' } })));
  assert.ok(!summary.items[0].items?.length);
  const detail = ok(await H.runController(ctrl.getCount, H.mockReq(clinicId, userId, {}, { role: 'enfermero', params: { id: count.insertedId } })));
  assert.equal(detail.items.length, 1); assert.equal(detail.items[0].unitCost, null); assert.equal(detail.costsHidden, true);
  const hidden = await H.runController(ctrl.getCount, H.mockReq(new H.mongoose.Types.ObjectId(), userId, {}, { params: { id: count.insertedId } }));
  assert.equal(hidden.statusCode, 404);
});

test('cheques, conciliaciones y activos mantienen indicadores y paginas completas', async () => {
  const { clinicId, userId } = await H.seedClinic();
  const bank = require('../controllers/bankController');
  const inventory = require('../controllers/inventoryAdvancedController');
  for (const [name, handler] of [['BankCheck', bank.listChecks], ['Reconciliation', bank.listReconciliations], ['FixedAsset', inventory.listAssets]]) {
    const Model = require(`../models/${name}`);
    await Model.collection.insertMany(Array.from({ length: 51 }, (_, i) => ({ clinic: clinicId, number: i + 1, code: `A${i}`, status: 'DISPONIBLE', journalItems: [{ description: 'Detalle grande' }] })));
    const r = ok(await H.runController(handler, H.mockReq(clinicId, userId, {}, { query: { paged: '1', page: '2', limit: '20' } })));
    assert.equal(r.pagination.total, 51, name); assert.equal(r.items.length, 20, name);
    if (name === 'BankCheck') assert.equal(r.stats.DISPONIBLE, 51);
    if (name === 'Reconciliation') assert.ok(r.items.every((it) => !it.journalItems));
  }
});

test('CRM carga tareas y resenas por bloques; papelera omite copias completas sin perder su resumen', async () => {
  const { clinicId, userId } = await H.seedClinic();
  require('../models/Conversation');
  for (const [name, controller] of [['AgentTask', 'agentTaskController'], ['ReviewRequest', 'reviewController'], ['Trash', 'trashController']]) {
    const Model = require(`../models/${name}`);
    await Model.collection.insertMany(Array.from({ length: 45 }, (_, i) => ({ clinic: clinicId, status: 'open', assignedTo: i === 44 ? new H.mongoose.Types.ObjectId() : userId,
      entityType: 'Workflow', snapshot: { data: 'x'.repeat(10000) } })));
    const r = ok(await H.runController(require(`../controllers/${controller}`).list, H.mockReq(clinicId, userId, {}, { role: 'call_center', query: { paged: '1', page: '2', limit: '20' } })));
    assert.equal(r.pagination.total, name === 'AgentTask' ? 44 : 45, name); assert.equal(r.items.length, 20, name);
    if (name === 'Trash') { assert.equal(r.stats.counts.Workflow, 45); assert.ok(r.items.every((it) => !it.snapshot)); }
  }
});
