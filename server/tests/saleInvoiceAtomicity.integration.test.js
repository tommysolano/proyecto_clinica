const test = require('node:test');
const assert = require('node:assert/strict');
const H = require('./_integrationHelpers');
const Sale = require('../models/Sale');
const Invoice = require('../models/Invoice');
const JournalEntry = require('../models/JournalEntry');
const InvoicingConfig = require('../models/InvoicingConfig');
const sales = require('../controllers/saleController');
const invoices = require('../controllers/invoiceController');
const { buildSalesReport } = require('../services/salesReportService');
test.before(H.startDb);
test.after(H.stopDb);
test.beforeEach(H.resetDb);

async function setup() {
  const { clinicId, userId } = await H.seedClinic();
  const product = await H.makeProduct(clinicId, { category: 'servicio', unlimited: true, salePrice: 25, taxCategory: 'IVA_0' });
  const body = { items: [{ product: product._id, quantity: 1, unitPrice: 25 }], paymentMethod: 'efectivo', idempotencyKey: 'venta-unica' };
  return { clinicId, userId, body, sell: () => H.runController(sales.createSale, H.mockReq(clinicId, userId, body)) };
}

test('sin configuración o con navegador cerrado, el cobro ya tiene su factura local y repetir no duplica', async () => {
  await Invoice.init();
  await Invoice.collection.dropIndex('claveAcceso_1');
  await Invoice.collection.createIndex({ claveAcceso: 1 }, { unique: true, name: 'claveAcceso_1' });
  const s = await setup();
  const result = await s.sell();
  assert.equal(result.statusCode, 201, JSON.stringify(result.payload));
  const sale = await Sale.findById(result.payload._id);
  const invoice = await Invoice.findById(sale.invoice);
  assert.equal(invoice.estado, 'PENDIENTE_EMISION');
  assert.equal(String(invoice.sale), String(sale._id));
  assert.equal(invoice.importeTotal, 25);
  assert.equal(invoice.totalSinImpuestos, 25);
  assert.match(invoice.errorUltimo, /Configuración SRI/);
  assert.equal(invoice.claveAcceso, undefined, 'no inventa una clave fiscal');
  assert.equal(await JournalEntry.countDocuments({ sourceModel: 'Sale' }), 1);
  assert.equal((await s.sell()).statusCode, 200);
  assert.equal(await Invoice.countDocuments(), 1);
  assert.equal(await Sale.countDocuments(), 1);
  assert.equal((await Invoice.collection.indexes()).find((i) => i.name === 'claveAcceso_1').sparse, true);
});

test('si no se puede guardar la factura tampoco quedan venta ni asientos del cobro', async () => {
  const s = await setup();
  const original = Invoice.create;
  Invoice.create = async () => { throw new Error('Fallo guardando factura local'); };
  try {
    const result = await s.sell();
    assert.equal(result.statusCode, 500);
    assert.equal(await Sale.countDocuments(), 0);
    assert.equal(await JournalEntry.countDocuments({ sourceModel: 'Sale' }), 0);
  } finally { Invoice.create = original; }
});

test('dos recuperaciones completan una sola factura, un solo número y mantienen el vínculo', async () => {
  const s = await setup();
  const sold = await s.sell();
  const id = sold.payload._id;
  const local = await Invoice.findOne({ sale: id });
  await InvoicingConfig.create({ clinic: s.clinicId, ruc: '0999999999001', razonSocial: 'Prueba', direccionMatriz: 'Central', establecimiento: '001', puntoEmision: '001', ambiente: '1', secuencial: 10 });
  await Promise.all([invoices.processSaleInvoice(id, { prepareOnly: true }), invoices.processSaleInvoice(id, { prepareOnly: true })]);
  const restored = await Invoice.findById(local._id);
  assert.equal(restored.secuencial, '000000010');
  assert.equal(restored.claveAcceso.length, 49);
  assert.equal(await Invoice.countDocuments({ sale: id }), 1);
  assert.equal((await InvoicingConfig.findOne()).secuencial, 11);
  assert.equal(String((await Sale.findById(id)).invoice), String(local._id));
  await invoices.processSaleInvoice(id, { prepareOnly: true });
  assert.equal((await InvoicingConfig.findOne()).secuencial, 11, 'repetir no consume otro número');
});

test('el reporte encuentra la factura por su venta aunque falte el enlace inverso', async () => {
  const s = await setup();
  const sold = await s.sell();
  const invoice = await Invoice.findOne({ sale: sold.payload._id });
  await Sale.updateOne({ _id: sold.payload._id }, { $unset: { invoice: 1 } });
  const report = await buildSalesReport(s.clinicId, {});
  assert.equal(report.documentos[0].facturaId, String(invoice._id));
  assert.equal(report.documentos[0].invoiceStatus, 'PENDIENTE_EMISION');
  const { ensureSaleInvoice } = require('../services/saleInvoice');
  await ensureSaleInvoice(await Sale.findById(sold.payload._id));
  assert.equal(await Invoice.countDocuments(), 1);
  assert.equal(String((await Sale.findById(sold.payload._id)).invoice), String(invoice._id));
});

test('anular la venta anula la factura local sin enviarla al SRI', async () => {
  const s = await setup();
  const sold = await s.sell();
  const result = await H.runController(sales.cancelSale, H.mockReq(s.clinicId, s.userId, {}, { params: { id: String(sold.payload._id) } }));
  assert.equal(result.statusCode, 200, JSON.stringify(result.payload));
  assert.equal((await Invoice.findOne({ sale: sold.payload._id })).estado, 'ANULADA');
  await assert.rejects(invoices.processSaleInvoice(sold.payload._id), /anulada/);
});

test('recuperación histórica: restaura el documento importado y numera una sola vez la venta local', async () => {
  const s = await setup();
  const sold = await s.sell();
  await Invoice.deleteMany({ sale: sold.payload._id });
  await Sale.updateOne({ _id: sold.payload._id }, { $unset: { invoice: 1 } });
  const imported = await Sale.create({ clinic: s.clinicId, saleNumber: '001-002-000000123', status: 'completada', subtotal: 30, taxableSubtotal: 30, subtotal0: 30, taxAmount: 0, total: 30, items: [], createdBy: s.userId, createdAt: H.docDate(-30) });
  await InvoicingConfig.create({ clinic: s.clinicId, ruc: '0999999999001', razonSocial: 'Prueba', establecimiento: '001', puntoEmision: '001', ambiente: '1', secuencial: 10 });
  const { recoverSaleInvoices } = require('../scripts/recoverSaleInvoices');
  const dry = await recoverSaleInvoices({ log: () => {} });
  assert.equal(dry.candidates, 2);
  assert.equal(await Invoice.countDocuments(), 0, 'el diagnóstico no escribe');
  const first = await recoverSaleInvoices({ commit: true, prepareOnly: true, log: () => {} });
  assert.equal(first.failed, 0);
  assert.equal(first.linked, 2);
  assert.equal(first.imported, 1);
  const historical = await Invoice.findOne({ sale: imported._id });
  assert.equal(historical.numeroFactura, '001-002-000000123');
  assert.equal(historical.estado, 'IMPORTADA');
  assert.equal(historical.createdAt.toISOString(), imported.createdAt.toISOString(), 'conserva el período del documento histórico');
  assert.equal(historical.claveAcceso, undefined, 'no inventa autorización para documentos importados');
  assert.equal(historical.xmlFirmado, null);
  await recoverSaleInvoices({ commit: true, prepareOnly: true, log: () => {} });
  assert.equal(await Invoice.countDocuments(), 2);
  assert.equal((await InvoicingConfig.findOne()).secuencial, 11, 'no gasta secuenciales por recuperar importadas ni por repetir');
});
