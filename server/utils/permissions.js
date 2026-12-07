/**
 * PERMISOS FINOS derivados de los ROLES que ya existen. No es un sistema paralelo: `requireRole`
 * sigue siendo el guardián de las rutas; esto solo nombra las CAPACIDADES que cada rol tiene
 * dentro de una ruta a la que ya entró, para poder responder distinto a gente distinta.
 *
 * La capacidad importante es `inventory.costs`. Ocultar una columna en React no es un permiso:
 * cualquiera abre la pestaña de red y lee el costo. Por eso el BACKEND omite los importes
 * (kardex, tomas y sus Excel) cuando el rol no puede verlos: lo que no se envía, no se filtra.
 *
 * Mismo criterio para `patients.contactData` (cédula, dirección, teléfono, WhatsApp y correo
 * del paciente): es SOLO del administrador —le basta con `'*'`, no hace falta listarla—, así
 * que el servidor la borra de la respuesta para todos los demás roles. Las excepciones son
 * POR CAMPO, y están explicadas abajo: `patients.billingData` (los selectores de cliente al
 * facturar), `patients.cedula`, `patients.address`, `patients.phone` (teléfono y WhatsApp,
 * que van juntos) y `patients.email` — este último es el único que sale de mostrador: lo
 * tiene también quien atiende, porque por ahí manda el resultado. Call center y marketing
 * ven los cinco campos en el perfil, mediante esas capacidades individuales.
 *
 * `patients.observations.moderate` es la otra capacidad exclusiva del admin: una observación
 * del paciente la edita quien la escribió, y el admin además de eso (queda registrado como
 * "modificado por"). Tampoco se lista: `'*'` ya se la da solo a él.
 *
 * Compatibilidad: `admin` y `contabilidad` conservan todo lo que tenían.
 */

/** Capacidades por rol. Un rol que no está aquí no tiene ninguna. */
const CAPS = {
  admin: ['*'],
  contabilidad: [
    'inventory.view', 'inventory.costs', 'inventory.export', 'inventory.modify',
    'count.start', 'count.edit', 'count.confirm',
    'warehouse.view', 'warehouse.manage',
    'sales.report', 'sales.export', 'sales.presets',
    'journal.view',
    // Flujo de caja: ve la proyección/Excel Y configura (clasifica, reglas, saldo, partidas).
    'cashflow.view', 'cashflow.manage',
    // Ver 'patients.billingData' abajo: cobra cartera y necesita identificar al cliente.
    'patients.billingData',
  ],
  // La caja ve el inventario para trabajar (cantidades) y puede iniciar/contar una toma,
  // pero NO ve costos, no confirma el ajuste contable, no exporta y no abre asientos.
  // En el FLUJO DE CAJA solo VISUALIZA (proyección + Excel + detalle): la clasificación,
  // el saldo manual, las partidas y las reglas las hace contabilidad/admin (cashflow.manage).
  //
  // `patients.billingData` NO es "ver los datos del paciente": la ficha del paciente y el
  // listado de Clientes le llegan igual de censurados que a todos (eso es
  // `patients.contactData`, que solo tiene el admin). Es el permiso para que los SELECTORES
  // de cliente de Nueva venta, Cotizaciones y Pagos —los únicos que lo piden, con
  // `?withContact=1`— traigan cédula, correo y teléfono: sin ellos el comprobante
  // electrónico saldría a consumidor final y la cartera quedaría sin identificación.
  //
  // MOSTRADOR VE LOS DATOS DE CONTACTO DEL PACIENTE, campo a campo (sep-2026).
  //
  // Empezó por la cédula (identificar y facturar a quien tiene delante), siguió por correo y
  // dirección —los otros dos campos que van en el comprobante electrónico— y terminó en
  // teléfono y WhatsApp, a petición expresa: recepción es quien llama para confirmar una
  // cita, avisar de un resultado o localizar a quien no llegó, y tenía que pedirle cada
  // número a un administrador.
  //
  // Con los cinco concedidos, el efecto es el mismo que 'patients.contactData'. Se dejan
  // ENUMERADOS igualmente, y no se le da la capacidad entera, porque no son lo mismo:
  // 'patients.contactData' abre además la hoja MSP con la cabecera completa
  // (`clinicalRecordController`) y las columnas del Excel de pacientes, que son decisiones
  // distintas y siguen siendo del administrador. Sacar la base entera en un archivo no es
  // identificar al cliente del mostrador (ver 'exportPatients').
  cajero: [
    'inventory.view', 'count.start', 'count.edit', 'warehouse.view', 'sales.report', 'cashflow.view',
    'patients.billingData',
    'patients.cedula', 'patients.email', 'patients.address', 'patients.phone',
  ],
  /**
   * EL CORREO Y LA CÉDULA DEL PACIENTE, PARA QUIEN LO ATIENDE.
   *
   * Dos grietas de UN campo cada una en `patients.contactData`. Dirección,
   * teléfono y WhatsApp siguen siendo del administrador (a mostrador se le
   * abrieron los cinco, por la factura y por las llamadas; ver `cajero`).
   *
   *  · CORREO (sep-2026) — el médico manda por ahí un resultado, una receta o
   *    las indicaciones de un examen, y tenerlo que pedir a administración cada
   *    vez acababa con el dato copiado en un papel encima del escritorio, que es
   *    peor sitio que la ficha.
   *  · CÉDULA (sep-2026, a petición de los médicos) — es el número que identifica
   *    al paciente: va en la receta, en el pedido de laboratorio y en las hojas
   *    del MSP, y es lo que distingue a dos homónimos antes de escribir en una
   *    historia clínica. Escribir en la ficha equivocada es el error que se
   *    estaba evitando pidiéndosela al paciente de viva voz.
   *
   * La clave es 'doctor' a propósito: `can()` mapea TODAS las especialidades
   * (óptica, ginecología, podología, odontología, cosmetología, cardiología,
   * terapeuta) a esta misma entrada, así que la concesión les llega a todas sin
   * enumerarlas — y la que se cree mañana la hereda sola.
   */
  doctor: ['patients.email', 'patients.cedula'],
  // Enfermería y bodega consultan existencias; nada de dinero.
  enfermeria: ['inventory.view', 'count.start', 'count.edit', 'warehouse.view'],
  // CRM: datos completos del perfil del paciente, sin conceder la capacidad
  // global patients.contactData (que también habilita columnas de exportación).
  call_center: ['patients.cedula', 'patients.email', 'patients.address', 'patients.phone'],
  marketing: ['sales.report', 'patients.cedula', 'patients.email', 'patients.address', 'patients.phone'],
};

/** Roles que funcionalmente son doctores (misma expansión que `requireRole`). */
const { DOCTOR_LIKE_ROLES: DOCTOR_LIKE } = require('../constants/roles');

/** ¿El rol tiene la capacidad? El super-admin siempre. */
function can(role, cap, { isSuperAdmin = false } = {}) {
  if (isSuperAdmin) return true;
  if (role === 'administrador') {
    return !['inventory.modify', 'count.start', 'count.edit', 'count.confirm', 'warehouse.manage',
      'invoices.cancel', 'accounting.reports'].includes(cap);
  }
  if (role === 'asistente_contable' && ['cashflow.view', 'cashflow.manage'].includes(cap)) return false;
  const key = DOCTOR_LIKE.includes(role) ? 'doctor' : role === 'asistente_contable' ? 'contabilidad' : role;
  const caps = CAPS[key] || [];
  return caps.includes('*') || caps.includes(cap);
}

/** Helper de request: `canReq(req, 'inventory.costs')`. */
function canReq(req, cap) {
  return can(req?.role, cap, { isSuperAdmin: !!req?.user?.isSuperAdmin });
}

/**
 * Middleware: exige una capacidad. Se usa DESPUÉS de `requireRole` para afinar dentro de la
 * ruta (p.ej. cualquiera con acceso al inventario entra al kardex, pero solo quien puede
 * exportar llega al .xlsx).
 */
const requireCap = (cap) => (req, res, next) => {
  if (canReq(req, cap)) return next();
  return res.status(403).json({ message: 'No tienes permisos para esta acción' });
};

module.exports = { CAPS, can, canReq, requireCap };
