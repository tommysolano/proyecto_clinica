const ClinicalRecord = require('../models/ClinicalRecord');
const CareApplication = require('../models/CareApplication');
const Appointment = require('../models/Appointment');
const Clinic = require('../models/Clinic');
const Patient = require('../models/Patient');
const id = (v) => String(v?._id || v || '');
const day = (v) => new Date(v).toLocaleDateString('en-CA', { timeZone: 'America/Guayaquil' });

module.exports = async function prescribedSerumApplications(req, { s, allowed, selected }) {
  const records = await ClinicalRecord.find({ followUps: { $elemMatch: {
    createdBy: { $in: [...selected] }, recetaItems: { $elemMatch: { isSerum: true,
      administrations: { $elemMatch: { at: { $gte: s.start, $lte: s.end } } },
    } },
  } } }).select('patient followUps._id followUps.fecha followUps.createdBy followUps.createdByRole followUps.recetaItems').lean();
  const recipes = records.flatMap((r) => r.followUps.filter((f) => selected.has(id(f.createdBy))).map((f) => ({ ...f, patient: r.patient })));
  const followUps = recipes.map((f) => f._id);
  const [applications, appointments, clinics, patients] = await Promise.all([
    CareApplication.find({ followUp: { $in: followUps } }).select('record patient followUp item clinic status service serviceName operationId').lean(),
    // La sucursal de apertura de la historia no identifica dónde se aplicó un suero.
    Appointment.find({ patient: { $in: records.map((r) => r.patient) }, date: { $gte: s.start, $lte: s.end },
      status: { $nin: ['cancelada', 'no_asistio'] },
    }).select('patient clinic date attendedByNurse autoSerumFollowUp turns.user turns.kind turns.followUp turns.serumFollowUp turns.extraSerums.serumFollowUp').lean(),
    Clinic.find(s.clinics === null ? {} : { _id: { $in: s.clinics } }).select('name nombreComercial').lean(),
    Patient.find({ _id: { $in: records.map((r) => r.patient) } }).select('firstName lastName').lean(),
  ]);
  const apps = new Map(applications.map((a) => [id(a), a]));
  const patientNames = new Map(patients.map((p) => [id(p), `${p.firstName || ''} ${p.lastName || ''}`.trim()]));
  const clinicNames = new Map(clinics.map((c) => [id(c), c.nombreComercial || c.name]));
  const visible = (c) => s.clinics === null || s.clinics.some((v) => id(v) === id(c));
  const canReadTherapy = req.user?.isSuperAdmin || ['admin', 'administrador', 'terapeuta'].includes(req.role) || req.user?.alsoTherapist;
  const rows = [];
  const seen = new Set();
  let unscoped = 0;
  for (const f of recipes) {
    if (f.createdByRole === 'terapeuta' && !canReadTherapy) continue;
    for (const item of f.recetaItems || []) {
      if (!item.isSerum) continue;
      for (const dose of item.administrations || []) {
        if (!dose.at || new Date(dose.at) < s.start || new Date(dose.at) > s.end) continue;
        const application = dose.careApplication ? apps.get(id(dose.careApplication))
          : applications.find((a) => dose.operationId && a.operationId === dose.operationId && id(a.followUp) === id(f) && id(a.item) === id(item));
        if (dose.careApplication && !application) continue;
        if (application && (application.status !== 'confirmed' || id(application.patient) !== id(f.patient)
          || id(application.followUp) !== id(f) || id(application.item) !== id(item))) continue;
        const productId = id(item.product || application?.service);
        if (req.query.product && req.query.product !== productId) continue;
        const doseId = application ? `application-${id(application)}` : `${id(f)}-${id(item)}-${dose.operationId || id(dose)}`;
        if (seen.has(doseId)) continue;
        seen.add(doseId);
        let clinicId = id(application?.clinic);
        if (!clinicId) {
          const sameDay = appointments.filter((a) => id(a.patient) === id(f.patient) && day(a.date) === day(dose.at));
          const exact = sameDay.filter((a) => id(a.autoSerumFollowUp) === id(f) || (a.turns || []).some((t) =>
            id(t.serumFollowUp) === id(f) || id(t.followUp) === id(f) || (t.extraSerums || []).some((e) => id(e.serumFollowUp) === id(f))));
          const candidates = exact.length ? exact : sameDay.filter((a) => dose.by && (id(a.attendedByNurse) === id(dose.by) || (a.turns || []).some((t) => t.kind === 'enfermeria' && id(t.user) === id(dose.by))));
          const origins = new Set(candidates.map((a) => id(a.clinic)));
          if (origins.size === 1) clinicId = [...origins][0];
        }
        if (!clinicId && s.clinics !== null) { unscoped += 1; continue; }
        if (clinicId && !visible(clinicId)) continue;
        rows.push({ id: doseId, date: dose.at, recipeDate: f.fecha, productId,
          product: item.name || application?.serviceName || 'Suero', quantity: 1,
          professionalId: id(f.createdBy), professional: allowed.get(id(f.createdBy))?.name || 'Profesional',
          patientId: id(f.patient), patient: patientNames.get(id(f.patient)) || 'Paciente',
          clinic: clinicNames.get(clinicId) || 'Sin sucursal identificada', appliedBy: dose.byName || 'Sin nombre registrado',
        });
      }
    }
  }
  const byDoctor = new Map();
  for (const row of rows) {
    if (!byDoctor.has(row.professionalId)) byDoctor.set(row.professionalId, { id: row.professionalId, name: row.professional, count: 0, patients: new Set() });
    const group = byDoctor.get(row.professionalId);
    group.count += 1;
    group.patients.add(row.patientId);
  }
  const daily = new Map();
  for (const row of rows) daily.set(day(row.date), (daily.get(day(row.date)) || 0) + 1);
  return { rows, unscoped, count: rows.length, patients: new Set(rows.map((r) => r.patientId)).size,
    trend: [...daily].sort(([a], [b]) => a.localeCompare(b)).map(([name, serumApplications]) => ({ name, serumApplications })),
    byDoctor: [...byDoctor.values()].map((r) => ({ ...r, patients: r.patients.size })),
  };
};
