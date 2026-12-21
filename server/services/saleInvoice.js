const Invoice = require('../models/Invoice');
const Sale = require('../models/Sale');
const { runInTransaction } = require('../utils/accounting');
const { breakdownFromSale } = require('../utils/invoiceTaxBreakdown');
const sid = (v) => String(v?._id || v || '');
let preparedDb;
let preparing;

// El índice anterior admitía solo una factura sin clave. Mantiene la unicidad
// fiscal y permite varias facturas locales todavía pendientes de preparación.
async function prepareSaleInvoiceStorage() {
  const db = Invoice.db.db;
  if (preparedDb === db) return;
  if (preparing) return preparing;
  preparing = (async () => {
    const collection = db.collection('invoices');
    const indexes = await collection.indexes().catch((e) => { if (e.code === 26) return []; throw e; });
    const old = indexes.find((i) => i.key.claveAcceso === 1 && Object.keys(i.key).length === 1);
    if (old && !old.sparse) await collection.dropIndex(old.name).catch((e) => { if (e.code !== 27) throw e; });
    await collection.createIndex({ claveAcceso: 1 }, { unique: true, sparse: true, name: 'claveAcceso_1' });
    preparedDb = db;
  })().finally(() => { preparing = null; });
  return preparing;
}

function chooseInvoice(sale, invoices) {
  const sameSale = invoices.filter((f) => sid(f.sale) === sid(sale));
  const linked = invoices.find((f) => sid(f) === sid(sale.invoice) && (!f.sale || sid(f.sale) === sid(sale)));
  if (linked) return linked;
  return sameSale.sort((a, b) => Number(!!a.reemplazadaPor) - Number(!!b.reemplazadaPor)
    || Number(b.estado === 'AUTORIZADO') - Number(a.estado === 'AUTORIZADO')
    || new Date(b.createdAt) - new Date(a.createdAt))[0] || null;
}

async function ensureSaleInvoice(sale, session) {
  if (!session) return runInTransaction(async (tx) => {
    const fresh = await Sale.findById(sale._id).session(tx);
    if (!fresh) throw new Error('Venta no encontrada');
    return ensureSaleInvoice(fresh, tx);
  });
  const invoices = await Invoice.find({ clinic: sale.clinic, $or: [{ sale: sale._id },
    ...(sale.invoice ? [{ _id: sale.invoice }] : [])] }).session(session);
  let invoice = chooseInvoice(sale, invoices);
  if (invoice && !invoice.sale) {
    invoice.sale = sale._id;
    await Invoice.updateOne({ _id: invoice._id, sale: null }, { $set: { sale: sale._id } }, { session });
  }
  if (!invoice) {
    const tb = breakdownFromSale(sale);
    const imported = /^(\d{3})-(\d{3})-(\d{9})$/.exec(String(sale.saleNumber || ''));
    [invoice] = await Invoice.create([{
      // Identidad estable para impedir dos facturas locales por recuperación concurrente.
      _id: sale._id, clinic: sale.clinic, sale: sale._id, costCenter: sale.costCenter || null,
      puntoEmision: sale.puntoEmision || null, estado: 'PENDIENTE_EMISION',
      razonSocialComprador: sale.clientName || 'CONSUMIDOR FINAL',
      identificacionComprador: sale.clientCedula || '9999999999999',
      emailComprador: sale.clientEmail || '', direccionComprador: sale.clientAddress || '',
      telefonoComprador: sale.clientPhone || '', totalSinImpuestos: tb.baseTotal,
      totalImpuesto: sale.taxAmount || 0, importeTotal: sale.total,
      totalDescuento: sale.discountTaxBase || 0, taxBreakdown: { ...tb, computed: true },
      balance: sale.balance || 0, paid: !!sale.paid, createdBy: sale.createdBy,
      // Una venta importada ya tiene número de documento: se recupera su
      // vínculo local sin emitir otra factura ni inventar autorización del SRI.
      ...(imported ? { estado: 'IMPORTADA', estab: imported[1], ptoEmi: imported[2], secuencial: imported[3],
        createdAt: sale.createdAt,
        fechaEmision: new Intl.DateTimeFormat('en-GB', { timeZone: 'America/Guayaquil' }).format(new Date(sale.createdAt)),
        errorUltimo: 'Documento histórico importado; autorización SRI no disponible en los datos de origen.' } : {}),
    }], { session });
  }
  if (sid(sale.invoice) !== sid(invoice)) {
    sale.invoice = invoice._id;
    await Sale.updateOne({ _id: sale._id }, { $set: { invoice: invoice._id } }, { session });
  }
  return invoice;
}

module.exports = { prepareSaleInvoiceStorage, ensureSaleInvoice, chooseInvoice };
