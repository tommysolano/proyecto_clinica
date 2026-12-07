const router = require('express').Router();
const {
  getProducts,
  getProduct,
  createProduct,
  updateProduct,
  deleteProduct,
  previewNextCode,
  getSueroComponentes,
  setProductDisabled,
} = require('../controllers/productController');
const { auth, requireClinic, requireRole } = require('../middleware/auth');

router.use(auth, requireClinic);
router.get('/consistency', requireRole('admin', 'contabilidad'), require('../controllers/inventoryConsistencyController').list);
router.post('/consistency/recalculate', requireRole('admin', 'contabilidad'), require('../utils/permissions').requireCap('inventory.modify'), require('../controllers/inventoryConsistencyController').recalculate);

// Lectura de catálogo: necesaria para múltiples roles (marketing, doctor,
// call_center, enfermero), por ej. para filtros, agenda, tratamientos y
// paneles de marketing. La escritura sigue restringida.
router.get('/', requireRole('admin', 'cajero', 'contabilidad', 'marketing', 'doctor', 'call_center', 'enfermero'), getProducts);
// Debe ir antes de '/:id' para no ser capturada como parámetro.
// Ampollas y moléculas del inventario para armar un suero (receta, asignación de
// enfermería y servicios de agenda).
router.get('/suero-componentes', requireRole('admin', 'cajero', 'contabilidad', 'marketing', 'doctor', 'call_center', 'enfermero'), getSueroComponentes);
router.get('/next-code', requireRole('admin', 'contabilidad'), previewNextCode);
router.get('/:id', requireRole('admin', 'cajero', 'contabilidad', 'marketing', 'doctor', 'call_center', 'enfermero'), getProduct);
router.post('/', requireRole('admin', 'contabilidad'), createProduct);
router.put('/:id', requireRole('admin', 'contabilidad'), updateProduct);
// Inhabilitar / habilitar (no aparece al agendar ni al vender). Super admin pasa siempre.
router.patch('/:id/disabled', requireRole('admin', 'contabilidad'), setProductDisabled);
router.delete('/:id', requireRole('admin'), deleteProduct);

module.exports = router;
