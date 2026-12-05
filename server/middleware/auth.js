const jwt = require('jsonwebtoken');
const { getAuthUser } = require('../utils/userCache');
const { isAccessBlocked, blockMessage } = require('../utils/accessControl');
const { DOCTOR_ROLE, DOCTOR_SPECIALTY_ROLES } = require('../constants/roles');

/**
 * Verifica el JWT y carga el usuario.
 * Si el token incluye `clinicId`, lo expone en `req.clinicId` y resuelve `req.role`.
 */
const auth = async (req, res, next) => {
  try {
    const token = req.header('Authorization')?.replace('Bearer ', '');
    if (!token) {
      return res.status(401).json({ message: 'No autorizado, token requerido' });
    }

    // Las sesiones no caducan (ver authController.signToken). `ignoreExpiration`
    // mantiene vivos también los tokens emitidos antes con caducidad de 7 días.
    let decoded;
    try {
      decoded = jwt.verify(token, process.env.JWT_SECRET, { ignoreExpiration: true });
    } catch {
      return res.status(401).json({ message: 'Token inválido' });
    }
    // Cacheado unos segundos: este middleware corre en CADA petición y esta
    // búsqueda era 118 ms de peaje fijo contra Atlas, más la firma digital en
    // base64 que nadie lee desde aquí. Ver utils/userCache.js.
    const user = await getAuthUser(decoded.id);
    if (!user || !user.active) {
      return res.status(401).json({ message: 'No autorizado' });
    }

    req.user = user;
    req.tokenPayload = decoded;

    // Bloqueo de acceso al sistema (gestionado por el super-admin). Aplica a
    // cualquier petición autenticada; el super-admin y los usuarios exceptuados
    // nunca se bloquean.
    const block = await isAccessBlocked(user);
    if (block.blocked) {
      return res.status(403).json({ message: blockMessage(block.rule), code: 'ACCESS_BLOCKED' });
    }

    if (decoded.clinicId) {
      req.clinicId = decoded.clinicId;
      // Empresa de la sucursal activa (utils/companies). El mapa se calienta aquí
      // para que las preguntas síncronas de después (rol, alcance) lo tengan.
      const { ensureCompanyCache, companyOfClinicSync } = require('../utils/companies');
      await ensureCompanyCache();
      req.companyId = companyOfClinicSync(decoded.clinicId);
      const role = user.getRoleForClinic(decoded.clinicId);
      if (!role && !user.isSuperAdmin) {
        return res.status(403).json({ message: 'No tienes acceso a esta clínica' });
      }
      req.role = user.isSuperAdmin && !role ? 'admin' : role;
    }

    if (!user.isSuperAdmin && req.role === 'asistente_contable'
      && require('./asistenteContable').restrictedAssistantApi(req.originalUrl, req.method)) {
      return res.status(403).json({ message: 'No tienes permisos para esta acción' });
    }

    if (!await require('./restrictedAdministrator').allowAdministratorRequest(req, res)) return;

    next();
  } catch (error) {
    // Aquí solo llegan fallos del SERVIDOR (base de datos lenta o caída, caché de
    // empresas…), nunca un token malo. Antes respondían 401 y el frontend, al
    // ver un 401, cerraba la sesión: un tropiezo de Atlas echaba a la gente.
    console.error('[auth] fallo verificando la sesión:', error.message);
    res.status(503).json({
      message: 'No se pudo verificar la sesión en este momento. Inténtalo de nuevo en unos segundos.',
      code: 'AUTH_UNAVAILABLE',
    });
  }
};

/**
 * Garantiza que el token incluya clinicId (para rutas tenant-scoped).
 */
const requireClinic = (req, res, next) => {
  if (!req.clinicId) {
    return res
      .status(403)
      .json({ message: 'Debe seleccionar una clínica', code: 'CLINIC_REQUIRED' });
  }
  next();
};

/**
 * Restringe el acceso a roles específicos dentro de la clínica activa.
 */
const requireRole = (...roles) => (req, res, next) => {
  if (req.user?.isSuperAdmin) return next();
  // Las especialidades ('optica', 'ginecologia', 'podologia', 'odontologia',
  // 'cosmetologia') son funcionalmente doctores: cualquier ruta que permita
  // 'doctor' también las acepta. La lista vive en constants/roles.js.
  const expanded = [...roles];
  if (roles.includes('admin')) expanded.push('administrador');
  if (roles.includes(DOCTOR_ROLE)) expanded.push(...DOCTOR_SPECIALTY_ROLES);
  if (roles.includes('contabilidad')) expanded.push('asistente_contable');
  if (!req.role || !expanded.includes(req.role)) {
    return res.status(403).json({ message: 'No tienes permisos para esta acción' });
  }
  next();
};

const requireSuperAdmin = (req, res, next) => {
  if (!req.user?.isSuperAdmin) {
    return res.status(403).json({ message: 'Solo el super administrador puede realizar esta acción' });
  }
  next();
};

module.exports = { auth, requireClinic, requireRole, requireSuperAdmin };
