const router = require('express').Router();
const {
  getPatients,
  getPatient,
  createPatient,
  updatePatient,
  deletePatient,
  searchReferralCandidates,
  getPatientPurchases,
  getSaldoAFavor,
  getPatientInvoices,
  getPatientPrepaid,
  getPatientItems,
  applyPatientItem,
  transferPatientItem,
  transferPrepaid,
  bulkTag,
  mergePatient,
} = require('../controllers/patientController');
const patientImport = require('../controllers/patientImportController');
const scanReview = require('../controllers/scanReviewController');
const observations = require('../controllers/patientObservationController');
const { auth, requireClinic, requireRole } = require('../middleware/auth');

router.use(auth, requireClinic);

// Etiquetado masivo para segmentación de marketing.
router.post('/bulk-tag', requireRole('admin', 'marketing'), bulkTag);

// La fusión mueve historia clínica, documentos y referencias de todo el sistema.
// Va antes de '/:id'. Administración y marketing (sep-2026): marketing es quien
// da de alta a los contactos de campaña y quien encuentra sus duplicados.
router.post('/:id/merge', requireRole('admin', 'marketing'), mergePatient);

// Carga masiva por Excel: datos generales + ficha clínica + seguimientos.
// Va antes de '/:id' para que "import-template" no se lea como un id.
router.get('/import-template', requireRole('admin'), patientImport.downloadTemplate);
router.post('/import', requireRole('admin'), patientImport.uploadMiddleware, patientImport.importPatients);

// Revisión de las fichas físicas escaneadas que se importaron con datos dudosos.
// Va antes de '/:id' para que "scan-review" no se lea como un id de paciente.
router.get('/scan-review', requireRole('admin', 'cajero', 'call_center'), scanReview.listScanImports);
router.get('/scan-review/count', requireRole('admin', 'cajero', 'call_center'), scanReview.countPendingScanImports);
router.patch('/:id/scan-review', requireRole('admin', 'cajero', 'call_center'), scanReview.saveScanReview);

// Buscador de referidores (pacientes + personal) — usado al crear un paciente.
router.get('/referral-options', requireRole('admin', 'cajero', 'call_center', 'marketing'), searchReferralCandidates);
router.get('/balances', requireRole('admin', 'contabilidad', 'cajero'), require('../controllers/patientBalancesController').list);
router.get('/application-charges', requireRole('admin', 'contabilidad', 'cajero'), require('../services/applicationBilling').list);
router.get('/:id/application-charges', requireRole('admin', 'contabilidad', 'cajero'), require('../services/applicationBilling').list);
router.get('/balances/warehouses', requireRole('admin', 'contabilidad', 'cajero', 'enfermero'), require('../controllers/patientBalancesController').warehouses);

// Nota: la consulta de cédula/RUC al SRI vive en /api/lookup/tax-id/:id
// (endpoint genérico, reutilizado por todos los formularios del sistema).

// Cajeros, admins, doctores, call_center, enfermero y marketing ven pacientes.
// contabilidad: solo el listado (lo usa el buscador de paciente en "Nueva venta").
router.get('/', requireRole('admin', 'cajero', 'doctor', 'call_center', 'enfermero', 'marketing', 'contabilidad'), getPatients);
router.get('/:id', requireRole('admin', 'cajero', 'doctor', 'call_center', 'enfermero', 'marketing'), getPatient);
// Compras y aplicaciones del paciente (bloque dentro de Seguimientos). Es
// información ECONÓMICA —qué compró, cuánto pagó—: solo administración y
// contabilidad. Quien atiende ve el avance del tratamiento en la propia ficha.
router.get('/:id/purchases', requireRole('admin', 'contabilidad'), getPatientPurchases);
// Saldo a favor del paciente (anticipos): lo ve quien cobra y contabilidad.
router.get('/:id/saldo-a-favor', requireRole('admin', 'cajero', 'contabilidad', 'call_center', 'marketing'), getSaldoAFavor);
router.post('/:id/appointment-advances/:appointmentId/confirm', requireRole('admin', 'cajero', 'contabilidad', 'call_center', 'marketing'), async (req, res) => {
  try {
    const advances = require('../services/appointmentAdvances');
    const pending = await advances.pending(req.clinicId, req.params.id);
    if (!pending.some((a) => String(a._id) === req.params.appointmentId)) return res.status(409).json({ message: 'El anticipo ya fue incorporado o la cita requiere revisar sus cobros.' });
    if (!['efectivo', 'transferencia', 'tarjeta_credito', 'tarjeta_debito'].includes(req.body.advanceMethod)) return res.status(400).json({ message: 'Selecciona la forma de pago verificada.' });
    const apt = await require('../models/Appointment').findOne({ _id: req.params.appointmentId, patient: req.params.id });
    if (!apt || !require('../utils/clinicScope').alcanzaSucursal(req, apt.clinic)) return res.status(403).json({ message: 'No tienes acceso a la sucursal de la cita' });
    apt.advanceMethod = req.body.advanceMethod;
    const saved = await advances.saveAppointment(apt, req, { confirmLegacy: true });
    res.json({ appointment: saved._id, payment: saved.advancePaymentRef });
  } catch (e) { res.status(e.status || 500).json({ message: e.message }); }
});
// Facturas y sesiones prepagadas del paciente en toda la empresa (pestaña Facturas).
router.get('/:id/facturas', requireRole('admin', 'cajero', 'contabilidad'), getPatientInvoices);
router.get('/:id/prepaid', requireRole('admin', 'cajero', 'contabilidad'), getPatientPrepaid);
// Lo que compró y dejó en la clínica (o se llevó) para aplicárselo: lo ven quien cobra y
// enfermería, que es quien se lo pone. Aplicarlo sin cobro lo saca del inventario.
router.get('/:id/items', requireRole('admin', 'cajero', 'contabilidad', 'enfermero'), getPatientItems);
router.post('/:id/items/:itemId/aplicar', requireRole('admin', 'enfermero'), applyPatientItem);
router.post('/:id/items/:itemId/entregar', requireRole('admin', 'cajero'), applyPatientItem);
// Ceder a otro paciente (nov-2026): es plata del paciente, lo hace caja o administración.
router.post('/:id/items/:itemId/ceder', requireRole('admin', 'cajero'), transferPatientItem);
router.post('/:id/prepaid/:packageId/ceder', requireRole('admin', 'cajero'), transferPrepaid);
// Crear / editar: incluye doctor (con restricción de campos sensibles en el controller)
// 'doctor' EXPANDE a las especialidades (óptica incluida): en óptica el paciente
// llega sin cita previa y quien lo registra es el propio optómetra.
//
// MARKETING TAMBIÉN REGISTRA Y CORRIGE (sep-2026). Ya entraba a la ficha y al
// listado, pero solo de lectura: el contacto de una campaña que pedía hora
// acababa dictado por chat a un cajero para que lo diera de alta. No abre
// ningún dato nuevo —marketing no tiene NINGUNA capacidad de contacto, así que
// cédula, teléfono, dirección y correo le siguen llegando censurados— y por eso
// mismo tampoco los puede pisar: 'updatePatient' descarta, campo a campo, todo
// lo que el rol no ve (si no, guardar el formulario los habría borrado).
router.post('/', requireRole('admin', 'cajero', 'call_center', 'doctor', 'marketing'), createPatient);
router.put('/:id', requireRole('admin', 'cajero', 'call_center', 'doctor', 'marketing'), updatePatient);
router.delete('/:id', requireRole('admin'), deletePatient);

// ─── Observaciones (bitácora libre del paciente) ────────────────────────────
//
// Las ESCRIBE cualquiera que pueda abrir la ficha; quién puede MODIFICAR cada una
// (su autor, o el admin) lo decide el controlador, no la ruta: depende de la
// observación concreta, no del rol.
const observationRoles = requireRole(
  'admin', 'cajero', 'doctor', 'call_center', 'enfermero', 'marketing'
);
const uploadObservationFiles = observations.handleUploadErrors(observations.uploadMiddleware);

router.get('/:id/observations', observationRoles, observations.validateIds, observations.list);
router.post('/:id/observations', observationRoles, observations.validateIds, uploadObservationFiles, observations.create);
router.put('/:id/observations/:obsId', observationRoles, observations.validateIds, observations.update);
router.delete('/:id/observations/:obsId', observationRoles, observations.validateIds, observations.remove);
router.post(
  '/:id/observations/:obsId/attachments',
  observationRoles,
  observations.validateIds,
  uploadObservationFiles,
  observations.addAttachments
);
router.get(
  '/:id/observations/:obsId/attachments/:attId',
  observationRoles,
  observations.validateIds,
  observations.downloadAttachment
);
router.delete(
  '/:id/observations/:obsId/attachments/:attId',
  observationRoles,
  observations.validateIds,
  observations.deleteAttachment
);

module.exports = router;
