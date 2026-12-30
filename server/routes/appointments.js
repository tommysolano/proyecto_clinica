const router = require('express').Router();
const {
  getAppointments,
  searchDoctorAppointments,
  getCalendarSummary,
  getAppointment,
  createAppointment,
  exportAppointments,
  createWalkIn,
  updateAppointment,
  clearFirstVisit,
  deleteAppointment,
  getTodayAppointments,
  getAppointmentPdf,
  startConsultation,
  endConsultation,
  getStats,
  markAttended,
  updateServiceAndValue,
  setSerumStatus,
  markNoShow,
  markConfirmed,
  assignDoctor,
  nurseClaim,
  nurseComplete,
  appointmentsByService,
  marcarHidroterapia,
  getDerivacionesDeCita,
  getSuerosDeOtrasCitas,
  updateCobroItems,
} = require('../controllers/appointmentController');
const { auth, requireClinic, requireRole, requireSuperAdmin } = require('../middleware/auth');

router.use(auth, requireClinic);

router.get('/application-warehouse', requireRole('admin', 'cajero', 'call_center', 'marketing'), async (req, res) => {
  try {
    res.json(await require('../services/applicationWarehouse').cashierWarehouse(req) || { warehouse: null });
  } catch (e) { res.status(e.status || 500).json({ message: e.message }); }
});

router.get('/today', requireRole('admin', 'cajero', 'doctor', 'call_center', 'enfermero', 'marketing'), getTodayAppointments);
router.get('/stats', requireRole('admin', 'cajero', 'doctor', 'call_center', 'enfermero', 'marketing'), getStats);
/**
 * ANALÍTICAS: citas agendadas por servicio. Va por delante del `/:id` de abajo
 * (y con dos segmentos, así ni siquiera llega a rozarlo): administra y marketing
 * leen el informe, que es el mismo alcance con el que ven la agenda.
 */
router.get('/analytics/by-service', requireRole('admin', 'marketing'), appointmentsByService);
router.get('/', requireRole('admin', 'cajero', 'doctor', 'call_center', 'enfermero', 'marketing'), getAppointments);
router.get('/doctor-search', requireRole('doctor'), searchDoctorAppointments);
/**
 * RESUMEN DEL CALENDARIO: por día, solo total y contadores por estado. Va
 * ANTES de `/:id` para que no lo capture esa ruta (un id de ObjectId no puede
 * ser 'calendar-summary', pero Express igualmente se lo llevaría por orden).
 * Mismos roles que la lista: quien la ve puede contarla.
 */
router.get('/calendar-summary', requireRole('admin', 'cajero', 'doctor', 'call_center', 'enfermero', 'marketing'), getCalendarSummary);
/**
 * DERIVACIONES PENDIENTES DEL PACIENTE (nov-2026): al crear una cita nueva, quien agenda
 * escoge una de las derivaciones del doctor que aún no tienen cita, sin buscar la cita vieja.
 * Mismos roles que crean citas. Va ANTES de '/:id'.
 */
router.get(
  '/derivaciones-pendientes',
  requireRole('admin', 'cajero', 'call_center', 'marketing', 'odontologia', 'odontologia_neurofocal'),
  async (req, res) => {
    try {
      const { derivacionesPendientes } = require('../services/pendientesDelPaciente');
      res.json(await derivacionesPendientes(req.query.patient));
    } catch (e) { res.status(500).json({ message: e.message }); }
  }
);
/**
 * A quién proponer en «Agendada por»: el call center que consiguió a este paciente nuevo
 * (ver utils/appointmentBooker). Los mismos roles que ven ese campo. Va ANTES de '/:id'.
 */
router.get('/agendado-por-sugerido', requireRole('admin', 'cajero', 'call_center', 'marketing'), async (req, res) => {
  try {
    const { isValidObjectId } = require('mongoose');
    const ids = String(req.query.patients || '').split(',').filter((id) => isValidObjectId(id)).slice(0, 20);
    const { primerCallCenterDe } = require('../utils/appointmentBooker');
    res.json({ user: await primerCallCenterDe(ids) });
  } catch (e) { res.status(500).json({ message: e.message }); }
});
router.get('/:id', requireRole('admin', 'cajero', 'doctor', 'call_center', 'enfermero', 'marketing'), getAppointment);
router.get(
  '/:id/pdf',
  requireRole('admin', 'cajero', 'doctor', 'call_center', 'enfermero'),
  getAppointmentPdf
);
/**
 * EL EXCEL DE LA AGENDA. Va por POST porque lleva los ids de las citas que la
 * pantalla está enseñando (un mes son cientos y no caben en una URL), y así el
 * archivo dice EXACTAMENTE lo que el usuario tiene delante: la agenda filtra en
 * el navegador y rehacer aquí ese filtrado se desincroniza a la primera.
 *
 * SOLO EL SUPER USUARIO (sep-2026, a petición de la clínica). Antes entraban
 * administración y mostrador; ahora el conteo de la agenda —cuántas citas hubo
 * en cada estado— es información de gerencia y el archivo sale de la clínica
 * por WhatsApp. El botón tampoco se pinta para nadie más (Appointments.jsx).
 */
router.post('/export.xlsx', requireSuperAdmin, exportAppointments);

/**
 * ODONTOLOGÍA AGENDA (sep-2026, a petición del usuario).
 *
 * Va ENUMERADA, no por 'doctor': ese se expande a TODAS las especialidades
 * (ver constants/roles.js) y agendar no se le abre a quien no lo ha pedido.
 *
 * El motivo es el de su consulta: el paciente sale del sillón con el control a
 * quince días y quien lo sabe es quien acaba de atenderlo. Hasta ahora tenía que
 * bajar al mostrador a que se lo agendaran — y desde «Clientes», al registrar un
 * paciente y marcar «agendar cita», se llevaba un 403 con el paciente ya creado.
 *
 * MARKETING AGENDA DESDE LA AGENDA (sep-2026): ya editaba y borraba citas, pero
 * la CREACIÓN era de mostrador y le obligaba a pedirle a otro que la escribiera
 * — el mismo motivo por el que se le abrió editar (líneas abajo).
 *
 * Lo que NO se le abre a odontología es editar la cita después (`PUT /:id`):
 * eso sigue siendo de mostrador, por lo mismo que se le quitó al doctor en su
 * día — el formulario entero incluye fecha, hora, paciente y precio de una
 * visita que suele ser suya.
 */
router.post('/', requireRole('admin', 'cajero', 'call_center', 'marketing', 'odontologia', 'odontologia_neurofocal'), createAppointment);
// ATENCIÓN INMEDIATA: crea la cita ya asignada a quien la pide. 'doctor' expande
// a las especialidades — nace para óptica, donde el paciente entra sin cita y lo
// registra el propio optómetra.
router.post('/walk-in', requireRole('admin', 'doctor'), createWalkIn);
/**
 * EDITAR LA CITA es de mostrador: fecha, hora, servicio, paciente, precio.
 *
 * 'doctor' y 'enfermero' estaban aquí de cuando esta ruta era también por donde
 * se atendía; hoy la consulta va por `/start` y `/end` y lo que se escribe va a
 * la ficha clínica. Lo único que les quedaba abierto era el formulario de la
 * cita, que no es trabajo clínico. El controlador aplica la misma regla.
 *
 * MARKETING se sumó (sep-2026): agenda y cierra citas desde el chat del CRM —
 * donde es supervisor de la bandeja— y también las elimina; si no puede
 * editarlas, no puede corregir lo que él mismo agendó. El controlador repite
 * la regla.
 */
router.put('/:id', requireRole('admin', 'cajero', 'call_center', 'marketing'), updateAppointment);
/**
 * CORREGIR «PACIENTE NUEVO»: esta marca alimenta reportes y comisiones, por lo
 * que no se abre dentro de la edición normal de la cita. Administración y
 * marketing pueden quitarla cuando se marcó por error; nadie puede volver a
 * ponerla manualmente.
 */
router.patch('/:id/clear-first-visit', requireRole('admin', 'marketing'), clearFirstVisit);
router.post('/:id/start', requireRole('admin', 'doctor'), startConsultation);
router.post('/:id/end', requireRole('admin', 'doctor'), endConsultation);
router.post('/:id/confirm', requireRole('admin', 'cajero', 'marketing', 'call_center'), markConfirmed);
router.post('/:id/attended', requireRole('admin', 'cajero', 'marketing'), markAttended);
// Servicio y valor de la cita: SOLO mostrador (admin/cajero), y a diferencia del
// PUT general vale también con la cita ya completada. Es lo único que se puede
// corregir después de atender; quién atendió, nunca.
router.patch('/:id/service-value', requireRole('admin', 'cajero'), updateServiceAndValue);
/**
 * EL SUERO QUE ENFERMERÍA APLICARÁ, decidido por mostrador (sep-2026).
 *
 * 'aplazado' marca que el paciente decidió no aplicarse el suero en esa visita:
 * la cita queda en la agenda general con su indicativo «Suero pendiente» y no
 * sale a la bandeja de enfermería hasta que se le asigne uno. Solo mostrador
 * tiene la palabra: es quien recibe al paciente y a quien va a cobrar.
 */
router.patch('/:id/serum-status', requireRole('admin', 'cajero'), setSerumStatus);
/**
 * HIDROTERAPIA (sep-2026): mostrador la marca al asignar y la enfermera da fe
 * de si la realizó, igual que un suero pero sin inventario.
 */
router.post('/:id/hidroterapia', requireRole('admin', 'cajero', 'enfermero'), marcarHidroterapia);
/**
 * LAS DERIVACIONES DEL DOCTOR (sep-2026): para mostrador, que las ve con
 * checks y desde aquí agenda la cita con el servicio derivado.
 */
router.get('/:id/derivaciones', requireRole('admin', 'cajero'), getDerivacionesDeCita);
/**
 * EL COBRO (sep-2026): los items recetados que el paciente va a comprar (con
 * sus checks), lo que se cobra por ellos y quién registró el cobro.
 */
router.patch('/:id/cobro-items', requireRole('admin', 'cajero'), updateCobroItems);
/**
 * ODONTOLOGÍA ATENDE DIRECTO (sep-2026): se suma a la cola de recepción.
 * El controlador solo le acepta la cita asignada a SÍ MISMO — no puede
 * repartir la atención de los demás. Ver `assignDoctor`.
 */
router.get('/:id/sueros-de-otras-citas', requireRole('admin', 'cajero', 'enfermero', 'odontologia', 'odontologia_neurofocal'), getSuerosDeOtrasCitas);
router.post('/:id/assign-doctor', requireRole('admin', 'cajero', 'enfermero', 'odontologia', 'odontologia_neurofocal'), assignDoctor);
router.post('/:id/no-show', requireRole('admin', 'cajero', 'marketing', 'call_center'), markNoShow);
router.post('/:id/nurse-claim', requireRole('admin', 'enfermero'), nurseClaim);
router.post('/:id/nurse-complete', requireRole('admin', 'enfermero'), nurseComplete);
/**
 * ELIMINAR UNA CITA: ADMINISTRACIÓN Y MARKETING (sep-2026, a petición de los
 * usuarios).
 *
 * Se le quitó a mostrador y al call center, que la tenían. El motivo es que
 * eliminar dejó de ser reversible: antes la cita se quedaba en 'cancelada' y
 * cualquier error se veía y se arreglaba; ahora se borra de verdad y no hay
 * dónde ir a buscarla. Quien agenda todo el día tiene el reagendamiento y los
 * estados para lo suyo; borrar es una decisión de quien responde por la agenda.
 *
 * El controlador repite la regla: la ruta protege la pantalla, no a la API.
 */
router.delete('/:id', requireRole('admin', 'marketing'), deleteAppointment);

module.exports = router;
