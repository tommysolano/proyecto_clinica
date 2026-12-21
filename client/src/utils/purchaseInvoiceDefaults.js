export function withPurchasePrice(item, unitPrice) {
  const next = { ...item, unitPrice };
  if (next._descPct != null) {
    next.discount = +((Number(next.quantity) || 0) * unitPrice * next._descPct / 100).toFixed(2);
  }
  return next;
}

export function withPurchaseWarehouse(item, warehouse, costCenter) {
  return { ...item, warehouse, costCenter: item.costCenter || costCenter || '' };
}

export function withPurchaseInventoryDefaults(item, defaults, warehouses) {
  if (item.lineType !== 'INVENTARIO' || !defaults) return item;
  let next = { ...item };
  if (defaults.ivaRate != null) next.ivaRate = defaults.ivaRate;
  if (defaults.warehouse) {
    const wh = warehouses.find((w) => String(w._id) === String(defaults.warehouse));
    next = withPurchaseWarehouse(next, defaults.warehouse, wh?.costCenter?._id || wh?.costCenter);
  }
  return next;
}

export function applyPurchasePrices(items, prices, requestedLines) {
  const byProduct = new Map(prices.map((p) => [p.product, p.unitPrice]));
  const requested = new Map(requestedLines);
  return items.map((it) => {
    if (it.lineType !== 'INVENTARIO' || it._priceProtected || requested.get(it._uid) !== it.product) return it;
    return withPurchasePrice(it, byProduct.get(it.product) ?? it._fallbackPrice ?? 0);
  });
}
