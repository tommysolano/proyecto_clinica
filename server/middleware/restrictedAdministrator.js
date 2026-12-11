const PRIVILEGED_ROLES = ['admin', 'contabilidad', 'asistente_contable'];

function restrictedAdministratorApi(url, method = 'GET') {
  let path = String(url || '').split('?')[0];
  try { path = decodeURIComponent(path); } catch { return true; }
  path = path.toLowerCase().replace(/\/+$/, '');
  const under = (base) => path === base || path.startsWith(`${base}/`);
  if (['/api/accounting-reports', '/api/sales-reports', '/api/tax-declarations', '/api/sri-annexes',
    '/api/accounting-health', '/api/audit-logs', '/api/cash-flow', '/api/contifico-archive']
    .some(under)) return true;
  if (under('/api/subledger') && path !== '/api/subledger') return true;
  if (path === '/api/reports/sales-by-item.xlsx') return true;
  if (/^\/api\/journal-entries\/(ledger|trial-balance)(\.xlsx)?$/.test(path) || path === '/api/dashboard/accounting') return true;
  if (['GET', 'HEAD', 'OPTIONS'].includes(method.toUpperCase())) return false;
  // El administrador puede completar el inventario físico. Esta excepción no
  // habilita movimientos manuales, traslados ni mantenimiento de bodegas.
  const verb = method.toUpperCase();
  if ((verb === 'POST' && path === '/api/inventory-advanced/counts')
    || (['PUT', 'DELETE'].includes(verb) && /^\/api\/inventory-advanced\/counts\/[^/]+$/.test(path))
    || (verb === 'POST' && /^\/api\/inventory-advanced\/counts\/[^/]+\/(refresh|sheet|confirm)$/.test(path))) return false;
  if (['/api/products', '/api/inventory', '/api/inventory-advanced'].some(under)) return true;
  if (/^\/api\/transfer-requests\/[^/]+\/(approve|dispatch)$/.test(path)) return true;
  if (/^\/api\/invoices\/[^/]+\/anular$/.test(path) || /^\/api\/sales\/[^/]+\/cancel$/.test(path)) return true;
  if (/^\/api\/purchase-invoices\/[^/]+\/void$/.test(path) || (under('/api/purchase-invoices') && method.toUpperCase() === 'DELETE')) return true;
  if (/^\/api\/credit-debit-notes\/[^/]+\/void$/.test(path)) return true;
  // Las importaciones de productos/activos también escriben el inventario.
  if (/^\/api\/data-import\/(products|assets|productos|activos|categorias)$/.test(path)) return true;
  if (/^\/api\/purchase-invoices\/(wipe|import-txt|import-xml)$/.test(path)) return true;
  return false;
}

async function allowAdministratorRequest(req, res) {
  if (req.user?.isSuperAdmin || req.role !== 'administrador') return true;
  const deny = (message) => { res.status(403).json({ message }); return false; };
  if (restrictedAdministratorApi(req.originalUrl, req.method)) {
    return deny('El administrador no puede modificar inventario, anular facturas ni acceder a reportes contables');
  }
  const path = decodeURIComponent(String(req.originalUrl || '').split('?')[0]).replace(/\/+$/, '');
  const writes = !['GET', 'HEAD', 'OPTIONS'].includes(req.method.toUpperCase());
  if (writes && /^\/api\/purchase-invoices(?:\/|$)/i.test(path) && !path.endsWith('/datos-sri')) {
    const hasInventory = (items) => (items || []).some((i) => {
      if (i.lineType === 'GASTO') return false;
      const asset = i.fixedAsset;
      return ['INVENTARIO', 'ACTIVO_FIJO'].includes(i.lineType) || !!i.product
        || !!(asset && (asset.category || asset.name || asset.code || asset.assetAccount));
    });
    const purchaseId = path.match(/^\/api\/purchase-invoices\/([a-f\d]{24})(?:\/authorize)?$/i)?.[1];
    const existing = purchaseId && await require('../models/PurchaseInvoice').findById(purchaseId).select('items.lineType').lean();
    if (hasInventory(req.body?.items) || hasInventory(existing?.items)) return deny('El administrador no puede modificar compras que afecten inventario o activos');
  }
  if (writes && /^\/api\/users(?:\/|$)/i.test(path)) {
    const body = req.body || {};
    const assignments = [...(Array.isArray(body.clinics) ? body.clinics : []), ...(Array.isArray(body.assignments) ? body.assignments : [])];
    if (body.isSuperAdmin || PRIVILEGED_ROLES.includes(body.role) || assignments.some((a) => PRIVILEGED_ROLES.includes(a?.role))) {
      return deny('Solo el director general puede asignar roles con permisos superiores al administrador');
    }
    const targetId = path.match(/^\/api\/users\/([a-f\d]{24})(?:\/|$)/i)?.[1];
    if (targetId) {
      const target = await require('../models/User').findById(targetId).select('isSuperAdmin clinics').lean();
      if (target?.isSuperAdmin || target?.clinics?.some((c) => PRIVILEGED_ROLES.includes(c.role))) {
        return deny('Solo el director general puede modificar este usuario');
      }
      if (String(req.user._id) === targetId && assignments.some((a) => a.role && a.role !== 'administrador')) {
        return deny('No puedes cambiar tu propio rol de administrador');
      }
    }
  }
  return true;
}

module.exports = { restrictedAdministratorApi, allowAdministratorRequest };
