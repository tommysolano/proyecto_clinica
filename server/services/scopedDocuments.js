'use strict';

/**
 * La importación histórica sigue en el almacén contable de Contífico. Una venta
 * nueva se guarda en la sucursal que la efectuó. Ambos conjuntos deben ser
 * visibles en la sucursal, sin exponer documentos de otro centro histórico.
 */
function scopedDocuments(req, costCenterField = 'costCenter') {
  if (req.companyClinicIds?.length) return { clinic: { $in: req.companyClinicIds } };
  const historical = { clinic: req.clinicId };
  if (req.costCenterScope) historical[costCenterField] = req.costCenterScope;
  if (!req.userClinicId || String(req.userClinicId) === String(req.clinicId)) return historical;
  return { $or: [historical, { clinic: req.userClinicId }] };
}

/**
 * DOCUMENTO SOBRE EL QUE SE ACTÚA (anular, reintentar, acreditar): cualquiera de la EMPRESA
 * de la sucursal activa (el super admin, cualquiera). Las escrituras no pasan por
 * accountingScope; la operación se hace luego en la sucursal del documento.
 */
async function documentoDeLaEmpresa(Model, req, id) {
  const doc = await Model.findById(id).catch(() => null);
  if (!doc) return null;
  if (req.user?.isSuperAdmin) return doc;
  const activas = [req.clinicId, req.userClinicId].filter(Boolean).map(String);
  if (activas.includes(String(doc.clinic))) return doc;
  const { ensureCompanyCache, companyOfClinicSync } = require('../utils/companies');
  await ensureCompanyCache();
  const empresa = companyOfClinicSync(doc.clinic);
  return empresa && activas.some((c) => companyOfClinicSync(c) === empresa) ? doc : null;
}

module.exports = { scopedDocuments, documentoDeLaEmpresa };
