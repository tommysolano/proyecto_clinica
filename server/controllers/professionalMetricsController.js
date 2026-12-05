const metrics = require('../services/professionalMetrics');

const fail = (res, e) => res.status(e.status || 500).json({ message: e.status ? e.message : 'No se pudieron consultar las métricas del profesional' });
exports.options = async (req, res) => {
  try { res.json(await metrics.options(req)); } catch (e) { fail(res, e); }
};
exports.clinics = async (req, res) => {
  try { res.json(await metrics.clinics(req)); } catch (e) { fail(res, e); }
};
exports.activity = async (req, res) => {
  try { res.json(await metrics.activity(req)); } catch (e) { fail(res, e); }
};
exports.excel = async (req, res) => {
  try {
    const d = await metrics.activity(req, { all: true });
    const XL = require('../utils/excelReport');
    const wb = XL.newWorkbook();
    const date = (v) => new Date(v).toLocaleDateString('es-EC', { timeZone: 'America/Guayaquil' });
    const meta = [['Reporte', 'Recetas y recomendaciones por profesional'], ['Período', `${req.query.startDate} a ${req.query.endDate || req.query.startDate}`]];
    XL.addSheet(wb, { title: 'Recetas', meta, autoTotals: false, columns: [
      { header: 'Profesional', key: 'professional', width: 30 }, { header: 'Paciente', key: 'patient', width: 30 },
      { header: 'Fecha de receta', key: 'dateText', width: 18 }, { header: 'Sucursal', key: 'clinicText', width: 28 },
      { header: 'Productos recetados', key: 'products', width: 55 }, { header: 'Estado', key: 'status', width: 26 },
      { header: 'Compra de productos', key: 'coverage', width: 26 }, { header: 'Ventas vinculadas', key: 'salesText', width: 55 },
      { header: 'Identificación de sucursal', key: 'scopeSource', width: 40 },
    ], rows: d.recipes.items.map((r) => ({ ...r, dateText: date(r.date), clinicText: r.clinics.join(', '), products: r.redacted ? 'Detalle de atención reservada' : r.items.map((i) => `${i.name} × ${i.quantity}`).join('; ') || r.legacyText,
      salesText: r.sales.map((v) => `${v.number} (${date(v.date)}): ${v.payment}`).join('; ') })),
    notes: ['Recetas por fecha de emisión; ventas vinculadas hasta la fecha de consulta. Se excluyen ventas anuladas.', 'Sin venta vinculada no demuestra que el paciente no compró: puede haber ventas antiguas sin enlace.', `${d.unscopedRecipes} recetas sin sucursal identificable quedaron fuera del alcance seleccionado.`] });
    XL.addSheet(wb, { title: 'Recomendaciones', meta, autoTotals: false, columns: [
      { header: 'Recomendado por', key: 'professional', width: 30 }, { header: 'Fecha de venta', key: 'dateText', width: 18 },
      { header: 'Venta', key: 'number', width: 18 }, { header: 'Paciente / cliente', key: 'patient', width: 30 },
      { header: 'Sucursal', key: 'clinic', width: 25 }, { header: 'Registrado por', key: 'cashier', width: 28 },
      { header: 'Productos / servicios', key: 'products', width: 55 }, { header: 'Total de venta', key: 'total', money: true },
      { header: 'Saldo', key: 'balance', money: true }, { header: 'Estado de cobro', key: 'payment', width: 22 },
      ...(d.canSeeCommissions ? [{ header: 'Comisión calculada', key: 'commission', money: true }, { header: 'Regla aplicable', key: 'ruleText', width: 22 }] : []),
    ], rows: d.recommendations.items.map((r) => ({ ...r, dateText: date(r.date), products: r.items.map((i) => `${i.name} × ${i.quantity}`).join('; '), ruleText: r.hasRule ? 'Sí' : 'Sin regla aplicable' })) });
    if (d.canSeeCommissions) XL.addSheet(wb, { title: 'Comisiones recomendación', meta, autoTotals: false, columns: [
      { header: 'Profesional', key: 'userName', width: 30 }, { header: 'Fecha', key: 'dateText', width: 16 },
      { header: 'Sucursal', key: 'clinic', width: 25 }, { header: 'Venta', key: 'invoiceNumber', width: 18 },
      { header: 'Servicio / producto', key: 'service', width: 35 }, { header: 'Regla aplicada', key: 'ruleName', width: 35 },
      { header: 'Comisión', key: 'amount', money: true }, { header: 'Contabilización', key: 'posting', width: 24 },
    ], rows: d.commissions.items.map((r) => ({ ...r, dateText: date(r.date) })), notes: ['Contabilizada no significa pagada. El sistema no registra pagos de recomendaciones por venta individual.'] });
    await XL.sendWorkbook(res, wb, 'metricas_profesionales.xlsx');
  } catch (e) { if (res.headersSent) return res.end(); fail(res, e); }
};
