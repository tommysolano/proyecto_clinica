const { accountingScope, requestedScope } = require('../services/accountingScope');
const Clinic = require('../models/Clinic');

/**
 * Los documentos importados conservan su sucursal de archivo y su centro original.
 * Las operaciones nuevas pertenecen a la sucursal activa. Este middleware indica
 * dónde leer el archivo y qué centros históricos corresponden a la sucursal.
 * Lo que no tiene centro en Contífico (bancos, conciliaciones, plan de cuentas,
 * declaraciones) se ve igual, el de la empresa, desde cualquiera de ellas.
 *
 * `X-Accounting-Scope: company` (o `?scope=company`) quita el filtro de centro: la
 * empresa completa. `clinic:<id>` lee el centro de otra sucursal ligada de la empresa
 * (solo GET/HEAD; ver services/accountingScope.requestedScope). Una sucursal sin centro
 * ligado conserva su alcance normal. `req.activeClinicId` guarda la sucursal activa.
 *
 * `reads` limita el cambio a GET/HEAD: en las rutas donde una sucursal también ESCRIBE
 * sus propios documentos (ventas, facturas), la escritura sigue en su sucursal.
 * `skip` excluye rutas operativas de la sucursal (p. ej. las opciones de cobro del cajero).
 */
module.exports = function accountingScopeMiddleware({ reads = false, skip = [] } = {}) {
  return async function accountingScopeHandler(req, res, next) {
    try {
      if (!req.clinicId || req.accountingScope) return next();
      if (reads && !['GET', 'HEAD'].includes(req.method)) return next();
      if (skip.some((path) => req.path === path || req.path.startsWith(`${path}/`))) return next();
      // Otra sucursal solo para leer: lo que se escribe sigue en la sucursal activa.
      const requested = await requestedScope(req, { allowOtherBranch: ['GET', 'HEAD'].includes(req.method) });
      const own = await accountingScope(req.clinicId);
      if (!own.linked) return next();
      const scope = await accountingScope(requested.clinicId, { company: requested.company });
      if (!scope.linked) return next();
      req.activeClinicId = req.clinicId;
      // Sucursal cuyo centro se lee: sus documentos nuevos (guardados en ella) entran también.
      req.userClinicId = requested.clinicId;
      req.clinicId = String(scope.dataClinic);
      req.costCenterScope = scope.costCenter
        ? (scope.costCenterIds.length > 1 ? { $in: scope.costCenterIds } : scope.costCenter._id) : null;
      req.accountingScope = scope;
      if (scope.company) {
        const active = await Clinic.findById(req.userClinicId).select('company').lean();
        req.companyClinicIds = active?.company
          ? (await Clinic.find({ company: active.company }).select('_id').lean()).map((clinic) => clinic._id)
          : [req.clinicId, req.userClinicId];
      }
      next();
    } catch (error) {
      next(error);
    }
  };
};
