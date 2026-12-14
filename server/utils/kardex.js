const InventoryLayer = require('../models/InventoryLayer');

function round2(n) {
  return +Number(n || 0).toFixed(2);
}
function round4(n) {
  return +Number(n || 0).toFixed(4);
}

/**
 * Planifica el consumo FIFO de una cantidad contra una lista de capas (ya
 * ordenadas por fecha asc). Función pura, sin DB, para poder probarla aislada.
 *
 * @returns {{ plan: Array<{layerId, qty, unitCost}>, totalCost, shortfall }}
 */
function planConsumption(layers, qty) {
  let remaining = round4(qty);
  const plan = [];
  let totalCost = 0;
  for (const layer of layers) {
    if (remaining <= 0.00001) break;
    const available = round4(layer.qtyRemaining);
    if (available <= 0) continue;
    const take = Math.min(available, remaining);
    plan.push({ layerId: layer._id || layer.id || null, qty: round4(take), unitCost: layer.unitCost });
    totalCost = round2(totalCost + take * layer.unitCost);
    remaining = round4(remaining - take);
  }
  return { plan, totalCost, shortfall: round4(Math.max(0, remaining)) };
}

function withSession(query, session) {
  return session ? query.session(session) : query;
}

/**
 * Registra una entrada de stock creando una capa valorada.
 */
async function receiveStock({ clinicId, product, warehouse = null, costCenter = null, lot = '', expiryDate = null,
  quantity, unitCost, date = new Date(), sourceModel = null, sourceRef = null, userId = null }, session) {
  const qty = round4(quantity);
  if (!Number.isFinite(qty) || qty <= 0) throw Object.assign(new Error('Cantidad de entrada inválida'), { status: 400 });
  if (sourceModel !== 'Opening') await require('./inventoryStock').ensureOpeningStock(product, session);
  const [layer] = await InventoryLayer.create([{
    clinic: clinicId,
    product,
    warehouse,
    costCenter: costCenter || null,
    lot: lot || '',
    expiryDate: expiryDate || null,
    qtyInitial: qty,
    qtyRemaining: qty,
    unitCost: round4(Math.max(0, unitCost)),
    date,
    sourceModel,
    sourceRef,
    createdBy: userId,
  }], session ? { session } : {});
  await require('./inventoryStock').syncProductStock(product, session);
  return layer;
}

/**
 * Consume stock por FIFO (o por lote específico si se indica). Aplica el plan a
 * las capas y devuelve el costo total de la salida y el detalle consumido.
 */
async function issueStock({ clinicId, product, warehouse = null, quantity, lot = null, allowNegative = false,
  unitCost = 0, sourceModel = null, sourceRef = null, date = new Date(), unassignedOnly = false }, session) {
  const qty = round4(quantity);
  if (!Number.isFinite(qty) || qty <= 0) throw Object.assign(new Error('Cantidad de salida inválida'), { status: 400 });
  await require('./inventoryStock').ensureOpeningStock(product, session);

  const filter = { clinic: clinicId, product, qtyRemaining: { $gt: 0 } };
  // La bodega autorizada identifica la ubicación; los registros importados
  // pueden conservar una clínica de archivo distinta de la sede operativa.
  if (warehouse) { filter.warehouse = warehouse; delete filter.clinic; }
  else if (unassignedOnly) filter.warehouse = null;
  if (lot) filter.lot = lot;
  const layers = await withSession(
    InventoryLayer.find(filter).sort({ date: 1, createdAt: 1 }),
    session
  );

  const { plan, totalCost, shortfall } = planConsumption(layers, qty);
  const balance = await currentStock({ clinicId, product, warehouse, unassignedOnly }, session);
  if ((shortfall > 0.00001 || balance.qty + 0.00001 < qty) && !allowNegative) {
    throw Object.assign(new Error('Stock insuficiente en capas de inventario'), { status: 400 });
  }

  const byId = new Map(layers.map((l) => [String(l._id), l]));
  for (const p of plan) {
    const layer = byId.get(String(p.layerId));
    if (!layer) continue;
    layer.qtyRemaining = round4(layer.qtyRemaining - p.qty);
    if (layer.qtyRemaining <= 0.00001) {
      layer.qtyRemaining = 0;
      layer.exhausted = true;
    }
    await layer.save({ session });
  }

  // La salida completa debe persistir: un faltante no puede desaparecer al
  // llegar a cero y reaparecer como stock disponible con la siguiente compra.
  if (shortfall > 0.00001 && allowNegative) {
    // El déficit es de la BODEGA: el modelo le pone la sucursal dueña de la bodega, no la que
    // vendió (utils/sucursalDeBodega). Con la que vendió, la toma física no lo veía (dic-2026).
    const [deficit] = await InventoryLayer.create([{
      clinic: clinicId, product, warehouse, lot: lot || '', qtyInitial: 0,
      qtyRemaining: -shortfall, unitCost: round4(Math.max(0, unitCost)), date,
      sourceModel, sourceRef, exhausted: true,
    }], session ? { session } : {});
    plan.push({ layerId: deficit._id, qty: shortfall, unitCost: deficit.unitCost });
  }

  await require('./inventoryStock').syncProductStock(product, session);
  return { totalCost: round2(totalCost), consumption: plan, shortfall };
}

/**
 * Revierte una salida devolviendo las cantidades a sus capas originales.
 * `consumption` es el detalle guardado al emitir (layerId + qty).
 */
async function reverseIssue({ consumption }, session) {
  const touched = new Set();
  for (const c of consumption || []) {
    if (!c.layerId) continue;
    const layer = await withSession(InventoryLayer.findById(c.layerId), session);
    if (!layer) continue;
    layer.qtyRemaining = round4(layer.qtyRemaining + c.qty);
    if (layer.qtyRemaining > 0) layer.exhausted = false;
    await layer.save({ session });
    touched.add(String(layer.product));
  }
  for (const product of touched) await require('./inventoryStock').syncProductStock(product, session);
}

/**
 * Revierte entradas creadas por un documento fuente (p.ej. anulación de compra):
 * descuenta de cada capa lo que aún queda. Si una capa ya fue consumida en parte,
 * solo se puede retirar lo remanente (limitación conocida del FIFO ante consumo
 * cruzado; el resto debería corregirse con un ajuste/merma explícito).
 */
async function reverseReceiptBySource({ clinicId, sourceModel, sourceRef }, session) {
  const layers = await withSession(
    // Por documento, en toda la empresa: la capa lleva la sucursal de su bodega, que puede no
    // ser la del documento (una compra de Matriz que entra a la bodega de Extensión).
    InventoryLayer.find({ clinic: require('./catalogoEmpresa').filtroCatalogo(clinicId), sourceModel, sourceRef }),
    session
  );
  let removed = 0;
  let blocked = 0;
  const touched = new Set();
  for (const layer of layers) {
    const consumed = round4(layer.qtyInitial - layer.qtyRemaining);
    blocked = round4(blocked + consumed);
    removed = round4(removed + layer.qtyRemaining);
    layer.qtyRemaining = 0;
    layer.exhausted = true;
    await layer.save({ session });
    touched.add(String(layer.product));
  }
  for (const product of touched) await require('./inventoryStock').syncProductStock(product, session);
  return { removed, blocked };
}

/**
 * Stock y valor actuales (suma de capas vivas).
 */
async function currentStock({ clinicId, product, warehouse = null, unassignedOnly = false }, session) {
  const match = { clinic: clinicId, product, qtyRemaining: { $ne: 0 } };
  if (warehouse) { match.warehouse = warehouse; delete match.clinic; }
  else if (unassignedOnly) match.warehouse = null;
  const layers = await withSession(InventoryLayer.find(match), session);
  let qty = 0;
  let value = 0;
  for (const l of layers) {
    qty = round4(qty + l.qtyRemaining);
    value = round2(value + l.qtyRemaining * l.unitCost);
  }
  return { qty, value, averageCost: qty > 0 ? round4(value / qty) : 0 };
}

module.exports = {
  planConsumption,
  receiveStock,
  issueStock,
  reverseIssue,
  reverseReceiptBySource,
  currentStock,
  round2,
  round4,
};
