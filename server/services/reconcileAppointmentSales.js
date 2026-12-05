const Appointment = require('../models/Appointment');
const Sale = require('../models/Sale');
const Service = require('../models/AppointmentServiceItem');
const { ensureCompanyCache, companyOfClinicSync } = require('../utils/companies');
const id = (v) => String(v?._id || v || '');
const day = (v) => new Date(v).toLocaleDateString('en-CA', { timeZone: 'America/Guayaquil' });
const normalized = (v) => String(v || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]/g, '');

// Conciliación SOLO de lectura para métricas. No modifica ventas, citas ni comisiones.
// Se consideran también las citas de otros profesionales para evitar atribuir
// una venta al doctor filtrado por el mero hecho de haber ocultado al resto.
module.exports = async function reconcileAppointmentSales(appointments) {
  if (!appointments.length) return [];
  await ensureCompanyCache();
  const margin = 7 * 86400000;
  const dates = appointments.map((a) => +new Date(a.date));
  const min = new Date(Math.min(...dates) - margin);
  const max = new Date(Math.max(...dates) + margin);
  const patients = [...new Set(appointments.map((a) => id(a.patient)).filter(Boolean))];
  const candidates = await Appointment.find({ patient: { $in: patients }, date: { $gte: min, $lte: max }, status: { $in: ['asistida', 'completada'] } })
    .select('patient clinic date serviceItem serviceName additionalServices isCanje isCortesia').lean();
  const services = await Service.find({ _id: { $in: candidates.flatMap((a) => [a.serviceItem, ...(a.additionalServices || []).map((i) => i.serviceItem)]).filter(Boolean) } })
    .select('_id product name').lean();
  const serviceMap = new Map(services.map((s) => [id(s), s]));
  const sales = await Sale.find({ patient: { $in: patients }, status: 'completada', appointment: null, $or: [
    { date: { $gte: min, $lte: max } }, { date: null, createdAt: { $gte: min, $lte: max } },
  ] }).select('patient clinic date createdAt items total invoice').lean();
  const packages = await require('../models/PrepaidService').find({ sale: { $in: sales.map((v) => v._id) }, status: 'activo' }).select('sale').lean();
  const packageSales = new Set(packages.map((p) => id(p.sale)));
  const requested = new Set(appointments.map(id));
  const result = [];
  for (const sale of sales) {
    if (packageSales.has(id(sale))) continue;
    // Los paquetes tienen su asignación de sesiones; no se concilian por cercanía.
    const chosen = new Map();
    for (const item of sale.items || []) {
      if (item.prepaid || (item.category && !['servicio', 'programa'].includes(item.category))) continue;
      const possible = candidates.filter((a) => {
        if (a.isCanje || a.isCortesia || id(a.patient) !== id(sale.patient)) return false;
        const sameCompany = companyOfClinicSync(id(a.clinic)) && companyOfClinicSync(id(a.clinic)) === companyOfClinicSync(id(sale.clinic));
        if (id(a.clinic) !== id(sale.clinic) && !sameCompany) return false;
        if (Math.abs(new Date(`${day(a.date)}T12:00:00Z`) - new Date(`${day(sale.date || sale.createdAt)}T12:00:00Z`)) > margin) return false;
        return [{ serviceItem: a.serviceItem, name: a.serviceName }, ...(a.additionalServices || [])].some((s) => {
          const catalog = serviceMap.get(id(s.serviceItem));
          return (catalog?.product && id(catalog.product) === id(item.product)) || normalized(s.name || catalog?.name) === normalized(item.productName);
        });
      });
      const sameDay = possible.filter((a) => day(a.date) === day(sale.date || sale.createdAt));
      const unique = sameDay.length ? sameDay : possible;
      if (unique.length !== 1 || !requested.has(id(unique[0]))) continue;
      const appointmentId = id(unique[0]);
      if (!chosen.has(appointmentId)) chosen.set(appointmentId, []);
      chosen.get(appointmentId).push(item);
    }
    const originalTotal = (sale.items || []).reduce((sum, i) => sum + (Number(i.lineTotal) || Number(i.subtotal) || Number(i.unitPrice) * Number(i.quantity) || 0), 0);
    for (const [appointmentId, items] of chosen) {
      const subtotal = items.reduce((sum, i) => sum + (Number(i.lineTotal) || Number(i.subtotal) || Number(i.unitPrice) * Number(i.quantity) || 0), 0);
      result.push({ ...sale, appointment: appointmentId, items, total: originalTotal ? subtotal * Number(sale.total) / originalTotal : subtotal,
        reconciliation: 'Coincidencia única de paciente y servicio (hasta 7 días, misma empresa)' });
    }
  }
  return result;
};
