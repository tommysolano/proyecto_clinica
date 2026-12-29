const mongoose = require('mongoose');
const Warehouse = require('../models/Warehouse');
const InventoryCategory = require('../models/InventoryCategory');
const PhysicalCount = require('../models/PhysicalCount');
const FixedAsset = require('../models/FixedAsset');
const Product = require('../models/Product');
const InventoryMovement = require('../models/InventoryMovement');
const InventoryLayer = require('../models/InventoryLayer');
const BankAccount = require('../models/BankAccount');
const CostCenter = require('../models/CostCenter');
const kardexService = require('../services/kardexService');
const { readIdempotencyKey } = require('../utils/idempotency');
const { canReq } = require('../utils/permissions');
const { createEntry, findAccount, runInTransaction, assertPeriodOpen } = require('../utils/accounting');
const { getAccount } = require('../utils/accountMap');
const kardex = require('../utils/kardex');
const ChartOfAccount = require('../models/ChartOfAccount');
const { PRODUCT_TYPES, PRODUCT_CATEGORIES, normalizeCategoria } = require('../utils/productCategories');
const { isPhysicalProduct, buildInventoryCategoryIndex, resolveInventoryCategoryForRow, normName } = require('../utils/productCategoryResolver');
const { normalizeAssetConfig, assetCategoryIssues } = require('../utils/fixedAssetConfig');
const { sendError } = require('../utils/apiError');
const ExcelJS = require('exceljs');
const multer = require('multer');
const { sisterClinicsSync } = require('../utils/companies');

exports.uploadMiddleware = multer({ storage: multer.memoryStorage(), limits: { fileSize: 5 * 1024 * 1024 } }).single('file');

// Columnas de la plantilla de productos
const PRODUCT_TEMPLATE_COLUMNS = [
  { header: 'codigo', key: 'code', width: 16 },
  { header: 'nombre', key: 'name', width: 32 },
  { header: 'tipo', key: 'category', width: 14 },
  { header: 'categoria_contable', key: 'categoriaContable', width: 26 },
  { header: 'categoria', key: 'categoria', width: 24 },
  { header: 'unidad', key: 'unit', width: 12 },
  { header: 'precio_compra', key: 'purchasePrice', width: 14 },
  { header: 'precio_venta', key: 'salePrice', width: 14 },
  { header: 'stock', key: 'stock', width: 10 },
  { header: 'stock_minimo', key: 'minStock', width: 12 },
  { header: 'iva', key: 'taxRate', width: 8 },
  { header: 'ilimitado', key: 'unlimited', width: 10 },
  { header: 'cuenta_inventario', key: 'cuentaInventario', width: 18 },
  { header: 'cuenta_costo', key: 'cuentaCosto', width: 16 },
  { header: 'cuenta_venta', key: 'cuentaVenta', width: 16 },
];

// Encabezados aceptados por columna (además del oficial). Se comparan normalizados
// (mayúsculas, sin tildes, guiones bajos → espacios) para tolerar variantes.
const HEADER_ALIASES = {
  code: ['codigo', 'code'],
  name: ['nombre', 'name'],
  category: ['tipo', 'category'],
  // Categoría contable (InventoryCategory INVENTARIO): fuente principal de físicos.
  categoriaContable: ['categoria contable', 'categoriacontable'],
  inventoryCategory: ['inventorycategory', 'inventory category'],
  inventoryCategoryId: ['inventorycategoryid', 'inventory category id'],
  // Categoría comercial legacy (texto).
  categoria: ['categoria'],
  unit: ['unidad', 'unit'],
  purchasePrice: ['precio compra', 'preciocompra', 'purchaseprice'],
  salePrice: ['precio venta', 'precioventa', 'saleprice'],
  stock: ['stock'],
  minStock: ['stock minimo', 'stockminimo', 'minstock'],
  taxRate: ['iva', 'taxrate'],
  unlimited: ['ilimitado', 'unlimited'],
  // Cuentas contables específicas del producto (código del plan; opcionales,
  // tienen prioridad sobre las de la categoría contable).
  cuentaInventario: ['cuenta inventario', 'cuenta de inventario'],
  cuentaCosto: ['cuenta costo', 'cuenta de costo', 'cuenta gasto', 'cuenta de gasto'],
  cuentaVenta: ['cuenta venta', 'cuenta de venta', 'cuenta ingreso'],
};

// Normaliza un encabezado para el matching por alias (guiones bajos = espacios).
const normHeader = (s) => normName(String(s || '').replace(/_/g, ' '));
// Índice alias-normalizado → key.
const HEADER_LOOKUP = (() => {
  const m = new Map();
  for (const [key, aliases] of Object.entries(HEADER_ALIASES)) {
    for (const a of aliases) m.set(normHeader(a), key);
  }
  return m;
})();

/** Descarga la plantilla Excel para carga masiva de productos. */
exports.downloadProductTemplate = async (req, res) => {
  try {
    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet('Productos');
    ws.columns = PRODUCT_TEMPLATE_COLUMNS;
    ws.getRow(1).font = { bold: true };
    ws.getRow(1).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFD1FAE5' } };
    // Fila de ejemplo
    ws.addRow({ code: 'P001', name: 'Producto ejemplo', category: 'insumo', categoriaContable: 'Ampollas', categoria: 'AMPOLLAS', unit: 'unidad', purchasePrice: 5, salePrice: 10, stock: 100, minStock: 10, taxRate: 15, unlimited: 'NO' });
    // Hoja de ayuda
    const help = wb.addWorksheet('Instrucciones');
    help.addRow([`tipo: ${PRODUCT_TYPES.join(', ')}`]);
    help.addRow(['categoria_contable: nombre EXACTO de una Categoría de Inventario (Contabilidad → Categorías de Inventario). OBLIGATORIA para insumos (productos físicos). También se acepta la columna "inventoryCategory" con el ID de la categoría.']);
    help.addRow([`categoria (comercial, opcional/legacy): ${PRODUCT_CATEGORIES.join(' | ')}`]);
    help.addRow(['ilimitado: SI (servicios sin stock) o NO']);
    help.addRow(['iva: 0, 12 o 15']);
    help.addRow(['Servicios y programas NO requieren categoria_contable.']);
    help.addRow(['cuenta_inventario / cuenta_costo / cuenta_venta (opcionales): CÓDIGO de la cuenta del plan. Tienen prioridad sobre las cuentas de la categoría contable; si se dejan vacías se usan las de la categoría.']);
    help.addRow(['No borre la fila de encabezados. Puede borrar la fila de ejemplo.']);
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', 'attachment; filename="plantilla_productos.xlsx"');
    await wb.xlsx.write(res);
    res.end();
  } catch (e) { res.status(500).json({ message: e.message }); }
};

/** Importa productos desde un archivo Excel subido (multipart, campo `file`). */
exports.importProductsExcel = async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ message: 'Archivo requerido' });
    const wb = new ExcelJS.Workbook();
    try {
      await wb.xlsx.load(req.file.buffer);
    } catch (loadErr) {
      // Algunos generadores (no Excel) escriben .xlsx con namespaces con prefijo
      // que ExcelJS no puede leer (falla con "...reading 'sheets'"). Mensaje claro.
      return res.status(400).json({
        message:
          'No se pudo leer el archivo Excel. Ábrelo en Excel, Google Sheets o LibreOffice y vuelve a guardarlo como .xlsx (esto normaliza el formato); luego súbelo de nuevo.',
      });
    }
    const ws = wb.worksheets[0];
    if (!ws) return res.status(400).json({ message: 'El archivo no tiene hojas' });

    // Mapear encabezados (fila 1) a claves, tolerando alias y variantes.
    const headerMap = {};
    ws.getRow(1).eachCell((cell, col) => {
      const key = HEADER_LOOKUP.get(normHeader(cell.value));
      if (key) headerMap[col] = key;
    });
    if (!Object.values(headerMap).includes('code') || !Object.values(headerMap).includes('name')) {
      return res.status(400).json({ message: 'La plantilla debe tener al menos las columnas codigo y nombre' });
    }

    // 'medicamento'/'otro' (valores antiguos) se mapean a 'insumo'.
    const normalizeTipo = (raw) => {
      const v = String(raw || '').toLowerCase().trim();
      if (PRODUCT_TYPES.includes(v)) return v;
      return 'insumo';
    };
    // 1) Parsear TODAS las filas primero. Si un código se repite en el archivo,
    //    la última fila gana (igual que el comportamiento anterior fila-por-fila).
    //    `_cat*` guardan los valores crudos de categoría para resolver luego.
    const byCode = new Map();
    for (let r = 2; r <= ws.rowCount; r++) {
      const row = ws.getRow(r);
      const data = {};
      Object.entries(headerMap).forEach(([col, key]) => {
        let v = row.getCell(parseInt(col)).value;
        if (v && typeof v === 'object' && 'result' in v) v = v.result; // fórmula
        if (v && typeof v === 'object' && 'text' in v) v = v.text; // rich text
        data[key] = v;
      });
      if (!data.code || !data.name) continue;
      const code = String(data.code).trim();
      byCode.set(code, {
        code,
        name: String(data.name).trim(),
        category: normalizeTipo(data.category),
        unit: data.unit ? String(data.unit).trim() : 'unidad',
        purchasePrice: Number(data.purchasePrice) || 0,
        salePrice: Number(data.salePrice) || 0,
        stock: Number(data.stock) || 0,
        minStock: Number(data.minStock) || 0,
        taxRate: data.taxRate !== undefined && data.taxRate !== null && data.taxRate !== '' ? Number(data.taxRate) : 15,
        unlimited: ['SI', 'SÍ', 'TRUE', '1', 'X'].includes(String(data.unlimited || '').trim().toUpperCase()),
        // Crudos para resolver categoría contable (no se persisten con estos nombres).
        _catId: data.inventoryCategory || data.inventoryCategoryId || '',
        _catText: data.categoriaContable || data.categoria || '',
        _rawCategoria: data.categoria || '',
        // Crudos de cuentas contables por producto (código del plan, opcionales).
        _accInv: data.cuentaInventario ? String(data.cuentaInventario).trim() : '',
        _accCost: data.cuentaCosto ? String(data.cuentaCosto).trim() : '',
        _accSale: data.cuentaVenta ? String(data.cuentaVenta).trim() : '',
      });
    }

    // Índice código → cuenta para resolver las columnas cuenta_* (opcionales).
    const accountsList = await ChartOfAccount.find({ clinic: req.clinicId }).select('code allowsMovement').lean();
    const accByCode = new Map(accountsList.map((a) => [String(a.code).trim(), a]));
    const resolveAcc = (raw, label, code, errs) => {
      if (!raw) return undefined;
      const acc = accByCode.get(raw);
      if (!acc) { errs.push(`${code}: ${label} "${raw}" no existe en el plan de cuentas`); return undefined; }
      if (acc.allowsMovement === false) { errs.push(`${code}: ${label} "${raw}" es agrupadora (no permite movimiento)`); return undefined; }
      return acc._id;
    };

    // Resolver la categoría contable de inventario por fila (sin crear categorías).
    // Físico sin categoría válida → error de fila (no se crea legacy silencioso).
    const catIndex = await buildInventoryCategoryIndex(req.clinicId);
    const products = [];
    const rowErrors = [];
    for (const p of byCode.values()) {
      const physical = isPhysicalProduct(p.category, p.unlimited);
      const { category, error } = resolveInventoryCategoryForRow({ index: catIndex, physical, idValue: p._catId, textValue: p._catText });
      if (error) { rowErrors.push(`${p.code}: ${error}`); continue; }
      if (category) {
        p.inventoryCategory = category._id;
        p.categoria = category.name; // sincroniza legacy con el nombre de la categoría
      } else {
        // No físico o sin categoría: conserva la categoría comercial legacy (normalizada).
        p.categoria = normalizeCategoria(p._rawCategoria);
      }
      // Cuentas contables por producto (prioridad sobre la categoría; error de fila si no existen).
      const accErrs = [];
      const inv = resolveAcc(p._accInv, 'cuenta_inventario', p.code, accErrs);
      const cost = resolveAcc(p._accCost, 'cuenta_costo', p.code, accErrs);
      const sale = resolveAcc(p._accSale, 'cuenta_venta', p.code, accErrs);
      if (accErrs.length) { rowErrors.push(...accErrs); continue; }
      if (inv !== undefined) p.inventoryAccount = inv;
      if (cost !== undefined) p.expenseAccount = cost;
      if (sale !== undefined) p.incomeAccount = sale;
      delete p._catId; delete p._catText; delete p._rawCategoria;
      delete p._accInv; delete p._accCost; delete p._accSale;
      products.push(p);
    }

    // 2) Insertar/actualizar en bloque. Antes se hacían 2 consultas por fila
    //    (findOne + save), o sea ~2·N viajes secuenciales a Mongo, lo que con
    //    cientos de filas superaba el timeout del proxy (504). Ahora son 3
    //    operaciones en total: 1 consulta de existencias + 1 insertMany + 1 bulkWrite.
    let created = 0, updated = 0;
    const errors = [...rowErrors];
    if (products.length) {
      // Una sola consulta (usa el índice único { clinic, code }) para saber cuáles ya existen.
      const existing = await Product.find({ clinic: require('../utils/catalogoEmpresa').filtroCatalogo(req.clinicId), code: { $in: products.map((p) => p.code) } })
        .select('code').lean();
      const existingCodes = new Set(existing.map((d) => d.code));

      const toInsert = [];
      const updateOps = [];
      for (const p of products) {
        if (existingCodes.has(p.code)) {
          // $set SOLO de los campos editables. El STOCK se excluye a propósito: en un producto
          // que ya existe lo manda el kardex (compras, ventas, movimientos, tomas físicas), y
          // una recarga del Excel lo pisaba en silencio. En los productos NUEVOS sí entra como
          // saldo inicial (rama de abajo).
          const { stock, stockByClinic, ...editables } = p;
          updateOps.push({ updateOne: { filter: { clinic: req.clinicId, code: p.code }, update: { $set: editables } } });
        } else {
          toInsert.push({ ...p, clinic: req.clinicId });
        }
      }

      // Nuevos: insertMany aplica los defaults y validadores del esquema en un solo viaje.
      if (toInsert.length) {
        try {
          const inserted = await Product.insertMany(toInsert, { ordered: false });
          created = inserted.length;
        } catch (e) {
          created = Array.isArray(e.insertedDocs) ? e.insertedDocs.length : 0;
          const writeErrors = e.writeErrors || (e.result && e.result.writeErrors) || [];
          writeErrors.forEach((we) => {
            const idx = typeof we.index === 'number' ? we.index : undefined;
            const code = idx != null && toInsert[idx] ? toInsert[idx].code : '';
            errors.push(`${code}: ${we.errmsg || (we.err && we.err.errmsg) || 'no se pudo crear'}`);
          });
          if (!writeErrors.length) errors.push(e.message);
        }
      }

      // Existentes: un solo bulkWrite para todas las actualizaciones.
      if (updateOps.length) {
        const res2 = await Product.bulkWrite(updateOps, { ordered: false });
        updated = typeof res2.matchedCount === 'number' ? res2.matchedCount : updateOps.length;
      }
    }
    res.json({ created, updated, errors });
  } catch (e) { res.status(400).json({ message: e.message }); }
};

// ----- Bodegas -----
/**
 * LAS BODEGAS SON DE LA EMPRESA (nov-2026, regla del usuario): se ven TODAS desde cualquier
 * sucursal, igual que el catálogo de productos (utils/catalogoEmpresa). Antes se filtraban por
 * `clinic: req.clinicId` con un respaldo por centro de costo: las 6 bodegas se crearon desde
 * Central, así que Extensión solo veía la de su centro y Odontología/Dermazen ninguna.
 */
const bodegasDeLaEmpresa = (clinicId) => require('../utils/catalogoEmpresa').filtroCatalogo(clinicId);

exports.listWarehouses = async (req, res) => {
  const filter = { clinic: bodegasDeLaEmpresa(req.clinicId) };
  if (req.query.active !== undefined) filter.active = req.query.active !== 'false';
  if (req.query.costCenter) filter.costCenter = req.query.costCenter;
  const items = await Warehouse.find(filter)
    .populate('chartAccount', 'code name')
    .populate('costCenter', 'code name active')
    .sort({ code: 1 });
  res.json(items);
};

/** El centro de costo de una bodega tiene que ser de la MISMA clínica y estar activo. */
async function validateWarehouseCostCenter(clinicId, costCenterId) {
  if (!costCenterId) return null;
  const cc = await CostCenter.findOne({ _id: costCenterId, clinic: clinicId });
  if (!cc) throw Object.assign(new Error('El centro de costo no existe en esta clínica'), { status: 400 });
  if (cc.active === false) throw Object.assign(new Error(`El centro de costo ${cc.name} está inactivo`), { status: 400 });
  return cc._id;
}

exports.createWarehouse = async (req, res) => {
  try {
    if (req.body.managedProducts !== undefined) req.body.managedProducts = await validateManagedProducts(req.clinicId, req.body.managedProducts);
    const costCenter = await validateWarehouseCostCenter(req.clinicId, req.body.costCenter);
    const w = await Warehouse.create({ ...req.body, costCenter, clinic: req.clinicId });
    res.status(201).json(w);
  } catch (e) { res.status(e.status || 400).json({ message: e.message }); }
};
/**
 * ¿Se puede INACTIVAR esta bodega? (nov-2026, como en Contífico). Una bodega inactiva no admite
 * compras, ventas, traslados, movimientos ni tomas nuevas; por eso no se deja inactivar si
 * todavía guarda algo que nadie podría ya mover. Devuelve el motivo, o null si se puede.
 */
async function motivoParaNoInactivar(w) {
  if (w.isMain) return 'Es la bodega principal: marca otra como principal antes de inactivarla.';
  const [conStock] = await InventoryLayer.aggregate([
    { $match: { warehouse: w._id, qtyRemaining: { $gt: 0 } } },
    { $group: { _id: '$product' } },
    { $count: 'n' },
  ]);
  if (conStock?.n) return `Todavía tiene existencias de ${conStock.n} producto(s). Trasládalas a otra bodega (o ajústalas con una toma física) antes de inactivarla.`;
  const PuntoEmision = require('../models/PuntoEmision');
  const puntos = await PuntoEmision.find({ bodega: w._id, activo: { $ne: false } }).select('establecimiento codigo').lean();
  if (puntos.length) return `La usan los puntos de emisión ${puntos.map((p) => `${p.establecimiento}-${p.codigo}`).join(', ')}: cámbiales la bodega antes de inactivarla.`;
  const TransferRequest = require('../models/TransferRequest');
  const pendientes = await TransferRequest.countDocuments({ status: 'PENDIENTE', $or: [{ toWarehouse: w._id }, { fromWarehouse: w._id }] });
  if (pendientes) return `Tiene ${pendientes} solicitud(es) de traslado pendiente(s): atiéndelas o recházalas antes de inactivarla.`;
  const enCurso = await PhysicalCount.countDocuments({ warehouse: w._id, status: 'BORRADOR' });
  if (enCurso) return `Tiene ${enCurso} toma(s) física(s) en borrador: confírmalas o anúlalas antes de inactivarla.`;
  return null;
}

/** Inactivar / reactivar una bodega. body: { active: boolean } */
exports.setWarehouseActive = async (req, res) => {
  try {
    const w = await Warehouse.findOne({ _id: req.params.id, clinic: bodegasDeLaEmpresa(req.clinicId) });
    if (!w) return res.status(404).json({ message: 'No encontrada' });
    const activa = req.body.active !== false;
    if (!activa && w.active !== false) {
      const motivo = await motivoParaNoInactivar(w);
      if (motivo) return res.status(400).json({ message: `No se puede inactivar ${w.code} — ${w.name}. ${motivo}` });
    }
    w.active = activa;
    await w.save();
    res.json(w);
  } catch (e) { res.status(e.status || 400).json({ message: e.message }); }
};

exports.updateWarehouse = async (req, res) => {
  try {
    const w = await Warehouse.findOne({ _id: req.params.id, clinic: bodegasDeLaEmpresa(req.clinicId) });
    if (!w) return res.status(404).json({ message: 'No encontrada' });
    if (req.body.managedProducts !== undefined) req.body.managedProducts = await validateManagedProducts(w.clinic, req.body.managedProducts);
    // Inactivar desde el formulario pasa por las MISMAS comprobaciones que el botón.
    if (req.body.active === false && w.active !== false) {
      const motivo = await motivoParaNoInactivar(w);
      if (motivo) return res.status(400).json({ message: `No se puede inactivar ${w.code} — ${w.name}. ${motivo}` });
    }
    if (req.body.costCenter !== undefined) {
      // El centro se valida contra la sucursal DUEÑA de la bodega (se puede editar desde otra).
      req.body.costCenter = await validateWarehouseCostCenter(w.clinic, req.body.costCenter);
    }
    delete req.body.clinic; // la bodega no cambia de dueña al editarla desde otra sucursal
    Object.assign(w, req.body); await w.save(); res.json(w);
  } catch (e) { res.status(e.status || 400).json({ message: e.message }); }
};
exports.deleteWarehouse = async (req, res) => {
  const w = await Warehouse.findOne({ _id: req.params.id, clinic: bodegasDeLaEmpresa(req.clinicId) });
  if (!w) return res.status(404).json({ message: 'No encontrada' });
  await w.deleteOne(); res.json({ message: 'Eliminada' });
};

// ----- Categorías -----
async function validateManagedProducts(clinicId, value) {
  if (value === null) return null;
  if (!Array.isArray(value) || value.some((id) => !mongoose.isValidObjectId(id))) {
    throw Object.assign(new Error('Selecciona productos válidos para la bodega.'), { status: 400 });
  }
  await require('../utils/companies').ensureCompanyCache();
  const ids = [...new Set(value.map(String))];
  const found = await Product.countDocuments({ _id: { $in: ids },
    clinic: { $in: catalogoDeEmpresa(clinicId) }, unlimited: { $ne: true },
    category: { $ne: 'servicio' }, isComposite: { $ne: true } });
  if (found !== ids.length) throw Object.assign(new Error('Solo puedes seleccionar productos físicos del catálogo de esta empresa.'), { status: 400 });
  return ids;
}

exports.warehouseProducts = async (req, res) => {
  try {
    await require('../utils/companies').ensureCompanyCache();
    const warehouse = await Warehouse.findOne({ _id: req.params.id, clinic: bodegasDeLaEmpresa(req.clinicId) });
    if (!warehouse) return res.status(404).json({ message: 'Bodega no encontrada' });
    const products = await Product.find({ clinic: { $in: catalogoDeEmpresa(warehouse.clinic) },
      unlimited: { $ne: true }, category: { $ne: 'servicio' }, isComposite: { $ne: true } })
      .select('code name barcode inventoryCategory active disabled').populate('inventoryCategory', 'code name').sort({ name: 1 }).lean();
    const ids = new Set(products.map((p) => String(p._id)));
    res.json({ products, totalPhysical: products.length,
      managedProducts: warehouse.managedProducts?.filter((pid) => ids.has(String(pid))) ?? null });
  } catch (e) { res.status(e.status || 400).json({ message: e.message }); }
};

exports.listCategories = async (req, res) => {
  const filter = { clinic: req.clinicId };
  if (req.query.catalog === 'company') {
    const clinics = sisterClinicsSync(req.clinicId, { includeInactive: true });
    filter.clinic = { $in: clinics.length ? clinics : [req.clinicId] };
  }
  if (req.query.kind) filter.kind = req.query.kind;
  const items = await InventoryCategory.find(filter)
    .populate('assetAccount depreciationAccount accumDepreciationAccount expenseAccount incomeAccount', 'code name')
    .sort({ code: 1 });
  res.json(items);
};

/**
 * INHABILITAR / HABILITAR POR CATEGORÍA (nov-2026): todos los productos de la categoría —y de
 * sus subcategorías— en el catálogo de la empresa. Mismo efecto que hacerlo uno por uno.
 */
async function categoriaYDescendientes(rootId, clinics) {
  const ids = [String(rootId)];
  for (let i = 0; i < ids.length && i < 500; i += 1) {
    const hijas = await InventoryCategory.find({ parent: ids[i], clinic: { $in: clinics } }).select('_id').lean();
    hijas.forEach((h) => { if (!ids.includes(String(h._id))) ids.push(String(h._id)); });
  }
  return ids;
}

exports.setCategoryProductsDisabled = async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) return res.status(400).json({ message: 'Categoría no válida' });
    const catalogo = sisterClinicsSync(req.clinicId, { includeInactive: true });
    const clinics = catalogo.length ? catalogo : [String(req.clinicId)];
    const cat = await InventoryCategory.findOne({ _id: req.params.id, clinic: { $in: clinics } }).lean();
    if (!cat) return res.status(404).json({ message: 'Categoría no encontrada' });
    const disabled = req.body?.disabled === true || req.body?.disabled === 'true';
    const ids = await categoriaYDescendientes(cat._id, clinics);
    const r = await Product.updateMany(
      { clinic: { $in: clinics }, inventoryCategory: { $in: ids } },
      { $set: { disabled } },
    );
    // Puede cambiar qué servicios se ofrecen en la agenda.
    require('../utils/serviciosInventario').marcarServiciosPendientes();
    res.json({ disabled, modificados: r.modifiedCount, categorias: ids.length });
  } catch (e) { res.status(500).json({ message: e.message }); }
};

/** Cuántos productos tiene cada categoría y cuántos están inhabilitados. */
exports.categoryProductCounts = async (req, res) => {
  try {
    const catalogo = sisterClinicsSync(req.clinicId, { includeInactive: true });
    const clinics = (catalogo.length ? catalogo : [String(req.clinicId)]).map((id) => new mongoose.Types.ObjectId(id));
    const filas = await Product.aggregate([
      { $match: { clinic: { $in: clinics }, inventoryCategory: { $ne: null }, active: { $ne: false } } },
      { $group: { _id: '$inventoryCategory', total: { $sum: 1 }, inhabilitados: { $sum: { $cond: [{ $eq: ['$disabled', true] }, 1, 0] } } } },
    ]);
    res.json(Object.fromEntries(filas.map((f) => [String(f._id), { total: f.total, inhabilitados: f.inhabilitados }])));
  } catch (e) { res.status(500).json({ message: e.message }); }
};

/** Exporta los productos asignados directamente a una categoría del catálogo compartido. */
exports.exportCategoryItems = async (req, res) => {
  try {
    const mongoose = require('mongoose');
    if (!mongoose.isValidObjectId(req.params.id)) return res.status(400).json({ message: 'Categoría no válida' });
    const category = await InventoryCategory.findOne({ _id: req.params.id, clinic: req.clinicId }).lean();
    if (!category) return res.status(404).json({ message: 'Categoría no encontrada' });

    const { ensureCompanyCache, sisterClinicsSync } = require('../utils/companies');
    await ensureCompanyCache();
    const clinics = sisterClinicsSync(req.userClinicId || req.clinicId, { includeInactive: true });
    const products = await Product.find({
      clinic: { $in: clinics.length ? clinics : [req.clinicId] },
      inventoryCategory: category._id,
      active: { $ne: false },
      disabled: { $ne: true },
    }).populate('includedComponents.categories', 'name code')
      .populate('stockByClinic.clinic', 'name nombreComercial')
      .sort({ name: 1, code: 1 }).lean();

    const { newWorkbook, addSheet, sendWorkbook } = require('../utils/excelReport');
    const { calculateSaleLine } = require('../utils/tax');
    const costVisible = canReq(req, 'inventory.costs');
    const yesNo = (v) => v ? 'Sí' : 'No';
    const meta = [['Categoría', `${category.code} - ${category.name}`], ['Clase', category.kind], ['Ítems', products.length], ['Alcance', 'Ítems asignados directamente a esta categoría; excluye inhabilitados y eliminados']];
    const columns = [
      { header: 'Código', key: 'code', width: 18 },
      { header: 'Código de barras', key: 'barcode', width: 20 },
      { header: 'Nombre', key: 'name', width: 48 },
      { header: 'Descripción', key: 'description', width: 45 },
      { header: 'Tipo', key: 'type', width: 16 },
      { header: 'Categoría', key: 'category', width: 28 },
      { header: 'Unidad', key: 'unit', width: 15 },
      { header: 'Precio de venta activo', key: 'price', width: 20, money: true },
      { header: 'Tarifa tributaria', key: 'taxCategory', width: 18 },
      { header: 'IVA (%)', key: 'taxRate', width: 12, number: true },
      { header: 'Precio incluye IVA', key: 'includesVat', width: 19 },
      { header: 'Código IVA SRI', key: 'taxCode', width: 16 },
      { header: 'Tipo de descuento', key: 'discountType', width: 20 },
      { header: 'Valor de descuento', key: 'discountValue', width: 20, number: true },
      { header: 'Stock general', key: 'stock', width: 16, number: true },
      { header: 'Stock mínimo', key: 'minStock', width: 16, number: true },
      { header: 'Stock ilimitado', key: 'unlimited', width: 18 },
      { header: 'Método de costeo', key: 'costingMethod', width: 18 },
      { header: 'Controla lote', key: 'tracksLot', width: 16 },
      { header: 'Controla vencimiento', key: 'tracksExpiry', width: 21 },
      { header: 'Producto compuesto', key: 'composite', width: 19 },
      { header: 'Componentes por categoría', key: 'hasComponents', width: 25 },
      { header: 'Máximo de componentes', key: 'maxComponents', width: 23, number: true },
      { header: 'Categorías de componentes', key: 'componentCategories', width: 40 },
      { header: 'Ingreso diferido', key: 'deferredIncome', width: 19 },
      { header: 'Sesiones incluidas', key: 'sessionsIncluded', width: 19, number: true },
    ];
    if (costVisible) columns.push({ header: 'Costo promedio', key: 'averageCost', width: 19, money: true });
    const rows = products.map((p) => {
      const tax = calculateSaleLine({ product: p, quantity: 1, unitPrice: p.salePrice || 0 });
      return {
        code: p.code, barcode: p.barcode, name: p.name, description: p.description,
        type: p.category, category: category.name, unit: p.unit, price: p.salePrice,
        taxCategory: tax.taxCategory, taxRate: tax.taxRate,
        includesVat: yesNo(p.priceIncludesVat !== false), taxCode: tax.taxCodeSri,
        discountType: p.discountType === 'percentage' ? 'Porcentaje' : p.discountType === 'amount' ? 'Monto por unidad' : 'Sin descuento',
        discountValue: p.discountValue || 0, stock: p.unlimited ? null : p.stock,
        minStock: p.unlimited ? null : p.minStock, unlimited: yesNo(p.unlimited),
        costingMethod: p.costingMethod, tracksLot: yesNo(p.tracksLot), tracksExpiry: yesNo(p.tracksExpiry),
        composite: yesNo(p.isComposite), hasComponents: yesNo(p.includedComponents?.enabled),
        maxComponents: p.includedComponents?.enabled ? p.includedComponents.maxQuantity : null,
        componentCategories: (p.includedComponents?.categories || []).map((c) => c.name || c.code || '').filter(Boolean).join(', '),
        deferredIncome: yesNo(p.deferredIncome), sessionsIncluded: p.sessionsIncluded || 0,
        ...(costVisible ? { averageCost: p.averageCost } : {}),
      };
    });
    const priceRows = products.flatMap((p) => ((p.salePrices || []).length ? p.salePrices : [{ name: 'General', price: p.salePrice, active: true }])
      .map((price) => ({ code: p.code, name: p.name, priceName: price.name, price: price.price, active: yesNo(price.active) })));
    const wb = newWorkbook();
    addSheet(wb, { title: 'Ítems', meta, columns, rows });
    addSheet(wb, { title: 'Listas de precios', meta: [['Categoría', `${category.code} - ${category.name}`]], columns: [
      { header: 'Código', key: 'code', width: 18 }, { header: 'Nombre', key: 'name', width: 48 },
      { header: 'Lista de precio', key: 'priceName', width: 28 }, { header: 'Precio', key: 'price', width: 18, money: true },
      { header: 'Precio activo', key: 'active', width: 18 },
    ], rows: priceRows });
    const stockRows = products.flatMap((p) => (p.stockByClinic || []).map((s) => ({
      code: p.code, name: p.name, clinic: s.clinic?.nombreComercial || s.clinic?.name || 'Sucursal no disponible', stock: s.stock,
    })));
    addSheet(wb, { title: 'Stock por sucursal', meta: [['Categoría', `${category.code} - ${category.name}`]], columns: [
      { header: 'Código', key: 'code', width: 18 }, { header: 'Nombre', key: 'name', width: 48 },
      { header: 'Sucursal', key: 'clinic', width: 32 }, { header: 'Stock', key: 'stock', width: 16, number: true },
    ], rows: stockRows });
    await sendWorkbook(res, wb, 'items_categoria.xlsx');
  } catch (e) { if (!res.headersSent) res.status(500).json({ message: 'No se pudo exportar la categoría', error: e.message }); }
};
// Verifica que una cuenta exista, sea de la clínica y permita movimiento.
async function assertMovementAccount(clinicId, accountId, label) {
  if (!accountId) throw Object.assign(new Error(`Falta la ${label}`), { status: 400 });
  const acc = await ChartOfAccount.findOne({ _id: accountId, clinic: clinicId });
  if (!acc) throw Object.assign(new Error(`La ${label} no existe o no pertenece a la clínica`), { status: 400 });
  if (acc.allowsMovement === false) throw Object.assign(new Error(`La ${label} no permite movimiento`), { status: 400 });
}

/**
 * Valida una categoría de ACTIVO_FIJO antes de guardarla: cuenta de activo obligatoria
 * y de movimiento; si es depreciable, exige cuentas de depreciación, vida útil, %
 * residual y tipo de gasto. Evita guardar categorías que luego rompan compras/depreciación.
 */
async function validateAssetCategory(clinicId, cat) {
  await assertMovementAccount(clinicId, cat.assetAccount, 'cuenta de activo');
  const cfg = normalizeAssetConfig(cat);
  if (!cfg.noDepreciate) {
    await assertMovementAccount(clinicId, cat.depreciationAccount, 'cuenta de gasto de depreciación');
    await assertMovementAccount(clinicId, cat.accumDepreciationAccount, 'cuenta de depreciación acumulada');
    if (!(cfg.usefulLifeMonths > 0)) throw Object.assign(new Error('La vida útil (meses) debe ser mayor a 0'), { status: 400 });
    if (!(cfg.residualPercent >= 0 && cfg.residualPercent <= 100)) throw Object.assign(new Error('El % residual debe estar entre 0 y 100'), { status: 400 });
    if (!cat.expenseType) throw Object.assign(new Error('El tipo de gasto es obligatorio (Administrativo/Ventas/Costos/Otro)'), { status: 400 });
  }
}

/**
 * Categoría de SERVICIO: su única cuenta es la de INGRESO por venta (obligatoria y de
 * movimiento). No maneja inventario, costo ni depreciación. Se limpian esos campos para que
 * una categoría de servicio nunca arrastre cuentas de inventario/activo por error.
 */
async function validateServiceCategory(clinicId, cat) {
  await assertMovementAccount(clinicId, cat.incomeAccount, 'cuenta de ingreso');
}
// Anula los campos que una categoría de SERVICIO no usa (inventario/activo/depreciación).
const SERVICE_UNUSED_FIELDS = ['assetAccount', 'expenseAccount', 'depreciationAccount', 'accumDepreciationAccount', 'impairmentAssetAccount', 'impairmentExpenseAccount', 'depreciationRate', 'usefulLifeYears', 'usefulLifeMonths', 'residualPercent', 'noDepreciate'];

exports.createCategory = async (req, res) => {
  try {
    if (req.body.kind === 'ACTIVO_FIJO') await validateAssetCategory(req.clinicId, req.body);
    if (req.body.kind === 'SERVICIO') { await validateServiceCategory(req.clinicId, req.body); for (const k of SERVICE_UNUSED_FIELDS) delete req.body[k]; }
    const c = await InventoryCategory.create({ ...req.body, clinic: req.clinicId });
    res.status(201).json(c);
  } catch (e) { res.status(e.status || 400).json({ message: e.message }); }
};
exports.updateCategory = async (req, res) => {
  try {
    const c = await InventoryCategory.findOne({ _id: req.params.id, clinic: req.clinicId });
    if (!c) return res.status(404).json({ message: 'No encontrada' });
    const merged = { ...c.toObject(), ...req.body };
    if (merged.kind === 'ACTIVO_FIJO') await validateAssetCategory(req.clinicId, merged);
    if (merged.kind === 'SERVICIO') { await validateServiceCategory(req.clinicId, merged); for (const k of SERVICE_UNUSED_FIELDS) { req.body[k] = undefined; c[k] = undefined; } }
    Object.assign(c, req.body); await c.save(); res.json(c);
  } catch (e) { res.status(e.status || 400).json({ message: e.message }); }
};
exports.deleteCategory = async (req, res) => {
  const c = await InventoryCategory.findOne({ _id: req.params.id, clinic: req.clinicId });
  if (!c) return res.status(404).json({ message: 'No encontrada' });
  await c.deleteOne(); res.json({ message: 'Eliminada' });
};

// ----- Kardex -----
/**
 * Kardex VALORIZADO de un producto (motor único: `services/kardexService`).
 * query: { product (req), warehouse, type, from|startDate, to|endDate, sourceModel, lot }
 *
 * Lo calcula el servicio: saldo inicial anterior al rango, filas con unidades Y valor, costo
 * real (grabado / FIFO), fecha funcional y saldo acumulado. La pantalla y el Excel salen de
 * aquí, así que no pueden discrepar.
 */
exports.getKardex = async (req, res) => {
  try {
    const q = req.query;
    const data = await kardexService.buildKardex(req.companyClinicIds?.length ? req.companyClinicIds
      : req.userClinicId && String(req.userClinicId) !== String(req.clinicId)
        ? [req.clinicId, req.userClinicId] : req.clinicId, {
      product: q.product,
      warehouse: q.warehouse || null,
      type: q.type || null,
      from: q.from || q.startDate || null,
      to: q.to || q.endDate || null,
      sourceModel: q.sourceModel || null,
      lot: q.lot || null,
    });
    // Sin permiso de costos, los importes NO salen del servidor (no se ocultan en React).
    const final = canReq(req, 'inventory.costs') ? data : kardexService.stripCosts(data);
    // Compatibilidad con la pantalla actual, que lee `product` y `movements`.
    res.json({ ...final, product: final.producto, movements: final.rows });
  } catch (e) { res.status(e.status || 500).json({ message: e.message }); }
};

/** Excel del kardex: saldo inicial, movimientos valorizados, saldo final y totales conciliables. */
exports.kardexExcel = async (req, res) => {
  try {
    const q = req.query;
    const data = await kardexService.buildKardex(req.companyClinicIds?.length ? req.companyClinicIds
      : req.userClinicId && String(req.userClinicId) !== String(req.clinicId)
        ? [req.clinicId, req.userClinicId] : req.clinicId, {
      product: q.product,
      warehouse: q.warehouse || null,
      type: q.type || null,
      from: q.from || q.startDate || null,
      to: q.to || q.endDate || null,
      sourceModel: q.sourceModel || null,
      lot: q.lot || null,
    });
    // Sin permiso de costos, las columnas de dinero NO se escriben en el archivo.
    const conCostos = canReq(req, 'inventory.costs');
    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet('Kardex');
    ws.columns = [
      { header: 'Fecha', key: 'fecha', width: 12 },
      { header: 'Fecha estimada', key: 'estimada', width: 14 },
      { header: 'Movimiento', key: 'tipo', width: 12 },
      { header: 'Documento', key: 'doc', width: 18 },
      { header: 'Referencia', key: 'ref', width: 18 },
      { header: 'Bodega origen', key: 'origen', width: 16 },
      { header: 'Bodega destino', key: 'destino', width: 16 },
      { header: 'Entrada (u)', key: 'entQty', width: 12 },
      { header: 'Salida (u)', key: 'salQty', width: 12 },
      ...(conCostos ? [
        { header: 'Costo unitario', key: 'costo', width: 14 },
        { header: 'Valor entrada', key: 'entVal', width: 14 },
        { header: 'Valor salida', key: 'salVal', width: 14 },
      ] : []),
      { header: 'Saldo (u)', key: 'saldoQty', width: 12 },
      ...(conCostos ? [
        { header: 'Saldo ($)', key: 'saldoVal', width: 14 },
        { header: 'Costo promedio', key: 'prom', width: 14 },
      ] : []),
      { header: 'Asiento', key: 'asiento', width: 14 },
      { header: 'Usuario', key: 'usuario', width: 18 },
    ];
    ws.getRow(1).font = { bold: true, color: { argb: 'FFFFFFFF' } };
    ws.getRow(1).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF047857' } };

    // El kardex NO arranca en cero: la primera fila es el saldo que venía de antes.
    const inicial = ws.addRow({
      fecha: data.rango.from ? new Date(data.rango.from).toLocaleDateString('es-EC') : '',
      tipo: 'SALDO INICIAL',
      saldoQty: data.saldoInicial.qty,
      saldoVal: data.saldoInicial.value,
      prom: data.saldoInicial.unitCost,
    });
    inicial.font = { bold: true };

    for (const r of data.rows) {
      ws.addRow({
        fecha: new Date(r.date).toLocaleDateString('es-EC'),
        estimada: r.fechaEstimada ? 'SÍ (histórico sin fecha)' : '',
        tipo: r.esTraslado ? 'traslado' : r.type,
        doc: r.documento ? `${r.documento.model} ${String(r.documento.ref).slice(-6)}` : '',
        ref: r.referencia || r.motivo || '',
        origen: r.warehouse ? `${r.warehouse.code} ${r.warehouse.name}` : '',
        destino: r.toWarehouse ? `${r.toWarehouse.code} ${r.toWarehouse.name}` : '',
        entQty: r.entradaQty || 0,
        salQty: r.salidaQty || 0,
        costo: r.unitCost,
        entVal: r.entradaValor || 0,
        salVal: r.salidaValor || 0,
        saldoQty: r.saldoQty,
        saldoVal: r.saldoValor,
        prom: r.costoPromedio,
        asiento: r.journalEntry ? String(r.journalEntry).slice(-6) : '',
        usuario: r.usuario,
      });
    }

    const final = ws.addRow({
      tipo: 'SALDO FINAL',
      entQty: data.totales.entradasQty,
      salQty: data.totales.salidasQty,
      entVal: data.totales.entradasValor,
      salVal: data.totales.salidasValor,
      saldoQty: data.saldoFinal.qty,
      saldoVal: data.saldoFinal.value,
      prom: data.saldoFinal.unitCost,
    });
    final.font = { bold: true };
    if (conCostos) {
      ['costo', 'entVal', 'salVal', 'saldoVal', 'prom'].forEach((k) => { ws.getColumn(k).numFmt = '"$"#,##0.0000'; });
    }

    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', 'attachment; filename="kardex.xlsx"');
    await wb.xlsx.write(res);
    res.end();
  } catch (e) { res.status(e.status || 500).json({ message: e.message }); }
};

/**
 * NÚCLEO DEL TRASLADO (nov-2026): mueve las líneas de una bodega a otra dentro de `session`.
 * Lo usan el traslado directo y la aprobación de una SOLICITUD de traslado, para que los dos
 * dejen exactamente el mismo kardex, capas y asiento. El centro de costo es opcional: sin él
 * se usa el de cada bodega.
 */
async function moverEntreBodegas({ clinicId, userId, fromWarehouse, toWarehouse, lineas, fecha, reason, idemKey = null, costCenter = null }, session) {
  let entryCreated = false;
  // Bodegas de la EMPRESA (nov-2026): el traslado se puede pedir desde cualquier sucursal.
  const [fromWh, toWh] = await Promise.all([
    Warehouse.findOne({ _id: fromWarehouse, clinic: bodegasDeLaEmpresa(clinicId) }).session(session),
    Warehouse.findOne({ _id: toWarehouse, clinic: bodegasDeLaEmpresa(clinicId) }).session(session),
  ]);
  if (!fromWh || !toWh) throw Object.assign(new Error('Bodega no encontrada en la empresa'), { status: 404 });
  // Bodegas de sucursales distintas de la misma empresa (dic-2026: cada bodega es de su
  // sucursal y la de distribución reparte a todas). Solo un asiento entre cuentas contables
  // distintas de sucursales distintas no tiene un libro único donde ir: ese caso se rechaza.
  const cuentasDistintas = fromWh.chartAccount && toWh.chartAccount && String(fromWh.chartAccount) !== String(toWh.chartAccount);
  if (String(fromWh.clinic) !== String(toWh.clinic) && cuentasDistintas) {
    throw Object.assign(new Error('Las dos bodegas son de sucursales distintas y tienen cuentas contables distintas: el traslado no tiene un libro único. Usa la misma cuenta de inventario en ambas.'), { status: 400 });
  }
  // El asiento (si lo hay) va a la sucursal dueña de la bodega de origen. Cada capa y
  // movimiento queda con la sucursal de SU bodega (utils/sucursalDeBodega).
  const clinicEmpresa = clinicId;
  clinicId = fromWh.clinic;
  // Una bodega INACTIVA no recibe ni entrega traslados (nov-2026).
  for (const w of [fromWh, toWh]) {
    if (w.active === false) throw Object.assign(new Error(`La bodega "${w.name}" está inactiva: no se pueden hacer traslados con ella.`), { status: 400 });
  }

  // Centro de costo: el de la bodega es una PROPUESTA. Si el usuario eligió otro (la UI le
  // avisa de la diferencia), se registra el que REALMENTE usó, que es lo que manda.
  const ccElegido = costCenter
    ? await CostCenter.findOne({ _id: costCenter, clinic: bodegasDeLaEmpresa(clinicEmpresa) }).session(session)
    : null;
  if (costCenter && !ccElegido) {
    throw Object.assign(new Error('El centro de costo no existe en esta clínica'), { status: 400 });
  }
  const ccSalida = ccElegido?._id || fromWh.costCenter || null;
  const ccEntrada = ccElegido?._id || toWh.costCenter || null;

  const transferGroup = new mongoose.Types.ObjectId();
  const referencia = idemKey ? `IDEM:${idemKey}` : `TR-${String(transferGroup).slice(-6)}`;
  const salidas = [];
  let costoTotal = 0;

  for (const linea of lineas) {
    const { product, quantity: qty } = linea;
    const prod = await Product.findOne({ _id: product, clinic: require('../utils/catalogoEmpresa').filtroCatalogo(clinicId) }).session(session);
    if (!prod) throw Object.assign(new Error('Producto no encontrado'), { status: 404 });
    // Un compuesto no tiene stock propio (sale de su producto base por su composición fija).
    if (prod.isComposite) {
      throw Object.assign(new Error(`"${prod.name}" es un producto compuesto: no tiene stock propio. Traslada su producto base.`), { status: 400 });
    }

    // Capas vivas en la bodega de origen, en orden FIFO.
    // Por bodega (sus capas llevan la sucursal de la bodega, no la de quien traslada).
    const layers = await InventoryLayer.find({
      product, warehouse: fromWarehouse, qtyRemaining: { $gt: 0 },
    }).sort({ date: 1, createdAt: 1 }).session(session);

    const { plan, totalCost, shortfall } = kardex.planConsumption(layers, qty);
    if (shortfall > 0.00001) {
      throw Object.assign(
        new Error(`Stock insuficiente de "${prod.name}" en ${fromWh.name}: faltan ${kardex.round4(shortfall)}`),
        { status: 400 }
      );
    }

    const byId = new Map(layers.map((l) => [String(l._id), l]));
    for (const p of plan) {
      const layer = byId.get(String(p.layerId));
      if (!layer) continue;
      // Descuenta de la capa de origen.
      layer.qtyRemaining = kardex.round4(layer.qtyRemaining - p.qty);
      if (layer.qtyRemaining <= 0.00001) { layer.qtyRemaining = 0; layer.exhausted = true; }
      await layer.save({ session });
      // Recrea una capa equivalente en la bodega de destino, preservando costo,
      // lote, vencimiento y fecha (para mantener el orden/edad FIFO).
      await kardex.receiveStock({
        clinicId: clinicId, product, warehouse: toWarehouse,
        lot: layer.lot || '', expiryDate: layer.expiryDate || null,
        quantity: p.qty, unitCost: layer.unitCost, date: layer.date,
        sourceModel: 'Transfer', sourceRef: layer._id, userId: userId,
      }, session);
    }

    const cost = kardex.round2(totalCost);
    costoTotal += cost;

    // Saldos por bodega DESPUÉS del traslado (de las capas, que son la fuente real: nunca de
    // `Product.stock`, que es global y no dice nada de una bodega).
    const [saldoOrigen, saldoDestino] = await Promise.all([
      kardex.currentStock({ clinicId: clinicId, product, warehouse: fromWarehouse }, session),
      kardex.currentStock({ clinicId: clinicId, product, warehouse: toWarehouse }, session),
    ]);

    // DOS patas con el mismo `transferGroup`: la salida de la bodega origen y la entrada en la
    // destino. Antes había un solo movimiento al que el kardex daba signo 0, así que el
    // traslado no aparecía NI en el origen NI en el destino. El costo es el de las capas
    // trasladadas: un traslado no puede generar utilidad ni usar el precio de venta.
    const comun = {
      clinic: clinicId,
      product,
      type: 'traslado',
      quantity: qty,
      unitCost: qty > 0 ? kardex.round4(cost / qty) : 0,
      totalCost: cost,
      transferGroup,
      movementDate: fecha,
      dateSource: 'DOCUMENTO',
      reason: reason || 'Traslado entre bodegas',
      // La clave de idempotencia se guarda en la referencia: un reintento la reconoce.
      reference: referencia,
      sourceModel: 'InventoryMovement',
      createdBy: userId,
    };

    const [salida] = await InventoryMovement.create([{
      ...comun,
      warehouse: fromWarehouse,
      toWarehouse,
      balanceAfter: saldoOrigen.qty,
      costCenter: ccSalida,
    }], { session });
    const [entrada] = await InventoryMovement.create([{
      ...comun,
      warehouse: toWarehouse,          // la pata de ENTRADA vive en la bodega destino
      toWarehouse: null,
      balanceAfter: saldoDestino.qty,
      costCenter: ccEntrada,
      sourceRef: salida._id,           // vínculo salida ↔ entrada
    }], { session });
    await InventoryMovement.updateOne({ _id: salida._id }, { $set: { sourceRef: entrada._id } }, { session });
    salidas.push(salida._id);
  }

  // UN solo asiento por traslado (no uno por línea): es un único documento.
  const fromAcc = fromWh?.chartAccount ? String(fromWh.chartAccount) : null;
  const toAcc = toWh?.chartAccount ? String(toWh.chartAccount) : null;
  if (costoTotal > 0 && fromAcc && toAcc && fromAcc !== toAcc) {
    const detalle = lineas.length === 1 ? '1 producto' : `${lineas.length} productos`;
    const entry = await createEntry({
      clinicId: clinicId,
      date: fecha,
      description: `Traslado de ${detalle} de ${fromWh.name} a ${toWh.name}`,
      source: 'TRASLADO',
      sourceModel: 'InventoryMovement',
      sourceRef: salidas[0],
      sourceAction: `TRANSFER:${transferGroup}`,   // idempotente por traslado
      lines: [
        { account: toWh.chartAccount, debit: costoTotal, credit: 0, description: `Entrada a bodega ${toWh.name}`, costCenter: ccEntrada },
        { account: fromWh.chartAccount, debit: 0, credit: costoTotal, description: `Salida de bodega ${fromWh.name}`, costCenter: ccSalida },
      ],
      userId: userId,
      session,
    });
    entryCreated = true;
    await InventoryMovement.updateMany(
      { transferGroup },
      { $set: { journalEntry: entry._id } },
      { session }
    );
  }
  return { transferGroup, salidas, costoTotal: kardex.round2(costoTotal), entryCreated };
}

/**
 * Traslado de stock entre bodegas — de UNO o VARIOS productos en un mismo documento.
 *
 * body: { fromWarehouse, toWarehouse, date, reason, costCenter,
 *         items: [{ product, quantity }] }
 * Se acepta también la forma antigua de un solo producto ({ product, quantity }).
 *
 * Mueve realmente las capas de inventario (kardex): consume FIFO de la bodega de
 * origen y recrea capas equivalentes (mismo costo, lote y vencimiento) en la de
 * destino, de modo que el valor del inventario y la trazabilidad se conservan.
 * El stock global del producto no cambia (solo se reubica).
 *
 * TODO EL TRASLADO ES UNA SOLA OPERACIÓN: las líneas comparten `transferGroup` y se
 * graban dentro de la misma transacción. Si una sola línea no tiene stock suficiente,
 * NO se mueve nada (no puede quedar medio traslado hecho).
 *
 * Impacto contable: si ambas bodegas tienen cuenta contable asignada y son
 * DISTINTAS, genera UN asiento de reclasificación por el costo total trasladado
 * (débito inventario destino, crédito inventario origen). Si comparten cuenta (o no
 * tienen), el traslado es solo movimiento de kardex, sin asiento financiero.
 */
exports.transferStock = async (req, res) => {
  const idemKey = readIdempotencyKey(req);
  try {
    const { fromWarehouse, toWarehouse, reason } = req.body;
    // Forma nueva (varias líneas) y forma antigua (un producto suelto) conviven: la
    // pantalla vieja y las integraciones que ya llamaban a este endpoint siguen igual.
    const crudas = Array.isArray(req.body.items) && req.body.items.length
      ? req.body.items
      : [{ product: req.body.product, quantity: req.body.quantity }];

    if (!fromWarehouse || !toWarehouse) return res.status(400).json({ message: 'Indica la bodega de origen y la de destino' });
    if (String(fromWarehouse) === String(toWarehouse)) return res.status(400).json({ message: 'Las bodegas deben ser distintas' });

    const lineas = [];
    const vistos = new Set();
    for (const it of crudas) {
      if (!it?.product) return res.status(400).json({ message: 'Cada línea necesita un producto' });
      const qty = kardex.round4(it.quantity);
      if (!(qty > 0)) return res.status(400).json({ message: 'La cantidad de cada producto debe ser mayor que cero' });
      const key = String(it.product);
      // Repetir el producto partiría el mismo stock en dos líneas y confundiría el
      // control de existencias: se pide sumarlo en una sola.
      if (vistos.has(key)) return res.status(400).json({ message: 'Hay un producto repetido en el traslado: júntalo en una sola línea' });
      vistos.add(key);
      lineas.push({ product: key, quantity: qty });
    }

    // Fecha FUNCIONAL del traslado (la del documento), no la de grabación.
    const fecha = kardexService.parseLocalDate(req.body.date) || new Date();

    // Reintento: la misma clave devuelve el traslado ya hecho en vez de moverlo dos veces.
    if (idemKey) {
      const previo = await InventoryMovement.find({
        clinic: bodegasDeLaEmpresa(req.clinicId), type: 'traslado', reference: `IDEM:${idemKey}`, toWarehouse: { $ne: null },
      }).populate('warehouse toWarehouse', 'code name').populate('product', 'code name');
      if (previo.length) {
        return res.json({
          ...previo[0].toObject(),   // compatibilidad con quien leía el movimiento suelto
          idempotentReplay: true,
          transferGroup: previo[0].transferGroup,
          lines: previo.length,
          totalCost: kardex.round2(previo.reduce((s, m) => s + Number(m.totalCost || 0), 0)),
          movements: previo.map((m) => m.toObject()),
        });
      }
    }

    const resultado = await runInTransaction((session) => moverEntreBodegas({
      clinicId: req.clinicId, userId: req.user._id, fromWarehouse, toWarehouse, lineas, fecha,
      reason, idemKey, costCenter: req.body.costCenter || null,
    }, session));
    const entryCreated = resultado.entryCreated;

    const movs = await InventoryMovement.find({ _id: { $in: resultado.salidas } })
      .populate('warehouse toWarehouse', 'code name')
      .populate('product', 'code name');
    res.status(201).json({
      // Compatibilidad: quien esperaba el movimiento suelto lo sigue recibiendo… (va
      // primero para que los campos del traslado completo manden sobre los de la línea,
      // p.ej. `totalCost`, que en el movimiento es solo el de ESA línea).
      ...(movs[0]?.toObject() || {}),
      // …y encima, el traslado completo.
      transferGroup: resultado.transferGroup,
      lines: movs.length,
      totalCost: resultado.costoTotal,
      movements: movs.map((m) => m.toObject()),
      journalEntryCreated: entryCreated,
    });
  } catch (e) { res.status(e.status || 400).json({ message: e.message }); }
};

/**
 * Existencias por bodega: para cada producto con capas vivas, el stock y valor en
 * cada bodega (incluida la pseudo-bodega "Sin bodega" para capas sin asignar).
 * query opcional: { warehouse } para filtrar a una sola bodega.
 */
exports.moverEntreBodegas = moverEntreBodegas;

exports.warehouseStock = async (req, res) => {
  try {
    // Los deficit historicos no son disponibilidad FIFO, pero deben verse en el reporte.
    // Las bodegas son de la EMPRESA (nov-2026): sus existencias se ven desde cualquier sucursal.
    // Antes se recortaba a la sucursal y, en las ligadas a un centro, a las bodegas de ese
    // centro: la página de Bodegas listaba todas pero mostraba las demás en cero.
    const match = { clinic: bodegasDeLaEmpresa(req.clinicId), qtyRemaining: { $ne: 0 } };
    if (req.query.warehouse) match.warehouse = new (require('mongoose').Types.ObjectId)(req.query.warehouse);
    else if (req.query.costCenter) {
      match.warehouse = { $in: await Warehouse.find({ costCenter: req.query.costCenter }).distinct('_id') };
    }
    const rows = await InventoryLayer.aggregate([
      { $match: match },
      { $group: {
        _id: { product: '$product', warehouse: '$warehouse' },
        qty: { $sum: '$qtyRemaining' },
        value: { $sum: { $multiply: ['$qtyRemaining', '$unitCost'] } },
      } },
      { $group: {
        _id: '$_id.product',
        warehouses: { $push: { warehouse: '$_id.warehouse', qty: '$qty', value: '$value' } },
        totalQty: { $sum: '$qty' },
        totalValue: { $sum: '$value' },
      } },
    ]);
    // STOCK EN CERO TAMBIÉN (nov-2026): los productos inventariables del catálogo sin capas
    // vivas no salían. Se agregan con 0 para que se vean (y se puedan buscar) en cada bodega.
    const catalogo = sisterClinicsSync(req.clinicId, { includeInactive: true });
    const inventariables = await Product.find({
      clinic: { $in: (catalogo.length ? catalogo : [String(req.clinicId)]).map((id) => new mongoose.Types.ObjectId(id)) },
      active: { $ne: false },
      disabled: { $ne: true },
      unlimited: { $ne: true },
      category: { $nin: ['servicio', 'programa'] },
      isComposite: { $ne: true },
    }).select('_id').lean();
    const conCapas = new Set(rows.map((r) => String(r._id)));
    for (const p of inventariables) {
      if (!conCapas.has(String(p._id))) rows.push({ _id: p._id, warehouses: [], totalQty: 0, totalValue: 0 });
    }
    const productIds = rows.map((r) => r._id);
    const products = await Product.find({ _id: { $in: productIds } }).select('code name unit category barcode isComposite disabled').lean();
    const prodMap = new Map(products.map((p) => [String(p._id), p]));
    // PRODUCTOS COMPUESTOS FUERA (nov-2026): «DMSO PLUS 10ML» y «25ML» salen del frasco de
    // 50ML (su composición fija); en la percha solo existe el de 50ML. En bodegas y tomas
    // físicas se ve únicamente el producto real, para no contar tres veces lo mismo.
    // Tampoco los INHABILITADOS (nov-2026): no se venden ni se cuentan en la toma física.
    const compuestos = new Set(products.filter((p) => p.isComposite || p.disabled).map((p) => String(p._id)));
    if (compuestos.size) {
      for (let i = rows.length - 1; i >= 0; i--) if (compuestos.has(String(rows[i]._id))) rows.splice(i, 1);
    }
    const warehouses = await Warehouse.find({ _id: { $in: rows.flatMap((r) => r.warehouses.map((w) => w.warehouse).filter(Boolean)) } })
      .select('code name').lean();
    const whMap = new Map(warehouses.map((w) => [String(w._id), w]));
    const out = rows.map((r) => ({
      product: prodMap.get(String(r._id)) || { _id: r._id },
      totalQty: kardex.round4(r.totalQty),
      totalValue: kardex.round2(r.totalValue),
      warehouses: r.warehouses
        .map((w) => ({
          warehouse: w.warehouse ? (whMap.get(String(w.warehouse)) || { _id: w.warehouse }) : null,
          qty: kardex.round4(w.qty),
          value: kardex.round2(w.value),
        }))
        .sort((a, b) => (a.warehouse?.code || '~').localeCompare(b.warehouse?.code || '~')),
    })).sort((a, b) => (a.product.name || '').localeCompare(b.product.name || ''));
    const paging = require('../utils/listPage').listPage(req.query);
    if (paging) {
      const summary = new Map();
      for (const row of out) for (const w of row.warehouses) {
        const key = String(w.warehouse?._id || '__sin__');
        if (!summary.has(key)) summary.set(key, { key, warehouse: w.warehouse, qty: 0, productos: 0 });
        const item = summary.get(key);
        item.qty += w.qty;
        if (w.qty) item.productos += 1;
      }
      const q = String(req.query.q || '').trim().toLocaleLowerCase();
      const filtered = q ? out.filter((r) => `${r.product.name || ''} ${r.product.code || ''} ${r.product.barcode || ''}`.toLocaleLowerCase().includes(q)) : out;
      return res.json({ ...require('../utils/listPage').pageResult(filtered.slice(paging.skip, paging.skip + paging.limit), filtered.length, paging),
        stats: { warehouses: [...summary.values()].map((w) => ({ ...w, qty: kardex.round4(w.qty) })), products: out.length } });
    }
    res.json(out);
  } catch (e) { res.status(500).json({ message: e.message }); }
};

/**
 * STOCK DE LA TOMA FÍSICA (nov-2026): lo último que se CONTÓ de cada producto en cada bodega
 * (la toma más reciente no anulada donde ese producto se contó de verdad). Lo usa el traslado
 * para enseñar, junto al stock del sistema, lo que había en la percha. Query: warehouse?.
 */
exports.physicalStock = async (req, res) => {
  try {
    // Bodegas de la EMPRESA (nov-2026): lo contado se ve desde cualquier sucursal, como sus existencias.
    const filtro = { clinic: bodegasDeLaEmpresa(req.clinicId), status: { $ne: 'ANULADO' }, warehouse: { $ne: null } };
    if (req.query.warehouse && mongoose.isValidObjectId(req.query.warehouse)) filtro.warehouse = req.query.warehouse;
    const tomas = await PhysicalCount.find(filtro)
      .select('code date status warehouse items.product items.countedQty items.counted')
      .sort({ date: -1, createdAt: -1 })
      .limit(200)
      .lean();
    const visto = new Set();
    const out = [];
    for (const t of tomas) {
      for (const it of t.items || []) {
        if (!it.counted) continue;
        const k = `${it.product}|${t.warehouse}`;
        if (visto.has(k)) continue;
        visto.add(k);
        out.push({
          product: String(it.product), warehouse: String(t.warehouse),
          qty: kardex.round4(Number(it.countedQty) || 0), date: t.date, code: t.code, status: t.status,
        });
      }
    }
    res.json(out);
  } catch (e) { res.status(500).json({ message: e.message }); }
};

/**
 * MOVIMIENTO POR FECHAS (nov-2026). Como la hoja que llevan a mano: un producto por fila y una
 * columna por fecha de corte (día, semana o mes), con LOS DOS inventarios:
 *   · Sistema — el saldo del kardex al cierre de ese corte (en la bodega elegida, o consolidado);
 *   · Físico  — lo contado en una toma física de ese período (si la hubo).
 * Además, en todo el rango: entradas, salidas y número de movimientos, para ordenar por lo que
 * más (o menos) se mueve: qué hay que vender más y qué hay que comprar más.
 *
 * Query: warehouse?, from, to (YYYY-MM-DD), step = dia | semana | mes, q?, category?,
 *        orden = movimiento_desc | movimiento_asc | salidas_desc | salidas_asc | nombre,
 *        format = xlsx (descarga el Excel).
 */
const PASOS = { dia: 1, semana: 7 };
function cortesDeFechas(from, to, step) {
  const cortes = [];
  const fin = kardexService.parseLocalDate(to);
  let d = kardexService.parseLocalDate(from);
  if (!d || !fin || d > fin) return cortes;
  while (d <= fin && cortes.length < 60) {
    let cierre;
    if (step === 'mes') cierre = new Date(d.getFullYear(), d.getMonth() + 1, 0);
    else cierre = new Date(d.getFullYear(), d.getMonth(), d.getDate() + (PASOS[step] || 7) - 1);
    if (cierre > fin) cierre = new Date(fin);
    cortes.push({ desde: new Date(d), hasta: new Date(cierre.getFullYear(), cierre.getMonth(), cierre.getDate(), 23, 59, 59, 999) });
    d = new Date(cierre.getFullYear(), cierre.getMonth(), cierre.getDate() + 1);
  }
  return cortes;
}
const ddmm = (d) => `${String(d.getDate()).padStart(2, '0')}/${String(d.getMonth() + 1).padStart(2, '0')}/${d.getFullYear()}`;

exports.stockHistory = async (req, res) => {
  try {
    const hoy = new Date();
    const ymd = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    const from = req.query.from || ymd(new Date(hoy.getFullYear(), hoy.getMonth() - 1, hoy.getDate()));
    const to = req.query.to || ymd(hoy);
    const step = ['dia', 'semana', 'mes'].includes(req.query.step) ? req.query.step : 'semana';
    const cortes = cortesDeFechas(from, to, step);
    if (!cortes.length) return res.status(400).json({ message: 'Revisa las fechas: «desde» no puede ser posterior a «hasta».' });
    const warehouse = req.query.warehouse && mongoose.isValidObjectId(req.query.warehouse) ? String(req.query.warehouse) : null;

    // Mismo alcance que «Existencias por bodega».
    const clinics = (req.companyClinicIds?.length ? req.companyClinicIds
      : req.userClinicId && String(req.userClinicId) !== String(req.clinicId) ? [req.clinicId, req.userClinicId] : [req.clinicId])
      .map((id) => new mongoose.Types.ObjectId(String(id)));
    const catalogo = sisterClinicsSync(req.clinicId, { includeInactive: true });
    const filtroProd = {
      clinic: { $in: (catalogo.length ? catalogo : [String(req.clinicId)]).map((id) => new mongoose.Types.ObjectId(id)) },
      active: { $ne: false }, disabled: { $ne: true }, unlimited: { $ne: true },
      category: { $nin: ['servicio', 'programa'] }, isComposite: { $ne: true },
    };
    if (req.query.category && mongoose.isValidObjectId(req.query.category)) filtroProd.inventoryCategory = req.query.category;
    const q = String(req.query.q || '').trim();
    if (q) {
      const rx = new RegExp(q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
      filtroProd.$or = [{ name: rx }, { code: rx }, { barcode: rx }];
    }
    const productos = await Product.find(filtroProd).select('code name unit barcode').sort({ name: 1 }).lean();
    const ids = productos.map((p) => p._id);

    // Movimientos hasta el último corte (los anteriores al rango dan el saldo de arranque).
    const movFiltro = { clinic: { $in: clinics }, product: { $in: ids } };
    if (warehouse) movFiltro.$or = [{ warehouse }, { toWarehouse: warehouse }];
    else if (req.costCenterScope) {
      movFiltro.warehouse = { $in: await Warehouse.find({ costCenter: req.costCenterScope }).distinct('_id') };
    }
    const movs = await InventoryMovement.find(movFiltro)
      .select('product type quantity warehouse toWarehouse movementDate createdAt').lean();
    const ultimo = cortes[cortes.length - 1].hasta;
    const inicioRango = cortes[0].desde;
    const porProducto = new Map(ids.map((id) => [String(id), { deltas: [], entradas: 0, salidas: 0, movimientos: 0 }]));
    for (const m of movs) {
      const { date } = kardexService.effectiveDate(m);
      if (!date || date > ultimo) continue;
      const qty = kardexService.signedQty(m, warehouse);
      if (!qty) continue;
      const acc = porProducto.get(String(m.product));
      if (!acc) continue;
      acc.deltas.push({ date, qty });
      if (date >= inicioRango) {
        acc.movimientos += 1;
        if (qty > 0) acc.entradas = kardex.round4(acc.entradas + qty);
        else acc.salidas = kardex.round4(acc.salidas - qty);
      }
    }

    // Tomas físicas del rango (no anuladas): lo contado, en el corte donde cae su fecha.
    const tomas = await PhysicalCount.find({
      clinic: { $in: clinics }, status: { $ne: 'ANULADO' },
      date: { $gte: inicioRango, $lte: ultimo },
      ...(warehouse ? { warehouse } : {}),
    }).select('date warehouse items.product items.countedQty items.counted').sort({ date: 1 }).lean();
    const contado = new Map(); // `${prod}|${corte}|${bodega}` → qty (la toma más reciente gana)
    for (const t of tomas) {
      const ci = cortes.findIndex((c) => t.date >= c.desde && t.date <= c.hasta);
      if (ci < 0) continue;
      for (const it of t.items || []) {
        if (!it.counted) continue;
        contado.set(`${it.product}|${ci}|${t.warehouse || ''}`, Number(it.countedQty) || 0);
      }
    }
    const fisicoDe = new Map(); // `${prod}|${corte}` → suma de bodegas
    for (const [k, v] of contado) {
      const [p, ci] = k.split('|');
      const kk = `${p}|${ci}`;
      fisicoDe.set(kk, kardex.round4((fisicoDe.get(kk) || 0) + v));
    }

    let filas = productos.map((p) => {
      const acc = porProducto.get(String(p._id));
      acc.deltas.sort((a, b) => a.date - b.date);
      const saldos = [];
      let i = 0;
      let saldo = 0;
      for (const c of cortes) {
        while (i < acc.deltas.length && acc.deltas[i].date <= c.hasta) { saldo = kardex.round4(saldo + acc.deltas[i].qty); i += 1; }
        saldos.push(saldo);
      }
      return {
        product: { _id: p._id, code: p.code, name: p.name, unit: p.unit },
        sistema: saldos,
        fisico: cortes.map((_, ci) => (fisicoDe.has(`${p._id}|${ci}`) ? fisicoDe.get(`${p._id}|${ci}`) : null)),
        entradas: acc.entradas, salidas: acc.salidas, movimientos: acc.movimientos,
      };
    });
    const orden = String(req.query.orden || 'movimiento_desc');
    const porNombre = (a, b) => String(a.product.name).localeCompare(String(b.product.name));
    const ordenes = {
      movimiento_desc: (a, b) => b.movimientos - a.movimientos || b.salidas - a.salidas || porNombre(a, b),
      movimiento_asc: (a, b) => a.movimientos - b.movimientos || a.salidas - b.salidas || porNombre(a, b),
      salidas_desc: (a, b) => b.salidas - a.salidas || porNombre(a, b),
      salidas_asc: (a, b) => a.salidas - b.salidas || porNombre(a, b),
      nombre: porNombre,
    };
    filas = filas.sort(ordenes[orden] || ordenes.movimiento_desc);
    const etiquetas = cortes.map((c) => ({ desde: c.desde, hasta: c.hasta, label: ddmm(c.hasta) }));

    if (req.query.format === 'xlsx') {
      const wb = new ExcelJS.Workbook();
      const ws = wb.addWorksheet('Movimiento por fechas', { views: [{ state: 'frozen', xSplit: 2, ySplit: 2 }] });
      const wh = warehouse ? await Warehouse.findById(warehouse).select('code name').lean() : null;
      ws.addRow([`Bodega: ${wh ? `${wh.code} - ${wh.name}` : 'Todas'} · del ${ddmm(cortes[0].desde)} al ${ddmm(new Date(ultimo))} · cortes por ${step}`]);
      const cab = ['Código', 'Producto'];
      etiquetas.forEach((e) => cab.push(`${e.label} Existencias`));
      cab.push('Entradas', 'Salidas', 'Movimientos');
      ws.addRow(cab);
      ws.getRow(2).font = { bold: true };
      ws.getRow(2).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFD1FAE5' } };
      ws.getColumn(1).width = 14;
      ws.getColumn(2).width = 40;
      for (const f of filas) {
        const fila = [f.product.code, f.product.name];
        f.sistema.forEach((s) => fila.push(s));
        fila.push(f.entradas, f.salidas, f.movimientos);
        ws.addRow(fila);
      }
      res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
      res.setHeader('Content-Disposition', `attachment; filename="movimiento_por_fechas_${from}_${to}.xlsx"`);
      await wb.xlsx.write(res);
      return res.end();
    }
    res.json({ cortes: etiquetas, filas, step, from, to, warehouse });
  } catch (e) { res.status(500).json({ message: e.message }); }
};

/**
 * Historial de traslados entre bodegas (más recientes primero).
 *
 * Un traslado son DOS movimientos por producto (salida y entrada); aquí solo se leen las
 * patas de SALIDA, que son las que llevan `toWarehouse` y por tanto saben de dónde a dónde
 * fue cada cosa. Además se AGRUPAN por `transferGroup`, porque un traslado puede llevar
 * varios productos en el mismo documento y el usuario lo piensa como uno solo.
 *
 * Filtros opcionales: `from`/`to` (fechas), `warehouse` (aparece como origen o destino),
 * `product` y `q` (texto libre sobre producto, bodegas, motivo o referencia).
 *
 * Sigue devolviendo un ARRAY; cada fila es un traslado con sus `items[]`.
 */
exports.listTransfers = async (req, res) => {
  try {
    // Traslados entre bodegas de la EMPRESA (nov-2026): se ven desde cualquier sucursal.
    const filtro = { clinic: bodegasDeLaEmpresa(req.clinicId), type: 'traslado', toWarehouse: { $ne: null } };
    // La fecha que vale es la FUNCIONAL del documento; las filas viejas no la tienen y
    // caen en `createdAt` (misma regla que usa el kardex).
    const desde = kardexService.parseLocalDate(req.query.from);
    const hasta = kardexService.parseLocalDate(req.query.to);
    if (desde || hasta) {
      const rango = {};
      if (desde) rango.$gte = desde;
      if (hasta) rango.$lte = new Date(new Date(hasta).setHours(23, 59, 59, 999));
      filtro.$or = [{ movementDate: rango }, { movementDate: null, createdAt: rango }];
    }
    if (req.query.warehouse) {
      const w = req.query.warehouse;
      const porBodega = [{ warehouse: w }, { toWarehouse: w }];
      // Se combina con el rango sin pisarlo (dos `$or` en el mismo objeto se anulan).
      if (filtro.$or) { filtro.$and = [{ $or: filtro.$or }, { $or: porBodega }]; delete filtro.$or; }
      else filtro.$or = porBodega;
    }
    if (req.query.product) filtro.product = req.query.product;

    const limite = Math.min(Number(req.query.limit) || 300, 1000);
    const items = await InventoryMovement.find(filtro)
      .populate('product', 'code name unit')
      .populate('warehouse toWarehouse', 'code name')
      .populate('createdBy', 'name')
      .sort({ movementDate: -1, createdAt: -1 })
      .limit(limite)
      .lean();

    const q = String(req.query.q || '').trim().toLowerCase();
    const coincide = (m) => !q || [
      m.product?.name, m.product?.code, m.warehouse?.name, m.toWarehouse?.name, m.reason, m.reference,
    ].some((v) => String(v || '').toLowerCase().includes(q));

    // Agrupación por documento. Los traslados anteriores a los multi-producto no tienen
    // `transferGroup` compartido, así que cada uno queda como su propio documento.
    const porGrupo = new Map();
    for (const m of items) {
      if (!coincide(m)) continue;
      const key = String(m.transferGroup || m._id);
      if (!porGrupo.has(key)) {
        porGrupo.set(key, {
          _id: key,
          transferGroup: m.transferGroup || null,
          date: m.movementDate || m.createdAt,
          createdAt: m.createdAt,
          reference: m.reference || '',
          reason: m.reason || '',
          fromWarehouse: m.warehouse || null,
          toWarehouse: m.toWarehouse || null,
          createdBy: m.createdBy || null,
          journalEntry: m.journalEntry || null,
          items: [],
          totalQty: 0,
          totalCost: 0,
        });
      }
      const g = porGrupo.get(key);
      g.items.push({
        movementId: m._id,
        product: m.product || null,
        quantity: m.quantity,
        unitCost: m.unitCost,
        totalCost: m.totalCost,
        balanceAfter: m.balanceAfter,
      });
      g.totalQty = kardex.round4(g.totalQty + Number(m.quantity || 0));
      g.totalCost = kardex.round2(g.totalCost + Number(m.totalCost || 0));
    }
    res.json([...porGrupo.values()]);
  } catch (e) { res.status(500).json({ message: e.message }); }
};

// ----- Toma física -----

/** Sucursales cuyo catálogo comparte esta (la empresa); sin mapa de empresas, solo ella. */
const catalogoDeEmpresa = (clinicId) => {
  const ids = sisterClinicsSync(String(clinicId), { includeInactive: true });
  return (ids.length ? ids : [String(clinicId)]).map((id) => new mongoose.Types.ObjectId(String(id)));
};

/**
 * Una toma sin permiso de costos viaja SIN importes: el contador físico cuenta unidades, no
 * necesita saber cuánto vale cada cosa. Se omite en el servidor, no en la pantalla.
 */
function countForRole(req, pc) {
  const doc = pc.toObject ? pc.toObject() : pc;
  if (Array.isArray(doc.managedProducts) && Array.isArray(doc.items)) {
    doc.selectionSummary = {
      toCount: doc.items.filter((it) => !it.automaticZero).length,
      pending: doc.items.filter((it) => !it.automaticZero && !it.counted).length,
      automaticZeros: doc.items.filter((it) => it.automaticZero).length,
      zerosWithStock: doc.items.filter((it) => it.automaticZero && it.systemQty !== 0).length,
    };
  }
  if (canReq(req, 'inventory.costs')) return doc;
  return {
    ...doc,
    costsHidden: true,
    items: (doc.items || []).map((it) => ({ ...it, unitCost: null, adjustmentValue: null })),
  };
}

exports.listCounts = async (req, res) => {
  const filter = { clinic: req.clinicId };
  if (req.query.warehouse) filter.warehouse = req.query.warehouse;
  const paging = require('../utils/listPage').listPage(req.query);
  const query = PhysicalCount.find(filter)
    .populate('warehouse', 'code name')
    .populate('category', 'code name')
    .populate('responsible confirmedBy', 'name')
    .sort({ date: -1, _id: -1 });
  if (paging || req.query.summary === '1') query.select('-items');
  if (paging) {
    const [items, total] = await Promise.all([query.skip(paging.skip).limit(paging.limit).lean(), PhysicalCount.countDocuments(filter)]);
    return res.json(require('../utils/listPage').pageResult(items.map((c) => countForRole(req, c)), total, paging));
  }
  res.json((await query).map((c) => countForRole(req, c)));
};

exports.getCount = async (req, res) => {
  const count = await PhysicalCount.findOne({ _id: req.params.id, clinic: req.clinicId })
    .populate('warehouse', 'code name').populate('category', 'code name').populate('responsible confirmedBy', 'name');
  if (!count) return res.status(404).json({ message: 'Toma no encontrada' });
  if (count.status === 'BORRADOR') await alDiaConLaBodega(count);
  res.json(countForRole(req, count));
};

/**
 * Inicia una toma física de UNA bodega (obligatoria) y, opcionalmente, de UNA categoría de
 * inventario. Congela un SNAPSHOT: qué productos entran, cuánto decía el sistema EN ESA BODEGA
 * y a qué costo real (el de las capas vivas, no `purchasePrice`, que es el precio de hoy).
 *
 * Solo entran productos INVENTARIABLES de la clínica: nunca servicios, ni programas sin stock,
 * ni productos de stock ilimitado, ni inactivos (salvo `includeInactive`).
 */
exports.startCount = async (req, res) => {
  try {
    const {
      warehouse, category, description, notes, responsible, includeInactive,
    } = req.body;
    if (!warehouse) throw Object.assign(new Error('Indica la bodega: una toma física es de UNA bodega.'), { status: 400 });
    await require('../utils/companies').ensureCompanyCache();
    // Bodegas de la empresa: la toma de la bodega de Extensión se puede hacer desde Matriz.
    const wh = await Warehouse.findOne({ _id: warehouse, clinic: bodegasDeLaEmpresa(req.clinicId) });
    if (!wh) throw Object.assign(new Error('La bodega no existe en esta empresa'), { status: 404 });
    if (wh.active === false) throw Object.assign(new Error('La bodega está inactiva'), { status: 400 });

    let cat = null;
    if (category) {
      cat = await InventoryCategory.findOne({ _id: category, clinic: { $in: catalogoDeEmpresa(req.clinicId) } });
      if (!cat) throw Object.assign(new Error('La categoría no existe en esta clínica'), { status: 404 });
    }

    const fecha = kardexService.parseLocalDate(req.body.date) || new Date();
    const code = await siguienteCodigoToma(req.clinicId);

    // Inventariables: nunca servicios ni ilimitados. Tampoco los productos COMPUESTOS
    // (nov-2026): no existen en la percha, se arman con su composición fija (p. ej. el
    // DMSO de 10ML sale del frasco de 50ML) y lo que se cuenta es ese producto real.
    // CATÁLOGO DE LA EMPRESA (nov-2026): el producto puede haberse creado desde otra sucursal
    // (el DMSO PLUS 50ML y el COMPLEJO B 20ML se crearon en «Extensión») y es el mismo producto.
    const filtro = {
      clinic: { $in: catalogoDeEmpresa(req.clinicId) },
      unlimited: { $ne: true },
      category: { $ne: 'servicio' },
      isComposite: { $ne: true },
      // Los inhabilitados no se cuentan (nov-2026).
      disabled: { $ne: true },
    };
    if (!includeInactive) filtro.active = true;
    const configured = Array.isArray(wh.managedProducts);
    const managed = new Set((wh.managedProducts || []).map(String));
    if (configured) {
      const enabledFilter = { _id: { $in: wh.managedProducts }, disabled: { $ne: true } };
      if (!includeInactive) enabledFilter.active = true;
      if (cat) enabledFilter.inventoryCategory = cat._id;
      // También limpiar existencias residuales de productos excluidos que
      // fueron inactivados. Nunca se incluyen servicios ni composiciones.
      delete filtro.active;
      delete filtro.disabled;
      filtro.$or = [{ _id: { $nin: wh.managedProducts } }, enabledFilter];
    } else if (cat) filtro.inventoryCategory = cat._id;
    const products = await Product.find(filtro).select('code name barcode categoria inventoryCategory').lean();

    // Stock y costo REALES de la bodega, leídos de las capas (nunca `Product.stock`, que es global).
    const existencias = await kardexService.stockByWarehouse({ clinicId: req.clinicId, warehouse });
    const porProducto = new Map(existencias.map((e) => [String(e.product), e]));

    const items = products.map((p) => {
      const e = porProducto.get(String(p._id)) || { qty: 0, unitCost: 0 };
      const automaticZero = configured && !managed.has(String(p._id));
      return {
        product: p._id,
        productCode: p.code,
        productName: p.name,
        barcode: p.barcode || '',
        inventoryCategory: p.inventoryCategory || null,
        categoria: p.categoria || '',
        systemQty: e.qty,
        countedQty: automaticZero ? 0 : e.qty,
        counted: automaticZero,
        automaticZero,
        difference: automaticZero ? kardex.round4(-e.qty) : 0,
        unitCost: e.unitCost,
        adjustmentValue: automaticZero ? kardex.round2(-e.qty * e.unitCost) : 0,
      };
    });

    const pc = await PhysicalCount.create({
      clinic: req.clinicId,
      code,
      warehouse: wh._id,
      category: cat?._id || null,
      date: fecha,
      responsible: responsible || null,
      description,
      notes,
      items,
      managedProducts: configured ? wh.managedProducts : null,
      snapshotAt: new Date(),
      snapshotBy: req.user._id,
      createdBy: req.user._id,
    });
    // Con nombres, como en la lista: la pantalla muestra la bodega y la categoría de la toma.
    await pc.populate([{ path: 'warehouse', select: 'code name' }, { path: 'category', select: 'code name' }]);
    res.status(201).json(countForRole(req, pc));
  } catch (e) { res.status(e.status || 400).json({ message: e.message }); }
};

exports.updateCount = async (req, res) => {
  try {
    const pc = await PhysicalCount.findOne({ _id: req.params.id, clinic: req.clinicId });
    if (!pc) return res.status(404).json({ message: 'No encontrada' });
    if (pc.status !== 'BORRADOR') return res.status(400).json({ message: 'No editable' });
    if (req.body.items) {
      // El SNAPSHOT manda: el sistema conserva su `systemQty` y su `unitCost`. Del cliente solo
      // se acepta lo contado y la observación; si no, recontar bastaría para cambiar el costo.
      const porProducto = new Map(pc.items.map((it) => [String(it.product), it]));
      for (const it of req.body.items) {
        const base = porProducto.get(String(it.product));
        if (!base) continue;
        if (base.automaticZero) {
          if (Number(it.countedQty ?? 0) !== 0 || it.counted === false) {
            return res.status(400).json({ message: 'Los productos excluidos de la bodega deben quedar en cero. Cambia la configuración e inicia otra toma para contarlos.' });
          }
          continue;
        }
        if (Array.isArray(pc.managedProducts) && (it.countedQty === '' || it.countedQty === null || it.countedQty === undefined)) {
          return res.status(400).json({ message: 'Completa la cantidad de cada producto habilitado; escribe 0 cuando no haya existencias.' });
        }
        // «Sin contar» conserva el saldo, incluso si es negativo: no es una
        // cantidad física ingresada y no se debe validar como tal.
        const blank = it.countedQty === null || it.countedQty === undefined ||
          (typeof it.countedQty === 'string' && it.countedQty.trim() === '');
        if (it.counted === false || blank) {
          base.counted = false;
          base.countedQty = base.systemQty;
          base.difference = 0;
          base.adjustmentValue = 0;
          if (it.notes !== undefined) base.notes = it.notes;
          continue;
        }
        const contado = Number(it.countedQty);
        if (!Number.isFinite(contado) || contado < 0) return res.status(400).json({ message: 'La cantidad contada debe ser un número mayor o igual a cero.' });
        base.countedQty = contado;
        base.counted = it.counted !== undefined ? !!it.counted : true;
        base.difference = base.counted ? kardex.round4(contado - base.systemQty) : 0;
        base.adjustmentValue = kardex.round2(base.difference * base.unitCost);
        if (it.notes !== undefined) base.notes = it.notes;
      }
    }
    for (const k of ['description', 'notes']) if (req.body[k] !== undefined) pc[k] = req.body[k];
    await pc.save();
    res.json(countForRole(req, pc));
  } catch (e) { res.status(e.status || 400).json({ message: e.message }); }
};

/**
 * TOMA FÍSICA POR EXCEL (nov-2026).
 *
 * Se descarga la hoja de la toma (lo que el sistema dice que hay en la bodega, congelado al
 * iniciarla), la persona la imprime o la llena en el computador con lo que cuenta en la percha y
 * la vuelve a subir. Quedan los DOS inventarios: «Stock sistema» (snapshot) y «Stock físico».
 *
 * La hoja NO lleva costos: quien cuenta cuenta unidades. La columna clave es «Código»; una
 * celda de «Stock físico» vacía significa «no lo conté» y no toca ese producto.
 */
/**
 * LA TOMA SE APLICA CONTRA EL STOCK DE HOY (dic-2026). Antes la diferencia se calculaba con el
 * `systemQty` congelado al INICIAR la toma: si entre el inicio y la aprobación había ventas o
 * compras, el stock final no quedaba igual a lo contado. Ahora, mientras la toma está en
 * borrador, «Stock sistema» es el saldo vivo de la bodega (capas, incluidos los déficits) y al
 * aprobar se ajusta exactamente hasta lo contado. El costo (`unitCost`) sigue siendo el del snapshot, salvo que sea
 * negativo (no es un costo).
 */
async function alDiaConLaBodega(pc, { session = null } = {}) {
  if (!pc?.warehouse || !pc.items?.length) return pc;
  const q = InventoryLayer.aggregate([
    { $match: { warehouse: new mongoose.Types.ObjectId(String(pc.warehouse._id || pc.warehouse)), product: { $in: pc.items.map((it) => it.product) }, qtyRemaining: { $ne: 0 } } },
    { $group: { _id: '$product', qty: { $sum: '$qtyRemaining' } } },
  ]);
  if (session) q.session(session);
  const saldo = new Map((await q).map((b) => [String(b._id), kardex.round4(b.qty)]));
  // Borradores iniciados antes del 29-12-2026: su costo congelado puede ser negativo. Se rehace.
  if (pc.items.some((it) => it.unitCost < 0)) {
    const costos = new Map((await kardexService.stockByWarehouse({
      clinicId: pc.clinic?._id || pc.clinic, warehouse: pc.warehouse._id || pc.warehouse, session,
    })).map((e) => [String(e.product), e.unitCost]));
    for (const it of pc.items) if (it.unitCost < 0) it.unitCost = costos.get(String(it.product)) || 0;
  }
  for (const it of pc.items) {
    it.systemQty = saldo.get(String(it.product)) || 0;
    if (it.automaticZero) continue;
    if (it.counted) {
      it.difference = kardex.round4((Number(it.countedQty) || 0) - it.systemQty);
      it.adjustmentValue = kardex.round2(it.difference * (Number(it.unitCost) || 0));
    } else {
      it.countedQty = it.systemQty;
      it.difference = 0;
      it.adjustmentValue = 0;
    }
  }
  if (pc.markModified) pc.markModified('items');
  return pc;
}

const COUNT_SHEET_NAME = 'Toma fisica';
const COUNT_SHEET_ALIASES = {
  code: ['Código', 'Codigo', 'Cod'],
  counted: ['Toma física', 'Toma fisica', 'Stock físico', 'Stock fisico', 'Físico', 'Fisico', 'Contado', 'Cantidad contada'],
  notes: ['Observación', 'Observacion', 'Observaciones', 'Notas'],
};

/**
 * PONER AL DÍA LA LISTA DE UNA TOMA EN BORRADOR (nov-2026). La toma congela sus productos al
 * iniciarse; si DESPUÉS se crea el producto real («ANTIOX - NAD 50 ML») y se marca el de 25 ML
 * como compuesto, la toma seguía con la lista vieja. Mientras está en borrador:
 *   · salen los que ya no se cuentan (compuestos, inhabilitados, inactivos, servicios)
 *     — salvo que alguien ya los haya contado;
 *   · entran los inventariables nuevos, con el stock que el sistema dice HOY en esa bodega.
 * Lo ya congelado (stock del sistema y costo) de los demás no se toca.
 */
async function sincronizarToma(pc) {
  if (!pc || pc.status !== 'BORRADOR' || !pc.warehouse) return { agregados: 0, quitados: 0 };
  // Una toma con selección explícita conserva tanto lo contable como lo que
  // debe quedar en cero. Cambiar la bodega no reinterpreta un Excel ya enviado.
  if (Array.isArray(pc.managedProducts)) return { agregados: 0, quitados: 0 };
  await require('../utils/companies').ensureCompanyCache();
  const filtro = {
    clinic: { $in: catalogoDeEmpresa(pc.clinic) }, active: true, unlimited: { $ne: true }, category: { $ne: 'servicio' },
    isComposite: { $ne: true }, disabled: { $ne: true },
  };
  if (pc.category) filtro.inventoryCategory = pc.category;
  const vigentes = await Product.find(filtro).select('code name barcode categoria inventoryCategory').lean();
  const vigentesIds = new Set(vigentes.map((p) => String(p._id)));
  const antes = pc.items.length;
  pc.items = pc.items.filter((it) => it.counted || vigentesIds.has(String(it.product)));
  const quitados = antes - pc.items.length;
  const enToma = new Set(pc.items.map((it) => String(it.product)));
  const nuevos = vigentes.filter((p) => !enToma.has(String(p._id)));
  if (nuevos.length) {
    const existencias = await kardexService.stockByWarehouse({ clinicId: pc.clinic, warehouse: pc.warehouse });
    const porProducto = new Map(existencias.map((e) => [String(e.product), e]));
    for (const p of nuevos) {
      const e = porProducto.get(String(p._id)) || { qty: 0, unitCost: 0 };
      pc.items.push({
        product: p._id, productCode: p.code, productName: p.name, barcode: p.barcode || '',
        inventoryCategory: p.inventoryCategory || null, categoria: p.categoria || '',
        systemQty: e.qty, countedQty: e.qty, counted: false, difference: 0, unitCost: e.unitCost, adjustmentValue: 0,
      });
    }
  }
  if (quitados || nuevos.length) { pc.markModified('items'); await pc.save(); }
  return { agregados: nuevos.length, quitados };
}

/**
 * Código de la siguiente toma (TF-00001…). Va por el NÚMERO MÁS ALTO usado, no por cuántas hay:
 * desde que un borrador se puede eliminar (nov-2026), contar repetiría un código y el índice
 * único (clinic, code) rechazaría la toma nueva.
 */
async function siguienteCodigoToma(clinicId) {
  const codigos = await PhysicalCount.find({ clinic: clinicId }).select('code').lean();
  const max = codigos.reduce((m, c) => Math.max(m, Number(String(c.code || '').match(/(\d+)\s*$/)?.[1]) || 0), 0);
  return `TF-${String(max + 1).padStart(5, '0')}`;
}

/**
 * ELIMINAR UN BORRADOR de toma física (nov-2026). Un borrador no ha movido nada: ni capas, ni
 * kardex, ni asiento (todo eso ocurre al CONFIRMAR), así que se puede borrar de verdad. Una toma
 * confirmada no: su ajuste ya está en el inventario y en la contabilidad.
 */
exports.deleteCount = async (req, res) => {
  try {
    const pc = await PhysicalCount.findOne({ _id: req.params.id, clinic: req.clinicId });
    if (!pc) return res.status(404).json({ message: 'Toma no encontrada' });
    if (pc.status !== 'BORRADOR') {
      return res.status(400).json({ message: `La toma ${pc.code} está ${pc.status.toLowerCase()}: solo se puede eliminar un borrador.` });
    }
    // Borrado condicionado al estado: si alguien la confirma a la vez, no se borra.
    const r = await PhysicalCount.deleteOne({ _id: pc._id, status: 'BORRADOR' });
    if (!r.deletedCount) return res.status(409).json({ message: 'La toma cambió de estado mientras se eliminaba. Recarga la página.' });
    res.json({ ok: true, code: pc.code });
  } catch (e) { res.status(e.status || 500).json({ message: e.message }); }
};

exports.refreshCount = async (req, res) => {
  try {
    const pc = await PhysicalCount.findOne({ _id: req.params.id, clinic: req.clinicId });
    if (!pc) return res.status(404).json({ message: 'Toma no encontrada' });
    const cambios = await sincronizarToma(pc);
    if (pc.status === 'BORRADOR') { await alDiaConLaBodega(pc); await pc.save(); }
    await pc.populate([
      { path: 'warehouse', select: 'code name' },
      { path: 'category', select: 'code name' },
      { path: 'responsible confirmedBy', select: 'name' },
    ]);
    res.json({ count: countForRole(req, pc), cambios });
  } catch (e) { res.status(e.status || 500).json({ message: e.message }); }
};

exports.downloadCountSheet = async (req, res) => {
  try {
    const doc = await PhysicalCount.findOne({ _id: req.params.id, clinic: req.clinicId });
    if (!doc) return res.status(404).json({ message: 'Toma no encontrada' });
    await sincronizarToma(doc);
    const pc = await PhysicalCount.findById(doc._id).populate('warehouse', 'code name').populate('category', 'name').lean();
    const productos = await Product.find({ _id: { $in: pc.items.map((it) => it.product) } }).select('unit').lean();
    const unidad = new Map(productos.map((p) => [String(p._id), p.unit || '']));

    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet(COUNT_SHEET_NAME, { views: [{ state: 'frozen', ySplit: 1 }] });
    ws.columns = [
      { header: 'Código', key: 'code', width: 16 },
      { header: 'Código de barras', key: 'barcode', width: 18 },
      { header: 'Producto', key: 'name', width: 46 },
      { header: 'Unidad', key: 'unit', width: 12 },
      // Sin «Stock sistema» ni «Diferencia» (dic-2026, pedido del usuario): la fórmula confundía
      // y el sistema calcula la diferencia contra su stock de HOY al aprobar.
      { header: 'Toma física', key: 'counted', width: 15 },
      { header: 'Observaciones', key: 'notes', width: 40 },
    ];
    ws.getRow(1).font = { bold: true };
    ws.getRow(1).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFD1FAE5' } };
    const items = pc.items.filter((it) => !it.automaticZero)
      .sort((a, b) => String(a.productName || '').localeCompare(String(b.productName || '')));
    items.forEach((it) => {
      const row = ws.addRow({
        code: it.productCode || '',
        barcode: it.barcode || '',
        name: it.productName || '',
        unit: unidad.get(String(it.product)) || '',
        // Lo ya contado (si se subió antes o se tecleó en pantalla) vuelve a salir; lo no
        // contado sale vacío para que se note qué falta.
        counted: it.counted ? Number(it.countedQty) || 0 : null,
        notes: it.notes || '',
      });
      row.getCell('counted').fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFFEF9C3' } };
    });

    const info = wb.addWorksheet('Datos de la toma');
    info.getColumn(1).width = 22;
    info.getColumn(2).width = 90;
    [
      ['Toma', pc.code],
      ['Bodega', pc.warehouse ? `${pc.warehouse.code} - ${pc.warehouse.name}` : ''],
      // Toma de UNA categoría (nov-2026): la hoja solo trae sus productos.
      ['Categoría', pc.category?.name || 'Todas'],
      ['Fecha', pc.date ? new Date(pc.date).toLocaleDateString('es-EC', { timeZone: 'America/Guayaquil' }) : ''],
      ['Estado', pc.status],
      [],
      ['Cómo llenarla', Array.isArray(pc.managedProducts)
        ? 'Completa todas las cantidades de «Toma física». Escribe 0 si no hay unidades. Una celda vacía impide completar la toma.'
        : 'Escribe en la columna amarilla «Toma física» lo que cuentas en la bodega. Deja vacía la celda de lo que no contaste.'],
      ['', 'Al aprobar la toma, el stock del sistema de cada producto contado queda igual a lo que escribiste.'],
      ['', 'No cambies la columna «Código» ni el nombre de la hoja. Puedes escribir una observación por producto.'],
      ['', 'Cuando termines, súbela en Bodegas → Toma física → «Subir Excel contado».'],
    ].forEach((r) => info.addRow(r));
    if (Array.isArray(pc.managedProducts)) {
      info.addRow(['Productos habilitados', items.length]);
      info.addRow(['Productos a cero', pc.items.filter((it) => it.automaticZero).length]);
      info.addRow(['Al confirmar', 'Los productos excluidos de la bodega quedan en cero, incluidos los de otras categorías. Los habilitados de otras categorías conservan sus existencias.']);
      const excluded = wb.addWorksheet('Productos a cero');
      excluded.columns = [{ header: 'Código', key: 'code', width: 18 }, { header: 'Producto', key: 'name', width: 50 }];
      pc.items.filter((it) => it.automaticZero).forEach((it) => excluded.addRow({ code: it.productCode, name: it.productName }));
      excluded.getRow(1).font = { bold: true };
    }
    info.getColumn(1).font = { bold: true };

    const nombre = `toma_${pc.code}_${(pc.warehouse?.code || 'bodega').replace(/[^\w-]+/g, '_')}.xlsx`;
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="${nombre}"`);
    await wb.xlsx.write(res);
    res.end();
  } catch (e) { res.status(e.status || 500).json({ message: e.message }); }
};

/** Reporte de faltantes y sobrantes de una toma (borrador o confirmada), con los permisos de `getCount`. */
exports.countReport = async (req, res) => {
  try {
    const { captureJson, sendWorkbook } = require('../utils/excelReport');
    const toma = await captureJson(exports.getCount, req);
    const productos = await Product.find({ _id: { $in: toma.items.map((it) => it.product) } }).select('unit').lean();
    const wb = require('../services/countReport').libroDeToma(toma, new Map(productos.map((p) => [String(p._id), p.unit])));
    await sendWorkbook(res, wb, `diferencias_${toma.code}.xlsx`);
  } catch (e) { res.status(e.status || 500).json({ message: e.message }); }
};

exports.uploadCountSheet = async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ message: 'Adjunta el Excel de la toma' });
    const pc = await PhysicalCount.findOne({ _id: req.params.id, clinic: req.clinicId });
    if (!pc) return res.status(404).json({ message: 'Toma no encontrada' });
    if (pc.status !== 'BORRADOR') return res.status(400).json({ message: 'La toma ya está cerrada: no se puede cargar otro conteo.' });
    // El Excel pudo bajarse con la lista ya al día: la toma también lo está antes de cruzar códigos.
    await sincronizarToma(pc);
    await alDiaConLaBodega(pc);

    const { loadWorkbookFull, findSheet, mapHeaders, rowsToObjects, parseNumber, cellValue, norm } = require('../utils/excelImport');
    const wb = await loadWorkbookFull(req.file.buffer);
    // Que no se suba el Excel de OTRA toma: el código va en la hoja de datos.
    const info = findSheet(wb, 'Datos de la toma');
    if (info) {
      const codigo = String(cellValue(info.getRow(1).getCell(2).value) || '').trim();
      if (codigo && codigo !== pc.code) {
        return res.status(400).json({ message: `Este Excel es de la toma ${codigo}, no de la ${pc.code}.` });
      }
    }
    const ws = findSheet(wb, COUNT_SHEET_NAME) || wb.worksheets[0];
    const headers = mapHeaders(ws, COUNT_SHEET_ALIASES);
    const claves = Object.values(headers);
    if (!claves.includes('code') || !claves.includes('counted')) {
      return res.status(400).json({ message: 'El Excel debe tener las columnas «Código» y «Toma física» en la primera fila.' });
    }

    const porCodigo = new Map(pc.items.map((it) => [norm(it.productCode), it]));
    const resumen = { actualizados: 0, sinContar: 0, noEncontrados: [], invalidos: [] };
    const configured = Array.isArray(pc.managedProducts);
    const received = new Set();
    const duplicates = [];
    for (const row of rowsToObjects(ws, headers)) {
      const code = String(row.code ?? '').trim();
      if (!code) continue;
      const it = porCodigo.get(norm(code));
      if (!it) { resumen.noEncontrados.push(code); continue; }
      if (configured && it.automaticZero) { resumen.noEncontrados.push(`${code} (excluido de la bodega)`); continue; }
      if (configured && received.has(norm(code))) { duplicates.push(code); continue; }
      received.add(norm(code));
      const raw = row.counted;
      if (raw === null || raw === undefined || String(raw).trim() === '') {
        resumen.sinContar += 1;
        continue;
      }
      const contado = configured ? Number(String(raw).trim().replace(',', '.')) : parseNumber(raw);
      if (contado === null || !Number.isFinite(contado) || contado < 0) { resumen.invalidos.push(`${code} (fila ${row.__row})`); continue; }
      it.countedQty = kardex.round4(contado);
      it.counted = true;
      it.difference = kardex.round4(it.countedQty - it.systemQty);
      it.adjustmentValue = kardex.round2(it.difference * it.unitCost);
      if (row.notes !== undefined && row.notes !== null) it.notes = String(row.notes).trim();
      resumen.actualizados += 1;
    }
    if (configured) {
      // Validar el archivo completo antes de guardar una sola cantidad: ni las
      // filas omitidas ni los blancos pueden heredar el stock incorrecto.
      const missing = pc.items.filter((it) => !it.automaticZero && !received.has(norm(it.productCode)));
      if (resumen.sinContar || resumen.invalidos.length || resumen.noEncontrados.length || duplicates.length || missing.length) {
        return res.status(400).json({
          message: `No se cargó el conteo. Completa todas las cantidades (usa 0 si no hay unidades) y revisa los códigos. ${resumen.sinContar + missing.length} producto(s) sin cantidad, ${resumen.invalidos.length} cantidad(es) inválida(s), ${resumen.noEncontrados.length} código(s) fuera de la toma y ${duplicates.length} duplicado(s).`,
          resumen, missing: missing.map((it) => it.productCode), duplicates,
        });
      }
      resumen.enCero = pc.items.filter((it) => it.automaticZero).length;
      resumen.enCeroConExistencias = pc.items.filter((it) => it.automaticZero && it.systemQty !== 0).length;
    }
    pc.markModified('items');
    await pc.save();
    await pc.populate([
      { path: 'warehouse', select: 'code name' },
      { path: 'category', select: 'code name' },
      { path: 'responsible confirmedBy', select: 'name' },
    ]);
    res.json({ count: countForRole(req, pc), resumen });
  } catch (e) { res.status(e.status || 400).json({ message: e.message }); }
};

/**
 * Confirma la toma física: ajusta el inventario DE SU BODEGA y contabiliza la diferencia.
 *
 * Lo que se corrigió aquí (era el bug más grave del módulo): `receiveStock`/`issueStock`/
 * `currentStock` se llamaban SIN bodega aunque la toma tuviera una. Los sobrantes creaban capas
 * con `warehouse: null` y los faltantes consumían capas FIFO de CUALQUIER bodega. Cada toma
 * física corrompía silenciosamente las existencias por bodega.
 *
 * Además, el faltante se valoraba al costo del snapshot; ahora se valora al costo REAL de las
 * capas consumidas (FIFO), que es lo que de verdad sale del inventario.
 *
 * Todo ocurre en UNA transacción: si algo falla, no queda ni medio ajuste. Doble confirmación
 * bloqueada por el estado, releído dentro de la transacción.
 */
exports.confirmCount = async (req, res) => {
  try {
    const countId = await runInTransaction(async (session) => {
      const pc = await PhysicalCount.findOne({ _id: req.params.id, clinic: req.clinicId }).session(session);
      if (!pc) throw Object.assign(new Error('No encontrada'), { status: 404 });
      if (pc.status === 'CONFIRMADO') throw Object.assign(new Error('La toma ya fue confirmada: no se puede ajustar dos veces.'), { status: 400 });
      if (pc.status !== 'BORRADOR') throw Object.assign(new Error('No editable'), { status: 400 });
      if (!pc.warehouse) throw Object.assign(new Error('La toma no tiene bodega: no se puede saber qué existencias ajustar.'), { status: 400 });

      // Fecha FUNCIONAL de la toma (no la de grabación).
      const date = kardexService.parseLocalDate(req.body.date) || pc.date || new Date();
      await assertPeriodOpen(req.clinicId, date, { session });

      const wh = await Warehouse.findOne({ _id: pc.warehouse, clinic: bodegasDeLaEmpresa(req.clinicId) }).session(session);
      if (!wh) throw Object.assign(new Error('La bodega de la toma ya no existe'), { status: 400 });
      const costCenter = wh.costCenter || null;
      // El stock final debe quedar IGUAL a lo contado aunque haya habido ventas desde el inicio.
      await alDiaConLaBodega(pc, { session });
      if (Array.isArray(pc.managedProducts) && pc.items.some((it) => !it.automaticZero && !it.counted)) {
        throw Object.assign(new Error('Falta contar productos habilitados. Completa todas las cantidades antes de confirmar; escribe 0 si no hay unidades.'), { status: 400 });
      }
      const zeros = pc.items.filter((it) => it.automaticZero);
      if (zeros.length) {
        const balances = await InventoryLayer.aggregate([
          { $match: { warehouse: pc.warehouse, product: { $in: zeros.map((it) => it.product) } } },
          { $group: { _id: '$product', qty: { $sum: '$qtyRemaining' } } },
        ]).session(session);
        const byProduct = new Map(balances.map((b) => [String(b._id), kardex.round4(b.qty)]));
        for (const it of zeros) {
          it.countedQty = 0;
          it.counted = true;
          it.quantityBeforeZero = byProduct.get(String(it.product)) || 0;
          it.difference = kardex.round4(-it.quantityBeforeZero);
          it.adjustmentValue = kardex.round2(it.difference * it.unitCost);
        }
      }

      /**
       * EN BLOQUE (nov-2026). Antes cada producto con diferencia hacía 6–8 viajes a la base
       * EN SERIE (mover capas, saldo de la bodega, saldo global, dos updates del producto y el
       * movimiento). La TF-00001 tenía 103 diferencias: ~800 viajes dentro de UNA transacción,
       * que MongoDB corta a los 60 s y reintenta — el botón se quedaba en «Ajustando…» para
       * siempre y no se guardaba nada. Ahora: UNA lectura de las capas vivas de esos productos,
       * el FIFO se calcula en memoria y se escribe todo agrupado (insertMany / bulkWrite).
       * Mismas reglas que antes: sobrante = capa nueva en SU bodega al costo del snapshot;
       * faltante = consume FIFO de SU bodega y se valora al costo real de lo que sale.
       */
      const conDiferencia = pc.items
        .filter((it) => it.counted)
        .map((it) => ({ it, diff: kardex.round4((it.countedQty || 0) - (it.automaticZero ? it.quantityBeforeZero : it.systemQty || 0)) }))
        .filter((x) => Math.abs(x.diff) >= 0.00001);
      const ajustes = conDiferencia.length;
      let positive = 0;
      let negative = 0;
      const productos = [...new Set(conDiferencia.map((x) => String(x.it.product)))];
      // Capas vivas de esos productos en esta sucursal (todas las bodegas: el costo promedio
      // global sale de aquí), en orden FIFO.
      const capas = productos.length
        // Las de la bodega de la toma entran SIEMPRE, sea cual sea la sucursal que las creó
        // (una venta desde otra sucursal de la empresa consume esta bodega con su sucursal).
        ? await InventoryLayer.find({ product: { $in: productos }, qtyRemaining: { $ne: 0 },
          $or: [{ clinic: req.clinicId }, { warehouse: pc.warehouse }] })
          .sort({ date: 1, createdAt: 1 }).session(session).lean()
        : [];
      const capasDe = new Map();
      for (const l of capas) {
        const k = String(l.product);
        if (!capasDe.has(k)) capasDe.set(k, []);
        capasDe.get(k).push(l);
      }
      const bodegaId = String(pc.warehouse);
      const tocadas = new Map();   // _id → capa modificada
      const nuevasCapas = [];
      const movimientos = [];

      for (const { it, diff } of conDiferencia) {
        const pid = String(it.product);
        const lista = capasDe.get(pid) || [];
        let layerConsumption = [];
        let costoReal = kardex.round4(it.unitCost || 0);
        let valor;

        if (diff > 0) {
          const capa = {
            _id: new mongoose.Types.ObjectId(),
            clinic: req.clinicId, product: it.product, warehouse: pc.warehouse, costCenter,
            lot: '', expiryDate: null, qtyInitial: diff, qtyRemaining: diff,
            unitCost: kardex.round4(Math.max(0, costoReal)), date,
            sourceModel: 'PhysicalCount', sourceRef: pc._id, createdBy: req.user._id,
          };
          nuevasCapas.push(capa);
          lista.push(capa);
          capasDe.set(pid, lista);
          valor = kardex.round2(diff * costoReal);
          positive += valor;
        } else {
          const enLaBodega = lista.filter((l) => String(l.warehouse) === bodegaId && l.qtyRemaining > 0);
          const { plan, totalCost } = kardex.planConsumption(enLaBodega, Math.abs(diff));
          const porId = new Map(enLaBodega.map((l) => [String(l._id), l]));
          for (const p of plan) {
            const l = porId.get(String(p.layerId));
            if (!l) continue;
            l.qtyRemaining = kardex.round4(l.qtyRemaining - p.qty);
            if (l.qtyRemaining <= 0.00001) { l.qtyRemaining = 0; l.exhausted = true; }
            tocadas.set(String(l._id), l);
          }
          layerConsumption = plan.map((c) => ({ layer: c.layerId, qty: c.qty, unitCost: c.unitCost }));
          valor = kardex.round2(totalCost);
          if (valor > 0) costoReal = kardex.round4(valor / Math.abs(diff));
          negative += valor;
        }

        // Existencias de la bodega DESPUÉS del ajuste (de las capas, no del stock global).
        const saldoBodega = lista
          .filter((l) => String(l.warehouse) === bodegaId)
          .reduce((s, l) => kardex.round4(s + l.qtyRemaining), 0);
        movimientos.push({
          clinic: req.clinicId,
          product: it.product,
          type: diff > 0 ? 'entrada' : 'salida',
          warehouse: pc.warehouse,
          costCenter,
          movementDate: date,
          dateSource: 'DOCUMENTO',
          quantity: Math.abs(diff),
          unitCost: costoReal,
          totalCost: kardex.round2(valor),
          balanceAfter: saldoBodega,
          layerConsumption,
          reason: 'Ajuste por toma física',
          reference: pc.code,
          sourceModel: 'PhysicalCount',
          sourceRef: pc._id,
          createdBy: req.user._id,
        });

        it.difference = diff;
        it.unitCost = costoReal;
        it.adjustmentValue = kardex.round2(diff > 0 ? valor : -valor);
      }

      if (tocadas.size) {
        await InventoryLayer.bulkWrite([...tocadas.values()].map((l) => ({
          updateOne: { filter: { _id: l._id }, update: { $set: { qtyRemaining: l.qtyRemaining, exhausted: !!l.exhausted } } },
        })), { session });
      }
      if (nuevasCapas.length) await InventoryLayer.insertMany(nuevasCapas, { session });
      if (movimientos.length) await InventoryMovement.insertMany(movimientos, { session });
      // `Product.stock` es el agregado global de apoyo (se mantiene coherente, pero NO decide por
      // bodega) y el costo promedio sale de las capas vivas de TODAS las bodegas tras el ajuste.
      if (productos.length) {
        const summary = await InventoryLayer.aggregate([
          { $match: { product: { $in: productos.map((id) => new mongoose.Types.ObjectId(id)) } } },
          { $group: { _id: { product: '$product', clinic: '$clinic' }, qty: { $sum: '$qtyRemaining' }, value: { $sum: { $multiply: ['$qtyRemaining', '$unitCost'] } } } },
        ]).session(session);
        await Product.bulkWrite(productos.map((pid) => {
          const rows = summary.filter((r) => String(r._id.product) === pid);
          const qty = rows.reduce((n, r) => n + r.qty, 0);
          const value = rows.reduce((n, r) => n + r.value, 0);
          return { updateOne: { filter: { _id: pid }, update: { $set: {
            stock: kardex.round4(qty), averageCost: qty > 0 ? Math.max(0, kardex.round4(value / qty)) : 0,
            stockByClinic: rows.map((r) => ({ clinic: r._id.clinic, stock: kardex.round4(r.qty) })),
          } } } };
        }), { session });
      }

      if (!ajustes) {
        // Una toma sin diferencias es válida: se cierra sin asiento (no hay hecho económico).
        pc.status = 'CONFIRMADO';
        pc.confirmedAt = date;
        pc.confirmedBy = req.user._id;
        await pc.save({ session });
        return pc._id;
      }

      const net = kardex.round2(positive - negative);
      if (Math.abs(net) > 0.005) {
        const invAcc = wh.chartAccount
          ? await ChartOfAccount.findOne({ _id: wh.chartAccount, clinic: req.clinicId }).session(session)
          : await getAccount(req.clinicId, 'inventario', { session });
        const gasto = await getAccount(req.clinicId, 'mermaInventario', { session });
        // Una toma física NO toca Caja ni Banco: es puramente inventariable.
        const lines = net > 0
          ? [{ account: invAcc._id, debit: net, credit: 0, description: 'Sobrante de inventario', costCenter },
            { account: gasto._id, debit: 0, credit: net, description: `Ajuste sobrante ${pc.code}`, costCenter }]
          : [{ account: gasto._id, debit: -net, credit: 0, description: 'Faltante de inventario', costCenter },
            { account: invAcc._id, debit: 0, credit: -net, description: `Ajuste faltante ${pc.code}`, costCenter }];
        const entry = await createEntry({
          clinicId: req.clinicId,
          date,
          description: `Ajuste toma física ${pc.code} · ${wh.name}`,
          source: 'AJUSTE',
          sourceRef: pc._id,
          sourceModel: 'PhysicalCount',
          sourceAction: 'CONFIRM',      // idempotente: una toma, un asiento
          lines,
          userId: req.user._id,
          session,
        });
        pc.adjustmentEntry = entry._id;
        await InventoryMovement.updateMany(
          { clinic: bodegasDeLaEmpresa(req.clinicId), sourceModel: 'PhysicalCount', sourceRef: pc._id },
          { $set: { journalEntry: entry._id } },
          { session }
        );
      }

      pc.status = 'CONFIRMADO';
      pc.confirmedAt = date;
      pc.confirmedBy = req.user._id;
      await pc.save({ session });
      return pc._id;
    });
    const pc = await PhysicalCount.findById(countId);
    return res.json(pc);
  } catch (e) { return res.status(e.status || 400).json({ message: e.message }); }
};

// ----- Activos fijos -----
exports.listAssets = async (req, res) => {
  const filter = { clinic: req.clinicId };
  if (req.query.status) filter.status = req.query.status;
  if (req.query.category) filter.category = req.query.category;
  if (req.query.locationClinic) filter.locationClinic = req.query.locationClinic;
  const paging = require('../utils/listPage').listPage(req.query);
  const query = FixedAsset.find(filter)
    .populate('category assetType', 'code name')
    .populate('locationClinic', 'name nombreComercial')
    .sort({ code: 1, _id: 1 });
  if (paging) {
    const [items, total] = await Promise.all([query.skip(paging.skip).limit(paging.limit).lean(), FixedAsset.countDocuments(filter)]);
    return res.json(require('../utils/listPage').pageResult(items, total, paging));
  }
  res.json(await query);
};

exports.getAsset = async (req, res) => {
  const a = await FixedAsset.findOne({ _id: req.params.id, clinic: req.clinicId })
    .populate('category assetType', 'code name depreciationRate')
    .populate('locationClinic', 'name nombreComercial')
    .populate('assetAccount depreciationAccount accumDepreciationAccount', 'code name')
    .populate('responsible', 'name')
    .populate('purchaseInvoice', 'serie fechaEmision total')
    .populate('journalEntry', 'number date');
  if (!a) return res.status(404).json({ message: 'No encontrado' });
  res.json(a);
};

// Campos DESCRIPTIVOS que el usuario puede definir/editar en un activo. Las cuentas y
// parámetros contables NO se editan: se copian (snapshot) de la categoría.
const ASSET_DESCRIPTIVE = ['code', 'name', 'description', 'assetType', 'serial', 'location', 'locationClinic', 'responsible', 'purchaseInvoice', 'notes'];

exports.createAsset = async (req, res) => {
  try {
    const b = req.body || {};
    if (!b.category) return res.status(400).json({ message: 'Debe seleccionar la categoría de activo fijo' });
    const cat = await InventoryCategory.findOne({ _id: b.category, clinic: req.clinicId, kind: 'ACTIVO_FIJO' });
    if (!cat) return res.status(400).json({ message: 'La categoría de activo fijo no existe o no pertenece a la clínica' });
    const issues = assetCategoryIssues(cat);
    if (issues.length) return res.status(400).json({ message: `La categoría de activo fijo no tiene configuración contable completa (falta: ${issues.join(', ')})` });

    const cfg = normalizeAssetConfig(cat);
    const cost = +Number(b.acquisitionCost || 0).toFixed(2);
    if (!(cost > 0)) return res.status(400).json({ message: 'El costo de adquisición debe ser mayor a 0' });
    const acquisitionDate = b.acquisitionDate ? new Date(b.acquisitionDate) : new Date();
    const residualValue = +(cost * (cfg.residualPercent / 100)).toFixed(2);
    const monthly = (cfg.noDepreciate || !cfg.usefulLifeMonths) ? 0 : +((cost - residualValue) / cfg.usefulLifeMonths).toFixed(2);

    const data = {
      clinic: req.clinicId, createdBy: req.user._id,
      category: cat._id,
      acquisitionCost: cost,
      acquisitionDate,
      startDate: b.startDate ? new Date(b.startDate) : acquisitionDate,
      // Snapshot desde la categoría (NO desde el body).
      assetAccount: cfg.assetAccount,
      depreciationAccount: cfg.depreciationAccount,
      accumDepreciationAccount: cfg.accumDepreciationAccount,
      usefulLifeMonths: cfg.usefulLifeMonths,
      residualPercent: cfg.residualPercent,
      depreciationRate: cfg.depreciationRate,
      expenseType: cfg.expenseType,
      residualValue,
      monthlyDepreciation: monthly,
      bookValue: cost,
    };
    for (const k of ASSET_DESCRIPTIVE) if (b[k] !== undefined) data[k] = b[k] || null;
    data.code = (b.code && String(b.code).trim()) || `AF-${String((await FixedAsset.countDocuments({ clinic: req.clinicId })) + 1).padStart(4, '0')}`;
    data.name = (b.name && String(b.name).trim()) || cat.name;
    const a = await FixedAsset.create(data);
    res.status(201).json(a);
  } catch (e) { sendError(res, e); }
};

exports.updateAsset = async (req, res) => {
  try {
    const a = await FixedAsset.findOne({ _id: req.params.id, clinic: req.clinicId });
    if (!a) return res.status(404).json({ message: 'No encontrado' });
    // Solo se editan campos descriptivos: las cuentas/parámetros contables son snapshot
    // de la categoría y NO se alteran desde aquí (no hay modo avanzado de override).
    for (const k of ASSET_DESCRIPTIVE) if (req.body[k] !== undefined) a[k] = req.body[k] || null;
    await a.save();
    res.json(a);
  } catch (e) { sendError(res, e); }
};

exports.deleteAsset = async (req, res) => {
  const a = await FixedAsset.findOne({ _id: req.params.id, clinic: req.clinicId });
  if (!a) return res.status(404).json({ message: 'No encontrado' });
  if (a.accumulatedDepreciation > 0) return res.status(400).json({ message: 'Ya tiene depreciaciones, dé de baja' });
  await a.deleteOne();
  res.json({ message: 'Eliminado' });
};

exports.disposeAsset = async (req, res) => {
  try {
    const assetId = await runInTransaction(async (session) => {
      const asset = await FixedAsset.findOne({ _id: req.params.id, clinic: req.clinicId })
        .populate('category')
        .session(session);
      if (!asset) throw Object.assign(new Error('No encontrado'), { status: 404 });
      if (asset.status !== 'ACTIVO') throw Object.assign(new Error('El activo ya no esta activo'), { status: 400 });

      const disposalDate = req.body.disposalDate ? new Date(req.body.disposalDate) : new Date();
      await assertPeriodOpen(req.clinicId, disposalDate, { session });
      const disposalValue = +Number(req.body.disposalValue || 0).toFixed(2);
      if (disposalValue < 0) throw Object.assign(new Error('Valor de baja invalido'), { status: 400 });

      const assetAccount = asset.assetAccount || asset.category?.assetAccount;
      const accumAccount = asset.accumDepreciationAccount || asset.category?.accumDepreciationAccount;
      if (!assetAccount) throw Object.assign(new Error(`Activo ${asset.code} sin cuenta de activo`), { status: 400 });
      if (asset.accumulatedDepreciation > 0 && !accumAccount) {
        throw Object.assign(new Error(`Activo ${asset.code} sin cuenta de depreciacion acumulada`), { status: 400 });
      }

      let proceedsAccount = null;
      if (disposalValue > 0) {
        if (req.body.bankAccount) {
          const bank = await BankAccount.findOne({ _id: req.body.bankAccount, clinic: req.clinicId }).session(session);
          if (!bank) throw Object.assign(new Error('Cuenta bancaria no encontrada'), { status: 404 });
          if (!bank.chartAccount) throw Object.assign(new Error('La cuenta bancaria no tiene cuenta contable asociada'), { status: 400 });
          proceedsAccount = bank.chartAccount;
        } else {
          // Sin banco: el ingreso por la venta entra por Caja (rol configurable, no código fijo).
          proceedsAccount = (await getAccount(req.clinicId, 'caja', { session }))._id;
        }
      }

      const cost = +Number(asset.acquisitionCost || 0).toFixed(2);
      const accumulated = +Number(asset.accumulatedDepreciation || 0).toFixed(2);
      const bookValue = +Math.max(0, cost - accumulated).toFixed(2);
      const gain = disposalValue > bookValue ? +(disposalValue - bookValue).toFixed(2) : 0;
      const loss = disposalValue < bookValue ? +(bookValue - disposalValue).toFixed(2) : 0;
      const lines = [];
      if (accumulated > 0) lines.push({ account: accumAccount, debit: accumulated, credit: 0, description: `Depreciacion acumulada ${asset.code}` });
      if (disposalValue > 0) lines.push({ account: proceedsAccount, debit: disposalValue, credit: 0, description: `Venta/baja activo ${asset.code}` });
      if (loss > 0) {
        // Pérdida en baja: gasto por rol configurable (no código fijo).
        const lossAcc = await getAccount(req.clinicId, 'otrosGastos', { session });
        lines.push({ account: lossAcc._id, debit: loss, credit: 0, description: `Perdida baja activo ${asset.code}` });
      }
      lines.push({ account: assetAccount, debit: 0, credit: cost, description: `Baja activo ${asset.code}` });
      if (gain > 0) {
        // Ganancia en baja: otros ingresos por rol configurable (no código fijo).
        const gainAcc = await getAccount(req.clinicId, 'otrosIngresos', { session });
        lines.push({ account: gainAcc._id, debit: 0, credit: gain, description: `Ganancia baja activo ${asset.code}` });
      }

      const entry = await createEntry({
        clinicId: req.clinicId,
        date: disposalDate,
        description: `Baja activo ${asset.code}`,
        source: 'AJUSTE',
        sourceRef: asset._id,
        sourceModel: 'FixedAsset',
        sourceAction: 'DISPOSE',
        lines,
        userId: req.user._id,
        session,
      });

      asset.status = disposalValue > 0 ? 'VENDIDO' : 'DADO_DE_BAJA';
      asset.disposalDate = disposalDate;
      asset.disposalValue = disposalValue;
      asset.notes = [asset.notes, req.body.reason || req.body.notes].filter(Boolean).join('\n');
      asset.history.push({
        period: `${disposalDate.getFullYear()}-${String(disposalDate.getMonth() + 1).padStart(2, '0')}`,
        date: disposalDate,
        amount: 0,
        accumulated,
        bookValue: 0,
        journalEntry: entry._id,
      });
      asset.bookValue = 0;
      await asset.save({ session });
      return asset._id;
    });
    const asset = await FixedAsset.findById(assetId);
    res.json(asset);
  } catch (e) {
    res.status(e.status || 400).json({ message: e.message });
  }
};

/**
 * Corre depreciación mensual para todos los activos activos (idempotente por período).
 */
exports.previewDepreciation = async (req, res) => {
  try {
    const y = Number(req.query.year), m = Number(req.query.month);
    if (!Number.isInteger(y) || y < 1900 || !Number.isInteger(m) || m < 1 || m > 12) {
      return res.status(400).json({ message: 'Año y mes inválidos' });
    }
    const target = y * 12 + m - 1;
    const now = new Date();
    if (target > now.getFullYear() * 12 + now.getMonth()) {
      return res.status(400).json({ message: 'No se puede depreciar un período futuro' });
    }
    const assets = await FixedAsset.find({ clinic: req.clinicId, status: 'ACTIVO' })
      .populate('category').lean();
    const pending = [];
    for (const asset of assets) {
      if (Number(asset.monthlyDepreciation) <= 0) continue;
      const start = new Date(asset.startDate);
      const first = asset.lastDepreciationPeriod
        ? Number(asset.lastDepreciationPeriod.slice(0, 4)) * 12 + Number(asset.lastDepreciationPeriod.slice(5, 7))
        : start.getFullYear() * 12 + start.getMonth();
      if (first > target) continue;
      let remaining = +(asset.acquisitionCost - (asset.residualValue || 0) - asset.accumulatedDepreciation).toFixed(2);
      for (let idx = first; idx <= target && remaining > 0; idx++) {
        const py = Math.floor(idx / 12), pm = idx % 12 + 1;
        const period = `${py}-${String(pm).padStart(2, '0')}`;
        const amount = +Math.min(asset.monthlyDepreciation, remaining).toFixed(2);
        if (amount <= 0) break;
        pending.push({ period, asset: asset._id, code: asset.code, name: asset.name, amount,
          missingAccounts: !((asset.depreciationAccount || asset.category?.depreciationAccount)
            && (asset.accumDepreciationAccount || asset.category?.accumDepreciationAccount)) });
        remaining = +(remaining - amount).toFixed(2);
      }
    }
    const periodKeys = [...new Set(pending.map((p) => p.period))].sort();
    const periodDocs = periodKeys.length
      ? await require('../models/FiscalPeriod').find({ clinic: req.clinicId,
        $or: periodKeys.map((p) => ({ year: Number(p.slice(0, 4)), month: Number(p.slice(5, 7)) })) })
        .select('year month status').lean()
      : [];
    const closed = new Set(periodDocs.filter((p) => p.status !== 'ABIERTO')
      .map((p) => `${p.year}-${String(p.month).padStart(2, '0')}`));
    const periods = periodKeys.map((period) => {
      const rows = pending.filter((p) => p.period === period);
      return { period, count: rows.length, amount: +rows.reduce((n, p) => n + p.amount, 0).toFixed(2),
        blocked: closed.has(period) || rows.some((r) => r.missingAccounts),
        reason: closed.has(period) ? 'Período cerrado' : rows.some((r) => r.missingAccounts) ? 'Cuentas de depreciación incompletas' : '',
        assets: rows };
    });
    res.json({ target: `${y}-${String(m).padStart(2, '0')}`, periods,
      total: +periods.reduce((n, p) => n + p.amount, 0).toFixed(2),
      blocked: periods.some((p) => p.blocked) || (req.query.catchUp === 'false' && periods.some((p) => p.period !== `${y}-${String(m).padStart(2, '0')}`)),
      tooMany: periods.length > 24 });
  } catch (e) { res.status(500).json({ message: e.message }); }
};

async function processDepreciation({ clinicId, userId, year, month, catchUp = false, session: existingSession = null }) {
    const y = Number(year);
    const m = Number(month);
    if (!Number.isInteger(y) || y < 1900 || !Number.isInteger(m) || m < 1 || m > 12) {
      throw Object.assign(new Error('Año y mes inválidos'), { status: 400 });
    }
    const targetIndex = y * 12 + m - 1;
    const current = new Date();
    if (targetIndex > current.getFullYear() * 12 + current.getMonth()) {
      throw Object.assign(new Error('No se puede depreciar un período futuro'), { status: 400 });
    }
    const result = await runInTransaction(async (session) => {
      const assets = await FixedAsset.find({ clinic: clinicId, status: 'ACTIVO' })
        .populate('category').session(session);
      const indexOf = (date) => date.getFullYear() * 12 + date.getMonth();
      const nextIndex = (asset) => asset.lastDepreciationPeriod
        ? Number(asset.lastDepreciationPeriod.slice(0, 4)) * 12 + Number(asset.lastDepreciationPeriod.slice(5, 7))
        : indexOf(new Date(asset.startDate));
      const eligible = assets.filter((a) =>
        Number(a.monthlyDepreciation) > 0 &&
        a.acquisitionCost - (a.residualValue || 0) - a.accumulatedDepreciation > 0 &&
        nextIndex(a) <= targetIndex
      );
      if (!catchUp && eligible.some((a) => nextIndex(a) < targetIndex)) {
        throw Object.assign(new Error('Hay meses anteriores pendientes; use Depreciar meses pendientes'), { status: 409 });
      }
      const firstIndex = catchUp && eligible.length
        ? Math.min(...eligible.map(nextIndex))
        : targetIndex;
      if (targetIndex - firstIndex >= 24) {
        throw Object.assign(new Error('Hay más de 24 meses pendientes; procese por tramos'), { status: 400 });
      }
      const results = [];
      for (let idx = firstIndex; idx <= targetIndex; idx++) {
        const py = Math.floor(idx / 12);
        const pm = idx % 12 + 1;
        const period = `${py}-${String(pm).padStart(2, '0')}`;
        const endOfMonth = new Date(py, pm, 0, 23, 59, 59);
        const pending = assets.filter((a) =>
          Number(a.monthlyDepreciation) > 0 &&
          nextIndex(a) <= idx &&
          new Date(a.startDate) <= endOfMonth &&
          a.acquisitionCost - (a.residualValue || 0) - a.accumulatedDepreciation > 0
        );
        if (!pending.length) continue;
        await assertPeriodOpen(clinicId, endOfMonth, { session });
        let totalDep = 0;
        const lines = [];
        const touchedAssets = [];
        for (const asset of pending) {
          const remainingBase = (asset.acquisitionCost - (asset.residualValue || 0)) - asset.accumulatedDepreciation;
          const dep = +Math.min(asset.monthlyDepreciation, remainingBase).toFixed(2);
          if (dep <= 0) continue;
          const depAccount = asset.depreciationAccount || asset.category?.depreciationAccount;
          const accumAccount = asset.accumDepreciationAccount || asset.category?.accumDepreciationAccount;
          if (!depAccount || !accumAccount) {
            throw Object.assign(new Error(`Activo ${asset.code} sin cuentas de depreciación completas`), { status: 400 });
          }
          asset.accumulatedDepreciation = +(asset.accumulatedDepreciation + dep).toFixed(2);
          asset.bookValue = +(asset.acquisitionCost - asset.accumulatedDepreciation).toFixed(2);
          asset.lastDepreciationPeriod = period;
          asset.history.push({ period, date: endOfMonth, amount: dep,
            accumulated: asset.accumulatedDepreciation, bookValue: asset.bookValue });
          await asset.save({ session });
          touchedAssets.push(asset._id);
          totalDep += dep;
          lines.push({ account: depAccount, debit: dep, credit: 0, description: `Depreciación ${asset.code} ${period}` });
          lines.push({ account: accumAccount, debit: 0, credit: dep, description: `Depreciación acumulada ${asset.code}` });
        }
        if (!lines.length) continue;
        const map = new Map();
        for (const l of lines) {
          const key = `${l.account}-${l.debit > 0 ? 'D' : 'C'}`;
          const cur = map.get(key) || { account: l.account, debit: 0, credit: 0, description: 'Depreciación mensual' };
          cur.debit = +(cur.debit + l.debit).toFixed(2);
          cur.credit = +(cur.credit + l.credit).toFixed(2);
          map.set(key, cur);
        }
        const entry = await createEntry({ clinicId, date: endOfMonth,
          description: `Depreciación ${period}`, source: 'DEPRECIACION',
          sourceModel: 'FixedAsset', sourceRef: touchedAssets[0],
          sourceAction: `DEPRECIATION:${period}`, lines: Array.from(map.values()),
          userId, session });
        await FixedAsset.updateMany(
          { _id: { $in: touchedAssets }, clinic: clinicId, lastDepreciationPeriod: period, status: 'ACTIVO' },
          { $set: { 'history.$[h].journalEntry': entry._id } },
          { arrayFilters: [{ 'h.period': period }], session }
        );
        results.push({ period, processed: touchedAssets.length,
          totalDepreciation: +totalDep.toFixed(2), journalEntry: entry });
      }
      return { period: `${y}-${String(m).padStart(2, '0')}`,
        processed: results.reduce((n, p) => n + p.processed, 0),
        totalDepreciation: +results.reduce((n, p) => n + p.totalDepreciation, 0).toFixed(2),
        journalEntry: results.at(-1)?.journalEntry || null, periods: results };
    }, { session: existingSession });
    return result;
}

exports.processDepreciation = processDepreciation;

exports.runDepreciation = async (req, res) => {
  try {
    return res.json(await processDepreciation({ ...req.body, clinicId: req.clinicId, userId: req.user._id }));
  } catch (e) {
    res.status(e.status || 400).json({ message: e.message });
  }
};

/**
 * Importación masiva de productos (CSV/JSON simple).
 * body: { rows: [{ code, name, category, salePrice, purchasePrice, stock, taxRate, unlimited,
 *                  inventoryCategory | inventoryCategoryId | categoriaContable | categoria }] }
 *
 * Para productos físicos (insumo no ilimitado) resuelve la categoría contable de
 * inventario (por id o por nombre normalizado). Si no la encuentra, rechaza la fila
 * con error (no crea productos legacy silenciosamente). Errores parciales: continúa
 * con las demás filas y los reporta en `errors`.
 */
exports.importProducts = async (req, res) => {
  try {
    const rows = req.body?.rows || [];
    const catIndex = await buildInventoryCategoryIndex(req.clinicId);
    let created = 0, updated = 0;
    const errors = [];
    for (const r of rows) {
      if (!r.code || !r.name) continue;
      const physical = isPhysicalProduct(r.category, r.unlimited);
      const idValue = r.inventoryCategory || r.inventoryCategoryId || '';
      const textValue = r.categoriaContable || r['categoría contable'] || r.categoria || r['categoría'] || '';
      const { category, error } = resolveInventoryCategoryForRow({ index: catIndex, physical, idValue, textValue });
      if (error) { errors.push(`${r.code}: ${error}`); continue; }

      // Se descartan los alias crudos y el id de categoría sin resolver (evita
      // castear un ObjectId inválido). inventoryCategory solo se persiste si resolvió.
      const { inventoryCategory, inventoryCategoryId, categoriaContable, ...clean } = r;
      delete clean['categoría contable'];
      delete clean['categoría'];
      if (category) {
        clean.inventoryCategory = category._id;
        clean.categoria = category.name; // sincroniza legacy
      }

      const exists = await Product.findOne({ clinic: require('../utils/catalogoEmpresa').filtroCatalogo(req.clinicId), code: r.code });
      if (exists) {
        Object.assign(exists, clean);
        await exists.save(); updated++;
      } else {
        await Product.create({ ...clean, clinic: req.clinicId });
        created++;
      }
    }
    res.json({ created, updated, errors });
  } catch (e) { res.status(400).json({ message: e.message }); }
};

exports.importAssets = async (req, res) => {
  try {
    const rows = req.body?.rows || [];
    let created = 0;
    for (const r of rows) {
      if (!r.code || !r.name || !r.acquisitionCost) continue;
      try {
        const data = { ...r, clinic: req.clinicId, createdBy: req.user._id };
        data.acquisitionDate = data.acquisitionDate ? new Date(data.acquisitionDate) : new Date();
        data.startDate = data.startDate ? new Date(data.startDate) : data.acquisitionDate;
        data.depreciationRate = data.depreciationRate || 10;
        data.usefulLifeMonths = data.usefulLifeMonths || Math.round(1200 / data.depreciationRate);
        const base = data.acquisitionCost - (data.residualValue || 0);
        data.monthlyDepreciation = +(base / data.usefulLifeMonths).toFixed(2);
        data.bookValue = data.acquisitionCost;
        await FixedAsset.create(data);
        created++;
      } catch (e) { /* skip */ }
    }
    res.json({ created });
  } catch (e) { res.status(400).json({ message: e.message }); }
};
