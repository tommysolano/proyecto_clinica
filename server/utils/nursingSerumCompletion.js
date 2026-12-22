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
  if (appointment.autoSerumFollowUp) {
    const nursing = [...(appointment.turns || [])]
      .filter((t) => t.kind === 'enfermeria').sort((a, b) => a.order - b.order);
    // El suero de serie es del primer bloque que NO es el de la hidroterapia: con
    // «primero la hidroterapia, después el suero», no se le pide a quien hace la hidroterapia.
    const bloqueDelSuero = nursing.find((t) => !t.hidroterapia?.solicitada) || nursing.at(-1);
    if (!bloqueDelSuero || bloqueDelSuero.order === current?.order) refs.add(String(appointment.autoSerumFollowUp));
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
      // Corregir una receta después de aplicar alguna dosis la divide: la
      // línea original queda completa con las aplicaciones históricas y otra
      // conserva las dosis pendientes. La primera no exige una dosis nueva.
      const prescribed = Math.max(0, Number(item.quantity) || 0);
      if (prescribed > 0 && (item.administrations || []).length >= prescribed) continue;
      const resolved = (item.administrations || []).some((a) => new Date(a.at).getTime() >= since)
        || (item.noAplicaciones || []).some((a) => a.reason?.trim() && new Date(a.at).getTime() >= since);
      if (!resolved) pending.push({ followUpId: ref, itemId: String(item._id), name: item.name || 'Suero' });
    }
  }
  return pending;
}

const idDe = (v) => String(v?._id || v || '');

/**
 * ¿PUEDE ESTA PERSONA CERRAR SU PARTE CON SUEROS SIN REGISTRAR? (16-12-2026)
 *
 * En un paso compartido uno hace la hidroterapia y otro pone el suero. El bloqueo se lo
 * pedía a los dos, y quien hacía la hidroterapia tenía que registrar un suero que no
 * puso para poder salir: la historia decía que lo aplicó otra persona y a quien sí le
 * tocaba le aparecía hecho. El suero se le exige al BLOQUE, no a cada uno:
 *  · si en el bloque sigue alguien más, se puede cerrar y el suero le queda a esa persona.
 *    Se pide confirmar, salvo a quien ya dejó constancia de su hidroterapia;
 *  · quien cierra el bloque (el último, o «terminar la atención completa») sí lo resuelve.
 *
 * Devuelve null si puede cerrar, o { confirmable, pendingSerums, companeros }.
 */
async function bloqueoPorSuero(appointment, { userId, todos = false, confirmado = false } = {}) {
  const pendingSerums = await pendingNursingSerums(appointment);
  if (!pendingSerums.length) return null;
  const current = turnoVigente(appointment);
  const bloque = (appointment.turns || []).filter((t) => t.kind === 'enfermeria' && t.order === current?.order);
  const pendientes = bloque.filter((t) => t.status === 'pendiente');
  // El turno que se cierra: el propio o, si cierra administración, el vigente.
  const mio = pendientes.find((t) => idDe(t.user) === idDe(userId)) || current;
  const companeros = todos ? [] : pendientes.filter((t) => idDe(t) !== idDe(mio));
  if (!companeros.length) return { confirmable: false, pendingSerums, companeros: [] };
  const hizoLaHidro = bloque.some((t) => t.hidroterapia?.realizada && idDe(t.hidroterapia.realizadaBy) === idDe(userId));
  if (confirmado || hizoLaHidro) return null;
  return { confirmable: true, pendingSerums, companeros: companeros.map((t) => idDe(t.user)).filter(Boolean) };
}

module.exports = { pendingNursingSerums, bloqueoPorSuero };
