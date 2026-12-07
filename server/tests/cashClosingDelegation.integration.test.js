const test = require('node:test');
const assert = require('node:assert/strict');
const H = require('./_integrationHelpers');
const CashClosing = require('../models/CashClosing');
const Punto = require('../models/PuntoEmision');
const User = require('../models/User');
const Clinic = require('../models/Clinic');
const cash = require('../controllers/cashClosingController');
const { invalidateCompanyCache } = require('../utils/companies');
test.before(async () => H.startDb());
test.after(async () => { await H.stopDb(); invalidateCompanyCache(); });
test.beforeEach(async () => { await H.resetDb(); invalidateCompanyCache(); });
async function seed() {
  const { clinicId } = await H.seedClinic();
  const company = new H.mongoose.Types.ObjectId();
  await Clinic.create({ _id: clinicId, name: 'Central', company });
  const owner = await User.create({ name: 'Cajera', email: 'owner@t.com', password: 'secret123', clinics: [{ clinic: clinicId, role: 'cajero' }] });
  const point = await Punto.create({ clinic: clinicId, establecimiento: '001', codigo: '009', usuario: owner._id });
  const req = (user, role, box, extra = {}) => ({ ...H.mockReq(clinicId, user._id, { countedCash: 10, notes: 'Cierre por ausencia del encargado' }, { role, params: { id: String(box._id) }, ...extra }), user });
  const box = (extra = {}) => CashClosing.create({ clinic: clinicId, date: H.docDate(), openedAt: new Date(), openingBalance: 10, openedBy: owner._id, puntoEmision: point._id, status: 'ABIERTA', ...extra });
  return { clinicId, company, owner, point, req, box };
}
test('director general, superadmin, contabilidad y asistente cierran otra caja y conservan la autoría', async () => {
  const s = await seed();
  for (const [role, isSuperAdmin] of [['admin', false], ['cajero', true], ['contabilidad', false], ['asistente_contable', false]]) {
    const actor = await User.create({ name: `Reemplazo ${role} ${isSuperAdmin}`, email: `${role}-${isSuperAdmin}@t.com`, password: 'secret123', isSuperAdmin, clinics: [{ clinic: s.clinicId, role }] });
    const box = await s.box();
    const summary = await H.runController(cash.closingSummary, s.req(actor, role, box));
    assert.equal(summary.statusCode, 200, JSON.stringify(summary.payload));
    assert.equal(summary.payload.live.expectedCash, 10, 'el esperado corresponde a la caja elegida');
    const result = await H.runController(cash.close, s.req(actor, role, box));
    assert.equal(result.statusCode, 200, JSON.stringify(result.payload));
    const closed = await CashClosing.findById(box._id);
    assert.equal(closed.status, 'CERRADO');
    assert.equal(String(closed.openedBy), String(s.owner._id));
    assert.equal(String(closed.closedBy), String(actor._id));
    assert.equal(closed.difference, 0);
    const again = await H.runController(cash.close, s.req(actor, role, box));
    assert.equal(again.statusCode, 404, 'un reintento no crea un segundo cierre');
  }
});
test('administrador restringido, marketing y otro cajero no pueden cerrar cajas ajenas', async () => {
  const s = await seed();
  const box = await s.box();
  for (const role of ['administrador', 'marketing', 'cajero', 'doctor', 'call_center']) {
    const user = { _id: new H.mongoose.Types.ObjectId(), isSuperAdmin: false };
    for (const ctrl of [cash.close, cash.closingSummary]) {
      const r = await H.runController(ctrl, s.req(user, role, box));
      assert.equal(r.statusCode, 403, `${role}: ${JSON.stringify(r.payload)}`);
    }
  }
  assert.equal((await CashClosing.findById(box._id)).status, 'ABIERTA');
  const own = await H.runController(cash.close, s.req(s.owner, 'cajero', box));
  assert.equal(own.statusCode, 200);
});
test('no permite cerrar cajas de otra empresa; el aviso solo informa la caja del dueño con punto activo', async () => {
  const s = await seed();
  const box = await s.box();
  const actor = { _id: new H.mongoose.Types.ObjectId(), isSuperAdmin: true };
  const another = new H.mongoose.Types.ObjectId();
  await Clinic.create({ _id: another, name: 'Ajena', company: new H.mongoose.Types.ObjectId() });
  invalidateCompanyCache();
  const foreign = s.req(actor, 'admin', box);
  foreign.clinicId = another;
  assert.equal((await H.runController(cash.close, foreign)).statusCode, 404);
  const own = (await H.runController(cash.sessionStatus, s.req(s.owner, 'cajero', box))).payload;
  assert.equal(String(own.open._id), String(box._id));
  const other = (await H.runController(cash.sessionStatus, s.req(actor, 'admin', box))).payload;
  assert.equal(other.open, null, 'ver cajas ajenas no activa el aviso como si fueran propias');
  await H.runController(cash.close, s.req(actor, 'admin', box));
  assert.equal((await H.runController(cash.sessionStatus, s.req(s.owner, 'cajero', box))).payload.open, null);
});
