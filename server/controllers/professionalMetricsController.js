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
    ], rows: p.items.map((r) => ({ ...r, invoiceNumber: r.invoiceNumber || 'Sin factura emitida', dateText: date(r.date), recipeDateText: r.recipeDate ? date(r.recipeDate) : 'Sin receta vinculada' })),
    notes: ['Ventas completadas del período. Se excluyen servicios, anulaciones y compras sin prescriptor identificable.', 'Se usa la receta vinculada. Si el producto no está en esa receta, o el cobro no eligió receta, cuenta el doctor anotado en «Recomendado por» al cobrar (enfermería, caja o call center no cuentan). Para compras antiguas sin enlace ni doctor recomendado, se exige un único prescriptor del producto en los 60 días anteriores.', `${p.summary.recommendedUnits} unidades identificadas por «Recomendado por».`, `${p.summary.unattributedUnits} unidades sin atribuir; de ellas ${p.summary.ambiguousUnits} con prescriptores ambiguos.`] });
    const rankingColumns = [{ header: 'Nombre', key: 'name', width: 45 }, { header: 'Unidades compradas', key: 'quantity', number: true }, { header: 'Importe vendido', key: 'total', money: true }, { header: 'Ventas', key: 'invoices', number: true }, { header: 'Pacientes', key: 'patients', number: true }];
    XL.addSheet(wb, { title: 'Ranking productos por doctor', meta: productMeta, autoTotals: false,
      columns: [rankingColumns[0],
        { header: 'Pacientes atendidos', key: 'attendedPatients', number: true }, { header: 'De ellos, compraron', key: 'attendedBuyers', number: true },
        ...rankingColumns.filter((c) => !['name', 'patients'].includes(c.key)),
        { header: 'Sueros aplicados', key: 'serumApplications', number: true },
        { header: 'Servicios realizados', key: 'performedServices', number: true }], rows: p.byDoctor,
      notes: ['Pacientes atendidos: personas únicas con atención completada en las fechas y sucursales consultadas. De ellos, compraron: pacientes de ese grupo con compras de recetas del profesional en el mismo período; incluye compras parciales.', 'Sueros aplicados: dosis, no personas. Un paciente puede recibir varios servicios. Las unidades, importes y ventas incluyen todas las compras del período, también las de pacientes atendidos antes.', 'El filtro de producto afecta compras y sueros aplicados, y conserva la base de pacientes atendidos.'] });
    XL.addSheet(wb, { title: 'Resumen por producto', meta: productMeta, autoTotals: false, columns: rankingColumns, rows: p.byProduct });
    XL.addSheet(wb, { title: 'Compras por día', meta: productMeta, autoTotals: false, columns: rankingColumns, rows: p.trend });
    XL.addSheet(wb, { title: 'Sueros aplicados', meta, autoTotals: false, columns: [
      { header: 'Profesional prescriptor', key: 'professional', width: 32 }, { header: 'Suero', key: 'product', width: 40 },
      { header: 'Fecha de aplicación', key: 'dateText', width: 20 }, { header: 'Fecha de receta', key: 'recipeDateText', width: 20 },
      { header: 'Paciente', key: 'patient', width: 32 }, { header: 'Sucursal', key: 'clinic', width: 25 },
      { header: 'Aplicado por', key: 'appliedBy', width: 32 }, { header: 'Dosis aplicadas', key: 'quantity', number: true },
    ], rows: p.serums.items.map((r) => ({ ...r, dateText: date(r.date), recipeDateText: date(r.recipeDate) })),
    notes: ['Una unidad por dosis aplicada, atribuida al autor de la receta y por fecha de aplicación. No se suman ventas ni copias del seguimiento de enfermería. No se incluyen dosis pendientes, no aplicadas o anuladas.', `${p.serums.unscoped} aplicaciones antiguas sin sucursal identificable quedaron fuera del alcance seleccionado.`] });
    XL.addSheet(wb, { title: 'Servicios realizados', meta, autoTotals: false, columns: [
      { header: 'Profesional', key: 'professional', width: 32 }, { header: 'Servicio', key: 'service', width: 40 },
      { header: 'Fecha', key: 'dateText', width: 18 }, { header: 'Hora', key: 'time', width: 12 },
      { header: 'Paciente', key: 'patient', width: 32 }, { header: 'Sucursal', key: 'clinic', width: 25 },
      { header: 'Compartido con', key: 'sharedText', width: 40 }, { header: 'Identificación', key: 'scopeText', width: 40 },
    ], rows: p.services.items.map((r) => ({ ...r, dateText: date(r.date), sharedText: r.sharedWith.join(', '), scopeText: r.legacy ? 'Cita anterior sin detalle por servicio' : 'Responsable por servicio' })),
    notes: [`Total general: ${p.services.count} servicios realizados; cada servicio se cuenta una vez. Un servicio compartido figura para cada profesional que lo realizó.`, 'Solo atenciones realizadas; no se suman ventas, cobros ni servicios sin identificar. El filtro de producto no afecta estos servicios. Los sueros aplicados se muestran por separado y no deben sumarse a estos servicios.'] });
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
