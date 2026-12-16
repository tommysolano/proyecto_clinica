const router = require('express').Router();
const { auth, requireClinic, requireRole } = require('../middleware/auth');
const c = require('../controllers/creditDebitNoteController');

router.use(auth, requireClinic);
router.use(require('../middleware/accountingScope')({ reads: true }));
router.get('/', requireRole('admin', 'contabilidad'), c.list);
// Nota de crédito a un cliente desde su factura (dic-2026). Antes de «/:id».
router.get('/facturas', requireRole('admin', 'contabilidad'), c.buscarFacturas);
router.get('/facturas/:invoiceId', requireRole('admin', 'contabilidad'), c.datosDeFactura);
router.post('/facturas/:invoiceId', requireRole('admin', 'contabilidad'), c.crearDesdeFactura);
router.get('/:id', requireRole('admin', 'contabilidad'), c.get);
router.get('/:id/pdf', requireRole('admin', 'contabilidad'), c.pdf);
router.post('/', requireRole('admin', 'contabilidad'), c.create);
router.post('/:id/emit', requireRole('admin', 'contabilidad'), c.emit);
router.post('/:id/void', requireRole('admin', 'contabilidad'), c.void);

module.exports = router;
