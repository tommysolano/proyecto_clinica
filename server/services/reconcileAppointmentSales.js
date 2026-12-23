const Appointment = require('../models/Appointment');
const Sale = require('../models/Sale');
const Service = require('../models/AppointmentServiceItem');
const { tipoSinCobroDelServicio } = require('../utils/appointmentValue');
const { ensureCompanyCache, companyOfClinicSync } = require('../utils/companies');
const id = (v) => String(v?._id || v || '');
const day = (v) => new Date(v).toLocaleDateString('en-CA', { timeZone: 'America/Guayaquil' });
const normalized = (v) => String(v || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]/g, '');

// Conciliación de lectura para métricas y comisiones. No modifica documentos.
// Se consideran también las citas de otros profesionales para evitar atribuir
// una venta al doctor filtrado por el mero hecho de haber ocultado al resto.
module.exports = async function reconcileAppointmentSales(appointments) {
  if (!appointments.length) return [];
  await ensureCompanyCache();
  const margin = 7 * 86400000;
  const dates = appointments.map((a) => +new Date(a.date));
  const firstDay = new Date(`${day(Math.min(...dates))}T00:00:00-05:00`);
  const lastDay = new Date(`${day(Math.max(...dates))}T23:59:59.999-05:00`);
  const min = new Date(+firstDay - margin);
  const max = new Date(+lastDay + margin);
  const patients = [...new Set(appointments.map((a) => id(a.patient)).filter(Boolean))];
  // Una venta del extremo del margen también puede corresponder a otra cita
  // siete días más allá. Consultarlas evita que el filtro de doctor o fecha
  // haga desaparecer competidores y convierta una coincidencia ambigua en única.
  const [candidates, sales] = await Promise.all([
    Appointment.find({ patient: { $in: patients }, date: { $gte: new Date(+min - margin), $lte: new Date(+max + margin) }, status: { $in: ['asistida', 'completada'] } })
      .select('patient clinic date serviceItem serviceName additionalServices isCanje isCortesia noChargeServices').lean(),
    Sale.find({ patient: { $in: patients }, status: 'completada', appointment: null, $or: [
      { date: { $gte: min, $lte: max } }, { date: null, createdAt: { $gte: min, $lte: max } },
    ] }).select('patient clinic date createdAt items total invoice').lean(),
  ]);
  const [services, packages] = await Promise.all([Service.find({ _id: { $in: candidates.flatMap((a) => [a.serviceItem, ...(a.additionalServices || []).map((i) => i.serviceItem)]).filter(Boolean) } })
    .select('_id product name').lean(),
  require('../models/PrepaidService').find({ sale: { $in: sales.map((v) => v._id) }, status: 'activo' }).select('sale').lean(),
  ]);
  const serviceMap = new Map(services.map((s) => [id(s), s]));
  const candidatesByPatient = new Map();
  for (const a of candidates) {
    const patientId = id(a.patient);
    const company = companyOfClinicSync(id(a.clinic));
    const services = [{ serviceItem: a.serviceItem, name: a.serviceName }, ...(a.additionalServices || [])]
      .filter((s) => !tipoSinCobroDelServicio(a, s.serviceItem))
      .map((s) => ({ product: id(serviceMap.get(id(s.serviceItem))?.product), name: normalized(s.name || serviceMap.get(id(s.serviceItem))?.name) }));
    const candidate = { ...a, company, day: day(a.date), services };
    candidate.calendarTime = +new Date(`${candidate.day}T12:00:00Z`);
    if (!candidatesByPatient.has(patientId)) candidatesByPatient.set(patientId, []);
    candidatesByPatient.get(patientId).push(candidate);
  }
  const packageSales = new Set(packages.map((p) => id(p.sale)));
  const requested = new Set(appointments.map(id));
  const result = [];
  for (const sale of sales) {
    if (packageSales.has(id(sale))) continue;
    // Los paquetes tienen su asignación de sesiones; no se concilian por cercanía.
    const chosen = new Map();
    const saleDay = day(sale.date || sale.createdAt);
    const calendarTime = +new Date(`${saleDay}T12:00:00Z`);
    const company = companyOfClinicSync(id(sale.clinic));
    for (const item of sale.items || []) {
      if (item.appointment || item.prepaid || (item.category && !['servicio', 'programa'].includes(item.category))) continue;
      const possible = (candidatesByPatient.get(id(sale.patient)) || []).filter((a) => {
        if (a.isCanje || a.isCortesia) return false;
        const sameCompany = a.company && a.company === company;
        if (id(a.clinic) !== id(sale.clinic) && !sameCompany) return false;
        if (Math.abs(a.calendarTime - calendarTime) > margin) return false;
        return a.services.some((s) => (s.product && s.product === id(item.product)) || (s.name && s.name === normalized(item.productName)));
      });
      const sameDay = possible.filter((a) => a.day === saleDay);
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
