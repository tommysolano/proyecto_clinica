/**
 * REPORTE DE COSTOS DE VENTA (nov-2026) — réplica del «Reporte de Costos de Venta» de Contífico
 * que pidió la contadora: elige un MES y una CATEGORÍA de producto (opcional: producto y bodega) y
 * ve, por producto, cuánto se vendió, a qué precio promedio, cuánto costó y el margen.
 *
 * Columnas por producto: código, nombre, unidad, PVP promedio, costo promedio, margen unitario,
 * % costo unitario, cantidad, total ventas, total costo, margen total y % costo.
 *  - Ventas = base SIN IVA de las líneas (ya con descuento), de ventas COMPLETADAS (las anuladas no).
 *  - % costo = costo ÷ ventas.
 *
 * DE DÓNDE SALE EL COSTO de cada línea (el costo HISTÓRICO, nunca el promedio de hoy: si no, el
 * costo de enero cambiaría cada vez que llega una compra nueva):
 *  1. Venta hecha en el sistema → la salida de kardex de esa venta (`InventoryMovement` 'Venta',
 *     valorada por capas FIFO). Es el mismo valor del asiento de costo de la venta. Las unidades
 *     que el kardex dejó SIN valor (capas importadas a costo 0, faltante de stock valorado a un
 *     promedio de 0: ver la auditoría de inventario de nov-2026) se valoran con el respaldo del
 *     punto 3/4 y la fila se marca como estimada: ahí el reporte NO coincide con el asiento.
 *  2. Compuesto con composición fija → lo que costaron sus componentes (linkedItems de la línea).
 *  3. Venta importada de Contífico (sin salida propia) → el `costo_promedio` que Contífico usó
 *     ese día para ese producto: la última salida importada del producto en esa fecha o antes
 *     (todas las salidas de Contífico llevan el promedio vigente). Contífico entrega ese costo
 *     con 2 decimales, por eso el total puede diferir en centavos de su propio reporte.
 *  4. Sin nada de lo anterior (stock que el paciente deja guardado, producto sin historia) →
 *     costo promedio actual del producto, y la fila se MARCA como estimada.
 * Los servicios cargan además el costo de los insumos que se usaron con ellos (ítems vinculados
 * que salieron del inventario en esa venta). Lo que el paciente ya tenía guardado no se vuelve a
 * costear: se costeó cuando lo compró.
 */
const mongoose = require('mongoose');
const Sale = require('../models/Sale');
const Product = require('../models/Product');
const InventoryMovement = require('../models/InventoryMovement');
require('../models/InventoryCategory');

const oid = (v) => new mongoose.Types.ObjectId(String(v));
const r2 = (n) => +(Number(n) || 0).toFixed(2);
const r4 = (n) => +(Number(n) || 0).toFixed(4);
const r6 = (n) => +(Number(n) || 0).toFixed(6);
const TZ = 'America/Guayaquil';
const esIlimitado = (p) => !p || p.unlimited === true || p.category === 'servicio' || p.category === 'programa';
const MESES = ['enero', 'febrero', 'marzo', 'abril', 'mayo', 'junio', 'julio', 'agosto', 'septiembre', 'octubre', 'noviembre', 'diciembre'];

/** Día calendario de Ecuador (YYYY-MM-DD) de una fecha. */
const diaEc = (d) => new Date(d).toLocaleDateString('en-CA', { timeZone: TZ });

/** Base sin IVA de una línea (ya con descuento). Igual que el reporte de ventas por producto. */
function baseLinea(it) {
  let base = Number(it.taxBase);
  if (!Number.isFinite(base) || (!base && Number(it.lineTotal))) base = (Number(it.lineTotal) || 0) - (Number(it.taxAmount) || 0);
  if (!Number.isFinite(base)) base = Number(it.subtotal) || 0;
  return base;
}

/** Rango del período: mes/año (como Contífico) o fechas sueltas. */
function rango(q) {
  const anio = parseInt(q.year, 10);
  const mes = parseInt(q.month, 10);
  if (anio && mes >= 1 && mes <= 12) {
    const mm = String(mes).padStart(2, '0');
    const ultimo = new Date(Date.UTC(anio, mes, 0)).getUTCDate();
    return {
      desde: new Date(`${anio}-${mm}-01T00:00:00.000-05:00`),
      hasta: new Date(`${anio}-${mm}-${String(ultimo).padStart(2, '0')}T23:59:59.999-05:00`),
      etiqueta: `${MESES[mes - 1]} ${anio}`,
    };
  }
  if (q.startDate && q.endDate) {
    const a = String(q.startDate).slice(0, 10);
    const b = String(q.endDate).slice(0, 10);
    return { desde: new Date(`${a}T00:00:00.000-05:00`), hasta: new Date(`${b}T23:59:59.999-05:00`), etiqueta: `${a} al ${b}` };
  }
  throw Object.assign(new Error('Elige el mes y el año'), { status: 400 });
}

/**
 * Costo promedio de Contífico por producto y fecha: las salidas importadas llevan el
 * `costo_promedio` vigente ese día. Devuelve una función (productId, 'YYYY-MM-DD') → costo | null.
 */
async function costosContifico(clinicIds, productIds, hasta) {
  if (!productIds.length) return () => null;
  const movs = await InventoryMovement.find({
    clinic: { $in: clinicIds.map(oid) },
    product: { $in: productIds.map(oid) },
    sourceModel: 'ContificoRecord',
    type: 'salida',
    movementDate: { $lte: hasta },
    unitCost: { $gt: 0 },
  }).select('product movementDate unitCost createdAt').sort({ movementDate: 1, createdAt: 1 }).lean();
  const porProducto = new Map();
  for (const m of movs) {
    const k = String(m.product);
    if (!porProducto.has(k)) porProducto.set(k, []);
    // Contífico fecha sus movimientos al día (medianoche UTC): el día es la parte de fecha.
    porProducto.get(k).push({ dia: new Date(m.movementDate).toISOString().slice(0, 10), costo: Number(m.unitCost) });
  }
  return (productId, dia) => {
    const lista = porProducto.get(String(productId));
    if (!lista) return null;
    // Última salida en ese día o antes (búsqueda binaria).
    let lo = 0; let hi = lista.length - 1; let res = null;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (lista[mid].dia <= dia) { res = lista[mid]; lo = mid + 1; } else hi = mid - 1;
    }
    return res ? res.costo : null;
  };
}

/**
 * @param {string[]} clinicIds  sucursales de la empresa (catálogo y ventas compartidos).
 * @param {object} q  { month, year | startDate, endDate, category, product, warehouse }
 */
async function buildCostosVenta(clinicIds, q = {}) {
  const { desde, hasta, etiqueta } = rango(q);
  const clinicas = clinicIds.map(oid);

  // ── Productos del filtro ──
  let ids = null;
  if (q.category === 'sin') {
    const todos = await Product.find({ clinic: { $in: clinicas }, inventoryCategory: null }).select('_id').lean();
    ids = new Set(todos.map((p) => String(p._id)));
  } else if (q.category && mongoose.isValidObjectId(q.category)) {
    const deCat = await Product.find({ clinic: { $in: clinicas }, inventoryCategory: oid(q.category) }).select('_id').lean();
    ids = new Set(deCat.map((p) => String(p._id)));
  }
  if (q.product && mongoose.isValidObjectId(q.product)) {
    ids = ids ? new Set([...ids].filter((id) => id === String(q.product))) : new Set([String(q.product)]);
  }
  const bodega = q.warehouse && mongoose.isValidObjectId(q.warehouse) ? String(q.warehouse) : null;

  const match = { clinic: { $in: clinicas }, status: 'completada', createdAt: { $gte: desde, $lte: hasta } };
  if (ids) match['items.product'] = { $in: [...ids].map(oid) };
  const ventas = ids && !ids.size ? [] : await Sale.find(match)
    .select('items createdAt warehouse')
    .lean();

  // Líneas del filtro.
  const lineas = [];
  for (const s of ventas) {
    for (const it of s.items || []) {
      if (ids && !ids.has(String(it.product))) continue;
      const wh = it.warehouse || s.warehouse || null;
      if (bodega && String(wh || '') !== bodega) continue;
      lineas.push({ s, it });
    }
  }

  const prodIds = [...new Set(lineas.map((l) => String(l.it.product)))];
  const ventaIds = [...new Set(lineas.map((l) => String(l.s._id)))];
  // Catálogo, salidas de kardex y costos de Contífico no dependen entre sí: se leen a la vez.
  const [prods, salidas, contifico] = await Promise.all([
    Product.find({ _id: { $in: prodIds.map(oid) } })
      .select('code name unit category unlimited averageCost purchasePrice inventoryCategory')
      .populate('inventoryCategory', 'name code')
      .lean(),
    ventaIds.length ? InventoryMovement.find({
      sourceModel: 'Sale', sourceRef: { $in: ventaIds.map(oid) }, type: 'salida', reason: 'Venta',
    }).select('sourceRef product quantity totalCost layerConsumption').lean() : [],
    costosContifico(clinicIds, prodIds, hasta),
  ]);
  const prodInfo = new Map(prods.map((p) => [String(p._id), p]));

  // 1. Salidas de kardex de las ventas del sistema: costo por (venta, producto).
  // Además de su costo, cuántas unidades de la salida quedaron SIN valorar: las que no
  // salieron de una capa con costo (capas importadas a costo 0, o faltante de stock valorado a
  // un promedio de 0). Esas se estiman abajo y la fila se marca.
  const costoKardex = new Map();
  for (const m of salidas) {
    const qty = Number(m.quantity) || 0;
    const total = Number(m.totalCost) || 0;
    const valoradas = (m.layerConsumption || []).filter((c) => Number(c.unitCost) > 0);
    const qtyValorada = valoradas.reduce((a, c) => a + (Number(c.qty) || 0), 0);
    const costoCapas = valoradas.reduce((a, c) => a + (Number(c.qty) || 0) * Number(c.unitCost), 0);
    // El faltante sí quedó valorado si el total supera lo que pusieron las capas.
    const sinValor = total > costoCapas + 0.005 ? 0 : Math.max(0, qty - qtyValorada);
    const k = `${m.sourceRef}:${m.product}`;
    const prev = costoKardex.get(k) || { cost: 0, sinValor: 0 };
    costoKardex.set(k, { cost: prev.cost + total, sinValor: prev.sinValor + sinValor });
  }
  // Cantidad de cada producto por venta: si un producto va en dos líneas, su salida se reparte.
  const cantPorVenta = new Map();
  for (const s of ventas) {
    for (const it of s.items || []) {
      const k = `${s._id}:${it.product}`;
      cantPorVenta.set(k, (cantPorVenta.get(k) || 0) + (Number(it.quantity) || 0));
    }
  }

  // 3. Los costos de Contífico para las ventas importadas ya vienen en `contifico`.

  // ── Agrupado por producto ──
  const filas = new Map();
  for (const { s, it } of lineas) {
    const pid = String(it.product);
    const p = prodInfo.get(pid);
    const qty = Number(it.quantity) || 0;
    const base = baseLinea(it);
    const k = `${s._id}:${pid}`;
    let costo = 0;
    let estimado = false;

    // Costo unitario de respaldo: el promedio de Contífico de ese día, o el promedio actual.
    const respaldo = () => {
      const c = contifico(pid, diaEc(s.createdAt));
      return c != null ? { costo: c, exacto: true } : { costo: Number(p?.averageCost) || Number(p?.purchasePrice) || 0, exacto: false };
    };

    if (costoKardex.has(k)) {
      const total = cantPorVenta.get(k) || qty;
      const parte = total > 0 ? qty / total : 0;
      const kx = costoKardex.get(k);
      costo = kx.cost * parte;
      const sinValor = kx.sinValor * parte;
      if (sinValor > 0.00001) {
        costo += respaldo().costo * sinValor;
        estimado = true;
      }
    } else if (it.composite) {
      costo = (it.linkedItems || []).filter((l) => l.fromComposition).reduce((a, l) => a + (Number(l.cost) || 0), 0);
    } else if (!esIlimitado(p)) {
      // Venta importada de Contífico: su promedio de ese día es el costo exacto que él usó.
      // (Lo que el paciente deja guardado tampoco tiene salida: se estima.)
      const r = respaldo();
      costo = r.costo * qty;
      if (!r.exacto || it.delivery === 'en_clinica') estimado = true;
    }
    // Insumos usados con la línea que salieron del inventario en esta venta (no los de la
    // composición, ya contados arriba, ni lo que el paciente tenía guardado).
    if (!it.composite) {
      for (const l of it.linkedItems || []) {
        if (l.source === 'inventario') costo += Number(l.cost) || 0;
      }
    }

    const f = filas.get(pid) || {
      productId: pid,
      codigo: p?.code || it.productCode || '',
      nombre: p?.name || it.productName || '',
      unidad: p?.unit || 'unidad',
      categoriaId: p?.inventoryCategory?._id ? String(p.inventoryCategory._id) : 'sin',
      categoria: p?.inventoryCategory?.name || 'Sin categoría',
      cantidad: 0, ventas: 0, costo: 0, estimado: false,
    };
    f.cantidad += qty;
    f.ventas += base;
    f.costo += costo;
    if (estimado) f.estimado = true;
    filas.set(pid, f);
  }

  const calc = (f) => {
    const ventasT = r2(f.ventas);
    const costoT = r2(f.costo);
    const pvp = f.cantidad ? f.ventas / f.cantidad : 0;
    const cProm = f.cantidad ? f.costo / f.cantidad : 0;
    return {
      ...f,
      cantidad: r4(f.cantidad),
      pvpPromedio: r4(pvp),
      costoPromedio: r6(cProm),
      margenUnitario: r4(pvp - cProm),
      pctCostoUnitario: pvp ? r2((cProm / pvp) * 100) : 0,
      ventas: ventasT,
      costo: costoT,
      margen: r2(ventasT - costoT),
      pctCosto: ventasT ? r2((costoT / ventasT) * 100) : 0,
    };
  };
  const productos = [...filas.values()].map(calc).sort((a, b) => a.categoria.localeCompare(b.categoria, 'es') || a.codigo.localeCompare(b.codigo, 'es'));

  // Subtotales por categoría (cuando no se filtró una sola) y total general.
  const sumar = (lista) => {
    const t = lista.reduce((a, f) => ({ cantidad: a.cantidad + f.cantidad, ventas: a.ventas + f.ventas, costo: a.costo + f.costo }), { cantidad: 0, ventas: 0, costo: 0 });
    const ventasT = r2(t.ventas); const costoT = r2(t.costo);
    return { cantidad: r4(t.cantidad), ventas: ventasT, costo: costoT, margen: r2(ventasT - costoT), pctCosto: ventasT ? r2((costoT / ventasT) * 100) : 0 };
  };
  const porCat = new Map();
  for (const f of productos) {
    if (!porCat.has(f.categoriaId)) porCat.set(f.categoriaId, { categoriaId: f.categoriaId, categoria: f.categoria, productos: [] });
    porCat.get(f.categoriaId).productos.push(f);
  }
  const categorias = [...porCat.values()].map((c) => ({ ...c, totales: sumar(c.productos) }));

  return {
    periodo: { desde, hasta, etiqueta },
    productos,
    categorias,
    totales: sumar(productos),
    hayEstimados: productos.some((f) => f.estimado),
  };
}

module.exports = { buildCostosVenta, rango, MESES };
