const mongoose = require('mongoose');

const appointmentServiceSchema = new mongoose.Schema(
  {
    product: { type: mongoose.Schema.Types.ObjectId, ref: 'Product' },
    name: String,
    price: Number,
  },
  { _id: false }
);

/**
 * OTRO SERVICIO hecho en la misma visita.
 *
 * `name` es un snapshot, por lo mismo que `serviceName`: renombrar el ítem del
 * catálogo no puede reescribir lo que se hizo hace tres meses.
 *
 * Se guarda quién lo añadió y cuándo porque estas líneas se agregan casi siempre
 * DESPUÉS de atender —el paciente entró por una consulta y de paso le hicieron
 * una ecografía—, con la cita ya completada. Sin eso no hay forma de saber quién
 * tocó una cita cerrada, igual que pasaba con el valor (`valueSetBy`).
 */
const appointmentExtraServiceSchema = new mongoose.Schema(
  {
    serviceItem: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'AppointmentServiceItem',
      default: null,
    },
    name: { type: String, trim: true, default: '' },
    addedAt: { type: Date, default: Date.now },
    addedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
  },
  { _id: false }
);

/**
 * QUIÉN ATIENDE CADA SERVICIO de la visita (dic-2026).
 *
 * Antes los doctores entraban a la cita como turnos sin decir qué servicio hacía
 * cada uno: con dos doctores, la cita entera contaba para los dos y no había
 * métricas individuales. Ahora cada servicio (el principal y los adicionales)
 * dice quién lo atiende: uno o VARIOS doctores, o enfermería.
 *
 * Los turnos de doctor se derivan de aquí (un turno por doctor, aunque tenga
 * varios servicios). Lo escribe SOLO `utils/serviceAttendants.js`. Las citas
 * anteriores no lo tienen: los reportes siguen con la regla de siempre.
 */
const serviceAttendantSchema = new mongoose.Schema(
  {
    serviceItem: { type: mongoose.Schema.Types.ObjectId, ref: 'AppointmentServiceItem', required: true },
    name: { type: String, trim: true, default: '' },
    kind: { type: String, enum: ['doctor', 'enfermeria'], required: true },
    doctors: { type: [{ type: mongoose.Schema.Types.ObjectId, ref: 'User' }], default: [] },
    assignedAt: { type: Date, default: Date.now },
    assignedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
  },
  { _id: false }
);

// Registro de cada reagendamiento (quien, cuando, fecha/horario anterior y razón).
const rescheduleEntrySchema = new mongoose.Schema(
  {
    previousDate: { type: Date, required: true },
    previousStartTime: { type: String },
    previousEndTime: { type: String },
    newDate: { type: Date, required: true },
    newStartTime: { type: String },
    newEndTime: { type: String },
    rescheduledBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
    rescheduledByName: { type: String },
    rescheduledByRole: { type: String },
    reason: { type: String, trim: true },
    at: { type: Date, default: Date.now },
  },
  { _id: false }
);

/** Una ampolla/molécula del suero de un turno (ver `utils/suero.js`). */
const serumComponentSchema = new mongoose.Schema(
  {
    code: { type: String, trim: true, default: '' },
    name: { type: String, trim: true, required: true },
    grupo: { type: String, enum: ['ampolla', 'molecula', 'otro'], default: 'otro' },
    quantity: { type: Number, default: 1, min: 0 },
  },
  { _id: false }
);

/**
 * SUERO ADICIONAL de un paso de enfermería (oct-2026).
 *
 * Hay pacientes a los que en la MISMA cita se les ponen dos sueros. El primero
 * sigue viviendo en `serum`/`serumFollowUp` —con todo lo que ya cuelga de ahí:
 * sumarse a la bolsa del servicio, la retención, las comisiones—; los demás van
 * aquí, cada uno con su propia receta en la ficha (`serumFollowUp`), que es lo
 * que enfermería aplica con su «Administrar».
 */
const extraSerumSchema = new mongoose.Schema(
  {
    base: {
      name: { type: String, trim: true, default: '' },
      volumeMl: { type: Number, default: null },
    },
    components: { type: [serumComponentSchema], default: [] },
    serumFollowUp: { type: mongoose.Schema.Types.ObjectId, default: null },
  },
  { _id: false }
);

/**
 * TURNO de atención. Una cita puede pasar por varios profesionales en orden: el
 * paciente entra con el primero y, cuando ese guarda su seguimiento, la cita
 * pasa al siguiente. Solo cuando el último termina queda 'completada'.
 *
 * Cada turno guarda su propio `followUp` (el _id del seguimiento que escribió
 * ese profesional), así que dos doctores en la misma cita no se pisan la
 * historia clínica.
 *
 * `kind` distingue al doctor del enfermero porque no se asignan igual: al doctor
 * SIEMPRE se le nombra; al enfermero, solo si recepción quiere.
 */
const appointmentTurnSchema = new mongoose.Schema(
  {
    kind: { type: String, enum: ['doctor', 'enfermeria'], default: 'doctor' },
    /**
     * En un turno de enfermería, `null` significa CUALQUIER ENFERMERO: sale a la
     * bandeja de todos y se rellena con quien lo reclame. Si recepción nombra a
     * uno concreto, nace ya con su id y solo le aparece a él.
     *
     * Las dos formas hacen falta y conviven en la misma cita: un detox puede ser
     * "primero Ana, y cuando termine, el que esté libre".
     */
    user: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
    /**
     * QUÉ SE HACE EN ESTE TURNO. Con varios profesionales en una cita, el
     * servicio de la cita (`serviceName`) ya no basta: si en un detox una
     * enfermera canaliza y otra aplica el suero, los dos seguimientos salían con
     * el mismo texto genérico y no había manera de saber quién hizo qué.
     */
    serviceName: { type: String, trim: true, default: '' },
    serviceItem: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'AppointmentServiceItem',
      default: null,
    },
    /**
     * EL SUERO QUE HAY QUE PONER EN ESTE TURNO.
     *
     * El nombre del turno (`serviceName`) es un rótulo y nada más: escribir ahí
     * «suero ala 20 ml» no le deja a enfermería NADA que aplicar, porque lo que
     * se aplica es una línea de receta con `isSerum` en la ficha. Así que
     * mostrador escoge aquí las ampollas del catálogo, igual que el médico en la
     * receta, y al asignar se escribe en los seguimientos.
     *
     * Se guarda también en el turno —y no solo en la ficha— para que al reabrir
     * «Asignar atención» se vea lo que ya se indicó. Sin esto, reasignar la cola
     * (mover un paso, añadir un doctor) dejaría el suero invisible y acabaría
     * escrito dos veces.
     *
     * Misma forma que `AppointmentServiceItem.autoSerum` (ver `utils/suero.js`).
     */
    serum: {
      base: {
        name: { type: String, trim: true, default: '' },
        volumeMl: { type: Number, default: null },
      },
      components: { type: [serumComponentSchema], default: [] },
    },
    /**
     * Seguimiento donde quedó escrito ese suero. Es lo que hace la siembra
     * IDEMPOTENTE: con él puesto, volver a guardar la asignación no añade una
     * segunda bolsa a la ficha.
     */
    serumFollowUp: { type: mongoose.Schema.Types.ObjectId, default: null },
    /**
     * Este suero NO abre receta propia: se SUMA al que ya escribió el servicio
     * (`Appointment.autoSerumFollowUp`).
     *
     * Lo marca la pantalla cuando mostrador escoge ampollas en un paso de
     * enfermería de una cita cuyo servicio ya trae su bolsa. Sin esto se
     * escribían dos recetas con el MISMO nombre —el del servicio— y ampollas
     * distintas, y en la ficha parecía que al paciente le recetaron dos sueros.
     * Un paso que arma su propia bolsa desde cero (una segunda aplicación de
     * verdad) no lleva la marca y sigue teniendo su receta aparte.
     */
    serumMergeIntoService: { type: Boolean, default: false },
    /** Los sueros que se aplican ADEMÁS del de `serum` en este paso. */
    extraSerums: { type: [extraSerumSchema], default: [] },
    /**
     * INDICACIONES PARA ENFERMERÍA, escritas por mostrador al asignar el paso.
     *
     * El rótulo del paso («Detox») y el suero dicen QUÉ se pone, pero no CÓMO ni
     * con qué cuidado: «aplicar despacio, avisar si duele», «primero tomar
     * signos»… Eso viaja aquí y la enfermera lo lee en su barra de atención,
     * junto al suero que le toca poner.
     */
    nurseInstructions: { type: String, trim: true, default: '' },
    /**
     * HIDROTERAPIA (sep-2026): mostrador la marca al asignar el paso de
     * enfermería y la enfermera la ve en su barra de atención, junto al suero,
     * con un botón para dejar constancia de que la realizó — igual que el
     * suero, pero sin inventario.
     */
    hidroterapia: {
      solicitada: { type: Boolean, default: false },
      realizada: { type: Boolean, default: false },
      realizadaAt: { type: Date, default: null },
      realizadaBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
    },
    order: { type: Number, default: 0 },
    status: {
      type: String,
      enum: ['pendiente', 'completado', 'omitido'],
      default: 'pendiente',
    },
    assignedAt: { type: Date, default: Date.now },
    assignedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
    // Cuándo lo reclamó (enfermería) o empezó a atender.
    startedAt: { type: Date, default: null },
    completedAt: { type: Date, default: null },
    // Seguimiento que escribió este profesional en su turno.
    followUp: { type: mongoose.Schema.Types.ObjectId, default: null },
  },
  { _id: true }
);

const appointmentSchema = new mongoose.Schema(
  {
    // Se fija al asignar la atención desde caja; nunca proviene del body del cliente.
    applicationWarehouse: { type: mongoose.Schema.Types.ObjectId, ref: 'Warehouse', default: null },
    applicationWarehouseName: { type: String, default: '' },
    applicationPoint: { type: mongoose.Schema.Types.ObjectId, ref: 'PuntoEmision', default: null },
    applicationWarehouseAssignedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
    applicationWarehouseAssignedAt: { type: Date, default: null },
    applicationRevision: { type: Number, default: 0 },
    clinic: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Clinic',
      required: true,
      index: true,
    },
    patient: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Patient',
      required: [true, 'El paciente es requerido'],
    },
    /**
     * ESPEJO del turno vigente. NO se escribe a mano: lo mantiene
     * `utils/appointmentTurns.js` a partir de `turns[]`.
     *
     * Existe porque unos treinta sitios (agenda, dashboards, comisiones,
     * reportes, socket, notificaciones) leen `appointment.doctor` como un
     * escalar. Al pasar a varios doctores por turnos se conserva apuntando a
     * quien tiene la pelota en este momento —o al último que atendió si ya
     * terminaron todos— para que todo eso siga funcionando sin reescribirlo.
     */
    doctor: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      default: null,
    },
    // Cuándo y quién asignó al doctor (espejo del turno vigente).
    doctorAssignedAt: { type: Date },
    /**
     * CUÁNDO MOSTRADOR LE DIO A «ASIGNAR ATENCIÓN» (sep-2026). Hasta entonces la
     * cita NO sale en la agenda del doctor aunque se le haya escogido al agendar
     * (ver `filtroCitasDelDoctor`). No se borra al reasignar: la atención ya
     * se repartió una vez.
     */
    attentionAssignedAt: { type: Date, default: null },
    doctorAssignedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
    /**
     * Turnos de atención, en orden. Es la FUENTE ÚNICA de quién atiende la cita:
     * `doctor`, `attendedByNurse` y el estado se derivan de aquí.
     * Vacío en las citas anteriores al cambio (y en las que aún no se asignaron).
     */
    turns: { type: [appointmentTurnSchema], default: [] },

    /**
     * Qué clase de turno tiene la pelota AHORA: 'doctor', 'enfermeria' o null si
     * ya no queda ninguno pendiente.
     *
     * Es un dato derivado de `turns[]`, igual que `doctor`, y lo escribe el mismo
     * sitio (utils/appointmentTurns.js). Existe porque "¿el turno vigente es el
     * de enfermería?" no se puede preguntar en una consulta de Mongo sobre el
     * arreglo, y de eso depende que una cita NO salga en la bandeja de los
     * enfermeros mientras el paciente siga con el doctor de delante.
     */
    currentTurnKind: { type: String, enum: ['doctor', 'enfermeria', null], default: null },

    /**
     * Y QUIÉN lo tiene. `null` = el turno vigente todavía no tiene dueño, que en
     * enfermería significa «cualquiera puede tomarlo».
     *
     * Vale para las dos clases de turno. Es lo que permite preguntar desde una
     * consulta «¿esta cita está libre para mí?» sin poder mirar cuál es el
     * primer pendiente del arreglo: con dos turnos de enfermería en cola —uno
     * para Ana y el siguiente para quien esté libre—, mirar «hay algún turno de
     * enfermería sin dueño» se la enseñaría a todo el mundo mientras todavía es
     * el turno de Ana.
     *
     * No sirve `doctor` para esto: ese espejo apunta al doctor de la cita aunque
     * enfermería vaya por delante — es correcto para comisiones y reportes, pero
     * en la agenda del doctor la cita no debe salir hasta que le toque.
     */
    currentTurnUser: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null, index: true },
    date: { type: Date, required: [true, 'La fecha es requerida'] },
    startTime: { type: String, required: [true, 'La hora de inicio es requerida'] },
    endTime: { type: String },
    // Consultorio (sala) físico donde se atenderá la cita
    room: { type: mongoose.Schema.Types.ObjectId, ref: 'Room', default: null },
    // Estados ampliados:
    //   pendiente   - agendada / por confirmar
    //   confirmada  - paciente confirmó que asistirá
    //   asistida    - el paciente llegó (registrada por enfermería/recepción)
    //   no_asistio  - no se presentó
    //   cancelada   - cancelada por el paciente o la clínica
    //   completada  - ya atendida por el doctor
    status: {
      type: String,
      enum: ['pendiente', 'confirmada', 'asistida', 'no_asistio', 'cancelada', 'completada'],
      default: 'pendiente',
    },
    /**
     * A QUÉ HORA LLEGÓ EL PACIENTE DE VERDAD.
     *
     * Lo pide la consulta (sep-2026): la cita era a las 9 y el paciente entra a
     * las 9:40, pero mostrador la marca «asistida» y en la agenda queda igual
     * que la de quien llegó puntual. El doctor no tiene manera de distinguirlas,
     * y esa diferencia es justo la que explica por qué la mañana se corrió.
     *
     * Se sella la PRIMERA vez que la cita pasa a 'asistida' —por cualquiera de
     * las cuatro puertas: «Asistió», asignar la atención, el reclamo de
     * enfermería o el estado desde el formulario— y NO se vuelve a tocar:
     * re-marcar asistencia para añadir un doctor no puede correr la hora de
     * llegada a media mañana.
     *
     * `arrivalDelayMinutes` es el retraso YA CALCULADO contra la hora agendada,
     * en minutos (negativo = llegó antes). Se congela en vez de recalcularse al
     * pintar por el mismo motivo que `isFirstVisit`: la cita se puede reagendar
     * después, y entonces la resta contra el nuevo horario diría que llegó
     * puntual quien llegó con una hora de retraso. `null` = no se pudo saber
     * (cita sin hora válida) o es anterior a este campo.
     */
    arrivedAt: { type: Date, default: null },
    arrivalDelayMinutes: { type: Number, default: null },
    /**
     * PAGO POR ADELANTADO, tal como lo cuenta quien agenda por teléfono.
     *
     * El call center cierra la cita y el paciente paga en el momento: a veces
     * abona una parte para reservar y a veces la paga entera. Esa diferencia
     * decide lo que hace mostrador cuando llega —cobrarle el resto o no cobrarle
     * nada— y hasta ahora se apuntaba en el motivo de la cita o se perdía.
     *
     * `advancePayment` es la FUENTE ('' = no pagó nada por adelantado) y
     * `paidInAdvance` su espejo booleano, que se conserva porque ya lo leía el
     * Excel de citas. Nadie lo escribe a mano: lo sincroniza
     * `aplicarValorDeCita` (appointmentController), igual que `doctor` con los
     * turnos.
     *
     * El importe recibido con forma de pago conocida genera un cobro y saldo
     * a favor mediante services/appointmentAdvances, junto al guardado de la cita.
     * No emite factura: el anticipo se aplica al facturar el servicio.
     */
    advancePayment: {
      type: String,
      enum: ['', 'abono', 'total', 'prepagado'],
      default: '',
    },
    paidInAdvance: { type: Boolean, default: false },
    advanceAmount: { type: Number, default: 0, min: 0 },
    advancePaymentRef: { type: mongoose.Schema.Types.ObjectId, ref: 'Payment', default: null },
    advanceReportedAt: { type: Date, default: null },
    advanceReportedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
    advanceReportedByRole: { type: String, default: '' },
    advanceFromCrm: { type: Boolean, default: false },
    advanceNeedsReview: { type: Boolean, default: false },
    advanceVerifiedAt: { type: Date, default: null },
    advanceVerifiedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
    advanceVerifiedConversation: { type: mongoose.Schema.Types.ObjectId, ref: 'Conversation', default: null },
    /**
     * CÓMO pagó ese adelanto. '' = no se dijo (o no hubo adelanto).
     *
     * Lo pidió el call center: saber que abonó 20 no basta cuando el paciente
     * llega y hay que cuadrar la caja del día — no es lo mismo un efectivo que
     * mostrador tiene que haber recibido que una transferencia que hay que ir a
     * buscar al banco. Sin método queda pendiente de verificar y no suma saldo.
     */
    advanceMethod: {
      type: String,
      enum: ['', 'efectivo', 'transferencia', 'tarjeta_credito', 'tarjeta_debito'],
      default: '',
    },
    /**
     * VALOR DE LA CITA: lo que se acordó que va a pagar el paciente.
     *
     * Es un dato OPERATIVO, no contable, y esa distinción es el motivo de que
     * exista: la parte contable (venta, factura, cobro, comisiones) va por su
     * lado, y recepción necesita anotar en la agenda cuánto se cobra por esta
     * visita sin abrir nada de eso. NO genera venta, ni asiento, ni pago.
     *
     * `null` = todavía no se puso; 0 es un valor legítimo (una revisión de
     * cortesía), y por eso el defecto no puede ser 0: hay que poder distinguir
     * "no lo anotaron" de "no se cobra".
     */
    agreedValue: { type: Number, default: null, min: 0 },
    /**
     * CANJE: el paciente no pagó con dinero (se cambió por publicidad, por un
     * intercambio de servicios…). Es EXCLUYENTE con el valor: marcar canje deja
     * `agreedValue` en 0, porque lo que se quiere saber después es justamente
     * cuánto dinero entró, y un canje con importe se contaría dos veces.
     */
    isCanje: { type: Boolean, default: false },
    /**
     * CORTESÍA (oct-2026): la cita no se cobra porque se regala (una revisión,
     * un control). Se guarda igual que el canje —valor 0, sin adelanto— pero
     * con su propio campo, para que la agenda la rotule y los reportes la
     * cuenten aparte. Canje y cortesía son EXCLUYENTES.
     */
    isCortesia: { type: Boolean, default: false },
    // Quién y cuándo fijó el valor por última vez. Se puede cambiar incluso con
    // la cita ya atendida, así que sin esto no hay forma de saber quién lo tocó.
    valueSetAt: { type: Date, default: null },
    valueSetBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
    /**
     * LO QUE EL PACIENTE VA A COMPRAR de lo que el doctor recetó (sep-2026).
     *
     * Mostrador ve los items de la receta como CHECKS —igual que las ampollas
     * del suero—, escoge los que el paciente se lleva y anota lo que paga por
     * ellos, aparte del valor de la cita. Dato OPERATIVO: no genera venta ni
     * asiento, la contabilidad sigue por su lado.
     */
    prescribedItems: {
      type: [
        new mongoose.Schema(
          {
            // El seguimiento y la línea de la receta de donde salió.
            followUp: { type: mongoose.Schema.Types.ObjectId, ref: 'ClinicalRecord' },
            item: { type: mongoose.Schema.Types.ObjectId },
            name: { type: String, trim: true, default: '' },
            quantity: { type: Number, default: 1, min: 0 },
            price: { type: Number, default: null, min: 0 },
          },
          { _id: true }
        ),
      ],
      default: [],
    },
    // Lo que se cobra POR LOS ITEMS (independiente del valor de la cita).
    itemsValue: { type: Number, default: null, min: 0 },
    /**
     * CON QUÉ PAGÓ LOS ITEMS. Mismas formas que el pago adelantado de la cita.
     * Dato OPERATIVO (no contable), igual que el resto del cobro informativo.
     */
    itemsMethod: {
      type: String,
      enum: ['', 'efectivo', 'transferencia', 'tarjeta_credito', 'tarjeta_debito'],
      default: '',
    },
    /**
     * QUIÉN REGISTRÓ EL COBRO (valor de la cita y/o de los items). La cita
     * tiene que decir a quién preguntar por un cobro, y "agendada por" no es
     * lo mismo que "cobrada por".
     */
    chargeRegisteredBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
    chargeRegisteredByName: { type: String, trim: true, default: '' },
    chargeRegisteredAt: { type: Date, default: null },
    reason: { type: String, trim: true },
    notes: { type: String, trim: true },
    diagnosis: { type: String, trim: true },
    treatment: { type: String, trim: true },
    // Servicios solicitados / a facturar (referenciados desde inventario).
    // LEGADO: lo llenaba el selector de servicios del formulario, que se retiró
    // al separar la parte operativa de la contable. Se conserva porque las citas
    // ya guardadas lo tienen y el cobro, las comisiones y los reportes lo leen.
    services: { type: [appointmentServiceSchema], default: [] },
    /**
     * Servicio de la cita — catálogo PROPIO de agenda, no el inventario.
     * `serviceName` es el snapshot: la lista, los reportes y el recordatorio de
     * WhatsApp lo leen sin populate y sin romperse si alguien renombra el ítem.
     */
    serviceItem: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'AppointmentServiceItem',
      default: null,
      index: true,
    },
    serviceName: { type: String, trim: true, default: '' },
    /**
     * RETENCIÓN DEL SUERO DE ENFERMERÍA (sep-2026, a pedido de la clínica).
     *
     * Cuando el doctor cierra su turno y el turno vigente pasa a enfermería con
     * un suero sin dueño, la cita NO sale sola a la bandeja de los enfermeros:
     * queda retenida en la agenda general con un indicativo para que mostrador
     * decida qué suero se aplica de verdad — el recetado no siempre es el que
     * toca en ese momento. Dos estados:
     *
     *   · 'por_asignar' → falta asignar suero: mostrador lo escoge en
     *     «Asignar atención» y al guardar la cita se libera;
     *   · 'aplazado'    → suero pendiente: el paciente decidió no aplicárselo
     *     en esa visita; la cita sigue en la agenda con su indicativo y se
     *     libera igual cuando mostrador asigne (o quite) el suero.
     *
     * Mientras haya un valor, ni la bandeja de enfermería ni `nurse-claim` lo
     * ven: enviar un suero que no es, o uno que no se va a poner, es justo la
     * confusión que esto viene a impedir.
     */
    serumStatus: {
      type: String,
      enum: ['por_asignar', 'aplazado', null],
      default: null,
    },
    // Seguimiento donde quedó escrito el suero DE SERIE DEL SERVICIO
    // (`AppointmentServiceItem.autoSerum`): un «Detox Plus» es siempre la misma
    // bolsa y se escribe solo al agendar.
    /**
     * Existe para que se escriba UNA vez y no una por cada guardado. La cita
     * pasa por tres puertas —agendarla, corregirle el servicio y asignar la
     * atención— y las tres tendrían que preguntarse si ya está; con la marca, la
     * respuesta es mirar aquí. Sirve además para las citas agendadas ANTES de
     * que existiera esto: al asignar la atención se les escribe entonces.
     */
    autoSerumFollowUp: { type: mongoose.Schema.Types.ObjectId, default: null },
    /**
     * DE QUÉ SERVICIO salió ese suero.
     *
     * Sin esto la marca solo sabía decir «ya hay uno escrito», y eso no basta
     * para las dos preguntas distintas que se le hacen: «¿es el mismo servicio,
     * y entonces no escribo nada?» y «¿se cambió a otro, y entonces hay que
     * escribir SU bolsa?». Quitarle el servicio a una cita y volver a ponérselo
     * se leía como un cambio y escribía una segunda bolsa idéntica.
     *
     * En las citas anteriores a este campo viene vacío: ahí la marca se da por
     * buena tal cual (ver `faltaElSueroDelServicio`), porque suponer «es otro
     * servicio» las duplicaría todas de golpe.
     */
    autoSerumServiceItem: { type: mongoose.Schema.Types.ObjectId, ref: 'AppointmentServiceItem', default: null },
    /**
     * LO QUE ADEMÁS se hizo en la visita. `serviceItem`/`serviceName` siguen
     * siendo EL servicio de la cita —lo que leen la agenda, los reportes y el
     * recordatorio de WhatsApp, todos como escalar—; esto es la lista de los
     * otros. Se separan en vez de convertir el principal en arreglo justamente
     * para no tocar esos treinta sitios.
     *
     * El importe NO va por línea: lo que se cobra por la visita es uno solo
     * (`agreedValue`). Repartirlo por servicio invitaba a que el total y la suma
     * de las partes dijeran cosas distintas, y en dinero eso no se puede.
     */
    additionalServices: { type: [appointmentExtraServiceSchema], default: [] },
    // Quién atiende cada servicio (dic-2026). Ver `serviceAttendantSchema`.
    serviceAttendants: { type: [serviceAttendantSchema], default: [] },
    /**
     * CANJE / CORTESÍA DE UN SOLO SERVICIO (oct-2026). En una visita con varios
     * servicios puede que uno se cobre y otro no («la consulta se paga, el
     * suero es cortesía»). Cada entrada dice qué servicio (principal o
     * adicional) no se cobra y por qué. Si TODOS quedan sin cobro, la visita
     * entera es canje/cortesía (`isCanje`/`isCortesia`), y si solo algunos, la
     * visita se cobra y `agreedValue` es lo de los que sí se pagan. Lo escribe
     * solo `aplicarValorDeCita` (utils/appointmentValue.js).
     */
    noChargeServices: {
      type: [
        new mongoose.Schema(
          {
            serviceItem: { type: mongoose.Schema.Types.ObjectId, ref: 'AppointmentServiceItem', required: true },
            kind: { type: String, enum: ['canje', 'cortesia'], required: true },
          },
          { _id: false }
        ),
      ],
      default: [],
    },
    // Marca si es la primera cita del paciente (registrado por primera vez).
    // Se calcula al crear: true si el paciente no tenía citas previas.
    isFirstVisit: { type: Boolean, default: false },
    // Si administración o marketing corrige una marca de «paciente nuevo»
    // equivocada, queda la trazabilidad de una decisión que altera reportes y
    // comisiones. La marca solo se puede quitar, nunca poner manualmente.
    firstVisitCorrectedAt: { type: Date, default: null },
    firstVisitCorrectedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
    firstVisitCorrectedByName: { type: String, trim: true, default: '' },
    // Cronómetro de consulta (lo arranca el doctor desde la UI).
    consultationStartedAt: { type: Date },
    consultationEndedAt: { type: Date },
    // Enfermero/a que atendió la cita (servicios tipo sueroterapia). Cualquier
    // enfermero del consultorio puede reclamarla; al hacerlo queda asignado.
    attendedByNurse: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
    // Cuándo la reclamó (se pone al tomarla, no al terminarla): es lo que hace
    // que desaparezca de la bandeja de los demás enfermeros.
    nurseClaimedAt: { type: Date, default: null },
    nurseAttendedAt: { type: Date },
    // Serializa los cobros de la misma cita dentro de una transacción.
    billingRevision: { type: Number, default: 0 },
    createdBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
    // Nombre de quien agendó (snapshot). El populate de `createdBy` se queda en
    // nada si esa persona se da de baja, y "agendada por" tiene que seguir
    // diciendo quién fue — igual que ya hacía `rescheduledByName`.
    createdByName: { type: String, trim: true, default: '' },
    // Rol del usuario que creó la cita (snapshot, útil para comisiones de call_center)
    createdByRole: { type: String },
    /**
     * QUIÉN LA ESCRIBIÓ, cuando no es quien la agendó.
     *
     * En el call center una asesora cierra la cita por teléfono y la digita otra;
     * `createdBy` pasa a ser la acreditada (es lo que leen los reportes y el
     * panel de supervisión) y esto guarda quién la tecleó. Vacío = las dos son la
     * misma persona, que es lo normal. Ver `utils/appointmentBooker.js`.
     */
    registeredBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
    registeredByName: { type: String, trim: true, default: '' },
    // Chat del que nació la cita (solo si se agendó desde el CRM). Es lo que
    // permite al panel de Supervisión contar las citas del call center sin
    // mezclarlas con las que un admin agenda desde la página de Citas.
    // Las citas anteriores a este campo no lo tienen: no se cuentan.
    conversation: { type: mongoose.Schema.Types.ObjectId, ref: 'Conversation', default: null, index: true },
    // Historial de reagendamientos
    rescheduleHistory: { type: [rescheduleEntrySchema], default: [] },
    // Origen de la cita: si nació de una derivación o se agendó suelta
    origin: {
      type: String,
      enum: ['referral', 'standalone', 'treatment'],
      default: 'standalone',
    },
    referral: { type: mongoose.Schema.Types.ObjectId, ref: 'Referral', default: null },
    treatmentRef: { type: mongoose.Schema.Types.ObjectId, ref: 'Treatment', default: null },
    /**
     * DERIVACIÓN DEL DOCTOR (sep-2026): la cita de la que salió esta. El doctor
     * marca la derivación como un SERVICIO del catálogo de la agenda dentro de
     * su seguimiento; mostrador la ve desde esta cita y al agendar la nueva cita
     * con ese servicio queda aquí el enlace — así se sabe si la derivación se
     * usó y quién la derivó (el doctor queda en el registro de Referral).
     */
    derivationSource: { type: mongoose.Schema.Types.ObjectId, ref: 'Appointment', default: null, index: true },
  },
  { timestamps: true }
);

// El doctor busca "mis citas" y el enfermero busca "las de enfermería libres":
// los dos filtran por dentro de `turns`, que sin índice obliga a recorrer toda
// la colección de citas de la clínica en cada carga de la agenda.
appointmentSchema.index({ clinic: 1, 'turns.user': 1, date: 1 });
appointmentSchema.index({ clinic: 1, 'turns.kind': 1, 'turns.status': 1, date: 1 });
// La agenda unificada consulta por fecha incluso sin filtro de sucursal.
appointmentSchema.index({ date: 1, startTime: 1 });

// «¿Este paciente ha venido alguna vez?» (`utils/firstVisit.js`) se pregunta en
// CADA agendamiento y va sin sucursal —nuevo se es para la clínica, no para la
// sede—, así que no puede apoyarse en el índice por `clinic`. Sin este, la
// pregunta recorre la colección entera justo cuando el paciente ES nuevo, que es
// cuando no hay ninguna cita en la que parar.
appointmentSchema.index({ patient: 1 });

// Mapeo de estados legacy. Mantenemos compatibilidad pero ahora preservamos
// los estados detallados (cancelada / no_asistio) que antes se descartaban.
const LEGACY_STATUS_MAP = {
  programada: 'pendiente',
  en_curso: 'confirmada',
};

const normalizeStatus = (doc) => {
  if (doc && LEGACY_STATUS_MAP[doc.status]) doc.status = LEGACY_STATUS_MAP[doc.status];
};

appointmentSchema.post('find', function (docs) {
  if (Array.isArray(docs)) docs.forEach(normalizeStatus);
});
appointmentSchema.post('findOne', function (doc) { normalizeStatus(doc); });
appointmentSchema.post('findOneAndUpdate', function (doc) { normalizeStatus(doc); });

/**
 * «PACIENTE NUEVO» DURA HASTA QUE ASISTE (30-12-2026). Va en el modelo porque una cita pasa a
 * asistida o completada por muchas puertas (mostrador, doctor, enfermería, atención sin cita).
 * Si falla no tumba la atención: la marca es informativa y se rehace en el siguiente cambio.
 */
async function alCambiarEstado(doc, session) {
  const patient = doc?.patient?._id || doc?.patient;
  if (!patient) return;
  try {
    await require('../utils/firstVisit').sincronizarPacienteNuevo(patient, { session });
  } catch (e) {
    console.error('[pacienteNuevo] no se pudo actualizar la marca:', e.message);
  }
}
appointmentSchema.pre('save', function () {
  this.$locals.cambioDeEstado = this.isNew
    ? ['asistida', 'completada'].includes(this.status) : this.isModified('status');
});
appointmentSchema.post('save', async function (doc) {
  if (!doc.$locals.cambioDeEstado) return;
  doc.$locals.cambioDeEstado = false;
  await alCambiarEstado(doc, doc.$session());
});
appointmentSchema.post('findOneAndUpdate', async function (doc) {
  const cambio = this.getUpdate() || {};
  if (cambio.status || cambio.$set?.status) await alCambiarEstado(doc, this.getOptions().session || null);
});

module.exports = mongoose.model('Appointment', appointmentSchema);
