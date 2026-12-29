/**
 * DEPÓSITOS POR CAJA (29-12-2026). La empresa tiene 5 cajas repartidas en 3 sucursales y la
 * página de Depósitos solo veía el efectivo de la sucursal activa, todo junto. Ahora:
 *  - cada documento dice de qué caja es (la venta la guarda; el cobro, por quien lo registró);
 *  - se filtra por fecha y por caja, y lo importado de Contífico va aparte;
 *  - un depósito junta varias cajas, aunque sean de distintas sucursales: una papeleta, un
 *    movimiento de banco y un asiento en el libro de cada sucursal.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const H = require('./_integrationHelpers');

const Company = require('../models/Company');
const Clinic = require('../models/Clinic');
const User = require('../models/User');
const PuntoEmision = require('../models/PuntoEmision');
const InvoicingConfig = require('../models/InvoicingConfig');
const CashClosing = require('../models/CashClosing');
const CashDeposit = require('../models/CashDeposit');
const Sale = require('../models/Sale');
const Payment = require('../models/Payment');
const JournalEntry = require('../models/JournalEntry');
const BankAccount = require('../models/BankAccount');
const BankTransaction = require('../models/BankTransaction');
const deposits = require('../controllers/cashDepositController');
const cashPanel = require('../controllers/cashPanelController');
const sales = require('../controllers/saleController');
const { getAccount } = require('../utils/accountMap');
const { journalBalances } = require('../services/bankJournalLedger');
const { invalidateCompanyCache } = require('../utils/companies');

test.before(async () => { await H.startDb(); });
test.after(async () => { await H.stopDb(); });
test.beforeEach(async () => { await H.resetDb(); invalidateCompanyCache(); });

const run = (h, req) => H.runController(h, req);
const ok = (r) => { if (r.statusCode >= 400) throw new Error(`${r.statusCode}: ${JSON.stringify(r.payload)}`); return r.payload; };
const dia = (d) => new Date(d).toLocaleDateString('en-CA');
const hoy = () => dia(new Date());

/** Empresa con Central y Laboratorio, dos cajas y un banco (en Central). */
async function empresa() {
  const company = await Company.create({ name: 'Empresa', isDefault: true });
  const { clinicId: central, userId: contador } = await H.seedClinic();
  const { clinicId: lab } = await H.seedClinic();
  await Clinic.collection.insertMany([
    { _id: central, name: 'Central', active: true, company: company._id },
    { _id: lab, name: 'Laboratorio', active: true, company: company._id },
  ]);
  invalidateCompanyCache();
  await InvoicingConfig.create({ clinic: central, ruc: '1790012345001', razonSocial: 'Empresa' });
  const [ana, luis] = await User.collection.insertMany([
    { name: 'Ana', email: 'ana@x.ec' }, { name: 'Luis', email: 'luis@x.ec' },
  ]).then((r) => Object.values(r.insertedIds));
  const bancos = await getAccount(central, 'bancos');
  const bank = await BankAccount.create({ clinic: central, name: 'Pichincha', bank: 'Pichincha', accountNumber: '1', chartAccount: bancos._id });
  const vender = async (clinica, precio) => {
    const prod = await H.makeProduct(clinica, { name: 'Consulta', category: 'servicio', salePrice: precio, taxCategory: 'IVA_0', taxRate: 0 });
    return ok(await run(sales.createSale, H.mockReq(clinica, contador, {
      clientName: `Cliente ${precio}`, clientCedula: '9999999999999', paymentMethod: 'efectivo',
      items: [{ product: String(prod._id), quantity: 1, unitPrice: precio }],
    })));
  };
  const ventas = { a: await vender(central, 100), b: await vender(central, 40), c: await vender(lab, 25) };
  // Las cajas se crean después: vender con punto exige caja abierta y aquí no se prueba eso.
  const caja1 = await PuntoEmision.create({ clinic: central, establecimiento: '001', codigo: '001', nombre: 'Caja 1', usuario: ana });
  const caja2 = await PuntoEmision.create({ clinic: central, establecimiento: '003', codigo: '001', nombre: 'Caja 2', usuario: luis });
  await Sale.updateOne({ _id: ventas.a._id }, { puntoEmision: caja1._id });
  await Sale.updateOne({ _id: ventas.b._id }, { puntoEmision: caja1._id });
  await Sale.updateOne({ _id: ventas.c._id }, { puntoEmision: caja2._id });
  return { central, lab, contador, ana, luis, bank, ventas, caja1, caja2 };
}
const pedir = (e, query = {}, extra = {}) => run(deposits.pending, H.mockReq(e.central, e.contador, {}, { role: 'contabilidad', query: { porCaja: '1', ...query }, ...extra }));
const depositar = (e, docs, extra = {}, role = 'contabilidad') => run(deposits.create, H.mockReq(e.central, e.contador, {
  date: hoy(), bankAccount: String(e.bank._id), voucherNumber: 'PAP-1',
  items: docs.map((d) => ({ docModel: 'Sale', docRef: String(d._id) })), ...extra,
}, { role }));
const cobro = (clinic, extra) => ({
  clinic, number: `COB-${Math.random()}`, type: 'COBRO', method: 'EFECTIVO', status: 'REGISTRADO', date: new Date(), total: 10, partyName: 'X', ...extra,
});

test('lista el efectivo de todas las sucursales con la caja de cada documento', async () => {
  const e = await empresa();
  const r = ok(await pedir(e));
  assert.deepEqual(r.cajas.map((c) => [c.nombre, c.serie, c.usuario]), [['Caja 1', '001-001', 'Ana'], ['Caja 2', '003-001', 'Luis']]);
  const por = (c) => r.items.filter((i) => i.caja === String(c._id)).reduce((s, i) => s + i.amount, 0);
  assert.equal(por(e.caja1), 140);
  assert.equal(por(e.caja2), 25, 'la venta de Laboratorio también aparece');
  assert.equal(r.total, 165);
});

test('un administrador de sucursal solo ve y deposita el efectivo de la suya', async () => {
  const e = await empresa();
  const r = ok(await pedir(e, {}, { role: 'administrador' }));
  assert.equal(r.total, 140);
  const ajeno = await depositar(e, [e.ventas.c], {}, 'administrador');
  assert.equal(ajeno.statusCode, 400);
  assert.equal(await CashDeposit.countDocuments(), 0);
});

test('filtra por fecha con el día de Ecuador', async () => {
  const e = await empresa();
  // 20:30 en Ecuador ya es el día siguiente en UTC: tiene que salir en SU día.
  await Sale.collection.updateOne({ _id: new H.mongoose.Types.ObjectId(String(e.ventas.a._id)) }, { $set: { createdAt: new Date('2026-12-10T20:30:00-05:00') } });
  const del10 = ok(await pedir(e, { startDate: '2026-12-10', cutDate: '2026-12-10' }));
  const del11 = ok(await pedir(e, { startDate: '2026-12-11', cutDate: '2026-12-11' }));
  assert.equal(del10.items.filter((i) => String(i.docRef) === String(e.ventas.a._id)).length, 1);
  assert.equal(del11.items.filter((i) => String(i.docRef) === String(e.ventas.a._id)).length, 0);
});

test('el cobro es de la caja que tenía abierta quien lo registró; si no consta, de la suya', async () => {
  const e = await empresa();
  const ayer = new Date(Date.now() - 86400000);
  // Ana trabajó ayer con la Caja 2 (después le asignaron la 1).
  await CashClosing.create({ clinic: e.lab, date: ayer, openedAt: new Date(ayer - 3600000), closedAt: new Date(+ayer + 3600000), openedBy: e.ana, puntoEmision: e.caja2._id, status: 'CERRADO' });
  await Payment.collection.insertMany([
    cobro(e.central, { number: 'AYER', date: ayer, createdBy: e.ana }),
    cobro(e.central, { number: 'HOY', createdBy: e.ana }),
    cobro(e.central, { number: 'OTRO', createdBy: e.contador }),
  ]);
  const { items } = ok(await pedir(e));
  const caja = (n) => items.find((i) => i.number === n).caja;
  assert.equal(caja('AYER'), String(e.caja2._id));
  assert.equal(caja('HOY'), String(e.caja1._id));
  assert.equal(caja('OTRO'), 'sin-caja');
});

test('lo importado de Contífico se cuenta aparte y solo se trae si se pide', async () => {
  const e = await empresa();
  await Payment.collection.insertOne(cobro(e.central, { number: 'IMP-COB', createdBy: null }));
  await Sale.collection.insertOne({ clinic: e.central, saleNumber: 'IMP-1', status: 'completada', paymentMethod: 'efectivo', payments: [], total: 9, createdAt: new Date(), clientName: 'Viejo' });
  const sin = ok(await pedir(e));
  assert.equal(sin.importadas, 2);
  assert.equal(sin.items.length, 3);
  const con = ok(await pedir(e, { importadas: '1' }));
  assert.deepEqual(con.items.filter((i) => i.caja === 'importadas').map((i) => i.number).sort(), ['IMP-1', 'IMP-COB']);
});

test('un depósito con dos cajas de dos sucursales: una papeleta y un asiento por sucursal', async () => {
  const e = await empresa();
  const dep = ok(await depositar(e, [e.ventas.a, e.ventas.c]));
  assert.equal(dep.total, 125);
  assert.deepEqual(dep.items.map((i) => i.cajaNombre), ['Caja 1 (001-001)', 'Caja 2 (003-001)']);
  assert.deepEqual(dep.clinics.map(String).sort(), [e.central, e.lab].map(String).sort());

  // Banco: UN movimiento, en la sede del banco, por el total de la papeleta.
  const movs = await BankTransaction.find({ sourceModel: 'CashDeposit' });
  assert.deepEqual(movs.map((m) => [String(m.clinic), m.amount, m.voucherNumber]), [[String(e.central), 125, 'PAP-1']]);
  assert.equal((await BankAccount.findById(e.bank._id)).bookBalance, 125);
  // Libros: cada sucursal saca de SU caja lo que aportó y el mayor del banco suma el total.
  const asientos = await JournalEntry.find({ sourceModel: 'CashDeposit' });
  assert.deepEqual(asientos.map((a) => [String(a.clinic), a.totalDebit]).sort((x, y) => x[1] - y[1]), [[String(e.lab), 25], [String(e.central), 100]]);
  for (const [c, queda] of [[e.central, 40], [e.lab, 0]]) {
    const caja = await getAccount(c, 'caja');
    assert.equal((await journalBalances(c, [caja._id])).get(String(caja._id)) ?? 0, 40, 'la caja de la empresa queda con lo no depositado');
    const propio = await JournalEntry.aggregate([{ $match: { clinic: c } }, { $unwind: '$lines' }, { $match: { 'lines.account': caja._id } },
      { $group: { _id: null, s: { $sum: { $subtract: ['$lines.debit', '$lines.credit'] } } } }]);
    assert.equal(propio[0].s, queda);
    assert.ok((await H.assertLedgerBalanced(c)).balanced);
  }
  assert.equal((await journalBalances(e.central, [e.bank.chartAccount])).get(String(e.bank.chartAccount)), 125);

  const quedan = ok(await pedir(e));
  assert.deepEqual(quedan.items.map((i) => String(i.docRef)), [String(e.ventas.b._id)]);
  // Repetirlo con otra papeleta no deposita dos veces.
  assert.equal((await depositar(e, [e.ventas.c], { voucherNumber: 'PAP-2' })).statusCode, 400);
  // La venta de Laboratorio no se anula mientras está en un depósito registrado en Central.
  const anular = await run(sales.cancelSale, H.mockReq(e.lab, e.contador, {}, { params: { id: String(e.ventas.c._id) } }));
  assert.equal(anular.statusCode, 409, JSON.stringify(anular.payload));
});

test('el depósito de varias cajas se ve desde cada sucursal y se anula entero', async () => {
  const e = await empresa();
  const dep = ok(await depositar(e, [e.ventas.a, e.ventas.c]));
  const params = { params: { id: String(dep._id) } };
  const deLab = (role) => H.mockReq(e.lab, e.contador, { reason: 'x' }, { role, ...params });
  assert.equal(ok(await run(deposits.list, H.mockReq(e.lab, e.contador, {}, { role: 'administrador', query: { paged: '1', q: 'PAP-1', startDate: hoy(), endDate: hoy() } }))).items.length, 1);
  assert.equal(ok(await run(cashPanel.depositos, H.mockReq(e.lab, e.contador, {}, { role: 'cajero', query: { from: hoy(), to: hoy() } }))).items.length, 1);
  assert.deepEqual(ok(await run(deposits.get, deLab('contabilidad'))).journalEntries.map((j) => j.clinic.name).sort(), ['Central', 'Laboratorio']);

  // Un administrador de una sola sucursal no deshace lo que salió de otra.
  assert.equal((await run(deposits.void, deLab('administrador'))).statusCode, 403);
  ok(await run(deposits.void, deLab('contabilidad')));
  assert.equal((await BankAccount.findById(e.bank._id)).bookBalance, 0);
  assert.equal(ok(await pedir(e)).total, 165, 'todo vuelve a quedar pendiente');
  assert.equal(await JournalEntry.countDocuments({ sourceModel: 'CashDeposit', isReversed: true }), 2);
  for (const c of [e.central, e.lab]) assert.ok((await H.assertLedgerBalanced(c)).balanced);
});

test('el número de depósito no se repite entre sucursales', async () => {
  const e = await empresa();
  const uno = ok(await depositar(e, [e.ventas.a]));
  const dos = ok(await run(deposits.create, H.mockReq(e.lab, e.contador, {
    date: hoy(), bankAccount: String(e.bank._id), voucherNumber: 'PAP-9', items: [{ docModel: 'Sale', docRef: String(e.ventas.c._id) }],
  }, { role: 'cajero' })));
  assert.notEqual(uno.number, dos.number);
});
