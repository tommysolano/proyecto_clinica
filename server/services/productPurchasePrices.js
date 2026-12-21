const PurchaseInvoice = require('../models/PurchaseInvoice');

// Precio unitario del último ingreso registrado, para cualquier proveedor de
// la empresa. Se consulta el historial: el costo cacheado en Product no cubre
// servicios ni retrocede al anular una compra. No modifica el catálogo.
async function annotateLastPurchasePrices(products, clinicIds) {
  if (!products.length) return;
  const ids = products.map((product) => product._id);
  const prices = await PurchaseInvoice.aggregate([
    { $match: { clinic: { $in: clinicIds }, status: { $in: ['REGISTRADA', 'PAGADA'] },
      docType: 'FACTURA', 'items.product': { $in: ids } } },
    { $project: { items: 1, createdAt: 1 } },
    { $unwind: { path: '$items', includeArrayIndex: 'lineIndex' } },
    { $match: { 'items.product': { $in: ids }, 'items.quantity': { $gt: 0 }, 'items.unitPrice': { $gte: 0 } } },
    // Una factura atrasada recién ingresada sigue siendo el último ingreso.
    // Si el ítem se repite, se toma la última línea de ese documento.
    { $sort: { createdAt: -1, _id: -1, lineIndex: -1 } },
    { $group: { _id: '$items.product', unitPrice: { $first: '$items.unitPrice' } } },
  ]).allowDiskUse(true);
  const byProduct = new Map(prices.map((row) => [String(row._id), row.unitPrice]));
  for (const product of products) product.lastPurchasePrice = byProduct.get(String(product._id)) ?? null;
}

module.exports = { annotateLastPurchasePrices };
