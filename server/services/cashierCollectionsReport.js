const Sale = require('../models/Sale');
const Payment = require('../models/Payment');
const JournalEntry = require('../models/JournalEntry');
const BankTransaction = require('../models/BankTransaction');
const PuntoEmision = require('../models/PuntoEmision');
const User = require('../models/User');
const Invoice = require('../models/Invoice');
const { sucursalSri } = require('./puntoEmision');
const { ecuadorBoundary } = require('./salesReportService');

const round = (n) => +Number(n || 0).toFixed(2);

// Same scope for all sources: archived documents by center plus new branch documents.
function reportScope(req, centerField = 'costCenter') {
  const clinics = req.companyClinicIds?.length ? req.companyClinicIds : [req.clinicId, req.userClinicId].filter(Boolean);
  const scope = { clinic: { $in: clinics } };
  if (req.costCenterScope && !req.companyClinicIds?.length) {
    scope.$or = [{ clinic: req.clinicId, [centerField]: req.costCenterScope }];
    if (req.userClinicId && String(req.userClinicId) !== String(req.clinicId)) scope.$or.push({ clinic: req.userClinicId });
  }
  return scope;
}

async function buildCashierCollectionsReport(req) {
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Guayaquil', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
  const start = ecuadorBoundary(req.query.startDate || `${today.slice(0, 7)}-01`);
  const end = ecuadorBoundary(req.query.endDate || today, true);
  const validDate = (value) => !value || (/^\d{4}-\d{2}-\d{2}$/.test(value)
    && new Date(`${value}T00:00:00Z`).toISOString().slice(0, 10) === value);
  if (!start || !end || !Number.isFinite(+start) || !Number.isFinite(+end)
    || !validDate(req.query.startDate) || !validDate(req.query.endDate) || end < start || end - start > 366 * 86400000) {
    throw Object.assign(new Error('Seleccione un rango válido de máximo 366 días'), { status: 400 });
  }
  const date = { $gte: start, $lte: end };
  const scope = reportScope(req);
  const pointClinics = await Promise.all(scope.clinic.$in.map((id) => sucursalSri(id)));
  const [sales, payments, directEntries, points, invoices] = await Promise.all([
    Sale.find({ $and: [scope, { status: 'completada', $or: [{ createdAt: date }, { 'payments.date': date }] }] })
      .select('clinic saleNumber total balance paymentMethod payments cashier createdBy createdAt items').lean(),
    Payment.find({ ...scope, type: 'COBRO', status: 'REGISTRADO', date })
      .select('clinic number date method total createdBy appointment advanceAmount').lean(),
    JournalEntry.find({ ...reportScope(req, 'lines.costCenter'), source: 'COBRO', sourceModel: 'Sale',
      sourceAction: /^COLLECT:/, status: 'CONTABILIZADO', isReversed: false, date })
      .select('clinic date sourceRef createdBy lines totalDebit').lean(),
    // Include assigned inactive points too: disabling a point must not erase its history.
    PuntoEmision.find({ clinic: { $in: pointClinics }, usuario: { $ne: null } })
      .select('clinic usuario establecimiento codigo activo').lean(),
    Invoice.find({ ...scope, estado: 'AUTORIZADO', createdAt: date, reemplazadaPor: null })
      .select('createdBy importeTotal total').lean(),
  ]);
  const [bankEntries, collectedSales] = await Promise.all([
    BankTransaction.find({ journalEntry: { $in: directEntries.map((j) => j._id) }, direction: 1 }).select('journalEntry').lean(),
    Sale.find({ ...scope, _id: { $in: directEntries.map((j) => j.sourceRef) }, status: 'completada' }).select('saleNumber').lean(),
  ]);
  const bankIds = new Set(bankEntries.map((b) => String(b.journalEntry)));
  const saleNumbers = new Map(collectedSales.map((s) => [String(s._id), s.saleNumber]));
  const events = [];
  const add = (date, cashier, method, amount, number, origin, clinic, attribution) => {
    const value = round(amount);
    if (value <= 0 || !date || date < start || date > end) return;
    events.push({ date, cashier: cashier ? String(cashier) : null, method, amount: value, number, origin, clinic: String(clinic), attribution });
  };
  for (const sale of sales) {
    const parts = sale.payments?.length ? sale.payments : [{ method: sale.paymentMethod, amount: Math.max(0, sale.total - (sale.balance || 0)) }];
    for (const p of parts) {
      if (!['efectivo', 'tarjeta', 'transferencia'].includes(p.method)) continue;
      add(p.date ? new Date(p.date) : sale.createdAt, sale.cashier || sale.createdBy,
        p.method.toUpperCase(), p.amount, sale.saleNumber, 'VENTA', sale.clinic, sale.cashier ? 'CAJERO_VENTA' : 'CREADOR_VENTA');
    }
  }
  for (const p of payments) add(p.date, p.createdBy, p.method, p.total, p.number,
    p.appointment ? 'ANTICIPO_CITA' : 'COBRO', p.clinic, 'REGISTRADO_POR');
  for (const j of directEntries) {
    if (!saleNumbers.has(String(j.sourceRef))) continue;
    add(j.date, j.createdBy, bankIds.has(String(j._id)) ? 'TRANSFERENCIA' : 'EFECTIVO',
      j.totalDebit || j.lines?.reduce((n, l) => n + Number(l.debit || 0), 0),
      saleNumbers.get(String(j.sourceRef)), 'COBRO_VENTA', j.clinic, 'REGISTRADO_POR');
  }
  const ids = [...new Set([...events.map((e) => e.cashier), ...points.map((p) => String(p.usuario)),
    ...sales.map((s) => String(s.cashier || s.createdBy || '')), ...invoices.map((i) => String(i.createdBy || ''))].filter(Boolean))];
  const users = await User.find({ _id: { $in: ids } }).select('name').lean();
  const names = new Map(users.map((u) => [String(u._id), u.name]));
  const pointsByUser = new Map();
  for (const p of points) {
    const id = String(p.usuario);
    if (!pointsByUser.has(id)) pointsByUser.set(id, []);
    pointsByUser.get(id).push({ clinic: String(p.clinic), series: `${p.establecimiento}-${p.codigo}`, active: p.activo });
  }
  const totals = new Map();
  const rowFor = (id) => {
    const key = id || 'SIN_ASIGNAR';
    if (!totals.has(key)) totals.set(key, { cashier: id || null, name: names.get(id) || (id ? 'Usuario no disponible' : 'Sin asignar'),
      isCashier: pointsByUser.has(id), points: pointsByUser.get(id) || [], count: 0, total: 0, byMethod: {}, invoiceCount: 0, invoicedTotal: 0 });
    return totals.get(key);
  };
  for (const id of pointsByUser.keys()) rowFor(id);
  for (const e of events) {
    const row = rowFor(e.cashier);
    row.count++;
    row.total = round(row.total + e.amount);
    row.byMethod[e.method] = round((row.byMethod[e.method] || 0) + e.amount);
    e.cashierName = row.name;
    e.isCashier = row.isCashier;
  }
  for (const invoice of invoices) {
    const row = rowFor(invoice.createdBy ? String(invoice.createdBy) : null);
    row.invoiceCount++;
    row.invoicedTotal = round(row.invoicedTotal + Number(invoice.importeTotal || invoice.total || 0));
  }
  // Sales amounts are a separate metric. Never assign a full invoice to each payment.
  const products = new Map();
  for (const s of sales) {
    if (s.createdAt < start || s.createdAt > end) continue;
    const cashier = String(s.cashier || s.createdBy || '');
    const owner = rowFor(cashier);
    for (const item of s.items || []) {
      const key = `${cashier}|${item.product || item.productCode || item.productName}`;
      const row = products.get(key) || { cashier: owner.cashier, cashierName: owner.name, isCashier: owner.isCashier,
        name: item.productName || item.productCode || 'Sin descripción', quantity: 0, total: 0 };
      row.quantity += Number(item.quantity || 0);
      row.total = round(row.total + Number(item.lineTotal || item.subtotal || 0));
      products.set(key, row);
    }
  }
  const rows = [...totals.values()].sort((a, b) => b.total - a.total || a.name.localeCompare(b.name));
  const summary = rows.filter((r) => r.isCashier);
  const otherSummary = rows.filter((r) => !r.isCashier && (r.count || r.invoiceCount || [...products.values()].some((p) => p.cashier === r.cashier)));
  const cashierTotal = round(summary.reduce((n, r) => n + r.total, 0));
  const otherTotal = round(otherSummary.reduce((n, r) => n + r.total, 0));
  return { startDate: start, endDate: end, total: round(cashierTotal + otherTotal), cashierTotal, otherTotal,
    summary, otherSummary, products: [...products.values()], events: events.sort((a, b) => b.date - a.date) };
}

module.exports = { buildCashierCollectionsReport };
