const mongoose = require('mongoose');
const Product = require('../models/Product');
const InventoryLayer = require('../models/InventoryLayer');
const { filtroCatalogo } = require('../utils/catalogoEmpresa');
const { runInTransaction } = require('../utils/accounting');

async function diagnose(clinicId, session = null) {
  const products = await Product.find({ clinic: filtroCatalogo(clinicId), unlimited: { $ne: true },
    category: { $nin: ['servicio', 'programa'] }, isComposite: { $ne: true } }).select('code name stock').session(session).lean();
  const layers = await InventoryLayer.aggregate([
    { $match: { product: { $in: products.map((p) => p._id) } } },
    { $group: { _id: '$product', stock: { $sum: '$qtyRemaining' }, layers: { $sum: 1 },
      unassigned: { $sum: { $cond: [{ $eq: [{ $ifNull: ['$warehouse', null] }, null] }, '$qtyRemaining', 0] } },
      deficits: { $sum: { $cond: [{ $lt: ['$qtyRemaining', 0] }, '$qtyRemaining', 0] } } } },
  ]).session(session);
  const map = new Map(layers.map((l) => [String(l._id), l]));
  return products.map((p) => {
    const layer = map.get(String(p._id));
    return { _id: p._id, code: p.code, name: p.name, shown: p.stock, ledger: layer ? +layer.stock.toFixed(4) : null,
      difference: layer ? +(layer.stock - p.stock).toFixed(4) : null,
      unassigned: layer?.unassigned || 0, deficit: layer?.deficits || 0,
      canRecalculate: !!layer, needsOpening: !layer && Number(p.stock) !== 0,
    };
  }).filter((r) => r.needsOpening || r.difference || r.unassigned || r.deficit);
}

exports.list = async (req, res) => {
  try { res.json({ rows: await diagnose(req.clinicId) }); }
  catch { res.status(500).json({ message: 'No se pudo revisar la consistencia del inventario.' }); }
};

exports.recalculate = async (req, res) => {
  try {
    const ids = req.body.products;
    if (!Array.isArray(ids) || !ids.length || ids.length > 200 || ids.some((id) => !mongoose.isValidObjectId(id))) {
      return res.status(400).json({ message: 'Selecciona entre 1 y 200 productos del diagnóstico.' });
    }
    const updated = await runInTransaction(async (session) => {
      const rows = await diagnose(req.clinicId, session);
      const selected = rows.filter((r) => ids.includes(String(r._id)) && r.canRecalculate && r.difference);
      // Solo se corrige el resumen del catálogo. No se inventan entradas,
      // bodegas, cantidades físicas ni movimientos históricos.
      for (const row of selected) await require('../utils/inventoryStock').syncProductStock(row._id, session);
      return selected.length;
    });
    res.json({ updated });
  } catch (e) { res.status(e.status || 500).json({ message: 'No se pudo recalcular el resumen. No se modificaron existencias físicas.' }); }
};

exports.diagnose = diagnose;
