const COST_FIELDS = ['purchasePrice', 'averageCost', 'lastPurchasePrice'];

// No usar la herencia de requireRole('admin'): Administrador no ve costos.
const canViewProductCosts = (req) => !!req.user?.isSuperAdmin
  || ['admin', 'contabilidad', 'asistente_contable'].includes(req.role);

function stripProductCosts(product) {
  const result = product?.toObject ? product.toObject() : { ...product };
  for (const field of COST_FIELDS) delete result[field];
  return result;
}

const visibleProduct = (req, product) => canViewProductCosts(req) ? product : stripProductCosts(product);

function protectHiddenCosts(req) {
  if (!canViewProductCosts(req)) {
    for (const field of COST_FIELDS) delete req.body[field];
  }
}

module.exports = { canViewProductCosts, visibleProduct, protectHiddenCosts };
