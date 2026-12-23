const Sale = require('../models/Sale');
const { appointmentQuery, salesByAppointment } = require('./saleAppointmentLinks');

const canSeeAppointmentCharges = (req) => !!req.user?.isSuperAdmin || ['admin', 'administrador', 'cajero', 'contabilidad', 'asistente_contable'].includes(req.role);

function summarizeAppointmentSales(sales) {
  if (!sales.length) return null;
  const ventas = sales.map((s) => ({
    _id: s._id, saleNumber: s.saleNumber, total: s.total, createdAt: s.createdAt,
    invoiceTotal: s.invoiceTotal ?? s.total, clientName: s.clientName,
    balance: Number(s.balance || 0), paymentStatus: s.paymentEvidenceStatus === 'INCOMPLETA' ? 'Por verificar' : Number(s.balance || 0) > 0.01 || s.paid === false ? 'Pendiente de pago' : 'Pagada',
    invoice: s.invoice ? { _id: s.invoice._id, number: s.invoice.estab && s.invoice.ptoEmi && s.invoice.secuencial ? `${s.invoice.estab}-${s.invoice.ptoEmi}-${String(s.invoice.secuencial).padStart(9, '0')}` : 'Pendiente de emisión' } : null,
    items: (s.items || []).map((i) => ({ product: i.product, name: i.productName, quantity: i.quantity })),
    cobradoPor: s.createdBy?.name || '', additionalAppointmentCharge: !!s.additionalAppointmentCharge,
  }));
  return {
    ventas, total: Math.round(ventas.reduce((sum, s) => sum + Number(s.total || 0), 0) * 100) / 100,
    cobradoPor: [...new Set(ventas.map((s) => s.cobradoPor).filter(Boolean))],
  };
}

async function attachAppointmentCharges(req, appointments) {
  if (!appointments.length || !canSeeAppointmentCharges(req)) return appointments;
  const sales = await Sale.find({ ...appointmentQuery(appointments.map((a) => a._id)), status: 'completada' })
    .select('appointment items invoice patient clientName saleNumber total balance paid paymentEvidenceStatus createdAt createdBy additionalAppointmentCharge').populate('invoice', 'estab ptoEmi secuencial').populate('createdBy', 'name').sort({ createdAt: 1, _id: 1 }).lean();
  const byAppointment = new Map();
  for (const s of salesByAppointment(sales, appointments.map((a) => a._id))) {
    const key = String(s.appointment);
    if (!byAppointment.has(key)) byAppointment.set(key, []);
    byAppointment.get(key).push(s);
  }
  const serviceIds = appointments.flatMap((a) => [a.serviceItem, ...(a.additionalServices || []).map((s) => s.serviceItem)])
    .filter(Boolean).map((s) => s._id || s);
  const services = await require('../models/AppointmentServiceItem').find({ _id: { $in: serviceIds } }).select('product').lean();
  const productOf = new Map(services.map((s) => [String(s._id), String(s.product || '')]));
  const result = appointments.map((a) => {
    const views = byAppointment.get(String(a._id));
    if (!views) return a;
    const cobro = summarizeAppointmentSales(views);
    const available = new Map();
    for (const v of views) for (const item of v.items || []) {
      const key = String(item.product);
      available.set(key, (available.get(key) || 0) + Number(item.quantity || 0));
    }
    cobro.cubreTodo = true;
    for (const service of [a.serviceItem, ...(a.additionalServices || []).map((s) => s.serviceItem)].filter(Boolean)) {
      if (require('../utils/appointmentValue').tipoSinCobroDelServicio(a, service)) continue;
      const product = productOf.get(String(service._id || service));
      if (!product) continue; // Older unlinked catalog entries retain their existing behavior.
      const count = available.get(product) || 0;
      if (count < 1) cobro.cubreTodo = false;
      else available.set(product, count - 1);
    }
    return { ...a, cobro };
  });
  return require('./prepaidReceiptCoverage').attachPrepaidReceipts(req, result);
}

module.exports = { attachAppointmentCharges, summarizeAppointmentSales };
