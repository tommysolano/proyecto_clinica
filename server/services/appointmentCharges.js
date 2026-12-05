const Sale = require('../models/Sale');

const canSeeAppointmentCharges = (req) => !!req.user?.isSuperAdmin || ['admin', 'administrador', 'cajero', 'contabilidad', 'asistente_contable'].includes(req.role);

function summarizeAppointmentSales(sales) {
  if (!sales.length) return null;
  const ventas = sales.map((s) => ({
    _id: s._id, saleNumber: s.saleNumber, total: s.total, createdAt: s.createdAt,
    cobradoPor: s.createdBy?.name || '', additionalAppointmentCharge: !!s.additionalAppointmentCharge,
  }));
  return {
    ventas, total: Math.round(ventas.reduce((sum, s) => sum + Number(s.total || 0), 0) * 100) / 100,
    cobradoPor: [...new Set(ventas.map((s) => s.cobradoPor).filter(Boolean))],
  };
}

async function attachAppointmentCharges(req, appointments) {
  if (!appointments.length || !canSeeAppointmentCharges(req)) return appointments;
  const sales = await Sale.find({ appointment: { $in: appointments.map((a) => a._id) }, status: 'completada' })
    .select('appointment saleNumber total createdAt createdBy additionalAppointmentCharge').populate('createdBy', 'name').sort({ createdAt: 1, _id: 1 }).lean();
  const byAppointment = new Map();
  for (const s of sales) {
    const key = String(s.appointment);
    if (!byAppointment.has(key)) byAppointment.set(key, []);
    byAppointment.get(key).push(s);
  }
  return appointments.map((a) => ({ ...a, ...(byAppointment.has(String(a._id)) ? { cobro: summarizeAppointmentSales(byAppointment.get(String(a._id))) } : {}) }));
}

module.exports = { attachAppointmentCharges, summarizeAppointmentSales };
