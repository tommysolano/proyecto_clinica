/**
 * ALTA REPETIDA DE UNA PERSONA (dic-2026): un segundo clic en «Guardar» mostraba el E11000 crudo.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const H = require('./_integrationHelpers');

const Supplier = require('../models/Supplier');
const suppliers = require('../controllers/supplierController');

test.before(async () => { await H.startDb(); await Supplier.init(); });
test.after(async () => { await H.stopDb(); });
test.beforeEach(async () => { await H.resetDb(); });

const datos = { ruc: '1790000000001', razonSocial: 'PROVEEDOR DE PRUEBA', roles: ['PROVEEDOR'] };

function assertDuplicada(r) {
  assert.equal(r.statusCode, 409, JSON.stringify(r.payload));
  assert.equal(r.payload.code, 'PERSONA_DUPLICADA');
  assert.match(r.payload.message, /1790000000001: PROVEEDOR DE PRUEBA/);
  assert.doesNotMatch(r.payload.message, /E11000|ObjectId/);
}

test('dos altas a la vez dejan una sola persona y un mensaje entendible', async () => {
  const { clinicId, userId } = await H.seedClinic();
  const alta = () => H.runController(suppliers.create, H.mockReq(clinicId, userId, { ...datos }));
  const rs = await Promise.all([alta(), alta()]);
  assert.equal(rs.filter((r) => r.statusCode === 201).length, 1);
  assertDuplicada(rs.find((r) => r.statusCode !== 201));
  assert.equal(await Supplier.countDocuments({ clinic: clinicId }), 1);
});

test('editar una persona con la identificación de otra también lo explica', async () => {
  const { clinicId, userId } = await H.seedClinic();
  await Supplier.create({ ...datos, clinic: clinicId });
  const otra = await Supplier.create({ clinic: clinicId, ruc: '0999999999001', razonSocial: 'OTRA' });
  const r = await H.runController(suppliers.update,
    H.mockReq(clinicId, userId, { ruc: ' 1790000000001 ' }, { params: { id: String(otra._id) } }));
  assertDuplicada(r);
  assert.equal((await Supplier.findById(otra._id)).ruc, '0999999999001');
});

test('otro error de validación conserva su respuesta', async () => {
  const { clinicId, userId } = await H.seedClinic();
  const r = await H.runController(suppliers.create, H.mockReq(clinicId, userId, { ruc: '1790000000001' }));
  assert.equal(r.statusCode, 400);
  assert.match(r.payload.message, /razonSocial/);
});
