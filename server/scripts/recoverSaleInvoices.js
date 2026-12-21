#!/usr/bin/env node
// Recupera vínculos y facturas locales faltantes. No modifica cobros, stock,
// asientos, facturas rechazadas ni documentos que ya tienen XML firmado.
const { prepareSaleInvoiceStorage, ensureSaleInvoice } = require('../services/saleInvoice');
const Sale = require('../models/Sale');
const Invoice = require('../models/Invoice');

async function candidates(clinic) {
  return Sale.aggregate([
    { $match: { status: 'completada', ...(clinic ? { clinic: new (require('mongoose').Types.ObjectId)(String(clinic)) } : {}) } },
    { $lookup: { from: 'invoices', localField: '_id', foreignField: 'sale',
      pipeline: [{ $project: { estado: 1, signed: { $gt: [{ $strLenCP: { $ifNull: ['$xmlFirmado', ''] } }, 0] } } }], as: 'related' } },
    { $match: { $or: [{ related: { $size: 0 } }, { invoice: null },
      { related: { $elemMatch: { estado: { $in: ['PENDIENTE_EMISION', 'EN_COLA', 'ERROR'] }, signed: false } } },
      { $expr: { $not: { $in: ['$invoice', '$related._id'] } } },
    ] } },
    { $project: { _id: 1, saleNumber: 1 } },
    { $sort: { _id: 1 } },
  ]);
}

async function recoverSaleInvoices({ commit = false, clinic = null, prepareOnly = false, log = console.log } = {}) {
  const rows = await candidates(clinic);
  const result = { candidates: rows.length, linked: 0, pending: 0, imported: 0, failed: 0 };
  if (!commit) { log(JSON.stringify({ ...result, sales: rows.map((s) => s.saleNumber) })); return result; }
  await prepareSaleInvoiceStorage();
  for (const row of rows) {
    try {
      const sale = await Sale.findById(row._id);
      const local = await ensureSaleInvoice(sale);
      const invoice = local.estado === 'IMPORTADA' ? local
        : await require('../controllers/invoiceController').processSaleInvoice(sale._id, { prepareOnly });
      result.linked++;
      if (invoice.estado === 'IMPORTADA') result.imported++;
      if (!['AUTORIZADO', 'ANULADA', 'IMPORTADA'].includes(invoice.estado)) result.pending++;
      log(`${row.saleNumber}: ${invoice.numeroFactura} · ${invoice.estado}`);
    } catch (e) {
      const invoice = await Invoice.findOne({ sale: row._id });
      if (invoice) { result.linked++; result.pending++; }
      result.failed++;
      log(`${row.saleNumber}: ${invoice ? 'factura local conservada' : 'ERROR'} · ${e.message}`);
    }
  }
  log(JSON.stringify(result));
  return result;
}

if (require.main === module) {
  const { connect, disconnect, parseArgs } = require('./_common');
  (async () => {
    require('mongoose').set('autoIndex', false);
    await connect();
    try {
      const result = await recoverSaleInvoices({ ...parseArgs(), prepareOnly: process.argv.includes('--prepare-only') });
      if (result.failed) process.exitCode = 1;
    } finally { await disconnect(); }
  })().catch((e) => { console.error(e.message); process.exitCode = 1; });
}
module.exports = { candidates, recoverSaleInvoices };
