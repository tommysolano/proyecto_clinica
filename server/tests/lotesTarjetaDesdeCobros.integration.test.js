/**
 * LOTES DE TARJETA ARMADOS DESDE LOS COBROS (dic-2026).
 *
 * La página de Lotes salía vacía aunque hubiera cobros con tarjeta: el lote había que crearlo
 * a mano. Ahora sale de los cobros, con las columnas de Contífico (RECAP, POS, red, fechas,
 * vales, cobrado, liquidado, diferencia y estado).
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const H = require('./_integrationHelpers');

const batches = require('../controllers/creditCardBatchController');
const CardSettlement = require('../models/CardSettlement');
const CreditCard = require('../models/CreditCard');
const Sale = require('../models/Sale');

test.before(async () => { await H.startDb(); });
test.after(async () => { await H.stopDb(); });
test.beforeEach(async () => { await H.resetDb(); });

let n = 0;
async function venta(clinicId, fecha, payments, extra = {}) {
  n += 1;
  const total = payments.reduce((s, p) => s + p.amount, 0);
  return Sale.create({
    clinic: clinicId, saleNumber: `V-${String(n).padStart(6, '0')}`, clientName: 'Paciente', subtotal: total, subtotal0: total, taxAmount: 0,
    total, paymentMethod: 'tarjeta', status: 'completada', createdAt: new Date(fecha),
    payments: payments.map((p) => ({ method: 'tarjeta', date: new Date(fecha), ...p })), ...extra,
  });
}
async function lotes(clinicId, userId, query = {}) {
  const r = await H.runController(batches.recaps, H.mockReq(clinicId, userId, {}, { query }));
  assert.ok(r.statusCode < 400, JSON.stringify(r.payload));
  return r.payload;
}
const liquidacion = (clinicId, code, extra) => CardSettlement.create({
  clinic: clinicId, code, issueDate: new Date('2026-12-20T17:00:00Z'), status: 'CONTABILIZADO', ...extra,
});

test('los cobros con tarjeta aparecen solos, agrupados por lote', async () => {
  const { clinicId, userId } = await H.seedClinic();
  const card = await CreditCard.create({ clinic: clinicId, name: 'Datafast', brand: 'OTRA', acquirer: 'Datafast' });
  await venta(clinicId, '2026-12-11T15:00:00Z', [{ amount: 800, cardLote: '1444', creditCard: card._id }]);
  // 20:30 del día 12 en Ecuador ya es 13 en UTC: el lote tiene que decir 12.
  await venta(clinicId, '2026-12-13T01:30:00Z', [{ amount: 8.33, cardLote: '001444' }]);
  // Dos tarjetas de lotes distintos y una parte en efectivo en la misma venta.
  await venta(clinicId, '2026-12-14T15:00:00Z', [
    { amount: 10, cardLote: '1445', creditCard: card._id }, { amount: 5, method: 'efectivo' }, { amount: 20, cardLote: '1446', creditCard: card._id },
  ]);
  await venta(clinicId, '2026-12-14T15:00:00Z', [{ amount: 99, cardLote: '1446' }], { status: 'anulada' });

  const { items, stats, pagination } = await lotes(clinicId, userId);
  assert.deepEqual(items.map((l) => [l.recap, l.vales, l.totalCobrado]), [['001446', 1, 20], ['001445', 1, 10], ['001444', 2, 808.33]]);
  const l = items[2];
  assert.deepEqual([l.pos, l.red, l.desde, l.hasta], ['Datafast', 'Datafast', '2026-12-11', '2026-12-12']);
  assert.deepEqual([l.totalLiquidado, l.diferencia, l.estadoLabel], [0, 808.33, 'Pendiente (Faltante)']);
  assert.equal(pagination.total, 3);
  assert.equal(stats.totalCobrado, 838.33);
  assert.deepEqual(stats.redes, ['Datafast']);
});

test('el mismo número en otra sucursal o meses después es otro lote', async () => {
  const { clinicId, userId } = await H.seedClinic();
  const otra = await H.seedClinic();
  await venta(clinicId, '2026-09-01T15:00:00Z', [{ amount: 10, cardLote: '1207' }]);
  await venta(clinicId, '2026-12-08T15:00:00Z', [{ amount: 30, cardLote: '1207' }]);
  await venta(otra.clinicId, '2026-12-08T15:00:00Z', [{ amount: 156, cardLote: '1207' }]);
  const { items } = await lotes(clinicId, userId);
  assert.deepEqual(items.map((l) => l.totalCobrado), [30, 10]);
});

test('liquidado, faltante y sobrante salen de las liquidaciones contabilizadas', async () => {
  const { clinicId, userId } = await H.seedClinic();
  const v = {};
  for (const [lote, amount] of [['1', 50], ['2', 31.66], ['3', 40], ['4', 14.89], ['5', 9.35], ['6', 70]]) {
    // eslint-disable-next-line no-await-in-loop
    v[lote] = await venta(clinicId, '2026-12-15T15:00:00Z', [{ amount, cardLote: lote }]);
  }
  const segunda3 = await venta(clinicId, '2026-12-15T16:00:00Z', [{ amount: 60, cardLote: '3' }]);
  const src = (s, amount) => ({ sale: s._id, paymentIndex: 0, amount });
  await liquidacion(clinicId, 'L1', { totalDeposit: 50, transactions: [{ recap: '000001', deposit: 50 }], sourceSales: [src(v[1], 50)] });
  // El adquirente depositó un centavo más.
  await liquidacion(clinicId, 'L2', { totalDeposit: 31.67, transactions: [{ recap: '2', deposit: 31.67 }], sourceSales: [src(v[2], 31.66)] });
  // Solo una de las dos ventas del lote 3.
  await liquidacion(clinicId, 'L3', { totalDeposit: 60, transactions: [{ recap: '3', deposit: 60 }], sourceSales: [src(segunda3, 60)] });
  await liquidacion(clinicId, 'L4', { status: 'BORRADOR', totalDeposit: 14.89, transactions: [{ recap: '4', deposit: 14.89 }], sourceSales: [src(v[4], 14.89)] });
  // Digitada a mano, sin cargar las ventas; y otra anulada, que no cuenta.
  await liquidacion(clinicId, 'L5', { totalDeposit: 9.35, transactions: [{ recap: '5', date: new Date('2026-12-18T17:00:00Z'), deposit: 9.35 }] });
  await liquidacion(clinicId, 'L6', { status: 'ANULADO', totalDeposit: 70, transactions: [{ recap: '6', deposit: 70 }], sourceSales: [src(v[6], 70)] });

  const { items } = await lotes(clinicId, userId);
  const de = (recap) => items.find((l) => l.recap === recap.padStart(6, '0'));
  const resumen = (l) => [l.totalLiquidado, l.diferencia, l.estadoLabel];
  assert.deepEqual(resumen(de('1')), [50, 0, 'Liquidado']);
  assert.deepEqual(resumen(de('2')), [31.67, -0.01, 'Pendiente (Sobrante)']);
  assert.deepEqual(resumen(de('3')), [60, 40, 'Pendiente (Faltante)']);
  assert.deepEqual(de('3').vouchers.map((x) => x.liquidacion || null), [null, 'L3']);
  assert.deepEqual(resumen(de('4')), [0, 14.89, 'Pendiente (Faltante)']);
  assert.deepEqual(de('4').borradores, ['L4']);
  assert.deepEqual(resumen(de('5')), [9.35, 0, 'Liquidado']);
  assert.deepEqual(resumen(de('6')), [0, 70, 'Pendiente (Faltante)']);

  const pendientes = await lotes(clinicId, userId, { estado: 'PENDIENTE' });
  assert.deepEqual(pendientes.items.map((l) => l.recap).sort(), ['000002', '000003', '000004', '000006']);
});

test('una liquidación de varios lotes reparte lo de cada uno', async () => {
  const { clinicId, userId } = await H.seedClinic();
  const a = await venta(clinicId, '2026-12-15T15:00:00Z', [{ amount: 10, cardLote: '10' }]);
  const b = await venta(clinicId, '2026-12-16T15:00:00Z', [{ amount: 25, cardLote: '11' }]);
  await liquidacion(clinicId, 'L', {
    totalDeposit: 35, transactions: [{ recap: '', deposit: 35 }],
    sourceSales: [{ sale: a._id, paymentIndex: 0, amount: 10 }, { sale: b._id, paymentIndex: 0, amount: 25 }],
  });
  const { items } = await lotes(clinicId, userId);
  assert.deepEqual(items.map((l) => [l.totalLiquidado, l.estado]), [[25, 'LIQUIDADO'], [10, 'LIQUIDADO']]);
});

test('los cobros traídos de Contífico salen solo si se piden y no como pendientes', async () => {
  const { clinicId, userId } = await H.seedClinic();
  await venta(clinicId, '2026-07-21T12:00:00Z', [{ amount: 24.65, cardLote: '1087' }], { idempotencyKey: 'contifico:abc' });
  assert.equal((await lotes(clinicId, userId)).items.length, 0);
  const { items } = await lotes(clinicId, userId, { importadas: '1' });
  assert.equal(items[0].estadoLabel, 'Gestionado en Contífico');
});

test('filtra por recap, documento y fechas', async () => {
  const { clinicId, userId } = await H.seedClinic();
  const a = await venta(clinicId, '2026-12-01T15:00:00Z', [{ amount: 10, cardLote: '1201' }]);
  await venta(clinicId, '2026-12-03T15:00:00Z', [{ amount: 20, cardLote: '1203' }]);
  const recaps = async (q) => (await lotes(clinicId, userId, q)).items.map((l) => l.recap);
  assert.deepEqual(await recaps({ recap: '001201' }), ['001201']);
  assert.deepEqual(await recaps({ documento: a.saleNumber }), ['001201']);
  assert.deepEqual(await recaps({ desde: '2026-12-02', hasta: '2026-12-03' }), ['001203']);
  assert.deepEqual(await recaps({ red: 'Medianet' }), []);
});
