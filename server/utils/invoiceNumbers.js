const Invoice = require('../models/Invoice');
const id = (v) => String(v?._id || v || '');
function invoiceNumber(invoice) {
  if (!invoice?.estab || !invoice?.ptoEmi || !invoice?.secuencial) return null;
  return `${String(invoice.estab).padStart(3, '0')}-${String(invoice.ptoEmi).padStart(3, '0')}-${String(invoice.secuencial).padStart(9, '0')}`;
}
async function invoiceNumbers(sales) {
  if (!sales.length) return new Map();
  // SIN .sort() en la base (dic-2026): Mongo ordena los documentos COMPLETOS —con el XML
  // firmado— antes de recortar campos, y con un mes entero de ventas pasaba el límite de
  // 32 MB («Sort exceeded memory limit»): Métricas por profesional de noviembre fallaba.
  // Se traen solo los campos y se ordena aquí, la más reciente primero.
  const invoices = (await Invoice.find({ $or: [{ sale: { $in: sales.map((s) => s._id) } },
    { _id: { $in: sales.map((s) => s.invoice).filter(Boolean) } }], estado: { $ne: 'ANULADA' } })
    .select('_id sale estab ptoEmi secuencial estado createdAt').lean())
    .sort((a, b) => (new Date(b.createdAt || 0) - new Date(a.createdAt || 0)) || id(b._id).localeCompare(id(a._id)));
  const result = new Map();
  const byId = new Map(invoices.map((i) => [id(i), i]));
  const bySale = new Map();
  for (const invoice of invoices) if (!bySale.has(id(invoice.sale))) bySale.set(id(invoice.sale), invoice);
  for (const sale of sales) {
    const referenced = byId.get(id(sale.invoice));
    const invoice = referenced && (!referenced.sale || id(referenced.sale) === id(sale)) ? referenced : bySale.get(id(sale));
    result.set(id(sale), { invoiceId: invoice ? id(invoice) : null, invoiceNumber: invoiceNumber(invoice), invoiceStatus: invoice?.estado || null });
  }
  return result;
}
module.exports = { invoiceNumber, invoiceNumbers };
