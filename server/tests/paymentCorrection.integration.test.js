const test = require('node:test');
const assert = require('node:assert/strict');
const H = require('./_integrationHelpers');
const correction = require('../controllers/cashPaymentCorrectionController');
const saleController = require('../controllers/saleController');
const cash = require('../controllers/cashClosingController');
const Sale = require('../models/Sale');
const CashClosing = require('../models/CashClosing');
const CreditCard = require('../models/CreditCard');
const JournalEntry = require('../models/JournalEntry');
const BankAccount = require('../models/BankAccount');
const BankTransaction = require('../models/BankTransaction');
const FiscalPeriod = require('../models/FiscalPeriod');
require('../models/Invoice');
const Clinic = require('../models/Clinic');
const { invalidateCompanyCache } = require('../utils/companies');
const { getAccount } = require('../utils/accountMap');

test.before(H.startDb);
test.after(async () => { invalidateCompanyCache(); await H.stopDb(); });
test.beforeEach(async () => { invalidateCompanyCache(); await H.resetDb(); });

async function seed(payments = [{ method: 'efectivo', amount: 100 }]) {
  const { clinicId, userId } = await H.seedClinic();
  await Clinic.create({ _id: clinicId, name: 'Central', company: new H.mongoose.Types.ObjectId() });
  invalidateCompanyCache();
  const box = await CashClosing.create({ clinic: clinicId, date: new Date(), openedAt: new Date(Date.now() - 60000),
    openedBy: userId, openingBalance: 0, status: 'ABIERTA' });
  const product = await H.makeProduct(clinicId, { category: 'servicio', unlimited: true, salePrice: 100, taxCategory: 'IVA_0', taxRate: 0 });
  const result = await H.runController(saleController.createSale, H.mockReq(clinicId, userId, {
    items: [{ product: product._id, quantity: 1 }], payments,
  }));
  assert.equal(result.statusCode, 201, JSON.stringify(result.payload));
  const sale = await Sale.findById(result.payload._id);
  const card = await CreditCard.create({ clinic: clinicId, name: 'Datafast', pos: [{ code: '1', name: 'Caja' }] });
  const req = (body = {}, extra = {}) => ({ ...H.mockReq(clinicId, userId, {
    operationId: `operation-${new H.mongoose.Types.ObjectId()}`, expectedRevision: 0,
    paymentIndex: 0, method: 'tarjeta', creditCard: String(card._id), cardPos: String(card.pos[0]._id),
    cardType: 'DEBITO', reason: 'Se cobró tarjeta y se registró efectivo por error', ...body,
  }, { role: 'cajero', params: { id: String(box._id), saleId: String(sale._id) } }), ...extra });
  return { clinicId, userId, box, sale, card, req };
}

test('efectivo a tarjeta conserva factura y venta, reclasifica y registra autor e historial', async () => {
  const s = await seed();
  const invoice = new H.mongoose.Types.ObjectId();
  const snapshot = { _id: invoice, clinic: s.clinicId, estado: 'AUTORIZADO', xmlAutorizado: '<autorizacion>sin cambios</autorizacion>' };
  await H.mongoose.connection.collection('invoices').insertOne(snapshot);
  await Sale.updateOne({ _id: s.sale._id }, { invoice });
  const original = await JournalEntry.findById(s.sale.journalEntry).lean();
  const req = s.req({ cardLote: '23', cardVoucher: '455' });
  req.user.name = 'Cajera';
  const result = await H.runController(correction.correct, req);
  assert.equal(result.statusCode, 200, JSON.stringify(result.payload));
  const saved = await Sale.findById(s.sale._id);
  assert.equal(saved.paymentMethod, 'tarjeta');
  assert.equal(saved.payments[0].cardTypeSnapshot, 'DEBITO');
  assert.equal(saved.total, s.sale.total);
  assert.equal(saved.balance, s.sale.balance);
  assert.equal(saved.paid, s.sale.paid);
  assert.equal(String(saved.invoice), String(invoice));
  assert.deepEqual(await H.mongoose.connection.collection('invoices').findOne({ _id: invoice }), snapshot);
  assert.deepEqual(await JournalEntry.findById(s.sale.journalEntry).lean(), original);
  assert.equal(saved.paymentCorrections[0].byName, 'Cajera');
  assert.equal(saved.paymentCorrections[0].before.method, 'efectivo');
  assert.equal(saved.paymentCorrections[0].after.method, 'tarjeta');
  assert.equal(await H.accountBalanceByCode(s.clinicId, '1.1.01.01'), 0);
  assert.equal(await H.accountBalanceByCode(s.clinicId, '1.1.02.02'), 100);
  assert.ok((await H.assertLedgerBalanced(s.clinicId)).balanced);
  assert.equal((await H.runController(correction.correct, req)).statusCode, 200, 'reintento idempotente');
  assert.equal((await Sale.findById(s.sale._id)).paymentCorrections.length, 1);
  assert.equal((await H.runController(correction.correct, { ...req, body: { ...req.body, reason: 'Otro motivo para el mismo identificador' } })).statusCode, 409);
  const stale = await H.runController(correction.correct, s.req({ method: 'efectivo' }));
  assert.equal(stale.statusCode, 409);
  const panel = await require('../services/cashPanel').construirPanel(s.clinicId, {});
  assert.equal(panel.diferencia, 0, JSON.stringify(panel));
});

test('una caja cerrada recalcula faltante y conserva contado sin reabrirse', async () => {
  const s = await seed();
  const closed = await H.runController(cash.close, H.mockReq(s.clinicId, s.userId, { countedCash: 0 }, { role: 'admin', params: { id: String(s.box._id) } }));
  assert.equal(closed.statusCode, 200, JSON.stringify(closed.payload));
  const before = await CashClosing.findById(s.box._id);
  assert.equal(before.difference, -100);
  const result = await H.runController(correction.correct, s.req());
  assert.equal(result.statusCode, 200, JSON.stringify(result.payload));
  const after = await CashClosing.findById(s.box._id);
  assert.equal(after.status, 'CERRADO');
  assert.equal(after.countedCash, 0);
  assert.equal(after.expectedCash, 0);
  assert.equal(after.difference, 0);
  assert.equal(after.byMethod.tarjeta, 100);
  assert.equal((await JournalEntry.findById(before.journalEntry)).isReversed, true);
  assert.equal(await H.accountBalanceByCode(s.clinicId, '1.1.01.01'), 0);
  const faltante = await getAccount(s.clinicId, 'faltanteCaja');
  assert.equal(await H.accountBalanceByCode(s.clinicId, faltante.code), 0);
});

test('roles autorizados corrigen otras cajas, cajero solo propia y empresa aislada', async () => {
  const s = await seed();
  for (const role of ['admin', 'administrador', 'contabilidad', 'asistente_contable']) {
    const user = { _id: new H.mongoose.Types.ObjectId(), name: role };
    const result = await H.runController(correction.options, s.req({}, { role, user }));
    assert.equal(result.statusCode, 200, JSON.stringify(result.payload));
  }
  for (const role of ['cajero', 'marketing', 'doctor']) {
    const result = await H.runController(correction.correct, s.req({}, { role, user: { _id: new H.mongoose.Types.ObjectId() } }));
    assert.equal(result.statusCode, 403, role);
  }
  const superadmin = await H.runController(correction.options, s.req({}, { role: 'doctor', user: { _id: new H.mongoose.Types.ObjectId(), isSuperAdmin: true } }));
  assert.equal(superadmin.statusCode, 200);
  const other = await Clinic.create({ name: 'Otra empresa', company: new H.mongoose.Types.ObjectId() });
  invalidateCompanyCache();
  assert.equal((await H.runController(correction.options, s.req({}, { role: 'admin', clinicId: other._id }))).statusCode, 404);
  const wrongBox = await CashClosing.create({ clinic: s.clinicId, openedAt: new Date(Date.now() + 60000), date: new Date(), status: 'ABIERTA' });
  assert.equal((await H.runController(correction.correct, s.req({}, { role: 'admin', params: { id: String(wrongBox._id), saleId: String(s.sale._id) } }))).statusCode, 404);
});

test('pago mixto conserva crédito, saldo y total; anulación posterior revierte también reclasificaciones', async () => {
  const s = await seed([{ method: 'efectivo', amount: 30 }, { method: 'credito', amount: 70 }]);
  const result = await H.runController(correction.correct, s.req());
  assert.equal(result.statusCode, 200, JSON.stringify(result.payload));
  const saved = await Sale.findById(s.sale._id);
  assert.equal(saved.balance, 70);
  assert.equal(saved.paymentMethod, 'mixto');
  assert.equal(saved.payments[1].method, 'credito');
  assert.equal(saved.payments[1].amount, 70);
  assert.equal((await H.runController(correction.correct, s.req({ paymentIndex: 1, expectedRevision: 1 }))).statusCode, 400);
  const canceled = await H.runController(saleController.cancelSale, H.mockReq(s.clinicId, s.userId, {}, { params: { id: String(s.sale._id) } }));
  assert.equal(canceled.statusCode, 200, JSON.stringify(canceled.payload));
  assert.equal(await H.accountBalanceByCode(s.clinicId, '1.1.01.01'), 0);
  assert.equal(await H.accountBalanceByCode(s.clinicId, '1.1.02.02'), 0);
  assert.equal(await H.accountBalanceByCode(s.clinicId, '1.1.02.01'), 0);
});

test('transferencias actualizan banco y conciliación impide corregir hasta deshacerla', async () => {
  const s = await seed();
  const bankAccount = await getAccount(s.clinicId, 'bancos');
  const bank = await BankAccount.create({ clinic: s.clinicId, name: 'Banco', bank: 'Banco', accountNumber: '123', chartAccount: bankAccount._id });
  const first = await H.runController(correction.correct, s.req({ method: 'transferencia', bankAccount: String(bank._id), reference: '111' }));
  assert.equal(first.statusCode, 200, JSON.stringify(first.payload));
  assert.equal((await BankAccount.findById(bank._id)).bookBalance, 100);
  const tx = await BankTransaction.findOne({ sourceRef: s.sale._id, voided: false });
  await BankTransaction.updateOne({ _id: tx._id }, { reconciled: true });
  assert.equal((await H.runController(correction.correct, s.req({ method: 'efectivo', expectedRevision: 1 }))).statusCode, 409);
  assert.equal((await Sale.findById(s.sale._id)).paymentRevision, 1);
  await BankTransaction.updateOne({ _id: tx._id }, { reconciled: false });
  const next = await H.runController(correction.correct, s.req({ method: 'efectivo', expectedRevision: 1 }));
  assert.equal(next.statusCode, 200, JSON.stringify(next.payload));
  assert.equal((await BankTransaction.findById(tx._id)).voided, true);
  assert.equal((await BankAccount.findById(bank._id)).bookBalance, 0);
  assert.equal(await H.accountBalanceByCode(s.clinicId, '1.1.01.01'), 100);
  assert.equal(await H.accountBalanceByCode(s.clinicId, '1.1.01.03'), 0);
});

test('validación y período cerrado dejan datos y contabilidad intactos', async () => {
  const s = await seed();
  for (const body of [{ reason: '' }, { method: 'credito' }, { creditCard: String(new H.mongoose.Types.ObjectId()) },
    { cardPos: String(new H.mongoose.Types.ObjectId()) }, { cardDeferredType: 'SIN_INTERES', cardType: 'CREDITO', cardDeferredMonths: 0 }]) {
    assert.equal((await H.runController(correction.correct, s.req(body))).statusCode, 400, JSON.stringify(body));
  }
  await FiscalPeriod.updateMany({ clinic: s.clinicId }, { status: 'CERRADO' });
  const blocked = await H.runController(correction.correct, s.req());
  assert.notEqual(blocked.statusCode, 200, JSON.stringify(blocked.payload));
  assert.equal((await Sale.findById(s.sale._id)).paymentRevision, 0);
  assert.equal(await H.accountBalanceByCode(s.clinicId, '1.1.01.01'), 100);
});

test('corrección delegada por punto se atribuye a la caja original y no a la caja del administrador', async () => {
  const s = await seed();
  const Punto = require('../models/PuntoEmision');
  const ownerPoint = await Punto.create({ clinic: s.clinicId, establecimiento: '001', codigo: '001', usuario: s.userId });
  const actor = { _id: new H.mongoose.Types.ObjectId(), name: 'Administradora' };
  const actorPoint = await Punto.create({ clinic: s.clinicId, establecimiento: '001', codigo: '002', usuario: actor._id });
  await CashClosing.updateOne({ _id: s.box._id }, { puntoEmision: ownerPoint._id });
  await Sale.updateOne({ _id: s.sale._id }, { puntoEmision: ownerPoint._id });
  const actorBox = await CashClosing.create({ clinic: s.clinicId, date: new Date(), openedAt: s.box.openedAt,
    openedBy: actor._id, puntoEmision: actorPoint._id, status: 'ABIERTA', openingBalance: 10 });
  const first = await H.runController(correction.correct, s.req({}, { role: 'administrador', user: actor }));
  assert.equal(first.statusCode, 200, JSON.stringify(first.payload));
  const beforeClose = await H.runController(cash.closingSummary, H.mockReq(s.clinicId, actor._id, {}, { role: 'admin', params: { id: String(actorBox._id) } }));
  assert.equal(beforeClose.statusCode, 200, JSON.stringify(beforeClose.payload));
  assert.equal(beforeClose.payload.live.expectedCash, 10, 'otra caja no absorbe la corrección firmada por su propietario');
  const changed = await CashClosing.findById(s.box._id);
  assert.equal(changed.expectedCash, 0);
  const back = await H.runController(correction.correct, s.req({ method: 'efectivo', expectedRevision: 1 }, { role: 'contabilidad', user: actor }));
  assert.equal(back.statusCode, 200, JSON.stringify(back.payload));
  assert.equal((await CashClosing.findById(s.box._id)).expectedCash, 100);
  const entry = await JournalEntry.findOne({ sourceRef: s.sale._id, sourceAction: 'PAYMENT_CORRECTION:2' });
  assert.equal(String(entry.createdBy), String(actor._id));
  assert.equal(String(entry.cashOwner), String(s.userId));
});

test('depósitos y lotes vigentes impiden modificar el cobro vinculado', async () => {
  const s = await seed();
  const CashDeposit = require('../models/CashDeposit');
  const CreditCardBatch = require('../models/CreditCardBatch');
  const depositId = new H.mongoose.Types.ObjectId();
  await CashDeposit.collection.insertOne({ _id: depositId, clinic: s.clinicId, status: 'REGISTRADO' });
  await Sale.updateOne({ _id: s.sale._id }, { cashDeposit: depositId });
  const blocked = await H.runController(correction.correct, s.req());
  assert.equal(blocked.statusCode, 409, JSON.stringify(blocked.payload));
  await CashDeposit.updateOne({ _id: depositId }, { status: 'ANULADO' });
  const batchId = new H.mongoose.Types.ObjectId();
  await CreditCardBatch.collection.insertOne({ _id: batchId, clinic: s.clinicId, status: 'ABIERTO', vouchers: [{ sale: s.sale._id }] });
  assert.equal((await H.runController(correction.correct, s.req())).statusCode, 409);
  await CreditCardBatch.updateOne({ _id: batchId }, { status: 'ANULADO' });
  assert.equal((await H.runController(correction.correct, s.req())).statusCode, 200);
});

test('dos correcciones simultáneas solo aplican una reclasificación', async () => {
  const s = await seed();
  const results = await Promise.all([H.runController(correction.correct, s.req()), H.runController(correction.correct, s.req())]);
  assert.deepEqual(results.map((r) => r.statusCode).sort(), [200, 409], JSON.stringify(results));
  assert.equal((await Sale.findById(s.sale._id)).paymentCorrections.length, 1);
  assert.equal(await H.accountBalanceByCode(s.clinicId, '1.1.01.01'), 0);
  assert.equal(await H.accountBalanceByCode(s.clinicId, '1.1.02.02'), 100);
});

test('rutas autorizan los cinco perfiles y rechazan marketing; asistentes no están restringidos aquí', () => {
  const router = require('../routes/cashClosings');
  for (const method of ['get', 'post']) {
    const guard = router.stack.find((l) => l.route?.path === '/:id/sales/:saleId/payment-method' && l.route.methods[method]).route.stack[0].handle;
    for (const role of ['cajero', 'admin', 'administrador', 'contabilidad', 'asistente_contable', 'marketing']) {
      let status;
      guard({ user: {}, role }, { status(c) { status = c; return this; }, json() {} }, () => { status = 200; });
      assert.equal(status, role === 'marketing' ? 403 : 200, role);
    }
  }
  assert.equal(require('../middleware/asistenteContable').restrictedAssistantApi('/api/cash-closings/x/sales/y/payment-method', 'POST'), false);
});

test('intercambia los importes de efectivo y tarjeta de un cobro dividido y cuadra la caja cerrada', async () => {
  const s = await seed([{ method: 'efectivo', amount: 30 }, { method: 'tarjeta', amount: 70 }]);
  const closed = await H.runController(cash.close, H.mockReq(s.clinicId, s.userId, { countedCash: 70 }, { params: { id: String(s.box._id) } }));
  assert.equal(closed.statusCode, 200, JSON.stringify(closed.payload));
  assert.equal((await CashClosing.findById(s.box._id)).difference, 40);
  const tarjeta = { method: 'tarjeta', amount: 30, creditCard: String(s.card._id), cardType: 'CREDITO', cardLote: '9' };
  const result = await H.runController(correction.correct, s.req({ payments: [{ method: 'efectivo', amount: 70 }, tarjeta] }));
  assert.equal(result.statusCode, 200, JSON.stringify(result.payload));
  const saved = await Sale.findById(s.sale._id);
  assert.deepEqual(saved.payments.map((p) => [p.method, p.amount]), [['efectivo', 70], ['tarjeta', 30]]);
  assert.equal(saved.paymentMethod, 'mixto');
  assert.equal(saved.total, s.sale.total);
  assert.equal(saved.cardLote, '9');
  assert.equal(await H.accountBalanceByCode(s.clinicId, '1.1.01.01'), 70);
  assert.equal(await H.accountBalanceByCode(s.clinicId, '1.1.02.02'), 30);
  const box = await CashClosing.findById(s.box._id);
  assert.equal(box.expectedCash, 70);
  assert.equal(box.difference, 0);
  assert.equal(box.byMethod.efectivo, 70);
  assert.equal(box.byMethod.tarjeta, 30);
  assert.equal((await H.assertLedgerBalanced(s.clinicId)).balanced, true);
});

test('un cobro único se reparte en varios, se vuelve a unir y anular la venta deja todo en cero', async () => {
  const s = await seed();
  const bank = await BankAccount.create({ clinic: s.clinicId, name: 'Banco', bank: 'Banco', accountNumber: '123',
    chartAccount: (await getAccount(s.clinicId, 'bancos'))._id });
  const transfer = (amount, reference) => ({ method: 'transferencia', amount, bankAccount: String(bank._id), reference });
  const first = await H.runController(correction.correct, s.req({ payments: [{ method: 'efectivo', amount: 20 },
    { method: 'tarjeta', amount: 50, creditCard: String(s.card._id), cardType: 'DEBITO' }, transfer(30, 'A1')] }));
  assert.equal(first.statusCode, 200, JSON.stringify(first.payload));
  assert.equal(await H.accountBalanceByCode(s.clinicId, '1.1.01.01'), 20);
  assert.equal(await H.accountBalanceByCode(s.clinicId, '1.1.02.02'), 50);
  assert.equal(await H.accountBalanceByCode(s.clinicId, '1.1.01.03'), 30);
  assert.equal((await BankAccount.findById(bank._id)).bookBalance, 30);

  // La transferencia conciliada no estorba mientras no se toque (ni reenviándola igual).
  const tx = await BankTransaction.findOne({ sourceRef: s.sale._id, voided: false });
  await BankTransaction.updateOne({ _id: tx._id }, { reconciled: true });
  const second = await H.runController(correction.correct, s.req({ expectedRevision: 1, payments: [{ method: 'efectivo', amount: 70 }, transfer(30, 'A1')] }));
  assert.equal(second.statusCode, 200, JSON.stringify(second.payload));
  assert.equal((await BankTransaction.findById(tx._id)).voided, false);
  assert.equal(await BankTransaction.countDocuments({ sourceRef: s.sale._id }), 1);
  assert.equal(await H.accountBalanceByCode(s.clinicId, '1.1.02.02'), 0);
  const blocked = await H.runController(correction.correct, s.req({ expectedRevision: 2, payments: [{ method: 'efectivo', amount: 80 }, transfer(20, 'A1')] }));
  assert.equal(blocked.statusCode, 409, JSON.stringify(blocked.payload));
  await BankTransaction.updateOne({ _id: tx._id }, { reconciled: false });

  // Partir la transferencia en dos del mismo banco no mueve el mayor, pero sí el libro de bancos.
  const split = await H.runController(correction.correct, s.req({ expectedRevision: 2, payments: [{ keepIndex: 0 }, transfer(15, 'B'), transfer(15, 'B')] }));
  assert.equal(split.statusCode, 200, JSON.stringify(split.payload));
  assert.equal(split.payload.correction.journalEntry, null);
  assert.equal((await BankAccount.findById(bank._id)).bookBalance, 30);
  const joined = await H.runController(correction.correct, s.req({ expectedRevision: 3, payments: [{ method: 'efectivo', amount: 100 }] }));
  assert.equal(joined.statusCode, 200, JSON.stringify(joined.payload));
  assert.equal((await Sale.findById(s.sale._id)).paymentMethod, 'efectivo');
  assert.equal((await BankAccount.findById(bank._id)).bookBalance, 0);
  assert.equal(await BankTransaction.countDocuments({ sourceRef: s.sale._id, voided: false }), 0);
  assert.equal(await H.accountBalanceByCode(s.clinicId, '1.1.01.01'), 100);
  assert.equal(await H.accountBalanceByCode(s.clinicId, '1.1.01.03'), 0);

  const canceled = await H.runController(saleController.cancelSale, H.mockReq(s.clinicId, s.userId, {}, { params: { id: String(s.sale._id) } }));
  assert.equal(canceled.statusCode, 200, JSON.stringify(canceled.payload));
  for (const code of ['1.1.01.01', '1.1.02.02', '1.1.01.03']) assert.equal(await H.accountBalanceByCode(s.clinicId, code), 0, code);
});

test('el reparto debe sumar lo cobrado, conserva el crédito y respeta la tarjeta ya liquidada', async () => {
  const s = await seed([{ method: 'efectivo', amount: 20 }, { method: 'credito', amount: 40 }, { method: 'tarjeta', amount: 40 }]);
  const efectivo = (amount) => ({ method: 'efectivo', amount });
  for (const payments of [[], [efectivo(100)], [efectivo(59.99)], [efectivo(70), efectivo(-10)], [efectivo(0), efectivo(60)],
    [{ keepIndex: 0 }, { keepIndex: 0 }], [{ keepIndex: 1 }], [{ keepIndex: 0 }, { keepIndex: 2 }], [null],
    [{ method: 'credito', amount: 60 }]]) {
    const bad = await H.runController(correction.correct, s.req({ payments }));
    assert.equal(bad.statusCode, 400, `${JSON.stringify(payments)} ${JSON.stringify(bad.payload)}`);
  }
  const settlement = new H.mongoose.Types.ObjectId();
  const CardSettlement = require('../models/CardSettlement');
  await CardSettlement.collection.insertOne({ _id: settlement, clinic: s.clinicId, status: 'CONTABILIZADO', sourceSales: [{ sale: s.sale._id, paymentIndex: 2 }] });
  const bank = await BankAccount.create({ clinic: s.clinicId, name: 'Banco', bank: 'Banco', accountNumber: '123',
    chartAccount: (await getAccount(s.clinicId, 'bancos'))._id });
  const transfer = { method: 'transferencia', amount: 5, bankAccount: String(bank._id), reference: 'X' };
  const kept = await H.runController(correction.correct, s.req({ payments: [efectivo(15), { keepIndex: 2 }, transfer] }));
  assert.equal(kept.statusCode, 200, JSON.stringify(kept.payload));
  const saved = await Sale.findById(s.sale._id);
  assert.deepEqual(saved.payments.map((p) => p.method), ['efectivo', 'credito', 'tarjeta', 'transferencia']);
  assert.equal(saved.balance, 40);
  const moved = await H.runController(correction.correct, s.req({ expectedRevision: 1, payments: [efectivo(25), { method: 'tarjeta', amount: 35, creditCard: String(s.card._id) }] }));
  assert.equal(moved.statusCode, 409, JSON.stringify(moved.payload));
  await CardSettlement.collection.updateOne({ _id: settlement }, { $set: { status: 'ANULADO' } });
  // Una corrección con el formato anterior (pantalla en caché) sigue funcionando después de un reparto.
  const legacy = await H.runController(correction.correct, s.req({ expectedRevision: 1, paymentIndex: 3, method: 'efectivo' }));
  assert.equal(legacy.statusCode, 200, JSON.stringify(legacy.payload));
  assert.equal(await H.accountBalanceByCode(s.clinicId, '1.1.01.01'), 20);
  assert.equal(await H.accountBalanceByCode(s.clinicId, '1.1.02.02'), 40);
  assert.equal(await H.accountBalanceByCode(s.clinicId, '1.1.02.01'), 40);
});
