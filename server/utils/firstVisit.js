/**
 * ¿ES NUEVO ESTE PACIENTE?
 *
 * «Paciente nuevo» no es «paciente recién tecleado». La marca se congela en la
 * cita (`isFirstVisit`) y de ella cuelgan cosas que se pagan: las comisiones de
 * captación (`CommissionRule.patientScope === 'new'`), los reportes de pacientes
 * nuevos, el badge de la agenda y varios workflows de marketing. Marcar como
 * nuevo a un paciente de toda la vida es pagar una captación que no existió.
 *
 * Hasta sep-2026 la pregunta era «¿tiene citas anteriores?», y eso dejaba fuera
 * justo a los que llevaban años viniendo: los que se atendían EN PAPEL. Sus
 * fichas físicas se escanearon y se subieron (ver `importPatientsFromScans` y la
 * carga masiva por Excel), pero como nunca habían pasado por la agenda, la
 * primera cita que se les agendaba los estrenaba como pacientes nuevos.
 *
 * Ahora se busca CUALQUIER rastro de que ya se le hubiera atendido:
 *   1. una cita anterior a la que ASISTIÓ —de cualquier sucursal: nuevo se es para
 *      la clínica, no para la sede—. Una a la que faltó, cancelada o todavía
 *      pendiente no cuenta (30-12-2026): sigue siendo nuevo hasta que una quede
 *      asistida o completada, y ahí las demás dejan de serlo
 *      (`sincronizarPacienteNuevo`, que llama el modelo al cambiar el estado);
 *   2. una consulta en su historia clínica (ahí caen las fichas escaneadas y las
 *      historias subidas por Excel);
 *   3. una venta a su nombre (los que vinieron de Contífico). Si ya tiene citas,
 *      solo las de antes de agendar la primera: el abono de una cita a la que
 *      después faltó no es haberse atendido;
 *   4. la marca del archivo físico (`scanImport`), que vale aunque la ficha
 *      escaneada todavía no haya llegado a convertirse en seguimiento.
 *
 * FUENTE ÚNICA a propósito: la usan las CUATRO vías de agendamiento —mostrador,
 * el chat del call center, la reserva online y la cita que se registra sola en
 * una atención sin cita—. Que cada una contara las citas por su cuenta es como
 * acabaron dando respuestas distintas a la misma pregunta.
 */

const ESTADOS_ATENDIDA = ['asistida', 'completada'];
const esAtendida = (c) => ESTADOS_ATENDIDA.includes(c?.status);
/** Orden cronológico de las citas: día, hora y, si empatan, cuál se creó antes. */
const ordenCitas = (a, b) => (new Date(a.date) - new Date(b.date))
  || String(a.startTime || '').localeCompare(String(b.startTime || ''))
  || (new Date(a.createdAt) - new Date(b.createdAt))
  || String(a._id).localeCompare(String(b._id));

const CAMPOS_CITA = 'patient date startTime createdAt status isFirstVisit firstVisitCorrectedAt turns.followUp turns.serumFollowUp turns.extraSerums.serumFollowUp autoSerumFollowUp';

/** Los seguimientos que escribió la propia cita (la consulta y sus sueros): no son pasado. */
const seguimientosDeLaCita = (cita) => [
  cita.autoSerumFollowUp,
  ...(cita.turns || []).flatMap((t) => [
    t.followUp,
    t.serumFollowUp,
    // Los sueros adicionales del paso (oct-2026) también son de la cita.
    ...(t.extraSerums || []).map((x) => x?.serumFollowUp),
  ]),
].filter(Boolean).map(String);

/** ¿Compró algo antes de agendar su primera cita? Sin citas, vale cualquier venta. */
function ventaPrevia(patientId, citas, session = null) {
  const Sale = require('../models/Sale');
  const query = { patient: patientId };
  if (citas.length) {
    // `createdAt` es la fecha real de la venta también en las que vinieron de Contífico.
    query.createdAt = { $lt: new Date(Math.min(...citas.map((c) => +new Date(c.createdAt)))) };
  }
  return Sale.exists(query).session(session);
}

/**
 * ¿Hay constancia de que a este paciente ya se le atendió antes?
 *
 * @param {ObjectId|string} patientId
 * @param {object} [opts]
 * @param {number} [opts.ignoraSeguimientos] cuántas consultas de la historia son
 *        de ESTA MISMA atención y por tanto no cuentan como pasado. La atención
 *        sin cita guarda primero el seguimiento y registra la cita después: sin
 *        esto, el paciente que se estrena con una consulta directa se contestaría
 *        a sí mismo que ya tenía historia y no habría manera de que fuera nuevo.
 * @returns {Promise<boolean>}
 */
async function tieneHistorialPrevio(patientId, { ignoraSeguimientos = 0 } = {}) {
  if (!patientId) return false;
  // Se requieren aquí dentro (y no arriba) por la misma razón que en el resto de
  // utilidades del proyecto: evitar ciclos de require entre modelos y utils.
  const Appointment = require('../models/Appointment');
  const ClinicalRecord = require('../models/ClinicalRecord');
  const Patient = require('../models/Patient');

  const [citas, historias, paciente] = await Promise.all([
    Appointment.find({ patient: patientId }).select(CAMPOS_CITA).lean(),
    ClinicalRecord.find({ patient: patientId, 'followUps.0': { $exists: true } }).select('followUps._id').lean(),
    Patient.findById(patientId).select('scanImport.importadoAt').lean(),
  ]);

  // Si alguien corrigió a mano que no era nuevo, no se le vuelve a marcar.
  if (citas.some((c) => esAtendida(c) || c.firstVisitCorrectedAt)) return true;
  if (paciente?.scanImport?.importadoAt) return true;

  const deSusCitas = new Set(citas.flatMap(seguimientosDeLaCita));
  const consultas = historias.flatMap((h) => h.followUps).filter((f) => !deSusCitas.has(String(f._id)));
  if (consultas.length > Math.max(0, Math.trunc(Number(ignoraSeguimientos) || 0))) return true;

  return Boolean(await ventaPrevia(patientId, citas));
}

/**
 * ¿Esta es su PRIMERA visita? Lo contrario de lo anterior, con nombre propio
 * porque es como se lee en quien llama.
 */
async function esPrimeraVisita(patientId, opts = {}) {
  return !(await tieneHistorialPrevio(patientId, opts));
}

/**
 * El DÍA de una fecha, en UTC y a medianoche: las citas (12:00 locales) y los
 * seguimientos importados (medianoche UTC) caen los dos en su día leídos así.
 */
const dia = (v) => {
  const d = v instanceof Date ? v : new Date(v);
  if (Number.isNaN(d.getTime())) return NaN;
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
};

/**
 * ¿QUÉ CITAS, DE ESTAS, YA TENÍAN HISTORIA ANTES? En lote, para los reportes.
 *
 * `isFirstVisit` es una foto tomada al agendar. Si DESPUÉS se sube la ficha
 * física del paciente (las tandas de fichas escaneadas llegan cuando llegan), la
 * foto sigue diciendo «nuevo» aunque ya se sepa que se le atendía en papel desde
 * hace años. Esto vuelve a mirar, al momento de pintar, lo que puede haber
 * aparecido después de agendar:
 *
 *   · una consulta en su historia clínica con FECHA (la del papel, no la de
 *     tecleo) de un día anterior al de la cita;
 *   · la marca del archivo físico (`scanImport.importadoAt`), sea cual sea su
 *     fecha: que haya ficha escaneada es que ya venía antes.
 *
 * Los seguimientos que escribió LA PROPIA CITA (el de quien la atendió y los de
 * suero) no son pasado: se descartan por id, y además solo cuenta lo de un día
 * anterior.
 *
 * @param {Array<{_id, patient, date, turns?, autoSerumFollowUp?}>} citas
 * @param {object} [opts]
 * @param {Map<string, Set<string>>} [opts.ignorar] por paciente, ids de
 *        seguimientos que tampoco son pasado (los que escribieron sus otras
 *        citas, p. ej. el suero de serie de una a la que faltó).
 * @returns {Promise<Set<string>>} ids de las citas cuyo paciente ya tenía historia.
 */
async function citasConHistoriaPrevia(citas, { ignorar = new Map() } = {}) {
  const ClinicalRecord = require('../models/ClinicalRecord');
  const Patient = require('../models/Patient');

  const idPac = (c) => String(c.patient?._id || c.patient || '');
  const pacienteIds = [...new Set(citas.map(idPac).filter(Boolean))];
  const out = new Set();
  if (!pacienteIds.length) return out;

  const [historias, escaneados] = await Promise.all([
    ClinicalRecord.find({ patient: { $in: pacienteIds }, 'followUps.0': { $exists: true } })
      .select('patient followUps._id followUps.fecha followUps.createdAt')
      .lean(),
    Patient.find({ _id: { $in: pacienteIds }, 'scanImport.importadoAt': { $ne: null } })
      .select('_id')
      .lean(),
  ]);
  const seguimientos = new Map();
  for (const rec of historias) {
    // Un paciente puede tener más de una ficha si alguna quedó suelta: se suman.
    const k = String(rec.patient);
    seguimientos.set(k, [...(seguimientos.get(k) || []), ...(rec.followUps || [])]);
  }
  const conArchivoFisico = new Set(escaneados.map((p) => String(p._id)));

  for (const cita of citas) {
    const pid = idPac(cita);
    if (!pid) continue;
    if (conArchivoFisico.has(pid)) { out.add(String(cita._id)); continue; }
    const propios = new Set([...seguimientosDeLaCita(cita), ...(ignorar.get(pid) || [])]);
    const diaCita = dia(cita.date);
    const previo = (seguimientos.get(pid) || []).some((fu) => {
      if (propios.has(String(fu._id))) return false;
      const d = dia(fu.fecha || fu.createdAt);
      return !Number.isNaN(d) && d < diaCita;
    });
    if (previo) out.add(String(cita._id));
  }
  return out;
}

/**
 * Qué marcas sobran y cuáles faltan entre las citas de UN paciente. Solo la primera
 * atendida es su primera visita; lo que venga después ya no, y mientras no asista a
 * ninguna lo son todas las abiertas. Las faltas anteriores conservan la suya.
 */
function planPacienteNuevo(citas) {
  // Quien nunca se marcó como nuevo tenía historia: no hay nada que recalcular.
  if (!citas.some((c) => c.isFirstVisit) || citas.some((c) => c.firstVisitCorrectedAt)) return { quitar: [], poner: [] };
  const primera = citas.filter(esAtendida).sort(ordenCitas)[0];
  if (!primera) {
    return { quitar: [], poner: citas.filter((c) => !c.isFirstVisit && ['pendiente', 'confirmada'].includes(c.status)) };
  }
  return {
    quitar: citas.filter((c) => c.isFirstVisit && ordenCitas(c, primera) > 0),
    poner: primera.isFirstVisit ? [] : [primera],
  };
}

/**
 * Pone al día la marca de «paciente nuevo» en todas las citas de un paciente. La llama el
 * modelo cada vez que una cita cambia de estado. Con `commit: false` solo dice qué haría.
 * @returns {Promise<{ quitar: string[], poner: string[] }>} ids de las citas
 */
async function sincronizarPacienteNuevo(patientId, { session = null, commit = true } = {}) {
  const Appointment = require('../models/Appointment');
  const citas = await Appointment.find({ patient: patientId }).select(CAMPOS_CITA).session(session).lean();
  const plan = planPacienteNuevo(citas);
  let { poner } = plan;
  if (poner.length) {
    // Antes de marcar a alguien se vuelve a mirar que no tuviera ya historia.
    const ignorar = new Map([[String(patientId), new Set(citas.flatMap(seguimientosDeLaCita))]]);
    const conHistoria = await citasConHistoriaPrevia(poner, { ignorar });
    poner = poner.filter((c) => !conHistoria.has(String(c._id)));
    if (poner.length && await ventaPrevia(patientId, citas, session)) poner = [];
  }
  const ids = { quitar: plan.quitar.map((c) => String(c._id)), poner: poner.map((c) => String(c._id)) };
  if (commit) {
    for (const [lista, valor] of [[ids.quitar, false], [ids.poner, true]]) {
      // eslint-disable-next-line no-await-in-loop
      if (lista.length) await Appointment.updateMany({ _id: { $in: lista } }, { $set: { isFirstVisit: valor } }, { session });
    }
  }
  return ids;
}

module.exports = {
  tieneHistorialPrevio, esPrimeraVisita, citasConHistoriaPrevia, planPacienteNuevo, sincronizarPacienteNuevo,
  ordenCitas, CAMPOS_CITA,
};
