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
    const p = d.productSales;
    const productMeta = [...meta, ['Producto filtrado', p.products.find((v) => String(v._id) === req.query.product)?.name || (req.query.product ? 'Producto seleccionado sin compras atribuibles' : 'Todos')], ['Criterio', 'Fecha de compra; unidades realmente vendidas de recetas']];
    XL.addSheet(wb, { title: 'Productos de recetas', meta: productMeta, autoTotals: false, columns: [
      { header: 'Profesional prescriptor', key: 'professional', width: 32 }, { header: 'Producto', key: 'product', width: 45 },
      { header: 'Unidades compradas', key: 'quantity', number: true }, { header: 'Importe vendido', key: 'total', money: true },
      { header: 'Fecha de compra', key: 'dateText', width: 18 }, { header: 'Factura', key: 'invoiceNumber', width: 25 },
      { header: 'Estado SRI', key: 'invoiceStatus', width: 22 }, { header: 'Cobro', key: 'payment', width: 24 },
      { header: 'Paciente', key: 'patient', width: 32 }, { header: 'Sucursal', key: 'clinic', width: 25 },
      { header: 'Fecha de receta', key: 'recipeDateText', width: 18 }, { header: 'Atribución', key: 'source', width: 60 },
    ], rows: p.items.map((r) => ({ ...r, invoiceNumber: r.invoiceNumber || 'Sin factura emitida', dateText: date(r.date), recipeDateText: date(r.recipeDate) })),
    notes: ['Ventas completadas del período. Se excluyen servicios, anulaciones y compras sin prescriptor identificable.', 'Se usa la receta vinculada; para compras antiguas sin enlace, se exige un único prescriptor del producto en los 60 días anteriores.', `${p.summary.unattributedUnits} unidades sin atribuir; de ellas ${p.summary.ambiguousUnits} con prescriptores ambiguos.`] });
    const rankingColumns = [{ header: 'Nombre', key: 'name', width: 45 }, { header: 'Unidades compradas', key: 'quantity', number: true }, { header: 'Importe vendido', key: 'total', money: true }, { header: 'Ventas', key: 'invoices', number: true }, { header: 'Pacientes', key: 'patients', number: true }];
    XL.addSheet(wb, { title: 'Ranking productos por doctor', meta: productMeta, autoTotals: false, columns: rankingColumns, rows: p.byDoctor });
    XL.addSheet(wb, { title: 'Resumen por producto', meta: productMeta, autoTotals: false, columns: rankingColumns, rows: p.byProduct });
    XL.addSheet(wb, { title: 'Compras por día', meta: productMeta, autoTotals: false, columns: rankingColumns, rows: p.trend });
    XL.addSheet(wb, { title: 'Recetas', meta, autoTotals: false, columns: [
      { header: 'Profesional', key: 'professional', width: 30 }, { header: 'Paciente', key: 'patient', width: 30 },
      { header: 'Fecha de receta', key: 'dateText', width: 18 }, { header: 'Sucursal', key: 'clinicText', width: 28 },
      { header: 'Productos recetados', key: 'products', width: 55 }, { header: 'Estado', key: 'status', width: 26 },
      { header: 'Compra de productos', key: 'coverage', width: 26 }, { header: 'Facturas vinculadas', key: 'salesText', width: 55 },
      { header: 'Identificación de sucursal', key: 'scopeSource', width: 40 },
    ], rows: d.recipes.items.map((r) => ({ ...r, dateText: date(r.date), clinicText: r.clinics.join(', '), products: r.redacted ? 'Detalle de atención reservada' : r.items.map((i) => `${i.name} × ${i.quantity}`).join('; ') || r.legacyText,
      salesText: r.sales.map((v) => `${v.number} (${date(v.date)}): ${v.payment}`).join('; ') })),
    notes: ['Recetas por fecha de emisión; ventas vinculadas hasta la fecha de consulta. Se excluyen ventas anuladas.', 'Sin venta vinculada no demuestra que el paciente no compró: puede haber ventas antiguas sin enlace.', `${d.unscopedRecipes} recetas sin sucursal identificable quedaron fuera del alcance seleccionado.`] });
    XL.addSheet(wb, { title: 'Recomendaciones', meta, autoTotals: false, columns: [
      { header: 'Recomendado por', key: 'professional', width: 30 }, { header: 'Fecha de venta', key: 'dateText', width: 18 },
      { header: 'Factura', key: 'number', width: 25 }, { header: 'Paciente / cliente', key: 'patient', width: 30 },
      { header: 'Sucursal', key: 'clinic', width: 25 }, { header: 'Registrado por', key: 'cashier', width: 28 },
      { header: 'Productos / servicios', key: 'products', width: 55 }, { header: 'Total de venta', key: 'total', money: true },
      { header: 'Saldo', key: 'balance', money: true }, { header: 'Estado de cobro', key: 'payment', width: 22 },
      ...(d.canSeeCommissions ? [{ header: 'Comisión calculada', key: 'commission', money: true }, { header: 'Regla aplicable', key: 'ruleText', width: 22 }] : []),
    ], rows: d.recommendations.items.map((r) => ({ ...r, dateText: date(r.date), products: r.items.map((i) => `${i.name} × ${i.quantity}`).join('; '), ruleText: r.hasRule ? 'Sí' : 'Sin regla aplicable' })) });
    if (d.canSeeCommissions) XL.addSheet(wb, { title: 'Comisiones recomendación', meta, autoTotals: false, columns: [
      { header: 'Profesional', key: 'userName', width: 30 }, { header: 'Fecha', key: 'dateText', width: 16 },
      { header: 'Sucursal', key: 'clinic', width: 25 }, { header: 'Factura', key: 'invoiceNumber', width: 25 },
      { header: 'Servicio / producto', key: 'service', width: 35 }, { header: 'Regla aplicada', key: 'ruleName', width: 35 },
      { header: 'Comisión', key: 'amount', money: true }, { header: 'Contabilización', key: 'posting', width: 24 },
    ], rows: d.commissions.items.map((r) => ({ ...r, dateText: date(r.date) })), notes: ['Contabilizada no significa pagada. El sistema no registra pagos de recomendaciones por venta individual.'] });
    await XL.sendWorkbook(res, wb, 'metricas_profesionales.xlsx');
  } catch (e) { if (res.headersSent) return res.end(); fail(res, e); }
};
