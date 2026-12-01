const router = require('express').Router();
const { auth, requireClinic, requireRole } = require('../middleware/auth');
const c = require('../controllers/subledgerController');

router.use(auth, requireClinic);
router.use(require('../middleware/accountingScope')());
router.get('/', requireRole('admin', 'contabilidad', 'cajero'), c.list);
router.get('/aging', requireRole('admin', 'contabilidad'), c.aging);
router.get('/statement', requireRole('admin', 'contabilidad', 'cajero'), c.statement);
router.get('/cartera', requireRole('admin', 'contabilidad'), c.cartera);
router.get('/estado-cuenta.pdf', requireRole('admin', 'contabilidad'), c.estadoCuentaPdf);
router.get('/export.xlsx', requireRole('admin', 'contabilidad'), c.exportExcel);

module.exports = router;
