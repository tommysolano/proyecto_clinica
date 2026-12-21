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
      { header: 'Profesional', key: 'professional', width: 32 }, { header: 'Producto o servicio', key: 'product', width: 45 }, { header: 'Tipo', key: 'kind', width: 12 },
      { header: 'Unidades vendidas', key: 'quantity', number: true }, { header: 'Importe vendido', key: 'total', money: true },
      { header: 'Fecha de compra', key: 'dateText', width: 18 }, { header: 'Factura', key: 'invoiceNumber', width: 25 },
      { header: 'Estado SRI', key: 'invoiceStatus', width: 22 }, { header: 'Cobro', key: 'payment', width: 24 },
      { header: 'Paciente', key: 'patient', width: 32 }, { header: 'Sucursal', key: 'clinic', width: 25 },
      { header: 'Fecha de receta', key: 'recipeDateText', width: 18 }, { header: 'Atribución', key: 'source', width: 60 },
    ], rows: p.items.map((r) => ({ ...r, invoiceNumber: r.invoiceNumber || 'Sin factura emitida', dateText: date(r.date), recipeDateText: r.recipeDate ? date(r.recipeDate) : 'Sin receta vinculada' })),
    notes: ['Ventas completadas del período. Se excluyen anulaciones y compras sin profesional identificable. Los servicios y los sueros vendidos entran cuando un doctor figura en «Recomendado por».', 'Se usa la receta vinculada. Si el producto no está en esa receta, o el cobro no eligió receta, cuenta el doctor anotado en «Recomendado por» al cobrar (enfermería, caja o call center no cuentan). Para compras antiguas sin enlace ni doctor recomendado, se exige un único prescriptor del producto en los 60 días anteriores.', `${p.summary.recommendedUnits} unidades identificadas por «Recomendado por».`, `${p.summary.unattributedUnits} unidades sin atribuir; de ellas ${p.summary.ambiguousUnits} con prescriptores ambiguos.`] });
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

/**
 * PDF POR DOCTOR (dic-2026): resumen de lo que vendió y atendió, ítem por ítem, en
 * cantidades (sin importes), con los mismos filtros de la página. Sale de la misma
 * función que el ranking: no puede decir otra cifra.
 */
const escapeHtml = (v) => String(v ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
exports.doctorPdf = async (req, res) => {
  try {
    if (!req.query.doctor) return res.status(400).json({ message: 'Elige un profesional' });
    req.query = { ...req.query, vista: 'ranking' };
    const d = await metrics.activity(req);
    const p = d.productSales;
    const doc = p.byDoctor.find((r) => r.id === String(req.query.doctor));
    if (!doc) return res.status(404).json({ message: 'El profesional no tiene datos en este alcance' });
    const Clinic = require('../models/Clinic');
    const sede = req.query.clinic && req.query.clinic !== 'all' ? await Clinic.findById(req.query.clinic).select('name nombreComercial').lean() : null;
    const fecha = (s) => (s ? s.split('-').reverse().join('/') : '');
    const desde = fecha(req.query.startDate);
    const hasta = fecha(req.query.endDate || req.query.startDate);
    const producto = req.query.product ? p.products.find((v) => String(v._id) === req.query.product)?.name || 'Producto seleccionado' : '';
    const tabla = (titulo, cabeza, filas, vacio) => `
  <h2>${titulo}</h2>
  <table>
    <thead><tr>${cabeza.map((c, i) => `<th${i === cabeza.length - 1 ? ' class="num"' : ''}>${c}</th>`).join('')}</tr></thead>
    <tbody>${filas.length ? filas.map((f) => `<tr>${f.map((c, i) => `<td${i === f.length - 1 ? ' class="num"' : ''}>${escapeHtml(c)}</td>`).join('')}</tr>`).join('') : `<tr><td colspan="${cabeza.length}" class="vacio">${vacio}</td></tr>`}</tbody>
  </table>`;
    const html = `<!DOCTYPE html><html lang="es"><head><meta charset="utf-8"><style>
  body { font-family: Arial, Helvetica, sans-serif; color: #1e293b; font-size: 11px; }
  h1 { font-size: 18px; margin: 0 0 4px; color: #047857; }
  h2 { font-size: 13px; margin: 18px 0 6px; color: #0f172a; border-bottom: 1px solid #cbd5e1; padding-bottom: 3px; }
  .meta { color: #475569; margin: 2px 0; }
  table { width: 100%; border-collapse: collapse; }
  th { text-align: left; background: #f1f5f9; color: #475569; font-size: 10px; text-transform: uppercase; padding: 5px 6px; }
  td { padding: 5px 6px; border-bottom: 1px solid #e2e8f0; }
  .num { text-align: right; white-space: nowrap; }
  .vacio { text-align: center; color: #94a3b8; padding: 10px; }
  .resumen td { width: 33%; border: 1px solid #e2e8f0; padding: 8px; }
  .resumen b { display: block; font-size: 16px; color: #0f172a; margin-top: 2px; }
  .footer { margin-top: 24px; color: #94a3b8; font-size: 9px; text-align: center; }
</style></head><body>
  <h1>Resumen de ventas y atenciones</h1>
  <p class="meta"><b>Profesional:</b> ${escapeHtml(doc.name)}</p>
  <p class="meta"><b>Período:</b> ${escapeHtml(desde)} – ${escapeHtml(hasta)} · <b>Sucursal:</b> ${escapeHtml(sede ? sede.nombreComercial || sede.name : 'Todas')}${producto ? ` · <b>Producto:</b> ${escapeHtml(producto)}` : ''}</p>
  <table class="resumen" style="margin-top:12px"><tr>
    <td>Pacientes atendidos<b>${doc.attendedPatients}</b></td><td>De ellos, compraron<b>${doc.attendedBuyers}</b></td><td>Unidades vendidas<b>${doc.quantity}</b></td>
  </tr><tr>
    <td>Ventas (cobros)<b>${doc.invoices}</b></td><td>Sueros aplicados<b>${doc.serumApplications}</b></td><td>Servicios realizados<b>${doc.performedServices}</b></td>
  </tr></table>
  ${tabla('Ítems vendidos', ['Ítem', 'Tipo', 'Cantidad'], doc.items.map((i) => [i.name, i.kind, i.quantity]), 'Sin ventas en el período.')}
  ${tabla('Sueros aplicados', ['Suero', 'Dosis'], doc.serumsDetail.map((i) => [i.name, i.quantity]), 'Sin sueros aplicados en el período.')}
  ${tabla('Servicios realizados', ['Servicio', 'Veces'], doc.servicesDetail.map((i) => [i.name, i.quantity]), 'Sin servicios realizados en el período.')}
  <div class="footer">Generado el ${new Date().toLocaleString('es-EC', { timeZone: 'America/Guayaquil' })} · Sistema de gestión clínica</div>
</body></html>`;
    const puppeteer = require('puppeteer');
    const browser = await puppeteer.launch({ headless: 'new', args: ['--no-sandbox', '--disable-setuid-sandbox'] });
    let pdf;
    try {
      const page = await browser.newPage();
      await page.setContent(html, { waitUntil: 'networkidle0' });
      pdf = await page.pdf({ format: 'A4', margin: { top: '15mm', bottom: '15mm', left: '12mm', right: '12mm' } });
    } finally {
      await browser.close();
    }
    const slug = doc.name.toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '') || 'profesional';
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="ventas_${slug}_${req.query.startDate}_${req.query.endDate || req.query.startDate}.pdf"`);
    res.end(pdf);
  } catch (e) {
    if (!e.status) console.error('[doctorPdf]', e);
    fail(res, e);
  }
};
