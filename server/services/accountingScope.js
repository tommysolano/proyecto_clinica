'use strict';

// El histórico de Contífico se conserva en su almacén de importación, con los
// centros originales. Los centros y bodegas operativos pertenecen a cada sucursal.
// accountingDataClinic indica dónde leer el histórico; los documentos nuevos se
// escriben en la sucursal. `company` muestra el histórico completo.
const mongoose = require('mongoose');
const Clinic = require('../models/Clinic');
require('../models/CostCenter');

// Corre en cada petición contable: el vínculo sucursal-centro casi nunca cambia.
const CACHE_MS = 60 * 1000;
const cache = new Map();

async function linkedCostCenter(clinicId) {
  const key = String(clinicId);
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.mapping;
  const clinic = await Clinic.findById(clinicId).select('name accountingCostCenter accountingDataClinic accountingImportCostCenters')
    .populate('accountingCostCenter', 'code name clinic').lean();
  const mapping = { costCenter: clinic?.accountingCostCenter || null,
    dataClinic: clinic?.accountingDataClinic || null,
    importCostCenters: clinic?.accountingImportCostCenters || [] };
  cache.set(key, { at: Date.now(), mapping });
  return mapping;
}

async function accountingScope(clinicId, { company = false } = {}) {
  const { costCenter, dataClinic, importCostCenters } = await linkedCostCenter(clinicId);
  if (!costCenter) {
    return { dataClinic: new mongoose.Types.ObjectId(String(clinicId)), costCenter: null, linked: false, company: false };
  }
  return { dataClinic: new mongoose.Types.ObjectId(String(dataClinic || costCenter.clinic)),
    costCenter: company ? null : costCenter,
    costCenterIds: company ? [] : (importCostCenters.length ? importCostCenters : [costCenter._id]),
    sucursalCostCenter: costCenter, linked: true, company: Boolean(company) };
}

/**
 * ¿Las dos sucursales son de la misma empresa? (utils/companies cachea el mapa). Sin
 * empresas configuradas (ninguna predeterminada) todas cuentan como una sola, como antes.
 */
async function sameCompany(a, b) {
  const { ensureCompanyCache, companyOfClinicSync } = require('../utils/companies');
  await ensureCompanyCache();
  return (companyOfClinicSync(a) || null) === (companyOfClinicSync(b) || null);
}

/**
 * ALCANCE PEDIDO (dic-2026). El selector «Contabilidad» de la cabecera ofrece «Toda la
 * empresa» (lo predeterminado) y el centro de costo de CADA sucursal ligada de la empresa,
 * sin tener que cambiar de sucursal. Llega como `X-Accounting-Scope` (o `?scope=`):
 *   - `company`        → la empresa entera;
 *   - `clinic:<id>`    → el centro de esa sucursal (ligada y de la misma empresa);
 *   - sin valor        → el centro de la sucursal activa (clientes antiguos, scripts, tests).
 * Otra sucursal solo se acepta en LECTURAS (`allowOtherBranch`): lo que se escribe sigue
 * siendo de la sucursal activa. Un valor que no se puede usar cae en «Toda la empresa», lo
 * mismo que muestra el cliente. Devuelve la sucursal cuyo centro se lee y si es la empresa.
 */
async function requestedScope(req, { allowOtherBranch = true } = {}) {
  const active = req.clinicId;
  const raw = String(req.get?.('x-accounting-scope') || req.query?.scope || '').trim();
  if (raw.toLowerCase() === 'company') return { clinicId: active, company: true };
  if (!raw.toLowerCase().startsWith('clinic:')) return { clinicId: active, company: false };
  const target = raw.slice('clinic:'.length);
  if (String(target) === String(active) || !allowOtherBranch) return { clinicId: active, company: false };
  if (!mongoose.isValidObjectId(target) || !(await sameCompany(active, target))) return { clinicId: active, company: true };
  const [own, other] = await Promise.all([linkedCostCenter(active), linkedCostCenter(target)]);
  if (!own.costCenter || !other.costCenter) return { clinicId: active, company: true };
  return { clinicId: String(target), company: false };
}

/** Opciones del selector: las sucursales de la empresa ligadas a un centro, por código. */
async function scopeOptions(activeClinicId) {
  const { ensureCompanyCache, companyOfClinicSync, clinicsOfCompanySync } = require('../utils/companies');
  await ensureCompanyCache();
  const company = companyOfClinicSync(activeClinicId);
  const clinics = await Clinic.find({ ...(company ? { _id: { $in: clinicsOfCompanySync(company) } } : { company: null }),
    accountingCostCenter: { $ne: null } })
    .select('name accountingCostCenter').populate('accountingCostCenter', 'code name').lean();
  return clinics.filter((c) => c.accountingCostCenter)
    .map((c) => ({ value: `clinic:${c._id}`, clinicId: String(c._id), clinicName: c.name,
      costCenter: { _id: c.accountingCostCenter._id, code: c.accountingCostCenter.code, name: c.accountingCostCenter.name } }))
    .sort((a, b) => String(a.costCenter.code).localeCompare(String(b.costCenter.code), 'es', { numeric: true }));
}

/**
 * Lo que el cliente necesita para mostrar el alcance activo. `branchClinicId` es la
 * sucursal cuyo centro se está leyendo (puede no ser la activa).
 */
function describeScope(scope, branchClinicId = null) {
  if (!scope?.linked) return { linked: false, company: false, costCenter: null, sucursalCostCenter: null, selected: null };
  const pick = (center) => (center ? { _id: center._id, code: center.code, name: center.name } : null);
  return { linked: true, company: scope.company, costCenter: pick(scope.costCenter), sucursalCostCenter: pick(scope.sucursalCostCenter),
    selected: scope.company || !branchClinicId ? 'company' : `clinic:${branchClinicId}` };
}

module.exports = { accountingScope, describeScope, requestedScope, scopeOptions };
