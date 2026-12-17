/**
 * RENDIMIENTO (dic-2026): lo que se optimizó tiene que dar LO MISMO que antes.
 * Contadores de la bandeja, sucursal del SRI recordada, lotes grandes, catálogo ligero
 * y el registro de peticiones lentas (que no puede filtrar datos de pacientes).
 */
const test = require('node:test');
const assert = require('node:assert/strict');
require('../config/mongooseBatch');
const mongoose = require('mongoose');
const { startDb, stopDb, resetDb, mockReq, mockRes } = require('./_integrationHelpers');

const oid = () => new mongoose.Types.ObjectId();

test.before(startDb);
test.after(stopDb);
test.beforeEach(resetDb);

async function sembrarChats(clinicId, yo, otro) {
  const Conversation = require('../models/Conversation');
  let n = 0;
  const chat = (extra) => ({ clinic: clinicId, phone: `59399000${String(n++).padStart(4, '0')}`, ...extra });
  await Conversation.create([
    chat({ unreadCount: 2 }),
    chat({ assignedTo: yo, unreadCount: 1 }),
    chat({ assignedTo: yo, isFeatured: true }),
    chat({ assignedTo: otro, unreadCount: 3, isFeatured: true }),
    chat({ workflowRestrictedTo: otro, workflowRestrictionActive: true, unreadCount: 1 }),
    chat({ workflowRestrictedTo: yo, workflowRestrictionActive: true }),
    chat({ workflowRestrictedTo: yo, workflowRestrictionActive: false, unreadCount: 1 }),
    chat({ workflowRestrictedTo: otro, workflowRestrictionActive: false }),
    { clinic: oid(), phone: '593990009999', unreadCount: 5 },
  ]);
}

/** Los conteos de antes: cinco `countDocuments` con el filtro de visibilidad. */
async function contarComoAntes(clinicId, yo, visible) {
  const Conversation = require('../models/Conversation');
  const base = { clinic: clinicId, ...visible };
  const c = (f) => Conversation.countDocuments({ ...base, ...f });
  return {
    all: await c({ unreadCount: { $gt: 0 } }),
    mine: await c({ unreadCount: { $gt: 0 }, assignedTo: yo }),
    featured: await c({ isFeatured: true }),
    total: await c({ isFeatured: { $ne: true } }),
    totalMine: await c({ isFeatured: { $ne: true }, assignedTo: yo }),
  };
}

test('bandeja: los contadores coinciden con contar chat por chat, para admin y call center', async () => {
  const ctrl = require('../controllers/chatController');
  const clinicId = oid(); const yo = oid(); const otro = oid();
  await sembrarChats(clinicId, yo, otro);

  const pedir = async (role) => {
    const { res, state } = mockRes();
    await ctrl.unreadCounts(mockReq(clinicId, yo, {}, { role }), res);
    return state;
  };
  const admin = await pedir('admin');
  assert.deepEqual(admin.payload, await contarComoAntes(clinicId, yo, {}));
  const asesor = await pedir('call_center');
  assert.deepEqual(asesor.payload, await contarComoAntes(clinicId, yo, {
    // La regla de buildVisibilityFilter (chatController).
    $or: [{ workflowRestrictedTo: null },
      { workflowRestrictedTo: yo, workflowRestrictionActive: { $ne: false } },
      { workflowRestrictedTo: { $ne: yo }, workflowRestrictionActive: false }],
  }));
});

test('bandeja: un mensaje nuevo se cuenta al momento, aunque el total se recuerde', async () => {
  const ctrl = require('../controllers/chatController');
  const Conversation = require('../models/Conversation');
  const clinicId = oid(); const yo = oid();
  const conv = await Conversation.create({ clinic: clinicId, phone: '593990000001' });
  const pedir = async () => {
    const { res, state } = mockRes();
    await ctrl.unreadCounts(mockReq(clinicId, yo, {}, { role: 'admin' }), res);
    return state.payload;
  };
  assert.equal((await pedir()).all, 0);
  await Conversation.updateOne({ _id: conv._id }, { unreadCount: 1 });
  assert.equal((await pedir()).all, 1);
});

test('SRI: la sucursal recordada se olvida al crear o borrar una configuración', async () => {
  const InvoicingConfig = require('../models/InvoicingConfig');
  const Company = require('../models/Company');
  const Clinic = require('../models/Clinic');
  const { invalidateCompanyCache } = require('../utils/companies');
  const { sucursalSri } = require('../services/puntoEmision');
  const empresa = (await Company.collection.insertOne({ name: 'E', active: true })).insertedId;
  const [a, b] = [oid(), oid()];
  await Clinic.collection.insertMany([a, b].map((_id, i) => ({ _id, name: `S${i}`, company: empresa, active: true })));
  invalidateCompanyCache();
  const datos = { ruc: '0999999999001', razonSocial: 'X', dirMatriz: 'Y', dirEstablecimiento: 'Y' };
  await new InvoicingConfig({ clinic: a, ...datos }).save({ validateBeforeSave: false });
  assert.equal(String(await sucursalSri(b)), String(a));
  await new InvoicingConfig({ clinic: b, ...datos }).save({ validateBeforeSave: false });
  assert.equal(String(await sucursalSri(b)), String(b), 'la propia manda en cuanto existe');
  await InvoicingConfig.deleteOne({ clinic: b });
  assert.equal(String(await sucursalSri(b)), String(a));
});

test('lotes: una lista de más de 1.000 filas llega en un solo viaje y entera', async () => {
  const Patient = require('../models/Patient');
  await Patient.collection.insertMany(Array.from({ length: 2500 }, (_, i) => ({ firstName: `P${i}`, lastName: 'X' })));
  const viajes = [];
  const { Connection } = require('mongodb/lib/cmap/connection.js');
  const original = Connection.prototype.command;
  Connection.prototype.command = function (ns, cmd, ...r) { viajes.push(Object.keys(cmd)[0]); return original.call(this, ns, cmd, ...r); };
  try {
    assert.equal((await Patient.find({}).lean()).length, 2500);
    assert.equal((await Patient.aggregate([{ $match: {} }])).length, 2500);
    assert.equal(viajes.filter((v) => v === 'getMore').length, 0);
    // Quien pide su propio lote lo conserva.
    await Patient.find({}).batchSize(1000).lean();
    assert.ok(viajes.includes('getMore'));
  } finally {
    Connection.prototype.command = original;
  }
});

test('catálogo ligero: mismos productos y precios, sin la configuración contable', async () => {
  const { seedClinic, makeProduct } = require('./_integrationHelpers');
  const ctrl = require('../controllers/productController');
  const { clinicId, userId } = await seedClinic();
  await makeProduct(clinicId, { name: 'Uno', salePrice: 12, stock: 4 });
  await makeProduct(clinicId, { name: 'Dos', category: 'servicio', unlimited: true });
  const pedir = async (query) => {
    const { res, state } = mockRes();
    await ctrl.getProducts(mockReq(clinicId, userId, {}, { query }), res);
    return JSON.parse(JSON.stringify(state.payload));
  };
  const completo = await pedir({});
  const ligero = await pedir({ ligero: '1' });
  assert.equal(ligero.length, 2);
  ligero.forEach((p, i) => {
    const c = completo[i];
    for (const k of Object.keys(p)) {
      if (k === 'inventoryCategory') assert.equal(p[k]?.name, c[k]?.name);
      else assert.deepEqual(p[k], c[k], k);
    }
    for (const k of ['name', 'code', 'category', 'salePrice', 'salePrices', 'stock', 'taxRate', 'taxCategory', 'priceIncludesVat', 'unlimited', 'nursingService']) assert.ok(k in p, k);
    assert.ok(!('costingMethod' in p));
    assert.ok(!p.inventoryCategory?.incomeAccount);
  });
});

test('registro de lentas: ni ids, ni cédulas, ni lo que se escribió en un buscador', () => {
  const { rutaSinDatos } = require('../middleware/slowRequests');
  assert.equal(rutaSinDatos('/api/patients/665f0c1b2a3d4e5f6a7b8c9d?search=ana+perez&page=2'), '/api/patients/:id?search&page');
  assert.equal(rutaSinDatos('/api/patients/cedula/0912345678'), '/api/patients/cedula/:id');
  assert.equal(rutaSinDatos('/api/sales'), '/api/sales');
});

test('catálogo para filtros: nombre, código y categoría, también los inhabilitados', async () => {
  const { seedClinic, makeProduct } = require('./_integrationHelpers');
  const ctrl = require('../controllers/productController');
  const { clinicId, userId } = await seedClinic();
  const uno = await makeProduct(clinicId, { name: 'Uno', code: 'A1', disabled: true });
  const { res, state } = mockRes();
  await ctrl.getProducts(mockReq(clinicId, userId, {}, { query: { includeDisabled: 'true', ligero: 'lista' } }), res);
  const [p] = JSON.parse(JSON.stringify(state.payload));
  assert.equal(p.name, 'Uno');
  assert.equal(p.code, 'A1');
  assert.equal(p.inventoryCategory, String(uno.inventoryCategory));
  assert.equal(p.salePrice, 100);
  assert.ok(!('salePrices' in p));
});
