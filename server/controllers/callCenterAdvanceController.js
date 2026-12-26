const mongoose = require('mongoose');
const Appointment = require('../models/Appointment');
require('../models/AppointmentServiceItem');
require('../models/Patient');
require('../models/Clinic');
require('../models/User');
const { ensureCompanyCache } = require('../utils/companies');
const { sucursalesAlcanzables } = require('../utils/clinicScope');

function day(value, end = false) {
  const match = String(value).match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!match) return null;
  const [year, month, date] = match.slice(1).map(Number);
  const d = new Date(year, month - 1, date, end ? 23 : 0, end ? 59 : 0, end ? 59 : 0, end ? 999 : 0);
  return d.getFullYear() === year && d.getMonth() === month - 1 && d.getDate() === date ? d : null;
}

exports.list = async (req, res) => {
  try {
    const { from, to, attendance = '', agent = '', type = 'abono', dateBy = 'cita' } = req.query;
    const states = { asistio: ['asistida', 'completada'], pendiente: ['pendiente', 'confirmada'], no_asistio: ['no_asistio'], cancelada: ['cancelada'] };
    if ((attendance && !states[attendance]) || !['abono', 'total', 'prepagado', 'todos'].includes(type)
      || !['cita', 'abono'].includes(dateBy) || (agent && !mongoose.isObjectIdOrHexString(agent))) {
      return res.status(400).json({ message: 'Filtros de abonos inválidos.' });
    }
    const start = from ? day(from) : null;
    const end = to ? day(to, true) : null;
    if ((from && !start) || (to && !end) || (start && end && start > end)) return res.status(400).json({ message: 'Rango de fechas inválido.' });
    await ensureCompanyCache();
    // Reporte del CRM, que es de todas las empresas: lo que la persona alcanza (dic-2026).
    const clinics = sucursalesAlcanzables({ ...req, clinicId: req.userClinicId || req.clinicId });
    const filter = {
      advanceAmount: { $gt: 0 }, advancePayment: type === 'todos' ? { $in: ['abono', 'total', 'prepagado'] } : type,
      $or: [{ advanceFromCrm: true }, { createdByRole: { $in: ['call_center', 'marketing'] } }, { advanceReportedByRole: { $in: ['call_center', 'marketing'] } }, { conversation: { $ne: null } }],
    };
    if (clinics !== null) filter.clinic = { $in: clinics.map((id) => new mongoose.Types.ObjectId(String(id))) };
    if (agent) filter.$and = [{ $or: [
      { advanceReportedBy: new mongoose.Types.ObjectId(agent) },
      { advanceReportedBy: null, createdBy: new mongoose.Types.ObjectId(agent) },
    ] }];
    if (attendance) filter.status = { $in: states[attendance] };
    if (start || end) {
      const range = { ...(start ? { $gte: start } : {}), ...(end ? { $lte: end } : {}) };
      if (dateBy === 'cita') filter.date = range;
      else filter.$expr = { $and: [
        ...(start ? [{ $gte: [{ $ifNull: ['$advanceReportedAt', '$createdAt'] }, start] }] : []),
        ...(end ? [{ $lte: [{ $ifNull: ['$advanceReportedAt', '$createdAt'] }, end] }] : []),
      ] };
    }
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const limit = Math.min(100, Math.max(1, parseInt(req.query.limit, 10) || 50));
    const [rows, grouped] = await Promise.all([
      Appointment.find(filter).sort({ date: -1, startTime: -1, _id: -1 }).skip((page - 1) * limit).limit(limit)
        .select('patient clinic conversation createdBy valueSetBy date startTime status serviceName serviceItem advancePayment advanceAmount advanceMethod advanceReportedAt advanceReportedBy createdAt')
        .populate('patient', 'firstName lastName cedula phone').populate('clinic', 'name nombreComercial')
        .populate('serviceItem', 'name').populate('createdBy', 'name').populate('advanceReportedBy', 'name').populate('valueSetBy', 'name').lean(),
      Appointment.aggregate([{ $match: filter }, { $group: { _id: '$status', count: { $sum: 1 }, amount: { $sum: '$advanceAmount' } } }]),
    ]);
    const summary = { count: 0, amount: 0, attended: 0, pending: 0, missed: 0, cancelled: 0 };
    for (const group of grouped) {
      summary.count += group.count; summary.amount += group.amount;
      const key = ['asistida', 'completada'].includes(group._id) ? 'attended' : group._id === 'no_asistio' ? 'missed' : group._id === 'cancelada' ? 'cancelled' : 'pending';
      summary[key] += group.count;
    }
    summary.amount = Math.round(summary.amount * 100) / 100;
    res.json({ rows, summary, total: summary.count, page, pages: Math.ceil(summary.count / limit) });
  } catch (e) {
    console.error('[callCenterAdvances.list]', e);
    res.status(500).json({ message: 'No se pudieron consultar los abonos de citas.' });
  }
};
