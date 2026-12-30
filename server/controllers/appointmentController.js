const mongoose = require('mongoose');
const Appointment = require('../models/Appointment');
const Product = require('../models/Product');
const Patient = require('../models/Patient');
const PatientObservation = require('../models/PatientObservation');
const Notification = require('../models/Notification');
// Se importa aunque no se use directamente aquí: `populate('serviceItem')` falla
// con "Schema hasn't been registered" si el modelo no se ha cargado nunca.
require('../models/AppointmentServiceItem');
const AppointmentServiceItem = require('../models/AppointmentServiceItem');
// Igual con el consultorio (ya no se pide al agendar, pero las citas viejas lo
// tienen y el listado lo sigue poblando) y con la sucursal.
require('../models/Room');
const Clinic = require('../models/Clinic');
const { emitToClinic, emitToUser, emitToRole } = require('../realtime');
const {
  asignarTurnos,
  fijarDoctorDeLaCita,
  doctoresPendientes,
  doctorEnTurno,
  enfermeroEnTurno,
  turnoVigenteEsEnfermeria,
  filtroCitasDelDoctor,
  filtroCitasDeEnfermeria,
  filtroCitasConDoctor,
  seguimientosDeSueroDelTurno,
sincronizarEspejo,
turnoVigente,
turnosTerminados,
} = require('../utils/appointmentTurns');
const { emitDomainEvent, DOMAIN_EVENTS } = require('../utils/events');
const { crearCitaAtencionInmediata } = require('../utils/walkInAppointment');
// Buscar al paciente como lo dice la gente: por palabras sueltas y sin tildes el
// nombre, por dígitos el teléfono.
const { nameSearchFilter } = require('../utils/nameSearch');
const { phoneSearchRegex } = require('../utils/phoneNormalize');
const {
  nowHHMM,
  isPastLocalDate,
  isFutureLocalDate,
  isPastLocalDateTime,
  isValidSlotTime,
  slotMessage,
  isSameLocalDay,
  appointmentDateTime,
  localDayAtNoon,
  PAST_DATE_MESSAGE,
  PAST_TIME_MESSAGE,
} = require('../utils/appointmentDate');
const { isDoctorRole } = require('../constants/roles');
const {
  esOdontologiaCompartida,
  idsDeOdontologos,
  sedesDeOdontologia,
  turnoVigenteEsDeOdontologia,
} = require('../utils/odontologiaCompartida');
const {
  sucursalesVisibles,
  sucursalesAlcanzables,
  sucursalesDeEmpresaPedida,
  veTodasLasEmpresas,
  alcanzaSucursal,
  validarSucursalDestino,
} = require('../utils/clinicScope');
const { coversClinic } = require('../utils/companies');
const { esPrimeraVisita } = require('../utils/firstVisit');
const { registrarLlegada } = require('../utils/appointmentArrival');
const puedeCambiarEstado = (req, estado) => !!req.user?.isSuperAdmin || ['admin', 'administrador', 'marketing', 'cajero'].includes(req.role)
  || (req.role === 'call_center' && ['pendiente', 'confirmada', 'cancelada', 'no_asistio'].includes(estado));
const rechazarCambioEstado = (res) => res.status(403).json({
  message: 'No tienes permiso para cambiar la cita a ese estado. Solo administración, el director general, superadmin, marketing y cajeros pueden marcarla como asistida o completada.',
  code: 'APPOINTMENT_STATUS_FORBIDDEN',
});
const { resolverAgendadoPor } = require('../utils/appointmentBooker');

/**
 * Espacios de la agenda de una sucursal, en minutos (0 = cualquier hora).
 *
 * Se lee en cada agendamiento y no se cachea: es un ajuste que se toca una vez
 * al año, y cachearlo haría que el cambio del administrador tardara en notarse
 * justo cuando lo acaba de hacer para probarlo.
 */
async function slotMinutesDeClinica(clinicId) {
  const c = await Clinic.findById(clinicId).select('appointmentSlotMinutes').lean();
  return Number(c?.appointmentSlotMinutes) || 0;
}

// Construye el payload de evento de dominio para una cita (para workflows).
// appointmentDate lleva la hora REAL de la cita (date = día calendario +
// startTime): los pasos "esperar hasta la cita" calculan desde aquí; con solo
// `date` (12:00) el recordatorio salía a una hora que no era.
function appointmentEventPayload(appt) {
  const patientId = appt.patient?._id || appt.patient;
  return {
    clinicId: String(appt.clinic),
    patientId: patientId ? String(patientId) : null,
    appointmentId: String(appt._id),
    conversationId: appt.conversation ? String(appt.conversation?._id || appt.conversation) : null,
    appointmentDate: appointmentDateTime(appt.date, appt.startTime),
    isFirstVisit: !!appt.isFirstVisit,
    services: (appt.services || []).map((s) => String(s.product?._id || s.product)).filter(Boolean),
  };
}

// `nowHHMM` vive en utils/appointmentDate.js: la comparten el sello de los
// signos vitales y la hora de una atención inmediata.

/**
 * Un doctor que YA atendió al paciente no se puede reemplazar: la consulta quedó
 * a su nombre y la comisión ya está congelada en la venta (Sale.doctor), así que
 * cambiarlo después mentiría sobre quién atendió. Antes de eso —agendada,
 * confirmada, paciente en sala, consulta en curso— la reasignación es libre.
 */
const consultationDone = (apt) => apt.status === 'completada' || !!apt.consultationEndedAt;
const DOCTOR_LOCKED_MESSAGE =
  'La consulta ya fue atendida: no se puede reasignar el doctor. Si hubo un error, corrige el registro con un administrador.';

/**
 * Tope de citas por Excel. Un mes de agenda de tres sedes no pasa de unos
 * cientos; el límite está para que una lista de ids manipulada no pida medio
 * millón de documentos y tumbe el proceso.
 */
const MAX_CITAS_EXCEL = 5000;

const POPULATE_PATIENT = 'firstName lastName cedula phone whatsapp email birthDate age gender';
const POPULATE_DOCTOR = 'name specialty';
const POPULATE_CREATOR = 'name email';
/**
 * El servicio de agenda que viaja con la cita. `autoSerum` va incluido porque la
 * pantalla de asignar atención necesita saber si el servicio YA escribe su propia
 * bolsa: sin ese dato ofrecía «escoger el suero» como si no hubiera ninguno, y lo
 * que escogía mostrador se escribía como una SEGUNDA receta con el mismo nombre.
 */
const POPULATE_SERVICE_ITEM = 'name color nursingService autoSerum product';

/**
 * SESIONES PREPAGADAS (oct-2026): al asignar la atención —de hoy o de otro día—
 * la cita APARTA una sesión de lo que el paciente dejó pagado; cuenta como usada
 * cuando la cita queda asistida/completada, y si se cancela vuelve a estar libre
 * (ver utils/sesionesPrepagadas). Nunca tumba la asignación.
 *
 * Solo si la cita no estaba ya recibida (quien llama lo comprueba): reabrir la
 * asignación de una cita atendida —para sumar a enfermería— no puede tomar una
 * sesión que el paciente compró DESPUÉS para otro día.
 */
async function usarSesionesPrepagadas(apt, userId, req = null) {
  if (apt.status === 'cancelada') return [];
  let apartadas = [];
  try {
    apartadas = await require('../utils/sesionesPrepagadas').usarEnCita(apt, userId);
  } catch (e) {
    console.warn('[citas] no se pudo usar la sesión prepagada:', e.message);
  }
  /**
   * MATERIALES DE LA SESIÓN (dic-2026): si el paciente ya está aquí (cita asistida), salen los
   * que quedaron reservados al pagar las sesiones, de la bodega de esta atención o, si no
   * tiene, de la del punto de emisión de quien lo recibe. Ver utils/materialesDeSesion.
   */
  if (['asistida', 'completada'].includes(apt.status)) {
    let warehouseId = apt.applicationWarehouse || null;
    if (!warehouseId && req) {
      try { warehouseId = (await require('../services/applicationWarehouse').cashierWarehouse(req))?.warehouse?._id || null; } catch { /* sin bodega */ }
    }
    await require('../utils/materialesDeSesion').consumirDeCita({ apt, warehouseId, userId, userName: req?.user?.name || '' });
  }
  return apartadas;
}

/** Añade «Sesión n de N» (todos) y lo prepagado disponible (mostrador) a citas planas. */
async function conSesionesPrepagadas(req, citas) {
  try {
    const disponibles = !!req.user?.isSuperAdmin || ['admin', 'administrador', 'cajero'].includes(req.role);
    await require('../utils/sesionesPrepagadas').enriquecerCitas(citas, { disponibles });
  } catch (e) {
    console.warn('[citas] no se pudieron leer las sesiones prepagadas:', e.message);
  }
  return citas;
}

// Convierte 'YYYY-MM-DD' (o ISO) a Date en zona local, fijando 12:00 para evitar
// que el cambio de zona horaria mueva el día al guardar/leer.
const parseLocalDate = (value) => {
  if (!value) return null;
  if (value instanceof Date) return value;
  const str = String(value);
  const m = str.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (m) {
    const [, y, mo, d] = m;
    return new Date(Number(y), Number(mo) - 1, Number(d), 12, 0, 0, 0);
  }
  return new Date(str);
};

// Valida 'HH:MM' (24h) y devuelve minutos desde medianoche, o null si inválido.
const toMinutes = (hhmm) => {
  if (typeof hhmm !== 'string') return null;
  const m = hhmm.match(/^(\d{2}):(\d{2})$/);
  if (!m) return null;
  const h = Number(m[1]);
  const min = Number(m[2]);
  if (h < 0 || h > 23 || min < 0 || min > 59) return null;
  return h * 60 + min;
};

/**
 * FILTRO DE SUCURSAL PARA BUSCAR UNA CITA QUE SE VA A TOCAR.
 *
 * Tiene que ser EL MISMO alcance con el que se LEE la agenda: mostrador y
 * administración operan la organización entera, y el resto de roles las
 * sucursales que tienen asignadas (que es lo que devuelve `clinic=all`).
 *
 * Buscarla por la sucursal ACTIVA (`clinic: req.clinicId`) era el «Cita no
 * encontrada» al asignar el doctor: una cita agendada por caja para OTRA sede
 * se ve perfectamente en la agenda —que es org-wide para caja—, pero cualquier
 * botón sobre ella respondía que no existía. La lectura y la escritura no
 * usaban la misma regla.
 *
 * OJO al usarlo: una vez encontrada la cita, todo lo que dependa de la sucursal
 * (bloqueos de horario, avisos en tiempo real, notificaciones push, el
 * seguimiento de enfermería) va con `cita.clinic`, NUNCA con `req.clinicId`, o
 * acabaría en la sede equivocada.
 */
const filtroSucursalCita = (req) => {
  // Una cita CONCRETA (por id): lo que la persona alcanza, no solo lo que lista su agenda.
  const visibles = sucursalesAlcanzables(req);
  if (visibles === null) return {};
  return { clinic: { $in: [req.clinicId, ...visibles] } };
};

/**
 * LAS CITAS QUE VE UN MÉDICO EN SU AGENDA (lista, calendario y «hoy»).
 *
 *  · Cualquier médico: las suyas, y solo con la atención ya ASIGNADA por
 *    mostrador — una cita pendiente con su nombre todavía no es suya.
 *  · Odontología (sep-2026): las de TODOS los odontólogos, y también las
 *    pendientes — ellos agendan sus controles y atienden directo, sin pasar
 *    por mostrador (ver `assignDoctor`). Ver utils/odontologiaCompartida.js.
 */
async function filtroAgendaDelDoctor(req) {
  if (esOdontologiaCompartida(req.role)) {
    const ids = await idsDeOdontologos();
    // Él mismo, aunque su rol en esa sede sea otro: sus citas no pueden caerse.
    if (!ids.some((id) => String(id) === String(req.user._id))) ids.push(req.user._id);
    /**
     * TODA LA AGENDA DE LA SUCURSAL «ODONTOLOGÍA» (sep-2026).
     *
     * Mirar solo las citas de odontólogos dejaba fuera las que agenda caja o
     * administración en esa sucursal: nacen SIN doctor (o con el de otra
     * persona) y no salían en la agenda de nadie del consultorio. En la
     * sucursal de odontología ve TODAS —pendientes y sin asignar incluidas—;
     * en Central, Extensión y el resto, solo las de odontólogos, como antes.
     */
    const sedes = await sedesDeOdontologia();
    return {
      $or: [
        { clinic: { $in: sedes } },
        filtroCitasDelDoctor(ids, { incluirSinAsignar: true }),
      ],
    };
  }
  if (req.role === 'odontologia_neurofocal') {
    return filtroCitasDelDoctor(req.user._id, { incluirSinAsignar: true });
  }
  return filtroCitasDelDoctor(req.user._id);
}

/**
 * LA SEDE DE TRABAJO DE HOY DE UN ENFERMERO (nov-2026).
 *
 * Para quien está marcado «trabaja en todas las sucursales» es `User.activeClinicId`: la
 * última sede que ELIGIÓ (se escribe en /auth/select-clinic). Es exactamente la que usa
 * `notificarRol` para decidir a quién le suenan los avisos de enfermería, así que la agenda
 * y la campana responden SIEMPRE lo mismo.
 *
 * Antes la agenda usaba la sede de la SESIÓN (el token). Con dos sesiones abiertas se
 * separaban: Karla eligió Extensión por la mañana en un navegador y luego abrió el sistema
 * desde el navegador interno de Facebook, con una sesión vieja de Central. Le sonaban los
 * avisos de Extensión y su bandeja salía vacía. Sin sede activa guardada, o si ya no la
 * alcanza, la de la sesión como siempre.
 */
function sedeDeEnfermeria(req) {
  const activa = req.user?.worksInAllClinics && req.user?.activeClinicId ? String(req.user.activeClinicId) : null;
  if (activa && (activa === String(req.clinicId) || alcanzaSucursal(req, activa))) return activa;
  return req.clinicId;
}

/**
 * LA CONSULTA DE LA AGENDA, en un solo sitio.
 *
 * La usan DOS lectores: la lista completa (getAppointments, que luego puebla
 * pacientes, doctores y servicios) y el resumen del CALENDARIO
 * (getCalendarSummary, que solo quiere día y estado de cada cita). Que ambos
 * compartan la MISMA construcción es lo que hace que el calendario y la lista
 * del día digan siempre lo mismo: un mes se cuenta con los mismos filtros con
 * los que después se abre el día.
 *
 * Extraído de getAppointments tal cual estaba (incluidos los comentarios de
 * cada regla, que siguen valiendo para los dos).
 */
async function construirQueryAgenda(req, {
  startDate,
  endDate,
  doctor,
  status,
  createdBy,
  isFirstVisit,
  service,
  excludeService,
  fromTime,
  toTime,
  room,
  patient,
  conversation,
  origin,
  q,
  clinic: clinicParam,
}, { alcance = sucursalesAlcanzables } = {}) {
  // Conjunto de sucursales a consultar:
  //  - `clinic=all` → VISTA UNIFICADA: todas las sucursales a las que el usuario
  //    tiene acceso (superadmin = todas). Así ninguna cita queda "escondida" por
  //    la sucursal activa (p.ej. una cita creada con "sucursal destino" distinta).
  //  - `clinic=<id>` (distinto al activo, con acceso) → esa sucursal (call center
  //    agendando para otra sede).
  //  - `clinic=company:<id>` → todas las sucursales de esa empresa.
  //  - por defecto → la sucursal activa del usuario.
  /**
   * QUIÉN VE LA AGENDA DE TODAS LAS SUCURSALES (`sedesVisibles === null`).
   *
   * Sale de `sucursalesAlcanzables`, la MISMA función que usa `filtroSucursalCita`
   * para las escrituras: leer y escribir tienen que responder igual, o la cita
   * se ve en la lista y ningún botón la encuentra. Son dos motivos:
   *
   *  · POR EL ROL — mostrador, administración y call center. El cajero está
   *    asignado a UNA sede y con eso el filtro «Todas las sucursales» no le
   *    salía nunca; pero quien atiende el mostrador y el teléfono necesita ver
   *    dónde está agendado un paciente sin preguntar por otra sede.
   *  · POR LA PERSONA — quien está marcado como «trabaja en todas las
   *    sucursales». Es el caso de la enfermera que cubre dos sedes: sus citas
   *    del día estaban agendadas en la otra y la agenda le salía VACÍA.
   *
   * Al resto —un doctor o un enfermero de una sola sede— no le cambia nada:
   * sigue viendo las sucursales que tiene asignadas.
   *
   * Para call center y marketing son TODAS LAS EMPRESAS, sea cual sea la del menú
   * lateral (27-12-2026).
   */
  const convValida = conversation && mongoose.Types.ObjectId.isValid(String(conversation));
  // LAS CITAS DE UN CHAT salen completas para quien usa la bandeja, sean de la empresa que
  // sean: el chat y el paciente son de todas. Ver no es editar: `getAppointments` marca
  // las que esta persona no puede tocar.
  const deUnChat = convValida && ['admin', 'administrador', 'call_center', 'marketing'].includes(req.role);
  const sedesVisibles = deUnChat ? null : alcance(req);
  const deEmpresa = sucursalesDeEmpresaPedida(clinicParam, sedesVisibles);
  let clinicScope; // valor para query.clinic; null = sin filtro (todas)
  if (clinicParam === 'all') {
    clinicScope = sedesVisibles === null ? null : { $in: sedesVisibles };
  } else if (deEmpresa) {
    clinicScope = { $in: deEmpresa };
  } else if (clinicParam && String(clinicParam) !== String(req.clinicId)) {
    clinicScope = alcanzaSucursal(req, clinicParam) ? clinicParam : req.clinicId;
  } else {
    clinicScope = req.clinicId;
  }
  /**
   * EL ENFERMERO MIRA LA SEDE QUE ELIGIÓ AL ENTRAR (sep-2026).
   *
   * La persona marcada «en todas las sucursales» veía aquí las citas de
   * enfermería de TODAS las sedes — y una bandeja mezclando Central con
   * Extensión no se puede cuadrar: no se sabe dónde está el paciente. Ahora
   * manda la sucursal del token, que es la que seleccionó en el login (y la
   * que cambia desde el header); las citas de las demás ni aparecen, igual
   * que sus avisos (ver notificarRol). Al enfermero de una sola sede no le
   * cambia nada: ya era su sede.
   */
  if (req.role === 'enfermero' && req.clinicId) {
    clinicScope = sedeDeEnfermeria(req);
  }
  const query = {};
  if (clinicScope !== null) query.clinic = clinicScope;

  if (startDate && endDate) {
    /**
     * EL RANGO ES DE DÍAS ENTEROS, POR LAS DOS PUNTAS.
     *
     * `parseLocalDate` devuelve las 12:00 (así se guarda `date`), y el final
     * se estiraba a las 23:59 pero el principio se quedaba a mediodía. Con las
     * citas agendadas daba igual —todas caen justo en las 12:00— pero una cita
     * registrada con la hora dentro del campo del día, como las atenciones sin
     * cita de la MAÑANA, quedaba por debajo del corte: existía y no salía.
     */
    const start = parseLocalDate(startDate);
    const end = parseLocalDate(endDate);
    if (start) start.setHours(0, 0, 0, 0);
    if (end) end.setHours(23, 59, 59, 999);
    query.date = { $gte: start, $lte: end };
  }
  // UNO o VARIOS separados por coma: la agenda filtra por varios médicos a la
  // vez (sep-2026, igual que el filtro de servicio).
  const doctores = doctor ? String(doctor).split(',').map((s) => s.trim()).filter(Boolean) : [];
  if (status) query.status = status;
  if (createdBy) query.createdBy = createdBy;
  if (isFirstVisit === 'true') query.isFirstVisit = true;
  else if (isFirstVisit === 'false') query.isFirstVisit = { $ne: true };
  if (service) {
    /**
     * EL FILTRO DE SERVICIO MIRA EL CATÁLOGO DE LA AGENDA, no el inventario.
     *
     * El listado que el usuario elige al agendar una cita es
     * `appointment-service-items`; el inventario ni se usa para esto. Filtrar
     * por `services.product` —el arreglo legado— dejaba la agenda sin ninguna
     * cita aunque el servicio estuviera delante en cada tarjeta: la cita de
     * hoy guarda su servicio en `serviceItem`, no en el inventario.
     *
     * Se mantiene el filtro legado como $or para no perder las citas viejas
     * que solo tienen el producto del inventario.
     *
     * VARIOS A LA VEZ (sep-2026): el cliente manda los ids separados por coma;
     * cada uno se expande a sus tres formas (serviceItem, serviceName, legado)
     * y cualquiera de ellas casa.
     */
    const servicios = String(service).split(',').map((s) => s.trim()).filter(Boolean);
    const nombres = await serviciosDelFiltro(req, servicios);
    Object.assign(query, require('../utils/agendaServiceFilter').agendaServiceFilter([...servicios, ...nombres], nombres).query);
  }
  if (excludeService) {
    const excluded = [...new Set(String(excludeService).split(',').map((s) => s.trim()).filter(Boolean))];
    if (excluded.some((id) => !mongoose.isObjectIdOrHexString(id))) {
      throw Object.assign(new Error('Los servicios excluidos no son válidos.'), { status: 400 });
    }
    if (excluded.length) {
      const catalog = await serviciosDelFiltro(req, excluded);
      const selection = require('../utils/agendaServiceFilter').agendaServiceFilter([...excluded, ...catalog], catalog);
      query.$and = [...(query.$and || []), { $nor: selection.query.$or }];
    }
  }
  if (room) query.room = room;
  /**
   * LAS CITAS DE UN CHAT (`conversation`): las del paciente del chat Y las que
   * se agendaron DESDE ese chat para otra persona (la madre que pide hora para
   * el niño). Con `patient` y `conversation` juntos es un «o», no un «y»: el
   * panel del chat tiene que enseñar las dos para poder editarlas o
   * reagendarlas sin salir de la conversación.
   */
  if (convValida && patient) {
    query.$and = [...(query.$and || []), { $or: [{ patient }, { conversation }] }];
  } else if (convValida) {
    query.conversation = conversation;
  } else if (patient) {
    query.patient = patient;
  }
  if (origin) query.origin = origin;
  // Filtro por rango de horario (HH:MM)
  if (fromTime && toTime) {
    query.startTime = { $gte: fromTime, $lte: toTime };
  } else if (fromTime) {
    query.startTime = { $gte: fromTime };
  } else if (toTime) {
    query.startTime = { $lte: toTime };
  }

  /**
   * LOS FILTROS EXTRA NO SE PISAN ENTRE ELLOS.
   *
   * El filtro de doctor y el de servicio traen cada uno su `$or`: con
   * `Object.assign` el segundo pisaba al primero y «Filtrar por servicio»
   * devolvía citas del doctor sin respetar el servicio (o al revés, según el
   * orden). Ambos van dentro de un `$and` para que se acumulen.
   */
  const extras = [];
  /**
   * EL FILTRO DE DOCTOR MIRA LOS TURNOS, no solo el espejo `doctor` (oct-2026).
   * El espejo es el ÚLTIMO doctor que atendió: en las citas de dos médicos
   * («ginecología → medicina general») la primera desaparecía del filtro y la
   * agenda decía que había trabajado dos días cuando fueron veinte. Va en
   * `extras` porque trae su propio `$or`.
   */
  if (doctores.length) extras.push(filtroCitasConDoctor(doctores));
  if (isDoctorRole(req.role)) {
    // Su turno VIGENTE o uno que ya atendió: al doctor que va segundo la cita
    // no le aparece hasta que el primero termine (ver filtroCitasDelDoctor).
    // Y solo con la atención ya asignada por mostrador: una cita pendiente con
    // su nombre todavía no es suya (sep-2026).
    extras.push(await filtroAgendaDelDoctor(req));
  }
  // El call center puede ver TODAS las citas agendadas (no solo las suyas).
  if (req.role === 'enfermero') {
    extras.push(await filtroEnfermeria(req));
  }
  // Siempre en `$and`: el filtro de servicio ya puede haber dejado su propio
  // `$or` en la query, y un Object.assign lo pisaba.
  if (extras.length) query.$and = [...(query.$and || []), ...extras];

  /**
   * Búsqueda libre por paciente (nombre, apellido, cédula o teléfono).
   *
   * POR PALABRAS SUELTAS y sin tildes (ver `utils/nameSearch.js`): «tommy
   * solano» encuentra a «TOMMY NELSON SOLANO PEÑAFIEL», que con la expresión
   * regular del texto tal cual no aparecía. El teléfono va aparte, por
   * `phoneSearchRegex`, que compara dígitos y no se puede partir en palabras.
   */
  if (q && String(q).trim()) {
    const term = String(q).trim();
    // También por los otros números e identificaciones del paciente (el
    // celular viejo, el RUC además de la cédula).
    const porNombre = nameSearchFilter(term, ['firstName', 'lastName', 'cedula', 'identificationAliases']);
    const telefono = phoneSearchRegex(term);
    const alternativas = [
      ...(porNombre ? [porNombre] : []),
      ...(telefono ? [{ phone: telefono }, { whatsapp: telefono }, { otherPhones: telefono }] : []),
    ];
    /**
     * SIN FILTRAR AL PACIENTE POR SUCURSAL (oct-2026). Los pacientes son de
     * TODAS las sedes y empresas: su `clinic` es solo donde se registró. Al
     * buscarlo aquí por esa sucursal, el paciente que registró el call center
     * (o la otra sede) no aparecía, y la agenda —calendario y lista— salía en
     * blanco aunque tuviera citas. Desde multiempresa le pasaba también a
     * administración y caja con «todas las sucursales». Las CITAS ya van
     * recortadas por sucursal en `query.clinic`; eso basta.
     */
    const matched = await Patient.find({
      // Sin ninguna alternativa (texto de solo signos) no debe casar nada, y
      // un `$or: []` lo rechaza mongo.
      ...(alternativas.length ? { $or: alternativas } : { _id: null }),
    }).select('_id');
    const ids = matched.map((p) => p._id);
    if (query.patient) {
      // Si ya filtró por paciente concreto, lo respetamos.
    } else {
      query.patient = { $in: ids };
    }
  }

  return query;
}

/**
 * Para los REPORTES (Analíticas por programa): los mismos filtros, pero con el alcance de
 * los reportes, que es la empresa activa también para marketing.
 */
exports.buildAgendaQuery = (req, params) => construirQueryAgenda(req, params, { alcance: sucursalesVisibles });

/**
 * Los servicios por los que se filtra. Cada empresa tiene SU copia del catálogo, con ids
 * propios: en la agenda de todas las empresas, «Consulta» son las de todas.
 */
async function serviciosDelFiltro(req, ids) {
  const elegidos = await AppointmentServiceItem.find({ _id: { $in: ids } }).select('name').lean();
  if (!veTodasLasEmpresas(req) || !elegidos.length) return elegidos;
  return AppointmentServiceItem.find({ name: { $in: elegidos.map((s) => s.name) } }).select('name').lean();
}

exports.getAppointments = async (req, res) => {
  try {
    const query = await construirQueryAgenda(req, req.query);

    const appointments = await Appointment.find(query)
      .populate('patient', POPULATE_PATIENT)
      .populate('doctor', POPULATE_DOCTOR)
      .populate('attendedByNurse', POPULATE_DOCTOR)
      .populate('createdBy', POPULATE_CREATOR)
      .populate('serviceItem', POPULATE_SERVICE_ITEM)
      .populate('turns.user', POPULATE_DOCTOR)
      .populate('room', 'name code')
      .populate({ path: 'clinic', select: 'name nombreComercial company', populate: { path: 'company', select: 'name' } })
      .populate('services.product', 'name code salePrice category nursingService')
      .populate('chargeRegisteredBy', 'name')
      .sort({ date: 1, startTime: 1 });

    /**
     * ODONTOLOGÍA COMPARTIDA: la pantalla necesita saber si el turno vigente es
     * de CUALQUIER odontólogo para ofrecer «Atender» aunque no sea el suyo. No
     * puede deducirlo sola: de los demás solo le llega el nombre.
     */
    if (esOdontologiaCompartida(req.role)) {
      const ids = (await idsDeOdontologos()).map(String);
      const marcadas = [];
      for (const a of appointments) {
        const o = a.toJSON();
        o.turnoOdontologiaCompartido = await turnoVigenteEsDeOdontologia(a, ids);
        marcadas.push(o);
      }
      return res.json(await conSesionesPrepagadas(req, marcadas));
    }

    /**
     * LO COBRADO DE CADA CITA (oct-2026, factura desde la agenda). Para quien
     * cobra: la agenda pide cobrar antes de asignar, y para eso tiene que saber
     * si la cita ya tiene su venta. Son las ventas vigentes enlazadas a la cita.
     */
    const citas = appointments.map((a) => a.toJSON());
    // A la vez: las sesiones se anotan en `citas`; los cobros vienen en copias.
    const [conCobros] = await Promise.all([
      require('../services/appointmentCharges').attachAppointmentCharges(req, citas),
      conSesionesPrepagadas(req, citas),
    ]);
    citas.forEach((c, i) => {
      if (conCobros[i].cobro) c.cobro = conCobros[i].cobro;
      if (conCobros[i].coberturaSesiones) c.coberturaSesiones = conCobros[i].coberturaSesiones;
      if (conCobros[i].coberturaDisponible) c.coberturaDisponible = conCobros[i].coberturaDisponible;
      // El chat enseña también las de otras empresas: las que no puede tocar, solo lectura.
      if (req.query.conversation) c.soloLectura = !alcanzaSucursal(req, c.clinic?._id || c.clinic);
    });
    res.json(citas);
  } catch (error) {
    console.error('[getAppointments] ERROR:', error);
    res.status(error.status || 500).json({ message: error.status ? error.message : 'Error al obtener citas', error: error.message, stack: error.stack });
  }
};

/** Busca las citas del doctor por paciente en todo su historial, sin el día/mes visible. */
exports.searchDoctorAppointments = async (req, res) => {
  try {
    const q = String(req.query.q || '').trim();
    if (q.length < 2) return res.status(400).json({ message: 'Escribe al menos dos caracteres para buscar' });
    const page = Math.min(1000, Math.max(0, Number.parseInt(req.query.page, 10) || 0));
    const limit = 25;
    // La misma política de sucursales y turnos que usa la agenda del doctor.
    const query = await construirQueryAgenda(req, { q, clinic: 'all' });
    const rows = await Appointment.find(query)
      .select('patient clinic date startTime endTime status serviceName serviceItem doctor turns currentTurnUser currentTurnKind consultationStartedAt consultationEndedAt')
      .populate('patient', POPULATE_PATIENT)
      .populate('clinic', 'name nombreComercial')
      .sort({ date: -1, startTime: -1, _id: -1 })
      .skip(page * limit)
      .limit(limit + 1)
      .lean();
    res.json({ appointments: rows.slice(0, limit), hasMore: page < 1000 && rows.length > limit });
  } catch (error) {
    console.error('[searchDoctorAppointments] ERROR:', error);
    res.status(500).json({ message: 'Error al buscar citas', error: error.message });
  }
};

/**
 * RESUMEN DEL CALENDARIO: lo mínimo que esa vista necesita.
 *
 * La vista de calendario del mes NO pinta citas: pinta POR DÍA el total y los
 * contadores por estado (pendiente / asistida / no asistió — mismo criterio que
 * siempre). Antes pedía `GET /appointments` del mes entero, con paciente,
 * doctor, turnos, sucursal y servicios POBLADOS, para contar en el navegador:
 * con un mes cargado la petición se llevaba megas de JSON y la agenda tardaba
 * una eternidad en abrirse.
 *
 * Aquí se leen SOLO dos campos por cita (`date` y `status`) y se agrupa en el
 * servidor. Mismos filtros que la lista (ver `construirQueryAgenda`), así que
 * el número de cada celda cuadra con el día que se abre después.
 */
exports.getCalendarSummary = async (req, res) => {
  try {
    const query = await construirQueryAgenda(req, req.query);
    const filas = await Appointment.find(query).select('date status clinic').lean();

    /**
     * EL RESUMEN DEL MES POR ESTADO Y POR SUCURSAL (oct-2026). La agenda
     * enseña encima del calendario cuántas citas hay pendientes, confirmadas,
     * asistidas, completadas, canceladas y sin asistir, y ese mismo desglose
     * por sucursal. Va por día (`estados`, `sucursales`) para que el cliente
     * sume el mes sin otra petición; los contadores de siempre no cambian.
     */
    const idsSede = [...new Set(filas.map((a) => String(a.clinic || '')).filter(Boolean))];
    const sedes = idsSede.length
      ? await Clinic.find({ _id: { $in: idsSede } }).select('name nombreComercial').lean()
      : [];
    const nombreSede = new Map(sedes.map((c) => [String(c._id), c.nombreComercial || c.name || '']));
    const estadosVacios = () => ({ pendiente: 0, confirmada: 0, asistida: 0, completada: 0, no_asistio: 0, cancelada: 0 });

    // La fecha se guarda al mediodía LOCAL (ver parseLocalDate): contar por
    // año/mes/día del objeto Date en el huso del servidor es exactamente el día
    // que se guarda, sin depender de cómo MongoDB serialice en UTC.
    const ymdDe = (d) => (d instanceof Date
      ? `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
      : String(d || '').slice(0, 10));
    const dias = new Map();
    for (const a of filas) {
      const key = ymdDe(a.date);
      if (!key) continue;
      let dia = dias.get(key);
      if (!dia) {
        dia = { date: key, total: 0, pendiente: 0, asistida: 0, no_asistio: 0, estados: estadosVacios(), sucursales: {} };
        dias.set(key, dia);
      }
      dia.total += 1;
      const s = a.status;
      if (s === 'asistida' || s === 'completada') dia.asistida += 1;
      else if (s === 'no_asistio') dia.no_asistio += 1;
      else if (s !== 'cancelada') dia.pendiente += 1;

      const estado = dia.estados[s] !== undefined ? s : 'pendiente';
      dia.estados[estado] += 1;
      const sede = String(a.clinic || '');
      if (!dia.sucursales[sede]) {
        dia.sucursales[sede] = { nombre: nombreSede.get(sede) || 'Sin sucursal', total: 0, ...estadosVacios() };
      }
      dia.sucursales[sede].total += 1;
      dia.sucursales[sede][estado] += 1;
    }
    res.json([...dias.values()].sort((x, y) => x.date.localeCompare(y.date)));
  } catch (error) {
    console.error('[getCalendarSummary] ERROR:', error);
    res.status(error.status || 500).json({ message: error.status ? error.message : 'Error al resumir el calendario', error: error.message });
  }
};

exports.getAppointment = async (req, res) => {
  try {
    // Vista unificada: la cita puede pertenecer a cualquier sucursal del usuario.
    const appointment = await Appointment.findOne({ _id: req.params.id })
      .populate('patient', POPULATE_PATIENT + ' address')
      .populate('doctor', POPULATE_DOCTOR)
      .populate('createdBy', POPULATE_CREATOR)
      .populate('serviceItem', POPULATE_SERVICE_ITEM)
      // Con su producto del inventario: cobrar la cita los precarga como ítems.
      .populate('additionalServices.serviceItem', 'name product')
      .populate('turns.user', POPULATE_DOCTOR)
      .populate('clinic', 'name nombreComercial')
      .populate('rescheduleHistory.rescheduledBy', 'name email')
      .populate('referral', 'fromDoctor toDoctor specialty reason status')
      .populate('treatmentRef', 'name status')
      .populate('chargeRegisteredBy', 'name')
      .populate('services.product', 'name code salePrice category nursingService');

    if (!appointment) return res.status(404).json({ message: 'Cita no encontrada' });
    /**
     * ALCANCE: la MISMA fuente que la lista y que las escrituras.
     *
     * Aquí se armaba a mano con `user.clinics[]` a secas, y ese era el último
     * espejo que quedaba sin actualizar del arreglo de «la enfermera que rota
     * entre sedes»: el check de «trabaja en todas las sucursales» ya valía para
     * VER la agenda y para tocar la cita, pero no para leer UNA cita por id.
     *
     * Se veía así, y cuesta relacionarlo con una sucursal: la enfermera abría la
     * ficha del paciente desde el aviso, veía sus seguimientos —esos no se
     * filtran por sede— y no le salía «Terminar mi parte», porque la pantalla
     * pide la cita por id para saber de quién es el turno y esa petición
     * devolvía 404. Tenía que salir a la agenda a cerrarla, donde sí funcionaba.
     */
    const apptClinicId = String(appointment.clinic?._id || appointment.clinic);
    const visibles = sucursalesAlcanzables(req);
    let canAccess = visibles === null || visibles.some((c) => String(c) === apptClinicId);
    if (!canAccess) return res.status(404).json({ message: 'Cita no encontrada' });
    // Con sus sesiones prepagadas: el cobro no precarga lo que ya está pagado.
    const [conSesiones] = await conSesionesPrepagadas(req, [appointment.toJSON()]);
    const [conCobros] = await require('../services/appointmentCharges').attachAppointmentCharges(req, [conSesiones]);
    res.json(conCobros);
  } catch (error) {
    // Con el motivo: el resto del archivo lo devuelve y aquí no, así que un fallo
    // de esta ruta llegaba como un 500 mudo imposible de diagnosticar.
    res.status(500).json({ message: 'Error al obtener cita', error: error.message });
  }
};

const buildServicesSnapshot = async (clinicId, items) => {
  if (!Array.isArray(items) || items.length === 0) return [];
  const ids = items
    .map((s) => (typeof s === 'string' ? s : s.product))
    .filter(Boolean);
  if (ids.length === 0) return [];
  // Catálogo compartido entre sucursales: se resuelve el servicio por _id, no por la
  // sucursal dueña. La disponibilidad por sucursal (availableInClinics) se valida
  // aparte en createAppointment.
  const products = await Product.find({ _id: { $in: ids } }).select(
    'name salePrice'
  );
  const byId = new Map(products.map((p) => [String(p._id), p]));
  return ids
    .map((id) => byId.get(String(id)))
    .filter(Boolean)
    .map((p) => ({ product: p._id, name: p.name, price: p.salePrice }));
};

// El valor de la cita, su canje y su pago adelantado viven en su propia
// utilidad: entran por cinco puertas y una copia por puerta ya se demostro que
// se desincroniza (ver utils/appointmentValue.js).
const { puedeFijarValor, aplicarValorDeCita, podarSinCobro } = require('../utils/appointmentValue');
const appointmentAdvances = require('../services/appointmentAdvances');
/**
 * Resuelve el servicio de agenda y le suma un uso (ordena el buscador por lo
 * más pedido). Devuelve null si no llega ninguno: el servicio dejó de ser
 * obligatorio para poder agendar.
 */
async function resolverServicioAgenda(serviceItemId) {
  if (!serviceItemId) return null;
  try {
    const AppointmentServiceItem = require('../models/AppointmentServiceItem');
    return await AppointmentServiceItem.findByIdAndUpdate(
      serviceItemId,
      { $inc: { usageCount: 1 } },
      { new: true }
    );
  } catch {
    return null;
  }
}

/**
 * LOS BLOQUEOS DE HORARIO QUE APLICAN A UNA CITA, en un solo sitio.
 *
 * Viven en utils/timeBlockCheck.js para que TODAS las puertas donde nace una
 * cita —crear y editar aquí, la tanda del chat/CRM y la reserva pública—
 * apliquen exactamente la misma regla. Antes solo estaban aquí y la puerta del
 * CRM dejaba agendar encima de un bloqueo del día 20 sin decir nada.
 */
const {
  bloqueosQueAplican,
  bloqueoQueRechaza,
  bloqueaElHorario,
  mensajeBloqueo,
} = require('../utils/timeBlockCheck');

/**
 * QUIEN ATIENDE TIENE QUE SER DE LA SUCURSAL DE LA CITA.
 *
 * Caja asigna citas de cualquier sede desde su mostrador, y el selector le
 * ofrece el personal DE ESA SEDE. Pero si llega un id de otra sucursal —una
 * pestaña abierta desde antes, una pantalla sin recargar— la cita quedaría a
 * nombre de alguien que no la va a ver nunca: la agenda de un doctor filtra por
 * las sucursales que tiene asignadas. Un error claro en el mostrador es mucho
 * mejor que una cita en el limbo.
 *
 * Fuente única de las DOS puertas por las que se reparte la atención: asignarla
 * cuando el paciente llega (`assignDoctor`) y dejarla elegida al agendar
 * (`createAppointment`). Ya pasó una vez que una comprobación sobre personal se
 * quedó sin `worksInAllClinics` y el selector ofrecía a quien la escritura
 * rechazaba (ver la memoria de "personal en todas las sucursales").
 *
 * @returns {string|null} el mensaje de error, o null si todo el mundo encaja.
 */
async function validarPersonalDeLaSede(ids, clinicId) {
  const aAsignar = [...new Set((ids || []).filter(Boolean).map(String))];
  if (!aAsignar.length) return null;

  const User = require('../models/User');
  const encontrados = await User.find({ _id: { $in: aAsignar } })
    .select('name clinics active isSuperAdmin worksInAllClinics companies')
    .lean();
  /**
   * Se juzga solo a quien TIENE sucursales asignadas: si el usuario no tiene
   * ninguna no se sabe dónde atiende, y el caso que importa —el doctor que
   * trabaja en otra sede— siempre las tiene. El super-admin ve todas las
   * sucursales, así que él nunca está fuera. Y `worksInAllClinics` —el check de
   * "rota entre sedes"— cuenta aquí igual que en `getRoleForClinic`: si el
   * selector se lo ofrece al mostrador, tiene que poder asignarlo.
   */
  const atiendeAqui = (u) =>
    u.active !== false &&
    (u.isSuperAdmin ||
      coversClinic(u, clinicId) ||
      !(u.clinics || []).length ||
      (u.clinics || []).some((c) => String(c.clinic) === String(clinicId)));
  const fuera = encontrados.filter((u) => !atiendeAqui(u));
  if (!fuera.length && encontrados.length === aAsignar.length) return null;

  const nombres = fuera.map((u) => u.name).filter(Boolean).join(', ');
  return nombres
    ? `${nombres} no atiende en la sucursal de esta cita. Elige personal de esa sede.`
    : 'Alguien de la cola ya no existe o no atiende en la sucursal de esta cita.';
}

/**
 * Normaliza la cola de atención que llega del cliente (`steps`).
 *
 * Un paso de doctor SIN persona no existe (`asignarTurnos` lo descarta y la
 * cita nacería sin turnos, invisible para todos); uno de enfermería sí: sin
 * nombre sale a la bandeja de todos y lo toma el primero que lo vea.
 */
function normalizarPasos(steps) {
  if (!Array.isArray(steps)) return [];
  const { saneaSueroPlano } = require('../utils/suero');
  return steps
    .map((p) => {
      if (p?.kind !== 'enfermeria') return p?.user ? { kind: 'doctor', user: String(p.user) } : null;
      /**
       * El suero del paso se sanea contra el catálogo por la MISMA función que
       * la receta: así la ampolla se guarda con su código y, al aplicarla, se
       * encuentra en el inventario y se descuenta. Sin ampollas no hay suero
       * (una bolsa vacía no es nada que aplicar).
       *
       * Un suero solo tiene sentido en un turno de enfermería: el doctor receta,
       * no pone la vía.
       */
      const suero = saneaSueroPlano(p.serum);
      return {
        kind: 'enfermeria',
        user: p.user ? String(p.user) : null,
        /**
         * UN PASO, VARIOS ENFERMEROS (sep-2026): `users` es la lista de
         * nombrados del paso — todos atienden al mismo paciente a la vez,
         * cada uno su parte. `user` queda como el primero para las pantallas
         * que leen el turno a secas.
         */
        users: Array.isArray(p.users)
          ? p.users.map((u) => String(u || '')).filter(Boolean)
          : (p.user ? [String(p.user)] : []),
        serviceName: String(p.serviceName || '').trim(),
        serviceItem: p.serviceItem || null,
        serum: suero ? { base: suero.serumBase, components: suero.serumComponents } : undefined,
        // Lo devuelve la pantalla tal cual lo recibió: es la marca de que ese
        // suero YA está escrito en la ficha y no hay que volver a escribirlo.
        // Puede ser un suero YA EXISTENTE escogido desde la ficha, sin mandar
        // una composición nueva. No lo borres por exigir `suero`: esta
        // referencia es precisamente la que permite mostrar solo ese
        // seguimiento al enfermero.
        serumFollowUp: p.serumFollowUp ? String(p.serumFollowUp) : null,
        // Y si lo que escogió mostrador se SUMA a la bolsa del servicio en vez
        // de abrir una receta nueva (ver el campo en models/Appointment.js).
        serumMergeIntoService: !!(suero && p.serumMergeIntoService),
        /**
         * SUEROS ADICIONALES (oct-2026): hay pacientes a los que en la misma
         * cita se les ponen dos sueros. Cada uno se sanea igual que el principal
         * y lleva su propia receta en la ficha (`serumFollowUp`). Uno sin
         * ampollas no es un suero: se descarta, y si ya estaba escrito, la
         * limpieza de huérfanos lo quita de la ficha.
         */
        extraSerums: (Array.isArray(p.extraSerums) ? p.extraSerums : [])
          .map((x) => {
            const extra = saneaSueroPlano(x?.serum || x);
            if (!extra) return null;
            return {
              base: extra.serumBase,
              components: extra.serumComponents,
              serumFollowUp: x?.serumFollowUp ? String(x.serumFollowUp) : null,
              // Señal de la pantalla, como `serumTocado`: no se guarda.
              serumTocado: !!(x?.serumFollowUp && x?.serumTocado),
            };
          })
          .filter(Boolean),
        /**
         * INDICACIONES PARA ENFERMERÍA (sep-2026): lo que mostrador le escribe
         * a la enfermera para este paso. Va con el suero a la barra de atención.
         */
        nurseInstructions: String(p.nurseInstructions || '').trim(),
        /**
         * HIDROTERAPIA (sep-2026): la marca mostrador en el paso de enfermería.
         * La enfermera la ve en su barra y da fe de si la realizó.
         */
        hidroterapia: !!p.hidroterapia,
        /**
         * SEÑAL DE LA PANTALLA, no un campo del turno: `asignarTurnos` copia
         * campos concretos y este no está, así que no se guarda en la cita.
         *
         * Dice que ese suero se CORRIGIÓ a mano y que hay que reescribir la
         * receta que ya estaba, en vez de dejarla como está. Antes la pantalla
         * resolvía esto mandando `serumFollowUp: null`, y eso escribía una
         * SEGUNDA bolsa dejando la equivocada en la ficha.
         */
        serumTocado: !!(suero && p.serumFollowUp && p.serumTocado),
      };
    })
    .filter(Boolean);
}

/**
 * ESCRIBE EN LA FICHA LOS SUEROS DE LOS TURNOS, Y CORRIGE LOS QUE CAMBIARON.
 *
 * Recorre los turnos de enfermería con suero indicado:
 *   · sin escribir todavía  → lo escribe como una línea de receta más —la que
 *     enfermería puede dar por aplicada— y anota en el turno dónde quedó;
 *   · ya escrito y sin tocar → no hace nada. Volver a guardar la asignación no
 *     duplica: es la marca la que lo impide, no la suerte;
 *   · ya escrito y CORREGIDO (viene en `tocados`) → reescribe AQUELLA receta.
 *     Sin esto, quien se equivocaba de ampolla no tenía vuelta atrás desde la
 *     cita: la pantalla solo decía «ya está en los seguimientos».
 *
 * Devuelve qué se escribió, qué se corrigió y qué no se pudo tocar porque el
 * paciente ya lo tenía puesto, para que la pantalla lo diga.
 */
async function sembrarSuerosDeLosTurnos(apt, req, { tocados = new Set() } = {}) {
  const {
    sembrarSueroEnFicha, sumarSueroAlSeguimiento, reescribirSueroDelSeguimiento,
    hayQueSepararElSuero, nombreDeLaCita,
  } = require('../utils/sueroDeCita');
  const { lineaDeRecetaDeSuero } = require('../utils/suero');
  const sembrados = [];
  const corregidos = [];
  const avisos = [];

  /**
   * LA BOLSA DEL SERVICIO SOLO LA REESCRIBE UN PASO.
   *
   * «Sumar a la bolsa del servicio» (`serumMergeIntoService`) reescribe la
   * composición de una receta que ya existe. Con DOS pasos de enfermería
   * marcados así —un detox en dos tandas, cada una con sus ampollas— el segundo
   * pisaba lo que había escrito el primero y esas ampollas desaparecían de la
   * ficha sin que nadie lo notara: peor que duplicar, porque no se ve.
   *
   * Así que se funde UNO —el primero, que es el que de verdad continúa el suero
   * del servicio— y los siguientes escriben su propia receta, que es lo que son:
   * otra preparación.
   */
  const yaFundidoEnElServicio = (apt.turns || []).some(
    (t) => t.kind === 'enfermeria' && t.serumFollowUp &&
      String(t.serumFollowUp) === String(apt.autoSerumFollowUp || '')
  );
  let fundidoEnEstaPasada = false;

  /**
   * UN PASO CON VARIOS ENFERMEROS ES UN SOLO SUERO.
   *
   * `asignarTurnos` hace un turno por cada enfermero nombrado del paso, y todos
   * llevan una copia del mismo suero. Recorrerlos uno a uno escribía la misma
   * bolsa una vez por enfermero —dos nombrados, dos recetas iguales en la
   * ficha—. Se escribe en el PRIMER turno del paso y los demás apuntan a esas
   * mismas recetas.
   */
  const primeroDelPaso = new Map();
  for (const turno of apt.turns || []) {
    if (turno.kind !== 'enfermeria') continue;
    if (turno.status === 'pendiente') {
      const primero = primeroDelPaso.get(turno.order);
      if (primero) {
        turno.serumFollowUp = primero.serumFollowUp || null;
        turno.serumMergeIntoService = !!primero.serumMergeIntoService;
        (turno.extraSerums || []).forEach((x, i) => {
          x.serumFollowUp = primero.extraSerums?.[i]?.serumFollowUp || null;
        });
        continue;
      }
      primeroDelPaso.set(turno.order, turno);
    }
    // eslint-disable-next-line no-await-in-loop
    await sembrarElPrincipal(turno);
    // eslint-disable-next-line no-await-in-loop
    await sembrarLosAdicionales(turno);
  }
  return { sembrados, corregidos, avisos };

  /**
   * OTRA CITA USA ESA MISMA RECETA: la corrección es solo de esta, así que se le escribe la
   * suya y la compartida se queda como está (ver `otrasCitasConSuero`).
   */
  async function separar(followUpId, nombre) {
    const otra = await hayQueSepararElSuero(apt, followUpId);
    if (!otra) return false;
    avisos.push(
      `El suero que corregiste también lo usa ${nombreDeLaCita(otra)}: «${nombre}» se guardó ` +
      'aparte para esta cita y el de la otra no se cambió.'
    );
    return true;
  }

  /** Lo que se hace cuando no se pudo corregir porque ya se aplicó. */
  function avisarAplicado(nombre) {
    avisos.push(
      `«${nombre}» ya se le aplicó al paciente, así que no se cambió: ` +
      'eso movió inventario y es lo que de verdad se le puso. Para corregirlo, ' +
      'anúlalo desde la ficha del paciente.'
    );
  }

  /**
   * LOS SUEROS ADICIONALES DEL PASO (oct-2026). Cada uno es su propia receta:
   * no se suman a la bolsa del servicio —esa la continúa el suero principal— y
   * llevan un nombre propio para que en la ficha no salgan dos sueros llamados
   * igual que el servicio.
   */
  async function sembrarLosAdicionales(turno) {
    const extras = turno.extraSerums || [];
    const servicio = turno.serviceName || apt.serviceName || '';
    for (let i = 0; i < extras.length; i += 1) {
      const extra = extras[i];
      const componentes = extra.components || [];
      if (!componentes.length) continue;
      const nombre = `Suero adicional${extras.length > 1 ? ` ${i + 1}` : ''}${servicio ? ` (${servicio})` : ''}`;
      const linea = lineaDeRecetaDeSuero(
        { serumBase: extra.base, serumComponents: componentes.map((c) => c.toObject?.() || c) },
        nombre
      );

      if (extra.serumFollowUp) {
        if (!tocados.has(String(extra.serumFollowUp))) continue;
        // Conserva el nombre: puede ser un suero que recetó el doctor y se
        // escogió de la ficha; corregirle las ampollas no lo vuelve otro.
        // eslint-disable-next-line no-await-in-loop
        const r = (await separar(extra.serumFollowUp, linea.name)) ? 'compartido' : await reescribirSueroDelSeguimiento({
          patientId: apt.patient,
          followUpId: extra.serumFollowUp,
          linea,
          conservarNombre: true,
        });
        if (r === 'reescrito') { corregidos.push(linea.name); continue; }
        if (r === 'aplicado') { avisarAplicado(linea.name); continue; }
        extra.serumFollowUp = null;
      }

      // eslint-disable-next-line no-await-in-loop
      const fu = await sembrarSueroEnFicha({
        clinicId: apt.clinic,
        patientId: apt.patient,
        user: req.user,
        role: req.role,
        lineas: [linea],
        motivo: servicio
          ? `Suero adicional indicado al asignar la atención (${servicio})`
          : 'Suero adicional indicado al asignar la atención',
      });
      if (fu) {
        extra.serumFollowUp = fu._id;
        sembrados.push(linea.name);
      }
    }
  }

  async function sembrarElPrincipal(turno) {
    const componentes = turno.serum?.components || [];
    if (!componentes.length) return;

    const linea = lineaDeRecetaDeSuero(
      { serumBase: turno.serum.base, serumComponents: componentes.map((c) => c.toObject?.() || c) },
      turno.serviceName || apt.serviceName
    );

    let esLaDelServicio = false;
    let separadaDelServicio = false;
    /**
     * YA ESTÁ ESCRITO: o se deja como está, o se corrige.
     *
     * La corrección es la puerta que faltaba —se escogió la ampolla equivocada
     * y la cita no dejaba arreglarlo—. Se reescribe AQUELLA receta y no se abre
     * otra: dos bolsas en la ficha se leen como dos sueros recetados.
     */
    if (turno.serumFollowUp) {
      if (!tocados.has(String(turno.serumFollowUp))) return;
      // La del SERVICIO conserva su nombre (ver reescribirSueroDelSeguimiento).
      esLaDelServicio = String(turno.serumFollowUp) === String(apt.autoSerumFollowUp || '');
      const r = (await separar(turno.serumFollowUp, linea.name)) ? 'compartido' : await reescribirSueroDelSeguimiento({
        patientId: apt.patient,
        followUpId: turno.serumFollowUp,
        linea,
        conservarNombre: esLaDelServicio,
      });
      if (r === 'reescrito') { corregidos.push(linea.name); return; }
      if (r === 'aplicado') { avisarAplicado(linea.name); return; }
      // 'sin-receta': la borraron de la ficha. 'compartido': es también de otra cita.
      // En los dos casos se escribe una para esta cita, abajo.
      separadaDelServicio = r === 'compartido' && esLaDelServicio;
      turno.serumFollowUp = null;
    }

    /**
     * SE SUMA A LA BOLSA DEL SERVICIO en vez de abrir una receta nueva.
     *
     * Es lo que pide el caso real: el servicio ya escribió su «Detox Plus» y
     * mostrador le añade una ampolla al repartir la atención. Con dos recetas
     * —las dos llamadas como el servicio— la ficha decía que se le recetaron dos
     * sueros. La pantalla marca el paso y aquí se reescribe AQUELLA composición.
     * Un paso que arma su bolsa desde cero no lleva la marca y sigue su camino.
     */
    if (
      turno.serumMergeIntoService &&
      apt.autoSerumFollowUp &&
      !yaFundidoEnElServicio &&
      !fundidoEnEstaPasada &&
      !separadaDelServicio
    ) {
      separadaDelServicio = await separar(apt.autoSerumFollowUp, linea.name);
      const sumado = !separadaDelServicio && await sumarSueroAlSeguimiento({
        patientId: apt.patient,
        followUpId: apt.autoSerumFollowUp,
        linea,
      });
      if (sumado) {
        // Apunta a la MISMA receta: volver a guardar no vuelve a tocarla.
        turno.serumFollowUp = apt.autoSerumFollowUp;
        fundidoEnEstaPasada = true;
        sembrados.push(linea.name);
        return;
      }
      // Si no se pudo (ya la aplicaron, o la receta ya no está), NO se pierde lo
      // que escogió mostrador: cae al camino normal y se escribe aparte.
    }

    const fu = await sembrarSueroEnFicha({
      clinicId: apt.clinic,
      patientId: apt.patient,
      user: req.user,
      role: req.role,
      lineas: [linea],
      motivo: turno.serviceName
        ? `Suero indicado al asignar la atención (${turno.serviceName})`
        : 'Suero indicado al asignar la atención',
    });
    if (fu) {
      turno.serumFollowUp = fu._id;
      // La bolsa del servicio de ESTA cita pasa a ser la nueva: si no, enfermería
      // tendría que resolver también la que se quedó la otra cita.
      if (separadaDelServicio) apt.autoSerumFollowUp = fu._id;
      sembrados.push(linea.name);
    }
  }
}

/**
 * BORRA DE LA FICHA LOS SUEROS QUE SE QUEDARON SIN DUEÑO.
 *
 * Se quitó el suero de un paso, o el paso entero, y su receta seguía en la
 * historia del paciente: enfermería la veía como algo pendiente de poner y nadie
 * sabía de dónde salía. Se comparan los sueros que la cita tenía escritos ANTES
 * con los que le quedan.
 *
 * La bolsa del SERVICIO (`autoSerumFollowUp`) se queda: la escribió el servicio
 * y tiene su propio ciclo — quitar un paso de enfermería no deshace el suero que
 * ese servicio lleva de serie.
 */
async function limpiarSuerosHuerfanos(apt, antes) {
  const { quitarSueroDelSeguimiento, otrasCitasConSuero } = require('../utils/sueroDeCita');
  const avisos = [];
  const vivos = new Set(
    (apt.turns || [])
      .filter((t) => t.kind === 'enfermeria')
      .flatMap(seguimientosDeSueroDelTurno)
      .map(String)
  );
  for (const id of new Set(antes || [])) {
    if (vivos.has(id)) continue;
    if (String(id) === String(apt.autoSerumFollowUp || '')) continue;
    // Otra cita lo tiene por aplicar: quitarlo de esta no se lo puede borrar a aquella.
    // eslint-disable-next-line no-await-in-loop
    if ((await otrasCitasConSuero(apt, [id])).length) continue;
    // eslint-disable-next-line no-await-in-loop
    const r = await quitarSueroDelSeguimiento({ patientId: apt.patient, followUpId: id });
    if (r === 'aplicado') {
      avisos.push(
        'El suero que quitaste ya se le había aplicado al paciente, así que sigue ' +
        'en su ficha: eso movió inventario y es lo que de verdad se le puso.'
      );
    }
  }
  return avisos;
}

/**
 * LAS CITAS DE UN MISMO PACIENTE SE CREAN DE UNA EN UNA (oct-2026): dos envíos
 * casi simultáneos pasaban los dos la comprobación de cita repetida antes de
 * que ninguno escribiera. En fila, el segundo ya ve al primero (ver
 * utils/candadoEnProceso.js). Pacientes distintos siguen en paralelo.
 */
exports.createAppointment = (req, res) =>
  require('../utils/candadoEnProceso').conCandado(
    `cita-paciente:${String(req.body?.patient || req.user?._id || '')}`,
    () => crearCita(req, res)
  );

async function crearCita(req, res) {
  try {
    if (req.body.status !== undefined && req.body.status !== 'pendiente' && !puedeCambiarEstado(req, req.body.status)) return rechazarCambioEstado(res);
    const { doctor, date, startTime, endTime, patient, services } = req.body;

    // El servicio del INVENTARIO dejó de ser obligatorio: la agenda tiene su
    // propio catálogo (`serviceItem`) desde que se separó lo operativo de lo
    // contable. `services` solo llega ya desde clientes viejos o de una cita
    // antigua que se está editando.
    const incomingServiceIds = (Array.isArray(services) ? services : [])
      .map((s) => (typeof s === 'string' ? s : s?.product))
      .filter(Boolean);

    // Caja y administración agendan para cualquier sucursal de la organización,
    // aunque su usuario esté asignado operativamente a una sola. Call center
    // conserva el alcance de las sucursales que tiene asignadas.
    /**
     * QUIEN PUEDE AGENDAR, ESCOGE LA SEDE. La ruta ya decide quién agenda; una
     * vez dentro, la sucursal es un dato de la cita y no un permiso: el paciente
     * pide la que le queda cerca. Antes se exigía tenerla asignada o ver toda la
     * organización, y eso dejaba fuera a gente que sí agenda (ver
     * `validarSucursalDestino`). Lo que sigue comprobándose es que exista y esté
     * activa, frente a un id manipulado o una sede dada de baja.
     */
    const destino = await validarSucursalDestino(req, req.body.clinic);
    if (!destino.ok) return res.status(destino.status).json({ message: destino.message });
    const targetClinicId = destino.clinicId;

    // --- Validaciones de fecha y horario ---
    const localDate = parseLocalDate(date);
    if (!localDate || Number.isNaN(localDate.getTime())) {
      return res.status(400).json({ message: 'Fecha inválida' });
    }
    // Regla de negocio: no se agenda en una fecha anterior a hoy.
    if (isPastLocalDate(localDate)) {
      return res.status(400).json({ message: PAST_DATE_MESSAGE });
    }
    // Ni HOY en una hora que ya pasó (hora Ecuador).
    if (isPastLocalDateTime(localDate, startTime)) {
      return res.status(400).json({ message: PAST_TIME_MESSAGE });
    }
    const startMin = toMinutes(startTime);
    const endMin = endTime ? toMinutes(endTime) : null;
    if (startMin === null) {
      return res
        .status(400)
        .json({ message: 'Horario inválido. Usa el formato HH:MM (24h).' });
    }
    // Espacios de la agenda de la sucursal (Configuración → Agenda). Se valida
    // AQUÍ y no solo en la pantalla porque agendan tres sitios distintos: la
    // página de Citas, el chat del call center y la reserva pública.
    {
      const paso = await slotMinutesDeClinica(targetClinicId);
      if (!isValidSlotTime(startTime, paso)) {
        return res.status(400).json({ message: slotMessage(paso), code: 'SLOT_INVALID' });
      }
    }

    /**
     * EL MISMO PACIENTE NO SE AGENDA DOS VECES A LA MISMA HORA. Ojo: es OTRA
     * regla que la de aquí abajo —un doctor sí puede tener varias citas a la vez—.
     * Lo que se cierra aquí es guardar por segunda vez la cita que ya existe.
     * Ver `utils/citaRepetida.js`.
     */
    {
      const { buscarCitaRepetida, mensajeDeCitaRepetida } = require('../utils/citaRepetida');
      const yaExiste = await buscarCitaRepetida({
        Appointment,
        patient,
        date: localDate,
        startTime,
      });
      if (yaExiste) {
        return res.status(409).json({
          message: mensajeDeCitaRepetida(yaExiste),
          code: 'APPOINTMENT_DUPLICATE',
          appointmentId: String(yaExiste._id),
        });
      }
    }
    if (endMin !== null && endMin <= startMin) {
      return res
        .status(400)
        .json({ message: 'La hora de fin debe ser posterior a la hora de inicio.' });
    }

    // NOTA: Antes se rechazaba si el doctor tenía otra cita en el mismo horario.
    // Por requerimiento del negocio se permite que un mismo doctor atienda a
    // varios pacientes en la misma fecha y horario. Solo verificamos bloqueos
    // de horario (TimeBlock) creados por administración y marketing.
    const serviciosLegacy = (Array.isArray(services) ? services : [])
      .map((s) => (typeof s === 'string' ? s : s?.product))
      .filter(Boolean);
    const bloqueos = await bloqueosQueAplican({
      clinicId: targetClinicId,
      date: localDate,
      // El servicio del catálogo de la agenda y el legado del inventario: el
      // bloqueo por servicio casa con cualquiera de las dos formas. Y los OTROS
      // SERVICIOS de la cita (sep-2026): un bloqueo de «Ecografía» también
      // aplica a la cita que la lleva como servicio adicional.
      serviceIds: [
        req.body.serviceItem,
        ...(Array.isArray(req.body.additionalServices) ? req.body.additionalServices : [])
          .map((s) => (typeof s === 'string' ? s : (s?.serviceItem || s?._id)))
          .filter(Boolean),
        ...serviciosLegacy,
      ],
      serviceNames: [
        req.body.serviceName,
        ...(Array.isArray(services) ? services : []).map((s) => s?.name),
        ...(Array.isArray(req.body.additionalServices) ? req.body.additionalServices : []).map((s) => s?.name),
      ],
      doctor,
      room: req.body.room || null,
    });
    for (const block of bloqueos) {
      // Determinar si el rango de la cita se solapa con el bloqueo.
      // Caso allDay o sin horario explícito → bloqueo aplica a todo el día.
      if (bloqueaElHorario(block, startTime, endTime)) {
        return res.status(400).json({ message: mensajeBloqueo(block) });
      }
    }

    // Nov-2026: se quitaron del inventario «Disponible solo en estas clínicas», el «cupo
    // máximo de citas por horario» y «no marcar paciente como nuevo»: ningún servicio
    // restringe sucursal ni cupo, y la primera visita depende solo del paciente.
    //
    // «Sin rastro previo» ya no es «sin citas previas»: los pacientes que se
    // atendían en papel entraban como nuevos el día que se les agendaba la
    // primera cita, aunque su historia llevara años en la clínica (ver
    // utils/firstVisit.js).
    const isFirstVisit = await esPrimeraVisita(patient);

    const servicesSnapshot = await buildServicesSnapshot(targetClinicId, services);

    // Normalizar ObjectId opcionales: convertir "" a undefined para evitar CastError
    const cleanBody = { ...req.body };
    delete cleanBody.advancePaymentRef;
    for (const key of ['advanceReportedAt', 'advanceReportedBy', 'advanceReportedByRole', 'advanceFromCrm', 'advanceNeedsReview', 'advanceVerifiedAt', 'advanceVerifiedBy', 'advanceVerifiedConversation', 'conversation', 'createdAt']) delete cleanBody[key];
    /**
     * EL VALOR NO ENTRA POR EL CUERPO A PELO.
     *
     * `cleanBody` se vuelca entero en el `create`, así que un `agreedValue` en
     * el JSON se guardaba sin pasar por la guardia de mostrador y sin dejar
     * quién lo puso. Se quita de ahí y se aplica por la misma puerta que usan
     * asignar atención, marcar asistencia y corregirlo después: un canje deja
     * el importe en 0 y cualquier rol que no sea admin/caja se queda fuera.
     *
     * Se agenda con valor desde el alta del paciente (Pacientes → «Agendar cita
     * para este paciente»), que es mostrador registrando a quien tiene delante.
     */
    for (const k of ['agreedValue', 'isCanje', 'isCortesia', 'valueSetAt', 'valueSetBy', 'advancePayment', 'paidInAdvance', 'advanceAmount', 'advanceMethod', 'noChargeServices']) delete cleanBody[k];
    /**
     * Los turnos NO entran a pelo por el cuerpo. `cleanBody` se vuelca entero en
     * el `create`, así que un `turns` en el JSON se guardaría sin pasar por
     * `asignarTurnos` —el único que escribe el espejo `doctor` y `currentTurn*`—
     * y la cita nacería con la cola y sus espejos ya separados. La cola se
     * reparte más abajo, por la misma puerta que usa el mostrador.
     */
    for (const k of ['turns', 'steps', 'serum', 'currentTurnKind', 'currentTurnUser']) delete cleanBody[k];
    // Una cita recién agendada no tiene hora de llegada: eso lo sella el gesto
    // de marcar asistencia y no puede llegar por el cuerpo de la petición.
    for (const k of ['arrivedAt', 'arrivalDelayMinutes', 'attentionAssignedAt']) delete cleanBody[k];
    const valorCita = {};
    // Con los servicios que trae el cuerpo: el canje/cortesía puede ser de uno solo.
    aplicarValorDeCita(valorCita, req.body, req, [
      req.body.serviceItem,
      ...(Array.isArray(req.body.additionalServices) ? req.body.additionalServices : []),
    ]);
    if (cleanBody.doctor === '') delete cleanBody.doctor;
    // (En el PUT, `''` significa «quítale el doctor» y se traduce a null; ver
    // `updateAppointment`. Aquí, al crear, es simplemente que no se eligió.)
    if (cleanBody.room === '') delete cleanBody.room;
    if (cleanBody.referral === '') delete cleanBody.referral;
    if (cleanBody.treatmentRef === '') delete cleanBody.treatmentRef;

    const servicioAgenda = await resolverServicioAgenda(req.body.serviceItem);
    // El servicio vuelve a ser obligatorio: sin él, la cita se rechaza.
    if (!servicioAgenda) {
      return res.status(400).json({ message: 'Selecciona un servicio para la cita' });
    }

    /**
     * OTROS SERVICIOS DE LA CITA (sep-2026): agendar con VARIOS servicios.
     *
     * Llegan como ids (u objetos con su id) del catálogo de la agenda y aquí se
     * resuelven contra él — igual que hace «Cambiar servicio y valor» al
     * corregirlos después —: con `serviceItem`, el snapshot del nombre y quién
     * los añadió. El principal no se repite y un id que ya no exista rechaza el
     * agendamiento, para que no se cuele un servicio fantasma.
     */
    delete cleanBody.additionalServices;
    const extrasDeCita = [];
    const vistosEnLaCita = new Set([String(servicioAgenda._id)]);
    for (const bruto of (Array.isArray(req.body.additionalServices) ? req.body.additionalServices : [])) {
      const id = typeof bruto === 'string' ? bruto : (bruto?.serviceItem || bruto?._id || '');
      if (!id) continue;
      // eslint-disable-next-line no-await-in-loop
      const svc = await resolverServicioAgenda(id);
      if (!svc) {
        return res.status(400).json({ message: 'Uno de los servicios adicionales ya no existe' });
      }
      if (vistosEnLaCita.has(String(svc._id))) continue;
      vistosEnLaCita.add(String(svc._id));
      extrasDeCita.push({
        serviceItem: svc._id,
        name: svc.name || '',
        addedAt: new Date(),
        addedBy: req.user._id,
      });
    }

    /**
     * QUIÉN ATIENDE, ELEGIDO YA AL AGENDAR.
     *
     * Antes la cola se repartía SIEMPRE después, cuando el paciente llegaba
     * (`assignDoctor`). Pero muchas citas se agendan sabiendo de sobra quién las
     * atiende —el paciente pide con su doctora, o viene a su serie de sueros con
     * la misma enfermera— y obligar a repetir esa elección en el mostrador es un
     * paso de más que se olvida: la cita llega al día sin dueño.
     *
     * Se deja ELEGIDA, no atendida: el estado no se toca. Marcar 'asistida' aquí
     * daría por venido a un paciente de la semana que viene, y con ello se
     * falsean los reportes, las comisiones y el barrido de no-show. Eso lo sigue
     * decidiendo el mostrador cuando el paciente entra por la puerta.
     */
    const pasos = normalizarPasos(req.body.steps);
    if (pasos.length) {
      const errorPersonal = await validarPersonalDeLaSede(
        pasos.map((p) => p.user),
        targetClinicId
      );
      if (errorPersonal) return res.status(400).json({ message: errorPersonal });
    }

    /**
     * A NOMBRE DE QUIÉN QUEDA LA CITA. Normalmente de quien la escribe; el call
     * center puede acreditarla a la compañera que la cerró por teléfono
     * (`bookedBy`), y entonces se guarda además quién la digitó. Ver
     * `utils/appointmentBooker.js`.
     */
    const atribucion = await resolverAgendadoPor(req, req.body.bookedBy);
    if (!atribucion.ok) return res.status(atribucion.status).json({ message: atribucion.message });
    delete cleanBody.bookedBy;

    const { cashierWarehouse, assignWarehouse } = require('../services/applicationWarehouse');
    const applicationAssignment = {};
    // Crear la cita no decide la bodega. Solo se fija aquí si este mismo
    // gesto también asigna un turno de enfermería.
    if (pasos.some((p) => p.kind === 'enfermeria')) {
      const consumption = await cashierWarehouse(req, { required: pasos.some((p) => p.kind === 'enfermeria' && (p.serum || p.serumFollowUp || p.extraSerums?.length)) });
      assignWarehouse(applicationAssignment, consumption, req.user._id);
    }
    const appointment = await appointmentAdvances.createAppointment({
      ...cleanBody,
      // Descarta cualquier bodega enviada por el navegador.
      applicationWarehouse: null, applicationWarehouseName: '', applicationPoint: null,
      applicationWarehouseAssignedBy: null, applicationWarehouseAssignedAt: null, applicationRevision: 0,
      ...applicationAssignment,
      ...valorCita,
      date: localDate,
      services: servicesSnapshot,
      serviceItem: servicioAgenda?._id || null,
      // Los OTROS SERVICIOS, ya resueltos contra el catálogo (ver arriba).
      additionalServices: extrasDeCita,
      // Snapshot: la lista, los reportes y el recordatorio de WhatsApp leen el
      // nombre sin populate y sin romperse si mañana se renombra el servicio.
      serviceName: servicioAgenda?.name || '',
      isFirstVisit,
      clinic: targetClinicId,
      // Snapshot del nombre: si el usuario se da de baja, "agendada por" tiene
      // que seguir diciendo quién fue.
      ...atribucion.fields,
    }, req);

    // La cola de atención, por la ÚNICA puerta que la escribe (ver
    // utils/appointmentTurns.js): así el espejo `doctor` y `currentTurn*` nacen
    // sincronizados con los turnos, como en cualquier otra cita.
    if (pasos.length) {
      asignarTurnos(appointment, { pasos, por: req.user._id });
      // Con UN solo doctor escogido al agendar, todos los servicios son suyos
      // (dic-2026). Con varios, se decide al asignar la atención.
      const doctoresAlAgendar = pasos.filter((p) => p.kind === 'doctor' && p.user);
      if (doctoresAlAgendar.length === 1) {
        require('../utils/serviceAttendants').asignarTodoA(appointment, doctoresAlAgendar[0].user, { por: req.user._id });
      }
      await appointment.save();
    }

    /**
     * EL SUERO QUEDA ESCRITO EN LA FICHA, sin que nadie lo copie a mano.
     *
     * Dos formas de llegar aquí, y la misma salida: un seguimiento con la línea
     * de receta que enfermería puede dar por aplicada, igual que si la hubiera
     * escrito un médico.
     *  · el SERVICIO trae el suyo de serie —«Detox Plus» es siempre la misma
     *    bolsa— y entonces agendar basta;
     *  · quien agenda escoge las ampollas en el paso de enfermería.
     *
     * En su propio try: la cita ya está creada y no se puede perder porque falle
     * el añadido a la ficha. Mismo criterio que la cita automática del suero
     * recetado en mostrador (ver clinicalRecordController).
     */
    let sueroSembrado = null;
    try {
      const items = [];

      // 1) El de serie del servicio. Se anota en la cita (`autoSerumFollowUp`)
      // para que asignar la atención después no lo escriba por segunda vez.
      const { sueroterapiaDeLaCita, sembrarSueroEnFicha } = require('../utils/sueroDeCita');
      const deServicio = sueroterapiaDeLaCita(servicioAgenda);
      if (deServicio.length) {
        const fu = await sembrarSueroEnFicha({
          clinicId: targetClinicId,
          patientId: patient,
          user: req.user,
          role: req.role,
          lineas: deServicio,
          motivo: `Suero indicado al agendar (${servicioAgenda.name})`,
        });
        if (fu) {
          appointment.autoSerumFollowUp = fu._id;
          // Y DE QUÉ SERVICIO: es lo que deja distinguir después «volvió a poner
          // el mismo» de «lo cambió por otro» (ver `faltaElSueroDelServicio`).
          appointment.autoSerumServiceItem = servicioAgenda._id;
          items.push(...deServicio.map((l) => l.name));
        }
      }

      // 2) Los que se escogieron en los pasos de enfermería.
      items.push(...(await sembrarSuerosDeLosTurnos(appointment, req)).sembrados);

      if (items.length) {
        await appointment.save();
        // La pantalla lo dice al guardar: si no, quien agenda no sabe que el
        // suero ya está puesto en la ficha y acaba escribiéndolo otra vez.
        sueroSembrado = { items };
        emitToClinic(targetClinicId, 'clinicalRecord:updated', { patient });
      }
    } catch (e) {
      console.warn('No se pudo escribir el suero de la cita en la ficha:', e.message);
    }

    // Si la cita proviene de una derivación, sincronizar la derivación
    if (req.body.referral) {
      try {
        const Referral = require('../models/Referral');
        await Referral.findOneAndUpdate(
          { _id: req.body.referral, clinic: targetClinicId },
          { appointment: appointment._id, status: 'agendada' }
        );
      } catch (e) {
        console.warn('No se pudo sincronizar derivación al crear cita:', e.message);
      }
    }

    /**
     * CITA DERIVADA POR UN DOCTOR (sep-2026).
     *
     * Llega `derivationOf` con el id de la cita donde el doctor atendió al
     * paciente y marcó la derivación (un servicio del catálogo de la agenda).
     * Aquí se hace el enlace en las dos direcciones:
     *  · la cita nueva guarda `derivationSource` (y `origin: 'referral'`);
     *  · se crea el registro en la colección Referral — fromDoctor es EL DOCTOR
     *    DE LA CITA ORIGEN, que es quien derivó—, de modo que la página
     *    Derivaciones y las comisiones por derivación lo acreditan.
     *
     * El doctor que deriva SOLO escoge el servicio (lo hace desde su seguimiento);
     * el resto —a qué hora, con quién— lo decide mostrador al agendar.
     */
    if (req.body.derivationOf) {
      try {
        const origen = await Appointment.findOne({
          _id: req.body.derivationOf,
          ...filtroSucursalCita(req),
        }).select('doctor createdBy clinic patient');
        if (origen) {
          const Referral = require('../models/Referral');
          const referral = await Referral.create({
            clinic: targetClinicId,
            patient: patient,
            fromDoctor: origen.doctor || origen.createdBy || req.user._id,
            specialty: servicioAgenda.name || '',
            reason: `Derivación del doctor: ${servicioAgenda.name || 'servicio de agenda'}`,
            appointment: appointment._id,
            status: 'agendada',
          });
          appointment.referral = referral._id;
          appointment.origin = 'referral';
          appointment.derivationSource = origen._id;
          await appointment.save();
        }
      } catch (e) {
        console.warn('No se pudo registrar la derivación de la cita:', e.message);
      }
    }

    const populated = await appointment.populate([
      { path: 'patient', select: POPULATE_PATIENT },
      { path: 'doctor', select: POPULATE_DOCTOR },
      { path: 'createdBy', select: POPULATE_CREATOR },
      { path: 'serviceItem', select: 'name color nursingService' },
      { path: 'turns.user', select: POPULATE_DOCTOR },
      { path: 'services.product', select: 'name code salePrice category' },
    ]);

    emitToClinic(targetClinicId, 'appointment:created', populated);
    if (populated.doctor?._id) {
      emitToUser(populated.doctor._id, 'appointment:created', populated);
    }
    /**
     * LA ETAPA "AGENDADO" SE ESCRIBE AQUÍ, ANTES del evento de la cita (sep-2026).
     *
     * Antes iba en un listener asíncrono, y los workflows que este mismo evento
     * inscribe arrancaban ANTES de que la etapa estuviera guardada: un flujo con
     * condición "de acuerdo a la etapa" leía 'interesado' y mandaba el mensaje
     * de la etapa vieja a alguien que ya tenía la cita en la agenda. La lógica y
     * sus reglas conservadoras viven en `opportunityAutoStage` — y el listener
     * sigue existiendo para las demás puertas (reserva online, atención sin
     * cita), donde aquí ya no hace nada porque la etapa ya coincide.
     */
    try {
      const { markScheduled } = require('../utils/opportunityAutoStage');
      await markScheduled({
        patientId: String(populated.patient?._id || appointment.patient),
        clinicId: String(targetClinicId),
        appointmentId: String(appointment._id),
      });
    } catch (e) {
      console.warn('No se pudo mover la oportunidad a agendado al crear la cita:', e.message);
    }
    emitDomainEvent(DOMAIN_EVENTS.APPOINTMENT_CREATED, appointmentEventPayload(populated));

    // `autoSerum` lo lee la pantalla para avisar de que el suero ya quedó
    // escrito. Va aparte del documento: no es un campo de la cita.
    res.status(201).json(sueroSembrado ? { ...populated.toObject(), autoSerum: sueroSembrado } : populated);
  } catch (error) {
    console.error('[createAppointment] ERROR:', error);
    res.status(error.status || 500).json({ message: error.status ? error.message : 'Error al crear cita', error: error.message });
  }
}

exports.updateAppointment = async (req, res) => {
  try {
    /**
     * QUIÉN EDITA UNA CITA: mostrador y administración. Quien ATIENDE, no.
     *
     * El doctor asignado podía editar «las suyas», y eso venía de cuando esta
     * ruta era también por donde se atendía. Ya no: la consulta va por `/start`
     * y `/end` y el seguimiento por la ficha clínica, así que lo único que le
     * quedaba abierto era el formulario de la cita — mover la fecha, la hora, el
     * servicio, el paciente o el precio de una visita que además suele ser suya.
     * Nada de eso es trabajo clínico, y en la práctica el lápiz aparecía en su
     * agenda invitando a tocarlo.
     */
    const existing = await Appointment.findOne({
      _id: req.params.id,
      ...filtroSucursalCita(req),
    });
    if (!existing) return res.status(404).json({ message: 'Cita no encontrada' });
    /**
     * La sucursal de trabajo es LA DE LA CITA, no la activa ni la que venga por
     * `?clinic=` (que ya no hace falta: el alcance lo pone el rol). Reagendar
     * desde el chat del CRM —que es global— o desde otra sede tiene que validar
     * los bloqueos de horario y avisar en tiempo real donde de verdad está.
     */
    const clinicScope = existing.clinic;

    const isAdmin = req.user.isSuperAdmin || ['admin', 'administrador'].includes(req.role);
    // Recepción (cajero/call_center) y marketing —que agenda y cierra desde el
    // chat del CRM— pueden reagendar/editar cualquier cita.
    // La comisión NO cambia: queda con el creador original (createdBy se preserva).
    const isFrontDesk = ['cajero', 'call_center', 'marketing'].includes(req.role);
    if (!isAdmin && !isFrontDesk) {
      return res.status(403).json({
        message: 'La cita la edita mostrador o un administrador.',
        code: 'APPOINTMENT_EDIT_FRONT_DESK',
      });
    }

    const update = { ...req.body };
    for (const key of ['applicationWarehouse', 'applicationWarehouseName', 'applicationPoint', 'applicationWarehouseAssignedBy', 'applicationWarehouseAssignedAt', 'applicationRevision']) delete update[key];
    if (!puedeCambiarEstado(req, update.status) && update.status !== undefined) {
      if (update.status !== existing.status) return rechazarCambioEstado(res);
      delete update.status;
    }
    delete update.advancePaymentRef;
    for (const key of ['advanceReportedAt', 'advanceReportedBy', 'advanceReportedByRole', 'advanceFromCrm', 'advanceNeedsReview', 'advanceVerifiedAt', 'advanceVerifiedBy', 'advanceVerifiedConversation', 'conversation', 'createdAt']) delete update[key];
    // La API recibe campos de formulario; los operadores los construye el
    // controlador después de validar y nunca pueden modificar el recibo.
    for (const key of Object.keys(update)) if (key.startsWith('$') || key.includes('.')) delete update[key];

    /**
     * OTROS SERVICIOS DE LA CITA, resueltos contra el catálogo (sep-2026).
     *
     * Llegan como ids (u objetos con su id) del buscador; sin esta resolución el
     * arreglo crudo no hace cast al sub-esquema y el guardado entero reventaba
     * con un CastError. El servicio principal no se repite y los que ya estaban
     * conservan quién los añadió y cuándo.
     */
    if (update.additionalServices !== undefined) {
      const servicioPrincipalNuevo = update.serviceItem !== undefined
        ? (typeof update.serviceItem === 'object' ? (update.serviceItem?._id || null) : (update.serviceItem || null))
        : (existing.serviceItem?._id || existing.serviceItem || null);
      const listaExtras = Array.isArray(update.additionalServices) ? update.additionalServices : [];
      const previos = new Map(
        (existing.additionalServices || []).map((s) => [String(s.serviceItem?._id || s.serviceItem), s])
      );
      const vistos = new Set(servicioPrincipalNuevo ? [String(servicioPrincipalNuevo)] : []);
      const hidratados = [];
      for (const bruto of listaExtras) {
        const id = typeof bruto === 'string' ? bruto : (bruto?.serviceItem || bruto?._id || '');
        if (!id) continue;
        if (vistos.has(String(id))) continue;
        // eslint-disable-next-line no-await-in-loop
        const svc = await resolverServicioAgenda(id);
        if (!svc) {
          return res.status(400).json({ message: 'Uno de los servicios adicionales ya no existe' });
        }
        if (servicioPrincipalNuevo && String(svc._id) === String(servicioPrincipalNuevo)) continue;
        vistos.add(String(svc._id));
        const previo = previos.get(String(svc._id));
        hidratados.push({
          serviceItem: svc._id,
          name: svc.name || '',
          addedAt: previo?.addedAt || new Date(),
          addedBy: previo?.addedBy || req.user._id,
        });
      }
      update.additionalServices = hidratados;
    }

    /**
     * Una cita completada no se reescribe por esta puerta: mover su fecha, su
     * hora, su estado o su paciente reescribiría una atención que ya ocurrió,
     * con su seguimiento, su comisión y su turno.
     *
     * Lo que mostrador SÍ necesita corregir de una cita terminada —el servicio
     * de la visita, el importe acordado y el canje, que es justo lo que se sabe
     * al cobrar— tiene su propia puerta: `PATCH /appointments/:id/service-value`
     * (`updateServiceAndValue`), que solo toca esos campos. El administrador
     * sigue entrando por aquí para todo lo demás.
     *
     * MARKETING TAMBIÉN (sep-2026): el rol edita citas "como administración" —
     * es quien ya las elimina (`DELETE /:id`)—, así que el bloqueo de las
     * cerradas no le aplica.
     */
    if (existing.status === 'completada' && !isAdmin && req.role !== 'marketing') {
      return res.status(403).json({
        message: 'Una cita completada solo admite corregir el servicio y el valor.',
        code: 'COMPLETED_ONLY_SERVICE_VALUE',
      });
    }
    // No permitir alterar isFirstVisit ni createdBy en updates
    delete update.isFirstVisit;
    // Ni la hora de llegada: es un sello del sistema —lo pone el gesto de marcar
    // asistencia— y toda la gracia que tiene es que nadie pueda escribirla a
    // mano. Se calcula más abajo, cuando el estado pasa a 'asistida'.
    delete update.arrivedAt;
    delete update.arrivalDelayMinutes;
    // Ni la marca de «Asignar atención»: la pone solo esa puerta (assignDoctor).
    delete update.attentionAssignedAt;
    delete update.createdBy;
    delete update.createdByRole;
    delete update.registeredBy;
    delete update.registeredByName;

    /**
     * EL VALOR ACORDADO Y EL CANJE SON DE MOSTRADOR, también al editar.
     *
     * Las otras tres puertas por las que entra el importe pasan por
     * `aplicarValorDeCita`, que comprueba el rol y sella quién lo puso; esta se
     * volcaba entera en el `findOneAndUpdate`, así que cualquiera con permiso
     * para editar la cita podía fijar el precio y encima sin dejar rastro.
     */
    const CAMPOS_DEL_VALOR = [
      'agreedValue', 'isCanje', 'isCortesia', 'advancePayment', 'paidInAdvance', 'advanceAmount', 'advanceMethod',
      'valueSetAt', 'valueSetBy', 'noChargeServices',
    ];
    if (!puedeFijarValor(req)) {
      for (const k of CAMPOS_DEL_VALOR) delete update[k];
    } else {
      /**
       * Por la MISMA función que las otras tres puertas, no por una copia: aquí
       * había una versión reducida (canje → 0, vacío → null) que ya no sabía del
       * pago adelantado. Se parte del estado actual de la cita porque las reglas
       * se cruzan —un canje borra el adelanto, «pagó todo» sigue al valor— y
       * decidirlas solo con lo que llega en el cuerpo daría resultados distintos
       * según qué campo se haya tocado en la pantalla.
       */
      const valor = {
        agreedValue: existing.agreedValue,
        isCanje: existing.isCanje,
        isCortesia: existing.isCortesia,
        advancePayment: existing.advancePayment,
        advanceMethod: existing.advanceMethod,
        paidInAdvance: existing.paidInAdvance,
        advanceAmount: existing.advanceAmount,
        noChargeServices: existing.noChargeServices || [],
      };
      // Los servicios con los que queda la cita (los nuevos, si se cambiaron).
      const serviciosFinales = [
        update.serviceItem !== undefined ? update.serviceItem : existing.serviceItem,
        ...((update.additionalServices !== undefined ? update.additionalServices : existing.additionalServices) || [])
          .map((s) => s?.serviceItem || s),
      ];
      const cambio = aplicarValorDeCita(valor, update, req, serviciosFinales);
      for (const k of CAMPOS_DEL_VALOR) delete update[k];
      if (cambio) Object.assign(update, valor);
    }
    /**
     * Se cambiaron los servicios sin tocar el valor: un servicio quitado no puede
     * dejar su canje/cortesía colgado en la lista (ver `podarSinCobro`).
     */
    const sinCobroActual = update.noChargeServices ?? existing.noChargeServices ?? [];
    if ((update.serviceItem !== undefined || update.additionalServices !== undefined) && sinCobroActual.length) {
      const tras = {
        serviceItem: update.serviceItem !== undefined ? update.serviceItem : existing.serviceItem,
        additionalServices: update.additionalServices !== undefined ? update.additionalServices : existing.additionalServices,
        noChargeServices: sinCobroActual.map((e) => ({ serviceItem: e.serviceItem, kind: e.kind })),
        isCanje: update.isCanje ?? existing.isCanje,
        isCortesia: update.isCortesia ?? existing.isCortesia,
      };
      if (podarSinCobro(tras)) {
        update.noChargeServices = tras.noChargeServices;
        for (const k of ['isCanje', 'isCortesia', 'agreedValue', 'advancePayment', 'paidInAdvance', 'advanceAmount', 'advanceMethod']) {
          if (tras[k] !== undefined) update[k] = tras[k];
        }
      }
    }

    /**
     * QUITARLE EL DOCTOR A UNA CITA: el selector manda `''` al limpiarlo, y eso
     * reventaba con un «Cast to ObjectId failed» —error 500, sin explicación—
     * porque Mongoose no sabe convertir la cadena vacía. Vacío aquí significa
     * «sin doctor», que es null.
     */
    if (update.doctor === '') update.doctor = null;

    // Reasignación de doctor: libre hasta que la consulta se atiende. Se compara
    // contra el doctor actual para no bloquear una edición que reenvía el mismo.
    const previousDoctorId = existing.doctor ? String(existing.doctor) : '';
    const doctorChanged =
      update.doctor !== undefined && String(update.doctor || '') !== previousDoctorId;
    if (doctorChanged && previousDoctorId && consultationDone(existing)) {
      return res.status(400).json({ message: DOCTOR_LOCKED_MESSAGE });
    }
    if (doctorChanged) {
      // Misma auditoría que assign-doctor: quién reasignó y cuándo.
      update.doctorAssignedAt = new Date();
      update.doctorAssignedBy = req.user._id;
    }

    if (update.date !== undefined) {
      const localDate = parseLocalDate(update.date);
      if (!localDate || Number.isNaN(localDate.getTime())) {
        return res.status(400).json({ message: 'Fecha inválida' });
      }
      // Bloquear REAGENDAR a una fecha anterior a hoy. Se permite editar (sin
      // mover el día) una cita que ya está en el pasado, para no romper el
      // registro de asistencia/no-show; solo se rechaza si el día CAMBIA a uno
      // anterior a hoy.
      if (!isSameLocalDay(localDate, existing.date) && isPastLocalDate(localDate)) {
        return res.status(400).json({ message: PAST_DATE_MESSAGE });
      }
      update.date = localDate;
    }

    if (update.startTime !== undefined || update.endTime !== undefined) {
      const startMin = toMinutes(update.startTime);
      const endMin = update.endTime ? toMinutes(update.endTime) : null;
      if (update.startTime !== undefined && startMin === null) {
        return res
          .status(400)
          .json({ message: 'Horario inválido. Usa el formato HH:MM (24h).' });
      }
      if (endMin !== null && startMin !== null && endMin <= startMin) {
        return res
          .status(400)
          .json({ message: 'La hora de fin debe ser posterior a la hora de inicio.' });
      }
    }

    // Bloquear REAGENDAR a un horario que ya pasó (hoy a una hora anterior a la
    // actual, hora Ecuador). Solo aplica si el día o la hora CAMBIAN: editar
    // otros campos de una cita cuyo horario ya pasó sigue permitido (asistencia,
    // servicios, notas).
    {
      const scheduleChanged =
        (update.date !== undefined && !isSameLocalDay(update.date, existing.date)) ||
        (typeof update.startTime === 'string' && update.startTime !== existing.startTime);
      const finalDate2 = update.date !== undefined ? update.date : existing.date;
      const finalStart2 = update.startTime !== undefined ? update.startTime : existing.startTime;
      if (scheduleChanged && isPastLocalDateTime(finalDate2, finalStart2)) {
        return res.status(400).json({ message: PAST_TIME_MESSAGE });
      }
      // Solo si se MUEVE la cita: las agendadas antes de encender los espacios
      // conservan su hora suelta y se pueden seguir editando (asistencia,
      // servicios, notas) sin que el sistema las dé por inválidas.
      if (scheduleChanged) {
        const paso = await slotMinutesDeClinica(clinicScope);
        if (!isValidSlotTime(finalStart2, paso)) {
          return res.status(400).json({ message: slotMessage(paso), code: 'SLOT_INVALID' });
        }
      }
    }

    if (Array.isArray(update.services)) {
      update.services = await buildServicesSnapshot(clinicScope, update.services);
    }

    // Servicio de agenda (catálogo propio). Solo se toca si viene en la
    // petición: editar otra cosa de una cita no puede borrarle el servicio.
    /**
     * Si el servicio CAMBIA a uno que trae suero de serie, el suero se escribe
     * también aquí: mostrador agenda a menudo sin servicio («viene mañana, ya
     * veremos a qué») y lo corrige después, y sin esto ese Detox Plus se quedaba
     * sin su suero solo por haberse elegido un minuto más tarde.
     *
     * Solo cuando CAMBIA, no en cada guardado: reeditar la hora de una cita de
     * Detox Plus no puede añadirle una segunda bolsa a la ficha.
     */
    let servicioNuevoConSuero = null;
    if (update.serviceItem !== undefined) {
      const svc = await resolverServicioAgenda(update.serviceItem);
      // El servicio sigue siendo obligatorio también al editar: no se permite
      // dejar la cita sin él (null/'' o un id que no exista).
      if (!svc) {
        return res.status(400).json({ message: 'Selecciona un servicio para la cita' });
      }
      // La pregunta la contesta `faltaElSueroDelServicio`, la MISMA que usan las
      // otras dos puertas. Antes se comparaba contra `existing.serviceItem`, y
      // por eso quitar el servicio y volver a ponerlo se leía como un cambio:
      // escribía una segunda bolsa idéntica.
      const { faltaElSueroDelServicio } = require('../utils/sueroDeCita');
      if (faltaElSueroDelServicio(existing, svc)) servicioNuevoConSuero = svc;
      update.serviceItem = svc?._id || null;
      update.serviceName = svc?.name || '';
    }

    // Verificar bloqueos de horario si la fecha u hora cambió (no admin).
    const finalDate = update.date instanceof Date ? update.date : existing.date;
    const finalStart = update.startTime !== undefined ? update.startTime : existing.startTime;
    const finalEnd = update.endTime !== undefined ? update.endTime : existing.endTime;
    const finalDoctor = update.doctor !== undefined ? update.doctor : existing.doctor;
    const finalRoom = update.room !== undefined ? update.room : existing.room;

    /**
     * REAGENDAR TAMPOCO PUEDE PISAR OTRA CITA DEL MISMO PACIENTE. Mover la de
     * las 12:00 a las 11:30 cuando ya tiene una a las 11:30 deja dos citas
     * encima, que es el mismo enredo que crearla repetida. Solo se mira si la
     * fecha o la hora CAMBIAN: guardar cualquier otra cosa de la cita no puede
     * chocar consigo misma (y por eso, además, se excluye su propio id).
     */
    {
      const cambiaElHueco =
        (update.date instanceof Date &&
          new Date(update.date).toDateString() !== new Date(existing.date).toDateString()) ||
        (update.startTime !== undefined && update.startTime !== existing.startTime);
      if (cambiaElHueco && finalDate && finalStart) {
        const { buscarCitaRepetida, mensajeDeCitaRepetida } = require('../utils/citaRepetida');
        const yaExiste = await buscarCitaRepetida({
          Appointment,
          patient: existing.patient?._id || existing.patient,
          date: finalDate,
          startTime: finalStart,
          excludeId: existing._id,
        });
        if (yaExiste) {
          return res.status(409).json({
            message: mensajeDeCitaRepetida(yaExiste),
            code: 'APPOINTMENT_DUPLICATE',
            appointmentId: String(yaExiste._id),
          });
        }
      }
    }

    if (!isAdmin && finalDate && finalStart) {
      // El servicio FINAL de la cita: el que viene en el update, o el que ya
      // tenía. El bloqueo por servicio casa con el del catálogo y con el
      // legado del inventario, igual que al crear.
      const servicioFinal = update.serviceItem !== undefined ? update.serviceItem : existing.serviceItem;
      const serviciosLegacy = (update.services !== undefined
        ? (Array.isArray(update.services) ? update.services : [])
        : (existing.services || [])
      ).map((s) => (typeof s === 'string' ? s : s?.product)).filter(Boolean);
      // Los OTROS SERVICIOS (sep-2026): el bloqueo por servicio también casa
      // con los que ya están en la cita o los que se acaban de añadir.
      const extrasParaBloqueo = (update.additionalServices !== undefined
        ? update.additionalServices
        : existing.additionalServices
      ).map((s) => s?.serviceItem).filter(Boolean);
      const bloqueos = await bloqueosQueAplican({
        clinicId: clinicScope,
        date: finalDate,
        serviceIds: [servicioFinal, ...extrasParaBloqueo, ...serviciosLegacy],
        serviceNames: [
          update.serviceName !== undefined ? update.serviceName : existing.serviceName,
          ...(update.services !== undefined
            ? (Array.isArray(update.services) ? update.services : [])
            : (existing.services || [])
          ).map((s) => s?.name),
          ...(update.additionalServices !== undefined
            ? (Array.isArray(update.additionalServices) ? update.additionalServices : [])
            : (existing.additionalServices || [])
          ).map((s) => s?.name),
        ],
        doctor: finalDoctor,
        room: finalRoom,
      });
      for (const block of bloqueos) {
        if (bloqueaElHorario(block, finalStart, finalEnd)) {
          return res.status(400).json({ message: mensajeBloqueo(block) });
        }
      }
    }

    // Detectar reagendamiento: si cambia la fecha o el horario respecto al
    // documento existente, registrar entrada en rescheduleHistory.
    const newDate = update.date instanceof Date ? update.date : null;
    const oldDateIso = existing.date instanceof Date ? existing.date.toISOString().slice(0, 10) : null;
    const newDateIso = newDate ? newDate.toISOString().slice(0, 10) : null;
    const dateChanged = newDateIso && oldDateIso && newDateIso !== oldDateIso;
    const startChanged =
      typeof update.startTime === 'string' && update.startTime !== existing.startTime;
    const endChanged =
      typeof update.endTime === 'string' && update.endTime !== existing.endTime;

    if (dateChanged || startChanged || endChanged) {
      const entry = {
        previousDate: existing.date,
        previousStartTime: existing.startTime,
        previousEndTime: existing.endTime,
        newDate: newDate || existing.date,
        newStartTime: update.startTime || existing.startTime,
        newEndTime: update.endTime || existing.endTime,
        rescheduledBy: req.user._id,
        rescheduledByName: req.user.name,
        rescheduledByRole: req.role || null,
        // SOLO `rescheduleReason`. Antes caía a `reason`, que es el motivo
        // CLÍNICO de la cita: cualquier edición que moviera la hora guardaba
        // "dolor de rodilla" como si fuera el motivo del reagendamiento.
        reason: req.body.rescheduleReason || '',
        at: new Date(),
      };
      update.$push = { ...(update.$push || {}), rescheduleHistory: entry };
      // Si estaba completada/cancelada/no_asistio y se reagenda, volvemos a pendiente
      // (a menos que el cliente envíe un status explícito).
      if (!update.status && ['cancelada', 'no_asistio'].includes(existing.status)) {
        update.status = 'pendiente';
      }
      /**
       * REAGENDAR UNA CITA FUTURA LE QUITA LA MARCA «ASISTIDA» (sep-2026).
       *
       * Reagendar una 'asistida' conservaba el estado y la hora de llegada:
       * mover al paciente del jueves al domingo lo dejaba figurando como que
       * el domingo ya llegó — y el doctor de ese día la veía con «Atender» de
       * una asistencia que no había ocurrido (por eso el botón se volvía
       * «Finalizar consulta» sin llevar a nadie a la ficha). La llegada se
       * selló para la cita ANTERIOR: se borra con el estado, que es lo que
       * representa.
       */
      if (
        dateChanged &&
        !update.status &&
        existing.status === 'asistida' &&
        isFutureLocalDate(newDate)
      ) {
        update.status = 'pendiente';
        update.arrivedAt = null;
        update.arrivalDelayMinutes = null;
      }
    }

    /**
     * MARCAR «asistida» A MANO TAMBIÉN SELLA LA LLEGADA.
     *
     * Es la cuarta puerta por la que una cita llega a ese estado (las otras tres
     * son «Asistió», asignar la atención y el reclamo de enfermería), y sin esto
     * la cita recibida desde el formulario de edición se quedaba sin hora de
     * llegada: en la agenda no habría manera de saber si el paciente llegó
     * puntual. Se calcula sobre `existing`, que es la cita ANTES del guardado, y
     * solo si todavía no la tenía. Ver utils/appointmentArrival.js.
     */
    if (update.status && update.status !== existing.status && !puedeCambiarEstado(req, update.status)) return rechazarCambioEstado(res);
    if (update.status === 'asistida' && !existing.arrivedAt) {
      const sello = { date: existing.date, startTime: update.startTime || existing.startTime };
      registrarLlegada(sello);
      update.arrivedAt = sello.arrivedAt;
      update.arrivalDelayMinutes = sello.arrivalDelayMinutes;
    }

    const appointment = await appointmentAdvances.updateAppointment({ _id: req.params.id, clinic: clinicScope }, update, req);
    if (!appointment) return res.status(404).json({ message: 'Cita no encontrada' });
    await appointment.populate([
      { path: 'patient', select: POPULATE_PATIENT }, { path: 'doctor', select: POPULATE_DOCTOR },
      { path: 'createdBy', select: POPULATE_CREATOR }, { path: 'serviceItem', select: POPULATE_SERVICE_ITEM },
      { path: 'turns.user', select: POPULATE_DOCTOR }, { path: 'services.product', select: 'name code salePrice category' },
    ]);

    /**
     * CAMBIAR EL DOCTOR DESDE EL FORMULARIO MUEVE SU TURNO.
     *
     * El campo «Doctor asignado» escribía solo el espejo, y la cola se quedaba
     * como estaba: quitarle el doctor a una cita no la quitaba de su agenda —que
     * va por `currentTurnUser`— y al primer guardado suyo el espejo volvía a
     * decir su nombre. Se veía como «le quité el doctor y sigue apareciendo que
     * la atendió él».
     *
     * Va por la única puerta que escribe la cola y sus espejos (ver
     * utils/appointmentTurns.js). Los turnos ya completados no se tocan.
     */
    if (doctorChanged) {
      fijarDoctorDeLaCita(appointment, update.doctor || null, { por: req.user._id });
      await appointment.save();
      await appointment.populate([
        { path: 'doctor', select: POPULATE_DOCTOR },
        { path: 'turns.user', select: POPULATE_DOCTOR },
      ]);
    }

    // Un servicio quitado de la cita no puede dejar colgado quién lo atendía (dic-2026).
    if ((update.additionalServices !== undefined || update.serviceItem !== undefined)
      && require('../utils/serviceAttendants').podarAtendientes(appointment)) {
      await appointment.save();
    }

    /**
     * El servicio pasó a ser uno con suero de serie: se escribe en la ficha,
     * igual que al agendarlo directo (ver el comentario de arriba y
     * `utils/sueroDeCita.js`). En su propio try: la cita ya está guardada.
     *
     * Y SE DEJA LA MARCA `autoSerumFollowUp`. Esta es la segunda de las tres
     * puertas por las que pasa una cita —agendarla, corregirle el servicio,
     * asignar la atención— y era la única que escribía el suero SIN anotar que
     * ya estaba escrito. El resultado, con el caso real de todos los días:
     * mostrador agenda «ya veremos a qué», le pone el servicio después (aquí se
     * escribe la receta, sin marca) y luego abre «Asignar atención» para poner a
     * los enfermeros; esa tercera puerta pregunta por la marca, no la encuentra,
     * y escribe el MISMO suero por segunda vez. En la ficha del paciente aparecen
     * dos bolsas y parece que se le recetaron dos.
     */
    let sueroSembrado = null;
    if (servicioNuevoConSuero) {
      try {
        const { sueroterapiaDeLaCita, sembrarSueroEnFicha } = require('../utils/sueroDeCita');
        const lineas = sueroterapiaDeLaCita(servicioNuevoConSuero);
        const fu = await sembrarSueroEnFicha({
          clinicId: clinicScope,
          patientId: appointment.patient?._id || appointment.patient,
          user: req.user,
          role: req.role,
          lineas,
          motivo: `Suero indicado al agendar (${servicioNuevoConSuero.name})`,
        });
        if (fu) {
          appointment.autoSerumFollowUp = fu._id;
          appointment.autoSerumServiceItem = servicioNuevoConSuero._id;
          await appointment.save();
          sueroSembrado = { followUpId: fu._id, items: lineas.map((l) => l.name) };
          emitToClinic(clinicScope, 'clinicalRecord:updated', {
            patient: appointment.patient?._id || appointment.patient,
          });
        }
      } catch (e) {
        console.warn('No se pudo escribir el suero del servicio en la ficha:', e.message);
      }
    }

    emitToClinic(clinicScope, 'appointment:updated', appointment);
    if (appointment.doctor?._id) emitToUser(appointment.doctor._id, 'appointment:updated', appointment);
    // Reasignación: el doctor entrante recibe la cita como asignada y el saliente
    // se entera de que ya no es suya (antes ninguno de los dos se enteraba).
    if (doctorChanged) {
      if (appointment.doctor?._id) emitToUser(appointment.doctor._id, 'appointment:assigned', appointment);
      if (previousDoctorId) emitToUser(previousDoctorId, 'appointment:updated', appointment);
    }
    // Eventos de dominio para workflows: reagendamiento y confirmación.
    if (dateChanged || startChanged || endChanged) {
      emitDomainEvent(DOMAIN_EVENTS.APPOINTMENT_RESCHEDULED, appointmentEventPayload(appointment));
    }
    // Cambios MANUALES de estado desde el formulario de edición: antes solo se
    // emitía "confirmada"; cancelar/no-show/asistió desde aquí no disparaba nada.
      if (update.status && update.status !== existing.status) {
        if (update.status === 'confirmada') {
          emitDomainEvent(DOMAIN_EVENTS.APPOINTMENT_CONFIRMED, appointmentEventPayload(appointment));
        } else if (update.status === 'cancelada') {
          // Ya nadie la atiende: el aviso de enfermería se apaga.
          await require('../utils/appointmentNotice').apagarAvisosDeCita(appointment._id);
          emitDomainEvent(DOMAIN_EVENTS.APPOINTMENT_CANCELLED, appointmentEventPayload(appointment));
        } else if (update.status === 'no_asistio') {
          await require('../utils/appointmentNotice').apagarAvisosDeCita(appointment._id);
          emitDomainEvent(DOMAIN_EVENTS.APPOINTMENT_NO_SHOW, appointmentEventPayload(appointment));
        } else if (update.status === 'asistida' || update.status === 'completada') {
          emitDomainEvent(DOMAIN_EVENTS.APPOINTMENT_ATTENDED, appointmentEventPayload(appointment));
        }
      }
    res.json(sueroSembrado ? { ...appointment.toObject(), autoSerum: sueroSembrado } : appointment);
  } catch (error) {
    res.status(error.status || 500).json({ message: error.status ? error.message : 'Error al actualizar cita', error: error.message });
  }
};

/**
 * QUITAR «PACIENTE NUEVO» DE UNA CITA.
 *
 * `isFirstVisit` es una foto tomada al agendar. Normalmente la calcula el
 * sistema, pero puede estar equivocada, por ejemplo si la persona ya había sido
 * atendida antes de que sus datos se importaran. No va por `updateAppointment`:
 * esa puerta descarta el campo a propósito, para que editar fecha, servicio o
 * cualquier otro dato no cambie por accidente reportes ni comisiones.
 *
 * Esta es una corrección de una sola vía: administración y marketing pueden
 * convertir una cita marcada como nueva en recurrente, pero nadie puede marcar
 * manualmente una cita como nueva. Se admite incluso después de completarla,
 * justamente porque muchos de estos errores se detectan al revisar la agenda.
 */
exports.clearFirstVisit = async (req, res) => {
  try {
    const appointment = await Appointment.findOne({
      _id: req.params.id,
      ...filtroSucursalCita(req),
    });
    if (!appointment) return res.status(404).json({ message: 'Cita no encontrada' });

    const isAdmin = req.user.isSuperAdmin || ['admin', 'administrador'].includes(req.role);
    if (!isAdmin && req.role !== 'marketing') {
      return res.status(403).json({
        message: 'Solo administración y marketing pueden quitar el estado de paciente nuevo.',
      });
    }
    if (!appointment.isFirstVisit) {
      return res.status(400).json({ message: 'La cita ya está marcada como paciente recurrente.' });
    }

    appointment.isFirstVisit = false;
    appointment.firstVisitCorrectedAt = new Date();
    appointment.firstVisitCorrectedBy = req.user._id;
    appointment.firstVisitCorrectedByName = req.user.name || '';
    await appointment.save();
    // No era nuevo: tampoco en sus otras citas (a las que faltó, las pendientes).
    await Appointment.updateMany({ patient: appointment.patient, isFirstVisit: true }, { $set: { isFirstVisit: false } });

    const populated = await Appointment.findById(appointment._id)
      .populate('patient', POPULATE_PATIENT)
      .populate('doctor', POPULATE_DOCTOR)
      .populate('turns.user', POPULATE_DOCTOR)
      .populate('serviceItem', POPULATE_SERVICE_ITEM)
      .populate('services.product', 'name code salePrice category')
      .populate('createdBy', POPULATE_CREATOR)
      .populate('registeredBy', POPULATE_CREATOR)
      .populate('firstVisitCorrectedBy', 'name');

    // La misma señal que cualquier otra corrección de cita: actualiza de
    // inmediato la agenda abierta de quienes están trabajando en esa sede.
    emitToClinic(appointment.clinic, 'appointment:updated', populated);
    if (populated.doctor?._id) emitToUser(populated.doctor._id, 'appointment:updated', populated);
    res.json(populated);
  } catch (error) {
    res.status(500).json({ message: 'No se pudo quitar el estado de paciente nuevo', error: error.message });
  }
};

/**
 * LO QUE APUNTABA A UNA CITA BORRADA.
 *
 * Una cita eliminada no puede seguir asomando de refilón: la oportunidad del
 * chat enseñaba «agendado el 12 a las 10:00» de una cita que ya no existe, y la
 * derivación se quedaba en «agendada» sin cita, así que nadie volvía a
 * agendarla — vuelve a «pendiente», que es de donde salió.
 *
 * Los recordatorios pendientes NO se tocan aquí: de eso se encarga el evento de
 * dominio (ver `cancelWaitingEnrollmentsForAppointment` en el motor de
 * automatizaciones), que es el mismo camino de una cita cancelada.
 */
async function limpiarRastrosDeLaCita(appointment) {
  const Conversation = require('../models/Conversation');
  const Referral = require('../models/Referral');
  const id = appointment._id;
  await Promise.all([
    // Oportunidades del chat: la canónica (`opportunities[]`) y la antigua.
    Conversation.updateMany(
      { 'opportunities.appointment': id },
      { $set: { 'opportunities.$[o].appointment': null } },
      { arrayFilters: [{ 'o.appointment': id }] }
    ),
    Conversation.updateMany(
      { 'opportunity.appointment': id },
      { $set: { 'opportunity.appointment': null } }
    ),
    appointment.referral
      ? Referral.findOneAndUpdate(
          { _id: appointment.referral, clinic: appointment.clinic, status: 'agendada' },
          { $set: { status: 'pendiente' }, $unset: { appointment: '' } }
        )
      : null,
    // La cita borrada no avisa a nadie: sus avisos de campana se van con ella.
    require('../utils/appointmentNotice').apagarAvisosDeCita(id),
  ]);
}

/**
 * ELIMINAR UNA CITA ES BORRARLA (sep-2026, a petición de los usuarios).
 *
 * Antes la papelera la dejaba en estado 'cancelada' y ahí seguía: en el filtro
 * «Todas», en la ficha del paciente y en los listados. Quien la borraba volvía
 * al rato a preguntar por qué su cita seguía viéndose. La cita CANCELADA tiene
 * su sitio —la cancela el paciente, o una automatización, y entonces interesa
 * que quede constancia—, pero no es lo que pide quien le da a la papelera: esa
 * cita se agendó mal y no tiene que existir.
 *
 * Y por eso mismo la papelera es de ADMINISTRACIÓN Y MARKETING: borrar ya no se
 * deshace. Mostrador y call center, que son quienes agendan todo el día, la
 * tenían y la usaban para «quitarla de la vista»; lo suyo es reagendar o marcar
 * el estado que corresponda. La ruta aplica la misma regla; esto es lo que la
 * hace valer también para el que llame a la API a mano.
 *
 * Queda constancia en el registro de auditoría: si la cita ya no está, lo único
 * que puede contestar «¿quién la borró?» es ese apunte.
 */
exports.deleteAppointment = async (req, res) => {
  try {
    const appointment = await Appointment.findOne({
      _id: req.params.id,
      ...filtroSucursalCita(req),
    });
    if (!appointment) return res.status(404).json({ message: 'Cita no encontrada' });

    const isAdmin = req.user.isSuperAdmin || ['admin', 'administrador'].includes(req.role);
    if (!isAdmin && req.role !== 'marketing') {
      return res.status(403).json({
        message: 'Solo administración y marketing pueden eliminar una cita.',
      });
    }

    /**
     * UNA CITA COBRADA NO SE BORRA.
     *
     * Detrás hay una venta con su asiento contable, su comisión y puede que su
     * factura al SRI. Borrar la cita dejaría a esa venta apuntando a algo que ya
     * no existe y nadie volvería a cuadrarlo. El orden es el otro: primero se
     * anula la venta —que sí sabe deshacer lo suyo— y después se borra la cita.
     */
    const Sale = require('../models/Sale');
    const venta = await Sale.findOne({
      ...require('../services/saleAppointmentLinks').appointmentQuery([appointment._id]),
      status: { $ne: 'anulada' },
    })
      .select('saleNumber')
      .lean();
    if (venta) {
      const cual = venta.saleNumber ? ` (venta ${venta.saleNumber})` : '';
      return res.status(409).json({
        message:
          `Esta cita ya está cobrada${cual}: anula primero la venta y vuelve a eliminarla. ` +
          'Borrarla ahora dejaría la venta y su asiento apuntando a una cita que no existe.',
      });
    }

    /**
     * EL SUERO QUE ESTA CITA DEJÓ ESCRITO SE VA CON ELLA.
     *
     * La cita escribe la bolsa en la ficha del paciente al agendarla (el suero
     * de serie del servicio y el que indica mostrador). Si se borra la cita y la
     * receta se queda, enfermería la ve como trabajo pendiente de una visita que
     * ya no está en la agenda y no hay forma de saber de dónde salió.
     *
     * Lo YA APLICADO no se toca: `quitarSueroDelSeguimiento` lo respeta —eso
     * movió inventario y es lo que de verdad se le puso al paciente.
     */
    const { quitarSueroDelSeguimiento, otrasCitasConSuero } = require('../utils/sueroDeCita');
    const sueros = new Set(
      [appointment.autoSerumFollowUp, ...(appointment.turns || []).flatMap(seguimientosDeSueroDelTurno)]
        .filter(Boolean)
        .map(String)
    );
    // Los que otra cita tiene por aplicar se quedan en la ficha para ella.
    const deOtras = new Set((await otrasCitasConSuero(appointment, [...sueros])).flatMap((c) => c.sueros));
    for (const followUpId of sueros) {
      if (deOtras.has(followUpId)) continue;
      // eslint-disable-next-line no-await-in-loop
      await quitarSueroDelSeguimiento({
        patientId: appointment.patient,
        followUpId,
        // La bolsa del servicio la escribió esta cita, siempre.
        propio: followUpId === String(appointment.autoSerumFollowUp || ''),
      }).catch(
        (e) => console.warn('No se pudo quitar el suero de la cita borrada:', e.message)
      );
    }

    // El payload del evento se arma ANTES: después del borrado ya no hay cita de
    // dónde sacar la fecha ni el paciente.
    const payload = appointmentEventPayload(appointment);
    await Appointment.deleteOne({ _id: appointment._id });
    await limpiarRastrosDeLaCita(appointment).catch((e) =>
      console.warn('No se pudieron limpiar los rastros de la cita borrada:', e.message)
    );

    /**
     * Se avisa como CANCELACIÓN, igual que antes. Es lo que anula los
     * recordatorios que estaban en cola —el paciente recibía a las 6 el aviso de
     * una cita borrada a las 5— y lo que dispara los flujos de «cita cancelada»,
     * que para el paciente es exactamente lo que ha pasado.
     */
    emitDomainEvent(DOMAIN_EVENTS.APPOINTMENT_CANCELLED, payload);
    // La agenda de los demás tiene que enterarse sola: el borrado no emitía nada
    // y la cita seguía en pantalla hasta recargar. El cliente ya escuchaba esto.
    emitToClinic(appointment.clinic, 'appointment:deleted', { _id: appointment._id });

    try {
      const AuditLog = require('../models/AuditLog');
      const paciente = await Patient.findById(appointment.patient)
        .select('firstName lastName')
        .lean()
        .catch(() => null);
      const quien = [paciente?.firstName, paciente?.lastName].filter(Boolean).join(' ');
      // La fecha, en hora de Ecuador: `toISOString` habría escrito el día
      // siguiente en las citas de la tarde que llevan la hora dentro de `date`.
      const cuando = appointment.date
        ? new Date(appointment.date).toLocaleDateString('es-EC', { timeZone: 'America/Guayaquil' })
        : '';
      await AuditLog.create({
        clinic: appointment.clinic,
        user: req.user._id,
        userName: req.user.name || req.user.email,
        role: req.role,
        action: 'DELETE',
        entity: 'appointments',
        entityId: String(appointment._id),
        description:
          `Eliminó la cita de ${quien || 'un paciente sin nombre'} ` +
          `del ${cuando} ${appointment.startTime || ''}`.trim(),
        method: req.method,
        path: req.originalUrl,
        ip: req.ip,
        before: appointment.toObject(),
      });
    } catch (e) {
      console.warn('No se pudo registrar en auditoría la cita borrada:', e.message);
    }

    res.json({ message: 'Cita eliminada' });
  } catch (error) {
    res.status(500).json({ message: 'Error al eliminar cita' });
  }
};

/**
 * Inicia el cronómetro de la cita (uso del doctor).
 */
exports.startConsultation = async (req, res) => {
  try {
    const appointment = await Appointment.findOne({
      _id: req.params.id,
      ...filtroSucursalCita(req),
    });
    if (!appointment) return res.status(404).json({ message: 'Cita no encontrada' });

    const isAdmin = req.user.isSuperAdmin || ['admin', 'administrador'].includes(req.role);
    const isAssignedDoctor =
      ((isDoctorRole(req.role)) && String(appointment.doctor) === String(req.user._id))
      // Odontología compartida: cualquier odontólogo entra a la cita de otro.
      || (esOdontologiaCompartida(req.role) && (await turnoVigenteEsDeOdontologia(appointment)));
    if (!isAdmin && !isAssignedDoctor) {
      return res.status(403).json({
        message: 'Solo el doctor asignado puede iniciar la consulta.',
      });
    }

    /**
     * UNA CITA DE MAÑANA NO SE ATIENDE HOY (sep-2026).
     *
     * Arrancar el cronómetro de una cita futura la dejaba «en curso» con su
     * botón convertido en «Finalizar consulta», sin que el paciente hubiera
     * llegado: un clic de prueba quedaba sellado en la agenda. Si el día es
     * futuro, no hay consulta que iniciar.
     */
    if (isFutureLocalDate(appointment.date)) {
      return res.status(409).json({
        message:
          `Esta cita es del ${new Date(appointment.date).toLocaleDateString('es-EC')}: ` +
          'todavía no se puede atender.',
      });
    }

    const ahora = new Date();
    appointment.consultationStartedAt = ahora;
    appointment.consultationEndedAt = undefined;
    // Y el reloj DE ESTE TURNO. `consultationStartedAt` es de la cita entera: si
    // el segundo doctor se guiara por él, heredaría el cronómetro del primero y
    // entraría a la consulta con media hora ya corrida.
    const turno = turnoVigente(appointment);
    if (turno) turno.startedAt = ahora;
    await appointment.save();
    res.json(appointment);
  } catch (error) {
    res.status(500).json({ message: 'Error al iniciar consulta', error: error.message });
  }
};

/**
 * Finaliza la consulta y la marca como completada.
 */
exports.endConsultation = async (req, res) => {
  try {
    const appointment = await Appointment.findOne({
      _id: req.params.id,
      ...filtroSucursalCita(req),
    });
    if (!appointment) return res.status(404).json({ message: 'Cita no encontrada' });

    const isAdmin = req.user.isSuperAdmin || ['admin', 'administrador'].includes(req.role);
    const isAssignedDoctor =
      ((isDoctorRole(req.role)) && String(appointment.doctor) === String(req.user._id))
      // Odontología compartida: cualquier odontólogo entra a la cita de otro.
      || (esOdontologiaCompartida(req.role) && (await turnoVigenteEsDeOdontologia(appointment)));
    if (!isAdmin && !isAssignedDoctor) {
      return res.status(403).json({
        message: 'Solo el doctor asignado puede finalizar la consulta.',
      });
    }

    // Y lo mismo para CERRAR: una cita futura no puede quedar 'completada' de
    // una visita que no ocurrió (ver el guard de `startConsultation`).
    if (isFutureLocalDate(appointment.date)) {
      return res.status(409).json({
        message:
          `Esta cita es del ${new Date(appointment.date).toLocaleDateString('es-EC')}: ` +
          'todavía no se puede finalizar.',
      });
    }

    /**
     * FINALIZAR TAMBIÉN CIERRA EL TURNO.
     *
     * Antes solo ponía `status = 'completada'` y dejaba el turno del doctor en
     * «pendiente». La cita quedaba en un estado que no existe —cerrada y con la
     * pelota todavía en manos de alguien— y el efecto lo sufría justo quien la
     * atendió: para la pantalla la cita seguía siendo SUYA (`currentTurnUser`),
     * así que no le ofrecía «Ver / corregir», y por estar completada tampoco le
     * ofrecía «Atender». Se quedaba sin ninguna forma de volver a entrar a lo
     * que acababa de escribir.
     *
     * Guardar el seguimiento ya lo hacía bien (ver `addFollowUp`); esta puerta
     * era la que se lo saltaba. Y por eso mismo el estado ya no se fuerza: si
     * detrás queda otro profesional, la cita CAMBIA DE MANOS en vez de cerrarse.
     */
    const { completarTurno } = require('../utils/appointmentTurns');
    const { cerrado, siguiente, terminado } = completarTurno(appointment, { userId: req.user._id });
    /**
     * RETENIDA POR EL SUERO (sep-2026): el doctor cerró su parte y le toca a
     * enfermería con un suero sin decidir — igual que al guardar el seguimiento
     * (ver avanzarTurnoDeCita). La cita no sale a la bandeja de enfermería hasta
     * que mostrador asigne; lo que sí se emite es `appointment:updated`, que ya
     * lleva el indicativo «Falta asignar suero» a la agenda general.
     */
    let retenidaPorSuero = false;
    if (
      cerrado?.kind === 'doctor'
      && siguiente?.kind === 'enfermeria'
      && appointment.status !== 'completada'
    ) {
      try {
        const { leFaltaElSueroDeEnfermeria } = require('../utils/sueroDeCita');
        retenidaPorSuero = await leFaltaElSueroDeEnfermeria(appointment);
        if (retenidaPorSuero) appointment.serumStatus = 'por_asignar';
      } catch (e) {
        console.warn('No se pudo evaluar la retención del suero:', e.message);
      }
    }
    if (terminado || !appointment.turns?.length) {
      appointment.consultationEndedAt = new Date();
      appointment.status = 'completada';
    }
    await appointment.save();
    // Quien cerró SU turno deja de sonar aunque la cita siga viva (ver
    // `apagarAvisoDeCitaPara`): con enfermería detrás, el aviso del doctor no
    // esperaba a que la cita entera terminara — que a veces nunca termina.
    if (cerrado) {
      await require('../utils/appointmentNotice').apagarAvisoDeCitaPara(
        appointment._id,
        req.user._id
      );
    }
    emitToClinic(appointment.clinic, 'appointment:updated', appointment);
    /**
     * Al siguiente le llega la cita ahora, igual que al guardar un seguimiento.
     * TRES casos, no dos: si el turno que sigue es de enfermería ABIERTO, el
     * aviso va al ROL entero — con su campana y su push («Cita para
     * enfermería»), como ya hacían `nurseComplete` y el guardado de
     * seguimientos. Antes solo se avisaba al siguiente con dueño, y el caso
     * más común —el doctor que termina con «Finalizar consulta» y le pasa el
     * paciente a enfermería— no avisaba a nadie: la cita se veía «Atendida»
     * en la agenda y la enfermera no se enteraba nunca de que era su turno.
     */
    if (siguiente && !retenidaPorSuero) {
      const { pacienteDeCita, servicioDeCita, cuerpoDeAviso, urlDeAtencion, urlDeAgenda, laCitaMereceAviso } =
        require('../utils/appointmentNotice');
      const paciente = await pacienteDeCita(appointment);
      if (siguiente.user) {
        emitToUser(siguiente.user, 'appointment:assigned', appointment);
        const { notificarUsuarios } = require('../utils/pushNotifications');
        const { apagarAvisoDeCitaPara } = require('../utils/appointmentNotice');
        // El aviso de la cita es UNO: el «te toca atender» reemplaza al que ya
        // tenía de la asignación original (ver notificarAsignacion).
        await apagarAvisoDeCitaPara(appointment._id, siguiente.user);
        await notificarUsuarios([siguiente.user], {
          clinicId: appointment.clinic,
          type: 'appointment_assigned',
          title: 'Te toca atender',
          body: cuerpoDeAviso({
            paciente,
            servicio: servicioDeCita(appointment, siguiente),
            hora: appointment.startTime,
            motivo: 'El profesional anterior terminó su parte.',
          }),
          // Enfermería va a la agenda, con la cita abierta (ver urlDeAgenda).
          url: siguiente.kind === 'enfermeria'
            ? urlDeAgenda(appointment._id)
            : urlDeAtencion(appointment.patient, appointment._id, 'ficha'),
          // El sello de la cita: apaga el aviso en cuanto quien lo recibe
          // atiende (ver filtroDeAvisosVivos en notificationController).
          meta: { appointment: appointment._id },
        }).catch(() => {});
      } else {
        emitToRole(appointment.clinic, 'enfermero', 'appointment:assigned', appointment);
        if (laCitaMereceAviso(appointment)) {
          const { notificarRol } = require('../utils/pushNotifications');
          await notificarRol(appointment.clinic, 'enfermero', {
            type: 'appointment_nursing',
            title: 'Cita para enfermería',
            body: cuerpoDeAviso({
              paciente,
              servicio: servicioDeCita(appointment, siguiente),
              hora: appointment.startTime,
              motivo: 'El doctor terminó su parte.',
            }),
            url: urlDeAgenda(appointment._id),
            meta: { appointment: appointment._id },
          }).catch(() => {});
        }
      }
    }
    // Si quedó COMPLETADA, sus avisos de campana sobran.
    if (appointment.status === 'completada') {
      await require('../utils/appointmentNotice').apagarAvisosDeCita(appointment._id);
    }
    emitDomainEvent(DOMAIN_EVENTS.APPOINTMENT_ATTENDED, appointmentEventPayload(appointment));

    // Sincronizar derivación asociada
    if (appointment.referral) {
      try {
        const Referral = require('../models/Referral');
        await Referral.findOneAndUpdate(
          { _id: appointment.referral, clinic: appointment.clinic },
          { status: 'atendida' }
        );
      } catch (e) {
        console.warn('No se pudo sincronizar derivación al completar cita:', e.message);
      }
    }

    // Avance automático de tratamientos: si la cita tenía servicios y existe
    // un tratamiento activo del paciente que los incluya, sumar avance.
    try {
      const Treatment = require('../models/Treatment');
      const configured = new Set((await require('../models/Product').find({ _id: { $in: (appointment.services || []).map((s) => s.product) }, 'applicationConfig.mode': 'application' }).select('_id').lean()).map((p) => String(p._id)));
      const services = (appointment.services || []).map((s) => String(s.product)).filter((pid) => !configured.has(pid));
      if (services.length && appointment.patient) {
        const treatments = await Treatment.find({
          clinic: appointment.clinic,
          patient: appointment.patient,
          status: 'activo',
        });
        for (const t of treatments) {
          let changed = false;
          for (const svcId of services) {
            const idx = t.items.findIndex(
              (it) => String(it.product) === svcId && (it.completed || 0) < it.quantity
            );
            if (idx >= 0) {
              t.items[idx].completed += 1;
              t.items[idx].completionRefs.push({
                type: 'appointment',
                ref: appointment._id,
                date: new Date(),
              });
              changed = true;
            }
          }
          if (changed) {
            t.lastActivityAt = new Date();
            if (t.status === 'abandonado') {
              t.status = 'activo';
              t.abandonedAt = undefined;
            }
            if (t.progress >= 100) t.status = 'completado';
            await t.save();
          }
        }
      }
    } catch (e) {
      console.warn('No se pudo actualizar tratamientos por cita', e.message);
    }

    res.json(appointment);
  } catch (error) {
    res.status(500).json({ message: 'Error al finalizar consulta', error: error.message });
  }
};

exports.getTodayAppointments = async (req, res) => {
  try {
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    const tomorrow = new Date(today);
    tomorrow.setDate(tomorrow.getDate() + 1);

    const query = {
      clinic: req.clinicId,
      date: { $gte: today, $lt: tomorrow },
    };

    if (isDoctorRole(req.role)) {
      Object.assign(query, await filtroAgendaDelDoctor(req));
    }
    // El call center puede ver TODAS las citas del día.
    if (req.role === 'enfermero') {
      Object.assign(query, await filtroEnfermeria(req));
    }

    const appointments = await Appointment.find(query)
      .populate('patient', POPULATE_PATIENT)
      .populate('doctor', POPULATE_DOCTOR)
      .populate('attendedByNurse', POPULATE_DOCTOR)
      .populate('createdBy', POPULATE_CREATOR)
      .populate('serviceItem', POPULATE_SERVICE_ITEM)
      .populate('turns.user', POPULATE_DOCTOR)
      .populate('services.product', 'name code salePrice category nursingService')
      .sort({ startTime: 1 });

    res.json(appointments);
  } catch (error) {
    res.status(500).json({ message: 'Error al obtener citas del día' });
  }
};

/**
 * Genera un PDF imprimible de la cita.
 * Usa puppeteer (ya disponible en el proyecto para RIDE de facturas).
 */
exports.getAppointmentPdf = async (req, res) => {
  try {
    const appointment = await Appointment.findOne({ _id: req.params.id, ...filtroSucursalCita(req) })
      .populate('patient', POPULATE_PATIENT + ' address')
      .populate('doctor', POPULATE_DOCTOR)
      .populate('createdBy', POPULATE_CREATOR)
      .populate('serviceItem', POPULATE_SERVICE_ITEM)
      .populate('turns.user', POPULATE_DOCTOR);

    if (!appointment) return res.status(404).json({ message: 'Cita no encontrada' });

    const Clinic = require('../models/Clinic');
    // La sucursal QUE IMPRIME es la de la cita: el PDF lleva su nombre y su
    // dirección, y con la activa una cita de otra sede saldría con el membrete
    // equivocado.
    const clinic = await Clinic.findById(appointment.clinic);

    const isoDate = appointment.date instanceof Date
      ? appointment.date.toISOString()
      : String(appointment.date || '');
    const dateMatch = isoDate.match(/^(\d{4})-(\d{2})-(\d{2})/);
    const fmtDate = dateMatch
      ? `${dateMatch[3]}/${dateMatch[2]}/${dateMatch[1]}`
      : new Date(appointment.date).toLocaleDateString('es-EC');
    const created = new Date(appointment.createdAt).toLocaleString('es-EC');
    const services = (appointment.services || [])
      .map(
        (s) =>
          `<tr><td style="padding:6px 8px;border:1px solid #e2e8f0">${s.name || '—'}</td>` +
          `<td style="padding:6px 8px;border:1px solid #e2e8f0;text-align:right">$${Number(
            s.price || 0
          ).toFixed(2)}</td></tr>`
      )
      .join('');

    const statusLabels = {
      pendiente: 'Pendiente',
      completada: 'Completada',
      // Compatibilidad con datos legacy
      programada: 'Pendiente',
      confirmada: 'Pendiente',
      en_curso: 'Pendiente',
      cancelada: 'Cancelada',
      no_asistio: 'No asistió',
    };

    const html = `
<!DOCTYPE html>
<html><head><meta charset="utf-8"/>
<title>Cita ${appointment._id}</title>
<style>
  body { font-family: Arial, sans-serif; color: #1e293b; padding: 30px; }
  h1 { color: #047857; margin: 0 0 4px 0; }
  .header { border-bottom: 2px solid #10b981; padding-bottom: 12px; margin-bottom: 18px; }
  .grid { display: grid; grid-template-columns: 1fr 1fr; gap: 12px; margin-bottom: 16px; }
  .box { background: #f0fdf4; border-radius: 8px; padding: 10px 12px; }
  .label { font-size: 11px; color: #047857; text-transform: uppercase; font-weight: 600; }
  .val { font-size: 13px; margin-top: 2px; }
  table { width: 100%; border-collapse: collapse; margin-top: 6px; font-size: 12px; }
  th { background: #ecfdf5; text-align: left; padding: 6px 8px; border: 1px solid #e2e8f0; }
  .badge { display: inline-block; padding: 2px 8px; border-radius: 999px; font-size: 11px; font-weight: 600; background: #fef3c7; color: #92400e; }
  .footer { margin-top: 28px; font-size: 11px; color: #64748b; border-top: 1px dashed #cbd5e1; padding-top: 8px; }
</style>
</head>
<body>
  <div class="header">
    <h1>${clinic?.nombreComercial || clinic?.name || 'Clínica'}</h1>
    <div style="font-size:12px;color:#64748b">Comprobante de Cita Médica</div>
  </div>

  <div class="grid">
    <div class="box"><div class="label">Paciente</div><div class="val">${appointment.patient?.firstName || ''} ${appointment.patient?.lastName || ''}${
      appointment.isFirstVisit ? ' <span class="badge">PACIENTE NUEVO</span>' : ''
    }</div></div>
    <div class="box"><div class="label">Cédula</div><div class="val">${appointment.patient?.cedula || '—'}</div></div>
    <div class="box"><div class="label">Doctor</div><div class="val">Dr. ${appointment.doctor?.name || '—'} ${appointment.doctor?.specialty ? '— ' + appointment.doctor.specialty : ''}</div></div>
    <div class="box"><div class="label">Estado</div><div class="val">${statusLabels[appointment.status] || appointment.status}</div></div>
    <div class="box"><div class="label">Fecha</div><div class="val">${fmtDate}</div></div>
    <div class="box"><div class="label">Horario</div><div class="val">${appointment.startTime} — ${appointment.endTime}</div></div>
    <div class="box"><div class="label">Teléfono</div><div class="val">${appointment.patient?.phone || '—'}</div></div>
    <div class="box"><div class="label">Email</div><div class="val">${appointment.patient?.email || '—'}</div></div>
  </div>

  ${appointment.reason ? `<div class="box" style="margin-bottom:12px"><div class="label">Motivo</div><div class="val">${appointment.reason}</div></div>` : ''}

  ${services ? `<div class="label" style="margin-top:14px">Servicios</div><table><thead><tr><th>Servicio</th><th style="text-align:right">Precio</th></tr></thead><tbody>${services}</tbody></table>` : ''}

  ${appointment.diagnosis ? `<div class="box" style="margin-top:12px"><div class="label">Diagnóstico</div><div class="val">${appointment.diagnosis}</div></div>` : ''}
  ${appointment.treatment ? `<div class="box" style="margin-top:8px"><div class="label">Tratamiento</div><div class="val">${appointment.treatment}</div></div>` : ''}
  ${appointment.notes ? `<div class="box" style="margin-top:8px"><div class="label">Notas</div><div class="val">${appointment.notes}</div></div>` : ''}

  <div class="footer">
    Registrado por: ${appointment.createdBy?.name || '—'}${appointment.createdByRole ? ' (' + appointment.createdByRole + ')' : ''} &nbsp;|&nbsp; Creada: ${created}
  </div>
</body></html>`;

    const puppeteer = require('puppeteer');
    const browser = await puppeteer.launch({
      headless: 'new',
      args: ['--no-sandbox', '--disable-setuid-sandbox'],
    });
    const page = await browser.newPage();
    await page.setContent(html, { waitUntil: 'networkidle0' });
    const pdfBuffer = await page.pdf({
      format: 'A4',
      margin: { top: '15mm', bottom: '15mm', left: '12mm', right: '12mm' },
    });
    await browser.close();

    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader(
      'Content-Disposition',
      `inline; filename="cita_${appointment._id}.pdf"`
    );
    res.end(pdfBuffer);
  } catch (error) {
    console.error('Error generando PDF de cita:', error);
    res.status(500).json({ message: 'Error al generar PDF', error: error.message });
  }
};

/**
 * Estadísticas agregadas: total citas y porcentaje de asistencia.
 * Retorna { total, byStatus, attendanceRate } o por paciente si llega ?patient.
 */
exports.getStats = async (req, res) => {
  try {
    const mongoose = require('mongoose');
    const clinicObjId = new mongoose.Types.ObjectId(req.clinicId);
    const match = { clinic: clinicObjId };
    const { startDate, endDate, patient, doctor, service } = req.query;
    if (startDate && endDate) {
      // Días enteros por las dos puntas, igual que en el listado: si no, las
      // atenciones registradas por la mañana no entran en las estadísticas.
      match.date = { $gte: parseLocalDate(startDate), $lte: parseLocalDate(endDate) };
      if (match.date.$gte) match.date.$gte.setHours(0, 0, 0, 0);
      if (match.date.$lte) match.date.$lte.setHours(23, 59, 59, 999);
    }
    if (patient) match.patient = new mongoose.Types.ObjectId(patient);
    if (doctor) match.doctor = new mongoose.Types.ObjectId(doctor);
    if (service) match['services.product'] = new mongoose.Types.ObjectId(service);

    const grouped = await Appointment.aggregate([
      { $match: match },
      { $group: { _id: '$status', count: { $sum: 1 } } },
    ]);
    const byStatus = grouped.reduce((acc, g) => {
      acc[g._id || 'pendiente'] = g.count;
      return acc;
    }, {});
    const total = grouped.reduce((s, g) => s + g.count, 0);

    // Asistencia: asistida + completada / (asistida + completada + no_asistio + cancelada)
    const attended = (byStatus.asistida || 0) + (byStatus.completada || 0);
    const missed = (byStatus.no_asistio || 0) + (byStatus.cancelada || 0);
    const denom = attended + missed;
    const attendanceRate = denom === 0 ? null : Math.round((attended / denom) * 100);

    // Desglose por rol que creó la cita (agendado vs. call_center)
    const byCreator = await Appointment.aggregate([
      { $match: match },
      { $group: { _id: '$createdByRole', count: { $sum: 1 } } },
    ]);
    const createdByRole = byCreator.reduce((acc, g) => {
      acc[g._id || 'desconocido'] = g.count;
      return acc;
    }, {});

    // Desglose por doctor que atendió (status asistida o completada)
    const byDoctor = await Appointment.aggregate([
      { $match: { ...match, status: { $in: ['asistida', 'completada'] } } },
      { $group: { _id: '$doctor', count: { $sum: 1 } } },
      {
        $lookup: {
          from: 'users',
          localField: '_id',
          foreignField: '_id',
          as: 'doctor',
        },
      },
      { $unwind: { path: '$doctor', preserveNullAndEmptyArrays: true } },
      {
        $project: {
          _id: 1,
          count: 1,
          name: '$doctor.name',
          specialty: '$doctor.specialty',
        },
      },
      { $sort: { count: -1 } },
    ]);

    res.json({
      total,
      byStatus,
      attended,
      missed,
      attendanceRate,
      createdByRole,
      byDoctor,
    });
  } catch (error) {
    res.status(500).json({ message: 'Error al obtener estadísticas', error: error.message });
  }
};

/**
 * Marca asistencia (uso del enfermero/recepción): pendiente/confirmada → asistida.
 * Puede recibir `doctorId` en el body para asignar al doctor al mismo tiempo,
 * que es el flujo nuevo (la cita se crea sin doctor y al llegar el paciente,
 * recepción lo asigna según disponibilidad).
 */
exports.markAttended = async (req, res) => {
  try {
    if (!puedeCambiarEstado(req, 'asistida')) return rechazarCambioEstado(res);
    const apt = await Appointment.findOne({ _id: req.params.id, ...filtroSucursalCita(req) });
    if (!apt) return res.status(404).json({ message: 'Cita no encontrada' });
    /**
     * «ASISTIÓ» DE UNA CITA FUTURA, NO (sep-2026).
     *
     * Era la puerta que dejaba citas de días posteriores convertidas en
     * 'asistida' —por un clic de más o por error—: el doctor las veía con
     * «Atender» y al darle quedaba la consulta arrancada sin que el paciente
     * llegara nunca (el botón se quedaba en «Finalizar consulta»). Un paciente
     * que llega adelantado se recibe el día que le toca; si vino hoy, la
     * atención de hoy es otra cita.
     */
    if (isFutureLocalDate(apt.date)) {
      return res.status(400).json({
        message:
          `Esta cita es del ${new Date(apt.date).toLocaleDateString('es-EC')}: no se puede ` +
          'marcar como asistida antes de su día.',
      });
    }
    const wasAttended = apt.status === 'asistida';
    if (req.body.doctorId) {
      // Misma regla que assign-doctor: no se cambia el doctor de una consulta
      // ya atendida (aquí se llega al re-marcar asistencia).
      const previousDoctorId = apt.doctor ? String(apt.doctor) : '';
      if (previousDoctorId && previousDoctorId !== String(req.body.doctorId) && consultationDone(apt)) {
        return res.status(400).json({ message: DOCTOR_LOCKED_MESSAGE });
      }
      apt.doctor = req.body.doctorId;
      apt.doctorAssignedAt = new Date();
      apt.doctorAssignedBy = req.user._id;
    }
    // Valor acordado / canje, si recepción los anotó al recibir al paciente.
    aplicarValorDeCita(apt, req.body, req);
    apt.status = 'asistida';
    // Y a qué hora llegó de verdad, para poder distinguir después al que entró a
    // su hora del que entró cuarenta minutos tarde. Solo la primera vez: ver
    // utils/appointmentArrival.js.
    registrarLlegada(apt);
    await appointmentAdvances.saveAppointment(apt, req);
    // Solo si no estaba ya recibida (no al re-marcar): ver usarSesionesPrepagadas.
    if (!wasAttended) await usarSesionesPrepagadas(apt, req.user._id, req);
    if (apt.referral) {
      try {
        const Referral = require('../models/Referral');
        await Referral.findOneAndUpdate(
          { _id: apt.referral, clinic: apt.clinic },
          { status: 'atendida' }
        );
      } catch (_) {}
    }
    const populated = await Appointment.findById(apt._id)
      .populate('patient', POPULATE_PATIENT)
      .populate('doctor', POPULATE_DOCTOR)
      .populate('services.product', 'name code salePrice category');
    emitToClinic(apt.clinic, 'appointment:updated', populated);
    if (populated.doctor?._id) emitToUser(populated.doctor._id, 'appointment:updated', populated);
    // Solo la PRIMERA vez: re-marcar (doble clic, reasignar doctor) no debe
    // re-disparar la automatización de "cita asistida".
    if (!wasAttended) emitDomainEvent(DOMAIN_EVENTS.APPOINTMENT_ATTENDED, appointmentEventPayload(populated));
    res.json(populated);
  } catch (error) {
    res.status(error.status || 500).json({ message: error.status ? error.message : 'Error al marcar asistencia' });
  }
};

/**
 * EL SUERO QUE ENFERMERÍA APLICARÁ, decidido por mostrador (sep-2026).
 *
 * Al doctor que terminó su parte no se le pregunta qué suero va a poner
 * enfermería: el recetado no siempre es el que toca aplicar en ese momento, y
 * mandar a la enfermera con información equivocada era la confusión de todos los
 * días. Esta puerta pone el estado de la decisión:
 *
 *   · 'aplazado' → suero pendiente: el paciente decidió no aplicárselo en esta
 *     visita. La cita sigue en la agenda general con su indicativo, y NO sale a
 *     la bandeja de enfermería.
 *   · 'por_asignar' → vuelve a esperar la asignación (después de un aplazado,
 *     p.ej. si el paciente cambió de idea).
 *
 * La salida definitiva es «Asignar atención»: al guardar, el turno queda con el
 * suero escogido (o sin él) y la cita se libera (`assignDoctor` borra la marca).
 */
exports.setSerumStatus = async (req, res) => {
  try {
    const { status } = req.body || {};
    if (!['por_asignar', 'aplazado'].includes(status)) {
      return res.status(400).json({ message: 'Estado de suero no válido' });
    }
    const apt = await Appointment.findOne({ _id: req.params.id, ...filtroSucursalCita(req) });
    if (!apt) return res.status(404).json({ message: 'Cita no encontrada' });
    if (apt.status === 'cancelada') {
      return res.status(400).json({ message: 'La cita está cancelada' });
    }
    if (!turnoVigenteEsEnfermeria(apt)) {
      return res.status(400).json({
        message: 'Esta cita no está esperando un suero de enfermería.',
      });
    }
    apt.serumStatus = status;
    await apt.save();
    const populated = await Appointment.findById(apt._id)
      .populate('patient', POPULATE_PATIENT)
      .populate('doctor', POPULATE_DOCTOR)
      .populate('turns.user', POPULATE_DOCTOR)
      .populate('serviceItem', POPULATE_SERVICE_ITEM)
      .populate('services.product', 'name code salePrice category');
    emitToClinic(apt.clinic, 'appointment:updated', populated);
    res.json(populated);
  } catch (error) {
    res.status(500).json({ message: 'No se pudo actualizar el estado del suero', error: error.message });
  }
};

/**
 * HIDROTERAPIA (sep-2026): la enfermera da fe de si la realizó.
 *
 * Mostrador la marca al asignar el paso (`turns[].hidroterapia.solicitada`) y
 * aquí se cierra el círculo: `realizada` a true con quién y cuándo, o se
 * desmarca. Es el mismo gesto que administrar un suero, sin inventario.
 *
 * Administración y mostrador pueden marcar cualquier turno enviando `turnId`.
 *
 * CUALQUIER ENFERMERO DE LA CITA LA MARCA (oct-2026). Antes solo valía un
 * turno pendiente a SU nombre: en el paso libre había que tomarlo primero, y
 * si ya había cerrado su parte no había dónde marcarla — la hidro quedaba sin
 * constancia. Ahora se busca, por orden: su turno pendiente, otro suyo, uno
 * pendiente de enfermería y por último cualquiera con hidro. Es lo mismo que el
 * suero: lo administra el enfermero que lo pone, sea o no su turno.
 */
exports.marcarHidroterapia = async (req, res) => {
  try {
    const realizada = !!req.body?.realizada;
    const apt = await Appointment.findOne({ _id: req.params.id, ...filtroSucursalCita(req) });
    if (!apt) return res.status(404).json({ message: 'Cita no encontrada' });

    const esMostrador = req.user.isSuperAdmin || ['admin', 'administrador'].includes(req.role) || req.role === 'cajero';
    const miIdStr = String(req.user._id);
    let turno = null;
    if (req.body?.turnId && esMostrador) {
      turno = (apt.turns || []).find((t) => String(t._id) === String(req.body.turnId));
    } else {
      const conHidro = (apt.turns || []).filter(
        (t) => t.kind === 'enfermeria' && t.hidroterapia?.solicitada
      );
      // Marcar busca una sin hacer; desmarcar, una hecha.
      const candidatos = conHidro.filter((t) => !!t.hidroterapia.realizada !== realizada);
      const esMio = (t) => String(t.user?._id || t.user || '') === miIdStr;
      turno =
        candidatos.find((t) => esMio(t) && t.status === 'pendiente') ||
        candidatos.find(esMio) ||
        candidatos.find((t) => t.status === 'pendiente') ||
        candidatos[0] ||
        conHidro.find(esMio) ||
        conHidro[0] ||
        null;
    }
    if (!turno?.hidroterapia?.solicitada) {
      return res.status(400).json({ message: 'Esta cita no tiene hidroterapia marcada' });
    }

    turno.hidroterapia.realizada = realizada;
    turno.hidroterapia.realizadaAt = realizada ? new Date() : null;
    turno.hidroterapia.realizadaBy = realizada ? req.user._id : null;
    apt.markModified('turns');
    await apt.save();

    const populated = await Appointment.findById(apt._id)
      .populate('patient', POPULATE_PATIENT)
      .populate('doctor', POPULATE_DOCTOR)
      .populate('turns.user', POPULATE_DOCTOR)
      .populate('turns.hidroterapia.realizadaBy', 'name')
      .populate('serviceItem', POPULATE_SERVICE_ITEM)
      .populate('services.product', 'name code salePrice category');
    emitToClinic(apt.clinic, 'appointment:updated', populated);
    res.json(populated);
  } catch (error) {
    res.status(500).json({ message: 'No se pudo marcar la hidroterapia', error: error.message });
  }
};

/**
 * LOS SUEROS QUE YA TIENE OTRA CITA DEL MISMO DÍA, para que «Asignar atención» no los
 * ofrezca como si estuvieran libres. Devuelve { ocupados: { [seguimiento]: 'la cita de…' } }.
 */
exports.getSuerosDeOtrasCitas = async (req, res) => {
  try {
    const { otrasCitasConSuero, nombreDeLaCita } = require('../utils/sueroDeCita');
    const apt = await Appointment.findOne({ _id: req.params.id, ...filtroSucursalCita(req) }).select('patient date').lean();
    if (!apt) return res.status(404).json({ message: 'Cita no encontrada' });
    const ids = String(req.query.sueros || '').split(',').filter((x) => /^[a-f\d]{24}$/i.test(x));
    const ocupados = {};
    for (const c of await otrasCitasConSuero(apt, ids)) {
      if (c.mismoDia) c.sueros.forEach((id) => { ocupados[id] = nombreDeLaCita(c); });
    }
    res.json({ ocupados });
  } catch (error) {
    res.status(500).json({ message: 'No se pudieron revisar los sueros de las otras citas', error: error.message });
  }
};

/**
 * LAS DERIVACIONES DEL DOCTOR, para mostrador (sep-2026).
 *
 * El doctor ya no escribe la derivación a mano: la escoge del MISMO catálogo
 * con el que se agenda una cita. Esta puerta devuelve las derivaciones del
 * seguimiento de ESTA cita (servicio, cantidad, indicaciones), y dice cuáles ya
 * tienen su cita agendada — así mostrador sabe qué queda por agendar y la cita
 * nueva queda enlazada al doctor que derivó.
 */
exports.getDerivacionesDeCita = async (req, res) => {
  try {
    const apt = await Appointment.findOne({ _id: req.params.id, ...filtroSucursalCita(req) })
      .select('clinic patient turns doctor attendedByNurse status')
      .lean();
    if (!apt) return res.status(404).json({ message: 'Cita no encontrada' });

    const ClinicalRecord = require('../models/ClinicalRecord');
    const record = await ClinicalRecord.findOne({ patient: apt.patient }).lean();
    const sellados = new Set(
      (apt.turns || []).map((t) => t.followUp).filter(Boolean).map(String)
    );

    const derivaciones = [];
    const vistas = new Set();
    for (const fu of record?.followUps || []) {
      if (!sellados.has(String(fu._id))) continue;
      for (const it of fu.recetaItems || []) {
        if (!it.isService || !it.serviceItem) continue;
        const clave = String(it.serviceItem);
        if (vistas.has(clave)) continue;
        vistas.add(clave);
        // eslint-disable-next-line no-await-in-loop
        const usada = await Appointment.exists({
          derivationSource: apt._id,
          serviceItem: it.serviceItem,
          status: { $ne: 'cancelada' },
        });
        derivaciones.push({
          serviceItem: it.serviceItem,
          name: it.name || '',
          instructions: it.instructions || '',
          derivadaEn: fu.fecha || fu.createdAt || null,
          agendada: !!usada,
        });
      }
    }
    res.json({ derivaciones });
  } catch (error) {
    res.status(500).json({ message: 'No se pudieron leer las derivaciones de la cita', error: error.message });
  }
};

/**
 * LA COMPRA DE PRODUCTOS DE LA CITA, registrada por mostrador (sep-2026).
 *
 * Dos partes que antes se mezclaban y ahora quedan separadas:
 *  · el VALOR DE LA CITA, que ya tenía su sitio (`agreedValue`);
 *  · LO QUE EL PACIENTE PAGA POR LOS ITEMS que el doctor recetó — mostrador los
 *    escoge con checks y anota el total;
 *  · los productos ADICIONALES que el paciente decide llevarse en caja.
 *
 * Cada guardado crea una entrada en Observaciones del paciente. La cita se deja
 * limpia inmediatamente para que la siguiente compra empiece sin checks ni
 * valores anteriores. Dato OPERATIVO: no genera venta, factura ni asiento.
 */
exports.updateCobroItems = async (req, res) => {
  let session;
  try {
    if (!puedeFijarValor(req)) {
      return res.status(403).json({ message: 'Solo mostrador puede registrar el cobro' });
    }
    const apt = await Appointment.findOne({ _id: req.params.id, ...filtroSucursalCita(req) });
    if (!apt) return res.status(404).json({ message: 'Cita no encontrada' });

    const recommendedById = req.body.recommendedBy || null;
    const recommender = recommendedById
      ? await require('../services/purchaseRecommenders').findRecommender(apt.clinic, recommendedById)
      : null;
    if (recommendedById && !recommender) {
      return res.status(400).json({ message: 'El profesional que recomendó la compra no es válido' });
    }

    let total = null;
    if (req.body.itemsValue !== undefined && req.body.itemsValue !== null && req.body.itemsValue !== '') {
      total = Number(req.body.itemsValue);
      if (!Number.isFinite(total) || total < 0) {
        return res.status(400).json({ message: 'El valor de los productos no es válido' });
      }
    }

    const paymentMethods = ['efectivo', 'transferencia', 'tarjeta_credito', 'tarjeta_debito'];
    const paymentMethod = paymentMethods.includes(req.body.itemsMethod) ? req.body.itemsMethod : '';
    const rawItems = Array.isArray(req.body.items) ? req.body.items.filter(Boolean) : [];
    const extraRows = rawItems.filter((item) => item.source === 'adicional' || item.product);
    const invalidProduct = extraRows.some((item) => !Product.db.base.Types.ObjectId.isValid(item.product));
    if (invalidProduct) {
      return res.status(400).json({ message: 'Uno de los productos adicionales no es válido' });
    }

    const productIds = [...new Set(extraRows.map((item) => String(item.product)))];
    const catalogProducts = productIds.length
      ? await Product.find({
          _id: { $in: productIds },
          active: true,
          category: 'insumo',
        }).select('_id name salePrice').lean()
      : [];
    const productsById = new Map(catalogProducts.map((product) => [String(product._id), product]));
    if (productsById.size !== productIds.length) {
      return res.status(400).json({
        message: 'Uno de los productos adicionales ya no está disponible en esta sucursal',
      });
    }

    const normalizeQuantity = (value) => Math.max(1, Math.min(9999, Number(value) || 1));
    const items = rawItems
      .map((item) => {
        if (item.source === 'adicional' || item.product) {
          const product = productsById.get(String(item.product));
          if (!product) return null;
          return {
            name: product.name,
            quantity: normalizeQuantity(item.quantity),
            source: 'adicional',
            price: Number(product.salePrice) || 0,
          };
        }
        const name = String(item.name || '').trim();
        if (!name) return null;
        return {
          name,
          quantity: normalizeQuantity(item.quantity),
          source: 'receta',
          price: null,
        };
      })
      .filter(Boolean);

    const paymentLabels = {
      efectivo: 'Efectivo',
      transferencia: 'Transferencia',
      tarjeta_credito: 'Tarjeta de crédito',
      tarjeta_debito: 'Tarjeta de débito',
    };
    const observationLines = [];
    if (items.length > 0) {
      observationLines.push('Compra registrada desde la agenda');
      const appointmentDate = apt.date
        ? new Intl.DateTimeFormat('es-EC', {
            timeZone: 'America/Guayaquil',
            year: 'numeric',
            month: '2-digit',
            day: '2-digit',
          }).format(apt.date)
        : '';
      observationLines.push(`Cita: ${[appointmentDate, apt.startTime].filter(Boolean).join(' · ')}`);
      observationLines.push('', 'Productos:');
      for (const item of items) {
        const origin = item.source === 'adicional' ? 'adicional' : 'receta';
        const unitPrice = item.source === 'adicional' ? ` · $${item.price.toFixed(2)} c/u` : '';
        observationLines.push(`• ${item.name} × ${item.quantity} (${origin})${unitPrice}`);
      }
      if (total !== null) observationLines.push('', `Total pagado: $${total.toFixed(2)}`);
      if (paymentMethod) observationLines.push(`Forma de pago: ${paymentLabels[paymentMethod]}`);
      if (recommender) observationLines.push(`Compra recomendada por: ${recommender.name}`);
    }

    session = await Appointment.startSession();
    await session.withTransaction(async () => {
      if (observationLines.length > 0) {
        await PatientObservation.create([{
          clinic: apt.clinic,
          patient: apt.patient,
          text: observationLines.join('\n'),
          auto: { kind: 'compra', ref: null },
          createdBy: req.user._id,
          recommendedBy: recommender?._id || null,
          recommendedByName: recommender?.name || '',
        }], { session });
      }

      // Estos campos quedan como compatibilidad con citas antiguas, pero ya no
      // guardan la última compra: el historial definitivo vive en Observaciones.
      apt.prescribedItems = [];
      apt.itemsValue = null;
      apt.itemsMethod = '';
      apt.chargeRegisteredBy = null;
      apt.chargeRegisteredByName = '';
      apt.chargeRegisteredAt = null;
      await apt.save({ session });
    });

    const populated = await Appointment.findById(apt._id)
      .populate('patient', POPULATE_PATIENT)
      .populate('doctor', POPULATE_DOCTOR)
      .populate('turns.user', POPULATE_DOCTOR)
      .populate('serviceItem', POPULATE_SERVICE_ITEM)
      .populate('chargeRegisteredBy', 'name')
      .populate('services.product', 'name code salePrice category');
    emitToClinic(apt.clinic, 'appointment:updated', populated);
    res.json(populated);
  } catch (error) {
    res.status(500).json({ message: 'No se pudo registrar el cobro', error: error.message });
  } finally {
    if (session) await session.endSession();
  }
};

/**
 * CORREGIR EL SERVICIO Y EL VALOR de una cita — también después de atenderla.
 *
 * Es una puerta propia, y no un `PUT /:id`, por lo que NO deja hacer: ahí viven
 * las reglas de reagendamiento, el bloqueo de las citas completadas y la
 * reasignación de doctor, y relajarlas para que caja pudiera corregir un importe
 * habría abierto de paso todo lo demás. Aquí solo se tocan cuatro cosas: el
 * servicio de la cita, los OTROS servicios que se hicieron en la visita
 * (`additionalServices`), el valor acordado y el canje.
 *
 * Se puede usar en CUALQUIER estado, incluida una cita ya completada: el
 * servicio real y el precio se saben muchas veces al final —el paciente entró
 * por una consulta y salió con un procedimiento—, y hasta ahora eso obligaba a
 * pedírselo a un administrador.
 *
 * El ENFERMERO y los turnos de enfermería sí quedan como están. Y el servicio de
 * CADA turno (`turns[].serviceName`) tampoco se reescribe: eso es lo que hizo
 * cada profesional en su turno, no lo que se le factura al paciente.
 *
 * EXCEPCIÓN (y la única): QUIÉN LO ATENDIÓ, corregible vía `attendedDoctor`
 * cuando la cita ya terminó. Es la puerta por la que mostrador arregla lo que
 * llegó mal a la cita: asignaron solo a enfermería y el doctor que vio al
 * paciente quedó fuera (o quedó otro). Se cambia el turno COMPLETADO del doctor
 * —no se añade uno nuevo ni se toca el historial— para que la agenda, los
 * reportes y las comisiones digan quién estuvo de verdad.
 */
exports.updateServiceAndValue = async (req, res) => {
  try {
    const apt = await Appointment.findOne({ _id: req.params.id, ...filtroSucursalCita(req) });
    if (!apt) return res.status(404).json({ message: 'Cita no encontrada' });

    let cambio = false;

    if (req.body.serviceItem !== undefined) {
      const id = req.body.serviceItem || null;
      if (id) {
        const servicio = await resolverServicioAgenda(id);
        if (!servicio) {
          return res.status(400).json({ message: 'El servicio elegido ya no existe' });
        }
        apt.serviceItem = servicio._id;
        // `serviceName` es el snapshot que leen la lista, los reportes y el
        // recordatorio de WhatsApp sin populate: si se cambia uno hay que
        // cambiar el otro, o la cita diría dos servicios distintos a la vez.
        apt.serviceName = servicio.name || '';
      } else {
        apt.serviceItem = null;
        apt.serviceName = '';
      }
      cambio = true;
    }

    /**
     * OTROS SERVICIOS de la visita. Llega la lista COMPLETA (ids del catálogo de
     * agenda), no un "añade este": así quitar uno es mandar la lista sin él y no
     * hace falta un segundo endpoint para borrar.
     *
     * Va DESPUÉS del principal a propósito: si en la misma llamada se cambia el
     * servicio de la cita, los adicionales tienen que compararse con el nuevo.
     */
    if (req.body.additionalServices !== undefined) {
      const lista = Array.isArray(req.body.additionalServices) ? req.body.additionalServices : [];
      // Lo que ya estaba, para no falsear la fecha en que se añadió.
      const previos = new Map(
        (apt.additionalServices || []).map((s) => [String(s.serviceItem), s])
      );
      const vistos = new Set();
      const extras = [];
      /**
       * El que ya es el principal NO se repite abajo, y se descarta en silencio
       * en vez de dar error: pasa al ascender un adicional a servicio de la cita
       * («entró por consulta, en realidad fue la ecografía»), y ahí quedarse con
       * una sola línea es exactamente lo que se quiso hacer.
       */
      const esElPrincipal = (clave) => apt.serviceItem && clave === String(apt.serviceItem);

      for (const bruto of lista) {
        const id = bruto?.serviceItem || bruto?._id || bruto;
        if (!id) continue;

        const yaEstaba = previos.get(String(id));
        if (yaEstaba) {
          /**
           * Se conserva TAL CUAL y no se vuelve a buscar en el catálogo, por dos
           * razones: `resolverServicioAgenda` sube el contador de uso —y volver a
           * abrir y guardar el modal no puede hacer que un servicio parezca más
           * usado de lo que es, porque ese contador ordena las sugerencias—, y el
           * nombre guardado es el del día en que se hizo, que es el que vale.
           */
          if (esElPrincipal(String(id)) || vistos.has(String(id))) continue;
          vistos.add(String(id));
          extras.push({
            serviceItem: yaEstaba.serviceItem,
            name: yaEstaba.name,
            addedAt: yaEstaba.addedAt,
            addedBy: yaEstaba.addedBy,
          });
          continue;
        }

        const servicio = await resolverServicioAgenda(id);
        if (!servicio) {
          return res.status(400).json({ message: 'Uno de los servicios adicionales ya no existe' });
        }
        const clave = String(servicio._id);
        if (esElPrincipal(clave) || vistos.has(clave)) continue;
        vistos.add(clave);
        extras.push({
          serviceItem: servicio._id,
          name: servicio.name || '',
          addedAt: new Date(),
          addedBy: req.user._id,
        });
      }
      apt.additionalServices = extras;
      cambio = true;
    }

    if (aplicarValorDeCita(apt, req.body, req)) cambio = true;
    // Un servicio quitado no puede dejar su «canje» colgado en la lista.
    if (podarSinCobro(apt)) cambio = true;

    /**
     * QUIÉN ATIENDE CADA SERVICIO (dic-2026). Un servicio añadido a una cita cuya
     * atención ya se repartió tiene que decir quién lo atiende (pedido de la
     * clínica: «si se añade un servicio durante la consulta, se debe asignar al
     * doctor»). Si ese doctor no tenía turno en la cita, se le abre: pendiente si
     * la atención sigue en curso, o ya cerrado si la cita terminó.
     */
    {
      const SA = require('../utils/serviceAttendants');
      const yaRepartida = (apt.serviceAttendants || []).length > 0;
      if (SA.podarAtendientes(apt)) cambio = true;
      const servicios = SA.serviciosDeLaVisita(apt);
      if (Array.isArray(req.body.serviceAttendants)) {
        const nuevos = SA.normalizarAtendientes(req.body.serviceAttendants);
        const actuales = SA.normalizarAtendientes(apt.serviceAttendants || []);
        const lista = servicios
          .map((s) => nuevos.find((a) => a.serviceItem === s.id) || actuales.find((a) => a.serviceItem === s.id))
          .filter(Boolean);
        const conLinea = servicios.filter((s) => lista.some((a) => a.serviceItem === s.id));
        const error = SA.validarAtendientes(apt, conLinea, lista);
        if (error) return res.status(400).json({ message: error });
        const nuevosDoctores = SA.doctoresDeAtendientes(lista);
        if (nuevosDoctores.length) {
          const errorPersonal = await validarPersonalDeLaSede(nuevosDoctores, apt.clinic);
          if (errorPersonal) return res.status(400).json({ message: errorPersonal });
        }
        SA.fijarAtendientes(apt, servicios, lista, { por: req.user._id });
        cambio = true;
      }
      if (yaRepartida) {
        const faltan = SA.serviciosSinAtendiente(apt);
        if (faltan.length) {
          return res.status(400).json({
            message: `Indica quién atiende ${faltan.map((s) => `«${s.name || 'el servicio'}»`).join(', ')}: un doctor o enfermería`,
          });
        }
      }
      const enTurnos = new Set((apt.turns || []).filter((t) => t.kind === 'doctor' && t.user).map((t) => String(t.user)));
      const sinTurno = SA.doctoresDeAtendientes(apt.serviceAttendants || []).filter((d) => !enTurnos.has(d));
      if (sinTurno.length) {
        const terminada = consultationDone(apt) || turnosTerminados(apt);
        let orden = (apt.turns || []).reduce((m, t) => Math.max(m, t.order || 0), -1);
        apt.turns = [
          ...(apt.turns || []),
          ...sinTurno.map((user) => ({
            kind: 'doctor',
            user,
            status: terminada ? 'completado' : 'pendiente',
            order: (orden += 1),
            assignedAt: new Date(),
            assignedBy: req.user._id,
            ...(terminada ? { completedAt: new Date() } : {}),
          })),
        ];
        sincronizarEspejo(apt);
        cambio = true;
      }
    }

    /**
     * CORREGIR QUIÉN ATENDIÓ, en una cita que ya está cerrada.
     *
     * Llega `attendedDoctor` con el id del doctor que de verdad vio al paciente.
     * Solo tiene sentido cuando la atención terminó (una cita en curso se
     * corrige por «Asignar atención», que es quien manda la cola), y se pide
     * nombre y apellidos: sin doctor no hay corrección que valga.
     *
     * Se REESCRIBE el turno completado del doctor en vez de apilar uno nuevo:
     * la cola de una cita cerrada no puede volver a tener pasos pendientes, y el
     * espejo `doctor` —que leen agenda, comisiones y reportes— se vuelve a
     * llenar desde los turnos con `sincronizarEspejo`.
     */
    if (req.body.attendedDoctor !== undefined) {
      const nuevo = String(req.body.attendedDoctor || '');
      if (!nuevo) {
        return res.status(400).json({ message: 'Indica quién atendió la cita' });
      }
      if (!consultationDone(apt)) {
        return res.status(400).json({
          message: 'Solo se puede corregir quién atendió cuando la cita ya está completada',
        });
      }
      const hayDoctorPendiente = (apt.turns || []).some(
        (t) => t.kind === 'doctor' && t.status === 'pendiente'
      );
      if (hayDoctorPendiente) {
        return res.status(400).json({
          message:
            'La cita todavía tiene un doctor pendiente: corrígelo desde «Asignar atención»',
        });
      }

      const errorPersonal = await validarPersonalDeLaSede([nuevo], apt.clinic);
      if (errorPersonal) return res.status(400).json({ message: errorPersonal });

      const turnoAtendido = [...(apt.turns || [])]
        .sort((a, b) => (a.order || 0) - (b.order || 0))
        .reverse()
        .find((t) => t.kind === 'doctor' && t.status === 'completado');

      if (turnoAtendido) {
        // Ya había doctor anotado: se cambia y queda la huella de quién corrigió.
        if (String(turnoAtendido.user) !== nuevo) {
          // Sus servicios pasan al doctor correcto (dic-2026).
          require('../utils/serviceAttendants').reemplazarDoctor(apt, turnoAtendido.user, nuevo, { por: req.user._id });
          turnoAtendido.user = nuevo;
          turnoAtendido.assignedAt = new Date();
          turnoAtendido.assignedBy = req.user._id;
          cambio = true;
        }
      } else {
        /**
         * No hubo NUNCA un turno de doctor completado —la cita se atendió y se
         * cerró solo con enfermería, o viene de antes de las colas—. Se añade
         * su turno YA COMPLETADO al final: no reabre nada, pero la cita deja de
         * decir que nadie la atendió.
         */
        const ordenMax = (apt.turns || []).reduce((m, t) => Math.max(m, t.order || 0), -1);
        apt.turns = [
          ...(apt.turns || []),
          {
            kind: 'doctor',
            user: nuevo,
            status: 'completado',
            order: ordenMax + 1,
            assignedAt: new Date(),
            assignedBy: req.user._id,
            completedAt: new Date(),
          },
        ];
        // Los servicios que no decían quién los atendió son de él (dic-2026).
        require('../utils/serviceAttendants').asignarTodoA(apt, nuevo, { por: req.user._id, soloLosQueFaltan: true });
        cambio = true;
      }

      if (cambio) {
        // El espejo `doctor` es la única versión de la cita que leen media
        // aplicación: agenda, historial, comisiones, recordatorios.
        sincronizarEspejo(apt);
      }
    }

    if (!cambio) return res.status(400).json({ message: 'No hay nada que cambiar' });

    await appointmentAdvances.saveAppointment(apt, req);

    const populated = await Appointment.findById(apt._id)
      .populate('patient', POPULATE_PATIENT)
      .populate('doctor', POPULATE_DOCTOR)
      .populate('turns.user', POPULATE_DOCTOR)
      .populate('serviceItem', POPULATE_SERVICE_ITEM)
      .populate('services.product', 'name code salePrice category');

    emitToClinic(apt.clinic, 'appointment:updated', populated);
    if (populated.doctor?._id) emitToUser(populated.doctor._id, 'appointment:updated', populated);
    res.json(populated);
  } catch (error) {
    res.status(error.status || 500).json({ message: error.status ? error.message : 'Error al actualizar el servicio y el valor de la cita' });
  }
};

/**
 * ATENCIÓN INMEDIATA (walk-in). Crea la cita YA ASIGNADA a quien la pide y la
 * deja lista para atender, en un solo paso.
 *
 * Nace para óptica: ahí el paciente entra sin cita, y quien lo registra es el
 * propio optómetra. Obligarle a crear el paciente, salir a la agenda, agendar
 * una cita a la hora que ya es y volver a asignársela sería papeleo puro.
 *
 * La cita queda con la hora ACTUAL de Ecuador (no una redonda: es la hora a la
 * que de verdad entró), agendada por él y asignada a él.
 */
exports.createWalkIn = async (req, res) => {
  try {
    const { patient, serviceItem, reason } = req.body;
    if (!patient) return res.status(400).json({ message: 'Falta el paciente' });

    const servicioAgenda = await resolverServicioAgenda(serviceItem);

    // LOS BLOQUEOS TAMBIÉN CORTAN LA ATENCIÓN INMEDIATA (antes pasaba por
    // encima de cualquier TimeBlock). Se evalúa a la hora actual: es la hora
    // exacta a la que nacería la cita (ver `crearCitaAtencionInmediata`).
    const ahora = nowHHMM();
    const rechazo = await bloqueoQueRechaza({
      clinicId: req.clinicId,
      date: localDayAtNoon(new Date()),
      startTime: ahora,
      endTime: null,
      serviceIds: [servicioAgenda?._id || null],
      serviceNames: [servicioAgenda?.name || ''],
      doctor: req.user._id,
      room: null,
    });
    if (rechazo) {
      return res.status(400).json({ message: mensajeBloqueo(rechazo) });
    }

    const apt = await crearCitaAtencionInmediata({
      Appointment,
      clinicId: req.clinicId,
      patientId: patient,
      user: req.user,
      role: req.role,
      serviceItem: servicioAgenda?._id || null,
      serviceName: servicioAgenda?.name || '',
      reason: reason || 'Atención inmediata',
      // ABIERTA: el profesional la pide justo antes de atender.
      estado: 'abierta',
    });

    const populated = await Appointment.findById(apt._id)
      .populate('patient', POPULATE_PATIENT)
      .populate('doctor', POPULATE_DOCTOR)
      .populate('serviceItem', POPULATE_SERVICE_ITEM)
      .populate('turns.user', POPULATE_DOCTOR);

    emitToClinic(req.clinicId, 'appointment:created', populated);
    emitDomainEvent(DOMAIN_EVENTS.APPOINTMENT_ATTENDED, appointmentEventPayload(populated));
    res.status(201).json(populated);
  } catch (error) {
    res.status(500).json({ message: 'No se pudo crear la atención', error: error.message });
  }
};

/**
 * Qué ve un enfermero en su bandeja.
 *
 * Una cita solo entra cuando recepción le asignó un turno de enfermería. Ese
 * turno puede estar ABIERTO (lo toma el primero que lo vea) o NOMBRADO a una
 * persona concreta. Elegir un servicio marcado como `nursingService` no es una
 * asignación y, por sí solo, nunca debe publicar la cita en esta bandeja.
 *
 * YA NO SE FILTRA POR `attendedByNurse`. Ese campo pasó a ser un espejo del
 * último turno de enfermería y nunca se suelta: con dos turnos seguidos —un
 * detox que atiende una y luego otra— se quedaba clavado en la primera y la
 * segunda no llegaba a ver la cita ni siendo suyo el turno. Ahora manda el
 * turno vigente (`currentTurnUser`), que es quien de verdad tiene la pelota.
 */
function filtroEnfermeria(req) {
  return {
    ...filtroCitasDeEnfermeria(req.user._id),
    // Un turno de enfermeria puede quedar preparado desde que se agenda la
    // cita. Todavia no es una atencion, pero debe aparecer en la bandeja
    // pendiente para que enfermeria la vea y la reclame.
    status: { $in: ['pendiente', 'confirmada', 'asistida', 'completada'] },
  };
}

/**
 * ASIGNA LA ATENCIÓN de la cita: la cola de profesionales por los que pasa el
 * paciente. Es lo único que hace recepción cuando llega.
 *
 * Formato principal: `{ steps: [{kind:'doctor', user}, {kind:'enfermeria'}, …] }`
 * EN EL ORDEN de atención — enfermería es un paso más, no un añadido al final,
 * porque lo habitual es que tome los signos ANTES de que pase el doctor.
 * Se siguen aceptando `{ doctors: [id, …], nursing: bool }` y el `{ doctorId }`
 * de antes, para los clientes viejos.
 *
 * PONE LA CITA EN 'asistida' AUNQUE NADIE PULSE "asistió". Se quitó ese paso
 * porque se sobreentiende: si recepción está repartiendo la atención es porque
 * el paciente está delante. El estado no es cosmético — alimenta comisiones,
 * supervisión, "paciente nuevo" y el barrido de `utils/autoNoShow.js`, que al
 * cerrar el día da por ausente todo lo que siga 'pendiente'.
 *
 * Marcar asistencia SIN repartir la atención tiene su propia puerta
 * (`markAttended`, POST /:id/attended): quién viene y quién le atiende son dos
 * preguntas distintas y no hay que contestar la segunda para contestar la
 * primera.
 */
exports.assignDoctor = async (req, res) => {
  try {
    // Cola tal cual la mandó recepción. Si viene el formato viejo, se traduce a
    // pasos: los doctores en fila y enfermería detrás.
    let pasos = Array.isArray(req.body.steps)
      ? normalizarPasos(req.body.steps)
      : [
          ...(Array.isArray(req.body.doctors)
            ? req.body.doctors.filter(Boolean).map((u) => ({ kind: 'doctor', user: String(u) }))
            : req.body.doctorId
              ? [{ kind: 'doctor', user: String(req.body.doctorId) }]
              : []),
          ...(req.body.nursing ? [{ kind: 'enfermeria' }] : []),
        ];

    /**
     * ODONTOLOGÍA ATENDE DIRECTO (sep-2026).
     *
     * En la agenda de odontología el odontólogo puede «Atender» una cita
     * agendada sin pasar por el modal de recepción: se salta el paso de
     * asignar médico y se pone a SÍ MISMO como único doctor de la cola. Su
     * route le abre la puerta a esta API, pero SOLO puede salir de ella con
     * la cita asignada a su propia cuenta — no reparte la atención de nadie
     * más, eso sigue siendo cosa de mostrador.
     */
    if (req.role === 'odontologia' || req.role === 'odontologia_neurofocal') {
      pasos = [{ kind: 'doctor', user: String(req.user._id) }];
    }

    const doctores = pasos.filter((p) => p.kind === 'doctor').map((p) => p.user);
    const enfermeria = pasos.some((p) => p.kind === 'enfermeria');
    /**
     * LA COLA PUEDE QUEDAR VACÍA, y eso es una respuesta legítima.
     *
     * Antes se exigía «al menos un doctor o enfermería», y con eso pasaban dos
     * cosas que mostrador reportó: para corregir un no-show —«sí vino»— había que
     * inventarse un profesional, y quitar al doctor que se había puesto por error
     * era imposible, porque guardar sin nadie estaba prohibido. El ESTADO de la
     * cita y QUIÉN la atiende son dos cosas distintas.
     *
     * Sin nadie en la cola, la cita queda recibida y a la espera de que se
     * decida quién la ve. Los turnos ya completados no se tocan (los conserva
     * `asignarTurnos`), así que esto no borra a nadie que ya haya atendido.
     */
    // Lo que recepción anota al recibir al paciente ("viene con la mamá", "pidió
    // factura a nombre de la empresa"). No es dato clínico: va a la bitácora de
    // Observaciones del paciente, que es donde lo va a buscar el resto.
    const observacion = String(req.body.observation || '').trim();

    const apt = await Appointment.findOne({ _id: req.params.id, ...filtroSucursalCita(req) });
    if (!apt) return res.status(404).json({ message: 'Cita no encontrada' });

    /**
     * Una consulta YA ATENDIDA no cambia de manos. `asignarTurnos` conserva los
     * turnos completados, pero el espejo `doctor` pasaría a apuntar al nuevo y
     * la cita acabaría diciendo que la atendió alguien que no estuvo. Reasignar
     * es cosa de antes de entrar a consulta, no de después.
     */
    const previo = apt.doctor ? String(apt.doctor) : '';
    const doctorYaCompletado = (apt.turns || []).some(
      (t) =>
        t.kind === 'doctor' &&
        t.status === 'completado' &&
        String(t.user?._id || t.user || '') === previo
    );
    /**
     * El cliente solo envía los turnos PENDIENTES. Por eso, si el médico ya
     * terminó, que no venga en `pasos` NO significa que quieran borrarlo:
     * `asignarTurnos` conserva su turno completado. Este era el bloqueo que
     * impedía quitar únicamente a enfermería cuando el paciente rechazaba el
     * suero. La protección antigua sigue aplicando a citas sin un turno médico
     * completado que garantice qué profesional debe conservarse.
     */
    const cambiaDoctorAtendido = !doctorYaCompletado && !doctores.includes(previo);
    if (previo && consultationDone(apt) && cambiaDoctorAtendido) {
      return res.status(400).json({ message: DOCTOR_LOCKED_MESSAGE });
    }

    // Quien atiende tiene que ser de la sucursal de la cita (ver
    // `validarPersonalDeLaSede`, que comparte con el alta de la cita).
    const errorPersonal = await validarPersonalDeLaSede(
      pasos.map((p) => p.user),
      apt.clinic
    );
    if (errorPersonal) return res.status(400).json({ message: errorPersonal });

    const anteriores = doctoresPendientes(apt);
    const wasAttended = apt.status === 'asistida' || apt.status === 'completada';

    /**
     * EL SERVICIO DE LA CITA, corregido en el mismo gesto de recibir al paciente.
     *
     * Es cuando se sabe a qué viene de verdad: media agenda se cierra por
     * teléfono con un «viene mañana, ya veremos a qué». Antes había que salir de
     * la asignación y entrar por «Cambiar servicio y valor», dos pantallas para
     * escribir una palabra.
     *
     * Solo si viene en la petición: quien asigne desde una pantalla vieja no
     * puede borrarle el servicio a la cita por no mandarlo. Va por la misma
     * puerta que el resto (`resolverServicioAgenda`) y ANTES del suero, para que
     * un servicio nuevo con suero de serie se siembre en la ficha aquí mismo.
     */
    /**
     * EL MOTIVO DE LA CITA, en el mismo gesto (oct-2026): la pantalla de asignar
     * lo exige y lo deja corregir. Solo si viene: una pantalla vieja que no lo
     * manda no puede borrarlo.
     */
    if (typeof req.body.reason === 'string' && req.body.reason.trim()) {
      apt.reason = req.body.reason.trim();
    }

    if (req.body.serviceItem !== undefined) {
      const svc = await resolverServicioAgenda(req.body.serviceItem);
      apt.serviceItem = svc?._id || null;
      // `serviceName` es el snapshot que leen la lista, los reportes y el
      // recordatorio de WhatsApp sin populate: los dos se cambian juntos.
      apt.serviceName = svc?.name || '';
    }

    /**
     * QUIÉN ATIENDE CADA SERVICIO (dic-2026, ver utils/serviceAttendants.js).
     *
     * La pantalla manda, por cada servicio de la visita, su doctor (o varios) o
     * «enfermería». Los turnos de doctor salen de ahí: el doctor de un servicio
     * que no venga en la cola se añade, y un doctor de la cola que no atiende
     * ningún servicio se rechaza (no habría a qué atribuirle la atención).
     *
     * Sin la lista (odontología que se asigna sola, pantallas viejas) y con UN
     * solo doctor, todos los servicios son de él. Con varios doctores y sin lista
     * no se adivina: se pide.
     */
    {
      const SA = require('../utils/serviceAttendants');
      const servicios = SA.serviciosDeLaVisita(apt);
      let lista = null;
      if (Array.isArray(req.body.serviceAttendants) && req.role !== 'odontologia' && req.role !== 'odontologia_neurofocal') {
        lista = SA.normalizarAtendientes(req.body.serviceAttendants);
      } else if (doctores.length === 1 && servicios.length) {
        lista = servicios.map((s) => ({ serviceItem: s.id, kind: 'doctor', doctors: [String(doctores[0])] }));
        // Lo que ya atendía otro doctor que cerró su turno se conserva.
        const cerrados = SA.doctoresCompletados(apt);
        for (const previo of SA.normalizarAtendientes(apt.serviceAttendants || [])) {
          const enLista = lista.find((a) => a.serviceItem === previo.serviceItem);
          const suyos = previo.doctors.filter((d) => cerrados.has(d));
          if (enLista && suyos.length) enLista.doctors = [...new Set([...suyos, ...enLista.doctors])];
        }
      } else if (doctores.length > 1 && servicios.length) {
        return res.status(400).json({ message: 'Indica qué servicio atiende cada doctor' });
      }
      if (lista) {
        const error = SA.validarAtendientes(apt, servicios, lista);
        if (error) return res.status(400).json({ message: error });
        const cerrados = SA.doctoresCompletados(apt);
        const deServicios = SA.doctoresDeAtendientes(lista);
        if (servicios.length) {
          const sobran = doctores.filter((d) => !deServicios.includes(String(d)));
          if (sobran.length) {
            return res.status(400).json({
              message: 'Cada doctor de la cola tiene que atender al menos un servicio de la cita',
            });
          }
        }
        // El doctor de un servicio que no estaba en la cola entra al final de ella.
        const faltan = deServicios.filter((d) => !doctores.map(String).includes(d) && !cerrados.has(d));
        if (faltan.length) {
          const errorFaltan = await validarPersonalDeLaSede(faltan, apt.clinic);
          if (errorFaltan) return res.status(400).json({ message: errorFaltan });
          pasos = [...pasos, ...faltan.map((user) => ({ kind: 'doctor', user }))];
        }
        SA.fijarAtendientes(apt, servicios, lista, { por: req.user._id });
      } else {
        SA.podarAtendientes(apt);
      }
    }

    /**
     * QUÉ SUEROS TENÍA ESCRITOS LA CITA ANTES DE TOCARLA.
     *
     * `asignarTurnos` rehace la cola entera, así que después ya no hay forma de
     * saber qué había. Se guarda aquí para poder limpiar de la ficha los que se
     * queden sin dueño: quitar el suero de un paso —o el paso entero— dejaba su
     * receta huérfana en la historia del paciente, y enfermería la veía como
     * algo pendiente de ponerle.
     */
    const suerosAntes = (apt.turns || [])
      .filter((t) => t.kind === 'enfermeria')
      .flatMap(seguimientosDeSueroDelTurno)
      .map(String);
    /**
     * Los que la pantalla marcó como CORREGIDOS (ver `serumTocado`): el
     * principal de cada paso y cada uno de sus adicionales.
     */
    const suerosTocados = new Set(
      pasos
        .filter((x) => x.kind === 'enfermeria')
        .flatMap((x) => [x, ...(x.extraSerums || [])])
        .filter((x) => x.serumTocado && x.serumFollowUp)
        .map((x) => String(x.serumFollowUp))
    );

    const { cashierWarehouse, assignWarehouse } = require('../services/applicationWarehouse');
    if (pasos.some((p) => p.kind === 'enfermeria')) {
      const consumption = await cashierWarehouse(req, { required: pasos.some((p) => p.kind === 'enfermeria' && (p.serum || p.serumFollowUp || p.extraSerums?.length)) });
      assignWarehouse(apt, consumption, req.user._id);
    }

    /**
     * UN SUERO NO SE ASIGNA A DOS CITAS DEL MISMO DÍA (ver `otrasCitasConSuero`). Solo se
     * mira lo que se escoge AHORA de la ficha: reabrir una cita que ya lo tenía no se bloquea,
     * y uno corregido en el mismo gesto se guarda aparte.
     */
    {
      const { otrasCitasConSuero, nombreDeLaCita } = require('../utils/sueroDeCita');
      const escogidos = pasos
        .filter((x) => x.kind === 'enfermeria')
        .flatMap((x) => [x, ...(x.extraSerums || [])])
        .map((x) => String(x.serumFollowUp || ''))
        .filter((x) => x && !suerosAntes.includes(x) && !suerosTocados.has(x) && x !== String(apt.autoSerumFollowUp || ''));
      const otra = (await otrasCitasConSuero(apt, escogidos)).find((c) => c.mismoDia);
      if (otra) {
        return res.status(409).json({
          code: 'SUERO_DE_OTRA_CITA',
          message: `Ese suero ya está asignado hoy a ${nombreDeLaCita(otra)}. Si son dos sueros, ` +
            'crea uno nuevo para esta cita; si es el mismo, quítalo primero de la otra.',
        });
      }
    }

    asignarTurnos(apt, { pasos, por: req.user._id });

    /**
     * EL SUERO SE DECIDE AQUÍ TAMBIÉN, NO SOLO EN EL RELEVO (sep-2026).
     *
     * GUARDAR LA ASIGNACIÓN LIBERABA LA CITA SIEMPRE: `serumStatus = null` a
     * secas. Bastaba con que el paso de enfermería se añadiera DESPUÉS de que
     * los doctores ya habían cerrado —el flujo normal de la tarde, cuando
     * recepción manda al paciente a que le pongan el suero— para que la
     * retención no se evaluara NUNCA: la retención vive en el relevo
     * doctor→enfermería al cerrar el turno, y aquí no hubo relevo, hubo
     * asignación tardía. Así se le apareció la cita a la enfermera sin que
     * nadie hubiera escogido suero (Pilar Yumbla González, 18-sep), y el
     * modal ni siquiera ofrecía «Asignar suero / Suero pendiente» porque la
     * cita nunca llegó a estar retenida.
     *
     * Ahora se evalúa con la cola YA reescrita: si el turno VIGENTE es de
     * enfermería y su paso no lleva suero escrito, la cita queda retenida
     * ('por_asignar') con sus opciones en la agenda. Solo sale a la bandeja
     * cuando el suero va decidido en el paso. Un 'aplazado' no se pisa: si
     * mostrador lo marcó «suero pendiente» y vuelve a guardar sin escoger
     * nada, sigue pendiente en vez de voltear a «falta asignar».
     */
    const { leFaltaElSueroDeEnfermeria } = require('../utils/sueroDeCita');
    const faltaSueroDelPaso = await leFaltaElSueroDeEnfermeria(apt).catch(() => false);
    if (faltaSueroDelPaso) {
      if (apt.serumStatus !== 'aplazado') apt.serumStatus = 'por_asignar';
    } else {
      apt.serumStatus = null;
    }

    // El valor de la cita se anota AQUÍ, en el mismo gesto de recibir al
    // paciente: este modal es lo que sustituyó al antiguo "marcar asistió", y es
    // el momento en que recepción tiene delante a quien va a pagar. Solo lo
    // guarda si el rol puede (admin/cajero) — ver `aplicarValorDeCita`.
    aplicarValorDeCita(apt, req.body, req);

    /**
     * Asignar da la cita por ASISTIDA, pero SOLO si es de hoy.
     *
     * Se hace porque el paso de "marcar asistió" desapareció del flujo normal:
     * si recepción está repartiendo la atención, el paciente está delante y la
     * cita tiene que reflejarlo sin un clic más.
     *
     * Pero eso vale para el paciente que YA llegó. Dejar preparado el doctor de
     * una cita de mañana no puede darla por atendida hoy: esa cita sigue
     * pendiente, y si el paciente no aparece, `autoNoShow` la marcará ausente
     * como cualquier otra cuando termine su día.
     */
    const esDeHoy = !isFutureLocalDate(apt.date);
    /**
     * 'no_asistio' TAMBIÉN se corrige. Puede venir del barrido de fin de día o
     * del botón del mostrador; si ahora se está asignando al doctor es porque el
     * paciente está delante, así que la marca anterior estaba equivocada y lo
     * que manda es lo último. Sin esto la cita se atendía —el doctor la
     * recibía igual, su bandeja va por turnos y no por estado— pero quedaba
     * registrada como que el paciente no vino, y así entraba en los reportes.
     *
     * Vale igual para la marca a mano ("No asistió" del mostrador): si luego se
     * asigna al doctor, el paciente llegó y lo que manda es lo último.
     *
     * 'cancelada' NO se toca: esa la canceló una persona a propósito.
     */
    const estabaAusente = apt.status === 'no_asistio';
    if (
      // Con la cola VACÍA no se toca el estado: eso no es recibir a nadie, es
      // quitar a quien estuviera asignado. Quién viene y quién le atiende siguen
      // siendo dos preguntas distintas —para la primera está `markAttended`, el
      // botón «Asistió»— y guardar sin nadie no puede contestar las dos.
      pasos.length &&
      esDeHoy &&
      (apt.status === 'pendiente' || apt.status === 'confirmada' || estabaAusente)
    ) {
      apt.status = 'asistida';
      // Repartir la atención ES recibir al paciente: queda sellada su hora de
      // llegada, igual que si se hubiera pulsado «Asistió». Solo la primera vez
      // (reabrir este modal para añadir un doctor no la corre).
      registrarLlegada(apt);
    }
    /**
     * LA ATENCIÓN QUEDA ASIGNADA (sep-2026): desde aquí la cita sale en la
     * agenda del doctor, también si es de otro día. Antes de este gesto, el
     * doctor escogido al agendar no la ve (ver `filtroCitasDelDoctor`).
     */
    if (pasos.length && !apt.attentionAssignedAt) apt.attentionAssignedAt = new Date();
    await appointmentAdvances.saveAppointment(apt, req);
    // Si la atención está PREPAGADA, la cita aparta aquí su sesión (también si es de
    // otro día); cuenta como usada —«Sesión 2 de 5»— cuando la cita quede atendida.
    const sesionesUsadas = wasAttended ? [] : await usarSesionesPrepagadas(apt, req.user._id, req);

    /**
     * EL AVISO DE QUIEN YA NO LE TOCA, SE APAGA (sep-2026).
     *
     * Reasignar la cola —cambiar el doctor, quitarlo, meter enfermería delante—
     * dejaba sonando en Mongo el aviso «Cita asignada» de quien había sido
     * avisado y ya no tiene turno pendiente: una tarea que ya no existe. El
     * filtro de lectura lo escondía, pero nunca se borraba. Aquí se les borra
     * DE VERDAD, antes de notificar a quien le toca ahora.
     */
    {
      const quedan = doctoresPendientes(apt);
      const fuera = anteriores.filter((id) => !quedan.includes(id));
      for (const id of fuera) {
        await require('../utils/appointmentNotice').apagarAvisoDeCitaPara(apt._id, id);
      }
    }

    /**
     * EL SUERO INDICADO AQUÍ SE ESCRIBE EN LA FICHA.
     *
     * El nombre del paso es un rótulo: escribir «suero ala 20 ml» en él no le
     * deja a enfermería nada que aplicar, porque lo que se aplica es una línea
     * de receta con `isSerum`. Mostrador escoge las ampollas del catálogo en el
     * mismo modal y aquí se escriben, tal cual las receta un médico —con su
     * «Administrar» y su descuento de inventario—.
     *
     * En su propio try: la asignación ya está guardada y es lo que el paciente
     * está esperando en el mostrador; que falle el añadido a la ficha no puede
     * tirarla. La marca `serumFollowUp` hace que el siguiente guardado lo
     * reintente sin duplicar lo ya escrito.
     */
    let suerosSembrados = [];
    let suerosAvisos = [];
    try {
      /**
       * El de serie del SERVICIO, si la cita todavía no lo tiene. Cubre a las
       * agendadas antes de que esto existiera —un «Detox Plus» de la semana
       * pasada— y a las que se agendaron sin servicio y se lo pusieron después.
       * `autoSerumFollowUp` es lo que impide que se escriba dos veces.
       */
      if (apt.serviceItem) {
        const AppointmentServiceItem = require('../models/AppointmentServiceItem');
        const svc = await AppointmentServiceItem.findById(apt.serviceItem).lean();
        const { sueroterapiaDeLaCita, sembrarSueroEnFicha, faltaElSueroDelServicio } = require('../utils/sueroDeCita');
        // La MISMA pregunta que las otras dos puertas: no basta con «¿hay marca?»,
        // porque en este modal también se corrige el servicio de la cita y el
        // suero que hay escrito puede ser el del servicio anterior.
        const lineas = faltaElSueroDelServicio(apt, svc) ? sueroterapiaDeLaCita(svc) : [];
        if (lineas.length) {
          const fu = await sembrarSueroEnFicha({
            clinicId: apt.clinic,
            patientId: apt.patient,
            user: req.user,
            role: req.role,
            lineas,
            motivo: `Suero del servicio (${svc.name})`,
          });
          if (fu) {
            apt.autoSerumFollowUp = fu._id;
            apt.autoSerumServiceItem = svc._id;
            suerosSembrados.push(...lineas.map((l) => l.name));
          }
        }
      }

      const r = await sembrarSuerosDeLosTurnos(apt, req, { tocados: suerosTocados });
      suerosSembrados.push(...r.sembrados, ...r.corregidos);
      suerosAvisos.push(...r.avisos);
      // Y los que se quedaron sin dueño se van de la ficha.
      suerosAvisos.push(...(await limpiarSuerosHuerfanos(apt, suerosAntes)));
      // `isModified`: un turno puede quedar apuntando a la receta del primero de
      // su paso (varios enfermeros) sin que se haya escrito nada nuevo.
      if (suerosSembrados.length || r.corregidos.length || suerosAntes.length || apt.isModified()) {
        await appointmentAdvances.saveAppointment(apt, req);
        emitToClinic(apt.clinic, 'clinicalRecord:updated', { patient: apt.patient });
      }
    } catch (e) {
      console.warn('No se pudo escribir el suero de la asignación en la ficha:', e.message);
    }

    if (apt.referral) {
      try {
        const Referral = require('../models/Referral');
        await Referral.findOneAndUpdate(
          { _id: apt.referral, clinic: apt.clinic },
          { status: 'atendida' }
        );
      } catch (_) {}
    }

    const populated = await Appointment.findById(apt._id)
      .populate('patient', POPULATE_PATIENT)
      .populate('doctor', POPULATE_DOCTOR)
      .populate('turns.user', POPULATE_DOCTOR)
      .populate('serviceItem', POPULATE_SERVICE_ITEM)
      .populate('services.product', 'name code salePrice category');

    // La observación se guarda DESPUÉS de que la asignación esté hecha y en su
    // propio try: que falle una nota no puede tirar la asignación, que es lo que
    // el paciente está esperando en el mostrador.
    if (observacion) {
      try {
        const PatientObservation = require('../models/PatientObservation');
        await PatientObservation.create({
          clinic: apt.clinic,
          patient: apt.patient,
          text: observacion,
          createdBy: req.user._id,
        });
      } catch (e) {
        console.warn('[citas] no se pudo guardar la observación del paciente:', e.message);
      }
    }

    emitToClinic(apt.clinic, 'appointment:updated', populated);
    await notificarAsignacion(req, populated, { doctores, enfermeria, anteriores });

    /**
     * La automatización de "cita asistida", solo la primera vez Y solo si la
     * cita quedó de verdad asistida. Antes bastaba con asignar para dispararla,
     * así que dejar preparado el doctor de una cita de la semana que viene —o
     * quitarle el doctor a una cualquiera— anunciaba una asistencia que no había
     * ocurrido.
     */
    const quedaAsistida = populated.status === 'asistida' || populated.status === 'completada';
    if (!wasAttended && quedaAsistida) {
      emitDomainEvent(DOMAIN_EVENTS.APPOINTMENT_ATTENDED, appointmentEventPayload(populated));
    }
    // `autoSerum` lo lee la pantalla para decir que el suero ya quedó escrito en
    // los seguimientos. Va aparte del documento: no es un campo de la cita.
    res.json(
      suerosSembrados.length || suerosAvisos.length || sesionesUsadas.length
        ? {
            ...populated.toObject(),
            ...(suerosSembrados.length || suerosAvisos.length
              ? { autoSerum: { items: suerosSembrados, avisos: suerosAvisos } }
              : {}),
            ...(sesionesUsadas.length ? { sesionesUsadas } : {}),
          }
        : populated
    );
  } catch (error) {
    res.status(error.status || 500).json({ message: error.status ? error.message : 'Error al asignar la atención', error: error.message });
  }
};

/**
 * Avisa a quien acaba de recibir la cita: socket para las pestañas abiertas y
 * notificación push para el móvil (que es donde está el profesional cuando
 * recepción asigna).
 *
 * En enfermería hay DOS casos y se distinguen por el dueño del turno: si
 * recepción nombró a alguien, el aviso va solo a esa persona; si el turno quedó
 * abierto, va al rol entero y la toma el primero que pueda.
 */
async function notificarAsignacion(req, apt, { doctores, enfermeria, anteriores = [] }) {
  /** Id que puede venir poblado (socket) o en crudo (ObjectId). */
  const idDeTurno = (v) => (v && typeof v === 'object' && v._id ? String(v._id) : v ? String(v) : null);
  /**
   * La sucursal es la DE LA CITA, no la activa de quien asigna. Caja agenda y
   * asigna para otra sede desde su mostrador: con `req.clinicId` el turno de
   * enfermería salía a la bandeja —y al móvil— de los enfermeros de la sucursal
   * equivocada, y en la que de verdad atiende no se enteraba nadie.
   */
  const clinicId = apt.clinic;
  const { pacienteDeCita, servicioDeCita, cuerpoDeAviso, urlDeAtencion, urlDeAgenda } = require('../utils/appointmentNotice');
  const paciente = await pacienteDeCita(apt);
  const cuerpo = cuerpoDeAviso({
    paciente,
    servicio: servicioDeCita(apt),
    hora: apt.startTime,
  });

  /**
   * Solo se avisa a QUIEN LE TOCA AHORA. Si se asignan tres doctores en fila,
   * los otros dos no se enteran hasta que el de delante guarde su seguimiento
   * (ese aviso lo manda clinicalRecordController al cerrar el turno). Avisarlos
   * a la vez llenaría tres consultorios esperando al mismo paciente.
   */
  const enTurno = doctorEnTurno(apt);
  // El turno de enfermería tampoco sale a la bandeja mientras haya un doctor
  // por delante: la cola es la misma para todos. Ni cuando la cita quedó
  // RETENIDA por el suero: entonces no hay relevo que avisar — a enfermería
  // no le llega nada hasta que mostrador escoga el suero (sep-2026).
  const leTocaEnfermeria = enfermeria && !enTurno && turnoVigenteEsEnfermeria(apt) && !apt.serumStatus;
  // Nombrado, o abierto a todos. `null` = a todos.
  const enfermeroNombrado = leTocaEnfermeria ? enfermeroEnTurno(apt) : null;
  /**
   * TURNOS PARALELOS (sep-2026): los demás enfermeros NOMBRADOS con turno
   * pendiente también se enteran, aunque la pelota esté en otra parte — la
   * clínica pidió que varios atiendan al mismo paciente a la vez, y su bandeja
   * ya les muestra la cita.
   */
  const otrosNombrados = [
    ...new Set(
      (apt.turns || [])
        .filter((t) => t.kind === 'enfermeria' && t.status === 'pendiente' && t.user)
        .map((t) => idDeTurno(t.user))
    ),
  ].filter((id) => id !== enfermeroNombrado);

  if (enTurno) emitToUser(enTurno, 'appointment:assigned', apt);
  // Quien deja de tenerla —o quien sigue en la cola— también se entera, para que
  // su lista quede al día sin anunciarle nada.
  for (const id of [...new Set([...anteriores, ...doctores])]) {
    if (id !== enTurno) emitToUser(id, 'appointment:updated', apt);
  }
    if (leTocaEnfermeria) {
      if (enfermeroNombrado) emitToUser(enfermeroNombrado, 'appointment:assigned', apt);
      else emitToRole(clinicId, 'enfermero', 'appointment:assigned', apt);
    }
    // Y los paralelos, siempre.
    if (leTocaEnfermeria) {
      for (const id of otrosNombrados) emitToUser(id, 'appointment:assigned', apt);
    }

    try {
      const { notificarUsuarios: pushUsuarios, notificarRol: pushRol } = require('../utils/pushNotifications');
      const { laCitaMereceAviso, apagarAvisoDeCitaPara } = require('../utils/appointmentNotice');
      if (enTurno) {
        /**
         * UN SOLO AVISO VIVO POR CITA Y PERSONA (sep-2026).
         *
         * Cada asignación creaba otra notificación para el mismo doctor —
         * recepción asigna, el odontólogo le da «Atender» (que vuelve a pasar
         * por aquí), se reabre el modal y se guarda otra vez— y la campana
         * amanecía con la MISMA cita repetida cuatro veces. El aviso es una
         * tarea: el nuevo REEMPLAZA al que ya tenía.
         */
        await apagarAvisoDeCitaPara(apt._id, enTurno);
        await pushUsuarios([enTurno], {
          clinicId,
          type: 'appointment_assigned',
          title: 'Cita asignada',
          body: cuerpo,
          url: urlDeAtencion(apt.patient, apt._id),
          // DE QUÉ CITA HABLA: es el sello que permite apagar el aviso en
          // cuanto ese doctor atiende (ver filtroDeAvisosVivos en
          // notificationController) y que no quede sonando para siempre.
          meta: { appointment: apt._id },
        });
      }
      // Cita de días pasados: el trabajo ya está en la bandeja de la agenda.
      // Avisar otra vez por el móvil llenaba la campana de citas vencidas.
      if (leTocaEnfermeria && laCitaMereceAviso(apt)) {
        const aviso = {
          type: 'appointment_nursing',
          title: 'Cita para enfermería',
          body: cuerpo,
          // A la agenda, con la cita abierta: el enfermero ve la cita nueva y
          // la reclama desde su bandeja (oct-2026, ver urlDeAgenda).
          url: urlDeAgenda(apt._id),
          /**
           * DE QUÉ CITA HABLA el aviso: es lo que permite apagarlo en el momento
           * en que un enfermero la reclama (ver nurseClaim), para que la campana
           * no siga sonando por una cita que ya tiene quien la atienda.
           */
          meta: { appointment: apt._id },
        };
        if (enfermeroNombrado) {
          await apagarAvisoDeCitaPara(apt._id, enfermeroNombrado);
          await pushUsuarios([enfermeroNombrado], { clinicId, ...aviso });
        } else {
          await pushRol(clinicId, 'enfermero', aviso);
        }
      }
    } catch (err) {
      // Que falle un aviso NUNCA puede tumbar la asignación: la cita ya está
      // asignada y el profesional la ve igual al entrar a su agenda.
      console.warn('[citas] no se pudo notificar la asignación:', err.message);
    }
  }

/**
 * Marca no asistencia.
 */
exports.markNoShow = async (req, res) => {
  try {
    if (!puedeCambiarEstado(req, 'no_asistio')) return rechazarCambioEstado(res);
    const apt = await Appointment.findOne({ _id: req.params.id, ...filtroSucursalCita(req) });
    if (!apt) return res.status(404).json({ message: 'Cita no encontrada' });
    // Idempotente: un doble clic no debe re-emitir el evento (y con él, otro
    // mensaje de la automatización de no-show).
    if (apt.status === 'no_asistio') return res.json(apt);
    apt.status = 'no_asistio';
    await apt.save();
    // Nadie va a atenderla: su aviso de enfermería se apaga (era uno de los
    // que quedaban sonando para siempre en la campana).
    await require('../utils/appointmentNotice').apagarAvisosDeCita(apt._id);
    emitToClinic(apt.clinic, 'appointment:updated', apt);
    // Sin este evento, el botón "No asistió" jamás disparaba los workflows de
    // no-show (solo el job nocturno de citas vencidas lo hacía).
    emitDomainEvent(DOMAIN_EVENTS.APPOINTMENT_NO_SHOW, appointmentEventPayload(apt));
    res.json(apt);
  } catch (error) {
    res.status(500).json({ message: 'Error al marcar no asistencia' });
  }
};

/**
 * Confirma una cita (paciente confirmó asistencia).
 */
exports.markConfirmed = async (req, res) => {
  try {
    if (!puedeCambiarEstado(req, 'confirmada')) return rechazarCambioEstado(res);
    const apt = await Appointment.findOne({ _id: req.params.id, ...filtroSucursalCita(req) });
    if (!apt) return res.status(404).json({ message: 'Cita no encontrada' });
    // Idempotente: confirmar dos veces no re-dispara la automatización.
    if (apt.status === 'confirmada') return res.json(apt);
    apt.status = 'confirmada';
    await apt.save();
    emitToClinic(apt.clinic, 'appointment:updated', apt);
    emitDomainEvent(DOMAIN_EVENTS.APPOINTMENT_CONFIRMED, appointmentEventPayload(apt));
    res.json(apt);
  } catch (error) {
    res.status(500).json({ message: 'Error al confirmar cita' });
  }
};

/** Avanza los tratamientos del paciente al completar una cita de enfermería. */
const advanceTreatmentsForAppointment = async (clinicId, apt) => {
  try {
    const Treatment = require('../models/Treatment');
    const configured = new Set((await require('../models/Product').find({ _id: { $in: (apt.services || []).map((s) => s.product) }, 'applicationConfig.mode': 'application' }).select('_id').lean()).map((p) => String(p._id)));
    const services = (apt.services || []).map((s) => String(s.product)).filter((pid) => !configured.has(pid));
    if (!services.length || !apt.patient) return;
    const treatments = await Treatment.find({
      clinic: clinicId,
      patient: apt.patient,
      status: { $in: ['activo', 'abandonado'] },
    });
    for (const t of treatments) {
      let changed = false;
      for (const svcId of services) {
        const idx = t.items.findIndex(
          (it) => String(it.product) === svcId && (it.completed || 0) < it.quantity
        );
        if (idx >= 0) {
          t.items[idx].completed += 1;
          t.items[idx].completionRefs.push({ type: 'appointment', ref: apt._id, date: new Date() });
          changed = true;
        }
      }
      if (changed) {
        t.lastActivityAt = new Date();
        if (t.status === 'abandonado') { t.status = 'activo'; t.abandonedAt = undefined; }
        if (t.progress >= 100) t.status = 'completado';
        await t.save();
      }
    }
  } catch (e) {
    console.warn('No se pudo actualizar tratamientos (enfermería):', e.message);
  }
};

/**
 * Enfermero/a RECLAMA una cita de servicios de enfermería (p.ej. sueroterapia).
 * Cualquier enfermero puede reclamarla mientras `attendedByNurse` esté vacío.
 * Al reclamarla queda asignada a ese enfermero y desaparece para los demás; la
 * cita sigue en 'asistida' (en atención) hasta que el enfermero la finalice.
 */
exports.nurseClaim = async (req, res) => {
  try {
    const previa = await Appointment.findOne({ _id: req.params.id, ...filtroSucursalCita(req) })
      .select('clinic currentTurnKind currentTurnUser turns attendedByNurse serumStatus')
      .lean();
    if (!previa) return res.status(404).json({ message: 'Cita no encontrada' });

    const conTurnos = (previa.turns || []).length > 0;

    /**
     * RETENIDA POR EL SUERO, NO SE TOMA (sep-2026).
     *
     * La agenda del enfermero ya no la enseña (ver `filtroCitasDeEnfermeria`),
     * pero una pestaña abierta desde antes —o el aviso que recibió cuando la
     * asignación era libre— podría mandarla igual. Reclamarla pondría al
     * paciente en manos de enfermería con el suero todavía sin decidir: es
     * exactamente lo que la retención viene a impedir.
     */
    if (previa.serumStatus) {
      return res.status(409).json({
        message: previa.serumStatus === 'aplazado'
          ? 'Esta cita quedó con suero pendiente: mostrador todavía no la liberó.'
          : 'Falta asignar el suero: mostrador tiene que escogerlo antes de que enfermería la tome.',
        code: 'SERUM_PENDING',
      });
    }

    /**
     * Solo si a enfermería LE TOCA. Con la cola ordenada, un turno de enfermería
     * puede estar detrás de un doctor; la bandeja ya no lo enseña, pero una
     * pantalla abierta desde antes sí podría mandarlo, y reclamarlo pondría la
     * cita en manos de enfermería con el paciente aún en consulta. La clínica
     * pidió (sep-2026) que la cita aparezca a los enfermeros recién cuando
     * mostrador asigna el suero — la cola manda, sin excepciones.
     */
    const miIdStr = String(req.user._id);
    const pasoVigente = turnoVigente(previa);
    const miTurnoPendiente = (previa.turns || []).find(
      (t) =>
        t.kind === 'enfermeria' &&
        t.status === 'pendiente' &&
        t.order === pasoVigente?.order &&
        String(t.user?._id || t.user || '') === miIdStr
    );
    if (conTurnos && previa.currentTurnKind !== 'enfermeria') {
      return res.status(409).json({
        message: 'Todavía le toca al doctor. La cita pasará a enfermería cuando él termine.',
        code: 'NOT_YOUR_TURN',
      });
    }

    // Y solo si el turno vigente es SUYO o está abierto, O el paso de enfermería
    // es COMPARTIDO y uno de los pendientes es suyo — varios enfermeros atienden
    // al mismo paciente a la vez, cada uno su parte.
    const dueño = previa.currentTurnUser ? String(previa.currentTurnUser) : null;
    if (conTurnos && !miTurnoPendiente && dueño && dueño !== miIdStr) {
      const quien = await require('../models/User').findById(dueño).select('name').lean();
      return res.status(409).json({
        message: `Este turno es de ${quien?.name || 'otro enfermero/a'}.`,
        code: 'ALREADY_CLAIMED',
      });
    }

    let apt;
    if (conTurnos) {
      /**
       * RECLAMO ATÓMICO, SOBRE EL TURNO. La cita sale a la bandeja de todos los
       * enfermeros a la vez, así que dos pueden pulsar "atender" en el mismo
       * segundo. Con leer-comprobar-guardar los dos verían el turno libre y el
       * segundo pisaría al primero: dos personas con el mismo paciente y un solo
       * registro. La condición viaja DENTRO del update (`'t.user': null`), así
       * que la gana uno solo.
       *
       * Va sobre el TURNO y no sobre la cita porque un detox lleva dos turnos de
       * enfermería seguidos: bloquear la cita entera dejaba fuera a la segunda.
       * Con turnos paralelos, el propio va PRIMERO: es el turno que le toca a él,
       * aunque el vigente sea de otro profesional.
       */
      const idTurno = (
        miTurnoPendiente ||
        previa.turns.find((t) => t.kind === 'enfermeria' && t.status === 'pendiente')
      )?._id;
      apt = await Appointment.findOneAndUpdate(
        {
          _id: req.params.id,
          clinic: previa.clinic,
          // Reclamar un turno PROPIO no exige que la cita esté en manos de
          // enfermería (puede estar con el doctor o con otra enfermera).
          ...(miTurnoPendiente ? {} : { currentTurnKind: 'enfermeria' }),
        },
        {
          $set: {
            'turns.$[t].user': req.user._id,
            'turns.$[t].startedAt': new Date(),
            // La cita se da por asistida al reclamarla: el paciente está delante.
            status: 'asistida',
          },
        },
        {
          new: true,
          arrayFilters: [
            {
              't._id': idTurno,
              't.status': 'pendiente',
              // Libre, o ya suyo (para que reintentar no falle). Va con `$in` y
              // NO con `$or`: Mongo rechaza un `$or` dentro de un filtro de
              // arreglo («Expected a single top-level field name»), y la
              // petición entera se caía con un 500.
              't.user': { $in: [null, req.user._id] },
            },
          ],
        }
      );
      // `modifiedCount` no sirve para saber si se ganó la carrera: con
      // arrayFilters que no casan, Mongo informa igual de una modificación. Se
      // comprueba contra el DOCUMENTO devuelto, que es la única verdad.
      const gano = (apt?.turns || []).some(
        (t) => String(t._id) === String(idTurno) && String(t.user) === String(req.user._id)
      );
      if (!gano) {
        const otra = await Appointment.findById(req.params.id).populate('turns.user', 'name').lean();
        const t = (otra?.turns || []).find((x) => String(x._id) === String(idTurno));
        return res.status(409).json({
          message: `Esta cita ya la está atendiendo ${t?.user?.name || 'otro enfermero/a'}.`,
          code: 'ALREADY_CLAIMED',
        });
      }
    } else {
      // CITAS VIEJAS, sin turnos: sigue mandando el campo de antes.
      apt = await Appointment.findOneAndUpdate(
        {
          _id: req.params.id,
          clinic: previa.clinic,
          $or: [{ attendedByNurse: null }, { attendedByNurse: req.user._id }],
        },
        { $set: { attendedByNurse: req.user._id, nurseClaimedAt: new Date(), status: 'asistida' } },
        { new: true }
      );
      if (!apt) {
        const existe = await Appointment.findOne({ _id: req.params.id, clinic: previa.clinic })
          .populate('attendedByNurse', 'name')
          .lean();
        return res.status(409).json({
          message: `Esta cita ya la está atendiendo ${existe?.attendedByNurse?.name || 'otro enfermero/a'}.`,
          code: 'ALREADY_CLAIMED',
        });
      }
    }

    // El espejo `attendedByNurse` lo pone `sincronizarEspejo` a partir del turno
    // que se acaba de reclamar: aquí ya no se escribe a mano.
    sincronizarEspejo(apt);
    // Reclamar el turno deja la cita en 'asistida' (el paciente está delante),
    // así que también sella su llegada — salvo que mostrador ya la hubiera
    // sellado antes, que es lo normal.
    registrarLlegada(apt);
    if (!apt.consultationStartedAt) apt.consultationStartedAt = new Date();
    await apt.save();

    const populated = await Appointment.findById(apt._id)
      .populate('patient', POPULATE_PATIENT)
      .populate('doctor', POPULATE_DOCTOR)
      .populate('attendedByNurse', POPULATE_DOCTOR)
      .populate('turns.user', POPULATE_DOCTOR)
      .populate('serviceItem', POPULATE_SERVICE_ITEM)
      .populate('services.product', 'name code salePrice category nursingService');
    emitToClinic(apt.clinic, 'appointment:updated', populated);
    // A los demás enfermeros les desaparece de la bandeja en el momento, sin
    // recargar: es lo que evita que dos vayan a por el mismo paciente.
    emitToRole(apt.clinic, 'enfermero', 'appointment:claimed', populated);
    /**
     * EL AVISO SE APAGA CUANDO YA HAY QUIEN ATIENDE.
     *
     * La campana de enfermería seguía cantando «Cita para enfermería» por una
     * cita que otro compañero ya estaba atendiendo — y el aviso, que era una
     * tarea pendiente, ya no lo era. Se quitan TODAS las notificaciones de esa
     * cita (la de todos los enfermeros a quienes salió): el paciente ya está
     * en manos de alguien y no hay nada más que avisar.
     */
    await require('../utils/appointmentNotice').apagarAvisosDeCita(apt._id);
    res.json(populated);
  } catch (error) {
    res.status(500).json({ message: 'Error al reclamar la cita', error: error.message });
  }
};

/**
 * Enfermero/a FINALIZA la cita que reclamó: pasa a 'completada' y registra
 * automáticamente en el seguimiento del paciente que se aplicó el servicio,
 * con el enfermero y los signos vitales (sin que el enfermero llene el formulario).
 */
exports.nurseComplete = async (req, res) => {
  try {
    const apt = await Appointment.findOne({ _id: req.params.id, ...filtroSucursalCita(req) });
    if (!apt) return res.status(404).json({ message: 'Cita no encontrada' });
    const isAdmin = req.user.isSuperAdmin || ['admin', 'administrador'].includes(req.role);
    /**
     * El permiso lo da EL TURNO PROPIO, no el espejo `attendedByNurse`.
     *
     * Ese espejo apunta a la última enfermera que atendió y nunca se suelta: con
     * un detox de dos turnos, la segunda se encontraba un 403 al terminar lo que
     * acababa de hacer ella misma.
     */
    const miTurno = (apt.turns || []).find(
      (t) => t.kind === 'enfermeria' && t.status === 'pendiente'
        && t.order === turnoVigente(apt)?.order && String(t.user) === String(req.user._id)
    );
    const conTurnos = (apt.turns || []).length > 0;
    if (conTurnos && !miTurno && !isAdmin) {
      return res.status(403).json({
        message: apt.currentTurnKind === 'enfermeria'
          ? 'Primero reclama el turno para poder finalizarlo.'
          : 'Este turno no es tuyo.',
        code: 'NOT_YOUR_TURN',
      });
    }
    if (!conTurnos && !apt.attendedByNurse) {
      return res.status(400).json({ message: 'Primero reclama la cita para poder finalizarla.' });
    }
    if (!conTurnos && String(apt.attendedByNurse) !== String(req.user._id) && !isAdmin) {
      return res.status(403).json({ message: 'Solo el enfermero/a que reclamó la cita puede finalizarla.' });
    }
    const bloqueo = await require('../utils/nursingSerumCompletion').bloqueoPorSuero(apt, {
      userId: req.user._id,
      todos: !!req.body?.terminarParaTodos,
      confirmado: req.body?.dejarSueroPendiente === true,
    });
    if (bloqueo && !bloqueo.confirmable) {
      return res.status(409).json({
        code: 'NURSING_SERUM_ACTION_REQUIRED',
        message: 'Antes de terminar, registra «Administrar» o «No se pudo aplicar» para cada suero de esta atención.',
        pendingSerums: bloqueo.pendingSerums,
      });
    }
    if (bloqueo) {
      // Un paso compartido: el suero le queda a quien sigue. Se pregunta, no se impide.
      const nombres = (await require('../models/User').find({ _id: { $in: bloqueo.companeros } }).select('name').lean())
        .map((u) => u.name);
      return res.status(409).json({
        code: 'NURSING_SERUM_LEFT_TO_PARTNER',
        message: `El suero todavía no está registrado. Si terminas tu parte, le queda pendiente a ${nombres.join(' y ') || 'tu compañero de atención'}.`,
        pendingSerums: bloqueo.pendingSerums,
      });
    }
    /**
     * Cierra EL TURNO de enfermería, no la cita entera.
     *
     * Enfermería puede ir por delante de un doctor (tomar los signos y pasarlo).
     * Darla por 'completada' aquí dejaba al doctor de detrás sin su paciente y
     * la consulta sin hacer. Solo se completa si no queda nadie pendiente.
     */
    const { completarTurno } = require('../utils/appointmentTurns');
    // El servicio de ESTE turno, leído antes de cerrarlo: es lo que hace que el
    // seguimiento automático diga «Detox» y no el genérico de siempre.
    const servicioDelTurno = miTurno?.serviceName || '';
    /**
     * Desde cuándo cuenta lo que aplicó. Se lee ANTES de cerrar el turno porque
     * `completarTurno` lo marca como completado. Con dos turnos de la misma
     * enfermera en la misma cita (un detox por la mañana y un suero por la
     * tarde), sin esta ventana el segundo parte repetiría el primero.
     */
    const inicioDelTurno = miTurno?.startedAt || apt.nurseClaimedAt || apt.consultationStartedAt || null;
    let { cerrado: turnoCerrado, siguiente, terminado } = completarTurno(apt, { userId: req.user._id });

    /**
     * TERMINAR LA ATENCIÓN COMPLETA (sep-2026): el paso de enfermería es
     * COMPARTIDO — varios enfermeros nombrados atienden al mismo paciente — y
     * no puede ser obligatorio que TODOS pulsen «Terminar»: si una se va o se
     * olvida, la cita se quedaba 'asistida' para siempre. Con
     * `terminarParaTodos`, quien cierra SU parte cierra también los pendientes
     * del mismo bloque. Los siguientes bloques conservan sus sueros pendientes.
     */
    if (req.body?.terminarParaTodos && conTurnos) {
      for (const t of apt.turns || []) {
        if (t.kind === 'enfermeria' && t.status === 'pendiente' && t.order === turnoCerrado?.order) {
          t.status = 'completado';
          t.completedAt = new Date();
        }
      }
      sincronizarEspejo(apt);
      siguiente = turnoVigente(apt);
      terminado = turnosTerminados(apt);
    }

    apt.nurseAttendedAt = new Date();
    if (!apt.consultationStartedAt) apt.consultationStartedAt = new Date();
    if (terminado || !(apt.turns || []).length) {
      apt.status = 'completada';
      apt.consultationEndedAt = new Date();
    }
    await apt.save();

    /**
     * Al siguiente le llega la cita ahora, en su pantalla y en su móvil. Tres
     * casos, y los tres se dan en un detox de dos turnos:
     *  · el siguiente tiene dueño (un doctor, o la enfermera nombrada) → a él;
     *  · el siguiente es un turno de enfermería ABIERTO → a todos los enfermeros;
     *  · no hay siguiente → no se avisa a nadie, la cita terminó.
     */
    if (siguiente) {
      const { pacienteDeCita, servicioDeCita, cuerpoDeAviso, urlDeAtencion, urlDeAgenda, laCitaMereceAviso } = require('../utils/appointmentNotice');
      // El nombre del paciente encabeza el aviso: «Enfermería terminó su parte»
      // a secas no dice a por quién hay que ir (ver utils/appointmentNotice).
      const paciente = await pacienteDeCita(apt);
      const servicio = servicioDeCita(apt, siguiente);
      const cuerpo = cuerpoDeAviso({
        paciente,
        servicio,
        hora: apt.startTime,
        motivo: servicio ? '' : 'Enfermería terminó su parte.',
      });
      if (siguiente.user) {
        emitToUser(siguiente.user, 'appointment:assigned', apt);
        const { notificarUsuarios } = require('../utils/pushNotifications');
        const { apagarAvisoDeCitaPara } = require('../utils/appointmentNotice');
        // El aviso de la cita es UNO: el «te toca atender» reemplaza al que ya
        // tenía de la asignación original (ver notificarAsignacion).
        await apagarAvisoDeCitaPara(apt._id, siguiente.user);
        await notificarUsuarios([siguiente.user], {
          clinicId: apt.clinic,
          type: 'appointment_assigned',
          title: 'Te toca atender',
          body: cuerpo,
          // El doctor abre por la ficha (antecedentes antes de explorar);
          // enfermería, en la agenda con la cita abierta (ver urlDeAgenda).
          url: siguiente.kind === 'enfermeria'
            ? urlDeAgenda(apt._id)
            : urlDeAtencion(apt.patient, apt._id, 'ficha'),
          // El sello de la cita: apaga el aviso en cuanto quien lo recibe
          // atiende (ver filtroDeAvisosVivos en notificationController).
          meta: { appointment: apt._id },
        }).catch(() => {});
      } else {
        // El socket SIEMPRE (refresca la agenda de todos); la campana solo si
        // la cita es de hoy en adelante: lo de días pasados ya está en la
        // bandeja de la agenda y avisar otra vez por el móvil es ruido.
        emitToRole(apt.clinic, 'enfermero', 'appointment:assigned', apt);
        if (laCitaMereceAviso(apt)) {
          const { notificarRol } = require('../utils/pushNotifications');
          await notificarRol(apt.clinic, 'enfermero', {
            type: 'appointment_nursing',
            title: 'Cita para enfermería',
            body: cuerpo,
            url: urlDeAgenda(apt._id),
            meta: { appointment: apt._id },
          }).catch(() => {});
        }
      }

      /**
       * EL PASO COMPARTIDO (sep-2026): los demás enfermeros NOMBRADOS del paso
       * también se enteran — la cita les aparece a todos a la vez, y aquí solo
       * se refresca su pantalla (la campana ya sonó con la asignación).
       */
      for (const t of apt.turns || []) {
        if (t.kind !== 'enfermeria' || t.status !== 'pendiente' || !t.user) continue;
        const idT = String(t.user?._id || t.user);
        if (String(siguiente.user?._id || siguiente.user) === idT) continue;
        emitToUser(idT, 'appointment:assigned', apt);
      }
    }
    // Si la cita quedó COMPLETADA, sus avisos de enfermería sobran: ya no
    // espera a nadie. (En los demás casos el reclamo ya los apagó.)
    if (apt.status === 'completada') {
      await require('../utils/appointmentNotice').apagarAvisosDeCita(apt._id);
    }

    await advanceTreatmentsForAppointment(apt.clinic, apt);

    // Auto-registro en el seguimiento del paciente (no lo llena el enfermero).
    try {
      const ClinicalRecord = require('../models/ClinicalRecord');
      /**
       * QUÉ SE APLICÓ, en este orden: lo del TURNO primero.
       *
       * Antes solo se miraba `apt.services`, el arreglo LEGADO del inventario,
       * que en las citas de hoy va casi siempre vacío: el resultado era que
       * todos los partes decían «Servicio de enfermería». Con dos enfermeras en
       * la misma cita eso son dos seguimientos idénticos, y ninguna forma de
       * saber cuál fue el detox y cuál el suero.
       */
      const serviceNames =
        servicioDelTurno ||
        apt.serviceName ||
        (apt.services || []).map((s) => s.name).filter(Boolean).join(', ') ||
        'Servicio de enfermería';
      // La historia clínica es UNA por paciente, venga la cita de la sede que
      // venga (ver la cabecera de models/ClinicalRecord). `clinic` solo se
      // escribe al abrirla, para dejar dicho dónde empezó.
      let record = await ClinicalRecord.findOne({ patient: apt.patient });
      if (!record) {
        record = await ClinicalRecord.create({ clinic: apt.clinic, patient: apt.patient, createdBy: req.user._id });
      }
      /**
       * LO QUE DE VERDAD SE APLICÓ.
       *
       * La aplicación vive dentro de la receta del doctor que la mandó, que es
       * otra tarjeta y casi siempre otro día: aquí solo quedaba «Servicio
       * aplicado por enfermería», que no dice ni el suero ni las ampollas. Se
       * copia lo que puso ESTA persona desde que empezó SU turno.
       */
      const { aplicacionesDelTurno, resumenAplicacion, fueAplicada } = require('../utils/nurseApplications');
      const aplicaciones = aplicacionesDelTurno(record, req.user._id, inicioDelTurno);
      // El detalle va DENTRO de las observaciones además de en `aplicaciones`:
      // los PDF y la hoja MSP leen texto, no el arreglo nuevo. Lo que no se pudo
      // poner va aparte: no puede salir bajo «Se aplicó».
      const detalle = aplicaciones.filter(fueAplicada).map(resumenAplicacion).filter(Boolean);
      const noPuesto = aplicaciones.filter((a) => !fueAplicada(a)).map(resumenAplicacion).filter(Boolean);
      /**
       * HIDROTERAPIA (sep-2026): si mostrador la marcó en este paso, el parte
       * deja dicho si se realizó — es el "tal y como el suero" que pidió la
       * clínica, y queda en la historia aunque nadie escriba nada.
       */
      const hidroPaso = require('../utils/appointmentTurns').hidroDelPaso(apt, miTurno);
      const hidroEsMia = hidroPaso?.realizada && String(hidroPaso.realizadaBy || '') === String(req.user._id);
      const quienLaHizo = hidroPaso?.realizada && !hidroEsMia && hidroPaso.realizadaBy
        ? (await require('../models/User').findById(hidroPaso.realizadaBy).select('name').lean())?.name
        : '';
      // «NO realizada» lo dice quien cierra el paso: antes, todavía la puede hacer el compañero.
      const sigueElPaso = (apt.turns || []).some((t) => t.kind === 'enfermeria' && t.status === 'pendiente' && t.order === miTurno?.order);
      const hidro = hidroPaso?.realizada
        ? ` Hidroterapia: realizada${quienLaHizo ? ` por ${quienLaHizo}` : ''}.`
        : hidroPaso && !sigueElPaso ? ' Hidroterapia: NO realizada.' : '';
      const vs = req.body.vitalSigns || {};
      record.followUps.push({
        fecha: new Date(),
        kind: 'enfermeria',
        createdByRole: req.role || '',
        motivoConsulta: `Aplicación de enfermería: ${serviceNames}`,
        aplicaciones,
        observaciones:
          req.body.note
          || (`${detalle.length
            ? `Se aplicó: ${detalle.join(' · ')}.`
            : noPuesto.length || hidroEsMia ? '' : 'Servicio aplicado por enfermería.'}${
            noPuesto.length ? `${detalle.length ? ' ' : ''}${noPuesto.join(' · ')}.` : ''}${hidro}`).trim(),
        vitalSigns: {
          // La hora de la toma la sella el sistema, no se digita.
          hora: nowHHMM(),
          temperature: vs.temperature ?? null,
          bloodPressure: vs.bloodPressure || '',
          heartRate: vs.heartRate ?? null,
          respiratoryRate: vs.respiratoryRate ?? null,
          oxygenSaturation: vs.oxygenSaturation ?? null,
          weight: vs.weight ?? null,
          height: vs.height ?? null,
          glucose: vs.glucose ?? null,
        },
        createdBy: req.user._id,
      });
      record.updatedBy = req.user._id;
      await record.save();
      /**
       * SELLAR el parte en el turno que lo generó.
       *
       * Enfermería lee la ficha por la puerta `by-appointment`, que SOLO devuelve
       * los seguimientos cuyo id está en `turns[].followUp` / `serumFollowUp` —
       * es lo que evita enseñarle partes de otras citas. Sin este sello, el parte
       * automático de «Terminar» quedaba huérfano: existía en la ficha, pero la
       * pestaña de seguimientos se mostraba vacía y el enfermero (o quien volviera
       * a entrar por la cita) no veía nada de lo registrado.
       */
      if (turnoCerrado && turnoCerrado.followUp == null) {
        turnoCerrado.followUp = record.followUps[record.followUps.length - 1]._id;
        await Appointment.updateOne(
          { _id: apt._id, 'turns._id': turnoCerrado._id },
          { $set: { 'turns.$.followUp': turnoCerrado.followUp } }
        ).catch((e) => {
          console.warn('No se pudo sellar el seguimiento en el turno:', e.message);
        });
      }
    } catch (e) {
      console.warn('No se pudo registrar el seguimiento automático de enfermería:', e.message);
    }

    const populated = await Appointment.findById(apt._id)
      .populate('patient', POPULATE_PATIENT)
      .populate('doctor', POPULATE_DOCTOR)
      .populate('attendedByNurse', POPULATE_DOCTOR)
      .populate('services.product', 'name code salePrice category nursingService');
    emitToClinic(apt.clinic, 'appointment:updated', populated);
    res.json(populated);
  } catch (error) {
    res.status(500).json({ message: 'Error al finalizar la cita', error: error.message });
  }
};
/**
 * EL EXCEL DE LA AGENDA — POST /api/appointments/export.xlsx
 *
 * Lo pide mostrador desde la propia agenda, y lo que baja es EXACTAMENTE lo que
 * tiene delante: la pantalla manda los ids de las citas que está enseñando.
 *
 * ¿Por qué los ids y no los filtros? Porque la agenda filtra en el NAVEGADOR
 * —sucursal, servicio, franja horaria y bandeja no llegan a viajar al
 * servidor—, así que rehacer aquí ese filtrado sería copiar una lógica que se
 * desincroniza a la primera pantalla que se toque, y entonces el Excel diría
 * algo distinto de lo que el usuario está viendo. Que coincida no es un detalle:
 * el archivo se manda por WhatsApp y se usa para cuadrar el día.
 *
 * VA POR POST porque un mes de agenda son cientos de ids y no caben en una URL.
 *
 * Y NO SE FÍA DE LA LISTA: los ids llegan del cliente, así que se filtran por el
 * alcance real de quien pide (`sucursalesAlcanzables`). Pedir el id de una cita de
 * una sede a la que no llegas no la trae.
 */
exports.exportAppointments = async (req, res) => {
  try {
    const mongoose = require('mongoose');
    const ids = Array.isArray(req.body?.ids) ? req.body.ids : [];
    const validos = ids.filter((id) => mongoose.Types.ObjectId.isValid(id));
    if (!validos.length) {
      return res.status(400).json({
        message: 'No hay ninguna cita que exportar con los filtros aplicados.',
      });
    }
    /**
     * Se DICE que son demasiadas en vez de recortar en silencio. Un Excel al que
     * le faltan citas sin avisar es peor que no tenerlo: se usa para cuadrar el
     * día y nadie va a contar las filas para descubrir que están a medias.
     */
    if (validos.length > MAX_CITAS_EXCEL) {
      return res.status(400).json({
        message:
          `Son ${validos.length} citas y el máximo por archivo son ${MAX_CITAS_EXCEL}. ` +
          'Acota el rango de fechas o afina los filtros.',
      });
    }

    const filtro = { _id: { $in: validos } };
    // El mismo alcance que la lista: el super admin exporta citas de todas las empresas.
    const visibles = sucursalesAlcanzables(req);
    if (visibles !== null) filtro.clinic = { $in: visibles };

    const citas = await Appointment.find(filtro)
      .populate('patient', 'firstName lastName')
      .populate('clinic', 'name nombreComercial')
      .populate('doctor', 'name')
      .populate('turns.user', 'name')
      .populate('serviceAttendants.doctors', 'name')
      .populate('serviceItem', 'name')
      //  es a QUIEN SE ACREDITA la cita y  quien la
      // escribió, cuando no son la misma persona (el call center trabaja en
      // pareja: una la cierra por teléfono y otra la teclea).
      .populate('createdBy', 'name')
      .sort({ date: 1, startTime: 1 });

    if (!citas.length) {
      return res.status(404).json({ message: 'No se encontraron esas citas.' });
    }

    const { construirLibroDeAgenda, soloEnfermeria } = require('../services/agendaWorkbook');
    // El título y los filtros los escribe la PANTALLA: es la única que sabe qué
    // está enseñando («8 de septiembre», «bandeja: en atención»). Se sanean por
    // longitud —van a una celda, no a una consulta— y se cae a algo genérico.
    const texto = (v, max) => String(v || '').replace(/[\r\n\t]+/g, ' ').trim().slice(0, max);
    /**
     * SIN ENFERMERÍA EN «QUIÉN ATIENDE». Con la opción puesta los turnos de
     * enfermería no se escriben en esa columna (el autofiltro de Excel lista
     * una entrada por cada COMBINACIÓN, y buscar las citas de un médico
     * obligaría a marcar diez casillas casi iguales) y las citas que NO pasó
     * ningún médico se van del archivo: el rótulo dice «solo los médicos», así
     * que una fila atendida solo por enfermería no puede estar.
     *
     * Se DEJA ESCRITO en la cabecera del archivo, y lo escribe el servidor —no
     * la pantalla—: quien reciba el Excel tiene que poder ver por qué no
     * aparece la enfermera que sí atendió.
     */
    const sinEnfermeria = req.body?.sinEnfermeria === true || req.body?.sinEnfermeria === 'true';
    const citasFinales = sinEnfermeria ? citas.filter((a) => !soloEnfermeria(a)) : citas;
    if (!citasFinales.length) {
      return res.status(404).json({
        message:
          'Ninguna de esas citas fue atendida por un médico: con «solo los médicos» ' +
          'marcado no hay nada que exportar.',
      });
    }
    // El «valor» del Excel es lo FACTURADO de cada cita (ver utils/valorFacturado).
    await require('../utils/valorFacturado').anotarFacturado(citasFinales);
    const wb = construirLibroDeAgenda(citasFinales, {
      titulo: 'AGENDA DE CITAS',
      subtitulo: texto(req.body?.subtitulo, 120) || 'Vikingo',
      periodo: texto(req.body?.periodo, 120) || 'Citas seleccionadas',
      filtros: [
        texto(req.body?.filtros, 300),
        sinEnfermeria && '«Quién atiende» solo médicos',
      ].filter(Boolean).join(' · '),
      resumen:
        `${citasFinales.length} ${citasFinales.length === 1 ? 'cita' : 'citas'} · ` +
        `Generado por ${texto(req.user?.name, 60) || 'el sistema'} · ` +
        new Date().toLocaleString('es-EC', { timeZone: 'America/Guayaquil' }),
    }, { sinEnfermeria });

    const nombre = `citas-${new Date().toISOString().slice(0, 10)}.xlsx`;
    res.setHeader(
      'Content-Type',
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
    );
    res.setHeader('Content-Disposition', `attachment; filename="${nombre}"`);
    await wb.xlsx.write(res);
    res.end();
  } catch (error) {
    res.status(500).json({ message: 'No se pudo generar el Excel', error: error.message });
  }
};

/**
 * ANALÍTICAS: CITAS AGENDADAS POR SERVICIO (sep-2026).
 *
 * Agrupa las citas del rango por el servicio del CATÁLOGO DE LA AGENDA
 * (`AppointmentServiceItem`, el mismo que llena el selector al agendar) — NO el
 * del inventario, que es un catálogo viejo que la agenda ya no usa. De cada
 * servicio reporta el total agendado y en qué estado están: pendiente, asistida
 * y completada, que es lo que la clínica pregunta; confirmada, no asistió y
 * cancelada se suman en `otras` para que el total cuadre con las columnas.
 *
 * El alcance de sucursales es EL MISMO que la agenda (`sucursalesVisibles`):
 * administración y marketing ven toda la organización; el resto, sus sedes.
 * Las citas antiguas sin catálogo (legacy `serviceName` a secas) salen
 * agrupadas bajo su nombre de texto, para que no se pierdan del total.
 */
exports.appointmentsByService = async (req, res) => {
  try {
    const { from, to } = req.query;
    const match = {};
    if (from || to) {
      match.date = {};
      const ini = parseLocalDate(from);
      const fin = parseLocalDate(to);
      // El día es ENTERO por las dos puntas (mismo criterio que la agenda):
      // `date` se guarda a mediodía, pero un rango abierto a mediodía pierde lo
      // registrado con hora dentro del campo del día.
      if (ini) { ini.setHours(0, 0, 0, 0); match.date.$gte = ini; }
      if (fin) { fin.setHours(23, 59, 59, 999); match.date.$lte = fin; }
    }
    const sedes = sucursalesVisibles(req);
    if (sedes !== null) match.clinic = { $in: sedes };

    const fila = (estado) => ({
      $sum: { $cond: [{ $eq: ['$status', estado] }, 1, 0] },
    });

    const rows = await Appointment.aggregate([
      { $match: match },
      {
        $group: {
          // Con catálogo manda el ID (el nombre puede haberse corregido en una
          // cita vieja); sin él —citas de antes del catálogo— manda el nombre.
          _id: { $ifNull: ['$serviceItem', { serviceName: '$serviceName' }] },
          total: { $sum: 1 },
          pendiente: fila('pendiente'),
          asistida: fila('asistida'),
          completada: fila('completada'),
          otras: {
            $sum: {
              $cond: [
                { $in: ['$status', ['pendiente', 'asistida', 'completada']] },
                0,
                1,
              ],
            },
          },
        },
      },
      { $sort: { total: -1 } },
    ]);

    // Nombres del catálogo para los grupos que salieron por id. Se incluyen los
    // desactivados: una cita del mes pasado de un servicio que hoy se bajó del
    // catálogo sigue siendo una cita agendada.
    const idsCatalogo = rows
      .filter((r) => r._id && typeof r._id === 'object' && r._id.serviceName === undefined)
      .map((r) => r._id)
      .filter(Boolean);
    const catalogo = idsCatalogo.length
      ? await AppointmentServiceItem.find({ _id: { $in: idsCatalogo } })
          .select('name')
          .lean()
      : [];
    const nombrePorId = new Map(catalogo.map((s) => [String(s._id), s.name]));

    res.json(
      rows.map((r) => {
        const esLegacy = r._id && r._id.serviceName !== undefined;
        const nombre = esLegacy
          ? (r._id.serviceName || 'Sin servicio')
          : (nombrePorId.get(String(r._id)) || 'Servicio eliminado');
        return {
          servicio: nombre,
          serviceItem: esLegacy ? null : r._id,
          total: r.total,
          pendiente: r.pendiente,
          asistida: r.asistida,
          completada: r.completada,
          otras: r.otras,
        };
      })
    );
  } catch (error) {
    res.status(500).json({ message: 'Error al calcular citas por servicio', error: error.message });
  }
};
