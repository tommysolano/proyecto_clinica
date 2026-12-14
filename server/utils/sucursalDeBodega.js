/**
 * CADA MOVIMIENTO DE INVENTARIO ES DE LA SUCURSAL DE SU BODEGA (14-12-2026, regla del usuario).
 *
 * Antes la capa o el movimiento llevaba la sucursal de QUIEN lo hacía: una venta en Extensión
 * desde la bodega de Extensión quedaba unas veces como «Extensión» y otras como «Central», y
 * la toma física (que miraba la sucursal) se saltaba parte de lo que había en la bodega.
 *
 * Ahora, si la capa o el movimiento tiene bodega, su `clinic` es SIEMPRE la sucursal dueña de
 * esa bodega (BOD004 → Extensión, BOD005 → Laboratorio, BOD001 y BOD006 → Matriz/Central), sin
 * importar desde qué sucursal se hizo. Sin bodega se conserva la de quien lo hizo.
 *
 * Por eso ninguna consulta debe buscar sus movimientos por la sucursal activa: se buscan por su
 * documento (sourceRef / transferGroup) o por bodega, dentro de la empresa.
 */
const mongoose = require('mongoose');

const TTL_MS = 60 * 1000;
const cache = new Map(); // bodega → { clinic, at }

async function sucursalDeBodega(warehouseId) {
  if (!warehouseId) return null;
  const key = String(warehouseId._id || warehouseId);
  if (!mongoose.isValidObjectId(key)) return null;
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < TTL_MS) return hit.clinic;
  const wh = await mongoose.model('Warehouse').findById(key).select('clinic').lean();
  const clinic = wh?.clinic || null;
  cache.set(key, { clinic, at: Date.now() });
  return clinic;
}

/** Al cambiar la sucursal de una bodega, que nadie siga usando la anterior. */
function olvidar(warehouseId = null) {
  if (warehouseId) cache.delete(String(warehouseId._id || warehouseId));
  else cache.clear();
}

async function etiquetar(doc) {
  if (!doc?.warehouse) return;
  const clinic = await sucursalDeBodega(doc.warehouse);
  if (clinic) doc.clinic = clinic;
}

/** Engancha la regla en el esquema (capas y movimientos). */
function aplicarRegla(schema) {
  // create() y save()
  schema.pre('validate', async function () { await etiquetar(this); });
  // insertMany() (la toma física graba así sus ajustes)
  schema.pre('insertMany', function (next, docs) {
    const lista = Array.isArray(docs) ? docs : [docs];
    Promise.all(lista.map(etiquetar)).then(() => next()).catch(next);
  });
}

module.exports = { sucursalDeBodega, olvidar, aplicarRegla };
