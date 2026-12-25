const test = require('node:test');
const assert = require('node:assert/strict');
const { gzipSync } = require('node:zlib');
const H = require('./_integrationHelpers');
const Product = require('../models/Product');
const Record = require('../models/ContificoRecord');
const Clinic = require('../models/Clinic');
const { repair, planRepairs } = require('../scripts/repairContificoDisabledProducts');
const { contificoProductStatus } = require('../utils/contificoProductStatus');
const { Projector } = require('../scripts/migrateContificoProject');
const ctrl = require('../controllers/productController');
const { invalidateCompanyCache } = require('../utils/companies');

test.before(H.startDb);
test.after(async () => { await H.stopDb(); invalidateCompanyCache(); });
test.beforeEach(async () => { await H.resetDb(); invalidateCompanyCache(); });

async function archive(clinic, product, estado = 'I') {
  return Record.create({ clinic, entity: 'product', externalId: product.code,
    checksum: product.code, payloadCompressed: gzipSync(JSON.stringify({ codigo: product.code, estado })),
    projection: { status: 'PROJECTED', links: [{ model: 'Product', ref: product._id }] } });
}

test('la proyección importa los inactivos como visibles e inhabilitados', async () => {
  assert.deepEqual(contificoProductStatus({ estado: 'I' }), { active: true, disabled: true });
  assert.deepEqual(contificoProductStatus({ estado: 'A' }), { active: true, disabled: false });
  assert.deepEqual(contificoProductStatus({}), { active: true, disabled: false });
  const { clinicId } = await H.seedClinic();
  const projector = new Projector({ clinic: { _id: clinicId }, commit: true });
  projector.records = async (entity) => entity === 'product' ? [{
    _id: new H.mongoose.Types.ObjectId(), externalId: 'src',
    payload: { codigo: 'FOLIP01', nombre: 'FORMULA DRENADOR RENAL', tipo: 'PRO', estado: 'I', cantidad_stock: 15 },
  }] : [];
  projector.mark = async () => {};
  await projector.products();
  const saved = await Product.findOne({ clinic: clinicId, code: 'FOLIP01' }).lean();
  assert.equal(saved.active, true);
  assert.equal(saved.disabled, true);
  assert.equal(saved.stock, 15);
});

test('la reparación respeta la empresa y el origen; es idempotente y conserva existencias', async () => {
  const { clinicId, userId } = await H.seedClinic();
  const foreign = new H.mongoose.Types.ObjectId();
  await Clinic.collection.insertMany([
    { _id: clinicId, company: new H.mongoose.Types.ObjectId() },
    { _id: foreign, company: new H.mongoose.Types.ObjectId() },
  ]);
  const old = await H.makeProduct(clinicId, { code: 'FOLIP01', name: 'FORMULA RENAL', active: false, stock: 15 });
  const manual = await H.makeProduct(clinicId, { code: 'MANUAL', active: false });
  const deleted = await H.makeProduct(clinicId, { code: 'DELETED', active: false });
  const other = await H.makeProduct(foreign, { code: 'OTHER', active: false });
  await archive(clinicId, old);
  await archive(clinicId, deleted, 'A');
  await archive(foreign, other);
  const dry = await repair({ clinicId });
  assert.equal(dry.candidates, 1);
  assert.equal((await Product.findById(old._id)).active, false);
  const result = await repair({ clinicId, commit: true });
  assert.equal(result.modified, 1);
  const fs = require('node:fs/promises');
  const backup = JSON.parse(await fs.readFile(result.backup, 'utf8'));
  assert.equal(backup.products[0].active, false);
  await fs.unlink(result.backup);
  const updated = await Product.findById(old._id).lean();
  assert.equal(updated.active, true);
  assert.equal(updated.disabled, true);
  assert.equal(updated.stock, 15);
  for (const p of [manual, deleted, other]) assert.equal((await Product.findById(p._id)).active, false);
  assert.equal((await repair({ clinicId, commit: true })).modified, 0);
  const list = async (query) => H.runController(ctrl.getProducts, H.mockReq(clinicId, userId, {}, { query }));
  assert.equal((await list({ search: 'FOLIP01', includeDisabled: 'true' })).payload.length, 1);
  assert.equal((await list({ search: 'FOLIP01' })).payload.length, 0);
});

test('no restaura enlaces con código distinto o estados de origen contradictorios', () => {
  const p = { _id: 'id', code: 'CODE', active: false };
  const r = (codigo, estado) => ({ payload: { codigo, estado }, projection: { links: [{ model: 'Product', ref: 'id' }] } });
  assert.deepEqual(planRepairs([r('OTHER', 'I')], [p]), []);
  assert.deepEqual(planRepairs([r('CODE', 'I'), r('CODE', 'A')], [p]), []);
});
