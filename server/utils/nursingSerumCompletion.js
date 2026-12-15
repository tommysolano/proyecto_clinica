const ClinicalRecord = require('../models/ClinicalRecord');
const { turnoVigente, seguimientosDeSueroDelTurno } = require('./appointmentTurns');

// Una receta puede tener varias dosis para días distintos. Para cerrar este
// bloque basta resolver la dosis de esta visita, no completar toda la receta.
async function pendingNursingSerums(appointment) {
  const current = turnoVigente(appointment);
  if (current && current.kind !== 'enfermeria') return [];
  const block = (appointment.turns || []).filter((t) =>
    t.kind === 'enfermeria' && t.order === current?.order);
  const refs = new Set(block.flatMap(seguimientosDeSueroDelTurno).map(String));
  const firstNursing = [...(appointment.turns || [])]
    .filter((t) => t.kind === 'enfermeria').sort((a, b) => a.order - b.order)[0];
  if (appointment.autoSerumFollowUp && (!firstNursing || firstNursing.order === current?.order)) {
    refs.add(String(appointment.autoSerumFollowUp));
  }
  const missing = block.some((t) => t.serum?.components?.length && !t.serumFollowUp)
    || block.some((t) => (t.extraSerums || []).some((s) => s.components?.length && !s.serumFollowUp));
  if (!refs.size) return missing ? [{ name: 'Suero sin receta vinculada' }] : [];

  // Usar la asignación/llegada permite registrar la aplicación antes de tomar
  // el turno; una constancia de una visita anterior nunca resuelve la actual.
  const dates = [appointment.attentionAssignedAt, appointment.arrivedAt,
    ...block.map((t) => t.assignedAt)].filter(Boolean).map((d) => new Date(d).getTime())
    .filter(Number.isFinite);
  const since = dates.length ? Math.min(...dates) : new Date(appointment.date).getTime();
  const record = await ClinicalRecord.findOne({ patient: appointment.patient })
    .select('followUps._id followUps.recetaItems').lean();
  const pending = missing ? [{ name: 'Suero sin receta vinculada' }] : [];
  for (const ref of refs) {
    const followUp = record?.followUps?.find((f) => String(f._id) === ref);
    const serums = (followUp?.recetaItems || []).filter((item) => item.isSerum);
    if (!serums.length) {
      pending.push({ followUpId: ref, name: 'Suero sin receta disponible' });
      continue;
    }
    for (const item of serums) {
      const resolved = (item.administrations || []).some((a) => new Date(a.at).getTime() >= since)
        || (item.noAplicaciones || []).some((a) => a.reason?.trim() && new Date(a.at).getTime() >= since);
      if (!resolved) pending.push({ followUpId: ref, itemId: String(item._id), name: item.name || 'Suero' });
    }
  }
  return pending;
}

module.exports = { pendingNursingSerums };
