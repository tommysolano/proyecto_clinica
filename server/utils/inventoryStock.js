const Product = require('../models/Product');
const InventoryLayer = require('../models/InventoryLayer');

async function ensureOpeningStock(productId, session = null) {
  if (await InventoryLayer.exists({ product: productId }).session(session)) return;
  const product = await Product.findById(productId).session(session);
  if (!product || product.unlimited || !(product.stock > 0)) return;
  // Solo saldos anteriores al kardex, una vez para todo el producto. Nunca
  // reconstruir una apertura porque se agotó una sucursal.
  await InventoryLayer.create([{
    clinic: product.clinic, product: productId, warehouse: null,
    qtyInitial: product.stock, qtyRemaining: product.stock,
    unitCost: product.averageCost || product.purchasePrice || 0,
    date: new Date('2000-01-01'), sourceModel: 'Opening',
  }], session ? { session } : {});
}

// Las capas (incluidos los déficits) son la fuente del saldo. Nunca sustituir el
// total de la empresa por el de la sucursal desde la que se está trabajando.
async function syncProductStock(productId, session = null) {
  const rows = await InventoryLayer.aggregate([
    { $match: { product: new (require('mongoose').Types.ObjectId)(String(productId)) } },
    { $group: { _id: '$clinic', stock: { $sum: '$qtyRemaining' },
      value: { $sum: { $multiply: ['$qtyRemaining', '$unitCost'] } } } },
  ]).session(session);
  const stock = +rows.reduce((n, r) => n + r.stock, 0).toFixed(4);
  const value = rows.reduce((n, r) => n + r.value, 0);
  await Product.updateOne({ _id: productId }, { $set: {
    stock, stockByClinic: rows.map((r) => ({ clinic: r._id, stock: +r.stock.toFixed(4) })),
    averageCost: stock > 0 ? +Math.max(0, value / stock).toFixed(4) : 0,
  } }, { session });
  return { stock, averageCost: stock > 0 ? +Math.max(0, value / stock).toFixed(4) : 0 };
}

module.exports = { syncProductStock, ensureOpeningStock };
