const mongoose = require('mongoose');
const ExcelJS = require('exceljs');
const XL = require('../utils/excelReport');
const Sale = require('../models/Sale');
require('../models/Invoice');
const ServiceCategory = require('../models/ServiceCategory');
const SalesReportPreset = require('../models/SalesReportPreset');
const salesReport = require('../services/salesReportService');
const { addSalesSheet, findSalesForSheet } = require('../services/salesWorkbook');

const oid = (v) => new mongoose.Types.ObjectId(v);
const fail = (res, e) => res.status(e.status || 400).json({ message: e.message });

// Sucursal ligada a un centro (middleware/accountingScope): las ventas de su centro.
const centerMatch = (req) => (req.costCenterScope ? { costCenter: req.costCenterScope?.$in
  ? { $in: req.costCenterScope.$in.map(oid) } : oid(req.costCenterScope) } : {});
const scopedQuery = (req) => ({ ...req.query,
  ...(req.costCenterScope ? { costCenter: req.costCenterScope } : {}),
  companyClinicIds: req.companyClinicIds || null,
  branchClinicId: req.userClinicId && String(req.userClinicId) !== String(req.clinicId)
    ? req.userClinicId : null,
});

/** Construye el rango de fechas a partir del query. */
function dateRange(req) {
  const { startDate, endDate } = req.query;
  const r = {};
  if (startDate) r.$gte = new Date(`${startDate}T00:00:00.000-05:00`);
  if (endDate) r.$lte = new Date(`${endDate}T23:59:59.999-05:00`);
  return Object.keys(r).length ? r : null;
}

/** Resuelve la lista de productos seleccionados (servicios + categorías). */
async function resolveProductIds(req) {
  const ids = new Set();
  const prods = req.query.products ? String(req.query.products).split(',').filter(Boolean) : [];
  prods.forEach((p) => ids.add(String(p)));
  const cats = req.query.categories ? String(req.query.categories).split(',').filter(Boolean) : [];
  if (cats.length) {
    const found = await ServiceCategory.find({ _id: { $in: cats }, clinic: req.clinicId }).select('products');
    found.forEach((c) => (c.products || []).forEach((p) => ids.add(String(p))));
  }
  return [...ids];
}

/* ============================== CATEGORÍAS ============================== */
exports.listCategories = async (req, res) => {
  const items = await ServiceCategory.find({ clinic: req.clinicId }).populate('products', 'name code').sort({ name: 1 });
  res.json(items);
};

exports.createCategory = async (req, res) => {
  try {
    const c = await ServiceCategory.create({ ...req.body, clinic: req.clinicId, createdBy: req.user._id });
    res.status(201).json(c);
  } catch (e) { res.status(400).json({ message: e.message }); }
};

exports.updateCategory = async (req, res) => {
  try {
    const c = await ServiceCategory.findOneAndUpdate({ _id: req.params.id, clinic: req.clinicId }, req.body, { new: true });
    if (!c) return res.status(404).json({ message: 'No encontrada' });
    res.json(c);
  } catch (e) { res.status(400).json({ message: e.message }); }
};

exports.removeCategory = async (req, res) => {
  const c = await ServiceCategory.findOneAndDelete({ _id: req.params.id, clinic: req.clinicId });
  if (!c) return res.status(404).json({ message: 'No encontrada' });
  res.json({ ok: true });
};

/**
 * Alcance de las ventas que ve el reporte: toda la empresa («Toda la empresa»), la sucursal ligada
 * a un centro (sus ventas de ese centro + las de la sucursal del usuario) o la sucursal activa.
 */
const alcanceVentas = (req) => (req.companyClinicIds?.length
  ? { clinic: { $in: req.companyClinicIds.map(oid) } }
  : req.userClinicId && String(req.userClinicId) !== String(req.clinicId)
    ? { $or: [{ clinic: oid(req.clinicId), ...centerMatch(req) },
      { clinic: oid(req.userClinicId) }] }
    : { clinic: oid(req.clinicId), ...centerMatch(req) });

/* ============================== RESUMEN ============================== */
exports.summary = async (req, res) => {
  try {
    // Pantalla, detalle y Excel comparten documentos, impuestos y descuentos.
    const report = await salesReport.buildSalesReport(req.clinicId, scopedQuery(req));
    const r = report.resumen;
    const general = { count: r.documentos - r.anuladas, subtotal: r.subtotal, discount: r.descuento,
      tax: r.iva, total: r.total, received: r.cobrado, advanceUsed: r.anticipoUtilizado,
      advanceCreated: r.anticipoGenerado, settled: r.liquidado, pending: r.pendiente };
    const voidedDocs = report.documentos.filter((d) => d.anulada);
    const voided = { count: voidedDocs.length, total: +voidedDocs.reduce((sum, d) => sum + d.total, 0).toFixed(2) };
    const collections = Object.entries(r.porMetodo).filter(([method, amount]) => amount > 0 && !['credito', 'anticipo'].includes(method))
      .map(([method, total]) => ({ _id: method, total })).sort((a, b) => b.total - a.total);
    const services = new Map();
    for (const line of report.detalle.filter((d) => d.estado === 'completada')) {
      const row = services.get(line.productId) || { _id: line.productId, name: line.producto,
        code: line.codigo, quantity: 0, total: 0, discount: 0 };
      row.quantity += line.cantidad;
      row.total = +(row.total + line.subtotal).toFixed(2);
      row.discount = +(row.discount + line.descuento).toFixed(2);
      services.set(line.productId, row);
    }
    const days = new Map();
    const dateFormat = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Guayaquil', year: 'numeric', month: '2-digit', day: '2-digit' });
    for (const doc of report.documentos.filter((d) => !d.anulada)) {
      const date = dateFormat.format(new Date(doc.date));
      const row = days.get(date) || { date, total: 0, count: 0 };
      row.total = +(row.total + doc.total).toFixed(2); row.count++;
      days.set(date, row);
    }
    const documents = report.documentos.map((d) => ({ id: d.id, date: d.date, saleNumber: d.numero,
      invoiceId: d.facturaId, invoiceNumber: d.factura, invoiceStatus: d.invoiceStatus, client: d.cliente, total: d.total, status: d.estado }))
      .sort((a, b) => new Date(b.date) - new Date(a.date) || b.id.localeCompare(a.id));
    const { byCostCenter, byEmissionPoint } = await ventasPorCentroYPunto(req, report.documentos);
    res.json({ general, voided, documentCount: r.documentos, collections,
      byService: [...services.values()].sort((a, b) => b.total - a.total),
      timeSeries: [...days.values()].sort((a, b) => a.date.localeCompare(b.date)), documents,
      // Alcance contable aplicado al resumen.
      scope: { company: Boolean(req.companyClinicIds?.length) },
      byCostCenter, byEmissionPoint,
      // Servicios e insumos por separado: sumar un examen con una ampolla no dice nada (28-12-2026).
      unitsByType: {
        servicios: unidadesPorItemYCentro(report, esLineaDeServicio),
        insumos: unidadesPorItemYCentro(report, (line) => !esLineaDeServicio(line)),
      } });
  } catch (e) { res.status(500).json({ message: e.message }); }
};

const esLineaDeServicio = (line) => ['servicio', 'programa'].includes(line.tipo);

// Usar el detalle del mismo reporte: ya contiene solo los ítems seleccionados,
// mientras que los documentos conservan el importe completo de cada venta.
function unidadesPorItemYCentro(report, incluir) {
  const documentos = new Map(report.documentos.filter((d) => !d.anulada).map((d) => [d.id, d]));
  const centros = new Map();
  const items = new Map();
  for (const line of report.detalle) {
    const doc = documentos.get(line.ventaId);
    if (!doc || line.estado !== 'completada' || !incluir(line)) continue;
    const quantity = Number(line.cantidad) || 0;
    if (!quantity) continue;
    const centerId = doc.costCenter ? String(doc.costCenter) : 'sin-centro';
    const center = centros.get(centerId) || { id: centerId,
      name: doc.costCenterName || (doc.costCenter ? `Centro ${centerId}` : 'Sin centro de costo'), quantity: 0 };
    center.quantity += quantity;
    centros.set(centerId, center);
    const key = line.productId || `${line.codigo}|${line.producto}`;
    const item = items.get(key) || { productId: key, code: line.codigo, name: line.producto,
      quantity: 0, byCostCenter: {} };
    item.quantity += quantity;
    item.byCostCenter[centerId] = (item.byCostCenter[centerId] || 0) + quantity;
    items.set(key, item);
  }
  const round = (n) => +n.toFixed(6);
  const centers = [...centros.values()].map((c) => ({ ...c, quantity: round(c.quantity) }))
    .sort((a, b) => b.quantity - a.quantity || a.name.localeCompare(b.name));
  return { centers, totalUnits: round(centers.reduce((sum, c) => sum + c.quantity, 0)),
    items: [...items.values()].map((item) => ({ ...item, quantity: round(item.quantity),
      byCostCenter: Object.fromEntries(Object.entries(item.byCostCenter).map(([id, qty]) => [id, round(qty)])) }))
      .sort((a, b) => b.quantity - a.quantity || a.name.localeCompare(b.name)) };
}

/**
 * VENTAS POR CENTRO DE COSTO Y POR PUNTO DE EMISIÓN (dic-2026), de las ventas no anuladas.
 * El centro es el de la venta (Sale.costCenter). El punto es la serie `estab-ptoEmi` de su
 * factura (las importadas de Contífico la traen en el número): así entran también las ventas
 * anteriores a los puntos de emisión del sistema. Los puntos están registrados todos en la
 * sucursal de datos (Central), por eso su centro se deduce de las ventas: cada punto lleva
 * los centros en los que vendió.
 */
async function ventasPorCentroYPunto(req, documentos) {
  const r2 = (n) => Math.round(n * 100) / 100;
  const centros = new Map();
  const puntos = new Map();
  for (const d of documentos.filter((doc) => !doc.anulada)) {
    const centro = d.costCenterName || '(sin centro de costo)';
    const c = centros.get(centro) || { name: centro, count: 0, subtotal: 0, total: 0 };
    c.count += 1; c.subtotal = r2(c.subtotal + d.subtotal); c.total = r2(c.total + d.total);
    centros.set(centro, c);
    const serie = /^\d{3}-\d{3}/.test(String(d.factura || '')) ? String(d.factura).slice(0, 7) : '';
    const key = serie || 'sin-factura';
    const p = puntos.get(key) || { serie, count: 0, subtotal: 0, total: 0, centros: {} };
    p.count += 1; p.subtotal = r2(p.subtotal + d.subtotal); p.total = r2(p.total + d.total);
    p.centros[centro] = r2((p.centros[centro] || 0) + d.total);
    puntos.set(key, p);
  }
  // Nombre de cada punto («Caja 1»…), de los registrados en las sucursales que abarca el reporte.
  const sedes = req.companyClinicIds?.length ? req.companyClinicIds : [req.clinicId, req.userClinicId].filter(Boolean);
  const registrados = await require('../models/PuntoEmision').find({ clinic: { $in: sedes } })
    .select('establecimiento codigo nombre').lean();
  const nombrePorSerie = new Map(registrados.map((p) => [`${p.establecimiento}-${p.codigo}`, p.nombre || '']));
  const byEmissionPoint = [...puntos.values()].map((p) => ({
    serie: p.serie, name: p.serie ? (nombrePorSerie.get(p.serie) || '') : 'Sin factura',
    count: p.count, subtotal: p.subtotal, total: p.total,
    costCenters: Object.entries(p.centros).sort((a, b) => b[1] - a[1]).map(([name, total]) => ({ name, total })),
  })).sort((a, b) => (a.serie ? 0 : 1) - (b.serie ? 0 : 1) || a.serie.localeCompare(b.serie));
  const byCostCenter = [...centros.values()].sort((a, b) => b.total - a.total);
  return { byCostCenter, byEmissionPoint };
}

/* ============================== REPORTE DE UN PRODUCTO (estilo Contífico) ============================== */

/** Catálogo de la empresa (para resolver los productos de una categoría). */
async function catalogoEmpresa(req) {
  const { ensureCompanyCache, sisterClinicsSync } = require('../utils/companies');
  await ensureCompanyCache();
  const ids = sisterClinicsSync(String(req.clinicId), { includeInactive: true });
  return ids.length ? ids : [String(req.clinicId)];
}

/**
 * GET /sales-reports/product — lo vendido de un producto (o categoría) con sus cobros, documentos,
 * gráfico por hora y por producto/categoría/cliente. Ver services/productSalesReport.
 * Las ventas son las de la EMPRESA (el producto se vende en todas sus sucursales); el filtro de
 * centro de costo acota a una sucursal/centro.
 */
async function datosReporteProducto(req) {
  const { buildProductSalesReport } = require('../services/productSalesReport');
  const clinicas = await catalogoEmpresa(req);
  // El detalle del producto siempre abre consolidado para la empresa. Solo el
  // filtro explícito del reporte debe limitarlo a un centro de costo.
  const base = { clinic: { $in: clinicas.map(oid) } };
  const data = await buildProductSalesReport(base, req.query, clinicas);
  const Product = require('../models/Product');
  const CostCenter = require('../models/CostCenter');
  const InventoryCategory = require('../models/InventoryCategory');
  const ids = String(req.query.product || '').split(',').filter((s) => mongoose.isValidObjectId(s));
  const [productos, centro, categoria] = await Promise.all([
    ids.length ? Product.find({ _id: { $in: ids } }).select('code name').lean() : [],
    req.query.costCenter && mongoose.isValidObjectId(req.query.costCenter) ? CostCenter.findById(req.query.costCenter).select('code name').lean() : null,
    req.query.category && mongoose.isValidObjectId(req.query.category) ? InventoryCategory.findById(req.query.category).select('name').lean() : null,
  ]);
  return { ...data, filtros: { productos, centro, categoria } };
}

exports.productReport = async (req, res) => {
  try {
    res.json(await datosReporteProducto(req));
  } catch (e) { fail(res, e); }
};

/** Excel del reporte del producto: resumen (las tres tablas) y detalle por documento. */
exports.productReportExcel = async (req, res) => {
  try {

    const d = await datosReporteProducto(req);
    const quien = d.filtros.productos.map((p) => `${p.code ? `${p.code} - ` : ''}${p.name}`).join(', ')
      || (d.filtros.categoria ? `Categoría ${d.filtros.categoria.name}` : 'Todos los productos');
    const meta = [
      ['Producto', quien],
      ['Período', XL.periodLabel(req.query)],
      ['Centro de costo', d.filtros.centro ? `${d.filtros.centro.code || ''} ${d.filtros.centro.name}`.trim() : 'Todos'],
      ...(req.query.client ? [['Cliente', req.query.client]] : []),
    ];
    const wb = XL.newWorkbook();
    XL.addKeyValueSheet(wb, {
      title: 'Resumen',
      meta,
      sections: [
        { title: 'Resumen general (líneas del producto)', rows: [
          ['Cantidad vendida', d.general.cantidad], ['Subtotal 0', d.general.subtotal0], ['Subtotal IVA', d.general.subtotalIva],
          ['IVA', d.general.iva], ['Descuento', d.general.descuento], ['Notas de crédito', d.general.notasCredito],
        ], total: ['TOTAL', d.general.total] },
        { title: 'Resumen de cobros (documentos que incluyen el producto)', rows: [
          ['Efectivo', d.cobros.efectivo], ['Tarjeta', d.cobros.tarjeta], ['Transferencia', d.cobros.transferencia],
          ['Anticipos', d.cobros.anticipo], ['Crédito (por cobrar)', d.cobros.credito], ['Otras formas de cobro', d.cobros.otros],
          ['Pendiente de cobro', d.cobros.pendiente], ['Cobrado', d.cobros.cobrado],
        ], total: ['Total', d.cobros.total] },
        { title: 'Cantidad de documentos', rows: [
          ['Cobrados', d.documentos.cobrados], ['Pendientes', d.documentos.pendientes], ['Anulados', d.documentos.anulados],
          ['Total', d.documentos.total], ['Promedio por documento emitido', d.documentos.promedio],
        ] },
      ],
    });
    XL.addSheet(wb, {
      title: 'Documentos',
      meta,
      columns: [
        { header: 'Fecha', key: 'fecha', width: 20 }, { header: 'Venta', key: 'venta' }, { header: 'Factura', key: 'factura', width: 22 },
        { header: 'Cliente', key: 'cliente', width: 30 }, { header: 'Identificación', key: 'cedula' }, { header: 'Sucursal', key: 'sucursal', width: 20 },
        { header: 'Vendedor', key: 'vendedor', width: 22 }, { header: 'Cantidad', key: 'cantidad' },
        { header: 'Valor del producto', key: 'valorProducto', money: true }, { header: 'Total documento', key: 'totalDocumento', money: true },
        { header: 'Cobro', key: 'pagos', width: 36 }, { header: 'Estado', key: 'estado' },
      ],
      rows: d.detalle.map((x) => ({
        ...x,
        fecha: new Date(x.fecha).toLocaleString('es-EC', { timeZone: 'America/Guayaquil' }),
        pagos: x.pagos.map((p) => `${p.method}: ${Number(p.amount || 0).toFixed(2)}`).join(' + '),
      })),
    });
    await XL.sendWorkbook(res, wb, 'reporte_ventas_producto.xlsx');
  } catch (e) {
    if (res.headersSent) return res.end();
    fail(res, e);
  }
};

/* ============================== COSTOS DE VENTA (estilo Contífico) ============================== */

/**
 * GET /sales-reports/costos-venta — costo de lo vendido en un mes, por producto, filtrable por
 * categoría, producto y bodega. Ventas de toda la EMPRESA (catálogo compartido). Ver
 * services/costosVentaReport (de dónde sale el costo de cada línea).
 */
async function datosCostosVenta(req) {
  const { buildCostosVenta } = require('../services/costosVentaReport');
  const clinicas = await catalogoEmpresa(req);
  const data = await buildCostosVenta(clinicas, req.query);
  const Product = require('../models/Product');
  const Warehouse = require('../models/Warehouse');
  const InventoryCategory = require('../models/InventoryCategory');
  const valido = (v) => v && mongoose.isValidObjectId(v);
  const [producto, bodega, categoria] = await Promise.all([
    valido(req.query.product) ? Product.findById(req.query.product).select('code name').lean() : null,
    valido(req.query.warehouse) ? Warehouse.findById(req.query.warehouse).select('code name').lean() : null,
    valido(req.query.category) ? InventoryCategory.findById(req.query.category).select('name').lean() : null,
  ]);
  return { ...data, filtros: { producto, bodega, categoria: categoria || (req.query.category === 'sin' ? { name: 'Sin categoría' } : null) } };
}

exports.costosVenta = async (req, res) => {
  try {
    res.json(await datosCostosVenta(req));
  } catch (e) { fail(res, e); }
};

exports.costosVentaExcel = async (req, res) => {
  try {
    const d = await datosCostosVenta(req);
    const meta = [
      ['Reporte', `Costos de Venta - ${d.periodo.etiqueta}`],
      ['Categoría', d.filtros.categoria?.name || 'Todas'],
      ['Producto', d.filtros.producto ? `${d.filtros.producto.code ? `${d.filtros.producto.code} - ` : ''}${d.filtros.producto.name}` : 'Todos'],
      ['Bodega', d.filtros.bodega ? `${d.filtros.bodega.code ? `${d.filtros.bodega.code} - ` : ''}${d.filtros.bodega.name}` : 'Todas'],
    ];
    const wb = XL.newWorkbook();
    XL.addSheet(wb, {
      title: 'Costos de venta',
      meta,
      autoTotals: false,
      columns: [
        { header: 'Categoría', key: 'categoria', width: 26 },
        { header: 'Código', key: 'codigo', width: 14 },
        { header: 'Nombre', key: 'nombre', width: 36 },
        { header: 'Unidad', key: 'unidad', width: 10 },
        { header: 'PVP Promedio', key: 'pvpPromedio', number: true },
        { header: 'Costo Venta Prom', key: 'costoPromedio', number: true },
        { header: 'Margen Unitario', key: 'margenUnitario', number: true },
        { header: '%Costo Unitario', key: 'pctCostoUnitario', number: true },
        { header: 'Cantidad', key: 'cantidad', number: true },
        { header: 'Total Ventas', key: 'ventas', money: true },
        { header: 'Total Costo', key: 'costo', money: true },
        { header: 'Margen Total', key: 'margen', money: true },
        { header: '%Costo', key: 'pctCosto', number: true },
        { header: 'Costo estimado', key: 'estimadoTxt', width: 14 },
      ],
      rows: d.productos.map((p) => ({ ...p, estimadoTxt: p.estimado ? 'Sí' : '' })),
      totals: { cantidad: d.totales.cantidad, ventas: d.totales.ventas, costo: d.totales.costo, margen: d.totales.margen, pctCosto: d.totales.pctCosto },
      notes: [
        'Ventas sin IVA, con descuento, de ventas completadas. %Costo = costo / ventas × 100.',
        'Costo: salida de kardex de la venta; ventas importadas de Contífico, su costo promedio de ese día.',
        ...(d.hayEstimados ? ['«Costo estimado» = parte del costo no estaba valorada en el kardex y se tomó el último costo promedio conocido del producto.'] : []),
      ],
    });
    await XL.sendWorkbook(res, wb, `costos_venta_${d.periodo.etiqueta.replace(/\s+/g, '_')}.xlsx`);
  } catch (e) {
    if (res.headersSent) return res.end();
    fail(res, e);
  }
};

/* ============================== REPORTE DETALLADO (motor único) ============================== */

/**
 * Reporte de ventas conciliable: documentos, detalle, pagos y resumen, del MISMO servicio que
 * alimenta el Excel. Los métodos de pago salen de `Sale.payments[]` (una venta mixta suma en
 * cada columna), no del campo resumen `paymentMethod`.
 */
exports.report = async (req, res) => {
  try {
    const data = await salesReport.buildSalesReport(req.clinicId, scopedQuery(req));
    res.json(data);
  } catch (e) { fail(res, e); }
};

/* ============================== EXCEL CONCILIABLE (4 hojas) ============================== */
const MONEY = '"$"#,##0.00';
/**
 * Base de una LÍNEA en su columna fiscal según su tarifa (nov-2026, contador): 0% / 5% /
 * 15% (y la histórica 12%) / no objeto / exento. Las demás columnas van en 0.
 */
const baseDeLinea = (tarifa, base) => {
  const v = Math.round((Number(base) || 0) * 100) / 100;
  const t = String(tarifa || '');
  const out = { b0: 0, b5: 0, b15: 0, bNo: 0, bEx: 0 };
  if (/exento/i.test(t)) out.bEx = v;
  else if (/no objeto/i.test(t)) out.bNo = v;
  else if (parseFloat(t) === 5) out.b5 = v;
  else if (parseFloat(t) > 0) out.b15 = v;
  else out.b0 = v;
  return out;
};
const head = (ws, argb = 'FF047857') => {
  ws.getRow(1).font = { bold: true, color: { argb: 'FFFFFFFF' } };
  ws.getRow(1).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb } };
};

/**
 * Excel del reporte de ventas: cuatro hojas que concilian entre sí y con la API.
 * Los valores los calcula el BACKEND (no hay fórmulas que puedan cambiar al abrir el archivo).
 */
exports.exportReportExcel = async (req, res) => {
  try {
    const data = await salesReport.buildSalesReport(req.clinicId, scopedQuery(req));
    const wb = new ExcelJS.Workbook();

    // ── Ventas: una fila por documento ──────────────────────────────────────────────────
    const ws = wb.addWorksheet('Ventas');
    // Nov-2026 (contadora): la factura primero, sin el número de venta interno, y el
    // desglose de la factura (bases por tarifa, descuento, subtotal sin impuestos).
    ws.columns = [
      { header: 'Factura', key: 'factura', width: 20 },
      { header: 'Fecha', key: 'fecha', width: 12 },
      { header: 'Autorización', key: 'aut', width: 22 },
      { header: 'Cliente', key: 'cliente', width: 28 },
      { header: 'Identificación', key: 'ident', width: 16 },
      { header: 'Base 0%', key: 's0', width: 13 },
      { header: 'Base 15%', key: 's15', width: 13 },
      { header: 'Base 5%', key: 's5', width: 12 },
      { header: 'Base otra tarifa', key: 'sOtra', width: 14 },
      { header: 'Exento de IVA', key: 'sEx', width: 13 },
      { header: 'No objeto de IVA', key: 'sNo', width: 14 },
      { header: 'Descuento', key: 'desc', width: 12 },
      { header: 'Subtotal sin impuestos', key: 'sub', width: 16 },
      { header: 'IVA', key: 'iva', width: 12 },
      { header: 'Total', key: 'total', width: 13 },
      { header: 'Dinero recibido', key: 'cobrado', width: 16 },
      { header: 'Anticipo utilizado', key: 'anticipoUtilizado', width: 18 },
      { header: 'Anticipo generado', key: 'anticipoGenerado', width: 18 },
      { header: 'Saldo (CxC)', key: 'saldo', width: 13 },
      { header: 'Estado', key: 'estado', width: 12 },
      { header: 'Centro de costo', key: 'cc', width: 18 },
      { header: 'Pagos legacy', key: 'legacy', width: 14 },
    ];
    head(ws);
    for (const d of data.documentos) {
      ws.addRow({
        fecha: new Date(d.date).toLocaleDateString('es-EC'),
        factura: d.factura || `Sin factura (${d.numero})`, aut: d.autorizacion,
        cliente: d.cliente, ident: d.identificacion,
        s0: d.subtotal0, s15: d.subtotal15, s5: d.subtotal5, sOtra: d.subtotalOtraTarifa,
        sEx: d.subtotalExento, sNo: d.subtotalNoObjeto, sub: d.subtotal, desc: d.descuento, iva: d.iva,
        total: d.total, cobrado: d.cobrado, saldo: d.saldo, estado: d.estado,
        anticipoUtilizado: d.anticipoUtilizado, anticipoGenerado: d.anticipoGenerado,
        // El centro de costo REAL con el que se registró la venta, por su nombre.
        cc: d.costCenterName || (d.costCenter ? String(d.costCenter) : ''),
        legacy: d.legacy ? 'SÍ (sin desglose)' : '',
      });
    }
    ['s0', 's15', 's5', 'sOtra', 'sEx', 'sNo', 'desc', 'sub', 'iva', 'total', 'cobrado', 'saldo', 'anticipoUtilizado', 'anticipoGenerado']
      .forEach((k) => { ws.getColumn(k).numFmt = MONEY; });
    // Nov-2026 (contador): fila de totales en todas las hojas; las anuladas no suman.
    const anulada = (row) => /anulad/i.test(String(row.getCell('estado').value || ''));
    XL.agregarFilaTotales(ws, ['s0', 's15', 's5', 'sOtra', 'sEx', 'sNo', 'desc', 'sub', 'iva', 'total', 'cobrado', 'saldo', 'anticipoUtilizado', 'anticipoGenerado'],
      { label: 'TOTALES (sin anuladas)', excluir: anulada });

    // ── Detalle: una fila por línea (el total del documento NO se repite) ────────────────
    const wd = wb.addWorksheet('Detalle');
    wd.columns = [
      { header: 'Factura', key: 'factura', width: 20 },
      { header: 'Categoría', key: 'cat', width: 20 },
      { header: 'Tipo', key: 'tipo', width: 12 },
      { header: 'Código', key: 'cod', width: 14 },
      { header: 'Producto / servicio', key: 'prod', width: 32 },
      { header: 'Cantidad', key: 'qty', width: 10 },
      { header: 'Precio', key: 'precio', width: 12 },
      { header: 'Descuento', key: 'desc', width: 12 },
      { header: 'Tarifa IVA', key: 'tarifa', width: 11 },
      { header: 'Base 0%', key: 'b0', width: 12 },
      { header: 'Base 5%', key: 'b5', width: 12 },
      { header: 'Base 15%', key: 'b15', width: 12 },
      { header: 'No objeto de IVA', key: 'bNo', width: 14 },
      { header: 'Exento de IVA', key: 'bEx', width: 13 },
      { header: 'Subtotal sin impuestos', key: 'sub', width: 16 },
      { header: 'IVA', key: 'iva', width: 12 },
      { header: 'Total línea', key: 'total', width: 13 },
      { header: 'Estado', key: 'estado', width: 12 },
    ];
    head(wd, 'FF0369A1');
    for (const l of data.detalle) {
      wd.addRow({
        factura: l.factura || `Sin factura (${l.venta})`, cat: l.categoria || '(sin categoría)', tipo: l.tipo,
        cod: l.codigo, prod: l.producto, qty: l.cantidad, precio: l.precio,
        desc: l.descuento, tarifa: l.tarifa, sub: l.subtotal, iva: l.iva, total: l.totalLinea,
        ...baseDeLinea(l.tarifa, l.subtotal), estado: l.estado,
      });
    }
    ['precio', 'desc', 'b0', 'b5', 'b15', 'bNo', 'bEx', 'sub', 'iva', 'total'].forEach((k) => { wd.getColumn(k).numFmt = MONEY; });
    XL.agregarFilaTotales(wd, ['qty', 'desc', 'b0', 'b5', 'b15', 'bNo', 'bEx', 'sub', 'iva', 'total'],
      { label: 'TOTALES (sin anuladas)', excluir: anulada });

    // ── Pagos: una fila por pago real (la CxC no es un pago) ─────────────────────────────
    const wp = wb.addWorksheet('Pagos');
    wp.columns = [
      { header: 'Factura', key: 'factura', width: 20 },
      { header: 'Fecha', key: 'fecha', width: 12 },
      { header: 'Método', key: 'metodo', width: 18 },
      { header: 'Tipo de tarjeta', key: 'tarjeta', width: 14 },
      { header: 'Cuenta', key: 'cuenta', width: 20 },
      { header: 'Referencia', key: 'ref', width: 20 },
      { header: 'Importe', key: 'importe', width: 13 },
      { header: 'Origen', key: 'origen', width: 14 },
      { header: 'Legacy', key: 'legacy', width: 10 },
    ];
    head(wp, 'FF7C3AED');
    for (const p of data.pagos) {
      wp.addRow({
        factura: p.factura || `Sin factura (${p.venta})`,
        fecha: p.date ? new Date(p.date).toLocaleDateString('es-EC') : '',
        metodo: p.method, tarjeta: p.cardType || '',
        cuenta: p.bankAccount ? String(p.bankAccount) : '',
        ref: p.referencia, importe: p.importe,
        origen: p.origen === 'COBRO_CXC' ? 'Cobro de CxC' : 'Venta',
        legacy: p.legacy ? 'SÍ' : '',
      });
    }
    wp.getColumn('importe').numFmt = MONEY;
    XL.agregarFilaTotales(wp, ['importe']);

    // ── Resumen: totales por categoría, ítem, método y centro de costo ───────────────────
    const wr = wb.addWorksheet('Resumen');
    wr.columns = [
      { header: 'Concepto', key: 'concepto', width: 36 },
      { header: 'Valor', key: 'valor', width: 16 },
    ];
    head(wr, 'FF1F2937');
    const bloque = (titulo, obj) => {
      const t = wr.addRow({ concepto: titulo });
      t.font = { bold: true };
      for (const [k, v] of Object.entries(obj)) wr.addRow({ concepto: `  ${k}`, valor: v });
    };
    bloque('TOTALES', {
      'Subtotal 0%': data.resumen.subtotal0,
      'Subtotal 15%': data.resumen.subtotal15,
      'Subtotal 5%': data.resumen.subtotal5,
      'Subtotal otra tarifa': data.resumen.subtotalOtraTarifa,
      'Exento de IVA': data.resumen.subtotalExento,
      'No objeto de IVA': data.resumen.subtotalNoObjeto,
      Descuento: data.resumen.descuento,
      'Subtotal sin impuestos': data.resumen.subtotal,
      IVA: data.resumen.iva,
      Total: data.resumen.total,
      'Dinero recibido': data.resumen.cobrado,
      'Anticipo utilizado': data.resumen.anticipoUtilizado,
      'Anticipo generado': data.resumen.anticipoGenerado,
      'Pendiente (CxC)': data.resumen.pendiente,
    });
    bloque('POR MÉTODO DE PAGO', data.resumen.porMetodo);
    bloque('POR CATEGORÍA', data.resumen.porCategoria);
    bloque('POR PRODUCTO / SERVICIO', data.resumen.porProducto);
    bloque('POR CENTRO DE COSTO', data.resumen.porCentroCosto);
    wr.getColumn('valor').numFmt = MONEY;

    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', 'attachment; filename="reporte-ventas.xlsx"');
    await wb.xlsx.write(res);
    res.end();
  } catch (e) { fail(res, e); }
};

/* ============================== EXCEL CONTABLE (formato de la pantalla de Ventas) ============================== */

/**
 * El MISMO Excel que se descarga desde la pantalla de Ventas: una fila por venta con el
 * desglose por forma de pago, la factura y el estado del SRI.
 *
 * Por qué existe: el reporte conciliable de cuatro hojas es útil para auditar, pero la
 * contadora trabaja con la planilla de Ventas y no le servía otro formato. En vez de
 * copiar columnas (que se desincronizan al primer cambio), las dos pantallas arman la
 * hoja con `services/salesWorkbook`. Aquí, además, se respetan los filtros de producto y
 * categoría del reporte: la planilla sale acotada a lo que se está mirando.
 */
exports.exportSalesSheetExcel = async (req, res) => {
  try {
    const range = dateRange(req);
    const report = await salesReport.buildSalesReport(req.clinicId, scopedQuery(req));
    const sales = await findSalesForSheet(req.clinicId, {
      range,
      costCenter: req.costCenterScope,
      branchClinicId: req.userClinicId,
      companyClinicIds: req.companyClinicIds,
      status: req.query.status,
      saleIds: report.documentos.map((document) => oid(document.id)),
    });
    const wb = new ExcelJS.Workbook();
    addSalesSheet(wb, sales);
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', 'attachment; filename="ventas.xlsx"');
    await wb.xlsx.write(res);
    res.end();
  } catch (e) { fail(res, e); }
};

/* ============================== PRESETS ============================== */

exports.listPresets = async (req, res) => {
  try {
    const q = { clinic: req.clinicId };
    if (req.query.active !== undefined) q.active = req.query.active !== 'false';
    const items = await SalesReportPreset.find(q)
      .populate('includeCategories excludeCategories', 'name')
      .sort({ name: 1 }).lean();
    res.json(items);
  } catch (e) { fail(res, e); }
};

/** Crea un preset. El nombre es único por clínica: se responde 409, nunca un E11000 crudo. */
exports.createPreset = async (req, res) => {
  const b = req.body || {};
  try {
    if (!String(b.name || '').trim()) throw Object.assign(new Error('El preset necesita un nombre.'), { status: 400 });
    const nameKey = SalesReportPreset.normalizeName(b.name);
    const p = await SalesReportPreset.create({
      clinic: req.clinicId,
      name: String(b.name).trim(),
      nameKey,
      description: b.description || '',
      includeCategories: b.includeCategories || [],
      excludeCategories: b.excludeCategories || [],
      includeProducts: b.includeProducts || [],
      excludeProducts: b.excludeProducts || [],
      filters: b.filters || {},
      createdBy: req.user._id,
    });
    res.status(201).json(p);
  } catch (e) {
    if (e.code === 11000) {
      return res.status(409).json({
        message: `Ya existe un preset llamado "${String(b.name).trim()}" en esta clínica. `
          + 'Usa otro nombre o edita el que ya existe.',
      });
    }
    fail(res, e);
  }
};

exports.updatePreset = async (req, res) => {
  const b = req.body || {};
  try {
    const p = await SalesReportPreset.findOne({ _id: req.params.id, clinic: req.clinicId });
    if (!p) throw Object.assign(new Error('Preset no encontrado'), { status: 404 });
    if (b.name !== undefined) {
      p.name = String(b.name).trim();
      p.nameKey = SalesReportPreset.normalizeName(b.name);
    }
    for (const k of ['description', 'includeCategories', 'excludeCategories', 'includeProducts', 'excludeProducts', 'filters', 'active']) {
      if (b[k] !== undefined) p[k] = b[k];
    }
    p.updatedBy = req.user._id;
    await p.save();
    res.json(p);
  } catch (e) {
    if (e.code === 11000) return res.status(409).json({ message: 'Ya existe otro preset con ese nombre.' });
    fail(res, e);
  }
};

/** Duplica un preset (con un nombre libre): la contadora parte de uno y lo ajusta. */
exports.duplicatePreset = async (req, res) => {
  try {
    const base = await SalesReportPreset.findOne({ _id: req.params.id, clinic: req.clinicId }).lean();
    if (!base) throw Object.assign(new Error('Preset no encontrado'), { status: 404 });
    let name = req.body?.name || `${base.name} (copia)`;
    let n = 2;
    // Nombre libre: no se pisa el de nadie ni se responde con un error de índice.
    /* eslint-disable no-await-in-loop */
    while (await SalesReportPreset.findOne({ clinic: req.clinicId, nameKey: SalesReportPreset.normalizeName(name) })) {
      name = `${base.name} (copia ${n})`;
      n += 1;
    }
    /* eslint-enable no-await-in-loop */
    const copia = await SalesReportPreset.create({
      ...base,
      _id: undefined,
      name,
      nameKey: SalesReportPreset.normalizeName(name),
      createdBy: req.user._id,
      updatedBy: null,
      createdAt: undefined,
      updatedAt: undefined,
    });
    res.status(201).json(copia);
  } catch (e) { fail(res, e); }
};

exports.removePreset = async (req, res) => {
  try {
    const p = await SalesReportPreset.findOneAndDelete({ _id: req.params.id, clinic: req.clinicId });
    if (!p) throw Object.assign(new Error('Preset no encontrado'), { status: 404 });
    res.json({ ok: true });
  } catch (e) { fail(res, e); }
};

/* ============================== EXCEL LEGACY (compatibilidad) ============================== */
exports.exportExcel = async (req, res) => {
  try {
    const range = dateRange(req);
    const productIds = await resolveProductIds(req);
    const match = { clinic: oid(req.clinicId), status: 'completada', ...centerMatch(req) };
    if (range) match.createdAt = range;
    if (productIds.length) match['items.product'] = { $in: productIds.map(oid) };

    const sales = await Sale.find(match).populate('invoice', 'estab ptoEmi secuencial')
      .sort({ createdAt: 1 }).lean();
    const wb = new ExcelJS.Workbook();

    // Hoja 1: Detalle por ítem. La factura primero (no el número de venta interno) y la
    // línea con su base sin IVA, tarifa, IVA y total; el pago con el tipo de tarjeta.
    const ws = wb.addWorksheet('Detalle ventas');
    ws.columns = [
      { header: 'Factura', key: 'num', width: 20 },
      { header: 'Fecha', key: 'date', width: 18 },
      { header: 'Cliente', key: 'client', width: 28 },
      { header: 'Servicio', key: 'service', width: 32 },
      { header: 'Código', key: 'code', width: 14 },
      { header: 'Cantidad', key: 'qty', width: 10 },
      { header: 'P. Unitario', key: 'unit', width: 12 },
      { header: 'Descuento', key: 'disc', width: 12 },
      { header: 'Tarifa IVA', key: 'tarifa', width: 11 },
      { header: 'Base 0%', key: 'b0', width: 12 },
      { header: 'Base 5%', key: 'b5', width: 12 },
      { header: 'Base 15%', key: 'b15', width: 12 },
      { header: 'No objeto de IVA', key: 'bNo', width: 14 },
      { header: 'Exento de IVA', key: 'bEx', width: 13 },
      { header: 'Subtotal sin impuestos', key: 'sub', width: 16 },
      { header: 'IVA', key: 'iva', width: 11 },
      { header: 'Total', key: 'total', width: 12 },
      { header: 'Método pago', key: 'method', width: 22 },
    ];
    const psel = new Set(productIds.map(String));
    const { facturaDeVenta } = require('../utils/desgloseVenta');
    const { normalizeSalePayments } = require('../services/salePayments');
    const METODO = { tarjeta_credito: 'Tarjeta crédito', tarjeta_debito: 'Tarjeta débito', tarjeta_sin_tipo: 'Tarjeta (sin tipo)' };
    for (const s of sales) {
      const metodos = [...new Set(normalizeSalePayments(s).rows.map((r) => METODO[r.method] || r.method))].join(' + ');
      for (const it of s.items || []) {
        if (psel.size && !psel.has(String(it.product))) continue;
        ws.addRow({
          num: facturaDeVenta(s, s.invoice), date: new Date(s.createdAt).toLocaleString('es-EC'),
          client: s.clientName, service: it.productName, code: it.productCode,
          qty: it.quantity, unit: it.unitPrice, disc: it.discount || 0,
          tarifa: it.taxCategory === 'EXENTO' ? 'Exento' : it.taxCategory === 'NO_OBJETO' ? 'No objeto' : `${Number(it.taxRate || 0)}%`,
          ...baseDeLinea(it.taxCategory === 'EXENTO' ? 'Exento' : it.taxCategory === 'NO_OBJETO' ? 'No objeto' : `${Number(it.taxRate || 0)}%`, it.taxBase ?? it.subtotal),
          sub: it.taxBase ?? it.subtotal, iva: it.taxAmount || 0, total: it.lineTotal || it.subtotal,
          method: metodos || s.paymentMethod,
        });
      }
    }
    ['unit', 'disc', 'b0', 'b5', 'b15', 'bNo', 'bEx', 'sub', 'iva', 'total'].forEach((k) => { ws.getColumn(k).numFmt = MONEY; });
    XL.agregarFilaTotales(ws, ['qty', 'disc', 'b0', 'b5', 'b15', 'bNo', 'bEx', 'sub', 'iva', 'total']);

    // Hoja 2: Resumen por servicio
    const ws2 = wb.addWorksheet('Resumen por servicio');
    ws2.columns = [
      { header: 'Servicio', key: 'name', width: 32 },
      { header: 'Código', key: 'code', width: 14 },
      { header: 'Cantidad', key: 'qty', width: 12 },
      { header: 'Total', key: 'total', width: 14 },
    ];
    const agg = {};
    for (const s of sales) for (const it of s.items || []) {
      if (psel.size && !psel.has(String(it.product))) continue;
      const k = String(it.product);
      if (!agg[k]) agg[k] = { name: it.productName, code: it.productCode, qty: 0, total: 0 };
      agg[k].qty += it.quantity; agg[k].total += Number(it.lineTotal || it.subtotal || 0);
    }
    Object.values(agg).sort((a, b) => b.total - a.total).forEach((r) => ws2.addRow(r));
    ws2.getColumn('total').numFmt = MONEY;
    XL.agregarFilaTotales(ws2, ['qty', 'total']);

    [ws, ws2].forEach((w) => {
      w.getRow(1).font = { bold: true, color: { argb: 'FFFFFFFF' } };
      w.getRow(1).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF047857' } };
    });

    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="reporte-ventas.xlsx"`);
    await wb.xlsx.write(res);
    res.end();
  } catch (e) { res.status(500).json({ message: e.message }); }
};
