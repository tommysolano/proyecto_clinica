/**
 * A NOMBRE DE QUIÉN QUEDA UNA CITA («agendada por»).
 *
 * Lo normal es que la agende quien la escribe, y eso es lo que se ha guardado
 * siempre: `createdBy` + su nombre y su rol de sello. Pero en el call center pasa
 * a diario que una asesora cierra la cita por teléfono y la escribe OTRA —
 * porque la primera está en llamada, porque el turno cambió a media
 * conversación, o porque una atiende y otra digita—. Sin poder decirlo, la cita
 * se apuntaba a quien tecleó, y con ella el reporte de citas por asesor y el
 * panel de supervisión, que es justo por lo que se mira ese dato.
 *
 * Por eso `bookedBy` es OPCIONAL y solo cambia a quién se le acredita:
 *   · `createdBy` / `createdByName` / `createdByRole` → la persona acreditada,
 *     que es lo que leen los reportes, las comisiones y la pantalla;
 *   · `registeredBy` / `registeredByName` → quien de verdad lo escribió.
 *
 * Los dos hacen falta: acreditar sin dejar rastro de quién digitó convertiría
 * este campo en una forma silenciosa de firmar por otro.
 */
const User = require('../models/User');

/**
 * Roles que agendan (y a los que, por tanto, se le puede acreditar una cita).
 * MARKETING se sumó (sep-2026): agenda y cierra citas desde el chat del CRM
 * igual que el call center —y entre ellos también se pasan la cita a mitad de
 * conversación—, así que debe poder elegir a nombre de quién queda y aparecer
 * en la lista para que se la acrediten a él.
 */
const ROLES_QUE_AGENDAN = ['call_center', 'admin', 'administrador', 'cajero', 'marketing'];

/**
 * Resuelve la atribución de la cita.
 *
 * @param {object} req petición (para el usuario y su rol)
 * @param {string} bookedById id del usuario al que se le acredita (opcional)
 * @returns {Promise<{ok: true, fields: object} | {ok: false, status: number, message: string}>}
 */
async function resolverAgendadoPor(req, bookedById) {
  // Lo de siempre: la agenda quien la escribe.
  const propio = {
    createdBy: req.user._id,
    createdByName: req.user.name || '',
    createdByRole: req.role || null,
    registeredBy: null,
    registeredByName: '',
  };
  const id = String(bookedById || '').trim();
  if (!id || id === String(req.user._id)) return { ok: true, fields: propio };

  // Acreditar a otro es cosa de quien agenda; a quien atiende no se le ofrece
  // siquiera (ver el selector «Agendada por» en el cliente).
  if (!req.user.isSuperAdmin && !ROLES_QUE_AGENDAN.includes(req.role)) {
    return { ok: false, status: 403, message: 'No puedes agendar a nombre de otra persona.' };
  }

  const otro = await User.findOne({ _id: id, active: true }).select('name clinics worksInAllClinics companies isSuperAdmin');
  if (!otro) return { ok: false, status: 400, message: 'La persona que agenda no existe o está inactiva.' };

  // Su rol en la sede de la cita; si no trabaja ahí, el de su primera
  // asignación — el dato es «quién agendó», no «dónde atiende».
  const rol = otro.getRoleForClinic(req.clinicId) || otro.clinics?.[0]?.role || null;
  if (!otro.isSuperAdmin && !ROLES_QUE_AGENDAN.includes(rol)) {
    return { ok: false, status: 400, message: 'Esa persona no agenda citas: elige a alguien de call center, marketing, caja o administración.' };
  }

  return {
    ok: true,
    fields: {
      createdBy: otro._id,
      createdByName: otro.name || '',
      createdByRole: rol,
      // Quién lo escribió de verdad. Sin esto, acreditar a otro sería firmar por él.
      registeredBy: req.user._id,
      registeredByName: req.user.name || '',
    },
  };
}

/**
 * EL PACIENTE NUEVO ES DE QUIEN LO CONSIGUIÓ (30-12-2026, a pedido del usuario).
 *
 * Si faltó a la cita que le agendó el call center y otra persona le crea la siguiente, la
 * comisión se le iba a esa otra persona. Esto dice quién fue el PRIMER call center que lo
 * agendó, para que el formulario lo proponga en «Agendada por». Es solo una propuesta: quien
 * agenda puede cambiarla, y por eso `resolverAgendadoPor` no la impone al guardar.
 *
 * null = no hay nada que proponer: ya asistió a alguna cita (o tenía historia), nunca lo
 * agendó un call center, o esa persona ya no está activa.
 *
 * @returns {Promise<{_id, name} | null>}
 */
async function primerCallCenter(patientId) {
  const Appointment = require('../models/Appointment');
  const { esPrimeraVisita } = require('./firstVisit');
  const [primera] = await Appointment.find({ patient: patientId, createdByRole: 'call_center', createdBy: { $ne: null } })
    .select('createdBy').sort({ createdAt: 1 }).limit(1).lean();
  if (!primera || !(await esPrimeraVisita(patientId))) return null;
  return User.findOne({ _id: primera.createdBy, active: true }).select('name').lean();
}

/**
 * Lo mismo para una TANDA (el chat agenda a varias personas con un solo «Agendada por»):
 * solo se propone a alguien si es el mismo para todas.
 */
async function primerCallCenterDe(patientIds) {
  const ids = [...new Set(patientIds.map(String))];
  if (!ids.length) return null;
  const todos = await Promise.all(ids.map(primerCallCenter));
  return todos.every((u) => u && String(u._id) === String(todos[0]?._id)) ? todos[0] : null;
}

module.exports = { resolverAgendadoPor, primerCallCenter, primerCallCenterDe, ROLES_QUE_AGENDAN };
