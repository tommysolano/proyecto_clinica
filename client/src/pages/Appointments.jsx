import PrepaidReceipt from '../components/PrepaidReceipt';
import { useState, useEffect, useRef, useMemo, Fragment, lazy, Suspense } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { createPortal } from 'react-dom';
import api from '../api/axios';
import useDebounce from '../hooks/useDebounce';
import useAltaPaciente from '../components/useAltaPaciente';
import Modal from '../components/Modal';
import { downloadFile } from '../utils/download';
import ProductAutocomplete from '../components/ProductAutocomplete';
import ServiceItemPicker from '../components/ServiceItemPicker';
import DerivacionesPendientes from '../components/DerivacionesPendientes';
import { hidroDelPaso, inicioDeMiTurno, turnoVigente } from '../utils/appointmentTurns';
import { terminarParteDeEnfermeria } from '../utils/terminarEnfermeria';
import { todosSinCobro, tipoSinCobro, ETIQUETA_SIN_COBRO } from '../utils/serviciosSinCobro';
import SameSlotPanel from '../components/SameSlotPanel';
import AssignAttentionModal from '../components/AssignAttentionModal';
import AppointmentServiceValueModal from '../components/AppointmentServiceValueModal';
import AppointmentFollowUpModal from '../components/AppointmentFollowUpModal';
// El formulario de Ventas, incrustado para cobrar una cita (solo se descarga si se usa).
const VentaIncrustada = lazy(() => import('./Sales'));
import SeguimientosPacienteModal from '../components/SeguimientosPacienteModal';
// Los datos del paciente se corrigen desde la propia cita: es el MISMO
// formulario que el de la página de Pacientes (ver components/PatientFields).
import PatientEditModal from '../components/PatientEditModal';
// Y al REGISTRAR al paciente nuevo desde la propia cita: los mismos campos,
// con sus reglas por rol, el SRI y el campo único de teléfonos.
import PatientFields, { emptyPatientForm, payloadDePaciente } from '../components/PatientFields';
import AppointmentValueFields from '../components/AppointmentValueFields';
// La bitácora de observaciones del paciente, la misma pestaña de su ficha,
// abierta desde el menú de acciones de la cita (mostrador, sep-2026).
import ObservacionesTab from '../components/ObservacionesTab';
import AgendadoPorSelect from '../components/AgendadoPorSelect';
import toast from 'react-hot-toast';
import { useAuth } from '../context/AuthContext';
import { useSocket, useSocketEvent } from '../context/SocketContext';
import { fmtDate, fmtDateTime, fmtTimeEc, todayEc, nowEcHHMM } from '../utils/date';
import NumericInput from '../components/NumericInput';
import {
  HiOutlinePlus,
  HiOutlinePencil,
  HiOutlineTrash,
  HiOutlineEye,
  HiOutlineDocumentArrowDown,
  HiOutlinePlay,
  HiOutlineStop,
  HiOutlineMagnifyingGlass,
  HiOutlineUserPlus,
  HiOutlinePencilSquare,
  HiOutlineAdjustmentsHorizontal,
  HiOutlineChevronDown,
  HiOutlineBeaker,
  HiOutlineClock,
  HiOutlinePaperAirplane,
  HiOutlineArrowDownTray,
  HiOutlineChatBubbleLeftRight,
  HiOutlineNoSymbol,
  HiOutlineClipboardDocumentList,
  HiOutlineLockClosed,
  HiOutlineArrowRightCircle,
  // «Ya agendada» en Derivaciones del doctor: sin esta importación, abrir la ventana
  // con una derivación ya agendada tumbaba la agenda entera (dic-2026).
  HiOutlineCheck,
  HiOutlineBanknotes,
} from 'react-icons/hi2';
import DateInput from '../components/DateInput';
import TimeSlotInput from '../components/TimeSlotInput';
import SearchableSelect from '../components/SearchableSelect';
// «Quién atiende» + enfermería + el suero, en un solo bloque compartido con el
// alta de paciente (Pacientes → «Agendar cita para este paciente»).
import { CAMPOS_QUIEN_ATIENDE, pasosDeAtencion } from '../components/QuienAtiende';
import { doctorOptionLabel, roleSatisfies, ROLE_LABELS, ROLES_TODA_LA_ORG, ROLES_VEN_CORREO, veTodasLasEmpresas as alcanzaTodasLasEmpresas } from '../utils/roles';
import CompanyClinicSelect, { ClinicOptionsByCompany } from '../components/CompanyClinicSelect';
import ResumenEstadosAgenda from '../components/ResumenEstadosAgenda';
import SesionesPrepagadasBadge from '../components/SesionesPrepagadasBadge';
import { estadosVacios } from '../utils/agendaResumen';
import { matchesAppointmentServices } from '../utils/appointmentServiceFilter';
import { clinicWithCompany, companiesOf, matchesClinicFilter } from '../utils/companies';

// 6 estados soportados por el backend.
const statusColors = {
  pendiente: 'bg-slate-100 text-slate-700',
  confirmada: 'bg-blue-100 text-blue-700',
  asistida: 'bg-emerald-100 text-emerald-700',
  no_asistio: 'bg-rose-100 text-rose-700',
  cancelada: 'bg-amber-100 text-amber-700',
  completada: 'bg-teal-100 text-teal-700',
};

/**
 * LOS FILTROS QUE LA AGENDA APLICA EN EL NAVEGADOR.
 *
 * Sucursal, servicio y franja horaria NO viajan al servidor: se aplican aquí,
 * sobre lo que ya llegó. Está fuera del componente y en una función pura porque
 * la usan DOS: la lista que se ve y el Excel de un rango de fechas, que pide sus
 * citas aparte. Copiarla en el segundo sitio es garantizar que un día el archivo
 * diga algo distinto de la pantalla, que es justo lo que se venía arreglando.
 *
 * Ordena cronológicamente para verlas como un HORARIO, no en el orden en que se
 * agendaron.
 */
/**
 * Cronómetro de la cita: cuenta desde que empezó EL TURNO en curso, no desde que
 * el primer profesional abrió la consulta. Lleva su propio tic de un segundo: así
 * solo se repinta este numerito y no la agenda entera.
 */
function CronometroTurno({ apt }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, []);
  const start = inicioDeMiTurno(apt);
  const s = start ? Math.max(0, Math.floor((now - start) / 1000)) : 0;
  return `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
}

function filtrarEnCliente(lista, filter, catalog = []) {
  return (lista || [])
    .filter((apt) => {
      // VARIOS SERVICIOS A LA VEZ (sep-2026): el filtro era de uno solo y no
      // dejaba ver, p. ej., dos servicios juntos. Vacío = sin filtro, como antes.
      const servicios = filter.services || (filter.service ? [filter.service] : []);
      if (servicios.length) {
        /**
         * Por el SERVICIO DE LA CITA (el del catálogo de la agenda), no por el
         * producto del inventario: `serviceItem` es lo que se escoge al agendar
         * y lo que la tarjeta muestra. El legado `services[].product` queda
         * como respaldo para las citas viejas.
         */
        if (!matchesAppointmentServices(apt, servicios, catalog)) return false;
      }
      if (filter.excludedServices?.length && matchesAppointmentServices(apt, filter.excludedServices, catalog)) return false;
      // FILTRO POR DOCTOR (sep-2026): los doctores ya viajan poblados en la
      // cita, así que también se recorta aquí, igual que la sucursal.
      if (filter.doctor) {
        const idDe = (v) => String(v?._id || v || '');
        const loAtiende = idDe(apt.doctor) === String(filter.doctor)
          || (apt.turns || []).some((t) => idDe(t.user) === String(filter.doctor));
        if (!loAtiende) return false;
      }
      if (!matchesClinicFilter(apt.clinic, filter.clinic)) return false;
      if (filter.timeFrom && apt.startTime && apt.startTime < filter.timeFrom) return false;
      if (filter.timeTo && apt.startTime && apt.startTime > filter.timeTo) return false;
      /**
       * EL SUERO DE ENFERMERÍA (sep-2026): las retenidas —«falta asignar
       * suero» y «suero pendiente»— se pueden buscar por separado para que
       * mostrador no se deje ninguna atrás.
       */
      if (filter.serumStatus && apt.serumStatus !== filter.serumStatus) return false;
      return true;
    })
    .sort((a, b) => {
      const da = new Date(a.date).getTime();
      const db = new Date(b.date).getTime();
      if (da !== db) return da - db;
      return String(a.startTime || '').localeCompare(String(b.startTime || ''));
    });
}

/**
 * LAS BANDEJAS DE LA LISTA, en un solo sitio: las pinta la fila de botones y
 * las nombra la cabecera del Excel (que dice con qué filtros se sacó).
 */
const BANDEJAS = [
  ['pendiente', 'Pendientes'],
  ['atendido', 'Atendidas'],
  ['finalizado', 'Finalizadas'],
  ['todas', 'Todas'],
];

/**
 * LAS BURBUJAS DEL DOCTOR (oct-2026, a pedido de la clínica): las mismas
 * bandejas del enfermero, por SU turno, con los nombres que usa el consultorio.
 * Pendiente = mostrador ya le asignó la atención y no la ha empezado;
 * Asistida = la está atendiendo (empezó su turno y no lo cerró);
 * Completada = cerró su parte o la cita terminó.
 */
const BANDEJAS_DOCTOR = [
  ['pendiente', 'Pendientes'],
  ['atendido', 'Asistidas'],
  ['finalizado', 'Completadas'],
  ['todas', 'Todas'],
];

/**
 * BURBUJAS DE ESTADO (sep-2026, a pedido del usuario): las burbujas de antes,
 * vueltas como filtros rápidos para MARKETING, CALL CENTER, CAJERO Y
 * ADMINISTRACIÓN. Filtran por el ESTADO de la cita —no por turnos, como las
 * bandejas del enfermero, que no se tocan— y no se enseñan a ningún otro rol.
 */
const BURBUJAS_ESTADO = [
  ['todas', 'Todas'],
  ['pendiente', 'Pendientes'],
  ['asistida', 'Asistidas'],
  ['completada', 'Completadas'],
  ['no_asistio', 'No asistieron'],
];

const statusLabels = {
  pendiente: 'Pendiente',
  confirmada: 'Confirmada',
  asistida: 'Asistida',
  no_asistio: 'No asistió',
  cancelada: 'Cancelada',
  completada: 'Completada',
};

const normalizeStatus = (s) => {
  const valid = ['pendiente', 'confirmada', 'asistida', 'no_asistio', 'cancelada', 'completada'];
  return valid.includes(s) ? s : 'pendiente';
};

const emptyForm = {
  patient: '',
  // El doctor YA NO se asigna al crear la cita; lo asigna recepción al marcar 'asistida'.
  doctor: '',
  date: '',
  startTime: '',
  // endTime eliminado del flujo de creación
  status: 'pendiente',
  reason: '',
  notes: '',
  diagnosis: '',
  treatment: '',
  // Servicio del catálogo propio de la agenda: { _id, name } o null.
  serviceItem: null,
  // OTROS SERVICIOS de la misma cita (sep-2026): el usuario puede agendar con
  // varios a la vez — el principal más estos. [{ _id, name }]
  additionalServices: [],
  clinic: '',
  // Dato operativo de mostrador: no genera cobro ni factura.
  agreedValue: '',
  isCanje: false,
  isCortesia: false,
  // Canje/cortesía de UN servicio cuando la visita lleva varios: [{serviceItem, kind}].
  noChargeServices: [],
  // Pago por adelantado: '' | 'abono' | 'total' (ver utils/appointmentValue.js).
  advancePayment: '',
  advanceAmount: '',
  advanceMethod: '',
  // A quién se le acredita la cita ('' = a quien la escribe). Ver AgendadoPorSelect.
  bookedBy: '',
  // Quién atiende, si pasa por enfermería y el suero (ver components/QuienAtiende).
  ...CAMPOS_QUIEN_ATIENDE,
  // Citas adicionales para agendar en una sola operación (solo al crear).
  // Cada entrada: { date, startTime, reason, serviceItem, agreedValue, isCanje }
  extraAppointments: [],
};

const roleLabels = ROLE_LABELS;

/** Los servicios del formulario (principal + otros) como [{id, name}]. */
const serviciosDelForm = (f) => {
  const out = [];
  for (const s of [f?.serviceItem, ...(f?.additionalServices || [])]) {
    const id = String(s?._id || '');
    if (id && !out.some((x) => x.id === id)) out.push({ id, name: s.name || 'Servicio' });
  }
  return out;
};


/**
 * Quién agendó la cita, con su rol. Tres fuentes, en este orden:
 *  1. el usuario poblado — lo normal;
 *  2. `createdByName`, el snapshot — cubre a quien ya no está en el sistema;
 *  3. `createdByRole === 'online'` — la reserva que hizo el propio paciente por
 *     internet, que no tiene usuario detrás y antes no mostraba nada.
 */
function quienAgendo(apt) {
  if (!apt) return '';
  if (apt.createdByRole === 'online' && !apt.createdBy) return 'El paciente (reserva online)';
  const nombre = apt.createdBy?.name || apt.createdByName || '';
  if (!nombre) return '';
  const rol = apt.createdByRole ? roleLabels[apt.createdByRole] || apt.createdByRole : '';
  return rol ? `${nombre} (${rol})` : nombre;
}

/**
 * LA CITA DEL SUERO ES UNA TAREA, NO UN AGENDAMIENTO (sep-2026).
 *
 * Cuando alguien receta un suero —mostrador, o el profesional en su consulta— y
 * detrás no hay turno de enfermería, el sistema deja PREPARADA la cita para que
 * lo aplique enfermería (ver `dejarSueroEnColaEnfermeria`). Esa cita nace con el
 * motivo «Aplicación de suero recetado…» que escribe el sistema, no una persona:
 * es lo que la distingue de una cita agendada de verdad. Solo las agendan call
 * center, cajeros, administración y odontología; un doctor no puede agendar —
 * la ruta `POST /appointments` se lo niega.
 */
const MOTIVO_TAREA_SUERO = 'Aplicación de suero';
const esTareaDeSuero = (apt) => String(apt?.reason || '').startsWith(MOTIVO_TAREA_SUERO);

/** Quién movió la cita la última vez, y cuándo. */
function ultimoReagendamiento(apt) {
  const h = apt?.rescheduleHistory;
  if (!Array.isArray(h) || !h.length) return '';
  const ultimo = h[h.length - 1];
  const nombre = ultimo.rescheduledByName || ultimo.rescheduledBy?.name || 'alguien';
  const rol = ultimo.rescheduledByRole ? roleLabels[ultimo.rescheduledByRole] || ultimo.rescheduledByRole : '';
  const cuando = ultimo.at ? new Date(ultimo.at).toLocaleDateString('es-EC') : '';
  return `${nombre}${rol ? ` (${rol})` : ''}${cuando ? ` · ${cuando}` : ''}`;
}

/**
 * LA FILA DE BLOQUEO en la vista del día. No es una cita: es un recuadro que
 * avisa en su hora de que NO se puede agendar (administración y marketing lo
 * crean desde «Bloqueos de horarios»). Lleva su alcance: general, o solo para
 * un servicio, doctor o consultorio, y a qué sucursal pertenece.
 */
function FilaBloqueo({ b }) {
  return (
    <tr className="bg-rose-50/70">
      <td colSpan="6" className="px-4 md:px-6 py-2">
        <div className="flex items-center gap-2 flex-wrap text-xs text-rose-700">
          <HiOutlineNoSymbol className="w-4 h-4 shrink-0" />
          <span className="font-semibold whitespace-nowrap">
            {b.allDay ? 'Todo el día' : `${b.startTime || ''} – ${b.endTime || ''}`}
          </span>
          <span className="font-medium">No se puede agendar</span>
          {b.service?.name && <span>· Solo «{b.service.name}»</span>}
          {b.doctor?.name && <span>· Dr. {b.doctor.name}</span>}
          {b.room?.name && <span>· {b.room.name}</span>}
          {(b.clinic?.nombreComercial || b.clinic?.name) && (
            <span className="text-[10px] px-1.5 py-0.5 rounded-full bg-white border border-rose-200">
              {b.clinic.nombreComercial || b.clinic.name}
            </span>
          )}
          {b.reason && <span className="italic text-rose-600/90">· {b.reason}</span>}
        </div>
      </td>
    </tr>
  );
}

/**
 * Servicio de la cita: el del catálogo de agenda y, si no, el del inventario. */function nombreServicio(apt) {
  if (!apt) return '';
  return (
    apt.serviceName ||
    apt.serviceItem?.name ||
    (apt.services || []).map((s) => s.name || s.product?.name).filter(Boolean).join(', ')
  );
}

/**
 * EL COLOR DEL SERVICIO DE LA CITA, el mismo que pinta el filtro
 * «Filtrar por servicio» (ver ProductAutocomplete): cada servicio del catálogo
 * (`appointment-service-items`) lleva su color propio, y la agenda de día
 * identifica a los suyos con ese mismo punto.
 */
function colorServicio(apt, catalogo = []) {
  if (!apt) return '';
  if (apt.serviceItem?.color) return apt.serviceItem.color;
  const idDe = (v) => String(v?._id || v || '');
  const id = idDe(apt.serviceItem) || idDe((apt.services || [])[0]?.product);
  if (!id) return '';
  const svc = (catalogo || []).find((s) => idDe(s._id) === id);
  return svc?.color || '';
}

/**
 * LO QUE YA PAGÓ, en una línea. Es lo que mostrador necesita leer de un vistazo
 * al recibir al paciente: si le cobra el resto, todo, o nada. Devuelve '' cuando
 * no pagó nada por adelantado, que es el caso normal y no merece ruido.
 */
const FORMA_PAGO_ADELANTO = {
  efectivo: 'efectivo',
  transferencia: 'transferencia',
  tarjeta_credito: 'tarjeta de crédito',
  tarjeta_debito: 'tarjeta de débito',
};

function textoAdelanto(apt) {
  if (!apt?.advancePayment) return '';
  // CÓMO pagó, si se anotó: un efectivo tiene que aparecer en la caja del día y
  // una transferencia hay que ir a buscarla al banco.
  const como = FORMA_PAGO_ADELANTO[apt.advanceMethod];
  const forma = como ? ` en ${como}` : '';
  if (apt.advancePayment === 'total') return `Pagó todo${forma}`;
  if (apt.advancePayment === 'prepagado') return `Prepagado${forma}`;
  const abonado = Number(apt.advanceAmount) || 0;
  return abonado > 0 ? `Abonó $${abonado.toFixed(2)}${forma}` : `Abonó${forma}`;
}

/**
 * «COBRÓ: …» SOLO SI ENTRÓ DINERO (sep-2026). Con «No pagó aún» la agenda
 * mostraba como cobrador a quien agendó y el equipo daba la cita por pagada.
 * El servidor ya no lo sella sin pago; esto cubre las citas guardadas antes.
 */
function quienCobro(apt) {
  const pago = !!apt?.advancePayment || (apt?.itemsValue != null && Number(apt.itemsValue) > 0);
  if (!pago) return '';
  return apt.chargeRegisteredByName || apt.chargeRegisteredBy?.name || '';
}

/**
 * «· Canje» / «· Cortesía» de UN servicio en una visita que sí se cobra
 * (oct-2026). Si la visita entera es canje/cortesía ya lo dice su propia
 * etiqueta y aquí no se repite.
 */
function marcaSinCobroParcial(apt, serviceItem) {
  if (!apt || apt.isCanje || apt.isCortesia) return '';
  const k = tipoSinCobro(apt, serviceItem);
  return k ? ` · ${ETIQUETA_SIN_COBRO[k]}` : '';
}

/** Los OTROS servicios de la visita, sin el principal. Nombres, ya en snapshot. */
function serviciosExtra(apt) {
  return (apt?.additionalServices || [])
    .map((s) => {
      const nombre = s.name || s.serviceItem?.name;
      return nombre ? `${nombre}${marcaSinCobroParcial(apt, s.serviceItem)}` : '';
    })
    .filter(Boolean);
}

/**
 * Id de un campo que puede venir poblado (el usuario entero) o en crudo. Las
 * filas de la tabla ya tenían el suyo dentro del `map`; este es el mismo, arriba,
 * para lo que se calcula fuera de la fila (las bandejas).
 */
const idDeCampo = (v) => String(v?._id || v || '');

/**
 * A QUÉ HORA se atendió de verdad, frente a la hora agendada.
 *
 * No hay un único campo que lo diga porque la atención no siempre se cronometra:
 *  · el reloj de la cita (`consultationStartedAt`) lo pone el doctor al pulsar
 *    «iniciar consulta» o el enfermero al reclamar el turno, y muchos no pulsan
 *    nada: entran, atienden y guardan el seguimiento;
 *  · los turnos guardan su propio `startedAt`, que existe aunque el reloj de la
 *    cita no se haya arrancado;
 *  · el cierre (`consultationEndedAt`) sí se escribe SIEMPRE al completar.
 *
 * Por eso se devuelven las dos puntas y quien pinta decide: con inicio se dice
 * «atendida a las…», y cuando solo hay cierre se dice «terminó a las…» en vez de
 * hacer pasar el final por el principio, que es la lectura que importa —cuánto
 * esperó el paciente— y sería justo la equivocada.
 */
function horaAtencion(apt) {
  if (!apt) return null;
  const fechas = (lista) => lista.map((v) => (v ? new Date(v) : null)).filter((d) => d && !Number.isNaN(d.getTime()));
  const turnos = apt.turns || [];

  const inicios = fechas([apt.consultationStartedAt, apt.nurseClaimedAt, ...turnos.map((t) => t.startedAt)]);
  const finales = fechas([apt.consultationEndedAt, apt.nurseAttendedAt, ...turnos.map((t) => t.completedAt)]);

  const inicio = inicios.length ? new Date(Math.min(...inicios)) : null;
  const fin = finales.length ? new Date(Math.max(...finales)) : null;
  if (!inicio && !fin) return null;
  return { inicio, fin };
}

/**
 * ¿LLEGÓ TARDE? La cita era a las 9 y entró a las 9:40.
 *
 * Lo pidieron los médicos: mostrador marca «asistida» y a partir de ahí las dos
 * citas —la del puntual y la del que llegó con cuarenta minutos de retraso— se
 * ven exactamente igual, cuando esa diferencia es justo la que explica por qué la
 * mañana se corrió.
 *
 * El retraso lo calcula y lo CONGELA el servidor al marcar la asistencia
 * (`arrivalDelayMinutes`, ver utils/appointmentArrival.js). Aquí no se resta
 * nada: si la cita se reagenda después, restar contra el horario nuevo diría que
 * llegó puntual quien llegó tarde.
 *
 * Devuelve null cuando no se sabe —citas anteriores a este dato, o marcadas sin
 * hora válida—: callarse es mejor que decir «a tiempo» sin fundamento.
 */
const TOLERANCIA_LLEGADA = 10; // minutos de cortesía (espejo del servidor)

function llegada(apt) {
  const min = apt?.arrivalDelayMinutes;
  if (typeof min !== 'number' || !apt?.arrivedAt) return null;
  const hora = fmtTimeEc(apt.arrivedAt);
  if (min > TOLERANCIA_LLEGADA) {
    const h = Math.floor(min / 60);
    const m = min % 60;
    const cuanto = h ? `${h} h ${m} min` : `${m} min`;
    return {
      tarde: true,
      texto: `Tarde +${cuanto}`,
      detalle: `Llegó a las ${hora}, ${cuanto} después de su hora`,
    };
  }
  return {
    tarde: false,
    texto: 'A tiempo',
    detalle: min < 0 ? `Llegó a las ${hora}, antes de su hora` : `Llegó a las ${hora}, a su hora`,
  };
}

/** Texto corto de la atención para la columna de la hora, o null si no la hubo. */
function textoAtencion(apt) {
  const a = horaAtencion(apt);
  if (!a) return null;
  if (a.inicio) {
    const desde = fmtTimeEc(a.inicio);
    const hasta = a.fin && a.fin.getTime() !== a.inicio.getTime() ? fmtTimeEc(a.fin) : '';
    return {
      texto: `Atendida ${desde}`,
      detalle: hasta ? `Atendida de ${desde} a ${hasta}` : `Atendida a las ${desde}`,

    };
  }
  const hasta = fmtTimeEc(a.fin);
  return { texto: `Terminó ${hasta}`, detalle: `Se terminó de atender a las ${hasta}` };
}

/**
 * LA COLA COMPLETA de profesionales, en el orden en que atienden.
 *
 * La tarjeta (y el detalle) solo decían el ESPEJO (`doctor`/`attendedByNurse`):
 * con una cola «Rosi → Ester» la agenda enseñaba únicamente a Rosi —el espejo
 * apunta al turno vigente— y la segunda doctora parecía borrada de la cita,
 * aunque siguiera guardada. Con dos enfermeras nombradas pasaba igual: solo se
 * veía la que tenía la pelota o la última que atendió.
 *
 * La verdad está en `turns[]`: cada paso, con su nombre y su estado. Marcas:
 * «✓» ya atendió, «—» se omitió, «▸» le toca ahora. Si la cita no tiene turnos
 * (anteriores al cambio), devuelve null y quien pinta usa los espejos de siempre.
 */
function ColaProfesionales({ apt }) {
  const turnos = [...(apt?.turns || [])].sort((a, b) => (a.order || 0) - (b.order || 0));
  if (!turnos.length) return null;
  const vigente = turnos.find((t) => t.status === 'pendiente');
  // Las indicaciones son del PASO: con varios enfermeros en el mismo paso se
  // dicen una vez, no una por enfermero.
  const pasosConIndicaciones = new Set();
  return turnos.map((t) => {
    const esEnf = t.kind === 'enfermeria';
    const indicaciones = esEnf && !pasosConIndicaciones.has(t.order)
      ? String(t.nurseInstructions || '').trim()
      : '';
    if (indicaciones) pasosConIndicaciones.add(t.order);
    const nombre = t.user?.name || (esEnf ? 'Enfermería (por tomar)' : 'Profesional');
    const cerrado = t.status === 'completado' || t.status === 'omitido';
    const marca = t.status === 'completado' ? '✓ ' : t.status === 'omitido' ? '— ' : t === vigente ? '▸ ' : '';
    return (
      <div
        key={t._id || `${t.kind}-${t.order}`}
        className={`text-[11px] mt-0.5 ${esEnf ? 'text-sky-700' : 'text-emerald-700'} ${
          cerrado ? 'opacity-60' : ''
        } ${t === vigente ? 'font-semibold' : ''}`}
        title={t.serviceName ? `Qué hace: ${t.serviceName}` : undefined}
      >
        {marca}
        {esEnf ? 'Enf. ' : 'Dr. '}
        {nombre}
        {/* Lo que recepción anotó al asignar el paso («Detox, Sueroterapia…»):
            en la propia fila, para que la tarea se vea sin abrir nada. */}
        {t.serviceName && <span className="text-slate-500 font-normal"> · {t.serviceName}</span>}
        {/* HIDROTERAPIA (oct-2026): el check de mostrador. Antes se escribía
            en «Qué hace» y salía aquí; con el check dejó de verse en la
            agenda y la enfermera no se enteraba de que tocaba. */}
        {/* Si ya la hizo un compañero del paso, sale solo en el nombre de quien la hizo. */}
        {esEnf && t.hidroterapia?.solicitada && (t.hidroterapia.realizada || !hidroDelPaso(apt, t)?.realizada) && (
          <span className="text-cyan-700 font-semibold">
            {' · 💦 Hidroterapia'}
            {t.hidroterapia.realizada ? ' ✓' : ''}
          </span>
        )}
        {/**
          * INDICACIONES PARA ENFERMERÍA (oct-2026). Solo salían en la barra de
          * la ficha, y esa barra aparece únicamente cuando el turno ya es de
          * enfermería y se entra desde la cita: la enfermera trabaja desde la
          * agenda y nunca las veía. Ahora van en la fila, como la hidroterapia.
          */}
        {indicaciones && (
          <span
            className="block text-amber-800 font-normal whitespace-pre-line break-words"
            title={indicaciones}
          >
            📝 {indicaciones}
          </span>
        )}
      </div>
    );
  });
}

/** La cola, en una línea: «Dr. Rosi → Dr. Ester». Para el detalle de la cita. */
function colaProfesionalesTexto(apt) {
  const turnos = [...(apt?.turns || [])].sort((a, b) => (a.order || 0) - (b.order || 0));
  if (!turnos.length) return null;
  return turnos
    .map((t) =>
      t.user?.name
        ? `${t.kind === 'enfermeria' ? 'Enf.' : 'Dr.'} ${t.user.name}`
        : t.kind === 'enfermeria'
          ? 'Enfermería (por tomar)'
          : 'Profesional'
    )
    .join(' → ');
}

// Formatea una fecha ISO usando los componentes de fecha (sin convertir a UTC).
const formatLocalDate = (iso) => {
  if (!iso) return '';
  const str = String(iso);
  const m = str.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (m) {
    const [, y, mo, d] = m;
    return `${d}/${mo}/${y}`;
  }
  const dt = new Date(str);
  return Number.isNaN(dt.getTime()) ? '' : dt.toLocaleDateString('es-EC');
};

// YYYY-MM-DD a partir de componentes locales (sin desfase UTC).
const toYmd = (d) => {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
};

const MONTH_NAMES = [
  'Enero', 'Febrero', 'Marzo', 'Abril', 'Mayo', 'Junio',
  'Julio', 'Agosto', 'Septiembre', 'Octubre', 'Noviembre', 'Diciembre',
];
const WEEKDAY_NAMES = ['Lun', 'Mar', 'Mié', 'Jue', 'Vie', 'Sáb', 'Dom'];

// Convierte HH:MM a minutos
const hhmmToMin = (s) => {
  if (!s) return null;
  const m = String(s).match(/^(\d{2}):(\d{2})$/);
  if (!m) return null;
  return Number(m[1]) * 60 + Number(m[2]);
};


export default function Appointments() {
  const navigate = useNavigate();
  const { crearPaciente, modalDuplicado } = useAltaPaciente();
  const [urlParams, setUrlParams] = useSearchParams();
  const { user, role, hasRole, activeClinic, clinics } = useAuth();
  // 'odontologia' va enumerada y no por 'doctor', que expande a todas las
  // especialidades: agendar se le abrió a ella, no al resto. Es espejo de la
  // ruta `POST /appointments` — si se cambia una, la otra también, o el botón
  // sale y lleva a un 403. MARKETING se sumó (sep-2026): agenda desde la agenda
  // como mostrador, igual que ya editaba y borraba.
  const canWrite = hasRole('admin', 'cajero', 'call_center', 'marketing', 'odontologia', 'odontologia_neurofocal');
  const isAdmin = hasRole('admin') || user?.isSuperAdmin;
  const canMarkAttended = !!user?.isSuperAdmin || hasRole('admin', 'marketing', 'cajero');
  const canChangeStatus = canMarkAttended || hasRole('call_center');
  // 'optica' no se expande desde 'doctor' en el cliente, por eso va aparte.
  const isDoctor = roleSatisfies(role, ['doctor']) || role === 'optica';
  /**
   * ODONTOLOGÍA EN LA AGENDA (sep-2026).
   *
   * El rol es de doctor y su agenda es la de cualquier especialidad: SOLO las
   * citas asignadas a él (su turno vigente o las que ya atendió), no la agenda
   * entera como mostrador. Lo que sí conserva es la pantalla de agenda —vista
   * de calendario, filtros y detalle de cita— para poder organizar sus citas;
   * `isDoctor` sigue mandando para lo CLÍNICO (Atender, iniciar consulta,
   * corregir).
   */
  const esOdontologia = role === 'odontologia' || role === 'odontologia_neurofocal';
  const isNurse = role === 'enfermero';
  const isCallCenter = role === 'call_center';
  // Marketing edita las citas "como administración" (sep-2026): es quien ya las
  // elimina, y el servidor le acepta el PUT igual que al mostrador.
  const isMarketing = role === 'marketing';
  const isReception = hasRole('admin', 'cajero', 'enfermero');
  // Quién puede lanzar el envío de recordatorios desde aquí. Son los mismos roles
  // que hacen los otros envíos masivos (ver routes/appointmentBlasts.js): si el
  // botón apareciera para más gente, llevaría a un 403.
  const puedeEnviarRecordatorios = hasRole('admin', 'marketing', 'call_center');
  // Quién puede ejecutar el flujo asistir → cobrar → derivar (requiere cobrar).
  const canCharge = hasRole('admin', 'cajero');
  /**
   * FACTURA DESDE LA AGENDA (oct-2026, en prueba): quien la tiene encendida
   * (User.canBill, lo decide el super admin) COBRA antes de asignar la atención,
   * con el formulario de Ventas, y cobra la receta como una venta de verdad. El
   * resto sigue como siempre.
   */
  const facturaEnAgenda = canCharge && !!user?.canBill;
  // { appointment, receta?: [{ product, quantity, name }], luegoAsignar?: bool }
  const [cobrarCita, setCobrarCita] = useState(null);
  /**
   * Quién trabaja con TODA la organización y no solo con su sede. No es lo mismo
   * que `canCharge`: el call center no cobra, pero atiende el teléfono de la
   * clínica entera —ve dónde está agendado un paciente y agenda donde le pidan—.
   * Usarlo aquí es lo que le devuelve el selector de sucursal, que con
   * `canCharge` se quedaba con las sedes de su usuario (casi siempre una).
   */
  const veTodaLaOrg = hasRole(...ROLES_TODA_LA_ORG);
  // El correo del paciente: admin, mostrador y quien atiende (espejo de la
  // capacidad `patients.email`, que es la que manda desde el servidor).
  const veCorreo = hasRole(...ROLES_VEN_CORREO);
  /**
   * Quién CORRIGE los datos del paciente desde la cita. Espejo del
   * `requireRole` de `PUT /patients/:id`; 'optica' va enumerada porque en el
   * cliente no expande desde 'doctor' (ver utils/roles.js). Los campos que ve
   * cada uno los decide el propio formulario, campo a campo.
   */
  const puedeEditarPaciente = hasRole('admin', 'cajero', 'call_center', 'doctor', 'optica', 'marketing');
  /**
   * QUIÉN PUEDE SALTAR DE LA CITA AL CHAT. Los roles con acceso a la bandeja
   * (espejo de la ruta /chats en App.jsx y Layout.jsx): el botón solo aparece
   * en citas agendadas DESDE EL CHAT (`apt.conversation`), y a donde lleva es
   * al deep link `/chats?chat=<id>` — si el chat ya no existe o es de otra
   * persona, la bandeja avisa con un toast y no se rompe nada.
   */
  const puedeVerChats = hasRole('admin', 'call_center', 'marketing');
  /**
   * QUIÉN LEE LAS OBSERVACIONES DEL PACIENTE desde la agenda. Espejo de los
   * roles de lectura de las rutas de observaciones (`GET /patients/:id/observations`
   * en routes/patients.js): si sale el botón, la API contesta; si cambia una,
   * cambia la otra, o el menú abriría un 403.
   */
  const veObservaciones = hasRole('admin', 'cajero', 'doctor', 'call_center', 'enfermero', 'marketing');

  const [appointments, setAppointments] = useState([]);
  // BLOQUEOS DE HORARIO DEL DÍA (vista lista): lo pide fetchAppointments y la
  // tabla muestra un recuadro en el horario bloqueado, para que quien agenda
  // vea de un vistazo dónde NO se puede citar (y por qué).
  const [bloquesDia, setBloquesDia] = useState([]);
  const [doctors, setDoctors] = useState([]);
  // Los del FILTRO de call center, marketing y super admin: de todas las empresas. Aparte de
  // `doctors`, que es el personal que se puede asignar a una cita.
  const [doctoresDeTodas, setDoctoresDeTodas] = useState([]);
  // Enfermeros de la sucursal, para poder nombrar un turno de enfermería en vez
  // de dejarlo abierto a todos.
  const [nurses, setNurses] = useState([]);
  const [patients, setPatients] = useState([]);
  const [services, setServices] = useState([]);
  const [loading, setLoading] = useState(true);
  const [modalOpen, setModalOpen] = useState(false);
  const [detailModal, setDetailModal] = useState(null);
  const [editing, setEditing] = useState(null);
  // Día y hora que tenía la cita al abrir el lápiz (ver `fechaMinForm`).
  const [editOriginal, setEditOriginal] = useState(null);
  const [form, setForm] = useState(emptyForm);
  // Para administración/caja contiene todas las sucursales de la organización;
  // para los demás roles se conserva el alcance de sus asignaciones.
  const [clinicasFiltro, setClinicasFiltro] = useState([]);
  /**
   * El FILTRO de la agenda: las agendas son por empresa (oct-2026), así que solo se
   * ofrecen las sucursales de la empresa activa; para mirar otra se cambia en el menú.
   * CALL CENTER, MARKETING (27-12-2026) Y EL SUPER ADMIN (28-12-2026) NO: ven
   * todas las citas sin depender del menú y acotan aquí por empresa o por sucursal.
   */
  const veTodasLasEmpresas = alcanzaTodasLasEmpresas(user, role);
  const empresaActiva = String(activeClinic?.company?._id || activeClinic?.company || '');
  const sucursalesDelFiltro = veTodasLasEmpresas || !empresaActiva
    ? clinicasFiltro
    : clinicasFiltro.filter((c) => String(c.company?._id || c.company || '') === empresaActiva);
  const appointmentClinics = (
    veTodaLaOrg && clinicasFiltro.length ? clinicasFiltro : (clinics || [])
  ).filter((c) => c.active !== false);
  const showClinicSelector = appointmentClinics.length > 1;
  // Mientras no se escoja sucursal no hay destino: los espacios de la agenda se
  // calculan con la sede activa como respaldo (ver `slotMinutes`), pero lo que
  // se guarda es lo que diga el selector.
  const destinationClinic = appointmentClinics.find(
    (c) => String(c._id) === String(form.clinic || activeClinic?._id)
  );
  // Los espacios pertenecen a la sucursal DESTINO, no necesariamente a la que
  // está activa en la sesión del cajero.
  const slotMinutes = Number(
    destinationClinic?.appointmentSlotMinutes ?? activeClinic?.appointmentSlotMinutes
  ) || 0;
  const [saving, setSaving] = useState(false);
  // Modal para asignar doctor al marcar 'asistida'
  const [assignModal, setAssignModal] = useState(null); // { appointment }
  /**
   * ¿A esta cita le falta el cobro? Solo con factura desde la agenda. Canje o
   * cortesía (valor 0) no tienen nada que facturar, ni la cita con TODO pagado
   * por adelantado (sesiones prepagadas: al asignar se gasta una sesión).
   */
  const citaSinCobrar = (apt) => {
    if (!facturaEnAgenda || !apt || (apt.cobro && apt.cobro.cubreTodo !== false) || apt.status === 'cancelada') return false;
    return !(apt.isCanje || apt.isCortesia || apt.agreedValue === 0 || apt.prepago?.todo);
  };
  /**
   * Recibir al paciente. COBRAR Y ASIGNAR VAN SEPARADOS (oct-2026): antes, con
   * factura desde la agenda, «Asignar atención» obligaba a pasar primero por el
   * cobro. Ahora se asigna directo y, si la cita no se ha cobrado, el modal lo
   * avisa (con un botón para cobrarla ahí mismo).
   */
  const abrirAsignacion = (apt) => {
    setAssignModal({ appointment: apt });
  };
  // Corregir el servicio y el valor de una cita, incluso ya completada. Es lo
  // único que mostrador puede tocar después de que el paciente fue atendido.
  const [serviceValueModal, setServiceValueModal] = useState(null); // cita
  // Ver (solo leer) lo que se escribió en una cita ya atendida.
  const [consultaModal, setConsultaModal] = useState(null); // cita
  // Ver (solo leer) TODOS los seguimientos de un paciente, sin salir de la agenda.
  const [seguimientosPaciente, setSeguimientosPaciente] = useState(null); // { patientId, nombre }
  /**
   * MODAL DE ACCIONES DEL ENFERMERO.
   *
   * En móvil los botones pequeños de la fila eran un blanco difícil (un iPhone
   * los pierde y el tap se va a la card, que no hacía nada). Ahora la CARD
   * entera abre este modal y las acciones viven dentro, con título grande y una
   * descripción de lo que hace cada una.
   */
  const [nurseActionModal, setNurseActionModal] = useState(null); // cita
  const [nurseWorking, setNurseWorking] = useState(false);
  // Corregir los datos del PACIENTE desde su propia cita, sin ir a Clientes.
  const [patientModal, setPatientModal] = useState(null); // id del paciente
  // LEER LA BITÁCORA DEL PACIENTE desde la cita (mostrador, sep-2026).
  // { patientId, nombre } | null.
  const [observacionesDe, setObservacionesDe] = useState(null);
  /**
   * AGENDAR LA CITA DERIVADA (sep-2026). El doctor marcó derivaciones (servicios
   * del catálogo) en su seguimiento; mostrador las ve con checks desde la cita y
   * aquí agenda la nueva — que queda enlazada a esta cita (`derivationOf`) y al
   * doctor que derivó (registro en Derivaciones + comisión).
   */
  const [derivacionModal, setDerivacionModal] = useState(null); // cita origen
  const [derivationOf, setDerivationOf] = useState(null); // id de la cita origen
  // Derivación escogida en el selector del formulario nuevo (nov-2026): { key, serviceItem, … }.
  const [derivacionElegida, setDerivacionElegida] = useState(null);
  // Si cambia el paciente (o se cierra el formulario), la derivación escogida ya no vale.
  useEffect(() => {
    if (!derivacionElegida) return;
    setDerivacionElegida(null);
    setDerivationOf(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [form.patient, modalOpen]);
  /**
   * EL MENÚ DE ACCIONES DE LA CITA.
   *
   * La fila tenía hasta diez botones a la vez y ninguno decía qué hace: uno
   * equivocado cancelaba, cobraba o borraba. Ahora la fila enseña UN solo
   * botón y al pulsarlo abre este menú con las acciones que LE CORRESPONDEN a
   * quien mira y al estado de la cita.
   *
   * Va en `position: fixed` (coordenadas del botón) y no dentro de la celda:
   * la tabla hace scroll en `md:overflow-x-auto` y un menú absoluto se
   * recorta contra el contenedor. Se cierra al tocar fuera, al hacer scroll y
   * al elegir una acción.
   */
  const [menuCita, setMenuCita] = useState(null);
  /**
   * Filtros secundarios plegados EN EL MÓVIL (en pantalla grande siempre se ven).
   * Desplegados ocupaban media pantalla y empujaban las citas —que es a lo que
   * se entra— fuera de la vista. Lo que queda siempre a mano es lo que se usa
   * en cada visita: el buscador y el día.
   */
  const [filtrosAbiertos, setFiltrosAbiertos] = useState(false);
  /**
   * EL EXCEL: qué se descarga.
   *
   * `excelModal` abre el selector; `rangoExcel` es null cuando se exporta lo que
   * hay en pantalla y { desde, hasta } cuando se pide un rango. Nació de que el
   * botón bajaba SOLO el día que se estaba viendo, y lo que se necesita para
   * cuadrar el mes —o la quincena— es un rango.
   */
  const [excelModal, setExcelModal] = useState(false);
  const [rangoExcel, setRangoExcel] = useState(null);
  const [bajandoExcel, setBajandoExcel] = useState(false);
  /**
   * «¿DOCTOR O TERAPEUTA?» (sep-2026).
   *
   * El modal del doctor «también terapeuta»: guarda la cita que va a atender
   * hasta que escoja con cuál gorra. La elección no cambia su turno (sigue
   * siendo el mismo profesional): cambia QUÉ PANTALLAS se abren y con qué
   * sombrero queda sellado lo que escriba.
   */
  const [elegirGorra, setElegirGorra] = useState(null);
  /**
   * «QUIÉN ATIENDE» SIN ENFERMERÍA. En una cita con varios turnos esa columna
   * es la cadena entera («Dr. A → Dr. B → Enf. C»), y el autofiltro de Excel
   * hace una entrada por cada COMBINACIÓN: quien quiere ver las citas de un
   * médico acaba marcando diez casillas que solo se diferencian en quién puso
   * el suero. Dejando fuera a enfermería, esas diez son una.
   *
   * Se RECUERDA entre descargas: quien lo quiere así lo quiere siempre, y es
   * una casilla que, si no, habría que volver a marcar cada vez.
   */
  const [sinEnfermeriaExcel, setSinEnfermeriaExcel] = useState(
    () => localStorage.getItem('agenda.excel.sinEnfermeria') === '1'
  );
  // Modal de finalización de enfermería (cita reclamada por el enfermero)
  const [filter, setFilter] = useState({
    startDate: '',
    endDate: '',
    status: '',
    isFirstVisit: '',
    clinic: '',
    // VARIOS servicios a la vez (ids del catálogo de la agenda). Vacío = sin filtro.
    services: [],
    excludedServices: [],
    // FILTRO POR DOCTOR (id). Vacío = todos.
    doctor: '',
    timeFrom: '',
    timeTo: '',
    patientQuery: '',
    // EL SUERO DE ENFERMERÍA (sep-2026): 'por_asignar' (falta asignar suero) o
    // 'aplazado' (suero pendiente). Vacío = todas.
    serumStatus: '',
  });
  const patientQueryDebounced = useDebounce(filter.patientQuery, 300);
  /**
   * BANDEJAS POR ESTADO: pendientes → en atención → finalizadas.
   *
   * Un día con treinta citas se leía como una sola lista donde todo estaba
   * mezclado: la que hay que llamar, la que ya está en el consultorio y la que
   * terminó hace dos horas. Enfermería, que es quien más pasa por aquí, tenía
   * que ir estado por estado con la vista. Ahora la lista enseña UNA bandeja a
   * la vez y el trabajo pendiente no comparte pantalla con el ya hecho.
   *
   * «Todas» no es decorativa: las canceladas y las que no asistieron no caben en
   * ninguna de las tres y sin ella desaparecerían de la agenda de mostrador.
   *
   * Quien ATIENDE entra por «Pendientes», que es su cola. Mostrador entra por
   * «Todas»: su trabajo es la agenda entera, y abrirle una vista recortada se
   * leería como que faltan citas.
   *
   * LAS BANDEJAS SON DE ENFERMERÍA (sep-2026): son sub-estados de SU trabajo
   * (nadie la ha tomado / la está atendiendo / su parte ya se cerró) y el resto
   * de la agenda ni las ve — mostrador y administración ya llevan su propio
   * control por estado de la cita, y los botones solo les ocupaban sitio.
   */
  /**
   * LOS DOCTORES TAMBIÉN (oct-2026): todas las especialidades y óptica, con las
   * burbujas Pendientes / Asistidas / Completadas por SU turno (ver
   * `bandejaDe`). Como el enfermero, entran por «Pendientes», que es su cola.
   */
  const usaBandejas = isNurse || isDoctor;
  const bandejasDelRol = isDoctor ? BANDEJAS_DOCTOR : BANDEJAS;
  const [bandeja, setBandeja] = useState(usaBandejas ? 'pendiente' : 'todas');

  /**
   * BURBUJAS DE ESTADO para marketing, call center, cajero y administración
   * (sep-2026): los filtros rápidos de antes, de vuelta, pero por el ESTADO de
   * la cita y SOLO para esos roles. El enfermero conserva SUS bandejas intactas
   * y el resto de roles no las pidió. La burbuja filtra en el navegador sobre
   * el día ya cargado (igual que la bandeja de enfermería), así que los
   * contadores siempre reflejan TODO el día, no la burbuja abierta.
   */
  const veBurbujasEstado = hasRole('admin', 'cajero', 'call_center', 'marketing');
  const [burbujaEstado, setBurbujaEstado] = useState('');
  // Id del que mira, para decidir su bandeja: lo que para él está pendiente es
  // lo que todavía no ha tomado, no lo que la cita diga de sí misma.
  const miId = String(user?.id || user?._id || '');
  // Quien atiende entra directo a la lista del día. Los doctores pueden cambiar
  // al calendario para localizar visitas pasadas o futuras por fecha.
  const [view, setView] = useState((isDoctor && !esOdontologia) || isNurse ? 'list' : 'calendar'); // 'calendar' | 'list'
  // Mes visible en la vista calendario
  const [calMonth, setCalMonth] = useState(() => {
    const d = new Date();
    return new Date(d.getFullYear(), d.getMonth(), 1);
  });
  // Día seleccionado en la vista lista (YYYY-MM-DD). La lista muestra solo ese día.
  const [listDay, setListDay] = useState(() => {
    const d = new Date();
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  });
  const [doctorSearchResults, setDoctorSearchResults] = useState([]);
  const [doctorSearchPage, setDoctorSearchPage] = useState(0);
  const [doctorSearchHasMore, setDoctorSearchHasMore] = useState(false);
  const [doctorSearchLoading, setDoctorSearchLoading] = useState(false);
  const [doctorSearchError, setDoctorSearchError] = useState(false);
  const [patientSearch, setPatientSearch] = useState('');
  const [showPatientList, setShowPatientList] = useState(false);
  const [patientSearchLoading, setPatientSearchLoading] = useState(false);
  const [patientSearchError, setPatientSearchError] = useState(false);
  // Impide que una respuesta lenta de una búsqueda anterior reemplace a la
  // respuesta del texto que el usuario tiene escrito en este momento.
  const patientRequestRef = useRef(0);

  /**
   * ALTA DEL PACIENTE DESDE LA PROPIA CITA.
   *
   * El paciente que llama por primera vez no está registrado y a mostrador le
   * tocaba dos viajes: primero Clientes para darlo de alta, luego la agenda
   * para citarlo. Ahora la casilla «Paciente nuevo» abre en el propio modal el
   * MISMO formulario de registro (PatientFields, con sus reglas por rol y el
   * SRI) y al guardar se crean las dos cosas en un solo paso.
   */
  const [pacienteNuevo, setPacienteNuevo] = useState(false);
  const [patientForm, setPatientForm] = useState(emptyPatientForm);
  const [patientTelefonos, setPatientTelefonos] = useState('');

  const [now, setNow] = useState(Date.now());
  const [timeUpModal, setTimeUpModal] = useState(null);
  const notifiedRef = useRef(new Set());

  /**
   * SECUENCIA DE PETICIONES.
   *
   * Sin esto, la lista enseñaba citas de OTRO día. Dos formas, las dos reales:
   *
   *  1. Respuestas fuera de orden. Se pulsa «día siguiente» dos veces seguidas y
   *     salen dos peticiones; si la primera tarda más que la segunda, llega
   *     DESPUÉS y pisa la lista buena. La pantalla se queda con las citas de un
   *     día que ya nadie está mirando.
   *  2. El día se quedaba en blanco mientras cargaba: como `loading` solo se
   *     apagaba y nunca se volvía a encender, entre pulsar y recibir se seguían
   *     viendo las citas del día anterior como si fueran las nuevas.
   *
   * Cada petición se numera y solo la ÚLTIMA puede escribir en el estado.
   */
  const peticionRef = useRef(0);
  /**
   * A QUÉ CORRESPONDE lo que hay pintado ahora mismo.
   *
   * El «Cargando…» solo se enseña cuando cambia el PERIODO que se mira (otro
   * día, otro mes, otra vista): ahí lo que está en pantalla es de otro momento y
   * dejarlo puesto es justo el error que se venía a arreglar.
   *
   * En un refresco del MISMO periodo —una tecla en el buscador, un evento de
   * socket— la lista se queda a la vista. Vaciarla en cada pulsación hacía
   * parpadear la tabla mientras se escribe el nombre de un paciente.
   */
  const periodoRef = useRef(null);

  const fetchAppointments = async () => {
    const miTurno = ++peticionRef.current;
    const periodo = view === 'calendar'
      ? `mes:${calMonth.getFullYear()}-${calMonth.getMonth()}`
      : `dia:${listDay}`;
    if (periodoRef.current !== periodo) {
      periodoRef.current = periodo;
      setLoading(true);
    }
    try {
      // Parámetros que comparten las dos lecturas.
      const baseParams = {};
      if (filter.isFirstVisit) baseParams.isFirstVisit = filter.isFirstVisit;
      if (patientQueryDebounced.trim()) baseParams.q = patientQueryDebounced.trim();
      if (filter.status) baseParams.status = filter.status;
      // Filtros de servicio (VARIOS) y de doctor: en la lista se re-aplican en
      // el navegador, pero en el calendario son los que cuentan, así que
      // viajan al servidor (el endpoint los acepta separados por coma).
      if (filter.services?.length) baseParams.service = filter.services.join(',');
      if (filter.excludedServices?.length) baseParams.excludeService = filter.excludedServices.join(',');
      if (filter.doctor) baseParams.doctor = filter.doctor;
      const firstBlockDay = view === 'calendar'
        ? toYmd(new Date(calMonth.getFullYear(), calMonth.getMonth(), 1)) : listDay;
      const lastBlockDay = view === 'calendar'
        ? toYmd(new Date(calMonth.getFullYear(), calMonth.getMonth() + 1, 0)) : listDay;
      if (!isNurse) {
        api.get('/time-blocks', { params: { startDate: firstBlockDay, endDate: lastBlockDay, clinic: (veTodasLasEmpresas && filter.clinic) || 'all' } })
          .then((res) => { if (miTurno === peticionRef.current) setBloquesDia(res.data || []); })
          .catch(() => { if (miTurno === peticionRef.current) setBloquesDia([]); });
      } else {
        setBloquesDia([]);
      }
      if (view === 'calendar') {
        /**
         * EL CALENDARIO NO NECESITA LAS CITAS, solo sus CONTEOS.
         *
         * La cuadrícula del mes pinta por día el total y los contadores por
         * estado —nada más—. Antes traía TODAS las citas del mes con paciente,
         * doctor, turnos y servicios poblados para contarlas aquí: megas de
         * JSON y una espera enorme cada vez que se entraba a la agenda. Ahora
         * pide el resumen ligero (`/appointments/calendar-summary`, que baja
         * solo fecha y estado de cada cita) y la vista lista, que sí abre el
         * día completo, sigue pidiendo `/appointments`.
         */
        const first = new Date(calMonth.getFullYear(), calMonth.getMonth(), 1);
        const last = new Date(calMonth.getFullYear(), calMonth.getMonth() + 1, 0);
        const res = await api.get('/appointments/calendar-summary', {
          params: {
            ...baseParams,
            startDate: toYmd(first),
            endDate: toYmd(last),
            // El filtro de sucursal lo aplica el servidor (la vista unificada
            // sigue siendo la de «todas» cuando no se elige ninguna).
            clinic: filter.clinic || 'all',
          },
        });
        // Llegó tarde: ya hay otra petición más nueva en marcha.
        if (miTurno !== peticionRef.current) return;
        setCalResumen(res.data || []);
        return;
      }
      // Lista = un solo día (navegable por flechas).
      const params = { ...baseParams, startDate: listDay, endDate: listDay };
      // Vista unificada: trae las citas de TODAS las sucursales del usuario para que
      // ninguna quede oculta por la sucursal activa (la cita puede tener otra
      // "sucursal destino"). Cada tarjeta muestra a qué sucursal pertenece.
      params.clinic = 'all';
      const res = await api.get('/appointments', { params });
      // Llegó tarde: ya hay otra petición más nueva en marcha (o resuelta). Su
      // respuesta es de un día que el usuario ya dejó atrás.
      if (miTurno !== peticionRef.current) return;
      const list = (res.data || []).map((a) => ({
        ...a,
        status: normalizeStatus(a.status),
      }));
      setAppointments(list);
    } catch (err) {
      if (miTurno !== peticionRef.current) return;
      // Con el MOTIVO (oct-2026): un «Error al cargar citas» a secas no dejaba
      // saber por qué fallaba solo para una doctora; el servidor sí lo manda.
      const detalle = err.response?.data?.error || err.message || '';
      toast.error(detalle ? `Error al cargar citas: ${detalle}` : 'Error al cargar citas');
      console.error('[agenda] Error al cargar citas', err.response?.status, err.response?.data || err);
    } finally {
      if (miTurno === peticionRef.current) setLoading(false);
    }
  };

  const fetchDoctors = async () => {
    try {
      const res = await api.get('/users/doctors');
      setDoctors(res.data);
    } catch {
      // silent
    }
    if (!veTodasLasEmpresas) return;
    try {
      const res = await api.get('/users/doctors', { params: { clinic: 'all' } });
      setDoctoresDeTodas(res.data || []);
    } catch {
      // Sin ellos, el filtro ofrece los de la sucursal activa.
    }
  };
  const doctoresDelFiltro = veTodasLasEmpresas && doctoresDeTodas.length ? doctoresDeTodas : doctors;

  /**
   * SUCURSALES PARA EL FILTRO.
   *
   * `clinics` (del contexto) son solo las ASIGNADAS al usuario, y el cajero
   * suele tener una sola: por eso el filtro por sucursal no le aparecía nunca.
   * Mostrador y administración piden aquí la lista completa de la organización
   * —solo nombres, ver `scope=names` en clinicController—; el resto de roles se
   * queda con las suyas, como hasta ahora.
   */
  const fetchClinicasFiltro = async () => {
    // Marketing también (dic-2026): su agenda, como la del call center, es la de todas las
    // empresas, así que el filtro ofrece todas las sucursales y no solo las asignadas.
    if (!veTodaLaOrg && !veTodasLasEmpresas) { setClinicasFiltro(clinics || []); return; }
    try {
      const res = await api.get('/clinics', { params: { scope: 'names' } });
      setClinicasFiltro(res.data || []);
    } catch {
      // Sin la lista completa se sigue pudiendo filtrar por las propias.
      setClinicasFiltro(clinics || []);
    }
  };

  /**
   * LA SUCURSAL ACTIVA MANDA EL FILTRO INICIAL.
   *
   * El selector del menú lateral cambia `activeClinic`. La agenda carga la
   * información visible de la organización, pero debe abrirse mostrando la
   * sucursal que el usuario acaba de escoger, no una mezcla de sedes. Se
   * sincroniza solo cuando cambia la sede activa: así el usuario todavía puede
   * elegir manualmente «Todas las sucursales» sin que cada render le pise esa
   * selección.
   */
  useEffect(() => {
    // ODONTOLOGÍA no arranca filtrando por su sede activa: sus citas pueden
    // vivir en cualquiera de las sedes donde trabaja, y un filtro
    // preseleccionado dejaría fuera las de las demás.
    if (esOdontologia) return;
    /**
     * CALL CENTER Y MARKETING ARRANCAN SIN FILTRO DE SUCURSAL (sep-2026), y el super
     * admin también (28-12-2026).
     *
     * El sistema les ponía la sucursal activa en el filtro al entrar, y para
     * ellos era una molestia más que una ayuda: agendan y consultan para TODAS
     * las sedes —esa es su función— y el filtro preseleccionado escondía las
     * citas de las demás sin que nadie lo pidiera. El resto de roles conserva
     * el comportamiento: quien trabaja en una sede entra mirando su sede.
     */
    if (veTodasLasEmpresas) return;
    /**
     * LOS DOCTORES TAMPOCO (sep-2026, reporte real): a las doctoras de
     * cosmetología —que atienden en varias sedes— el sistema les ponía la
     * sucursal activa en el filtro, pero el desplegable de sucursal NO SE LES
     * MUESTRA (los filtros de sucursal/servicio/doctor son de quien agenda).
     * Resultado: un filtro INVISIBLE. Las citas que les agendaban con
     * «sucursal destino» distinta no aparecían en su agenda, y el único
     * arreglo era «Limpiar filtros» — que el usuario no sabía para qué
     * servía, porque los desplegables que veía decían «todas». La agenda del
     * doctor ya trae solo SUS citas (filtroCitasDelDoctor en el servidor);
     * recortarlas por sede solo las esconde.
     */
    if (isDoctor) return;
    /**
     * NI ENFERMERÍA (nov-2026, Karla). El servidor ya le manda SOLO las citas de su sede de
     * trabajo (la que eligió; ver `sedeDeEnfermeria` en appointmentController, la misma de
     * sus avisos). Recortar aquí además por la sede de ESTA sesión era otro filtro invisible:
     * con una sesión vieja de Central (abierta desde el navegador de Facebook) escondía las
     * citas de Extensión que el servidor sí le enviaba, y la bandeja salía en cero.
     */
    if (isNurse) return;
    const propia = activeClinic?._id;
    if (!propia) return;
    setFilter((f) => (String(f.clinic) === String(propia) ? f : { ...f, clinic: propia }));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeClinic?._id]);

  /**
   * UNA SUCURSAL DE OTRA EMPRESA NO SE QUEDA EN EL FILTRO (dic-2026) al cambiar de empresa
   * en el menú. A call center, marketing y super admin no les aplica: su filtro es de todas.
   */
  useEffect(() => {
    if (veTodasLasEmpresas) return;
    if (!filter.clinic || !empresaActiva || !clinicasFiltro.length) return;
    if (!sucursalesDelFiltro.some((c) => String(c._id) === String(filter.clinic))) {
      setFilter((f) => ({ ...f, clinic: '' }));
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [empresaActiva, clinicasFiltro, filter.clinic]);

  const fetchNurses = async () => {
    try {
      const res = await api.get('/users/nurses');
      setNurses(res.data);
    } catch {
      // silent: sin la lista, el turno sigue pudiendo quedar abierto a todos.
    }
  };

  const fetchServices = async () => {
    try {
      /**
       * EL CATÁLOGO DE LA AGENDA, no el inventario.
       *
       * El filtro «por servicio» enseñaba los productos del inventario, que la
       * clínica ya no usa para esto: lo que se elige al agendar una cita es un
       * `appointment-service-item`, y por ese campo se filtra de verdad. Con el
       * listado viejo el usuario veía «Dermatitis» en el filtro y la agenda no
       * encontraba ni una cita.
       */
      const res = await api.get('/appointment-service-items', veTodasLasEmpresas ? { params: { clinic: 'all' } } : undefined);
      setServices(Array.isArray(res.data) ? res.data : []);
    } catch {
      // silent
    }
  };

  /**
   * Lo que ofrece el filtro de servicio. A call center, marketing y super admin, SIEMPRE los servicios de
   * todas las empresas (27-12-2026, a petición suya), sin depender de la empresa del menú ni
   * de la del filtro. El mismo nombre sale una sola vez y filtra las citas de todas.
   */
  const serviciosDelFiltro = useMemo(() => {
    if (!veTodasLasEmpresas) return services;
    const vistos = new Set();
    return services.filter((s) => {
      if (vistos.has(s.name)) return false;
      vistos.add(s.name);
      return true;
    });
  }, [veTodasLasEmpresas, services]);

  useEffect(() => {
    fetchDoctors();
    fetchNurses();
    fetchServices();
    fetchClinicasFiltro();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  /**
   * BUSCADOR DE PACIENTES DE LA CITA.
   *
   * Antes la agenda descargaba solo los 1.000 pacientes más recientes y
   * filtraba ese recorte en el navegador. Un paciente más antiguo seguía
   * apareciendo en Clientes —que sí busca en el servidor—, pero aquí era
   * imposible encontrarlo incluso escribiendo su cédula exacta.
   *
   * Ahora cada texto se busca en la colección completa mediante el mismo
   * endpoint de Clientes. El pequeño debounce evita una petición por tecla y el
   * número de turno evita que respuestas fuera de orden pinten resultados viejos.
   */
  useEffect(() => {
    const miTurno = ++patientRequestRef.current;
    if (!modalOpen || form.patient || pacienteNuevo) {
      setPatientSearchLoading(false);
      return undefined;
    }

    const controller = new AbortController();
    const search = patientSearch.trim();
    setPatientSearchLoading(true);
    setPatientSearchError(false);

    const timer = setTimeout(async () => {
      try {
        const res = await api.get('/patients', {
          params: { limit: 30, ...(search ? { search } : {}) },
          signal: controller.signal,
        });
        if (miTurno !== patientRequestRef.current) return;
        setPatients(res.data?.patients || []);
      } catch {
        if (miTurno !== patientRequestRef.current || controller.signal.aborted) return;
        setPatients([]);
        setPatientSearchError(true);
      } finally {
        if (miTurno === patientRequestRef.current) setPatientSearchLoading(false);
      }
    }, 250);

    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [modalOpen, patientSearch, form.patient, pacienteNuevo]);

  useEffect(() => {
    fetchAppointments();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [view, filter.status, filter.isFirstVisit, filter.services, filter.excludedServices, filter.doctor, filter.clinic, patientQueryDebounced, calMonth, listDay]);

  // La lista carga solo un día y el calendario solo un mes. Esta búsqueda
  // consulta todas las fechas, con el mismo alcance de turnos del doctor.
  useEffect(() => {
    const q = filter.patientQuery.trim();
    if (!isDoctor || q.length < 2) {
      setDoctorSearchResults([]);
      setDoctorSearchHasMore(false);
      setDoctorSearchLoading(false);
      setDoctorSearchError(false);
      return undefined;
    }
    const controller = new AbortController();
    setDoctorSearchLoading(true);
    setDoctorSearchError(false);
    if (doctorSearchPage === 0) setDoctorSearchResults([]);
    const timer = setTimeout(async () => {
      try {
        const res = await api.get('/appointments/doctor-search', {
          params: { q, page: doctorSearchPage }, signal: controller.signal,
        });
        if (controller.signal.aborted) return;
        const rows = (res.data?.appointments || []).map((a) => ({
          ...a, status: normalizeStatus(a.status),
        }));
        setDoctorSearchResults((prev) => doctorSearchPage === 0 ? rows : [...prev, ...rows]);
        setDoctorSearchHasMore(!!res.data?.hasMore);
      } catch {
        if (!controller.signal.aborted) setDoctorSearchError(true);
      } finally {
        if (!controller.signal.aborted) setDoctorSearchLoading(false);
      }
    }, doctorSearchPage === 0 ? 300 : 0);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [isDoctor, filter.patientQuery, doctorSearchPage]);

  /**
   * Tiempo real: cuando llega un cambio de cita, refrescar la lista.
   *
   * VA POR REF, y no directo. `useSocketEvent` se suscribe UNA vez (sus `deps`
   * están vacías) y se quedaba con el `fetchAppointments` del PRIMER render —el
   * que tiene dentro `listDay = hoy` y la vista inicial—. Resultado: el usuario
   * abría el día 12, alguien tocaba cualquier cita en la clínica, y la lista se
   * repintaba sola con las citas de HOY sin que él hubiera hecho nada. Ese era el
   * «me muestra citas que no son de ese día».
   *
   * La ref siempre apunta a la función del render actual, así que el refresco
   * recarga el día que se está mirando.
   */
  const fetchRef = useRef(fetchAppointments);
  fetchRef.current = fetchAppointments;
  const { connected: agendaConnected } = useSocket();
  useEffect(() => {
    if (agendaConnected) fetchRef.current();
  }, [agendaConnected]);
  useEffect(() => {
    if (!isNurse) return undefined;
    const refresh = () => { if (document.visibilityState !== 'hidden') fetchRef.current(); };
    const timer = setInterval(refresh, 30000);
    window.addEventListener('focus', refresh);
    document.addEventListener('visibilitychange', refresh);
    return () => {
      clearInterval(timer);
      window.removeEventListener('focus', refresh);
      document.removeEventListener('visibilitychange', refresh);
    };
  }, [isNurse, activeClinic?._id]);
  /**
   * RECARGA AGRUPADA Y EN PAUSA CON LA PESTAÑA OCULTA.
   *
   * Cada cambio de CUALQUIER cita de la sucursal recargaba la agenda entera en
   * TODAS las pantallas abiertas, una vez por evento: un reagendamiento masivo o
   * una mañana movida eran decenas de recargas seguidas, y en una PC modesta con
   * internet débil la agenda no terminaba de asentarse. Ahora los eventos que
   * llegan juntos se convierten en UNA recarga, y una pestaña oculta no recarga:
   * se pone al día al volver a ella.
   */
  const refetchTimerRef = useRef(null);
  const staleWhileHiddenRef = useRef(false);
  const scheduleRefetch = () => {
    clearTimeout(refetchTimerRef.current);
    if (document.visibilityState === 'hidden') {
      staleWhileHiddenRef.current = true;
      return;
    }
    refetchTimerRef.current = setTimeout(() => fetchRef.current(), 400);
  };
  useEffect(() => {
    const onVisible = () => {
      if (document.visibilityState === 'hidden' || !staleWhileHiddenRef.current) return;
      staleWhileHiddenRef.current = false;
      fetchRef.current();
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      document.removeEventListener('visibilitychange', onVisible);
      clearTimeout(refetchTimerRef.current);
    };
  }, []);
  useSocketEvent('appointment:created', scheduleRefetch);
  useSocketEvent('appointment:updated', scheduleRefetch);
  useSocketEvent('appointment:deleted', scheduleRefetch);
  useSocketEvent('appointment:assigned', scheduleRefetch);
  useSocketEvent('appointment:claimed', scheduleRefetch);
  useSocketEvent('appointments:refresh', scheduleRefetch);
  // BLOQUEOS: creado/editado/borrado desde Bloques o por marketing → recargar
  // los del período visible sin esperar a que el usuario refresque a mano.
  useSocketEvent('timeblock:changed', scheduleRefetch);

  /**
   * Reloj del aviso de «tiempo de consulta finalizado».
   *
   * Antes era un tic de UN SEGUNDO para todos los roles, y cada tic repintaba la
   * agenda entera (miles de líneas, todas las citas del día): en una PC modesta
   * la página no paraba de trabajar aunque nadie la tocara. El aviso solo existe
   * para quien lleva cronómetro (doctores, no enfermería), y una precisión de
   * 15 s le sobra. El cronómetro que se ve dentro del aviso cuenta por su cuenta
   * (ver CronometroTurno) sin arrastrar a la página.
   */
  useEffect(() => {
    if (!isDoctor || isNurse) return undefined;
    const id = setInterval(() => setNow(Date.now()), 15 * 1000);
    return () => clearInterval(id);
  }, [isDoctor, isNurse]);

  /**
   * Aviso de «tiempo de consulta finalizado».
   *
   * Tenía dos fallos que lo hacían saltar cuando no tocaba:
   *
   *  1. SIN HORA DE FIN saltaba SIEMPRE, al instante. `hhmmToMin('')` devuelve
   *     null y `null - startMin` da un número NEGATIVO, así que la condición se
   *     cumplía en el primer tic. Y la hora de fin se quitó del formulario de
   *     agendar, o sea que le pasaba a TODAS las citas nuevas. Sin duración
   *     programada no hay nada que avisar.
   *  2. Le salía al SEGUNDO doctor con el reloj del primero, porque
   *     `consultationStartedAt` es de la cita entera. Ahora se mide desde que
   *     empezó SU turno, y solo se avisa a quien tiene el turno vigente —
   *     nunca a enfermería, que no lleva cronómetro.
   */
  useEffect(() => {
    if (!isDoctor || isNurse) return;
    appointments.forEach((apt) => {
      if (apt.consultationEndedAt || apt.status === 'completada') return;
      // Solo a quien le toca ahora.
      if (String(apt.currentTurnUser?._id || apt.currentTurnUser || '') !== String(user?.id)) return;

      const startMin = hhmmToMin(apt.startTime);
      const endMin = hhmmToMin(apt.endTime);
      if (startMin == null || endMin == null || endMin <= startMin) return;

      const inicio = inicioDeMiTurno(apt);
      if (!inicio) return;

      const durationMs = (endMin - startMin) * 60 * 1000;
      if (now - inicio >= durationMs && !notifiedRef.current.has(apt._id)) {
        notifiedRef.current.add(apt._id);
        setTimeUpModal(apt);
      }
    });
  }, [now, appointments, isDoctor, isNurse, user?.id]);

  /**
   * De una cita COMPLETADA, mostrador corrige lo del cobro: el lápiz le abre
   * «Cambiar servicio y valor» (ver `openEdit`). Antes el lápiz simplemente no
   * aparecía y había que llamar a un administrador para cada cobro que no
   * cuadraba.
   */
  const canEdit = (apt) => {
    /**
     * QUIEN ATIENDE NO EDITA LA CITA.
     *
     * El doctor asignado tenía el lápiz («es su cita») y con él el formulario
     * entero: fecha, hora, servicio, paciente y precio de una visita que además
     * suele ser la suya. Eso es trabajo de mostrador, no clínico — lo suyo es la
     * ficha— y el botón, ahí puesto, invitaba a tocarlo. El servidor aplica la
     * misma regla (`updateAppointment`), así que esto solo evita el intento.
     *
     * MARKETING (sep-2026): edita "como administración" — la ruta y el
     * controlador ya le aceptan el PUT y las cerradas, como a quien ya le dio
     * el borrado.
     */
    if (!isAdmin && !canCharge && !isCallCenter && !isMarketing) return false;
    if (apt.status === 'completada') return isAdmin || canCharge || isMarketing;
    return true;
  };

  /**
   * VER LO QUE SE ESCRIBIÓ EN LA CITA (receta, diagnóstico, indicaciones).
   *
   * Los MISMOS roles que ya entran a los seguimientos del paciente, no los de la
   * agenda, que son más: esto es historia clínica. El call center y marketing
   * ven la agenda pero no los seguimientos en ninguna otra pantalla, y el
   * servidor tampoco se los daría (ver la ruta `by-appointment`).
   */
  const veSeguimientos = isAdmin || canCharge || isDoctor || isNurse;
  const puedeVerConsulta = (apt) =>
    veSeguimientos && ['asistida', 'completada'].includes(apt.status);

  // Cita que se está editando: hace falta su estado real (no solo el del
  // formulario) para saber si el doctor todavía se puede reasignar.
  const editingAppointment = editing ? appointments.find((a) => a._id === editing) : null;
  // Una vez atendida, el doctor queda fijo: la consulta y su comisión ya son
  // suyas. El backend aplica la misma regla; esto solo evita el intento.
  const doctorLocked =
    !!editingAppointment?.doctor &&
    (editingAppointment.status === 'completada' || !!editingAppointment.consultationEndedAt);

  /**
   * EDITAR UNA CITA QUE YA PASÓ (oct-2026). El «no antes de hoy» es para
   * AGENDAR o MOVER una cita, no para corregirla: a quien se le olvidó poner el
   * valor o los servicios y vuelve al día siguiente, el `min` de hoy le
   * invalidaba la fecha que la cita ya tenía —el navegador no dejaba guardar— y
   * la única salida era moverla de día y hora, que es justo lo que no había que
   * tocar. Ahora el día y la hora ORIGINALES siempre valen; cambiarlos a otro
   * momento pasado sigue bloqueado, aquí y en el servidor (`updateAppointment`).
   */
  const hoyEc = todayEc();
  const conservaFecha = !!editing && !!editOriginal && form.date === editOriginal.date;
  const fechaMinForm = conservaFecha ? undefined : hoyEc;
  const horaMinForm =
    form.date === hoyEc && !(conservaFecha && form.startTime === editOriginal.startTime)
      ? nowEcHHMM()
      : undefined;

  const openNew = () => {
    setEditing(null);
    setDerivationOf(null);
    /**
     * LA SUCURSAL SE ESCOGE, NO SE HEREDA.
     *
     * Venía puesta la sucursal activa, y con caja mirando la agenda de toda la
     * organización eso era una trampa: el campo ya decía algo razonable, nadie
     * lo tocaba, y la cita acababa agendada en la sede equivocada. La cita mal
     * ubicada no se ve hasta que el paciente llega a la otra puerta y allí no
     * hay nadie esperándolo. Se abre en blanco y es obligatoria.
     */
    /**
     * QUIEN ATIENDE SE AGENDA A SÍ MISMO por defecto.
     *
     * Odontología agenda para poner el control de SU paciente a quince días, y
     * si el campo sale vacío la cita nace sin dueño: no aparece en su bandeja y
     * hay que repartirla otra vez en el mostrador, que es justo el paso que se
     * quería ahorrar. Mostrador y call center siguen empezando en blanco —ellos
     * no atienden a nadie— y el campo se puede cambiar igual.
     */
    setForm({ ...emptyForm, ...(isDoctor ? { attendant: miId } : {}) });
    setPatients([]);
    setPatientSearch('');
    setPatientSearchError(false);
    setPacienteNuevo(false);
    setPatientForm(emptyPatientForm);
    setPatientTelefonos('');
    setModalOpen(true);
  };

  /**
   * Del formulario de edición a «Asignar atención», que es donde vive la cola de
   * atención y el suero. Se cierra el formulario a propósito: los dos modales
   * escriben sobre la misma cita y dejarlos abiertos a la vez haría que guardar
   * el de atrás pisara lo que acaba de guardar el de delante.
   */
  const abrirAsignacionDesdeEdicion = () => {
    const apt = appointments.find((a) => String(a._id) === String(editing));
    if (!apt) return;
    setModalOpen(false);
    abrirAsignacion(apt);
  };

  /**
   * Del lápiz a «Cambiar servicio y valor»: el valor de una cita existente no se
   * edita en este formulario (va por su puerta auditada, válida en cualquier
   * estado y fecha), y quien abría el lápiz para ponerlo no lo encontraba.
   * Mismo motivo que arriba para cerrar el formulario.
   */
  const abrirValorDesdeEdicion = () => {
    const apt = appointments.find((a) => String(a._id) === String(editing));
    if (!apt) return;
    setModalOpen(false);
    setServiceValueModal(apt);
  };

  /**
   * AGENDAR UNA CITA DERIVADA (sep-2026): abre el formulario NUEVO ya lleno con
   * el paciente de la cita origen y el servicio que el doctor derivó. Al guardar
   * viaja `derivationOf`, con el que el servidor enlaza la cita nueva con la
   * derivación y acredita al doctor que la hizo.
   */
  const agendarDerivada = (aptOrigen, servicio) => {
    abrirNuevaConPaciente(aptOrigen.patient, {
      derivationOf: aptOrigen._id,
      serviceItem: servicio?.serviceItem
        ? { _id: servicio.serviceItem, name: servicio.name || '' }
        : null,
    });
    setDerivacionModal(null);
  };

  /**
   * NUEVA CITA PARA UN PACIENTE YA CONOCIDO (oct-2026): desde una cita de la
   * agenda («Agendar otra cita») o desde su perfil (`?nuevaCita=<id>`). Abre el
   * formulario NUEVO —no el de reagendar, que mueve la cita que ya existe— con
   * el paciente ya escogido, para no tener que volver a buscarlo. La sucursal
   * sigue en blanco a propósito (ver `openNew`).
   */
  const abrirNuevaConPaciente = (paciente, { derivationOf = null, serviceItem = null } = {}) => {
    setEditing(null);
    setDerivationOf(derivationOf);
    setForm({
      ...emptyForm,
      ...(isDoctor ? { attendant: miId } : {}),
      patient: paciente?._id || paciente || '',
      serviceItem,
    });
    setPatients([]);
    setPatientSearch(
      paciente?.firstName !== undefined
        ? [`${paciente.firstName || ''} ${paciente.lastName || ''}`.trim(), paciente.cedula].filter(Boolean).join(' - ')
        : ''
    );
    setShowPatientList(false);
    setPatientSearchError(false);
    setPacienteNuevo(false);
    setPatientForm(emptyPatientForm);
    setPatientTelefonos('');
    setModalOpen(true);
  };

  const openEdit = (apt) => {
    if (!canEdit(apt)) {
      toast.error('Solo el creador o un administrador puede editar esta cita.');
      return;
    }
    /**
     * DE UNA CITA COMPLETADA, MOSTRADOR CORRIGE EL COBRO.
     *
     * El paciente termina la consulta, pasa a pagar y AHÍ se sabe qué se hizo de
     * verdad: otro servicio, otro precio, o que fue canje. Eso ya tenía su
     * puerta —«Cambiar servicio y valor», dentro del detalle de la cita— pero
     * escondida donde nadie la busca: al ver que el lápiz no abría nada, la
     * conclusión era «ya no se puede corregir» y se llamaba a un administrador.
     * Ahora el lápiz lleva a esa misma puerta, que es la única que toca esos
     * campos con la cita cerrada (el formulario completo lo sigue rechazando el
     * servidor: la fecha, la hora y el doctor de algo que ya pasó no se mueven).
     */
    if (apt.status === 'completada' && !isAdmin) {
      setServiceValueModal(apt);
      return;
    }
    setEditing(apt._id);
    setEditOriginal({ date: apt.date ? apt.date.split('T')[0] : '', startTime: apt.startTime || '' });
    setForm({
      patient: apt.patient?._id || '',
      doctor: apt.doctor?._id || '',
      date: apt.date ? apt.date.split('T')[0] : '',
      startTime: apt.startTime,
      endTime: apt.endTime,
      status: normalizeStatus(apt.status),
      reason: apt.reason || '',
      notes: apt.notes || '',
      diagnosis: apt.diagnosis || '',
      treatment: apt.treatment || '',
      // El servicio viene poblado del servidor; si la cita es anterior al
      // catálogo propio, se muestra el nombre que tenga guardado.
      serviceItem: apt.serviceItem
        ? { _id: apt.serviceItem._id || apt.serviceItem, name: apt.serviceItem.name || apt.serviceName || '' }
        : null,
      // OTROS SERVICIOS de la cita: se cargan para que editar y guardar no los
      // borre, y se pueden añadir o quitar aquí.
      additionalServices: (apt.additionalServices || []).map((s) => ({
        _id: String(s.serviceItem?._id || s.serviceItem || ''),
        name: s.name || s.serviceItem?.name || '',
      })).filter((s) => s._id),
      clinic: apt.clinic?._id || apt.clinic || activeClinic?._id || '',
    });
    setPatientSearch(
      apt.patient
        ? [`${apt.patient.firstName} ${apt.patient.lastName}`, apt.patient.cedula].filter(Boolean).join(' - ')
        : ''
    );
    // Editar nunca abre el alta: la casilla es del flujo de creación.
    setPacienteNuevo(false);
    setModalOpen(true);
  };

  const handleSubmit = async (e) => {
    e.preventDefault();
    /**
     * PACIENTE NUEVO: no hay nada seleccionado y no se le pide. Lo que se pide
     * es que el registro no quede del todo en blanco —nombre, cédula o
     * teléfono, con uno basta—, igual que en la página de Pacientes: se registra
     * a mucha gente con lo que se tiene a mano y se completa después.
     */
    const altaNuevo = pacienteNuevo && !editing;
    if (!altaNuevo && !form.patient) {
      toast.error('Selecciona un paciente');
      return;
    }
    if (altaNuevo) {
      const algo = [patientForm.firstName, patientForm.lastName, patientForm.cedula, patientTelefonos]
        .some((v) => (v || '').trim());
      if (!algo) {
        toast.error('Escribe al menos el nombre, la cédula o el teléfono del paciente nuevo.');
        return;
      }
    }
    // El servicio vuelve a ser obligatorio: cada cita debe decir a qué viene.
    if (!form.serviceItem) {
      toast.error('Selecciona un servicio');
      return;
    }
    // EL MOTIVO ES OPCIONAL (oct-2026, a pedido de los usuarios): se exigió
    // unos días y estorbaba al agendar; el servicio ya dice a qué viene.

    /**
     * DOS FILAS EN LA MISMA HORA, ANTES DE MANDAR NADA. Las citas adicionales
     * salen en peticiones sueltas —primero la principal y luego una por cada
     * extra—, así que si la tercera choca, la primera ya quedó creada y el
     * usuario ve un error con media tanda escrita. Esto se comprueba aquí para
     * que eso no llegue a pasar; el servidor vuelve a comprobarlo de todos
     * modos (`utils/citaRepetida.js`), que es quien manda.
     */
    {
      const huecos = [
        { date: form.date, startTime: form.startTime },
        ...(form.extraAppointments || []).filter((it) => it.date && it.startTime),
      ];
      const vistos = new Set();
      for (const h of huecos) {
        const clave = `${h.date}|${h.startTime}`;
        if (vistos.has(clave)) {
          toast.error(`Hay dos citas para el mismo día y hora (${h.date} ${h.startTime}). Quita una.`);
          return;
        }
        vistos.add(clave);
      }
    }

    setSaving(true);
    try {
      /**
       * PRIMERO EL PACIENTE. Si la cita fallara después, el paciente ya quedó
       * registrado — es lo mismo que pasa en la página de Pacientes, y es el
       * orden bueno: media operacion hecha es el alta, que es lo que más
       * cuesta teclear en el mostrador.
       */
      let pacienteId = form.patient;
      if (altaNuevo) {
        // Con aviso si ya parece registrado (mismo nombre sin tildes / celular):
        // «Es esta persona» agenda la cita a la ficha que ya existía.
        const r = await crearPaciente(payloadDePaciente(patientForm, patientTelefonos));
        if (!r) { setSaving(false); return; }
        pacienteId = r.patient?._id || '';
        toast.success(r.existente ? 'Se usó la ficha que ya existía' : 'Paciente registrado');
      }
      /**
       * QUIÉN ATIENDE viaja como la MISMA cola que manda el mostrador
       * (`steps`), no como un campo nuevo: así el servidor la reparte por la
       * única puerta que escribe los turnos y sus espejos, y no hay dos formas
       * de decir lo mismo que puedan discrepar.
       *
       * `attendant` es solo del formulario y no se manda: el servidor no lo
       * conoce, y colarlo en el cuerpo es como se acaban guardando campos
       * fantasma en la cita.
       */
      const basePayload = {
        ...form,
        patient: pacienteId,
        serviceItem: form.serviceItem?._id || null,
        // La cola, por la misma función que el alta de paciente.
        steps: pasosDeAtencion(form, { doctors, nurses }),
        // CITA DERIVADA (sep-2026): de qué cita salió, para enlazarla al doctor
        // que derivó. Va limpio cuando el alta es normal.
        ...(derivationOf ? { derivationOf } : {}),
      };
      // Del formulario y solo del formulario: el servidor no los conoce, y
      // colarlos en el cuerpo es como se acaban guardando campos fantasma.
      delete basePayload.attendant;
      delete basePayload.nursing;
      delete basePayload.serum;
      if (!canChangeStatus || (!canMarkAttended && ['asistida', 'completada'].includes(basePayload.status))) delete basePayload.status;
      // El servidor aplica la misma guardia; evitar mandar estos campos desde
      // roles que no trabajan con valores de mostrador.
      /**
       * CANJE/CORTESÍA POR SERVICIO (oct-2026): con varios servicios viaja la
       * lista por servicio y el servidor deduce la marca de la visita; con uno,
       * las casillas de siempre.
       */
      const serviciosForm = serviciosDelForm(form);
      if (serviciosForm.length > 1) {
        basePayload.noChargeServices = (form.noChargeServices || [])
          .filter((e) => serviciosForm.some((s) => s.id === String(e.serviceItem)));
        delete basePayload.isCanje;
        delete basePayload.isCortesia;
        if (todosSinCobro(serviciosForm, basePayload.noChargeServices)) basePayload.agreedValue = 0;
      } else {
        delete basePayload.noChargeServices;
      }
      if (!canCharge) {
        delete basePayload.agreedValue;
        delete basePayload.isCanje;
        delete basePayload.isCortesia;
        delete basePayload.noChargeServices;
        delete basePayload.advancePayment;
        delete basePayload.advanceAmount;
        delete basePayload.advanceMethod;
      }
      //  (inventario) ya no se manda: enviarlo vacío BORRARÍA los de
      // una cita antigua que se esté editando, y con ellos su cobro.
      delete basePayload.services;
      delete basePayload.extraAppointments;
      if (!basePayload.endTime) delete basePayload.endTime;
      if (editing) {
        await api.put(`/appointments/${editing}`, basePayload);
        toast.success('Cita actualizada');
      } else {
        // Primero la cita principal
        const { data: creada } = await api.post('/appointments', basePayload);
        // Luego cada cita adicional con los mismos datos compartidos
        const extras = (form.extraAppointments || []).filter((it) => it.date && it.startTime);
        for (const it of extras) {
          const extraPayload = {
            ...basePayload,
            date: it.date,
            startTime: it.startTime,
            reason: it.reason || basePayload.reason,
            // Cada cita adicional puede llevar su propio servicio; si no se
            // eligió, hereda el de la principal.
            serviceItem: it.serviceItem?._id || basePayload.serviceItem || null,
            // Los OTROS SERVICIOS son de la principal: cada cita adicional dice
            // lo suyo con su propio servicio, no hereda la lista de la primera.
            additionalServices: [],
            noChargeServices: undefined,
            ...(canCharge
              ? {
                  agreedValue: it.isCanje || it.isCortesia ? 0 : (it.agreedValue ?? ''),
                  isCanje: !!it.isCanje,
                  isCortesia: !!it.isCortesia,
                }
              : {}),
          };
          await api.post('/appointments', extraPayload);
        }
        const totalCreated = 1 + extras.length;
        toast.success(totalCreated > 1 ? `${totalCreated} citas creadas` : 'Cita creada');
        /**
         * Se dice que el suero YA QUEDÓ ESCRITO. Sin esto, quien agenda no tiene
         * forma de saber que la ficha ya lo lleva y acaba escribiéndolo otra vez
         * a mano — que es justamente el trabajo que esto viene a quitar.
         */
        if (creada?.autoSerum?.items?.length) {
          toast.success(
            `Suero anotado en los seguimientos: ${creada.autoSerum.items.join(', ')}`,
            { icon: '💧', duration: 5000 }
          );
        }
      }
      setModalOpen(false);
      setDerivationOf(null);
      fetchAppointments();
    } catch (err) {
      toast.error(err.response?.data?.message || 'Error al guardar');
    } finally {
      setSaving(false);
    }
  };

  /**
   * BORRAR ES BORRAR: ADMINISTRACIÓN Y MARKETING.
   *
   * La papelera ya no marca la cita como «cancelada» —que era lo que confundía:
   * se eliminaba y ahí seguía—: la borra del sistema y no hay dónde ir a
   * recuperarla. Por eso se le quitó a mostrador y al call center, que agendan
   * todo el día y la usaban para quitarse citas de la vista; lo suyo es
   * reagendar o marcar el estado que toque.
   *
   * Ya no depende de la cita (quién la creó, si estaba completada): depende de
   * quién eres. Espejo de la ruta `DELETE /appointments/:id`; si cambia una,
   * cambia la otra, o el botón sale y lleva a un 403.
   */
  const puedeBorrar = isAdmin || hasRole('marketing');
  // La marca «Paciente nuevo» altera reportes y comisiones. Solo quien responde
  // por la agenda (administración o marketing) puede corregir un falso positivo.
  // Es espejo de `PATCH /appointments/:id/clear-first-visit`.
  const puedeQuitarPacienteNuevo = isAdmin || isMarketing;

  const handleDelete = async (apt) => {
    if (!puedeBorrar) {
      toast.error('Solo administración y marketing pueden eliminar una cita.');
      return;
    }
    // El aviso DICE QUÉ PASA. «¿Eliminar esta cita?» se contestaba que sí
    // pensando que quedaba cancelada en algún sitio, que es lo que hacía antes.
    const quien = [apt.patient?.firstName, apt.patient?.lastName].filter(Boolean).join(' ');
    const aviso =
      `¿Eliminar la cita${quien ? ` de ${quien}` : ''}? ` +
      'Se borra del sistema: no queda como «cancelada» ni se puede recuperar.';
    if (!window.confirm(aviso)) return;
    try {
      await api.delete(`/appointments/${apt._id}`);
      toast.success('Cita eliminada');
      fetchAppointments();
    } catch (err) {
      toast.error(err.response?.data?.message || 'Error al eliminar');
    }
  };

  const quitarEstadoPacienteNuevo = async (apt) => {
    if (!puedeQuitarPacienteNuevo) {
      toast.error('Solo administración y marketing pueden quitar el estado de paciente nuevo.');
      return;
    }
    const quien = [apt.patient?.firstName, apt.patient?.lastName].filter(Boolean).join(' ');
    const aviso =
      `¿Quitar el estado de paciente nuevo${quien ? ` a ${quien}` : ''}? ` +
      'La cita dejará de contar como paciente nuevo en la agenda, reportes y comisiones.';
    if (!window.confirm(aviso)) return;
    try {
      const { data } = await api.patch(`/appointments/${apt._id}/clear-first-visit`);
      setDetailModal((actual) => (
        actual && String(actual._id) === String(apt._id)
          ? { ...data, status: normalizeStatus(data.status) }
          : actual
      ));
      toast.success('La cita ahora está marcada como paciente recurrente.');
      fetchAppointments();
    } catch (err) {
      toast.error(err.response?.data?.message || 'No se pudo quitar el estado de paciente nuevo.');
    }
  };

  const handleChange = (e) => setForm({ ...form, [e.target.name]: e.target.value });

  const downloadPdf = async (id) => {
    try {
      await downloadFile(`/appointments/${id}/pdf`, { filename: `cita_${id}.pdf` });
    } catch (err) {
      toast.error(err.message || 'Error al descargar PDF');
    }
  };

  /**
   * EL EXCEL BAJA LO QUE SE ESTÁ VIENDO, no «las citas del día».
   *
   * Antes mandaba al servidor solo el rango y el estado, y el resto de los
   * filtros —sucursal, servicio, franja horaria, la bandeja abierta, el buscador
   * de paciente— se aplican AQUÍ, en el navegador. Resultado: la pantalla decía
   * «Total filtrado: 6 citas» y el archivo traía 31. Se mandan los ids de las
   * citas que hay en pantalla y así no hay forma de que discrepen.
   */
  /**
   * LAS CITAS QUE VAN AL EXCEL.
   *
   * Por defecto, las que están en pantalla. Con un RANGO se piden al servidor
   * —la agenda solo tiene en memoria el día o el mes que se está viendo— y se
   * les pasan LOS MISMOS filtros del navegador, con la misma función que usa la
   * lista: si se copiara aquí, el archivo y la pantalla dirían cosas distintas
   * en cuanto una de las dos cambiara.
   */
  const citasParaElExcel = async () => {
    /**
     * La vista calendario ya NO carga las citas completas (solo el resumen de
     * conteos), así que el Excel de "lo que se está viendo" pide su rango
     * SIEMPRE al servidor: el mes visible en calendario, el día en lista.
     */
    const rango = rangoExcel || (view === 'calendar'
      ? {
          desde: toYmd(new Date(calMonth.getFullYear(), calMonth.getMonth(), 1)),
          hasta: toYmd(new Date(calMonth.getFullYear(), calMonth.getMonth() + 1, 0)),
        }
      : { desde: listDay, hasta: listDay });

    const params = { startDate: rango.desde, endDate: rango.hasta, clinic: 'all' };
    if (filter.status) params.status = filter.status;
    if (filter.isFirstVisit) params.isFirstVisit = filter.isFirstVisit;
    if (filter.patientQuery?.trim()) params.q = filter.patientQuery.trim();
    // Los mismos filtros que ve la pantalla: el servidor los acepta, y con
    // esto el rango ya llega recortado (y `filtrarEnCliente` re-aplica igual).
    if (filter.services?.length) params.service = filter.services.join(',');
    if (filter.excludedServices?.length) params.excludeService = filter.excludedServices.join(',');
    if (filter.doctor) params.doctor = filter.doctor;
    const res = await api.get('/appointments', { params });
    const lista = filtrarEnCliente(
      (res.data || []).map((a) => ({ ...a, status: normalizeStatus(a.status) })),
      filter, services
    );
    // La bandeja también cuenta: si estás mirando «Pendientes», el archivo de un
    // rango tiene que traer pendientes, no todo. La burbuja de estado de
    // marketing/cajero/call center/admin corta igual.
    let salida = bandeja === 'todas' ? lista : lista.filter((a) => bandejaDe(a) === bandeja);
    if (veBurbujasEstado && burbujaEstado) {
      salida = salida.filter((a) => a.status === burbujaEstado);
    }
    return salida;
  };

  const exportExcel = async () => {
    if (rangoExcel && rangoExcel.hasta < rangoExcel.desde) {
      toast.error('La fecha «hasta» no puede ser anterior a la de «desde».');
      return;
    }
    setBajandoExcel(true);
    const citas = await citasParaElExcel().catch(() => null);
    if (!citas) {
      setBajandoExcel(false);
      toast.error('No se pudieron leer las citas de ese rango.');
      return;
    }
    if (!citas.length) {
      setBajandoExcel(false);
      toast.error(
        rangoExcel
          ? 'No hay ninguna cita en ese rango con los filtros que tienes puestos.'
          : 'No hay citas que exportar con los filtros aplicados.'
      );
      return;
    }
    // Lo que dirá la cabecera del archivo: sin esto, un Excel de 6 citas no dice
    // de qué día es ni por qué son solo 6.
    const dia = (ymd, opciones) =>
      new Date(`${ymd}T12:00:00`).toLocaleDateString('es-EC', opciones || {
        weekday: 'long', day: 'numeric', month: 'long', year: 'numeric',
      });
    const periodo = rangoExcel
      ? (rangoExcel.desde === rangoExcel.hasta
          ? `Día ${dia(rangoExcel.desde)}`
          : `Del ${dia(rangoExcel.desde, { day: 'numeric', month: 'long', year: 'numeric' })} `
            + `al ${dia(rangoExcel.hasta, { day: 'numeric', month: 'long', year: 'numeric' })}`)
      : view === 'calendar'
        ? `Mes de ${calMonth.toLocaleDateString('es-EC', { month: 'long', year: 'numeric' })}`
        : `Día ${dia(listDay)}`;
    const sede = clinicasFiltro.find((c) => String(c._id) === String(filter.clinic));
    const empresaDelFiltro = companiesOf(clinicasFiltro).find((e) => `company:${e._id}` === filter.clinic);
    // VARIOS servicios y el doctor: la cabecera dice los nombres, no los ids.
    const serviciosElegidos = (filter.services || [])
      .map((sid) => services.find((p) => String(p._id) === String(sid))?.name)
      .filter(Boolean);
    const doctorElegido = doctoresDelFiltro.find((d) => String(d._id) === String(filter.doctor));
    // El desplegable de estado y la burbuja nunca están los dos puestos: la
    // burbuja solo dice Estado cuando es el filtro real de lo que se baja.
    const estadoDelFiltro = filter.status || (view === 'list' ? burbujaEstado : '');
    const filtros = [
      estadoDelFiltro && `Estado: ${statusLabels[estadoDelFiltro] || estadoDelFiltro}`,
      filter.isFirstVisit && (filter.isFirstVisit === 'true' ? 'Solo pacientes nuevos' : 'Solo recurrentes'),
      empresaDelFiltro && `Empresa: ${empresaDelFiltro.name}`,
      sede && `Sucursal: ${sede.nombreComercial || sede.name}`,
      serviciosElegidos.length > 0 && `Servicios: ${serviciosElegidos.join(', ')}`,
      doctorElegido && `Doctor: ${doctorElegido.name}`,
      filter.timeFrom && `Desde las ${filter.timeFrom}`,
      filter.timeTo && `Hasta las ${filter.timeTo}`,
      filter.patientQuery?.trim() && `Paciente: «${filter.patientQuery.trim()}»`,
      view === 'list' && bandeja !== 'todas'
        && `Bandeja: ${(bandejasDelRol.find(([id]) => id === bandeja) || [])[1] || bandeja}`,
    ].filter(Boolean).join(' · ');

    const id = toast.loading('Preparando el Excel…');
    try {
      await downloadFile('/appointments/export.xlsx', {
        method: 'post',
        data: {
          ids: citas.map((a) => a._id),
          subtitulo: empresaDelFiltro?.name || (sede && clinicWithCompany(sede)) || 'Todas las empresas',
          periodo,
          filtros,
          // Cómo se rotula «Quién atiende»; el servidor lo deja escrito en la
          // cabecera del archivo para que se sepa por qué falta la enfermera.
          sinEnfermeria: sinEnfermeriaExcel,
        },
        filename: rangoExcel
          ? `citas-${rangoExcel.desde}_a_${rangoExcel.hasta}.xlsx`
          : `citas-${view === 'calendar' ? toYmd(calMonth).slice(0, 7) : listDay}.xlsx`,
      });
      toast.success(`${citas.length} ${citas.length === 1 ? 'cita exportada' : 'citas exportadas'}`, { id });
      setExcelModal(false);
    } catch (err) {
      // La ventana se queda ABIERTA si falla: casi siempre es un rango
      // demasiado grande, y lo que hay que hacer es acotarlo ahí mismo.
      toast.error(err.message || 'Error al exportar', { id, duration: 7000 });
    } finally {
      setBajandoExcel(false);
    }
  };

  /**
   * EL SUERO QUE ENFERMERÍA APLICARÁ, decidido por mostrador (sep-2026).
   *
   * 'aplazado' marca que el paciente decidió NO aplicarse el suero en esa
   * visita: la cita queda en la agenda con su indicativo y fuera de la bandeja
   * de enfermería. La salida definitiva es «Asignar atención», que al guardar
   * libera la cita con el suero escogido (o sin ninguno).
   */
  const setSueroPendiente = async (apt) => {
    try {
      await api.patch(`/appointments/${apt._id}/serum-status`, { status: 'aplazado' });
      toast.success('Cita marcada con suero pendiente. No sale a la bandeja de enfermería.');
      fetchAppointments();
    } catch (err) {
      toast.error(err.response?.data?.message || 'No se pudo marcar el suero pendiente');
    }
  };

  const openDetail = async (id) => {
    try {
      const res = await api.get(`/appointments/${id}`);
      setDetailModal({ ...res.data, status: normalizeStatus(res.data.status) });
    } catch {
      toast.error('Error al cargar detalle');
    }
  };

  /**
   * ENLACE DIRECTO A UNA CITA: `/appointments?cita=<id>` abre su detalle. Lo
   * usa Comisiones → Marketing para ir a la cita en la que un paciente quedó
   * marcado como nuevo. El parámetro se quita enseguida para que recargar la
   * página no la vuelva a abrir.
   */
  useEffect(() => {
    const cita = (urlParams.get('cita') || '').trim();
    if (!cita) return;
    const resto = new URLSearchParams(urlParams);
    resto.delete('cita');
    setUrlParams(resto, { replace: true });
    if (!isNurse) {
      openDetail(cita);
      return;
    }
    /**
     * EL AVISO DE ENFERMERÍA LLEVA A ATENDER (nov-2026). Antes abría el detalle de solo
     * lectura: Karla tocaba «Cita para enfermería» y veía los datos del paciente, pero no
     * tenía ningún botón para atenderle. Ahora la agenda salta al DÍA de esa cita (la lista
     * puede estar en otro) y abre el mismo modal de «Atender / Terminar» que el tap en la
     * tarjeta; ese modal ya decide qué le toca (o dice que no hay nada pendiente para ella).
     */
    api.get(`/appointments/${cita}`)
      .then((r) => {
        const apt = { ...r.data, status: normalizeStatus(r.data.status) };
        if (apt.date) setListDay(toYmd(new Date(apt.date)));
        setView('list');
        if (['pendiente', 'confirmada', 'asistida', 'completada'].includes(apt.status)) setNurseActionModal(apt);
        else setDetailModal(apt);
      })
      .catch(() => toast.error('No se pudo abrir la cita del aviso'));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [urlParams]);

  /**
   * `/appointments?nuevaCita=<pacienteId>`: el botón «Agendar cita» del perfil
   * del paciente. Abre el formulario de cita nueva con ese paciente ya puesto.
   */
  useEffect(() => {
    const pacienteId = (urlParams.get('nuevaCita') || '').trim();
    if (!pacienteId) return;
    const resto = new URLSearchParams(urlParams);
    resto.delete('nuevaCita');
    setUrlParams(resto, { replace: true });
    if (!canWrite) return;
    api.get(`/patients/${pacienteId}`)
      .then((r) => abrirNuevaConPaciente(r.data))
      .catch(() => toast.error('No se pudo cargar el paciente para agendar'));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [urlParams]);

  const startConsultation = async (apt) => {
    try {
      await api.post(`/appointments/${apt._id}/start`);
      toast.success('Consulta iniciada');
      fetchAppointments();
    } catch (err) {
      toast.error(err.response?.data?.message || 'Error al iniciar');
    }
  };

  const endConsultation = async (apt) => {
    try {
      await api.post(`/appointments/${apt._id}/end`);
      toast.success('Consulta finalizada');
      fetchAppointments();
      setTimeUpModal(null);
      notifiedRef.current.delete(apt._id);
    } catch (err) {
      toast.error(err.response?.data?.message || 'Error al finalizar');
    }
  };

  /**
   * El enfermero toma la cita y ENTRA A LA FICHA, igual que un doctor.
   *
   * Antes solo se la quedaba y salía un aviso; había que buscar otro botón para
   * un modal que apuntaba signos vitales y cerraba la cita sin seguimiento. Los
   * enfermeros escriben su propio seguimiento, así que el camino es el mismo que
   * el del doctor: reclamar, abrir la ficha y guardar. Ese guardado cierra su
   * turno y, si detrás hay alguien, le pasa la cita.
   */
  const nurseClaim = async (apt) => {
    setNurseWorking(true);
    try {
      await api.post(`/appointments/${apt._id}/nurse-claim`);
      // iOS/Safari a veces no procesa la navegación inmediata tras el POST:
      // ceder un tick le da tiempo a asentar la respuesta antes de navegar.
      await new Promise((r) => setTimeout(r, 0));
      abrirAtencion(apt);
    } catch (err) {
      toast.error(err.response?.data?.message || 'No se pudo reclamar la cita');
      // Si otro se le adelantó (409), la lista tiene que reflejarlo ya.
      fetchAppointments();
    } finally {
      setNurseWorking(false);
    }
  };

  /**
   * Enfermería termina su parte.
   *
   * No redacta el seguimiento —eso es de quien atiende la consulta—, así que su
   * turno se cierra desde aquí: queda constancia de la aplicación y, si detrás
   * hay un doctor, la cita pasa a sus manos en ese momento.
   */
  const nurseFinish = async (apt, { todos = false } = {}) => {
    setNurseWorking(true);
    try {
      // TERMINAR LA ATENCIÓN (sep-2026): con `todos` cierra también los pendientes
      // de enfermería de la cita, para que no quede 'asistida' esperando a
      // alguien que no puede darle a terminar.
      if (!await terminarParteDeEnfermeria(apt._id, { todos })) return;
      toast.success(todos ? 'Atención finalizada' : 'Atención registrada');
      // Que la fila cambie de bandeja AL MOMENTO, sin esperar al socket: en iOS
      // el evento a veces llega tarde y la cita parecía seguir pendiente.
      fetchAppointments();
    } catch (err) {
      toast.error(err.response?.data?.message || 'No se pudo finalizar');
    } finally {
      setNurseWorking(false);
    }
  };

  /**
   * Abre la ficha del paciente para atender esta cita (doctores y enfermería).
   *
   * El cronómetro solo se arranca para el doctor: enfermería no lo usa y esa
   * ruta además es suya (`requireRole('admin', 'doctor')`), así que llamarla
   * como enfermero solo dejaría un 403 en el camino.
   */
  const abrirAtencion = async (apt, opciones = {}) => {
    /**
     * El cronómetro NO se arranca al volver a entrar en una cita ya completada.
     *
     * `POST /appointments/:id/start` limpia `consultationEndedAt`: si se llamara
     * al reentrar a corregir un seguimiento, la consulta volvería a figurar como
     * abierta —con su reloj corriendo— para algo que terminó hace dos días.
     * Corregir no es reabrir la atención.
     */
    const soloVolver = opciones.soloVolver || apt.status === 'completada';
    // Se arranca si MI turno no ha empezado, no si la cita no ha empezado: con
    // varios profesionales, el segundo tiene su propio reloj desde cero.
    if (!soloVolver && !isNurse && !inicioDeMiTurno(apt)) {
      /**
       * SE ESPERA EL POST ANTES DE NAVEGAR (sep-2026).
       *
       * Antes iba fire-and-forget: el `navigate` salía con la petición en
       * vuelo y en iOS/Safari la navegación se perdía — el usuario daba a
       * «Atender», se quedaba en la agenda y la fila cambiaba sola a
       * «Finalizar consulta» (la petición SÍ llegó, la pantalla no). Es el
       * mismo problema que ya se parcheó en `nurseClaim`: ceder antes de
       * navegar deja asentar la respuesta.
       */
      await api.post(`/appointments/${apt._id}/start`).catch(() => {});
      await new Promise((r) => setTimeout(r, 0));
    }
    // Enfermería entra a Seguimientos a leer la receta y anotar los sueros; el
    // doctor abre por la ficha, donde repasa antecedentes antes de la consulta.
    // Al VOLVER, en cambio, se entra directo a seguimientos: a lo que se vuelve
    // es a lo que se escribió, no a los antecedentes.
    const destino = opciones.tab || (isNurse || soloVolver ? 'seguimientos' : 'ficha');
    /**
     * LA GORRA CON LA QUE ATIENDE (sep-2026).
     *
     * El doctor marcado «también terapeuta» escogió en el modal; la elección viaja
     * en la URL (`como=terapeuta`) y la ficha del paciente abre con ella sus
     * pantallas de terapeuta — y al guardar sella el seguimiento como terapeuta,
     * que es lo que lo vuelve reservado para los demás. En modo doctor la URL
     * queda limpia, como la de cualquier doctor.
     */
    const conGorra = opciones.como ? `&como=${opciones.como}` : '';
    /**
     * Sin paciente no hay a dónde ir: navegar a `/patients/undefined` cae en
     * «Paciente no encontrado» y parece que el clic no hizo nada. La fila
     * siempre trae al paciente poblado, pero es la red de seguridad del detalle.
     */
    const patientId = apt.patient?._id || apt.patient;
    if (!patientId) {
      toast.error('No se pudo abrir la ficha: la cita no tiene paciente.');
      return;
    }
    navigate(`/patients/${patientId}?appointment=${apt._id}&tab=${destino}${conGorra}`);
  };

  /**
   * ODONTOLOGÍA ATENDE DIRECTO (sep-2026).
   *
   * El odontólogo ve SUS citas (el servidor solo le manda las asignadas a él,
   * de cualquier sucursal donde trabaja). En ellas no hay «Asignar atención»:
   * se salta ese paso — este clic se asigna a sí mismo como doctor de la cita
   * (el servidor no le acepta otra cosa, ver `assignDoctor`) y entra directo
   * a la ficha, el mismo camino que recorre «Atender» cuando recepción ya lo
   * asignó.
   */
  const atenderOdontologia = async (apt) => {
    try {
      await api.post(`/appointments/${apt._id}/assign-doctor`, {
        steps: [{ kind: 'doctor', user: user?.id }],
      });
      fetchAppointments();
      if (user?.alsoTherapist) {
        setElegirGorra(apt);
      } else {
        abrirAtencion(apt);
      }
    } catch (err) {
      toast.error(err.response?.data?.message || 'No se pudo atender la cita');
    }
  };

  const handlePatientSelect = (p) => {
    setForm((f) => ({ ...f, patient: p._id }));
    setPatientSearch([`${p.firstName} ${p.lastName}`, p.cedula].filter(Boolean).join(' - '));
    setShowPatientList(false);
  };

  /**
   * IR AL CHAT DE UNA CITA, en PESTAÑA nueva.
   *
   * Antes navegaba en la misma pestaña y se perdía el punto de la agenda donde
   * se estaba. Dos casos:
   *
   *  1. Agendada DESDE el CRM: lleva `conversation` → se abre ese chat directo.
   *  2. Agendada de otro lado pero el paciente TIENE TELÉFONO: se abre (o crea)
   *     su conversación igual. `POST /chats` devuelve la existente si ya hay una
   *     con ese número, y si no la crea — el agente empieza con un mensaje nuevo
   *     sin salir de la agenda.
   */
  const abrirChatDeCita = async (apt) => {
    if (!apt) return;
    if (apt.conversation) {
      window.open(`/chats?chat=${apt.conversation}`, '_blank', 'noopener');
      return;
    }
    const tel = apt.patient?.whatsapp || apt.patient?.phone;
    if (!tel) {
      toast.error('El paciente no tiene teléfono registrado para abrir un chat');
      return;
    }
    try {
      const { data } = await api.post('/chats', {
        phone: tel,
        contactName: [apt.patient?.firstName, apt.patient?.lastName].filter(Boolean).join(' '),
        ...(apt.patient?._id ? { patient: apt.patient._id } : {}),
      });
      window.open(`/chats?chat=${data._id}`, '_blank', 'noopener');
    } catch (err) {
      toast.error(err.response?.data?.message || 'No se pudo abrir el chat');
    }
  };

  // Aplica filtros en el cliente para servicio/sucursal/rango horario.
  // Ordena cronológicamente (por fecha y hora) para verlas en forma de HORARIO,
  // no en el orden en que se agendaron.
  //
  // La BANDEJA (pendiente/atendido/finalizado) se aplica aparte, más abajo: los
  // contadores de las pestañas tienen que salir de esta lista —la de «todo lo
  // demás ya filtrado»— o cada pestaña se contaría a sí misma y siempre diría
  // lo mismo que se está viendo.
  // Las dependencias van CAMPO A CAMPO y no `filter` entero a propósito: ese
  // objeto se recrea con cada tecla del buscador de paciente, y con él se
  // recalcularían la lista, las bandejas y sus contadores en cada pulsación.
  const citasFiltradas = useMemo(
    () => filtrarEnCliente(appointments, filter, services),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [appointments, filter.services, filter.excludedServices, filter.doctor, filter.clinic, filter.timeFrom, filter.timeTo, filter.serumStatus, services]
  );

  /**
   * A qué bandeja pertenece cada cita. «Atendida» es literalmente lo que dice el
   * botón: alguien le dio a Atender. Y ese «alguien» es QUIEN MIRA, así que la
   * bandeja se calcula distinto según el rol.
   *
   * QUIEN ATIENDE mira SU TURNO, no el estado de la cita. Para enfermería casi
   * todas están en 'asistida' —el paciente ya está delante desde que mostrador
   * lo recibe, y el suero recetado en caja nace así—, de modo que con el estado
   * a secas «Pendientes» le habría salido siempre vacía y todo su trabajo por
   * hacer estaría amontonado en «Atendidas», que es justo lo que se venía a
   * separar. Lo que de verdad divide su día es si la ha tomado o no.
   *
   * SUB-ESTADOS DEL ENFERMERO (sep-2026). El estado 'asistida' NO dice si la
   * está atendiendo — mostrador lo pone al recibirla y también nace así cuando
   * se la nombran a una enfermera concreta. Lo que divide de verdad:
   *
   *   · pendiente  → le toca enfermería y NADIE la ha tomado todavía (aunque la
   *                  hayan nombrado a ella: hay que pulsar Atender);
   *   · atendido   → la reclamó (el reclamo sella `startedAt` en el turno) y no
   *                  ha cerrado su parte;
   *   · finalizado → cerró su parte (turno 'completado') o la cita terminó.
   *
   * MOSTRADOR sí mira el estado: no atiende a nadie, lleva la agenda.
   */
  const bandejaDe = (apt) => {
    if (apt.status === 'cancelada' || apt.status === 'no_asistio') return null; // solo en «Todas»
    const conTurnos = (apt.turns || []).length > 0;

    if (isNurse) {
      /**
       * EL TURNO MANDA, no el estado (sep-2026). Esta rama va ANTES del corte
       * por 'completada': una cita quedó trabada —completada con SU turno de
       * enfermería todavía pendiente, p.ej. porque mostrador cambió el estado
       * a mano— y desaparecía de su bandeja por completo: ni pendiente ni
       * atendida, sin forma de reclamarla ni cerrarla.
       */
      // Citas viejas, sin turnos: el espejo `attendedByNurse` solo se sella al
      // reclamar, así que sigue separando bien pendientes de atendidas.
      if (!conTurnos) {
        if (apt.status === 'completada') {
          return idDeCampo(apt.attendedByNurse) === miId ? 'atendido' : 'finalizado';
        }
        return idDeCampo(apt.attendedByNurse) === miId ? 'atendido' : 'pendiente';
      }
      if (apt.currentTurnKind === 'enfermeria') {
        /**
         * RETENIDA POR EL SUERO (sep-2026): mientras quede «falta asignar
         * suero» o «suero pendiente», la cita no sale en NINGUNA bandeja de
         * enfermería (ni siquiera en la de quien la tiene nombrada): el suero
         * que se va a aplicar lo decide mostrador primero. En «Todas» sigue
         * disponible por si hay que mirarla.
         */
        if (apt.serumStatus) return null;
        /**
         * EL PASO DE ENFERMERÍA ES COMPARTIDO (sep-2026): puede llevar varios
         * enfermeros nombrados; el espejo `currentTurnUser` solo apunta al
         * primero, así que aquí también cuenta un pendiente a mi nombre. La
         * cita SOLO aparece cuando ya le toca a enfermería (la cola manda).
         */
        const miTurno = (apt.turns || []).find(
          (t) => t.kind === 'enfermeria' && t.status === 'pendiente' && t.order === turnoVigente(apt)?.order && idDeCampo(t.user) === miId
        );
        if (idDeCampo(apt.currentTurnUser) === miId) {
          return miTurno?.startedAt ? 'atendido' : 'pendiente';
        }
        if (miTurno) return miTurno.startedAt ? 'atendido' : 'pendiente';
        // Abierta: pendiente de todos. Nombrada a OTRA: no es suya; como su
        // bandeja no tiene dónde enseñarla, no la cuenta como pendiente.
        return !apt.currentTurnUser ? 'pendiente' : 'finalizado';
      }
      // La cita sigue con un doctor (o terminó): a la bandeja de enfermería no
      // entra hasta que le toca — la clínica pidió que aparezca recién cuando
      // mostrador asigna el suero.
      return 'finalizado';
    }

    if (apt.status === 'completada') return 'finalizado';

    if (isDoctor) {
      // Cita anterior a los turnos: lo único que tiene es el reloj de la cita.
      if (!conTurnos) return apt.consultationStartedAt ? 'atendido' : 'pendiente';
      const esMiTurno = idDeCampo(apt.currentTurnUser) === miId
        || (esOdontologia && !!apt.turnoOdontologiaCompartido);
      if (esMiTurno) return inicioDeMiTurno(apt) ? 'atendido' : 'pendiente';
      const yaAtendi = (apt.turns || []).some(
        (t) => t.status === 'completado' && idDeCampo(t.user) === miId
      );
      if (yaAtendi) return 'finalizado';
      return 'pendiente';
    }

    return apt.status === 'asistida' ? 'atendido' : 'pendiente';
  };

  const conteoBandejas = useMemo(() => {
    const c = { pendiente: 0, atendido: 0, finalizado: 0, todas: citasFiltradas.length };
    citasFiltradas.forEach((a) => {
      const b = bandejaDe(a);
      if (b) c[b] += 1;
    });
    return c;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [citasFiltradas, isNurse, isDoctor, miId]);

  /**
   * CONTADORES DE LAS BURBUJAS DE ESTADO (marketing/cajero/call center/admin).
   * Sobre `citasFiltradas` —todo el día ya filtrado por los demás filtros— para
   * que cada burbuja diga lo que hay detrás sin abrirla.
   */
  const conteoBurbujas = useMemo(() => {
    const c = { pendiente: 0, asistida: 0, completada: 0, no_asistio: 0, todas: citasFiltradas.length };
    citasFiltradas.forEach((a) => {
      if (c[a.status] !== undefined) c[a.status] += 1;
    });
    return c;
  }, [citasFiltradas]);

  const filteredAppointments = useMemo(() => {
    if (usaBandejas) {
      if (bandeja === 'todas') return citasFiltradas;
      return citasFiltradas.filter((a) => bandejaDe(a) === bandeja);
    }
    // La burbuja de estado abierta recorta la lista en el navegador, igual que
    // la bandeja del enfermero. Nada de esto cambia para quien no ve burbujas.
    if (veBurbujasEstado && burbujaEstado) {
      return citasFiltradas.filter((a) => a.status === burbujaEstado);
    }
    return citasFiltradas;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [citasFiltradas, bandeja, burbujaEstado, usaBandejas, isNurse, isDoctor, miId, veBurbujasEstado]);

  /**
   * LAS FILAS DEL DÍA: citas MEZCLADAS con los bloqueos de horario, por hora.
   * Cada cita conserva su índice original (`idx`) para que la cabecera de
   * fecha y el resto de la fila sigan leyendo de `filteredAppointments`.
   */
  const filasDelDia = useMemo(() => {
    const citas = filteredAppointments.map((apt, idx) => ({ tipo: 'cita', apt, idx }));
    // Bloqueos: SOLO para quien agenda (mostrador y administración). Enfermería
    // no ve bloqueos — su agenda va solo de las citas que le tocan — y los
    // DOCTORES TAMPOCO (sep-2026, a pedido de la clínica): no agendan, y las
    // filas rosas y el banner solo les llenaban la agenda de avisos.
    const bloqueos = (isNurse || isDoctor ? [] : bloquesDia || []).map((b) => ({
      tipo: 'bloqueo',
      b,
      // Un bloqueo de día completo va al tope de la lista.
      hora: b.allDay ? '00:00' : (b.startTime || '00:00'),
    }));
    return [...citas, ...bloqueos].sort((x, y) => {
      const hx = x.tipo === 'cita' ? (x.apt.startTime || '00:00') : x.hora;
      const hy = y.tipo === 'cita' ? (y.apt.startTime || '00:00') : y.hora;
      if (hx !== hy) return hx < hy ? -1 : 1;
      // A la misma hora, el bloqueo primero: explica la brecha.
      if (x.tipo !== y.tipo) return x.tipo === 'bloqueo' ? -1 : 1;
      return 0;
    });
  }, [filteredAppointments, bloquesDia, isNurse, isDoctor]);

  /**
   * Cuántos filtros SECUNDARIOS están puestos. Es lo que lleva el globito del
   * botón "Filtros" del móvil: plegados, un filtro olvidado explicaría una lista
   * vacía sin que se vea por qué.
   *
   * El buscador de paciente no cuenta: su campo está siempre a la vista.
   */
  const filtrosActivos = [
    filter.status, filter.isFirstVisit, filter.clinic,
    filter.services?.length, filter.excludedServices?.length, filter.doctor, filter.timeFrom, filter.timeTo,
    filter.serumStatus,
  ].filter(Boolean).length;

  /**
   * EL RESUMEN DEL CALENDARIO. Lo pide `fetchAppointments` en la vista
   * calendario: por día, total y contadores por estado. Es lo único que esa
   * vista pinta — no hace falta cargar las citas completas del mes.
   */
  const [calResumen, setCalResumen] = useState([]);
  const calResumenMap = useMemo(() => {
    const map = new Map();
    (calResumen || []).forEach((r) => {
      if (r && r.date) map.set(r.date, r);
    });
    return map;
  }, [calResumen]);

  /**
   * TOTALES POR ESTADO Y POR SUCURSAL (oct-2026): el mes en el calendario
   * (sumando el resumen por día que manda el servidor) y el día en la lista
   * (con las citas ya cargadas y filtradas, antes de la burbuja abierta).
   */
  const resumenAgenda = useMemo(() => {
    const r = { total: 0, estados: estadosVacios(), sucursales: [] };
    const sedes = new Map();
    const sede = (id, nombre) => {
      const k = String(id || '');
      if (!sedes.has(k)) sedes.set(k, { id: k, nombre: nombre || 'Sin sucursal', total: 0, ...estadosVacios() });
      return sedes.get(k);
    };
    if (view === 'calendar') {
      (calResumen || []).forEach((dia) => {
        r.total += Number(dia.total) || 0;
        Object.entries(dia.estados || {}).forEach(([k, n]) => { if (k in r.estados) r.estados[k] += n; });
        Object.entries(dia.sucursales || {}).forEach(([id, s]) => {
          const acc = sede(id, s.nombre);
          acc.total += s.total || 0;
          Object.keys(r.estados).forEach((k) => { acc[k] += s[k] || 0; });
        });
      });
    } else {
      citasFiltradas.forEach((a) => {
        const k = a.status in r.estados ? a.status : 'pendiente';
        r.total += 1;
        r.estados[k] += 1;
        const acc = sede(a.clinic?._id || a.clinic, a.clinic?.nombreComercial || a.clinic?.name);
        acc.total += 1;
        acc[k] += 1;
      });
    }
    r.sucursales = [...sedes.values()];
    // Con varias empresas mezcladas, cada fila dice de cuál es.
    if (veTodasLasEmpresas && companiesOf(clinicasFiltro).length > 1) {
      const empresaDe = new Map(clinicasFiltro.map((c) => [String(c._id), c.company?.name || '']));
      r.sucursales.forEach((s) => { s.empresa = empresaDe.get(s.id) || ''; });
    }
    return r;
  }, [view, calResumen, citasFiltradas, veTodasLasEmpresas, clinicasFiltro]);

  // Celdas del mes (con relleno para alinear a lunes). null = celda vacía.
  const calendarCells = useMemo(() => {
    const year = calMonth.getFullYear();
    const month = calMonth.getMonth();
    const first = new Date(year, month, 1);
    const daysInMonth = new Date(year, month + 1, 0).getDate();
    const leading = (first.getDay() + 6) % 7; // lunes = 0
    const cells = [];
    for (let i = 0; i < leading; i++) cells.push(null);
    for (let d = 1; d <= daysInMonth; d++) cells.push(new Date(year, month, d));
    while (cells.length % 7 !== 0) cells.push(null);
    return cells;
  }, [calMonth]);

  const moveMonth = (dir) => {
    setCalMonth((m) => new Date(m.getFullYear(), m.getMonth() + dir, 1));
  };

  // Click en un día del calendario → ver la tabla de ese día (orden por horario).
  const openDay = (d) => {
    setListDay(toYmd(d));
    setView('list');
  };

  // Navegación de día (vista lista): ±1 día.
  const moveDay = (delta) => {
    setListDay((cur) => {
      const [y, m, d] = cur.split('-').map(Number);
      const nd = new Date(y, m - 1, d + delta);
      return toYmd(nd);
    });
  };

  return (
    <div>
      {modalDuplicado}
      {/**
        * SIN TÍTULO. La barra superior de la app ya dice «Calendario y Citas»
        * (sale del propio menú, ver `pageTitle` en Layout.jsx): repetirlo aquí a
        * tamaño grande, con un subtítulo que no aporta nada, gastaba dos filas
        * justo encima de lo único que se viene a mirar — la tabla del día. En un
        * portátil eso era la diferencia entre ver cuatro citas y ver ocho.
        */}
      <div className="flex flex-row items-center justify-end gap-2 mb-2 sm:mb-3">
        <div className="flex gap-2">
          {/* Enfermería sigue en su lista del día. Los doctores disponen de
              calendario además de la lista, incluida odontología. */}
          {!isNurse && (
            <div className="inline-flex rounded-xl border border-slate-200 overflow-hidden bg-white">
              {[['calendar', 'Calendario'], ['list', 'Lista']].map(([v, label]) => (
                <button
                  key={v}
                  onClick={() => setView(v)}
                  className={`px-4 py-2.5 text-sm font-medium cursor-pointer border-none transition-colors ${
                    view === v
                      ? 'bg-emerald-600 text-white'
                      : 'bg-white text-slate-600 hover:bg-emerald-50'
                  }`}
                >
                  {label}
                </button>
              ))}
            </div>
          )}
          {/* SOLO EL SUPER USUARIO (sep-2026): el servidor ya no se lo acepta a
              nadie más (`requireSuperAdmin` en la ruta). */}
          {user?.isSuperAdmin && (
            <button
              onClick={() => setExcelModal(true)}
              title="Descargar en Excel las citas que se están viendo, o un rango de fechas"
              className="flex items-center gap-2 px-4 py-2.5 rounded-xl text-sm font-medium cursor-pointer border bg-white text-emerald-700 border-emerald-200 hover:bg-emerald-50"
            >
              <HiOutlineArrowDownTray className="w-4 h-4" /> Excel
            </button>
          )}
          {canWrite && (
            <button
              onClick={openNew}
              className="flex items-center gap-2 bg-gradient-to-r from-emerald-600 to-teal-600 hover:from-emerald-700 hover:to-teal-700 text-white px-5 py-2.5 rounded-xl text-sm font-medium cursor-pointer border-none shadow-lg shadow-emerald-200/50 transition-all"
            >
              <HiOutlinePlus className="w-5 h-5" /> Nueva Cita
            </button>
          )}
        </div>
      </div>

      {/** BANNER DE BLOQUEOS del período visible (día en lista, mes en
        * calendario). Antes el bloqueo era solo una fila rosa dentro de la lista
        * del día — y en calendario no se veía en ninguna parte. Ahora quien
        * agenda ve, de un vistazo, que hay horarios bloqueados y por qué (llega
        * en vivo por socket: ver `timeblock:changed`).
        * A ENFERMERÍA NO: ella no agenda — es un mensaje que no le toca.
        * A LOS DOCTORES TAMPOCO (sep-2026, a pedido de la clínica): no agendan,
        * y el aviso solo les llenaba su agenda.
        */}
      {!isNurse && !isDoctor && (bloquesDia || []).length > 0 && (
        <div className="mb-2 sm:mb-3 rounded-xl border border-rose-200 bg-rose-50 px-3 py-2.5">
          <p className="text-xs font-semibold text-rose-700 uppercase tracking-wide flex items-center gap-1.5">
            <HiOutlineLockClosed className="w-4 h-4" />
            Horario bloqueado por administración ({bloquesDia.length})
          </p>
          <div className="mt-1 space-y-0.5">
            {bloquesDia.slice(0, 4).map((b) => (
              <p key={b._id} className="text-xs text-rose-700/90">
                <b>
                  {b.allDay
                    ? 'Todo el día'
                    : `${b.startTime || '00:00'} — ${b.endTime || '23:59'}`}
                  {view === 'calendar' && b.startDate
                    ? ` · ${new Date(b.startDate).toLocaleDateString()}`
                    : ''}
                </b>
                {b.service?.name ? <> · Solo «{b.service.name}»</> : null}
                {b.doctor?.name ? <> · Dr. {b.doctor.name}</> : null}
                {b.clinic?.nombreComercial || b.clinic?.name ? (
                  <> · {b.clinic?.nombreComercial || b.clinic?.name}</>
                ) : null}
                {b.reason ? <> — {b.reason}</> : null}
              </p>
            ))}
            {bloquesDia.length > 4 && (
              <p className="text-xs text-rose-500">… y {bloquesDia.length - 4} más</p>
            )}
          </div>
        </div>
      )}

      {/**
        * LOS FILTROS OCUPAN LO MÍNIMO.
        *
        * Antes esta tarjeta se llevaba media pantalla —buscador, fila del día y
        * seis desplegables, cada uno en su renglón— y la tabla de citas, que es a
        * lo que se entra, empezaba por debajo del pliegue. Y los filtros no se
        * usan en cada visita: el día y el buscador sí, el resto casi nunca.
        *
        * Lo que se hizo: el buscador y la navegación del día comparten fila en
        * pantalla ancha, los desplegables van a cuatro columnas en vez de tres,
        * y todo con menos aire (`py-2` en vez de `py-2.5`, `gap-2`). En el móvil
        * sigue plegado como estaba.
        */}
      {(view === 'list' || view === 'calendar') && (
        <div className="bg-white rounded-2xl shadow-md shadow-slate-200/60 border border-emerald-100 mb-3 md:mb-4 p-2.5 md:p-3 space-y-2">
          <div className="flex flex-col lg:flex-row lg:items-center gap-2">
          <div className="relative flex-1 min-w-0">
            <HiOutlineMagnifyingGlass className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-slate-400" />
            <input
              type="text"
              value={filter.patientQuery}
              onChange={(e) => {
                setFilter({ ...filter, patientQuery: e.target.value });
                if (isDoctor) setDoctorSearchPage(0);
              }}
              placeholder="Buscar paciente por nombre, cédula o teléfono..."
              className="w-full pl-9 pr-4 py-2 border border-slate-200 rounded-xl text-sm outline-none focus:ring-2 focus:ring-emerald-500 focus:border-emerald-500 bg-slate-50/50"
            />
          </div>
          {/* Navegación de día (solo lista): la lista muestra un único día.
              En el móvil las flechas son solo el símbolo y la fecha se estira:
              con el texto completo esto se partía en tres líneas. */}
          {view === 'list' && (
            <div className="flex items-center gap-1.5 lg:shrink-0">
              <button
                onClick={() => moveDay(-1)}
                title="Día anterior"
                aria-label="Día anterior"
                className="px-3 py-2 rounded-lg bg-white border border-slate-200 hover:bg-slate-50 cursor-pointer text-sm shrink-0"
              >
                <span className="md:hidden">‹</span>
                <span className="hidden md:inline">‹ Día anterior</span>
              </button>
              <DateInput
                value={listDay}
                onChange={(e) => setListDay(e.target.value)}
                className="flex-1 md:flex-none min-w-0 px-3 md:px-4 py-2 border border-slate-200 rounded-xl text-sm bg-slate-50/50"
              />
              <button
                onClick={() => moveDay(1)}
                title="Día siguiente"
                aria-label="Día siguiente"
                className="px-3 py-2 rounded-lg bg-white border border-slate-200 hover:bg-slate-50 cursor-pointer text-sm shrink-0"
              >
                <span className="md:hidden">›</span>
                <span className="hidden md:inline">Día siguiente ›</span>
              </button>
              <button
                onClick={() => setListDay(toYmd(new Date()))}
                className={`px-3 py-2 rounded-lg cursor-pointer text-sm transition-colors shrink-0 ${
                  listDay === toYmd(new Date())
                    ? 'bg-emerald-600 text-white border-none'
                    : 'bg-white text-slate-600 border border-slate-200 hover:bg-slate-50'
                }`}
              >
                Hoy
              </button>
              {/* Atajo al envío de recordatorios YA APUNTANDO al día que se está
                  mirando: el caso real es abrir la agenda de mañana por la tarde
                  y mandarles el aviso desde ahí, sin volver a elegir la fecha. */}
              {puedeEnviarRecordatorios && (
                <button
                  onClick={() => navigate(`/contacts?tab=reminders&date=${listDay}&nuevo=1`)}
                  title="Enviar recordatorios de WhatsApp a las citas de este día"
                  className="px-3 py-2 rounded-lg cursor-pointer text-sm bg-white text-violet-700 border border-violet-200 hover:bg-violet-50 shrink-0 flex items-center gap-1.5"
                >
                  <HiOutlinePaperAirplane className="w-4 h-4" />
                  <span className="hidden md:inline">Recordatorios</span>
                </button>
              )}
            </div>
          )}
          </div>

          {/* Los filtros de abajo se usan de vez en cuando; las citas, siempre.
              En el móvil van plegados, con el número de los que estén puestos
              para que no se queden activos sin que se vea. */}
          {/* LOS FILTROS NO SON DEL ENFERMERO (sep-2026): su bandeja ya decide
              qué ve, y los desplegables —que no usaba— le empujaban la lista de
              trabajo fuera de la pantalla. Quedan el buscador y la navegación
              del día.
              NI DEL DOCTOR (oct-2026, a pedido de la clínica): ninguna
              especialidad los usaba; le queda el buscador del paciente y sus
              burbujas. */}
          {!isNurse && !isDoctor && (
          <button
            type="button"
            onClick={() => setFiltrosAbiertos((v) => !v)}
            className="md:hidden w-full flex items-center justify-between px-3 py-2 rounded-lg border border-slate-200 bg-slate-50/50 text-sm text-slate-600 cursor-pointer"
          >
            <span className="flex items-center gap-2">
              <HiOutlineAdjustmentsHorizontal className="w-4 h-4" />
              Filtros
              {filtrosActivos > 0 && (
                <span className="px-1.5 py-0.5 rounded-full bg-emerald-100 text-emerald-700 text-[10px] font-bold">
                  {filtrosActivos}
                </span>
              )}
            </span>
            <HiOutlineChevronDown
              className={`w-4 h-4 transition-transform ${filtrosAbiertos ? 'rotate-180' : ''}`}
            />
          </button>
          )}

          {!isNurse && !isDoctor && (
          <div
            className={`${filtrosAbiertos ? 'grid' : 'hidden'} md:grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-2`}
          >
            {/* Pedir un estado concreto es más específico que una bandeja, así
                que manda: se vuelve a «Todas» para que la lista no salga vacía
                por la contradicción entre los dos controles. */}
            <select
              value={filter.status}
              onChange={(e) => {
                setFilter({ ...filter, status: e.target.value });
                if (e.target.value) setBandeja('todas');
                // El desplegable y las burbujas de estado dicen lo mismo de dos
                // formas: al usar el desplegable, la burbuja vuelve a «Todas»
                // para que nunca den juntos una lista vacía.
                setBurbujaEstado('');
              }}
              className="px-3 py-2 border border-slate-200 rounded-xl text-sm outline-none focus:ring-2 focus:ring-emerald-500 focus:border-emerald-500 bg-slate-50/50"
            >
              <option value="">Todos los estados</option>
              {Object.entries(statusLabels).map(([k, v]) => (
                <option key={k} value={k}>{v}</option>
              ))}
            </select>
            <select
              value={filter.isFirstVisit}
              onChange={(e) => setFilter({ ...filter, isFirstVisit: e.target.value })}
              className="px-3 py-2 border border-slate-200 rounded-xl text-sm outline-none focus:ring-2 focus:ring-emerald-500 focus:border-emerald-500 bg-slate-50/50"
            >
              <option value="">Todos los pacientes</option>
              <option value="true">Solo pacientes nuevos</option>
              <option value="false">Solo pacientes recurrentes</option>
            </select>
            {/**
              * EL SUERO DE ENFERMERÍA (sep-2026): «Falta asignar suero» son las
              * citas que el doctor dejó esperando la decisión de mostrador, y
              * «Suero pendiente» las que el paciente decidió no aplicarse en esa
              * visita. Ninguna de las dos sale en la bandeja de enfermería hasta
              * que se resuelvan.
              */}
            <select
              value={filter.serumStatus}
              onChange={(e) => setFilter({ ...filter, serumStatus: e.target.value })}
              className="px-3 py-2 border border-slate-200 rounded-xl text-sm outline-none focus:ring-2 focus:ring-emerald-500 focus:border-emerald-500 bg-slate-50/50"
            >
              <option value="">Suero: todas</option>
              <option value="por_asignar">Falta asignar suero</option>
              <option value="aplazado">Suero pendiente</option>
            </select>
            {(!isDoctor || esOdontologia) && (
              <div className="flex flex-col gap-1.5">
                {/* VARIOS SERVICIOS (sep-2026): el autocomplete añade y los
                    chips quitan. Cada uno con SU color de catálogo, igual que
                    en la lista del propio autocomplete. */}
                <ProductAutocomplete
                  products={serviciosDelFiltro}
                  value=""
                  onSelect={(p) => {
                    if (p && !filter.services.some((sid) => String(sid) === String(p._id))) {
                      setFilter({ ...filter, services: [...filter.services, p._id], excludedServices: filter.excludedServices.filter((id) => String(id) !== String(p._id)) });
                    }
                  }}
                  placeholder="Filtrar por servicio..."
                />
                {filter.services.length > 0 && (
                  <div className="flex flex-wrap gap-1.5">
                    {filter.services.map((sid) => {
                      const svc = services.find((s) => String(s._id) === String(sid));
                      return (
                        <span
                          key={sid}
                          className="inline-flex items-center gap-1.5 pl-2 pr-1 py-1 rounded-full bg-slate-100 text-xs text-slate-700"
                        >
                          <span
                            className="w-2 h-2 rounded-full shrink-0"
                            style={{ backgroundColor: svc?.color || '#94a3b8' }}
                          />
                          <span className="max-w-[160px] truncate">{svc?.name || 'Servicio'}</span>
                          <button
                            type="button"
                            onClick={() => setFilter({
                              ...filter,
                              services: filter.services.filter((x) => String(x) !== String(sid)),
                            })}
                            title="Quitar del filtro"
                            className="text-slate-400 hover:text-slate-700 bg-transparent border-none cursor-pointer leading-none"
                          >
                            ✕
                          </button>
                        </span>
                      );
                    })}
                  </div>
                )}
              </div>
            )}
            <div className="flex flex-col gap-1.5">
              <ProductAutocomplete products={serviciosDelFiltro} value="" placeholder="Excluir servicios de las citas…" onSelect={(service) => {
                if (!service || filter.excludedServices.some((id) => String(id) === String(service._id))) return;
                setFilter({ ...filter, excludedServices: [...filter.excludedServices, service._id], services: filter.services.filter((id) => String(id) !== String(service._id)) });
              }} />
              {filter.excludedServices.length > 0 && <>
                <div className="flex flex-wrap gap-1.5">{filter.excludedServices.map((id) => {
                  const service = services.find((item) => String(item._id) === String(id));
                  return <span key={id} className="inline-flex items-center gap-1.5 rounded-full bg-rose-50 py-1 pl-2 pr-1 text-xs text-rose-700"><span className="max-w-[160px] truncate">Excluir: {service?.name || 'Servicio'}</span><button type="button" title="Dejar de excluir este servicio" onClick={() => setFilter({ ...filter, excludedServices: filter.excludedServices.filter((value) => String(value) !== String(id)) })} className="cursor-pointer border-none bg-transparent px-1 text-rose-500 hover:text-rose-800">✕</button></span>;
                })}</div>
                <p className="text-[11px] text-slate-500">Se oculta toda cita que contenga cualquiera de estos servicios, como principal o adicional.</p>
              </>}
            </div>
            {(!isDoctor || esOdontologia) && (
              /* FILTRO POR DOCTOR (sep-2026). `doctors` es el listado que ya
                 carga la agenda para la asignación de turnos (solo activos).
                 CON BUSCADOR (oct-2026): con treinta doctores se tarda menos
                 escribiendo el apellido que bajando la lista. */
              <SearchableSelect
                options={doctoresDelFiltro}
                value={filter.doctor}
                onChange={(v) => setFilter({ ...filter, doctor: v })}
                getLabel={doctorOptionLabel}
                getSearchText={(d) => `${d.name || ''} ${d.specialty || ''} ${doctorOptionLabel(d)}`}
                placeholder="Todos los doctores"
                searchPlaceholder="Buscar doctor por nombre…"
                allowClear
                className="!py-2 !bg-slate-50/50"
              />
            )}
            {(!isDoctor || esOdontologia) && sucursalesDelFiltro.length > 1 && (
              <select
                value={filter.clinic}
                onChange={(e) => setFilter({ ...filter, clinic: e.target.value })}
                className="px-3 py-2 border border-slate-200 rounded-xl text-sm bg-slate-50/50"
              >
                <option value="">{veTodasLasEmpresas ? 'Todas las empresas' : 'Todas las sucursales'}</option>
                <ClinicOptionsByCompany clinics={sucursalesDelFiltro} conEmpresas={veTodasLasEmpresas} />
              </select>
            )}
            {/* Filtros por hora: solo tienen sentido en la lista (un día).
                Llevan rótulo porque `placeholder` no hace nada en un input de
                hora: se veían dos campos "--:--" idénticos, sin saber cuál era
                el desde y cuál el hasta. */}
            {view === 'list' && (
              <>
                <label className="flex items-center gap-2 px-3 py-1.5 border border-slate-200 rounded-xl text-sm bg-slate-50/50">
                  <span className="text-xs text-slate-500 shrink-0">Desde</span>
                  <input
                    type="time"
                    value={filter.timeFrom}
                    onChange={(e) => setFilter({ ...filter, timeFrom: e.target.value })}
                    className="flex-1 min-w-0 bg-transparent border-none outline-none text-sm"
                  />
                </label>
                <label className="flex items-center gap-2 px-3 py-1.5 border border-slate-200 rounded-xl text-sm bg-slate-50/50">
                  <span className="text-xs text-slate-500 shrink-0">Hasta</span>
                  <input
                    type="time"
                    value={filter.timeTo}
                    onChange={(e) => setFilter({ ...filter, timeTo: e.target.value })}
                    className="flex-1 min-w-0 bg-transparent border-none outline-none text-sm"
                  />
                 </label>
               </>
             )}
          </div>
          )}

          <div className="flex items-center justify-between text-[11px] text-slate-500">
            {/* En la lista cuenta lo que se está viendo (la bandeja abierta); en
                el calendario, el mes entero — que ahora es el resumen ligero,
                no las citas completas. */}
            <span>
              Total filtrado:{' '}
              <strong className="text-slate-800">
                {view === 'calendar'
                  ? (calResumen || []).reduce((t, r) => t + (Number(r.total) || 0), 0)
                  : filteredAppointments.length}
              </strong>{' '}
              citas
            </span>
            {(filter.services?.length || filter.excludedServices?.length || filter.doctor || filter.clinic || filter.timeFrom || filter.timeTo || filter.status || filter.isFirstVisit || filter.patientQuery || filter.serumStatus) && (
              <button
                onClick={() => setFilter({ startDate: '', endDate: '', status: '', isFirstVisit: '', clinic: '', services: [], excludedServices: [], doctor: '', timeFrom: '', timeTo: '', patientQuery: '', serumStatus: '' })}
                className="text-emerald-600 hover:underline border-none bg-transparent cursor-pointer"
              >Limpiar filtros</button>
            )}
          </div>
        </div>
      )}

      {isDoctor && filter.patientQuery.trim().length >= 2 && (
        <section className="bg-white rounded-2xl shadow-md shadow-slate-200/60 border border-emerald-100 mb-3 md:mb-4 p-3 md:p-4" aria-label="Citas del paciente en todas las fechas">
          <div className="flex flex-wrap items-center justify-between gap-2 mb-2">
            <h2 className="text-sm font-semibold text-slate-800">Citas del paciente en todas las fechas</h2>
            <span className="text-xs text-slate-500">Abre una cita o revisa su atención</span>
          </div>
          {doctorSearchError && <p className="text-sm text-rose-600">No se pudo buscar. Intenta escribir de nuevo.</p>}
          {!doctorSearchError && doctorSearchLoading && doctorSearchPage === 0 && <p className="text-sm text-slate-500">Buscando citas…</p>}
          {!doctorSearchError && !doctorSearchLoading && doctorSearchResults.length === 0 && <p className="text-sm text-slate-500">No se encontraron citas para este paciente.</p>}
          {doctorSearchResults.length > 0 && (
            <div className="divide-y divide-slate-100">
              {doctorSearchResults.map((apt) => (
                <div key={apt._id} className="flex flex-wrap items-center justify-between gap-2 py-2.5">
                  <div className="min-w-0">
                    <p className="text-sm font-medium text-slate-800">{apt.patient?.firstName} {apt.patient?.lastName}</p>
                    <p className="text-xs text-slate-500">
                      {formatLocalDate(apt.date)} · {apt.startTime || 'Sin hora'} · {apt.serviceName || 'Cita'} · {statusLabels[apt.status] || apt.status}
                      {apt.clinic?.nombreComercial || apt.clinic?.name ? ` · ${apt.clinic.nombreComercial || apt.clinic.name}` : ''}
                    </p>
                  </div>
                  <div className="flex items-center gap-2">
                    <button type="button" onClick={() => openDetail(apt._id)} className="px-3 py-1.5 rounded-lg border border-slate-200 text-slate-700 hover:bg-slate-50 text-xs font-medium cursor-pointer">Ver cita</button>
                    {puedeVerConsulta(apt) && (
                      <button type="button" onClick={() => setConsultaModal(apt)} className="px-3 py-1.5 rounded-lg border border-emerald-200 text-emerald-700 hover:bg-emerald-50 text-xs font-medium cursor-pointer">Ver atención</button>
                    )}
                  </div>
                </div>
              ))}
            </div>
          )}
          {!doctorSearchError && doctorSearchHasMore && (
            <button type="button" disabled={doctorSearchLoading} onClick={() => setDoctorSearchPage((p) => p + 1)} className="mt-2 px-3 py-1.5 rounded-lg border border-emerald-200 text-emerald-700 hover:bg-emerald-50 text-xs font-medium cursor-pointer disabled:opacity-50">
              {doctorSearchLoading ? 'Cargando…' : 'Ver más citas'}
            </button>
          )}
        </section>
      )}

      {/* Totales por estado y por sucursal: para quien lleva la agenda (quien
          atiende ya tiene sus bandejas con su propia cuenta). */}
      {!usaBandejas && (
        <ResumenEstadosAgenda
          resumen={resumenAgenda}
          cargando={loading}
          titulo={view === 'calendar'
            ? `Resumen de ${MONTH_NAMES[calMonth.getMonth()].toLowerCase()} ${calMonth.getFullYear()}`
            : `Resumen del ${fmtDate(listDay)}`}
        />
      )}

      {view === 'calendar' && (
        <div className="bg-white rounded-2xl shadow-md shadow-slate-200/60 border border-emerald-100 overflow-hidden mb-6">
          {/* Navegación de mes */}
          <div className="flex items-center justify-between px-5 py-3 border-b border-emerald-50">
            <button
              onClick={() => moveMonth(-1)}
              className="px-3 py-1.5 rounded-lg bg-white border border-slate-200 hover:bg-slate-50 cursor-pointer"
            >
              ‹
            </button>
            <h2 className="text-base font-semibold text-slate-800">
              {MONTH_NAMES[calMonth.getMonth()]} {calMonth.getFullYear()}
            </h2>
            <div className="flex items-center gap-2">
              <button
                onClick={() => setCalMonth(new Date(new Date().getFullYear(), new Date().getMonth(), 1))}
                className="px-3 py-1.5 rounded-lg text-sm bg-white border border-slate-200 hover:bg-slate-50 cursor-pointer"
              >
                Hoy
              </button>
              <button
                onClick={() => moveMonth(1)}
                className="px-3 py-1.5 rounded-lg bg-white border border-slate-200 hover:bg-slate-50 cursor-pointer"
              >
                ›
              </button>
            </div>
          </div>
          {/* Cabecera de días */}
          <div className="grid grid-cols-7 bg-emerald-50/40 text-emerald-700 text-xs font-semibold">
            {WEEKDAY_NAMES.map((w) => (
              <div key={w} className="text-center py-2">{w}</div>
            ))}
          </div>
          {/* Cuadrícula del mes */}
          <div className="grid grid-cols-7">
            {calendarCells.map((d, idx) => {
              if (!d) return <div key={`e${idx}`} className="border-t border-l border-slate-100 min-h-[92px] bg-slate-50/30" />;
              const ymd = toYmd(d);
              const isToday = ymd === toYmd(new Date());
              // Los contadores vienen DEL SERVIDOR (calResumen): por día, total
              // y estado. La cuadrícula no pinta nada más de cada cita.
              const dia = calResumenMap.get(ymd);
              return (
                <button
                  key={ymd}
                  onClick={() => openDay(d)}
                  className={`text-left border-t border-l border-slate-100 min-h-[92px] p-1.5 cursor-pointer hover:bg-emerald-50/60 transition-colors bg-transparent ${
                    isToday ? 'ring-2 ring-inset ring-emerald-400' : ''
                  }`}
                >
                  <div className={`text-xs font-semibold mb-1 ${isToday ? 'text-emerald-700' : 'text-slate-600'}`}>
                    {d.getDate()}
                  </div>
                  {dia && dia.total > 0 ? (
                    <div className="space-y-0.5">
                      <div className="text-[11px] font-bold text-slate-700">{dia.total} cita{dia.total !== 1 ? 's' : ''}</div>
                      <div className="flex flex-wrap gap-1">
                        {dia.pendiente > 0 && (
                          <span className="text-[10px] px-1.5 py-0.5 rounded bg-amber-100 text-amber-700">{dia.pendiente} pend.</span>
                        )}
                        {dia.asistida > 0 && (
                          <span className="text-[10px] px-1.5 py-0.5 rounded bg-emerald-100 text-emerald-700">{dia.asistida} asist.</span>
                        )}
                        {dia.no_asistio > 0 && (
                          <span className="text-[10px] px-1.5 py-0.5 rounded bg-rose-100 text-rose-700">{dia.no_asistio} no</span>
                        )}
                      </div>
                    </div>
                  ) : null}
                </button>
              );
            })}
          </div>
          <div className="px-5 py-2 text-xs text-slate-400 border-t border-slate-100">
            Haz clic en un día para ver sus citas en forma de tabla, ordenadas por horario.
          </div>
        </div>
      )}

      {/**
        * BANDEJAS: pendientes → en atención → finalizadas.
        *
        * Va justo encima de la lista y debajo de los filtros porque es lo último
        * que se decide antes de mirar las citas: primero QUÉ día y qué filtros,
        * después EN QUÉ punto están. Cada pestaña lleva su cuenta para que se
        * vea lo que hay detrás sin tener que entrar a mirar.
        *
        * SOLO PARA EL ENFERMERO (sep-2026): son sub-estados de SU atención
        * («nadie la ha tomado» / «la estoy atendiendo» / «terminé mi parte») y
        * al resto de la agenda solo le llenaban la pantalla — mostrador y
        * administración ya llevan la agenda por el estado de la cita.
        *
        * Y PARA LOS DOCTORES (oct-2026): Pendientes / Asistidas / Completadas,
        * por su turno (ver BANDEJAS_DOCTOR).
        */}
      {view !== 'calendar' && usaBandejas && (
        <div className="flex gap-1.5 overflow-x-auto mb-2 md:mb-3 pb-0.5">
          {bandejasDelRol.map(([id, label]) => (
            <button
              key={id}
              onClick={() => {
                setBandeja(id);
                // El desplegable de estado y las bandejas dicen lo mismo de dos
                // formas: si quedaran los dos puestos, un «Pendientes» sobre un
                // filtro «Completada» daría una lista vacía sin explicar por qué.
                if (filter.status) setFilter((f) => ({ ...f, status: '' }));
              }}
              className={`shrink-0 flex items-center gap-1.5 px-3 sm:px-4 py-2 rounded-xl text-sm font-medium cursor-pointer border transition-colors ${
                bandeja === id
                  ? 'bg-emerald-600 text-white border-emerald-600'
                  : 'bg-white text-slate-600 border-slate-200 hover:bg-emerald-50'
              }`}
            >
              {label}
              <span
                className={`px-1.5 py-0.5 rounded-full text-[10px] font-bold ${
                  bandeja === id ? 'bg-white/25 text-white' : 'bg-slate-100 text-slate-500'
                }`}
              >
                {conteoBandejas[id]}
              </span>
            </button>
          ))}
        </div>
      )}

      {/**
       * BURBUJAS DE ESTADO para marketing, call center, cajero y administración
       * (sep-2026): las burbujas de antes, de vuelta, ahora por el ESTADO de la
       * cita. Misma forma que las bandejas de enfermería —que NO se tocan— y
       * mismo trato con el desplegable de estado: uno de los dos se apaga al
       * abrir el otro, para que nunca den la lista vacía por contradicción.
       * Solo en la vista de lista, como las bandejas.
       */}
      {view !== 'calendar' && veBurbujasEstado && (
        <div className="flex gap-1.5 overflow-x-auto mb-2 md:mb-3 pb-0.5">
          {BURBUJAS_ESTADO.map(([id, label]) => {
            const activa = id === 'todas' ? !burbujaEstado : burbujaEstado === id;
            return (
              <button
                key={id}
                onClick={() => {
                  setBurbujaEstado(id === 'todas' ? '' : id);
                  // Mismo acuerdo que las bandejas del enfermero: el desplegable
                  // de estado dice lo mismo de otra forma.
                  if (filter.status) setFilter((f) => ({ ...f, status: '' }));
                }}
                className={`shrink-0 flex items-center gap-1.5 px-3 sm:px-4 py-2 rounded-xl text-sm font-medium cursor-pointer border transition-colors ${
                  activa
                    ? 'bg-emerald-600 text-white border-emerald-600'
                    : 'bg-white text-slate-600 border-slate-200 hover:bg-emerald-50'
                }`}
              >
                {label}
                <span
                  className={`px-1.5 py-0.5 rounded-full text-[10px] font-bold ${
                    activa ? 'bg-white/25 text-white' : 'bg-slate-100 text-slate-500'
                  }`}
                >
                  {conteoBurbujas[id]}
                </span>
              </button>
            );
          })}
        </div>
      )}

      {view !== 'calendar' && (
      // En móvil la tabla se recompone como tarjetas (.tbl-cards, ver index.css):
      // seis columnas no caben, y arrastrar de lado escondía justo el estado y
      // los botones. El contenedor pierde el marco ahí porque cada tarjeta trae
      // el suyo.
      <div className="appointments-table-container md:bg-white md:rounded-2xl md:shadow-md md:shadow-slate-200/60 md:border md:border-emerald-100 overflow-hidden">
        <div className="md:overflow-x-auto">
          <table className="tbl tbl-cards appointments-table">
            <thead>
              <tr className="bg-emerald-50/50 border-b border-emerald-100">
                <th className="text-left px-6 py-3.5 text-xs font-semibold text-emerald-700 uppercase tracking-wider">
                  Fecha
                </th>
                <th className="text-left px-6 py-3.5 text-xs font-semibold text-emerald-700 uppercase tracking-wider">
                  Hora
                </th>
                <th className="text-left px-6 py-3.5 text-xs font-semibold text-emerald-700 uppercase tracking-wider">
                  Paciente
                </th>
                {/* Ya no se oculta en móvil: ahí no es una columna que estorbe,
                    es una línea más de la tarjeta. */}
                <th className="text-left px-6 py-3.5 text-xs font-semibold text-emerald-700 uppercase tracking-wider">
                  Servicio / Programa
                </th>
                <th className="text-left px-6 py-3.5 text-xs font-semibold text-emerald-700 uppercase tracking-wider">
                  Estado
                </th>
                <th className="text-right px-6 py-3.5 text-xs font-semibold text-emerald-700 uppercase tracking-wider">
                  Acciones
                </th>
              </tr>
            </thead>
            <tbody>
              {loading ? (
                <tr>
                  <td colSpan="6" className="text-center py-10 text-slate-500">
                    Cargando...
                  </td>
                </tr>
              ) : filasDelDia.length === 0 ? (
                <tr>
                  <td colSpan="6" className="text-center py-10 text-slate-500">
                    No se encontraron citas
                  </td>
                </tr>
              ) : (
                filasDelDia.map((fila) => {
                  if (fila.tipo === 'bloqueo') {
                    return <FilaBloqueo key={`bloq-${fila.b._id}`} b={fila.b} />;
                  }
                  const { apt, idx: aptIdx } = fila;
                  const editable = canEdit(apt);
                  /**
                   * QUIÉN TIENE LA PELOTA AHORA. Todo lo que ofrece esta fila se
                   * decide con `currentTurnUser`, NO con los espejos `doctor` /
                   * `attendedByNurse`: esos apuntan al ÚLTIMO que atendió cuando
                   * ya no queda turno suyo pendiente —es lo correcto para
                   * comisiones y reportes— y por eso el doctor que ya había
                   * guardado su seguimiento seguía viendo «Atender» de un
                   * paciente que ya estaba con enfermería.
                   */
                  const idDe = (v) => String(v?._id || v || '');
                  const conTurnos = (apt.turns || []).length > 0;
                  // ODONTOLOGÍA COMPARTIDA (sep-2026): el turno de CUALQUIER
                  // odontólogo es también el mío — todos pueden entrar a atender
                  // la misma cita (lo marca el servidor: de los demás solo llega
                  // el nombre).
                  const esMiTurno = idDe(apt.currentTurnUser) === String(user?.id)
                    || (esOdontologia && !!apt.turnoOdontologiaCompartido);
                  const yaAtendi = (apt.turns || []).some(
                    (t) => t.status === 'completado' && idDe(t.user) === String(user?.id)
                  );
                  // Turno de enfermería LIBRE: lo puede tomar cualquiera. En las
                  // citas viejas (sin turnos) sigue mandando el campo de antes.
                  // RETENIDA POR EL SUERO (sep-2026): con «falta asignar suero»
                  // o «suero pendiente», la tarjeta no abre el modal de
                  // enfermería — ni libre ni nombrada; la libera mostrador.
                  const retenidaPorSuero = !!apt.serumStatus;
                  const enfermeriaLibre = conTurnos
                    ? apt.currentTurnKind === 'enfermeria' && !apt.currentTurnUser && !retenidaPorSuero
                    : !apt.attendedByNurse;
                  // Ya es suyo: puede ver la receta y cerrar su parte. El paso
                  // de enfermería es COMPARTIDO (sep-2026): también cuenta un
                  // pendiente a mi nombre — pero SOLO cuando ya le toca a
                  // enfermería (si el paciente está con el doctor, nada sale).
                  const enfermeriaMia = conTurnos
                    ? apt.currentTurnKind === 'enfermeria'
                      && !retenidaPorSuero
                      && (
                        esMiTurno
                        || (apt.turns || []).some(
                          (t) => t.kind === 'enfermeria' && t.status === 'pendiente' && t.order === turnoVigente(apt)?.order && idDe(t.user) === String(user?.id)
                        )
                      )
                    : idDe(apt.attendedByNurse) === String(user?.id);
                  /**
                   * ¿PUEDO VOLVER A ENTRAR A CORREGIR LO QUE ESCRIBÍ?
                   *
                   * Sí, en cuanto hice lo mío en esta cita — esté completada o
                   * todavía en manos del siguiente profesional. Antes solo se
                   * ofrecía en las completadas, y a quien ya había atendido una
                   * cita que seguía viva le salía un cartelito de «Ya atendida»
                   * y ahí se acababa todo: el doctor que escribió la impresión
                   * diagnóstica y se olvidó de subir el archivo no tenía por
                   * dónde volver. Un olvido no puede depender de que la cita
                   * llegue a completarse (que además puede ser mañana).
                   *
                   * Si la cita sigue siendo MÍA no hace falta: para eso están
                   * «Atender» y «Receta», que es por donde se entra a trabajar.
                   * Pero solo mientras esté VIVA: una cita cerrada no la tiene
                   * ya nadie, por mucho que su turno diga otra cosa (ver abajo).
                   */
                  const laTengoYo =
                    apt.status !== 'completada'
                    && (esMiTurno || (apt.status === 'asistida' && isNurse && enfermeriaMia));
                  /**
                   * Con la cita CERRADA basta con ser su doctor (o su enfermera)
                   * para poder volver a entrar, aunque el turno no lo diga.
                   *
                   * Antes se exigía un turno `completado` a mi nombre, y solo se
                   * caía al espejo en citas sin turnos. El resultado fue el caso
                   * que reportó la clínica: quien cerró con el botón «Finalizar»
                   * dejaba la cita completada CON SU TURNO PENDIENTE (eso ya se
                   * arregló en `endConsultation`), y entonces no le salía ni
                   * «Ver / corregir» —porque no había turno cerrado suyo— ni
                   * «Atender» —porque la cita estaba completada—: se quedaba sin
                   * ninguna forma de volver a lo que acababa de escribir.
                   *
                   * El espejo vale aquí porque la cita ya terminó: apunta a
                   * quien la atendió, que es exactamente a quien preguntamos.
                   */
                  const soyElEspejo =
                    idDe(apt.doctor) === String(user?.id)
                    || idDe(apt.attendedByNurse) === String(user?.id);
                  const puedoCorregir =
                    (isDoctor || isNurse)
                    && ['asistida', 'completada'].includes(apt.status)
                    && !laTengoYo
                    && (yaAtendi || (apt.status === 'completada' && soyElEspejo));
                  const showDoctorTimer =
                    isDoctor && esMiTurno && apt.status !== 'completada';
                  const inProgress =
                    apt.consultationStartedAt && !apt.consultationEndedAt;
                  // Separador de fecha: cabecera cuando cambia el día (vista de agenda).
                  const prev = filteredAppointments[aptIdx - 1];
                  const dayKey = formatLocalDate(apt.date);
                  const showDayHeader = !prev || formatLocalDate(prev.date) !== dayKey;
                  /**
                   * EL RÓTULO «ATENDIDA HH:MM» PARA LA ENFERMERA (sep-2026).
                   *
                   * La hora sale de CUALQUIER `startedAt` de la cita: con la
                   * cola doctor → doctor → enfermería, basta que el doctor
                   * arrancara su consulta para que la fila dijera «Atendida
                   * 09:40» a la enfermera cuyo turno todavía no ha empezado —
                   * la cita se veía atendida sin que nadie la hubiera pasado.
                   * Para ella el rótulo solo tiene sentido cuando SU turno ya
                   * arrancó; mientras tanto, la cola de profesionales (▸ Enf.)
                   * es lo que dice quién sigue.
                   */
                  const enTurnoPendienteEnfermeria =
                    isNurse
                    && apt.currentTurnKind === 'enfermeria'
                    && !((apt.turns || []).find(
                      (t) => t.kind === 'enfermeria' && t.status === 'pendiente'
                    )?.startedAt);
                  const atencion = enTurnoPendienteEnfermeria ? null : textoAtencion(apt);
                  // Solo interesa señalar al que llegó tarde: ver `llegada`.
                  const llegadaDelPaciente = llegada(apt);
                  const llegadaTarde = llegadaDelPaciente?.tarde ? llegadaDelPaciente : null;
                  const extras = serviciosExtra(apt);
                    /**
                     * LA CARD ES EL BOTÓN DEL ENFERMERO.
                     *
                     * Enfermería trabaja desde el móvil: un tap en cualquiera
                     * parte de la fila abre el modal de acciones (Atender /
                     * Continuar / Terminar), en vez de luchar con botones
                     * pequeños que en iOS no siempre respondían. Solo en los
                     * estados donde hay algo por hacer: lo ya cerrado o
                     * cancelado no ofrece nada. Una cita en la bandeja
                     * «finalizado» tampoco (no hay acción que toque).
                     * 'completada' SÍ cuenta cuando le queda SU turno
                     * pendiente — cita trabada que hay que reclamar y cerrar
                     * (ver `bandejaDe`) — y las completadas de verdad no
                     * cumplen ninguna de las dos condiciones.
                     */
                    const enJuegoParaEnfermeria =
                      isNurse
                      && ['pendiente', 'confirmada', 'asistida', 'completada'].includes(apt.status)
                      && (enfermeriaLibre || enfermeriaMia);
                    const handleCardClick = enJuegoParaEnfermeria
                      ? () => setNurseActionModal(apt)
                      : undefined;
                    /**
                     * LAS OPCIONES DE ESTA CITA, para quien mira y su estado.
                     * Son las mismas reglas que tenía cada botón de la fila,
                     * una por una; el menú solo cambia CÓMO se enseñan.
                     */
                    const opciones = [];
                    /* Ir al chat: de la cita agendada desde el CRM (guarda
                        `conversation`), o del PACIENTE si tiene teléfono —
                        se abre (o crea) su conversación. En PESTAÑA nueva,
                        para no perder el punto de la agenda. */
                    if (puedeVerChats && (apt.conversation || apt.patient?.phone || apt.patient?.whatsapp)) {
                      opciones.push({
                        id: 'chat',
                        label: 'Ir al chat',
                        icon: HiOutlineChatBubbleLeftRight,
                        fn: () => abrirChatDeCita(apt),
                      });
                    }
                    /* Recepción: a quién pasa el paciente. También en las ya
                        asistidas, para poder añadir un doctor o mandarla a
                        enfermería cuando la consulta ya empezó, y en las
                        marcadas como ausentes: si el paciente aparece, hay
                        que poder recibirlo sin pelearse con el estado. */
                    if (canCharge && ['pendiente', 'confirmada', 'asistida', 'no_asistio', 'completada'].includes(apt.status)) {
                      /**
                       * FACTURA DESDE LA AGENDA: cobrar la cita (con la venta
                       * de verdad), también cuando ya tiene cobros. Al recibir
                       * al paciente «Asignar atención» ya pasa por aquí solo;
                       * esto sirve también para cobrar después.
                       */
                      if (facturaEnAgenda) {
                        opciones.push({
                          id: 'cobrar',
                          label: apt.cobro ? 'Cobrar la cita · ya cobrada' : 'Cobrar la cita',
                          icon: HiOutlineBanknotes,
                          fn: () => setCobrarCita({ appointment: apt }),
                        });
                      }
                      opciones.push({
                        id: 'asignar',
                        label: 'Asignar atención',
                        icon: HiOutlineUserPlus,
                        fn: () => abrirAsignacion(apt),
                      });
                      /**
                       * EL SUERO DE ENFERMERÍA (sep-2026). Si la cita quedó
                       * retenida —el doctor terminó y el suero de enfermería
                       * sigue sin decidir— mostrador lo resuelve AQUÍ: abre la
                       * asignación para escoger el suero que sí toca aplicar, o
                       * la marca «suero pendiente» cuando el paciente decidió
                       * no aplicárselo en esa visita.
                       */
                      if (apt.serumStatus === 'por_asignar') {
                        opciones.push({
                          id: 'asignar_suero',
                          label: 'Asignar suero',
                          icon: HiOutlineBeaker,
                          fn: () => setAssignModal({ appointment: apt }),
                        });
                        opciones.push({
                          id: 'suero_pendiente',
                          label: 'Suero pendiente (no se lo pone hoy)',
                          icon: HiOutlineClock,
                          fn: () => setSueroPendiente(apt),
                        });
                      }
                      if (apt.serumStatus === 'aplazado') {
                        opciones.push({
                          id: 'asignar_suero',
                          label: 'Asignar suero',
                          icon: HiOutlineBeaker,
                          fn: () => setAssignModal({ appointment: apt }),
                        });
                      }
                    }
                    /**
                      * Doctor: abrir la ficha SOLO si le toca AHORA.
                      *
                      * Antes se miraba `apt.doctor`, que es el ESPEJO para
                      * comisiones y reportes: cuando ya no queda ningún turno
                      * de doctor pendiente, ese espejo se queda apuntando al
                      * ÚLTIMO que atendió. Con la cola «doctor → enfermería»,
                      * el doctor que ya había guardado su seguimiento seguía
                      * viendo «Atender» para un paciente que ya estaba con
                      * enfermería. `currentTurnUser` es quien tiene la pelota
                      * ahora, que es justo lo que hay que preguntar.
                      */
                    if (isDoctor && apt.status === 'asistida' && esMiTurno) {
                      opciones.push({
                        id: 'atender',
                        label: 'Atender',
                        icon: HiOutlinePencilSquare,
                        /**
                         * DOS GORRAS, UNA PREGUNTA (sep-2026).
                         *
                         * El doctor marcado «también terapeuta» escoge aquí con
                         * cuál de las dos atiende — el modal manda a la ficha con
                         * `como=doctor|terapeuta` y de ahí salen las pantallas y
                         * el sellado de lo que escriba. Los demás entran directo.
                         */
                        fn: () => (user?.alsoTherapist ? setElegirGorra(apt) : abrirAtencion(apt)),
                      });
                    }
                    /**
                      * ODONTOLOGÍA ATENDE DIRECTO (sep-2026).
                      *
                      * Para una cita de su sucursal todavía SIN recibir
                      * (agendada, o marcada ausente por error), el odontólogo
                      * tiene «Atender» sin pasar por asignar médico: se pone él
                      * mismo a la cola y abre la ficha. Sobre las ya asistidas
                      * y suyas manda el «Atender» de arriba, con su turno.
                      */
                    // También la que caja ya recibió pero dejó SIN nadie en la
                    // cola: si no, en la agenda compartida se ve y nadie la toma.
                    const recibidaSinAtender = apt.status === 'asistida'
                      && !apt.currentTurnUser && apt.currentTurnKind !== 'enfermeria' && !esMiTurno;
                    if (esOdontologia && (['pendiente', 'confirmada', 'no_asistio'].includes(apt.status) || recibidaSinAtender)) {
                      opciones.push({
                        id: 'atender_directo',
                        label: 'Atender',
                        icon: HiOutlinePencilSquare,
                        fn: () => atenderOdontologia(apt),
                      });
                    }
                    if (showDoctorTimer && !inProgress && apt.status !== 'completada') {
                      opciones.push({
                        id: 'iniciar',
                        label: 'Iniciar consulta',
                        icon: HiOutlinePlay,
                        fn: () => startConsultation(apt),
                      });
                    }
                    /**
                      * FINALIZAR PIDE CONFIRMACIÓN, y no por cortesía.
                      *
                      * Comparte EL MISMO SITIO que «Iniciar»: en cuanto
                      * arranca la consulta, uno se convierte en el otro. Un
                      * doble clic en «Iniciar» —que es lo que pasó— arrancaba
                      * y cerraba la consulta con el paciente todavía
                      * sentándose. Cerrar una atención no puede ser un clic
                      * de más.
                      */
                    if (showDoctorTimer && inProgress) {
                      opciones.push({
                        id: 'finalizar',
                        label: 'Finalizar consulta',
                        icon: HiOutlineStop,
                        fn: () => {
                          if (!window.confirm(`¿Terminaste la consulta de ${apt.patient?.firstName || 'este paciente'}?`)) return;
                          endConsultation(apt);
                        },
                      });
                    }
                    /**
                      * ENFERMERÍA QUE YA RECLAMÓ la cita: «Volver a la atención».
                      * Salir de la ficha no podía dejarla sin camino de vuelta:
                      * el doctor reentra con «Atender», y el enfermero con esto.
                      * No reinicia nada: abre la ficha en seguimientos.
                      */
                    if (isNurse && laTengoYo) {
                      opciones.push({
                        id: 'continuar',
                        label: 'Volver a la atención',
                        icon: HiOutlinePencilSquare,
                        fn: () => abrirAtencion(apt, { soloVolver: true }),
                      });
                      /**
                       * TERMINAR LA ATENCIÓN COMPLETA (sep-2026): el paso de
                       * enfermería es compartido — hay otro pendiente — y la
                       * cita no puede quedarse 'asistida' esperando a quien no
                       * puede darle a terminar.
                       */
                      const hayOtrosEnfPendientes = conTurnos && (apt.turns || []).some(
                        (t) => t.kind === 'enfermeria' && t.status === 'pendiente' && t.order === turnoVigente(apt)?.order && idDe(t.user) !== String(user?.id)
                      );
                      if (hayOtrosEnfPendientes) {
                        opciones.push({
                          id: 'terminar_todos',
                          label: 'Terminar la atención completa',
                          icon: HiOutlineStop,
                          fn: () => {
                            if (!window.confirm('¿Terminar la atención completa? Se cierran también las partes de enfermería que quedan pendientes.')) return;
                            nurseFinish(apt, { todos: true });
                          },
                        });
                      }
                    }
                    /**
                     * AGENDAR LA DERIVACIÓN DEL DOCTOR (sep-2026): la cita tiene
                     * seguimiento del doctor con derivaciones escogidas del
                     * catálogo; mostrador las ve con checks y agenda la cita con
                     * el servicio derivado — queda enlazada a esta cita y al
                     * doctor que derivó.
                     */
                    if (canCharge && ['asistida', 'completada'].includes(apt.status)) {
                      opciones.push({
                        id: 'agendar_derivacion',
                        label: 'Agendar derivación',
                        icon: HiOutlineArrowRightCircle,
                        fn: () => setDerivacionModal(apt),
                      });
                    }
                    /**
                     * VER LA RECETA de una visita ya atendida, sin salir de
                     * la agenda. Antes había que abrir la ficha del paciente
                     * y buscar el seguimiento por fecha entre todos los suyos;
                     * con dos consultas el mismo día eso es adivinar.
                     * Es de solo lectura: corregir sigue siendo cosa de su
                     * autor, por «Ver / corregir».
                     */
                    if (puedeVerConsulta(apt)) {
                      opciones.push({
                        id: 'consulta',
                        label: 'Ver consulta y receta',
                        icon: HiOutlineEye,
                        fn: () => setConsultaModal(apt),
                      });
                    }
                    /**
                      * LOS SEGUIMIENTOS DEL PACIENTE, DESDE LA AGENDA (sep-2026).
                      *
                      * «Ver consulta y receta» solo enseña lo escrito en ESA
                      * cita; esto abre la historia entera del paciente en una
                      * ventana de solo lectura. Piden verlo TODOS los que
                      * acceden a la agenda — y el servidor ya se los da: la
                      * ruta `GET /clinical-records/:patientId` acepta los
                      * mismos roles con los que se entra aquí. Lo escrito por
                      * un terapeuta llega sellado y se muestra como privado;
                      * corregir no hay: se hace desde la ficha, por su autor.
                      */
                    if (apt.patient?._id) {
                      opciones.push({
                        id: 'seguimientos',
                        label: 'Ver seguimientos del paciente',
                        icon: HiOutlineClipboardDocumentList,
                        fn: () => setSeguimientosPaciente({
                          patientId: apt.patient._id,
                          nombre: [apt.patient?.firstName, apt.patient?.lastName].filter(Boolean).join(' '),
                        }),
                      });
                    }
                    /**
                      * VOLVER A LA CONSULTA que ya escribí (ver `puedoCorregir`).
                      *
                      * No reabre la cita ni reinicia el cronómetro (ver
                      * `abrirAtencion`): entra a la ficha, y desde ahí se
                      * corrige el seguimiento con su propio botón o se le
                      * adjunta el archivo que faltaba.
                      */
                    if (puedoCorregir) {
                      opciones.push({
                        id: 'corregir',
                        label: 'Ver / corregir consulta',
                        icon: HiOutlinePencilSquare,
                        fn: () => abrirAtencion(apt, { soloVolver: true }),
                      });
                    }
                    /**
                      * LA BITÁCORA DEL PACIENTE (mostrador, sep-2026): lo que
                      * recepción y el equipo anotaron —vino con la mamá,
                      * pidió factura a nombre de la empresa—, a la vista sin
                      * salir de la agenda ni buscarlo en Clientes.
                      */
                    if (veObservaciones && apt.patient?._id) {
                      opciones.push({
                        id: 'observaciones',
                        label: 'Observaciones del paciente',
                        icon: HiOutlineChatBubbleLeftRight,
                        fn: () => setObservacionesDe({
                          patientId: apt.patient._id,
                          nombre: [apt.patient?.firstName, apt.patient?.lastName].filter(Boolean).join(' '),
                        }),
                      });
                    }
                    /* «Ver» e «imprimir» son de mostrador: quien atiende no
                        los usa —lo suyo es entrar a la consulta—. EXCEPCIÓN,
                        odontología: mira la agenda como mostrador (sep-2026). */
                    if ((!isDoctor || esOdontologia) && !isNurse) {
                      opciones.push({
                        id: 'ver',
                        label: 'Ver la cita',
                        icon: HiOutlineEye,
                        fn: () => openDetail(apt._id),
                      });
                      opciones.push({
                        id: 'pdf',
                        label: 'Descargar PDF',
                        icon: HiOutlineDocumentArrowDown,
                        fn: () => downloadPdf(apt._id),
                      });
                    }
                    if (editable) {
                      opciones.push({
                        id: 'editar',
                        label: 'Editar cita',
                        icon: HiOutlinePencil,
                        fn: () => openEdit(apt),
                      });
                    }
                    /* Una cita NUEVA para el mismo paciente (no mover esta):
                        el formulario se abre con el paciente ya escogido. */
                    if (canWrite && apt.patient?._id) {
                      opciones.push({
                        id: 'otra_cita',
                        label: 'Agendar otra cita a este paciente',
                        icon: HiOutlinePlus,
                        fn: () => abrirNuevaConPaciente(apt.patient),
                      });
                    }
                    if (puedeQuitarPacienteNuevo && apt.isFirstVisit) {
                      opciones.push({
                        id: 'quitar_paciente_nuevo',
                        label: 'Quitar paciente nuevo',
                        icon: HiOutlineNoSymbol,
                        fn: () => quitarEstadoPacienteNuevo(apt),
                      });
                    }
                    /* BORRAR ES BORRAR: administración y marketing. El aviso
                        de `handleDelete` dice lo que pasa de verdad. */
                    if (puedeBorrar) {
                      opciones.push({
                        id: 'eliminar',
                        label: 'Eliminar cita',
                        icon: HiOutlineTrash,
                        danger: true,
                        fn: () => handleDelete(apt),
                      });
                    }
                    return (
                    <Fragment key={apt._id}>
                    {showDayHeader && (
                      <tr className="bg-emerald-50/70">
                        <td colSpan="6" className="px-3 md:px-6 py-2 text-xs font-bold text-emerald-800 uppercase tracking-wide">
                          📅 {dayKey}
                        </td>
                      </tr>
                    )}
                    <tr
                      onClick={handleCardClick}
                      className={`md:border-b md:border-emerald-50 transition-colors ${enJuegoParaEnfermeria ? 'cursor-pointer hover:bg-sky-50/60 active:bg-sky-100' : 'hover:bg-emerald-50/30'}`}
                    >
                      <td data-cell="fecha" className="md:px-6 md:py-3.5 text-sm text-slate-600">
                        {formatLocalDate(apt.date)}
                      </td>
                      <td data-cell="hora" className="md:px-6 md:py-3.5 text-sm text-slate-800 font-medium">
                        {apt.startTime}{apt.endTime ? ` - ${apt.endTime}` : ''}
                        {/* Puntualidad del PACIENTE (a qué hora entró por la
                            puerta), que es distinto de la atención de abajo (a
                            qué hora se le atendió). Solo se pinta el retraso: un
                            «a tiempo» en cada fila sería ruido, y quien mira
                            busca justamente las que no lo están. */}
                        {llegadaTarde && (
                          <div
                            className="inline-block mt-0.5 px-1.5 py-0.5 rounded text-[10px] font-bold uppercase bg-rose-100 text-rose-700 whitespace-nowrap"
                            title={llegadaTarde.detalle}
                          >
                            {llegadaTarde.texto}
                          </div>
                        )}
                        {/**
                          * CANJE, a la vista de quien atiende (sep-2026).
                          * Cuando la cita queda marcada como canje —no se paga
                          * con dinero, se cambió por otra cosa—, quien la tiene
                          * asignada lo ve AQUÍ, junto a la hora y con el mismo
                          * formato del aviso de llegada tarde, sin tener que
                          * abrir el detalle para descubrir por qué no hay
                          * importe. Mostrador ya lo veía en la columna de
                          * servicio (arriba); quien atiende no miraba esa
                          * columna, y el canje se topaba al cobrar.
                          */}
                        {isDoctor && apt.isCanje && (
                          <div
                            className="inline-block mt-0.5 px-1.5 py-0.5 rounded text-[10px] font-bold uppercase bg-amber-100 text-amber-800 whitespace-nowrap"
                            title="Esta cita quedó como CANJE: el paciente no la paga con dinero"
                          >
                            Canje
                          </div>
                        )}
                        {isDoctor && apt.isCortesia && (
                          <div
                            className="inline-block mt-0.5 px-1.5 py-0.5 rounded text-[10px] font-bold uppercase bg-violet-100 text-violet-800 whitespace-nowrap"
                            title="Esta cita quedó como CORTESÍA: no se cobra"
                          >
                            Cortesía
                          </div>
                        )}
                        {atencion && (
                          <div
                            className="text-[11px] font-normal text-emerald-700 mt-0.5 whitespace-nowrap"
                            title={atencion.detalle}
                          >
                            {atencion.texto}
                          </div>
                        )}
                      </td>
                      <td data-cell="principal" className="md:px-6 md:py-3.5 text-sm text-slate-800">
                        <div className="flex items-center flex-wrap gap-2">
                          <span>
                            {apt.patient?.firstName} {apt.patient?.lastName}
                          </span>
                          {apt.isFirstVisit && (
                            <span className="px-2 py-0.5 rounded-full text-[10px] font-bold bg-amber-100 text-amber-700 uppercase">
                              Nuevo
                            </span>
                          )}
                          {(clinics.length > 1 || veTodasLasEmpresas) && apt.clinic && (
                            <span className="px-2 py-0.5 rounded-full text-[10px] font-semibold bg-indigo-100 text-indigo-700">
                              {veTodasLasEmpresas ? clinicWithCompany(apt.clinic) : (apt.clinic.nombreComercial || apt.clinic.name)}
                            </span>
                          )}
                        </div>
                        {/* Quién agendó. El snapshot del nombre es el respaldo:
                            si esa persona se dio de baja, el populate viene
                            vacío pero el nombre debe seguir apareciendo. */}
                        {quienAgendo(apt) && (
                          <div className="text-[11px] text-slate-400 mt-0.5">
                            {/* LA CITA DEL SUERO NO LA AGENDÓ NADIE: nace sola
                                de la receta (sep-2026). El doctor/terapeuta que
                                la recetó aparece como RECETÓ, no como agendó —
                                decir «Agendó: X (Doctor)» daba a entender que un
                                doctor agendó la cita, cosa que no puede hacer. */}
                            {esTareaDeSuero(apt) ? 'Suero recetado por: ' : 'Agendó: '}
                            {quienAgendo(apt)}
                            {!esTareaDeSuero(apt) && fmtDateTime(apt.createdAt) && (
                              <> · {fmtDateTime(apt.createdAt)}</>
                            )}
                          </div>
                        )}
                        {/**
                          * QUIÉN REGISTRÓ EL COBRO (sep-2026), junto a quién
                          * agendó: "agendada por" no dice quién cobró.
                          */}
                        {quienCobro(apt) && (
                          <div className="text-[11px] text-emerald-700 mt-0.5">
                            Cobró: {quienCobro(apt)}
                          </div>
                        )}
                        {ultimoReagendamiento(apt) && (
                          <div className="text-[11px] text-amber-600 mt-0.5">
                            Reagendó: {ultimoReagendamiento(apt)}
                          </div>
                        )}
                      </td>
                      <td data-cell="detalle" className="md:px-6 md:py-3.5 text-sm text-slate-600">
                        {/* EL PUNTO DE COLOR del servicio: mismo criterio que
                            el filtro de servicio, para leer de un vistazo de
                            qué tipo de cita se trata (ver `colorServicio`). */}
                        {nombreServicio(apt) ? (
                          <div className="flex items-start gap-2">
                            <span
                              className="w-2.5 h-2.5 rounded-full shrink-0 mt-1"
                              style={{ backgroundColor: colorServicio(apt, services) || '#94a3b8' }}
                            />
                            <span>{nombreServicio(apt)}{marcaSinCobroParcial(apt, apt.serviceItem)}</span>
                          </div>
                        ) : (
                          <span className="text-slate-400 italic">Sin servicio</span>
                        )}
                        {/* Lo que además se hizo en la visita. Va debajo y no
                            pegado con comas para que se siga leyendo de un
                            vistazo cuál fue el servicio por el que vino. */}
                        {extras.map((nombre) => (
                          <div key={nombre} className="text-[11px] text-violet-700 mt-0.5">
                            + {nombre}
                          </div>
                        ))}
                        {apt.reason && (
                          <div className="text-[11px] text-slate-500 mt-0.5 italic" title={apt.reason}>
                            Motivo: {apt.reason.length > 60 ? apt.reason.slice(0, 60) + '…' : apt.reason}
                          </div>
                        )}
                        {/* LO QUE PAGÓ, en la fila y no escondido en el detalle:
                            quien recibe al paciente tiene que saber sin abrir
                            nada si le cobra el resto, todo, o nada. Solo para
                            quien trabaja con el dinero de la cita. */}
                        {veTodaLaOrg && (apt.isCanje || apt.isCortesia || apt.agreedValue != null || apt.advancePayment) && (
                          <div className="mt-0.5 flex flex-wrap items-center gap-1">
                            {apt.isCanje ? (
                              <span className="px-1.5 py-0.5 rounded text-[10px] font-semibold bg-amber-100 text-amber-800">
                                Canje
                              </span>
                            ) : apt.isCortesia ? (
                              <span className="px-1.5 py-0.5 rounded text-[10px] font-semibold bg-violet-100 text-violet-800">
                                Cortesía
                              </span>
                            ) : apt.agreedValue != null ? (
                              <span className="text-[11px] text-slate-600 font-medium">
                                ${Number(apt.agreedValue).toFixed(2)}
                              </span>
                            ) : null}
                            {apt.advancePayment && (
                              <span
                                className={`px-1.5 py-0.5 rounded text-[10px] font-semibold ${
                                  apt.advancePayment === 'total'
                                    ? 'bg-emerald-100 text-emerald-800'
                                    : 'bg-sky-100 text-sky-800'
                                }`}
                              >
                                {textoAdelanto(apt)}
                              </span>
                            )}
                          </div>
                        )}
                        {/**
                          * EL INDICATIVO DEL SUERO (sep-2026): la cita quedó
                          * retenida al pasar a enfermería. «Falta asignar suero»
                          * pide la decisión de mostrador (menú → Asignar suero);
                          * «Suero pendiente» dice que el paciente no se lo
                          * aplicará en esa visita.
                          */}
                        {apt.serumStatus && (
                          <div className="mt-1 flex flex-wrap items-center gap-1">
                            <span
                              className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[10px] font-bold uppercase whitespace-nowrap cursor-default ${
                                apt.serumStatus === 'aplazado'
                                  ? 'bg-sky-100 text-sky-800'
                                  : 'bg-rose-100 text-rose-700'
                              }`}
                              title={
                                apt.serumStatus === 'aplazado'
                                  ? 'El paciente decidió no aplicarse el suero en esta visita'
                                  : 'El suero que enfermería va a aplicar todavía no fue asignado'
                              }
                            >
                              💧 {apt.serumStatus === 'aplazado' ? 'Suero pendiente' : 'Falta asignar suero'}
                            </span>
                          </div>
                        )}
                        {/* FACTURA DESDE LA AGENDA: lo cobrado de la cita (sus ventas). */}
                        {canCharge && apt.cobro && (
                          <div className="mt-1">
                            <span
                              className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[10px] font-bold uppercase whitespace-nowrap bg-emerald-100 text-emerald-800 cursor-default"
                              title={apt.cobro.ventas.map((v) => `${v.saleNumber || 'Venta'} · $${Number(v.total || 0).toFixed(2)}${v.cobradoPor ? ` · cobró ${v.cobradoPor}` : ''}`).join('\n')}
                            >
                              <HiOutlineBanknotes className="w-3 h-3" /> {apt.cobro.cubreTodo === false ? 'Facturada parcialmente' : apt.cobro.ventas.some((v) => v.paymentStatus && v.paymentStatus !== 'Pagada') ? 'Facturada · pago pendiente/verificar' : 'Cobrada'} · ${Number(apt.cobro.total || 0).toFixed(2)}
                              {apt.cobro.ventas.length > 1 && ` · ${apt.cobro.ventas.length} cobros`}
                            </span>
                            {!!apt.cobro.cobradoPor?.length && (
                              <div className="text-[10px] text-emerald-800 mt-0.5">
                                Cobrado por <b>{apt.cobro.cobradoPor.join(', ')}</b>
                              </div>
                            )}
                          </div>
                        )}
                        {/* SESIONES PREPAGADAS: «Sesión 2 de 5» (todos) y lo prepagado aún sin usar (mostrador). */}
                        <SesionesPrepagadasBadge apt={apt} mostrador={canCharge} />

                        {/**
                          * LA COLA COMPLETA, no solo el espejo. Con «Rosi → Ester»
                          * la tarjeta decía solo «Dr. Rosi» —el espejo apunta al
                          * turno vigente— y la segunda doctora parecía borrada de
                          * la cita. Con turnos se pinta paso a paso; sin turnos
                          * (citas anteriores al cambio), los espejos de siempre.
                          */}
                        <ColaProfesionales apt={apt} />
                        {!(apt.turns || []).length && (
                          <>
                            {apt.doctor?.name && (
                              <div className="text-[11px] text-emerald-700 mt-0.5">
                                Dr. {apt.doctor.name}
                              </div>
                            )}
                            {apt.attendedByNurse?.name && (
                              <div className="text-[11px] text-sky-700 mt-0.5">
                                Enf. {apt.attendedByNurse.name}
                              </div>
                            )}
                          </>
                        )}
                      </td>
                      <td data-cell="estado" className="md:px-6 md:py-3.5">
                        {/**
                          * EL ESTADO DE LA CITA NO ES DEL ENFERMERO (sep-2026).
                          * Casi todas sus citas están «asistida» desde que el
                          * paciente entró por la puerta, y el texto solo decía
                          * lo que las bandejas de arriba ya dicen mejor: nada
                          * la ha tomado / la está atendiendo / su parte cerró.
                          */}
                        {!isNurse && (
                          <span
                            className={`inline-block px-2.5 py-1 rounded-full text-xs font-medium whitespace-nowrap ${
                              statusColors[apt.status] || statusColors.pendiente
                            }`}
                          >
                            {statusLabels[apt.status] || 'Pendiente'}
                          </span>
                        )}
                      </td>
                      <td data-cell="acciones" onClick={(e) => { if (enJuegoParaEnfermeria) e.stopPropagation(); }} className="md:px-6 md:py-3.5 text-right">
                        {/**
                          * UN SOLO BOTÓN, y dentro todas las acciones.
                          *
                          * La fila llegó a tener diez iconos a la vez y ninguno
                          * decía qué hace: uno equivocado cobraba, reagendaba o
                          * borraba. Ahora la fila enseña UN botón (solo cuando
                          * hay algo que ofrecer a quien mira) y al pulsarlo
                          * abre el menú con las opciones que LE CORRESPONDEN a
                          * su rol y al estado de la cita, con su etiqueta
                          * legible (ver `MenuAccionesCita`).
                          */}
                        {opciones.length > 0 && (
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              const r = e.currentTarget.getBoundingClientRect();
                              // TOGGLE: el mismo botón abre y cierra (ver el
                              // `fuera` de MenuAccionesCita, que ignora el
                              // propio botón para que el toggle funcione).
                              setMenuCita((cur) => (cur && cur.apt === apt
                                ? null
                                : { apt, opciones, bottom: r.bottom, right: r.right, btn: e.currentTarget }));
                            }}
                            title="Acciones de la cita"
                            aria-label="Acciones de la cita"
                            aria-haspopup="menu"
                            className="inline-flex items-center gap-1 px-2 py-1.5 rounded-lg border border-slate-200 bg-white text-slate-500 hover:text-emerald-700 hover:border-emerald-300 hover:bg-emerald-50 cursor-pointer transition-colors"
                          >
                            <HiOutlineAdjustmentsHorizontal className="w-4 h-4" />
                            <HiOutlineChevronDown className="w-3.5 h-3.5" />
                          </button>
                        )}
                      </td>
                    </tr>
                    </Fragment>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
      </div>
      )}

      {/* Create/Edit Modal */}
      <Modal
        isOpen={modalOpen}
        onClose={() => setModalOpen(false)}
        title={editing ? 'Editar Cita' : 'Nueva Cita'}
        size="2xl"
      >
        <div className="grid grid-cols-1 lg:grid-cols-[1fr_320px] gap-5">
          <form onSubmit={handleSubmit} className="space-y-4 min-w-0">
          {/* PACIENTE NUEVO. Va primero porque decide lo que se ve después: con
              la casilla puesta no se busca (no hay nada que buscar) y se abre el
              registro, con los MISMOS campos y reglas que la página de
              Pacientes. Solo al crear: una cita ya existe para su paciente. */}
          {!editing && (
            <label className="flex items-start gap-2 p-3 rounded-xl border border-emerald-200 bg-emerald-50/60 cursor-pointer hover:bg-emerald-50 transition-colors">
              <input
                type="checkbox"
                checked={pacienteNuevo}
                onChange={(e) => {
                  const checked = e.target.checked;
                  setPacienteNuevo(checked);
                  if (checked) {
                    // Dejar de mirar al buscador: la persona todavía no existe.
                    setForm((f) => ({ ...f, patient: '' }));
                    setPatients([]);
                    setPatientSearch('');
                    setShowPatientList(false);
                  }
                }}
                className="mt-0.5 cursor-pointer"
              />
              <span>
                <span className="block text-sm font-medium text-slate-800">
                  Paciente nuevo (no está registrado)
                </span>
                <span className="block text-xs text-slate-500 mt-0.5">
                  Se despliega su registro aquí mismo. Al crear la cita se registra el
                  paciente y queda citado en un solo paso.
                </span>
              </span>
            </label>
          )}

          {/* Caja y administración pueden escoger cualquier sucursal operativa de
              la organización, aunque su usuario esté asignado a una sola. */}
          {showClinicSelector && (
            <div>
              {/* Empresa → sucursal (oct-2026): si la empresa tiene una sola
                  sucursal, queda marcada sola. */}
              <CompanyClinicSelect
                clinics={appointmentClinics}
                value={form.clinic}
                onChange={(id) => setForm((f) => ({ ...f, clinic: id }))}
                required
              />
            </div>
          )}

          {!(pacienteNuevo && !editing) && (
          <>
          {/* Buscador de pacientes */}
          <div className="relative">
            <label className="block text-sm font-medium text-slate-700 mb-1.5">
              Paciente *
            </label>
            <div className="relative">
              <HiOutlineMagnifyingGlass className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-slate-400" />
              <input
                type="text"
                value={patientSearch}
                onChange={(e) => {
                  setPatientSearch(e.target.value);
                  setPatients([]);
                  setShowPatientList(true);
                  if (form.patient) setForm((f) => ({ ...f, patient: '' }));
                }}
                onFocus={() => setShowPatientList(true)}
                placeholder="Buscar por nombre o cédula..."
                className="w-full pl-10 pr-4 py-2.5 border border-slate-200 rounded-xl text-sm outline-none focus:ring-2 focus:ring-emerald-500 focus:border-emerald-500 bg-slate-50/50"
              />
              {form.patient && (
                <button
                  type="button"
                  onClick={() => {
                    setForm((f) => ({ ...f, patient: '' }));
                    setPatients([]);
                    setPatientSearch('');
                    setShowPatientList(true);
                  }}
                  className="absolute right-3 top-1/2 -translate-y-1/2 text-xs text-emerald-600 bg-transparent border-none cursor-pointer"
                >
                  Limpiar
                </button>
              )}
            </div>
            {showPatientList && !form.patient && (
              <div className="absolute z-20 left-0 right-0 mt-1 max-h-56 overflow-y-auto bg-white border border-emerald-100 rounded-xl shadow-lg">
                {patientSearchLoading ? (
                  <p className="px-4 py-2 text-xs text-slate-400">Buscando pacientes...</p>
                ) : patientSearchError ? (
                  <p className="px-4 py-2 text-xs text-rose-500">No se pudo buscar. Intenta nuevamente.</p>
                ) : patients.length === 0 ? (
                  <p className="px-4 py-2 text-xs text-slate-400">Sin coincidencias</p>
                ) : (
                  patients.map((p) => (
                    <button
                      type="button"
                      key={p._id}
                      onClick={() => handlePatientSelect(p)}
                      className="w-full text-left px-4 py-2 text-sm hover:bg-emerald-50 cursor-pointer bg-white border-none border-b border-emerald-50"
                    >
                      <span className="font-medium text-slate-800">
                        {p.firstName} {p.lastName}
                      </span>
                      {p.cedula && <span className="text-slate-400 ml-2">{p.cedula}</span>}
                      {p.phone && (
                        <span className="text-slate-400 ml-2">• {p.phone}</span>
                      )}
                     </button>
                   ))
                 )}
               </div>
             )}
           </div>
          </>
          )}

          {/* EL REGISTRO DEL PACIENTE NUEVO, dentro de la cita. Es el mismo
              bloque que la página de Pacientes: las reglas por rol (qué datos de
              contacto ve cada quién), la edad derivada de la fecha de
              nacimiento y el autocompletado del SRI ya viven en PatientFields,
              y aquí no se repiten. */}
          {pacienteNuevo && !editing && (
            <div className="rounded-xl border border-emerald-200 bg-emerald-50/40 p-4 space-y-4">
              <p className="text-xs font-semibold text-emerald-800 uppercase tracking-wide m-0">
                Datos del nuevo paciente
              </p>
              <PatientFields
                form={patientForm}
                setForm={setPatientForm}
                telefonos={patientTelefonos}
                setTelefonos={setPatientTelefonos}
                editing={false}
              />
            </div>
          )}

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            {/* Doctor: visible al EDITAR para admin y para quienes asignan doctores
                (cajero / recepción). La comisión se atribuye al doctor asignado. */}
            {editing && (isAdmin || isReception) && (
              <div>
                <label className="block text-sm font-medium text-slate-700 mb-1.5">
                  Doctor asignado
                </label>
                {/* Con buscador: en un desplegable de treinta doctores se pierde
                    más tiempo bajando la lista que escribiendo el apellido. */}
                <SearchableSelect
                  options={doctors}
                  value={form.doctor}
                  onChange={(v) => setForm((f) => ({ ...f, doctor: v }))}
                  getLabel={doctorOptionLabel}
                  getSearchText={(d) => `${d.name || ''} ${d.specialty || ''} ${doctorOptionLabel(d)}`}
                  placeholder="Sin asignar"
                  searchPlaceholder="Buscar por nombre o especialidad…"
                  allowClear
                  disabled={doctorLocked}
                />
                <p className="text-[11px] text-slate-400 mt-1">
                  {doctorLocked
                    ? 'La consulta ya fue atendida: el doctor no se puede cambiar.'
                    : 'La comisión por el servicio se asigna al doctor seleccionado.'}
                </p>
              </div>
            )}
            {editing && (
              <div>
                <label className="block text-sm font-medium text-slate-700 mb-1.5">
                  Estado
                </label>
                <select
                  name="status"
                  value={form.status}
                  onChange={handleChange}
                  disabled={!canChangeStatus}
                  className="w-full px-4 py-2.5 border border-slate-200 rounded-xl text-sm outline-none focus:ring-2 focus:ring-emerald-500 focus:border-emerald-500 bg-slate-50/50"
                >
                  {Object.entries(statusLabels).map(([k, v]) => (
                    <option key={k} value={k} disabled={!canMarkAttended && ['asistida', 'completada'].includes(k)}>
                      {v}
                    </option>
                  ))}
                </select>
              </div>
            )}
            <div>
              <label className="block text-sm font-medium text-slate-700 mb-1.5">
                Fecha *
              </label>
              <DateInput
                name="date"
                value={form.date}
                min={fechaMinForm}
                onChange={handleChange}
                required
                className="w-full px-4 py-2.5 border border-slate-200 rounded-xl text-sm outline-none focus:ring-2 focus:ring-emerald-500 focus:border-emerald-500 bg-slate-50/50"
              />
            </div>
            <div>
              <label className="block text-sm font-medium text-slate-700 mb-1.5">
                Hora *
              </label>
              <TimeSlotInput
                name="startTime"
                value={form.startTime}
                slotMinutes={slotMinutes}
                min={horaMinForm}
                onChange={handleChange}
                required
                className="w-full px-4 py-2.5 border border-slate-200 rounded-xl text-sm outline-none focus:ring-2 focus:ring-emerald-500 focus:border-emerald-500 bg-slate-50/50"
              />
            </div>
          </div>
          <div>
            <label className="block text-sm font-medium text-slate-700 mb-1.5">
              Motivo de consulta <span className="text-slate-400 font-normal">(opcional)</span>
            </label>
            <textarea
              name="reason"
              value={form.reason}
              onChange={handleChange}
              rows={2}
              className="w-full px-4 py-2.5 border border-slate-200 rounded-xl text-sm outline-none focus:ring-2 focus:ring-emerald-500 focus:border-emerald-500 bg-slate-50/50 resize-none"
            />
          </div>

          {/* Servicio: desde oct-2026, los SERVICIOS DEL INVENTARIO, en lista
              cerrada (ver ServiceItemPicker). El consultorio y el "pagado por
              adelantado" se retiraron antes (lo segundo es cobro, y eso va por
              contabilidad). */}
          {/* DERIVACIONES DEL PACIENTE (nov-2026): escoger una llena el servicio y enlaza la
              cita nueva con la cita donde el doctor derivó, sin tener que buscarla. */}
          {!editing && !pacienteNuevo && typeof form.patient === 'string' && form.patient && (
            <DerivacionesPendientes
              patientId={form.patient}
              seleccion={derivacionElegida?.key || null}
              onSeleccionar={(d) => {
                setDerivacionElegida(d);
                setDerivationOf(d ? d.derivationOf : null);
                if (d) setForm((f) => ({ ...f, serviceItem: { _id: d.serviceItem, name: d.name || '' } }));
              }}
            />
          )}
          <div>
            <label className="block text-sm font-medium text-slate-700 mb-1.5">
              Servicio <span className="text-rose-500">*</span>
            </label>
            <ServiceItemPicker
              clinic={form.clinic}
              value={form.serviceItem}
              onChange={(item) => {
                setForm((f) => ({ ...f, serviceItem: item }));
                // Otro servicio que no es el derivado: la cita ya no es esa derivación.
                if (derivacionElegida && String(item?._id || '') !== String(derivacionElegida.serviceItem)) {
                  setDerivacionElegida(null);
                  setDerivationOf(null);
                }
              }}
            />
            <p className="text-[11px] text-slate-400 mt-1">
              Son los servicios del inventario. Si falta uno, se da de alta en Inventario como servicio.
            </p>
          </div>

          {/**
            * VARIOS SERVICIOS EN LA MISMA CITA (sep-2026). El principal es el
            * obligatorio; estos se suman como servicios adicionales y quedan en
            * la agenda, en el bloqueo de horario y en los cobros de la visita.
            */}
          <div>
            <label className="block text-sm font-medium text-slate-700 mb-1.5">
              Otros servicios <span className="font-normal text-slate-400">(opcional)</span>
            </label>
            {/* El MISMO selector cerrado que el servicio principal (oct-2026):
                solo los servicios del inventario, con buscador y sin texto
                libre. Se queda vacío tras cada elección: los elegidos van
                en las fichas de abajo. */}
            <ServiceItemPicker
              clinic={form.clinic}
              value={null}
              onChange={(p) => {
                if (!p) return;
                if (form.serviceItem && String(p._id) === String(form.serviceItem._id)) return;
                if (form.additionalServices.some((s) => String(s._id) === String(p._id))) return;
                setForm((f) => ({
                  ...f,
                  additionalServices: [...(f.additionalServices || []), { _id: p._id, name: p.name }],
                }));
              }}
              placeholder="Añade otro servicio del inventario…"
            />
            {(form.additionalServices || []).length > 0 && (
              <div className="flex flex-wrap gap-1.5 mt-1.5">
                {form.additionalServices.map((s) => (
                  <span
                    key={s._id}
                    className="inline-flex items-center gap-1.5 pl-2.5 pr-1 py-1 rounded-xl max-w-full break-words bg-violet-100 text-violet-800 text-xs font-medium"
                  >
                    {s.name || 'Servicio'}
                    <button
                      type="button"
                      onClick={() => setForm((f) => ({
                        ...f,
                        additionalServices: f.additionalServices.filter((x) => String(x._id) !== String(s._id)),
                      }))}
                      title={`Quitar ${s.name || 'el servicio'}`}
                      className="p-0.5 rounded-full hover:bg-violet-200 text-violet-600 bg-transparent border-none cursor-pointer leading-none"
                    >
                      ×
                    </button>
                  </span>
                ))}
              </div>
            )}
          </div>

          {/* «Doctor que atiende» ya no se pide al agendar (nov-2026): quién
              atiende se reparte en «Asignar atención». */}

          {/**
            * …y desde aquí se llega a esa puerta.
            *
            * Editando no se pinta «Quién atiende»: repartir la cola de una cita
            * que ya existe tiene reglas propias (conservar a quien ya atendió,
            * reordenar, avisar al que entra y al que sale) y vive entera en
            * `assignDoctor`. Pero quien abre el lápiz buscando el suero no tenía
            * forma de saberlo: se quedaba mirando un formulario sin enfermería
            * y acababa escribiéndolo a mano en el motivo de la cita.
            */}
          {editing && canCharge && (
            <div className="rounded-xl border border-sky-200 bg-sky-50/60 p-3 space-y-2">
              <p className="text-xs text-sky-900 m-0">
                <b>¿Pasa por enfermería o le van a poner un suero?</b> Quién la atiende y las
                ampollas se reparten en <b>Asignar atención</b>, que respeta a quien ya atendió.
                Se guarda por su cuenta: si has cambiado algo aquí, guárdalo antes.
              </p>
              <button
                type="button"
                onClick={abrirAsignacionDesdeEdicion}
                className="px-3 py-1.5 rounded-lg bg-white border border-sky-300 text-sky-800 text-xs font-semibold cursor-pointer hover:bg-sky-100"
              >
                Asignar atención y suero
              </button>
            </div>
          )}

          {/* El VALOR de una cita ya agendada (también de días pasados) va por
              «Cambiar servicio y valor»; desde aquí se llega sin buscarlo. */}
          {editing && canCharge && (
            <div className="rounded-xl border border-emerald-200 bg-emerald-50/60 p-3 space-y-2">
              <p className="text-xs text-emerald-900 m-0">
                <b>¿Falta el valor o fue canje?</b> Se pone en <b>Cambiar servicio y valor</b>,
                sin mover la fecha ni la hora de la cita, aunque ya haya pasado.
                Se guarda por su cuenta: si has cambiado algo aquí, guárdalo antes.
              </p>
              <button
                type="button"
                onClick={abrirValorDesdeEdicion}
                className="px-3 py-1.5 rounded-lg bg-white border border-emerald-300 text-emerald-800 text-xs font-semibold cursor-pointer hover:bg-emerald-100"
              >
                Cambiar servicio y valor
              </button>
            </div>
          )}

          {/* A NOMBRE DE QUIÉN QUEDA. Solo al crear: cambiar después a quién se
              le acredita una cita ya agendada movería reportes hacia atrás. */}
          {!editing && (
            <AgendadoPorSelect
              value={form.bookedBy}
              onChange={(v) => setForm((f) => ({ ...f, bookedBy: v }))}
              pacientes={pacienteNuevo ? [] : [form.patient]}
            />
          )}

          {/* Al crear solo se anota si pagó por adelantado: el valor de la cita
              ya no se pide aquí (nov-2026). Las correcciones de citas existentes
              siguen usando su modal específico y auditado. */}
          {!editing && canCharge && (
            <AppointmentValueFields
              soloAdelanto
              advancePayment={form.advancePayment}
              onAdvancePaymentChange={(v) => setForm((f) => ({ ...f, advancePayment: v }))}
              advanceAmount={form.advanceAmount}
              onAdvanceAmountChange={(v) => setForm((f) => ({ ...f, advanceAmount: v }))}
              advanceMethod={form.advanceMethod}
              onAdvanceMethodChange={(v) => setForm((f) => ({ ...f, advanceMethod: v }))}
            />
          )}

          {/* Citas adicionales: solo al crear (no al editar). */}
          {!editing && (
            <div className="space-y-2">
              {(form.extraAppointments || []).map((it, idx) => (
                <div key={idx} className="border border-emerald-200 rounded-xl p-3 bg-emerald-50/40 space-y-2">
                  <div className="flex items-center justify-between">
                    <span className="text-xs font-bold text-emerald-700">Cita adicional #{idx + 2}</span>
                    <button
                      type="button"
                      onClick={() => setForm((f) => ({
                        ...f,
                        extraAppointments: f.extraAppointments.filter((_, i) => i !== idx),
                      }))}
                      className="text-rose-600 text-xs bg-transparent border-none cursor-pointer hover:underline"
                    >
                      Quitar
                    </button>
                  </div>
                  <div className="grid grid-cols-2 gap-2">
                    <DateInput
                      value={it.date}
                      min={todayEc()}
                      onChange={(e) => setForm((f) => ({
                        ...f,
                        extraAppointments: f.extraAppointments.map((x, i) => i === idx ? { ...x, date: e.target.value } : x),
                      }))}
                      className="px-3 py-2 border border-slate-200 rounded-lg text-sm bg-white"
                    />
                    <TimeSlotInput
                      value={it.startTime}
                      slotMinutes={slotMinutes}
                      min={it.date === todayEc() ? nowEcHHMM() : undefined}
                      onChange={(e) => setForm((f) => ({
                        ...f,
                        extraAppointments: f.extraAppointments.map((x, i) => i === idx ? { ...x, startTime: e.target.value } : x),
                      }))}
                      className="px-3 py-2 border border-slate-200 rounded-lg text-sm bg-white"
                    />
                  </div>
                  <input
                    type="text"
                    placeholder="Motivo (opcional)"
                    value={it.reason}
                    onChange={(e) => setForm((f) => ({
                      ...f,
                      extraAppointments: f.extraAppointments.map((x, i) => i === idx ? { ...x, reason: e.target.value } : x),
                    }))}
                    className="w-full px-3 py-2 border border-slate-200 rounded-lg text-sm bg-white"
                  />
                  <div>
                    <label className="text-xs font-medium text-slate-600 block mb-1">Servicio</label>
                    <ServiceItemPicker
                      clinic={form.clinic}
                      value={it.serviceItem || null}
                      onChange={(item) => setForm((f) => ({
                        ...f,
                        extraAppointments: f.extraAppointments.map((x, i) => (i === idx ? { ...x, serviceItem: item } : x)),
                      }))}
                    />
                  </div>
                </div>
              ))}
              <button
                type="button"
                onClick={() => setForm((f) => ({
                  ...f,
                  extraAppointments: [...(f.extraAppointments || []), {
                    date: '', startTime: '', reason: '', serviceItem: null,
                    agreedValue: '', isCanje: false, isCortesia: false,
                  }],
                }))}
                className="w-full text-xs py-2 rounded-lg border border-dashed border-emerald-300 text-emerald-700 bg-emerald-50/40 hover:bg-emerald-100 cursor-pointer"
              >
                + Agregar otra cita (mismo paciente)
              </button>
            </div>
          )}

          <div className="flex justify-end gap-3 pt-3">
            <button
              type="button"
              onClick={() => setModalOpen(false)}
              className="px-5 py-2.5 border border-slate-200 rounded-xl text-sm text-slate-600 hover:bg-slate-50 cursor-pointer bg-white transition-colors"
            >
              Cancelar
            </button>
            <button
              type="submit"
              disabled={saving}
              className="px-5 py-2.5 bg-gradient-to-r from-emerald-600 to-teal-600 hover:from-emerald-700 hover:to-teal-700 text-white rounded-xl text-sm font-medium disabled:opacity-50 cursor-pointer border-none shadow-lg shadow-emerald-200/50"
            >
              {saving ? 'Guardando...' : editing ? 'Actualizar' : 'Crear Cita'}
            </button>
          </div>
          </form>

          {/* Panel lateral: citas agendadas en el horario seleccionado */}
          <SameSlotPanel
            date={form.date}
            startTime={form.startTime}
            excludeId={editing}
            clinicId={form.clinic || (veTodasLasEmpresas && showClinicSelector ? '' : activeClinic?._id)}
            exigeSucursal={veTodasLasEmpresas && showClinicSelector}
            // Con el servicio elegido, el panel también avisa de las citas que
            // empiezan DENTRO de lo que va a durar esta.
            serviceItemId={form.serviceItem?._id || null}
          />
        </div>
      </Modal>

      {/* Detail Modal */}
      <Modal
        isOpen={!!detailModal}
        onClose={() => setDetailModal(null)}
        title="Detalle de Cita"
        size="lg"
      >
        {detailModal && (
          <div className="space-y-4">
            {detailModal.isFirstVisit && (
              <div className="bg-amber-50 border border-amber-200 rounded-xl px-4 py-2 text-amber-700 text-sm font-semibold flex flex-wrap items-center justify-between gap-2">
                <span className="uppercase tracking-wide">✨ Paciente Nuevo</span>
                {puedeQuitarPacienteNuevo && (
                  <button
                    type="button"
                    onClick={() => quitarEstadoPacienteNuevo(detailModal)}
                    className="px-2.5 py-1 rounded-lg text-xs font-semibold normal-case tracking-normal bg-white text-amber-800 border border-amber-300 hover:bg-amber-100 cursor-pointer"
                  >
                    Quitar estado
                  </button>
                )}
              </div>
            )}
            <div className="grid grid-cols-2 gap-4">
              <div className="bg-emerald-50/50 rounded-xl p-3">
                <div className="flex items-start justify-between gap-2">
                  <p className="text-xs text-emerald-600 font-medium">Paciente</p>
                  {/* CORREGIR SUS DATOS SIN SALIR DE LA CITA (sep-2026).
                      Mostrador tiene al paciente delante y descubre aquí que la
                      cédula está mal o que cambió de número: hasta ahora eso
                      obligaba a abandonar la agenda, buscarlo en Clientes,
                      corregirlo y volver a buscar la cita — con la cola
                      esperando, o sea, a no corregirlo.
                      Solo a quien el servidor deja guardar (`PUT /patients/:id`);
                      'optica' va enumerada porque en el cliente no expande. */}
                  {puedeEditarPaciente && detailModal.patient?._id && (
                    <button
                      type="button"
                      onClick={() => setPatientModal(detailModal.patient._id)}
                      title="Editar los datos del paciente"
                      className="shrink-0 inline-flex items-center gap-1 text-[11px] font-medium text-emerald-700 hover:text-emerald-800 bg-transparent border-none cursor-pointer p-0"
                    >
                      <HiOutlinePencilSquare className="w-3.5 h-3.5" />
                      Editar
                    </button>
                  )}
                  {/* IR AL CHAT: de la cita agendada desde el chat (`conversation`)
                      o del paciente con teléfono — abre (o crea) su conversación,
                      en pestaña nueva (ver `abrirChatDeCita`). */}
                  {puedeVerChats
                    && (detailModal.conversation || detailModal.patient?.phone || detailModal.patient?.whatsapp) && (
                    <button
                      type="button"
                      onClick={() => abrirChatDeCita(detailModal)}
                      title="Abrir el chat de este paciente en una pestaña nueva"
                      className="shrink-0 inline-flex items-center gap-1 text-[11px] font-medium text-emerald-700 hover:text-emerald-800 bg-transparent border-none cursor-pointer p-0"
                    >
                      <HiOutlineChatBubbleLeftRight className="w-3.5 h-3.5" />
                      Ir al chat
                    </button>
                  )}
                </div>
                <p className="text-sm font-medium text-slate-800 mt-0.5">
                  {detailModal.patient?.firstName} {detailModal.patient?.lastName}
                </p>
                {/* Otra cita para el mismo paciente, sin tocar esta. Se cierra
                    el detalle para que no queden dos modales encima. */}
                {canWrite && detailModal.patient?._id && (
                  <button
                    type="button"
                    onClick={() => {
                      const paciente = detailModal.patient;
                      setDetailModal(null);
                      abrirNuevaConPaciente(paciente);
                    }}
                    className="mt-2 inline-flex items-center gap-1 px-2.5 py-1 rounded-lg text-xs font-medium bg-emerald-600 text-white hover:bg-emerald-700 border-none cursor-pointer"
                  >
                    <HiOutlinePlus className="w-3.5 h-3.5" />
                    Agendar otra cita
                  </button>
                )}
              </div>
              <div className="bg-emerald-50/50 rounded-xl p-3">
                <p className="text-xs text-emerald-600 font-medium">Cédula</p>
                <p className="text-sm text-slate-800 mt-0.5">
                  {detailModal.patient?.cedula || '—'}
                </p>
              </div>
              <div className="bg-emerald-50/50 rounded-xl p-3">
                <p className="text-xs text-emerald-600 font-medium">Quién atiende</p>
                <p className="text-sm font-medium text-slate-800 mt-0.5">
                  {/* La cola completa en una línea: con dos doctores la caja
                      decía solo el primero y el segundo parecía borrado. Sin
                      turnos (citas anteriores), el espejo de siempre. */}
                  {colaProfesionalesTexto(detailModal) ||
                    (detailModal.doctor?.name ? `Dr. ${detailModal.doctor.name}` : '—')}
                </p>
                {/* Lo que mostrador le escribió a enfermería al asignar (oct-2026):
                    antes solo se leía en la barra de la ficha. */}
                {[...new Set(
                  (detailModal.turns || [])
                    .filter((t) => t.kind === 'enfermeria' && t.status === 'pendiente')
                    .map((t) => String(t.nurseInstructions || '').trim())
                    .filter(Boolean)
                )].map((txt) => (
                  <p key={txt} className="text-xs text-amber-900 bg-amber-50 border border-amber-200 rounded-lg px-2 py-1 mt-1.5 whitespace-pre-line break-words">
                    <b>Indicaciones para enfermería:</b> {txt}
                  </p>
                ))}
              </div>
              <div className="bg-emerald-50/50 rounded-xl p-3">
                <p className="text-xs text-emerald-600 font-medium">Especialidad</p>
                <p className="text-sm text-slate-800 mt-0.5">
                  {detailModal.doctor?.specialty || '—'}
                </p>
              </div>
              <div className="bg-emerald-50/50 rounded-xl p-3">
                <p className="text-xs text-emerald-600 font-medium">Fecha</p>
                <p className="text-sm text-slate-800 mt-0.5">
                  {formatLocalDate(detailModal.date)}
                </p>
              </div>
              <div className="bg-emerald-50/50 rounded-xl p-3">
                <p className="text-xs text-emerald-600 font-medium">Horario</p>
                <p className="text-sm text-slate-800 mt-0.5">
                  {detailModal.startTime} - {detailModal.endTime}
                </p>
                {/* A qué hora LLEGÓ el paciente. Aquí sí se dice siempre —tarde
                    y a tiempo—: en el detalle se viene a mirar esta cita, no a
                    barrer la lista buscando las que se torcieron. */}
                {llegada(detailModal) && (
                  <p
                    className={`text-xs mt-1 font-medium ${
                      llegada(detailModal).tarde ? 'text-rose-700' : 'text-emerald-700'
                    }`}
                  >
                    {llegada(detailModal).detalle}
                  </p>
                )}
                {/* La agendada de arriba y la real, juntas: es la comparación
                    que interesa (cuánto esperó el paciente). */}
                {textoAtencion(detailModal) && (
                  <p className="text-xs text-emerald-700 mt-1">
                    {textoAtencion(detailModal).detalle}
                  </p>
                )}
              </div>
              <div className="bg-emerald-50/50 rounded-xl p-3">
                {/* Para el enfermero no dice nada: casi todas sus citas están
                    «asistida» (ver la fila de la lista). */}
                <p className="text-xs text-emerald-600 font-medium">Estado</p>
                {isNurse ? (
                  <p className="text-sm text-slate-400 mt-1">
                    Se ve en las bandejas: pendiente, atendida o finalizada.
                  </p>
                ) : (
                  <span
                    className={`px-2.5 py-1 rounded-full text-xs font-medium ${
                      statusColors[detailModal.status] || statusColors.pendiente
                    }`}
                  >
                    {statusLabels[detailModal.status] || 'Pendiente'}
                  </span>
                )}
              </div>
              <div className="bg-emerald-50/50 rounded-xl p-3">
                <p className="text-xs text-emerald-600 font-medium">Teléfono</p>
                <p className="text-sm text-slate-800 mt-0.5">
                  {detailModal.patient?.phone || '—'}
                </p>
              </div>
              {/* CORREO DEL PACIENTE (pedido de mostrador, sep-2026).
                  Lo tenían delante en la ficha del paciente y no aquí, que es
                  donde de verdad se trabaja el día: al recibir a alguien hay que
                  poder confirmarle a qué dirección le va a llegar la factura sin
                  salir de la agenda y buscarlo en Clientes.
                  Va con el mismo criterio que el resto del sistema: lo ve quien
                  puede verlo (ver ROLES_VEN_CORREO y la capacidad
                  `patients.email` del servidor), no todo el que abre la cita. */}
              {veCorreo && (
                <div className="bg-emerald-50/50 rounded-xl p-3">
                  <p className="text-xs text-emerald-600 font-medium">Correo</p>
                  <p className="text-sm text-slate-800 mt-0.5 break-all">
                    {detailModal.patient?.email || '—'}
                  </p>
                </div>
              )}
            </div>
            {detailModal.reason && (
              <div className="bg-emerald-50/50 rounded-xl p-3">
                <p className="text-xs text-emerald-600 font-medium">Motivo</p>
                <p className="text-sm text-slate-800 mt-0.5">{detailModal.reason}</p>
              </div>
            )}
            {detailModal.diagnosis && (
              <div className="bg-emerald-50/50 rounded-xl p-3">
                <p className="text-xs text-emerald-600 font-medium">Diagnóstico</p>
                <p className="text-sm text-slate-800 mt-0.5">{detailModal.diagnosis}</p>
              </div>
            )}
            {detailModal.treatment && (
              <div className="bg-emerald-50/50 rounded-xl p-3">
                <p className="text-xs text-emerald-600 font-medium">Tratamiento</p>
                <p className="text-sm text-slate-800 mt-0.5">{detailModal.treatment}</p>
              </div>
            )}
            {detailModal.services && detailModal.services.length > 0 && (
              <div className="bg-emerald-50/50 rounded-xl p-3">
                <p className="text-xs text-emerald-600 font-medium mb-1">Servicios</p>
                <ul className="text-sm text-slate-800 space-y-1">
                  {detailModal.services.map((s, i) => (
                    <li key={i} className="flex justify-between">
                      <span>{s.name}</span>
                      <span className="font-medium">
                        ${Number(s.price || 0).toFixed(2)}
                      </span>
                    </li>
                  ))}
                  <li className="flex justify-between border-t border-emerald-200 pt-1 font-bold">
                    <span>Total</span>
                    <span>
                      $
                      {detailModal.services
                        .reduce((s, x) => s + Number(x.price || 0), 0)
                        .toFixed(2)}
                    </span>
                  </li>
                </ul>
              </div>
            )}
            {(canCharge || quienAgendo(detailModal) || detailModal.serviceName || detailModal.serviceItem) && (
              <div className="bg-emerald-50/50 rounded-xl p-3 space-y-1">
                {nombreServicio(detailModal) && (
                  <>
                    <p className="text-xs text-emerald-600 font-medium">Servicio</p>
                    <p className="text-sm text-slate-800">{nombreServicio(detailModal)}{marcaSinCobroParcial(detailModal, detailModal.serviceItem)}</p>
                  </>
                )}
                {serviciosExtra(detailModal).length > 0 && (
                  <>
                    <p className="text-xs text-emerald-600 font-medium pt-1">Otros servicios</p>
                    <div className="flex flex-wrap gap-1.5">
                      {serviciosExtra(detailModal).map((nombre) => (
                        <span
                          key={nombre}
                          className="px-2 py-0.5 rounded-full bg-violet-100 text-violet-700 text-xs font-medium"
                        >
                          {nombre}
                        </span>
                      ))}
                    </div>
                  </>
                )}
                {/* Valor acordado de la cita. Es un dato operativo —lo que se le
                    va a cobrar al paciente—, no el cobro en sí. Solo mostrador lo
                    ve y lo cambia. */}
                {veTodaLaOrg && (detailModal.isCanje || detailModal.isCortesia || detailModal.agreedValue != null) && (
                  <>
                    <p className="text-xs text-emerald-600 font-medium pt-1">Valor</p>
                    <p className="text-sm text-slate-800">
                      {detailModal.isCanje ? (
                        <span className="px-2 py-0.5 rounded bg-amber-100 text-amber-800 text-xs font-semibold">
                          Canje
                        </span>
                      ) : detailModal.isCortesia ? (
                        <span className="px-2 py-0.5 rounded bg-violet-100 text-violet-800 text-xs font-semibold">
                          Cortesía
                        </span>
                      ) : (
                        `$${Number(detailModal.agreedValue).toFixed(2)}`
                      )}
                    </p>
                  </>
                )}
                {/* Lo que ya pagó por teléfono. Es lo que mostrador necesita
                    saber al recibirlo: si le cobra el resto, todo, o nada. */}
                {veTodaLaOrg && detailModal.advancePayment && (
                  <>
                    <p className="text-xs text-emerald-600 font-medium pt-1">Pago adelantado</p>
                    <p className="text-sm text-slate-800">{textoAdelanto(detailModal)}</p>
                  </>
                )}
                {canCharge && detailModal.cobro?.ventas?.length > 0 && (
                  <div className="rounded-lg border border-emerald-100 bg-emerald-50 p-3 text-xs space-y-2">
                    <p className="font-semibold text-emerald-800">Facturas y servicios de esta cita</p>
                    {detailModal.cobro.ventas.map((v) => <div key={v._id}>
                      <p>{v.invoice?.number || v.saleNumber || 'Venta sin factura'} · ${Number(v.total || 0).toFixed(2)} en esta cita</p>
                      <p>A nombre de {v.clientName || 'Consumidor final'} · {v.paymentStatus || 'Cobro registrado'}</p>
                      {(v.items || []).map((i, n) => <p key={n} className="text-slate-600">{i.name} × {i.quantity}</p>)}
                      {v.balance > 0.01 && <p className="text-amber-800">Saldo pendiente de la factura: ${Number(v.balance).toFixed(2)}</p>}
                      {v.invoice && <button type="button" className="text-emerald-700 underline" onClick={async () => {
                        try { const { data } = await api.get(`/invoices/${v.invoice._id}/pdf`, { responseType: 'blob' });
                          const url = URL.createObjectURL(data); window.open(url, '_blank', 'noopener,noreferrer'); setTimeout(() => URL.revokeObjectURL(url), 60000);
                        } catch { toast.error('No se pudo abrir la factura'); }
                      }}>Ver factura</button>}
                    </div>)}
                  </div>
                )}
                {canCharge && detailModal.coberturaDisponible?.length > 0 && (
                  <div className="space-y-2">
                    <p className="text-xs font-semibold text-indigo-800">Sesiones disponibles para esta cita (aún sin reservar)</p>
                    {detailModal.coberturaDisponible.map((reference) => <PrepaidReceipt key={reference.packageId} reference={reference} />)}
                  </div>
                )}
                {canCharge && detailModal.coberturaSesiones?.length > 0 && (
                  <div className="space-y-2">
                    <p className="text-xs font-semibold text-indigo-800">Cubierta por sesiones prepagadas</p>
                    {detailModal.coberturaSesiones.map((reference) => <PrepaidReceipt key={reference.packageId} reference={reference} />)}
                  </div>
                )}
                {/* SESIONES PREPAGADAS: la que usa esta cita y lo que le queda pagado. */}
                {(detailModal.sesiones?.length > 0 || (canCharge && detailModal.prepago?.cubre?.length > 0)) && (
                  <>
                    <p className="text-xs text-emerald-600 font-medium pt-1">Prepagado</p>
                    <SesionesPrepagadasBadge apt={detailModal} mostrador={canCharge} className="" />
                  </>
                )}
                {/**
                  * EL COBRO DE LOS ITEMS RECETADOS (sep-2026): lo que el paciente
                  * paga por lo que se lleva de la receta, aparte del valor de la
                  * cita — y QUIÉN registró el cobro, que no es quien agendó.
                  */}
                {veTodaLaOrg && Array.isArray(detailModal.prescribedItems) && detailModal.prescribedItems.length > 0 && (
                  <>
                    <p className="text-xs text-violet-600 font-medium pt-1">Items de la receta (a comprar)</p>
                    <ul className="text-sm text-slate-800 list-disc list-inside">
                      {detailModal.prescribedItems.map((it, i) => (
                        <li key={it.item || i}>
                          {it.name}{it.quantity > 1 ? ` × ${it.quantity}` : ''}
                        </li>
                      ))}
                    </ul>
                  </>
                )}
                {veTodaLaOrg && detailModal.itemsValue != null && (
                  <>
                    <p className="text-xs text-violet-600 font-medium pt-1">Valor de los items</p>
                    <p className="text-sm text-slate-800">
                      ${Number(detailModal.itemsValue).toFixed(2)}
                      {detailModal.itemsMethod ? (
                        <span className="text-[11px] text-slate-500 ml-2">
                          · {(
                            {
                              efectivo: 'efectivo',
                              transferencia: 'transferencia',
                              tarjeta_credito: 'tarjeta de crédito',
                              tarjeta_debito: 'tarjeta de débito',
                            }[detailModal.itemsMethod] || detailModal.itemsMethod
                          )}
                        </span>
                      ) : null}
                    </p>
                  </>
                )}
                {quienCobro(detailModal) && (
                  <>
                    <p className="text-xs text-emerald-600 font-medium pt-1">Cobro registrado por</p>
                    <p className="text-sm text-slate-800">
                      {quienCobro(detailModal)}
                      {detailModal.chargeRegisteredAt
                        ? ` · ${new Date(detailModal.chargeRegisteredAt).toLocaleString('es-EC', { dateStyle: 'short', timeStyle: 'short' })}`
                        : ''}
                    </p>
                  </>
                )}
                {quienAgendo(detailModal) && (
                  <>
                    <p className="text-xs text-emerald-600 font-medium pt-1">Agendada por</p>
                    <p className="text-sm text-slate-800">
                      {quienAgendo(detailModal)}
                      {detailModal.conversation ? ' · desde el chat' : ''}
                    </p>
                    {fmtDateTime(detailModal.createdAt) && (
                      <p className="text-xs text-slate-500">
                        Fecha y hora de agendamiento: {fmtDateTime(detailModal.createdAt)}
                      </p>
                    )}
                    {/* La cerró una asesora y la escribió otra: las dos constan. */}
                    {detailModal.registeredByName && (
                      <p className="text-[11px] text-slate-500">
                        Escrita por {detailModal.registeredByName}
                      </p>
                    )}
                  </>
                )}
                {/* Sin condición de estado a propósito: el servicio real y el
                    precio muchas veces se saben al terminar, y antes una cita
                    completada obligaba a llamar a un administrador. */}
                {canCharge && (
                  <button
                    type="button"
                    onClick={() => {
                      setServiceValueModal(detailModal);
                      setDetailModal(null);
                    }}
                    className="mt-2 px-3 py-1.5 rounded-lg text-xs font-medium bg-white border border-emerald-200 text-emerald-700 hover:bg-emerald-50 cursor-pointer"
                  >
                    Cambiar servicio y valor
                  </button>
                )}
                {puedeVerConsulta(detailModal) && (
                  <button
                    type="button"
                    onClick={() => {
                      setConsultaModal(detailModal);
                      setDetailModal(null);
                    }}
                    className="mt-2 ml-2 px-3 py-1.5 rounded-lg text-xs font-medium bg-white border border-violet-200 text-violet-700 hover:bg-violet-50 cursor-pointer"
                  >
                    Ver la consulta y la receta
                  </button>
                )}
                {/* La historia entera del paciente, de solo lectura (ver la
                    opción del menú de la fila: mismos roles que la agenda,
                    porque el servidor ya se los da en `GET /clinical-records`). */}
                {detailModal.patient?._id && (
                  <button
                    type="button"
                    onClick={() => {
                      setSeguimientosPaciente({
                        patientId: detailModal.patient._id,
                        nombre: [detailModal.patient?.firstName, detailModal.patient?.lastName].filter(Boolean).join(' '),
                      });
                      setDetailModal(null);
                    }}
                    className="mt-2 ml-2 px-3 py-1.5 rounded-lg text-xs font-medium bg-white border border-slate-200 text-slate-600 hover:bg-slate-50 cursor-pointer"
                  >
                    Ver seguimientos
                  </button>
                )}
              </div>
            )}
            {(detailModal.origin && detailModal.origin !== 'standalone') && (
              <div className="bg-indigo-50 border border-indigo-200 rounded-xl p-3">
                <p className="text-xs text-indigo-700 font-medium">Origen de la cita</p>
                <p className="text-sm text-slate-800 mt-0.5">
                  {detailModal.origin === 'referral' && (
                    <>Generada por derivación{detailModal.referral?.specialty ? ` — ${detailModal.referral.specialty}` : ''}</>
                  )}
                  {detailModal.origin === 'treatment' && (
                    <>Forma parte del tratamiento {detailModal.treatmentRef?.name ? `"${detailModal.treatmentRef.name}"` : ''}</>
                  )}
                </p>
              </div>
            )}
            {Array.isArray(detailModal.rescheduleHistory) && detailModal.rescheduleHistory.length > 0 && (
              <div className="bg-amber-50 border border-amber-200 rounded-xl p-3">
                <p className="text-xs text-amber-700 font-medium mb-2">
                  Historial de reagendamientos ({detailModal.rescheduleHistory.length})
                </p>
                <ul className="space-y-2 text-xs text-slate-700">
                  {detailModal.rescheduleHistory.map((h, i) => (
                    <li key={i} className="border-l-2 border-amber-300 pl-2">
                      <div>
                        <span className="line-through text-slate-500">
                          {formatLocalDate(h.previousDate)} {h.previousStartTime}–{h.previousEndTime}
                        </span>{' '}
                        →{' '}
                        <span className="font-semibold">
                          {formatLocalDate(h.newDate)} {h.newStartTime}–{h.newEndTime}
                        </span>
                      </div>
                      <div className="text-[11px] text-slate-500">
                        por {h.rescheduledBy?.name || h.rescheduledByName || '—'}
                        {h.rescheduledByRole ? ` (${roleLabels[h.rescheduledByRole] || h.rescheduledByRole})` : ''}
                        {' • '}{fmtDateTime(h.at)}
                      </div>
                      {h.reason && <div className="italic text-slate-600">"{h.reason}"</div>}
                    </li>
                  ))}
                </ul>
              </div>
            )}
            {(canChangeStatus || canCharge) && detailModal.status !== 'completada' && (
              <div className="bg-slate-50 border border-slate-200 rounded-xl p-3 space-y-2">
                <p className="text-xs font-medium text-slate-600 uppercase tracking-wide">{canChangeStatus ? 'Cambiar estado' : 'Asignar atención'}</p>
                <div className="flex flex-wrap gap-2">
                  {canChangeStatus && detailModal.status !== 'confirmada' && detailModal.status !== 'asistida' && detailModal.status !== 'no_asistio' && (
                    <button
                      type="button"
                      onClick={async () => {
                        try {
                          await api.post(`/appointments/${detailModal._id}/confirm`);
                          toast.success('Cita confirmada');
                          setDetailModal(null);
                          fetchAppointments();
                        } catch (e) { toast.error(e.response?.data?.message || 'Error'); }
                      }}
                      className="px-3 py-1.5 rounded-lg text-xs font-medium bg-blue-100 text-blue-700 hover:bg-blue-200 border-none cursor-pointer"
                    >Confirmar</button>
                  )}
                  {/*
                    ASISTIÓ, SIN TENER QUE ELEGIR A NADIE.
                    «Asignar atención» exige al menos un profesional en la cola, y
                    eso convertía «este paciente sí vino» en «invéntate quién le
                    atiende»: para corregir un no-show había que asignar un doctor
                    que a lo mejor no era el suyo. El estado de la cita y quién la
                    atiende son dos cosas distintas y aquí se separan.
                  */}
                  {canMarkAttended && detailModal.status !== 'asistida' && (
                    <button
                      type="button"
                      onClick={async () => {
                        try {
                          await api.post(`/appointments/${detailModal._id}/attended`);
                          toast.success('Marcada como asistió');
                          setDetailModal(null);
                          fetchAppointments();
                        } catch (e) { toast.error(e.response?.data?.message || 'Error'); }
                      }}
                      className="px-3 py-1.5 rounded-lg text-xs font-medium bg-emerald-100 text-emerald-700 hover:bg-emerald-200 border-none cursor-pointer"
                    >Asistió</button>
                  )}
                  {/*
                    Se ofrece TAMBIÉN sobre una cita marcada como ausente: si
                    recepción está asignando al doctor es porque el paciente está
                    delante, y `assignDoctor` ya corrige el 'no_asistio' solo.
                  */}
                  {canCharge && !['completada', 'cancelada'].includes(detailModal.status) && (
                    <button
                      type="button"
                      onClick={() => {
                        abrirAsignacion(detailModal);
                        setDetailModal(null);
                      }}
                      className="px-3 py-1.5 rounded-lg text-xs font-medium bg-emerald-100 text-emerald-700 hover:bg-emerald-200 border-none cursor-pointer"
                    >Asignar atención</button>
                  )}
                  {canChangeStatus && detailModal.status !== 'no_asistio' && (
                    <button
                      type="button"
                      onClick={async () => {
                        try {
                          await api.post(`/appointments/${detailModal._id}/no-show`);
                          toast.success('Marcada como no asistió');
                          setDetailModal(null);
                          fetchAppointments();
                        } catch (e) { toast.error(e.response?.data?.message || 'Error'); }
                      }}
                      className="px-3 py-1.5 rounded-lg text-xs font-medium bg-rose-100 text-rose-700 hover:bg-rose-200 border-none cursor-pointer"
                    >No asistió</button>
                  )}
                </div>
              </div>
            )}
            {(puedeBorrar || !isCallCenter) && (
              <div className="flex justify-between items-center gap-2 pt-2">
                {/**
                  * ELIMINAR TAMBIÉN DESDE AQUÍ. La papelera vivía solo en la
                  * fila de la lista, y la agenda se mira en el CALENDARIO: para
                  * borrar una cita había que saber que existe otra vista.
                  * Cierra el detalle antes de preguntar, para no dejar delante
                  * la ficha de una cita que se acaba de ir.
                  */}
                {puedeBorrar ? (
                  <button
                    onClick={() => {
                      const apt = detailModal;
                      setDetailModal(null);
                      handleDelete(apt);
                    }}
                    className="flex items-center gap-2 px-4 py-2 rounded-xl text-sm bg-white text-red-600 border border-red-200 hover:bg-red-50 cursor-pointer"
                  >
                    <HiOutlineTrash className="w-4 h-4" /> Eliminar cita
                  </button>
                ) : (
                  <span />
                )}
                {!isCallCenter && (
                  <button
                    onClick={() => downloadPdf(detailModal._id)}
                    className="flex items-center gap-2 px-4 py-2 rounded-xl text-sm bg-emerald-600 hover:bg-emerald-700 text-white border-none cursor-pointer"
                  >
                    <HiOutlineDocumentArrowDown className="w-4 h-4" /> Descargar PDF
                  </button>
                )}
              </div>
            )}
          </div>
        )}
      </Modal>

      {/* Modal de aviso de fin de cita (cronómetro) */}
      <Modal
        isOpen={!!timeUpModal}
        onClose={() => setTimeUpModal(null)}
        title="⏰ Tiempo de consulta finalizado"
        size="md"
      >
        {timeUpModal && (
          <div className="space-y-4">
            <p className="text-sm text-slate-700">
              El tiempo programado para la consulta de{' '}
              <span className="font-bold">
                {timeUpModal.patient?.firstName} {timeUpModal.patient?.lastName}
              </span>{' '}
              ha terminado.
            </p>
            <p className="text-xs text-slate-500">
              Programada: {timeUpModal.startTime} – {timeUpModal.endTime}
            </p>
            <div className="bg-amber-50 border border-amber-200 rounded-xl p-3 text-amber-800 text-sm">
              Tiempo transcurrido:{' '}
              <span className="font-mono font-bold">
                <CronometroTurno apt={timeUpModal} />
              </span>
            </div>
            <div className="flex justify-end gap-2 pt-2">
              <button
                onClick={() => setTimeUpModal(null)}
                className="px-4 py-2 rounded-xl text-sm border border-slate-200 bg-white hover:bg-slate-50 cursor-pointer"
              >
                Continuar consulta
              </button>
              <button
                onClick={() => endConsultation(timeUpModal)}
                className="px-4 py-2 rounded-xl text-sm bg-emerald-600 hover:bg-emerald-700 text-white border-none cursor-pointer"
              >
                Finalizar y completar
              </button>
            </div>
          </div>
        )}
      </Modal>

      {/**
        * DESCARGAR LA AGENDA EN EXCEL.
        *
        * El botón bajaba a ciegas el día (o el mes) que se estuviera viendo, y
        * lo que hace falta para cuadrar la quincena es un RANGO. Se pregunta
        * antes en vez de añadir un segundo botón: son la misma acción con
        * distinto alcance, y el archivo sale igual en los dos casos.
        *
        * Los filtros de la pantalla se respetan siempre —también en el rango—,
        * y se dicen aquí para que nadie se lleve un archivo «incompleto» sin
        * entender por qué.
        */}
      <Modal
        isOpen={excelModal}
        onClose={() => setExcelModal(false)}
        title="Descargar la agenda en Excel"
        size="md"
      >
        <div className="space-y-3">
          <button
            type="button"
            onClick={() => setRangoExcel(null)}
            className={`w-full text-left p-3 rounded-xl border cursor-pointer transition-colors ${
              rangoExcel
                ? 'bg-white border-slate-200 hover:bg-slate-50'
                : 'bg-emerald-50 border-emerald-300'
            }`}
          >
            <span className="block text-sm font-medium text-slate-800">Lo que estoy viendo</span>
            <span className="block text-xs text-slate-500 mt-0.5">
              {view === 'calendar'
                ? `${calMonth.toLocaleDateString('es-EC', { month: 'long', year: 'numeric' })} · ${citasFiltradas.length} citas`
                : `${new Date(`${listDay}T12:00:00`).toLocaleDateString('es-EC', {
                    weekday: 'long', day: 'numeric', month: 'long', year: 'numeric',
                  })} · ${filteredAppointments.length} citas`}
            </span>
          </button>

          <button
            type="button"
            onClick={() =>
              setRangoExcel((r) => r || {
                // Por defecto, el mes en curso hasta hoy: es lo que se pide para
                // cuadrar, y deja las dos fechas a la vista para cambiarlas.
                desde: toYmd(new Date(new Date().getFullYear(), new Date().getMonth(), 1)),
                hasta: todayEc(),
              })
            }
            className={`w-full text-left p-3 rounded-xl border cursor-pointer transition-colors ${
              rangoExcel
                ? 'bg-emerald-50 border-emerald-300'
                : 'bg-white border-slate-200 hover:bg-slate-50'
            }`}
          >
            <span className="block text-sm font-medium text-slate-800">Un rango de fechas</span>
            <span className="block text-xs text-slate-500 mt-0.5">
              Varios días, una quincena o un mes entero.
            </span>
          </button>

          {rangoExcel && (
            <div className="grid grid-cols-2 gap-2 pl-3 border-l-2 border-emerald-200">
              <div>
                <label className="text-xs font-medium text-slate-600">Desde</label>
                <DateInput
                  value={rangoExcel.desde}
                  onChange={(e) => setRangoExcel((r) => ({ ...r, desde: e.target.value }))}
                  className="input"
                />
              </div>
              <div>
                <label className="text-xs font-medium text-slate-600">Hasta</label>
                <DateInput
                  value={rangoExcel.hasta}
                  min={rangoExcel.desde}
                  onChange={(e) => setRangoExcel((r) => ({ ...r, hasta: e.target.value }))}
                  className="input"
                />
              </div>
            </div>
          )}

          {/**
            * SÍ QUITA CITAS: con la opción puesta, las que solo pasó
            * enfermería no entran en el archivo y la columna dice solo médicos.
            */}
          <label className="flex items-start gap-2 p-3 rounded-xl border border-slate-200 bg-white cursor-pointer hover:bg-slate-50 transition-colors">
            <input
              type="checkbox"
              checked={sinEnfermeriaExcel}
              onChange={(e) => {
                setSinEnfermeriaExcel(e.target.checked);
                localStorage.setItem('agenda.excel.sinEnfermeria', e.target.checked ? '1' : '0');
              }}
              className="mt-0.5 cursor-pointer"
            />
            <span>
              <span className="block text-sm font-medium text-slate-800">
                En «Quién atiende», solo los médicos
              </span>
              <span className="block text-xs text-slate-500 mt-0.5">
                Deja a enfermería fuera de esa columna para que el filtro de Excel no repita
                una opción por cada combinación. Las citas que solo pasó enfermería
                <b> no aparecen</b> en el archivo.
              </span>
            </span>
          </label>

          {filtrosActivos > 0 && (
            <p className="text-xs text-sky-900 bg-sky-50 border border-sky-200 rounded-lg px-3 py-2 m-0">
              Tienes <b>{filtrosActivos} {filtrosActivos === 1 ? 'filtro puesto' : 'filtros puestos'}</b>:
              el archivo los respeta y los deja escritos en su cabecera.
            </p>
          )}

          <div className="flex justify-end gap-2 pt-2 border-t border-slate-100">
            <button
              type="button"
              onClick={() => setExcelModal(false)}
              className="px-4 py-2 rounded-xl border border-slate-200 bg-white text-sm text-slate-600 cursor-pointer"
            >
              Cancelar
            </button>
            <button
              type="button"
              disabled={bajandoExcel || (rangoExcel && (!rangoExcel.desde || !rangoExcel.hasta))}
              onClick={exportExcel}
              className="px-4 py-2 rounded-xl bg-emerald-600 text-white text-sm font-medium border-none cursor-pointer disabled:opacity-50"
            >
              {bajandoExcel ? 'Preparando…' : 'Descargar'}
            </button>
          </div>
        </div>
      </Modal>

      {/* Recepción: a quién pasa el paciente (uno o varios doctores, o enfermería) */}
      {assignModal && (
        <AssignAttentionModal
          appointment={assignModal.appointment}
          doctors={doctors}
          nurses={nurses}
          onClose={() => setAssignModal(null)}
          onDone={fetchAppointments}
          // Con factura desde la agenda el dinero ya entró por la venta: el
          // valor y el adelanto «operativos» sobran y confundirían. Tampoco
          // salen si la cita YA TIENE SU COBRO (oct-2026), la asigne quien la
          // asigne: al paciente ya se le cobró, no hay valor ni pago que anotar.
          ocultarValor={facturaEnAgenda || !!assignModal.appointment?.cobro}
          sinCobrar={citaSinCobrar(assignModal.appointment)}
          // Cobrar sin perder la asignación: se cierra este modal, se cobra y al
          // registrar el cobro vuelve a abrirse (`luegoAsignar`).
          onCobrar={() => {
            const apt = assignModal.appointment;
            setAssignModal(null);
            setCobrarCita({ appointment: apt, luegoAsignar: true });
          }}
        />
      )}

      {/**
        * COBRAR LA CITA / LA RECETA (factura desde la agenda, oct-2026): el MISMO
        * formulario de Ventas, incrustado. La venta queda enlazada a la cita y
        * con su asiento, su caja y, si hay punto de emisión, su factura. Al
        * cobrar al recibir al paciente, se sigue con la asignación.
        */}
      {cobrarCita && (
        <Suspense fallback={null}>
          <VentaIncrustada
            embebido
            citaId={cobrarCita.appointment._id}
            itemsIniciales={cobrarCita.receta || null}
            onCerrar={() => setCobrarCita(null)}
            onCobrado={() => {
              const { appointment: apt, luegoAsignar } = cobrarCita;
              setCobrarCita(null);
              fetchAppointments();
              // Se marca cobrada en la copia local: la lista se está recargando y
              // el aviso de «sin cobrar» no puede volver a salir.
              if (luegoAsignar) setAssignModal({ appointment: { ...apt, cobro: apt.cobro || { ventas: 1 } } });
            }}
          />
        </Suspense>
      )}

      {/**
        * EL MODAL DEL DOCTOR «TAMBIÉN TERAPEUTA»: con cuál gorra atiende.
        *
        * Dos caminos, mismas pantallas que ya existen: como DOCTOR abre la ficha
        * clínica de siempre (hoja MSP, receta); como TERAPEUTA abre su ficha
        * propia y las terapias complementarias, y lo que guarde queda sellado y
        * reservado. El cronómetro y el cierre de turno son iguales en los dos.
        */}
      <Modal
        isOpen={!!elegirGorra}
        onClose={() => setElegirGorra(null)}
        title="¿Cómo vas a atender?"
        size="sm"
      >
        <p className="text-sm text-slate-600 mt-0">
          Atiendes a <b>{[elegirGorra?.patient?.firstName, elegirGorra?.patient?.lastName].filter(Boolean).join(' ') || 'este paciente'}</b>.
          Escoge con qué rol continuaras la consulta — el sistema abrirá lo que corresponde.
        </p>
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 mt-4">
          <button
            type="button"
            onClick={() => { const apt = elegirGorra; setElegirGorra(null); abrirAtencion(apt, { como: 'doctor' }); }}
            className="px-4 py-3 rounded-xl border border-emerald-200 bg-emerald-50 text-emerald-800 text-sm font-semibold hover:bg-emerald-100 cursor-pointer text-left"
          >
            Doctor
            <span className="block text-xs font-normal text-emerald-700 mt-0.5">Hoja MSP, receta y diagnóstico</span>
          </button>
          <button
            type="button"
            onClick={() => { const apt = elegirGorra; setElegirGorra(null); abrirAtencion(apt, { como: 'terapeuta' }); }}
            className="px-4 py-3 rounded-xl border border-violet-200 bg-violet-50 text-violet-800 text-sm font-semibold hover:bg-violet-100 cursor-pointer text-left"
          >
            Terapeuta
            <span className="block text-xs font-normal text-violet-700 mt-0.5">Ficha de terapia y terapias complementarias</span>
          </button>
        </div>
      </Modal>

      {serviceValueModal && (
        <AppointmentServiceValueModal
          appointment={serviceValueModal}
          doctors={doctors}
          onClose={() => setServiceValueModal(null)}
          onDone={fetchAppointments}
        />
      )}

      {consultaModal && (
        <AppointmentFollowUpModal
          appointment={consultaModal}
          onClose={() => setConsultaModal(null)}
          onPurchaseSaved={fetchAppointments}
          // Factura desde la agenda: la receta se cobra como una venta de verdad.
          onCobrarReceta={facturaEnAgenda
            ? (receta) => {
                const apt = consultaModal;
                setConsultaModal(null);
                setCobrarCita({ appointment: apt, receta });
              }
            : null}
        />
      )}

      {/**
        * LAS DERIVACIONES DEL DOCTOR, en checks (sep-2026). Mostrador ve los
        * servicios que el doctor marcó en su seguimiento y agenda la cita con
        * el que toque — queda enlazada a esta cita y al doctor que derivó.
        */}
      {derivacionModal && (
        <DerivacionesCitaModal
          appointment={derivacionModal}
          onClose={() => setDerivacionModal(null)}
          onAgendar={(servicio) => agendarDerivada(derivacionModal, servicio)}
        />
      )}

      {seguimientosPaciente && (
        <SeguimientosPacienteModal
          patientId={seguimientosPaciente.patientId}
          nombre={seguimientosPaciente.nombre}
          onClose={() => setSeguimientosPaciente(null)}
        />
      )}

      {/* EL MENÚ DE ACCIONES de la fila: se abre con el botón único de la
          columna Acciones y vive en position:fixed para no recortarse contra
          el scroll de la tabla. */}
      {menuCita && (
        <MenuAccionesCita
          opciones={menuCita.opciones}
          bottom={menuCita.bottom}
          right={menuCita.right}
          btn={menuCita.btn}
          onClose={() => setMenuCita(null)}
        />
      )}

      {/* LA BITÁCORA DEL PACIENTE, abierta desde la cita: el MISMO componente
          que la pestaña «Observaciones» de su ficha. */}
      {observacionesDe && observacionesDe.patientId && (
        <Modal
          isOpen
          onClose={() => setObservacionesDe(null)}
          title={`Observaciones · ${observacionesDe.nombre || 'paciente'}`}
          size="lg"
        >
          <ObservacionesTab patientId={observacionesDe.patientId} />
        </Modal>
      )}

      {/* EL MODAL DE "ATENDER" DEL ENFERMERO: tap en cualquier parte de la
          card y aquí están las acciones, grandes y explicadas. */}
      {nurseActionModal && (
        <NurseActionModal
          appointment={{ ...nurseActionModal, miId }}
          working={nurseWorking}
          onClose={() => setNurseActionModal(null)}
          onAtender={async (apt) => {
            await nurseClaim(apt);
            setNurseActionModal(null);
          }}
          onTerminar={async (apt) => {
            await nurseFinish(apt);
            setNurseActionModal(null);
          }}
          onTerminarTodos={async (apt) => {
            if (!window.confirm('¿Terminar la atención completa? Se cierran también las partes de enfermería que quedan pendientes.')) return;
            await nurseFinish(apt, { todos: true });
            setNurseActionModal(null);
          }}
          onContinuar={(apt) => {
            setNurseActionModal(null);
            /**
             * VOLVER A ENTRAR a una cita que ya reclamó y dejó a medias. Era el
             * hueco del enfermero: «Atender» ya no estaba (el turno está suyo),
             * así que al salir de la ficha la única salida era «Terminar».
             * El doctor vuelve con el mismo botón «Atender»; a enfermería se le
             * ofrece aquí, y entra directo a seguimientos sin reiniciar nada.
             */
            abrirAtencion(apt, { soloVolver: true });
          }}
        />
      )}

      {/* Al guardar se recarga la agenda: el nombre y la cédula del paciente
          se leen de la cita, y sin recargar la fila seguiría diciendo lo de
          antes hasta la siguiente vuelta. El detalle abierto se cierra por lo
          mismo: enseña una copia vieja del paciente. */}
      {patientModal && (
        <PatientEditModal
          patientId={patientModal}
          isOpen
          onClose={() => setPatientModal(null)}
          onSaved={() => { setDetailModal(null); fetchAppointments(); }}
        />
      )}

    </div>
  );
}

// Buscador autocompletable de servicios. Permite escribir y elegir entre coincidencias,
// y muestra las ya seleccionadas como chips removibles.
function ServiceAutocomplete({ services, selectedIds, onAdd, onRemove }) {
  const [query, setQuery] = useState('');
  const [open, setOpen] = useState(false);

  const matches = useMemo(() => {
    const q = query.trim().toLowerCase();
    const available = services.filter((s) => !selectedIds.includes(s._id));
    if (!q) return available.slice(0, 15);
    return available
      .filter((s) =>
        (s.name || '').toLowerCase().includes(q) ||
        (s.code || '').toLowerCase().includes(q)
      )
      .slice(0, 15);
  }, [query, services, selectedIds]);

  const selectedServices = selectedIds
    .map((id) => services.find((s) => s._id === id))
    .filter(Boolean);

  return (
    <div className="space-y-2">
      <div className="relative">
        <HiOutlineMagnifyingGlass className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-slate-400" />
        <input
          type="text"
          value={query}
          onChange={(e) => { setQuery(e.target.value); setOpen(true); }}
          onFocus={() => setOpen(true)}
          onBlur={() => setTimeout(() => setOpen(false), 180)}
          placeholder={services.length === 0 ? 'No hay servicios disponibles. Créalos en Inventario.' : 'Buscar servicio por nombre o código...'}
          className="w-full pl-10 pr-4 py-2.5 border border-slate-200 rounded-xl text-sm outline-none focus:ring-2 focus:ring-emerald-500 focus:border-emerald-500 bg-slate-50/50"
        />
        {open && matches.length > 0 && (
          <div className="absolute z-30 left-0 right-0 mt-1 max-h-56 overflow-y-auto bg-white border border-emerald-100 rounded-xl shadow-lg">
            {matches.map((s) => (
              <button
                type="button"
                key={s._id}
                onMouseDown={(e) => { e.preventDefault(); onAdd(s._id); setQuery(''); setOpen(false); }}
                className="w-full text-left px-4 py-2 text-sm hover:bg-emerald-50 cursor-pointer bg-white border-none border-b border-emerald-50 flex items-center justify-between"
              >
                <span className="flex-1">
                  <span className="font-medium text-slate-800">{s.name}</span>
                  {s.category === 'programa' && (
                    <span className="ml-2 text-[10px] text-purple-600 font-semibold">(programa)</span>
                  )}
                </span>
                <span className="text-xs text-slate-500">${Number(s.salePrice).toFixed(2)}</span>
              </button>
            ))}
          </div>
        )}
        {open && query.trim() && matches.length === 0 && (
          <div className="absolute z-30 left-0 right-0 mt-1 bg-white border border-emerald-100 rounded-xl shadow-lg px-4 py-2 text-xs text-slate-400">
            Sin coincidencias
          </div>
        )}
      </div>
      {selectedServices.length > 0 && (
        <div className="flex flex-wrap gap-1.5">
          {selectedServices.map((s) => (
            <span
              key={s._id}
              className="inline-flex items-center gap-1.5 bg-emerald-100 text-emerald-800 text-xs px-2.5 py-1 rounded-full"
            >
              {s.name}
              <span className="text-emerald-600">${Number(s.salePrice).toFixed(2)}</span>
              <button
                type="button"
                onClick={() => onRemove(s._id)}
                className="text-emerald-700 hover:text-emerald-900 bg-transparent border-none cursor-pointer text-base leading-none"
                title="Quitar"
              >×</button>
            </span>
          ))}
        </div>
      )}
    </div>
  );
}

// SameSlotPanel ahora vive en components/SameSlotPanel.jsx y se reutiliza también
// desde el modal de citas del chat.

/**
 * EL MENÚ DE ACCIONES DE UNA CITA.
 *
 * Un solo botón en la fila y aquí adentro, con etiqueta legible, todas las
 * acciones que le tocan a quien la mira. Vive en `position: fixed` (por eso
 * recibe las coordenadas del botón): la tabla hace scroll con
 * `overflow-x-auto` y un menú absoluto dentro de la celda se recorta contra
 * el contenedor.
 *
 * Se cierra: al elegir una acción, al pulsar fuera y al hacer scroll (se
 * perdería el ancla con el botón). Si el menú no cabe por abajo, se abre
 * hacia arriba.
 */
function MenuAccionesCita({ opciones, bottom, right, btn, onClose }) {
  const ref = useRef(null);
  useEffect(() => {
    const fuera = (e) => {
      // El botón que abrió el menú no lo cierra: con él se TOGGLEA.
      if (btn?.contains?.(e.target)) return;
      if (ref.current && !ref.current.contains(e.target)) onClose();
    };
    const cerrar = () => onClose();
    document.addEventListener('mousedown', fuera);
    document.addEventListener('touchstart', fuera);
    window.addEventListener('scroll', cerrar, true);
    window.addEventListener('resize', cerrar);
    return () => {
      document.removeEventListener('mousedown', fuera);
      document.removeEventListener('touchstart', fuera);
      window.removeEventListener('scroll', cerrar, true);
      window.removeEventListener('resize', cerrar);
    };
  }, [onClose, btn]);

  const ANCHO = 224; // w-56
  const ESTIMADO = opciones.length * 36 + 16; // alto aproximado del menú
  const cabeAbajo = bottom + 8 + ESTIMADO < window.innerHeight;
  const top = cabeAbajo ? bottom + 8 : Math.max(8, bottom - 8 - ESTIMADO);
  const left = Math.max(8, right - ANCHO);

  /**
   * VA EN PORTAL, a document.body (igual que `Modal` y `RowMenu`).
   *
   * Sin esto el menú abre DESPLAZADO y fuera de la pantalla: el contenedor de
   * la página lleva una animación de entrada con `transform` (`page-enter`,
   * ver index.css), y cualquier ancestro con transform se vuelve el BLOQUE
   * CONTENEDOR de un `position: fixed` — el menú se posiciona contra ese div
   * (que además se mueve con el scroll) en vez de contra la ventana. Aquí lo
   * vimos con puppeteer: estilo `left: 999px`, rect real `left: 1301px`.
   */
  return createPortal(
    <div
      ref={ref}
      className="fixed z-50 w-56 max-h-[70vh] overflow-y-auto rounded-xl bg-white border border-slate-200 shadow-xl py-1"
      style={{ top, left }}
      role="menu"
    >
      {opciones.map((o) => (
        <button
          key={o.id}
          type="button"
          role="menuitem"
          onClick={() => { onClose(); o.fn(); }}
          className={`w-full flex items-center gap-2.5 px-3 py-2 text-sm text-left bg-white border-none cursor-pointer hover:bg-slate-50 ${
            o.danger ? 'text-red-600 hover:bg-red-50' : 'text-slate-700'
          }`}
        >
          {o.icon && <o.icon className="w-4 h-4 shrink-0 opacity-70" />}
          <span className="truncate">{o.label}</span>
        </button>
      ))}
    </div>,
    document.body,
  );
}

/**
 * LAS DERIVACIONES DEL DOCTOR, EN CHECKS (sep-2026).
 *
 * El doctor ya no escribe la derivación a mano: la escoge del MISMO catálogo
 * con el que se agenda una cita. Este modal las lee del seguimiento de ESTA
 * cita, dice cuáles ya tienen su cita agendada y deja abrir el formulario de
 * alta con el servicio derivado — el servidor enlaza la cita nueva con esta y
 * acredita al doctor que derivó (registro en Derivaciones + comisión).
 */
function DerivacionesCitaModal({ appointment, onClose, onAgendar }) {
  const apt = appointment;
  const [data, setData] = useState(null);
  const [error, setError] = useState('');
  const paciente =
    `${apt.patient?.firstName || ''} ${apt.patient?.lastName || ''}`.trim() || 'Paciente';

  useEffect(() => {
    let vivo = true;
    api
      .get(`/appointments/${apt._id}/derivaciones`)
      .then((r) => { if (vivo) setData(r.data); })
      .catch((e) => {
        if (vivo) setError(e.response?.data?.message || 'No se pudieron cargar las derivaciones');
      });
    return () => { vivo = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [apt._id]);

  return (
    <Modal isOpen onClose={onClose} title="Derivaciones del doctor" size="md">
      <div className="space-y-4">
        <div className="bg-indigo-50 border border-indigo-200 rounded-xl px-4 py-3">
          <p className="font-semibold text-slate-800">{paciente}</p>
          <p className="text-sm text-slate-500">
            Servicios que el doctor derivó en la consulta de {fmtDate(apt.date)} {apt.startTime}
          </p>
        </div>

        {!data && !error && (
          <div className="py-10 flex justify-center">
            <div className="animate-spin rounded-full h-8 w-8 border-b-2 border-emerald-600" />
          </div>
        )}

        {error && (
          <p className="text-sm text-red-600 bg-red-50 border border-red-200 rounded-lg px-3 py-2">
            {error}
          </p>
        )}

        {data && data.derivaciones.length === 0 && (
          <p className="text-sm text-slate-500 bg-slate-50 border border-slate-200 rounded-lg px-3 py-3">
            El doctor no dejó derivaciones con servicio en esta consulta.
          </p>
        )}

        {data && data.derivaciones.map((d, i) => (
          <div
            key={String(d.serviceItem) || i}
            className={`rounded-xl border px-3 py-2.5 ${d.agendada ? 'bg-emerald-50 border-emerald-200' : 'bg-white border-slate-200'}`}
          >
            <div className="flex items-start justify-between gap-2">
              <div className="min-w-0">
                {/* Sin cantidad: una derivación es un servicio al que se manda
                    al paciente, no unidades (oct-2026). */}
                <p className="text-sm font-semibold text-slate-800 m-0 break-words">{d.name}</p>
                {d.instructions && (
                  <p className="text-xs text-slate-500 mt-0.5 whitespace-pre-wrap m-0">{d.instructions}</p>
                )}
              </div>
              {d.agendada ? (
                <span className="shrink-0 inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-bold uppercase bg-emerald-100 text-emerald-700">
                  <HiOutlineCheck className="w-3.5 h-3.5" /> Ya agendada
                </span>
              ) : (
                <button
                  type="button"
                  onClick={() => onAgendar(d)}
                  className="shrink-0 inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold bg-indigo-600 text-white hover:bg-indigo-700 cursor-pointer border-none"
                >
                  <HiOutlineArrowRightCircle className="w-4 h-4" />
                  Agendar cita
                </button>
              )}
            </div>
          </div>
        ))}

        <div className="flex justify-end pt-1">
          <button
            type="button"
            onClick={onClose}
            className="px-4 py-2 rounded-lg border border-slate-200 bg-white text-sm text-slate-600 cursor-pointer"
          >
            Cerrar
          </button>
        </div>
      </div>
    </Modal>
  );
}

/**
 * MODAL DE ACCIONES DE ENFERMERÍA.
 *
 * Enfermería trabaja desde el móvil y los botones pequeños de la fila no le
 * servían: se los perdían (el tap caía en la card y no pasaba nada) y en iOS el
 * click a veces no llegaba. Ahora la card entera abre ESTE modal, con las
 * acciones grandes y una línea que explica qué hace cada una — porque «Terminar»
 * no dice que deja registrado lo que se aplicó.
 */
function NurseActionModal({ appointment, working = false, onClose, onAtender, onTerminar, onTerminarTodos, onContinuar }) {
  const apt = appointment;
  const conTurnos = (apt.turns || []).length > 0;
  const miId = String(apt.miId || '');
  const idDe = (v) => String(v?._id || v || '');
  /**
   * MISMAS REGLAS que la agenda (ver el bloque de flags de la fila): el turno
   * libre o nombrado a una sin reclamar se ATIENDE; el ya reclamado se TERMINA.
   * Con los nombres de recepción esto importa: el turno nombrado a otra persona
   * no ofrece nada, ni aunque la pantalla traiga la cita vieja.
   *
   * EL PASO DE ENFERMERÍA ES COMPARTIDO (sep-2026): varios nombrados atienden
   * al mismo paciente, pero SOLO cuando ya le toca a enfermería (la cola
   * manda: si el paciente sigue con el doctor, nada aparece).
   */
  const vigenteEnfermeria = conTurnos && apt.currentTurnKind === 'enfermeria';
  const miTurnoPendiente = vigenteEnfermeria
    ? (apt.turns || []).find(
        (t) => t.kind === 'enfermeria' && t.status === 'pendiente' && t.order === turnoVigente(apt)?.order && idDe(t.user) === miId
      )
    : null;
  const esMio = vigenteEnfermeria && idDe(apt.currentTurnUser) === miId;
  const libre = vigenteEnfermeria && !apt.currentTurnUser;
  const puedeAtender = !apt.serumStatus && (conTurnos
    ? (miTurnoPendiente && !miTurnoPendiente.startedAt) || libre
    : !apt.attendedByNurse);
  const puedeTerminar = !apt.serumStatus && (conTurnos
    ? ((esMio && !miTurnoPendiente) || (miTurnoPendiente && !!miTurnoPendiente.startedAt))
    : idDe(apt.attendedByNurse) === miId);
  /**
   * TERMINAR LA ATENCIÓN (sep-2026): con el paso COMPARTIDO, otro pendiente de
   * enfermería puede quedar — y no puede ser obligatorio que esa persona
   * pulse "Terminar". Quien cierra SU parte puede cerrar la atención entera.
   */
  const hayOtrosPendientes = conTurnos && (apt.turns || []).some(
    (t) => t.kind === 'enfermeria' && t.status === 'pendiente' && t.order === turnoVigente(apt)?.order && idDe(t.user) !== miId
  );
  const nombre = `${apt.patient?.firstName || ''} ${apt.patient?.lastName || ''}`.trim() || 'el paciente';
  const servicio = apt.serviceName || (apt.turns || []).map((t) => t.serviceName).filter(Boolean)[0] || '';

  return (
    <Modal isOpen onClose={onClose} title="Atención de enfermería" size="sm">
      <div className="space-y-4">
        <div>
          <p className="text-base font-semibold text-slate-800">{nombre}</p>
          {servicio && <p className="text-sm text-slate-500">{servicio}</p>}
          <p className="text-xs text-slate-400 mt-0.5">
            {apt.startTime} · {apt.status === 'asistida' ? 'Paciente en espera' : 'Pendiente'}
          </p>
        </div>

        {puedeAtender && (
          <button
            type="button"
            disabled={working}
            onClick={() => onAtender(apt)}
            className="w-full px-4 py-4 rounded-xl bg-sky-600 text-white text-base font-bold hover:bg-sky-700 active:bg-sky-800 disabled:opacity-60 cursor-pointer border-none text-left"
          >
            <span className="block">Atender</span>
            <span className="block text-xs font-normal text-sky-100 mt-1">
              Marca que te haces cargo de esta cita y abre la receta para ver qué debes aplicar.
            </span>
          </button>
        )}

        {puedeTerminar && onContinuar && (
          <button
            type="button"
            disabled={working}
            onClick={() => onContinuar(apt)}
            className="w-full px-4 py-4 rounded-xl bg-white text-sky-700 text-base font-bold hover:bg-sky-50 active:bg-sky-100 disabled:opacity-60 cursor-pointer border border-sky-300 text-left"
          >
            <span className="block">Volver a la atención</span>
            <span className="block text-xs font-normal text-sky-600 mt-1">
              Abre de nuevo la receta y los seguimientos para ver o seguir anotando lo que aplicaste.
            </span>
          </button>
        )}

        {puedeTerminar && (
          <button
            type="button"
            disabled={working}
            onClick={() => onTerminar(apt)}
            className="w-full px-4 py-4 rounded-xl bg-emerald-600 text-white text-base font-bold hover:bg-emerald-700 active:bg-emerald-800 disabled:opacity-60 cursor-pointer border-none text-left"
          >
            <span className="block">Terminar</span>
            <span className="block text-xs font-normal text-emerald-100 mt-1">
              Cierra tu parte y deja registrado en la ficha del paciente lo que aplicaste.
            </span>
          </button>
        )}

        {puedeTerminar && hayOtrosPendientes && onTerminarTodos && (
          <button
            type="button"
            disabled={working}
            onClick={() => onTerminarTodos(apt)}
            className="w-full px-4 py-4 rounded-xl bg-slate-800 text-white text-base font-bold hover:bg-slate-900 disabled:opacity-60 cursor-pointer border-none text-left"
          >
            <span className="block">Terminar la atención completa</span>
            <span className="block text-xs font-normal text-slate-300 mt-1">
              Cierra tu parte Y las partes de enfermería que quedan pendientes — la cita pasa a completada.
              Úsalo si tu compañera no va a poder cerrar la suya.
            </span>
          </button>
        )}

        {!puedeAtender && !puedeTerminar && (
          <p className="text-sm text-slate-500">
            No hay acciones pendientes para ti en esta cita.
          </p>
        )}

        <button
          type="button"
          onClick={onClose}
          className="w-full px-4 py-2.5 rounded-xl text-sm font-semibold text-slate-600 bg-slate-100 hover:bg-slate-200 cursor-pointer border-none"
        >
          Cerrar
        </button>
      </div>
    </Modal>
  );
}
