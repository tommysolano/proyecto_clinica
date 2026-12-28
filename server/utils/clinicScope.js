/**
 * ALCANCE DE SUCURSALES de una petición.
 *
 * El usuario trabaja con UNA sucursal activa (`req.clinicId`, la del token),
 * pero no todo lo que puede tocar es de esa sede: mostrador y administración
 * agendan, ven y operan la agenda de TODA la organización, y quien tiene varias
 * sucursales asignadas se mueve entre ellas.
 *
 * Vivía repetido en cada controlador —cada uno con su matiz— y de ahí salió el
 * «Cita no encontrada» al asignar el doctor: la agenda le enseñaba al cajero una
 * cita de otra sede y la escritura la buscaba solo en la activa. Fuente única.
 */
const mongoose = require('mongoose');
const { ensureCompanyCache, companyOfClinicSync, sisterClinicsSync, clinicsOfCompanySync, userCompanyIds } = require('./companies');

/**
 * ¿VE (Y OPERA) TODA LA ORGANIZACIÓN?
 *
 * Mostrador y administración sí. El cajero está asignado a UNA sede, pero
 * atiende el teléfono y el mostrador: necesita ver dónde está agendado un
 * paciente sin preguntar por otra sucursal, y agenda para cualquier sede
 * eligiendo la sucursal destino.
 *
 * EL CALL CENTER TAMBIÉN (sep-2026). No trabaja EN una sucursal: trabaja para la
 * clínica entera y agenda en la sede que le pida el paciente por teléfono o por
 * WhatsApp. Estaba fuera, y como además suele tener UNA sola sucursal asignada,
 * el selector de sucursal ni le aparecía al agendar desde el chat: sus citas
 * caían siempre en su sede, que es justo el problema que se vino arreglando.
 * Va con el paquete completo —ver, agendar y encontrar después lo agendado—
 * porque media capacidad es peor que ninguna: agendar en Extensión y no volver a
 * ver esa cita en su propia agenda no hay forma de explicárselo a nadie.
 *
 * MARKETING TAMBIÉN (sep-2026). Su bandeja de chat es global y ya elimina citas
 * de cualquier sede; con el alcance a medias editaba la cita que veía en el
 * chat y el servidor le contestaba «Cita no encontrada» porque la escritura se
 * buscaba solo en sus sucursales. Leer y escribir tienen que responder igual.
 */

const veTodaLaOrganizacion = (req) =>
  !!req.user?.isSuperAdmin
  || ['admin', 'administrador', 'cajero', 'call_center', 'marketing'].includes(req.role);

/**
 * ¿TRABAJA PARA TODAS LAS EMPRESAS? (oct-2026) El CRM es uno para todas: call center
 * y marketing ven y agendan en la agenda de cualquier empresa. El SUPER ADMIN también
 * (28-12-2026), sea cual sea su rol en la sucursal activa. Los demás —administración
 * incluida—, en la de la empresa de su sucursal activa (ver sucursalesVisibles).
 */
const veTodasLasEmpresas = (req) =>
  !!req.user?.isSuperAdmin || ['call_center', 'marketing'].includes(req.role);

/**
 * LAS SUCURSALES CUYOS DATOS ALCANZA ESTA PERSONA. `null` = TODAS (sin filtro).
 *
 * Son DOS motivos distintos para verlas todas y hay que contar los dos:
 *  · el ROL —mostrador, administración, call center— por `veTodaLaOrganizacion`;
 *  · la PERSONA marcada como "trabaja en todas las sucursales", que es el check
 *    de quien rota entre sedes (una enfermera que cubre Central y Laboratorio).
 *
 * El segundo se quedaba fuera aquí y esa era la enfermera «sin ninguna cita»:
 * el login SÍ le daba las sedes —`sucursalesAccesibles` mira
 * `worksInAllClinics`— y hasta podía cambiarse a Laboratorio en el selector,
 * pero la agenda filtraba por su `clinics[]` a secas, donde solo está Central.
 * Sus citas del día, agendadas en la otra sede, no existían para ella: ni en el
 * listado, ni para reclamarlas (`filtroSucursalCita` repetía el mismo cálculo).
 *
 * Es el tercer espejo de la MISMA pregunta —los otros dos son
 * `User.getRoleForClinic` y `User.enSucursal`—: cámbialos juntos.
 */
const sucursalesVisibles = (req) => {
  // Es la empresa ACTIVA para todos, también para call center, marketing y super admin: reportes,
  // ventas y cobros. Su AGENDA y sus bloqueos no salen de aquí sino de
  // `sucursalesAlcanzables`, que para ellos son todas las empresas.
  if (veTodaLaOrganizacion(req) || req.user?.worksInAllClinics) {
    // Las agendas son POR EMPRESA (oct-2026): «toda la organización» es toda la
    // empresa de la sucursal activa. Sin mapa de empresas, como antes: todas.
    const hermanas = sisterClinicsSync(req.clinicId, { includeInactive: true });
    return hermanas.length ? hermanas.map((id) => new mongoose.Types.ObjectId(id)) : null;
  }
  return (req.user?.clinics || []).map((c) => c.clinic);
};

/**
 * LAS SUCURSALES CUYA AGENDA VE Y SOBRE LAS QUE PUEDE ACTUAR (dic-2026). `null` = todas.
 *
 * Call center, marketing y super admin agendan en cualquier empresa, así que
 * también LISTAN las citas y los bloqueos de todas: tener que cambiar de empresa en el
 * menú para mirar cada agenda les hacía perder tiempo (27-12-2026). Para acotar a una
 * empresa está el filtro (`clinic=company:<id>`, ver `sucursalesDeEmpresaPedida`).
 * Para el resto de roles es lo mismo que `sucursalesVisibles`.
 */
const sucursalesAlcanzables = (req) => (veTodasLasEmpresas(req) ? null : sucursalesVisibles(req));

/**
 * FILTRO POR EMPRESA de la agenda: `clinic=company:<id>`. Devuelve las sucursales de esa
 * empresa (también las dadas de baja: su historial sigue siendo de ella) recortadas a
 * `alcance`, o `undefined` si el parámetro no pide una empresa. Una empresa a la que no
 * se llega da una lista vacía: ninguna cita, nunca las de otra.
 */
const sucursalesDeEmpresaPedida = (param, alcance) => {
  const pedido = String(param || '');
  if (!pedido.startsWith('company:')) return undefined;
  const suyas = clinicsOfCompanySync(pedido.slice('company:'.length), { includeInactive: true });
  const permitidas = alcance === null ? null : new Set(alcance.map(String));
  return suyas
    .filter((id) => !permitidas || permitidas.has(id))
    .map((id) => new mongoose.Types.ObjectId(id));
};

/** ¿Llega esta persona a esta sucursal concreta? (para actuar; ver `sucursalesAlcanzables`) */
const alcanzaSucursal = (req, clinicId) => {
  const alcance = sucursalesAlcanzables(req);
  return alcance === null || alcance.some((c) => String(c) === String(clinicId));
};

/**
 * SUCURSAL PEDIDA por `?clinic=<id>`, si tiene permiso; si no, la activa.
 *
 * Lo usan los selectores que trabajan sobre otra sede (p.ej. el personal que
 * puede atender una cita de otra sucursal). Nunca devuelve una sucursal a la que
 * el usuario no llegue: cae a la activa en silencio.
 */
const sucursalPedida = (req) => {
  const pedida = req.query?.clinic;
  if (!pedida || String(pedida) === String(req.clinicId)) return req.clinicId;
  return alcanzaSucursal(req, pedida) ? pedida : req.clinicId;
};

/**
 * LA SUCURSAL DESTINO AL AGENDAR: quien puede agendar, elige dónde.
 *
 * No lleva filtro de rol A PROPÓSITO. Quién agenda ya lo decide la ruta
 * (`requireRole` en /appointments y en /chats/:id/appointment); una vez dentro,
 * la sede es un dato de la cita, no un permiso: el paciente pide la sucursal que
 * le queda cerca y quien le atiende el teléfono la escoge.
 *
 * Antes esto se resolvía con `veTodaLaOrganizacion`, que es de VER, y dejaba
 * fuera a gente que sí agenda —el call center y marketing desde el chat—: el
 * selector no les aparecía y sus citas caían siempre en su propia sede. Ese es
 * el error que se estaba pagando a diario.
 *
 * Lo que sí se comprueba es que la sucursal EXISTA y esté ACTIVA: un id
 * manipulado o una sede dada de baja dejaría la cita en un limbo del que nadie
 * la ve.
 *
 * @returns {Promise<{ ok: true, clinicId } | { ok: false, status, message }>}
 */
async function validarSucursalDestino(req, pedida) {
  if (!pedida || String(pedida) === String(req.clinicId)) {
    return { ok: true, clinicId: req.clinicId };
  }
  const Clinic = require('../models/Clinic');
  const destino = await Clinic.findOne({ _id: pedida, active: { $ne: false } })
    .select('_id')
    .lean()
    .catch(() => null);
  if (!destino) {
    return { ok: false, status: 400, message: 'La sucursal destino no existe o está inactiva.' };
  }
  // Otra EMPRESA: solo el CRM (que es de todas), el super-admin o quien trabaja en ella.
  await ensureCompanyCache();
  const empresaDestino = companyOfClinicSync(pedida);
  const empresaActiva = companyOfClinicSync(req.clinicId);
  if (empresaDestino && empresaActiva && empresaDestino !== empresaActiva
      && !veTodasLasEmpresas(req) && !req.user?.isSuperAdmin
      && !userCompanyIds(req.user).includes(empresaDestino)) {
    return { ok: false, status: 403, message: 'No trabajas en la empresa de esa sucursal.' };
  }
  return { ok: true, clinicId: pedida };
}

/**
 * LA SUCURSAL DE ODONTOLOGÍA, resuelta por su NOMBRE.
 *
 * Odontología es un ROL de especialidad, no una sede: el modelo `Clinic` no
 * tiene un campo de especialidad. La asociación vive en el dato — la sucursal
 * se llama "Odontología" — y aquí se busca por nombre o nombre comercial, con
 * una coincidencia tolerante a variantes ("Odontología", "odontologia",
 * "Odonto Shiluv"…). Se usa para la regla de la agenda (sep-2026): el usuario
 * con rol 'odontologia' ve TODAS las citas, como mostrador, pero SOLO las de
 * esa sucursal.
 *
 * Se cachéa unos minutos: se consulta en cada listado de la agenda y es una
 * tabla minúscula cuyo nombre no cambia de un día para otro.
 *
 * Devuelve null si no existe ninguna sucursal activa con ese nombre: en ese
 * caso quien llama debe conservar el comportamiento anterior en vez de abrir
 * la agenda completa a ciegas.
 */
let sucursalOdontoCache = null;
let sucursalOdontoCacheAt = 0;
const SUCURSAL_ODONTO_CACHE_MS = 5 * 60 * 1000;

async function sucursalOdontologia() {
  if (sucursalOdontoCache && Date.now() - sucursalOdontoCacheAt < SUCURSAL_ODONTO_CACHE_MS) {
    return sucursalOdontoCache;
  }
  const Clinic = require('../models/Clinic');
  const re = /odontolog/i;
  const c = await Clinic.findOne({
    active: { $ne: false },
    $or: [{ name: re }, { nombreComercial: re }],
  })
    .select('_id name nombreComercial')
    .lean()
    .catch(() => null);
  sucursalOdontoCache = c || null;
  sucursalOdontoCacheAt = Date.now();
  return sucursalOdontoCache;
}

module.exports = {
  veTodaLaOrganizacion,
  veTodasLasEmpresas,
  sucursalesVisibles,
  sucursalesAlcanzables,
  sucursalesDeEmpresaPedida,
  alcanzaSucursal,
  sucursalPedida,
  validarSucursalDestino,
  sucursalOdontologia,
};
