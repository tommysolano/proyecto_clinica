const router = require('express').Router();
const { getSales, getSale, getSaleDetail, createSale, cancelSale, collectSale, previewDiscounts } = require('../controllers/saleController');
const { auth, requireClinic, requireRole } = require('../middleware/auth');

router.use(auth, requireClinic);
router.use(require('../middleware/accountingScope')({ reads: true }));

// Listado de ventas: admin y contabilidad ven todo; el cajero (29-10-2026) solo lo que él
// registró, cobró o facturó (utils/soloDelCajero).
router.get('/', requireRole('admin', 'contabilidad', 'cajero'), getSales);
router.post('/discount-preview', requireRole('admin', 'contabilidad', 'cajero'), previewDiscounts);
// RECETAS DEL PACIENTE AÚN NO COBRADAS (nov-2026): en el cobro se cargan con un clic. Va antes de '/:id'.
router.get('/recetas-pendientes', requireRole('admin', 'contabilidad', 'cajero'), async (req, res) => {
  try {
    const { recetasPendientes } = require('../services/pendientesDelPaciente');
    res.json(await recetasPendientes(req.query.patient));
  } catch (e) { res.status(500).json({ message: e.message }); }
});
router.get('/billable-appointments', requireRole('admin', 'contabilidad', 'cajero'), require('../services/saleAppointmentLinks').listBillableAppointments);
router.get('/:id/detalle', requireRole('admin', 'contabilidad', 'cajero'), getSaleDetail);
router.get('/:id', requireRole('admin', 'contabilidad', 'cajero'), getSale);
router.post('/', requireRole('admin', 'cajero', 'contabilidad'), createSale);
router.post('/:id/collect', requireRole('admin', 'contabilidad', 'cajero'), collectSale);
// Los asientos originales son inmutables. El medio de cobro se corrige desde
// cash-closings/:id/sales/:saleId/payment-method mediante una reclasificación.
router.put('/:id/cancel', requireRole('admin', 'contabilidad'), cancelSale);

module.exports = router;
