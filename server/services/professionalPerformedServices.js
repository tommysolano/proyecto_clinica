const Appointment = require('../models/Appointment');
const { serviciosConAtendientes } = require('../utils/metricasDoctores');
const id = (v) => String(v?._id || v || '');
const day = (v) => new Date(v).toLocaleDateString('en-CA', { timeZone: 'America/Guayaquil' });

module.exports = async function professionalPerformedServices({ s, allowed, selected }) {
  const appointments = await Appointment.find({ ...s.clinicFilter, date: { $gte: s.start, $lte: s.end },
    status: { $nin: ['cancelada', 'no_asistio'] },
    $or: [{ status: { $in: ['asistida', 'completada'] } }, { 'turns.status': 'completado' }],
  }).select('date startTime status clinic patient doctor attendedByNurse turns serviceItem serviceName additionalServices serviceAttendants')
    .populate('patient', 'firstName lastName').populate('clinic', 'name nombreComercial').lean();
  const rows = [];
  const uniqueServices = new Set();
  const patients = new Set();
  const daily = new Map();
  const byDoctor = new Map();
  for (const appointment of appointments) {
    const turns = (appointment.turns || []).filter((t) => t.kind === s.area);
    const completed = new Set(turns.filter((t) => t.status === 'completado').map((t) => id(t.user)));
    const legacyCompleted = ['asistida', 'completada'].includes(appointment.status);
    for (const service of serviciosConAtendientes(appointment, { area: s.area })) {
      // Una cita antigua sin servicio identificado no demuestra qué servicio se hizo.
      if (!service.id) continue;
      const participants = [...new Map(service.doctores.filter((d) => allowed.has(d.id)
        && (turns.length ? completed.has(d.id) : legacyCompleted)).map((d) => [d.id, d])).values()];
      const professionals = participants.filter((d) => selected.has(d.id));
      if (!professionals.length) continue;
      const serviceKey = `${id(appointment)}-${service.id}`;
      if (!uniqueServices.has(serviceKey)) {
        uniqueServices.add(serviceKey);
        patients.add(id(appointment.patient));
        daily.set(day(appointment.date), (daily.get(day(appointment.date)) || 0) + 1);
      }
      for (const professional of professionals) {
        const professionalName = allowed.get(professional.id)?.name || 'Profesional';
        if (!byDoctor.has(professional.id)) byDoctor.set(professional.id, { id: professional.id, name: professionalName, count: 0 });
        byDoctor.get(professional.id).count += 1;
        rows.push({ id: `${serviceKey}-${professional.id}`, date: appointment.date, time: appointment.startTime || '',
          appointmentId: id(appointment), professionalId: professional.id, professional: professionalName,
          service: service.name, patient: appointment.patient ? `${appointment.patient.firstName || ''} ${appointment.patient.lastName || ''}`.trim() : 'Paciente',
          clinic: appointment.clinic?.nombreComercial || appointment.clinic?.name || 'Sucursal',
          sharedWith: participants.filter((d) => d.id !== professional.id).map((d) => allowed.get(d.id)?.name || 'Profesional'),
          legacy: service.legado,
        });
      }
    }
  }
  return { rows, count: uniqueServices.size, patients: patients.size, byDoctor: [...byDoctor.values()],
    trend: [...daily].sort(([a], [b]) => a.localeCompare(b)).map(([name, performedServices]) => ({ name, performedServices })),
  };
};
