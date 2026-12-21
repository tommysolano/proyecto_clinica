const test = require('node:test');
const assert = require('node:assert/strict');
const { PassThrough } = require('node:stream');
const ExcelJS = require('exceljs');
const H = require('./_integrationHelpers');
const financial = require('../controllers/accountingReportsController');
const sales = require('../controllers/salesReportsController');
const txt = require('../controllers/sriSuperciasReportsController');
const { createEntry } = require('../utils/accounting');
const { normalizeSalePayments } = require('../services/salePayments');
const { statementBalance } = require('../services/financialStatementBalances');
const Chart = require('../models/ChartOfAccount');
const Sale = require('../models/Sale');
const Clinic = require('../models/Clinic');
const Company = require('../models/Company');
const CostCenter = require('../models/CostCenter');
const ServiceCategory = require('../models/ServiceCategory');

test.before(H.startDb);
test.after(H.stopDb);
test.beforeEach(H.resetDb);
const day = '2026-11-10';
const query = { startDate: '2026-11-01', endDate: '2026-11-30' };
const ok = (response) => { assert.equal(response.statusCode, 200, JSON.stringify(response.payload)); return response.payload; };
const req = (s, params = query, extra = {}) => H.mockReq(s.clinicId, s.userId, {}, { role: 'contabilidad', query: params, ...extra });

async function seed() {
  const s = await H.seedClinic({ date: new Date(`${day}T12:00:00-05:00`) });
  s.cash = await Chart.findOne({ clinic: s.clinicId, code: '1.1.01.01' });
  s.income = await Chart.findOne({ clinic: s.clinicId, code: '4.1.01' });
  s.discount = await Chart.findOne({ clinic: s.clinicId, code: '4.1.03' });
  s.tax = await Chart.create({ clinic: s.clinicId, code: '2.99.1', name: 'IVA prueba', type: 'PASIVO', nature: 'CREDITO' });
  return s;
}

async function book(s, { gross = 100, discount = 10, tax = 0, date = `${day}T12:00:00-05:00`, center = null } = {}) {
  return createEntry({ clinicId: s.clinicId, userId: s.userId, date: new Date(date), source: 'VENTA',
    lines: [
      { account: s.cash._id, debit: +(gross - discount + tax).toFixed(2), credit: 0, costCenter: center },
      { account: s.income._id, debit: 0, credit: gross, costCenter: center },
      ...(discount ? [{ account: s.discount._id, debit: discount, credit: 0, costCenter: center }] : []),
      ...(tax ? [{ account: s.tax._id, debit: 0, credit: tax, costCenter: center }] : []),
    ] });
}

test('ventas sin IVA, resultados, balance, indicadores, flujo y TXT restan descuentos', async () => {
  const s = await seed();
  await book(s, { gross: 11854.67, discount: 424.48, tax: 15.77 });
  const product = await H.makeProduct(s.clinicId, { category: 'servicio', unlimited: true });
  await Sale.create({ clinic: s.clinicId, saleNumber: 'AUDIT-LAB', status: 'completada',
    createdAt: new Date(`${day}T12:00:00-05:00`), subtotal: 11871.68, discountTotal: 425.72,
    discountTaxBase: 424.48, taxAmount: 15.77, total: 11445.96,
    payments: [{ method: 'efectivo', amount: 11445.96 }],
    items: [{ product: product._id, productName: 'Venta', quantity: 1, unitPrice: 11871.68,
      discount: 425.72, discountTaxBase: 424.48, taxBase: 11430.19,
      taxAmount: 15.77, subtotal: 11445.96, lineTotal: 11445.96 }] });
  const summary = ok(await H.runController(sales.summary, req(s)));
  const detail = ok(await H.runController(sales.report, req(s)));
  assert.equal(summary.general.subtotal, 11430.19);
  assert.equal(summary.general.discount, detail.resumen.descuento);
  assert.equal(summary.general.discount, 424.48);
  assert.equal(detail.detalle[0].descuento, summary.general.discount);
  assert.equal(summary.general.total, 11445.96);
  for (const breakdown of ['none', 'month', 'costCenter', 'clinic']) {
    const result = ok(await H.runController(financial.incomeStatement, req(s, { ...query, breakdown })));
    assert.equal(result.totalIngresos, summary.general.subtotal, breakdown);
    if (result.columns.length) assert.equal(+Object.values(result.porColumna).reduce((sum, c) => sum + c.totalIngresos, 0).toFixed(2), 11430.19);
  }
  const balance = ok(await H.runController(financial.balanceSheet, req(s, { date: query.endDate })));
  assert.equal(balance.utilidadEjercicio, 11430.19);
  assert.equal(balance.descuadre, 0);
  const indicators = ok(await H.runController(financial.financialIndicators, req(s)));
  assert.equal(indicators.resultados.ingresos, 11430.19);
  const flow = ok(await H.runController(financial.indirectCashFlow, req(s)));
  assert.equal(flow.result, 11430.19);
  let text;
  await txt.incomeStatementTxt(req(s), { setHeader() {}, send(value) { text = value; } });
  assert.match(text, /4\.1\.03\|-424\.48/);
  // El mayor no cambia su naturaleza: el descuento sigue siendo un saldo deudor.
  const ledger = ok(await H.runController(financial.accountFlow, req(s, query, { params: { accountId: String(s.discount._id) } })));
  assert.equal(ledger.summary.movement, 424.48);
});

test('las cuentas compensatorias de activo también restan en presentación', () => {
  assert.equal(statementBalance({ type: 'ACTIVO', nature: 'CREDITO' }, 0, 20), -20);
  assert.equal(statementBalance({ type: 'INGRESO', nature: 'DEBITO' }, 10, 0), -10);
});

test('centros y sedes consolidan todas las sucursales de la empresa y excluyen otras empresas', async () => {
  const central = await seed(), lab = await seed(), extension = await seed(), other = await seed();
  const company = await Company.create({ name: 'Empresa prueba' });
  const center = await CostCenter.create({ clinic: central.clinicId, code: '5', name: 'Laboratorio' });
  await Clinic.create([
    { _id: central.clinicId, name: 'Central', company: company._id },
    { _id: lab.clinicId, name: 'Laboratorio', company: company._id },
    { _id: extension.clinicId, name: 'Extension', company: company._id },
    { _id: other.clinicId, name: 'Ajena' },
  ]);
  await book(central, { gross: 100, discount: 0, center: center._id });
  await book(lab, { gross: 50, discount: 0 });
  await book(extension, { gross: 200, discount: 0 });
  await book(other, { gross: 999, discount: 0 });
  const base = { ...req(central), userClinicId: lab.clinicId, costCenterScope: { $in: [center._id] } };
  assert.equal(ok(await H.runController(financial.incomeStatement, base)).totalIngresos, 150);
  for (const breakdown of ['costCenter', 'clinic']) {
    const result = ok(await H.runController(financial.incomeStatement, { ...base, query: { ...query, breakdown } }));
    assert.equal(result.totalIngresos, 350);
  }
  assert.equal(ok(await H.runController(financial.indirectCashFlow, base)).result, 150);
  let text;
  await txt.incomeStatementTxt(base, { setHeader() {}, send(value) { text = value; } });
  assert.match(text, /4\.1\.01\|150\.00/);
});

test('todos los reportes incluyen el fin del mes de Ecuador aunque el servidor use UTC', async () => {
  const previous = process.env.TZ;
  process.env.TZ = 'UTC';
  try {
    const s = await seed();
    await book(s, { gross: 100, discount: 0, date: '2026-12-01T04:59:59Z' });
    await book(s, { gross: 999, discount: 0, date: '2026-12-01T05:00:00Z' });
    await book(s, { gross: 777, discount: 0, date: '2026-11-01T04:59:59Z' });
    assert.equal(ok(await H.runController(financial.incomeStatement, req(s))).totalIngresos, 100);
    assert.equal(ok(await H.runController(financial.indirectCashFlow, req(s))).result, 100);
  } finally {
    if (previous === undefined) delete process.env.TZ; else process.env.TZ = previous;
  }
});

test('anticipos utilizados y generados concilian sin contarlos como ingresos nuevos', () => {
  const p = normalizeSalePayments({ total: 75, balance: 0, advanceCreated: 3,
    payments: [{ method: 'tarjeta', amount: 68 }, { method: 'anticipo', amount: 10 }] });
  assert.equal(p.cobrado, 68);
  assert.equal(p.anticipoUtilizado, 10);
  assert.equal(p.anticipoGenerado, 3);
  assert.equal(p.liquidado, 75);
  assert.equal(p.porMetodo.anticipo, 10);
  assert.equal(p.cuadra, true);
});

test('resumen y Excel comparten descuentos sin IVA y los pagos mixtos reales', async () => {
  const s = await seed();
  await Sale.create({ clinic: s.clinicId, status: 'completada', createdAt: new Date(`${day}T12:00:00-05:00`),
    subtotal: 115, discountTotal: 11.5, discountTaxBase: 10, taxAmount: 13.5, total: 103.5,
    paymentMethod: 'mixto', payments: [{ method: 'efectivo', amount: 40 }, { method: 'transferencia', amount: 63.5 }] });
  const summary = ok(await H.runController(sales.summary, req(s)));
  assert.equal(summary.general.subtotal, 90);
  assert.equal(summary.general.discount, 10);
  assert.deepEqual(Object.fromEntries(summary.collections.map((c) => [c._id, c.total])), { transferencia: 63.5, efectivo: 40 });
  const stream = new PassThrough(), chunks = [];
  stream.on('data', (chunk) => chunks.push(chunk));
  stream.setHeader = () => {};
  await sales.exportReportExcel(req(s), stream);
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(Buffer.concat(chunks));
  const sheet = wb.getWorksheet('Ventas');
  const headers = sheet.getRow(1).values;
  assert.equal(sheet.getRow(2).getCell(headers.indexOf('Subtotal sin impuestos')).value, summary.general.subtotal);
  assert.equal(sheet.getRow(2).getCell(headers.indexOf('Descuento')).value, summary.general.discount);
});

test('una categoría sin productos no exporta todas las ventas por accidente', async () => {
  const s = await seed();
  await Sale.create({ clinic: s.clinicId, status: 'completada', createdAt: new Date(`${day}T12:00:00-05:00`),
    subtotal: 100, taxAmount: 0, total: 100 });
  const category = await ServiceCategory.create({ clinic: s.clinicId, name: 'Sin productos', products: [] });
  const request = req(s, { ...query, categories: String(category._id) });
  assert.equal(ok(await H.runController(sales.summary, request)).documentCount, 0);
  const stream = new PassThrough(), chunks = [];
  stream.on('data', (chunk) => chunks.push(chunk));
  stream.setHeader = () => {};
  await sales.exportSalesSheetExcel(request, stream);
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(Buffer.concat(chunks));
  const sheet = wb.getWorksheet('Ventas');
  assert.ok(sheet.rowCount <= 2, 'solo cabecera y, si corresponde, total cero');
});
