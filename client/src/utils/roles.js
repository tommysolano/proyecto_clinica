// Expansión central de roles del frontend.
//
// Las ESPECIALIDADES son doctores especializados: cualquier permiso/vista
// concedido al rol 'doctor' también les aplica. Esto replica en el cliente la
// expansión que el backend hace en requireRole (ver server/constants/roles.js),
// para no tener que enumerar cada especialidad junto a 'doctor' en cada control.
//
// 'optica' NO está en esta lista a propósito: en el cliente siempre se enumeró
// a mano (Layout.jsx, App.jsx) porque tiene vistas propias, y meterla aquí le
// cambiaría lo que ve hoy.
export const DOCTOR_SPECIALTY_ROLES = ['ginecologia', 'podologia', 'odontologia', 'odontologia_neurofocal', 'cosmetologia', 'cardiologia', 'terapeuta'];

const ASSISTANT_RESTRICTED_PAGES = new Set([
  // 'management-reports' ya no (nov-2026): el asistente entra, pero solo ve las pestañas de
  // ASSISTANT_REPORT_TABS (la API bloquea el resto, middleware/asistenteContable.js).
  'financial-reports', 'audit-logs', 'account-mapping', 'retention-rules',
  'periods', 'ledger', 'trial-balance', 'period-balances', 'deferred-income', 'retention-vouchers',
  'budgets', 'cash-flow', 'accounting-health',
].map((page) => `/accounting/${page}`));

export function isRestrictedAssistantPage(role, path) {
  let normalized = String(path || '');
  try { normalized = decodeURIComponent(normalized); } catch { return role === 'asistente_contable'; }
  return role === 'asistente_contable' && ASSISTANT_RESTRICTED_PAGES.has(normalized.toLowerCase().replace(/\/+$/, ''));
}

export function roleSatisfies(userRole, allowedRoles) {
  if (!userRole || !Array.isArray(allowedRoles)) return false;
  if (allowedRoles.includes(userRole)) return true;
  if (userRole === 'administrador' && allowedRoles.includes('admin')) return true;
  if (userRole === 'asistente_contable' && allowedRoles.includes('contabilidad')) return true;
  if (DOCTOR_SPECIALTY_ROLES.includes(userRole) && allowedRoles.includes('doctor')) return true;
  return false;
}

export const restrictedAdministrator = (role, user) => role === 'administrador' && !user?.isSuperAdmin;
export const canViewProductCosts = (role, user) => !!user?.isSuperAdmin
  || ['admin', 'contabilidad', 'asistente_contable'].includes(role);
export const canAssignRole = (assignedRole, role, user) => !restrictedAdministrator(role, user)
  || !['admin', 'contabilidad', 'asistente_contable'].includes(assignedRole);
export const canManageStaff = (target, role, user) => !restrictedAdministrator(role, user)
  || (!target?.isSuperAdmin && !(target?.clinics || []).some((c) => !canAssignRole(c.role, role, user)));

export function isRestrictedAdministratorPage(role, path) {
  if (role !== 'administrador') return false;
  let normalized;
  try { normalized = decodeURIComponent(String(path || '')).toLowerCase().replace(/\/+$/, ''); } catch { return true; }
  return ['/accounting/financial-reports', '/accounting/management-reports', '/accounting/sales-reports',
    '/accounting/sri-reports', '/accounting/sri-declarations', '/accounting/sri-annexes', '/accounting/profitability',
    '/accounting/costos-venta', '/accounting/ledger', '/accounting/trial-balance', '/accounting/period-balances',
    '/accounting/cash-flow', '/accounting/accounting-health', '/accounting/audit-logs', '/accounting/contifico-archive',
    '/accounting/ar-aging', '/accounting/ap-aging', '/accounting/cartera', '/accounting/cuentas-por-cobrar',
    '/accounting/cuentas-por-pagar', '/accounting/dashboard', '/accounting/product-sales'].some((base) => normalized === base || normalized.startsWith(`${base}/`));
}

// Etiqueta legible de cada rol. Fuente única para el sidebar, la agenda y los
// dashboards, que antes repetían el mismo mapa cada uno por su lado.
export const ROLE_LABELS = {
  admin: 'Director general',
  administrador: 'Administrador',
  cajero: 'Cajero',
  contabilidad: 'Contabilidad',
  asistente_contable: 'Asistente contable',
  doctor: 'Doctor',
  optica: 'Óptica',
  ginecologia: 'Ginecología',
  podologia: 'Podología',
  odontologia: 'Odontología',
  odontologia_neurofocal: 'Odontología Neurofocal',
  cosmetologia: 'Cosmetología',
  cardiologia: 'Cardiología',
  terapeuta: 'Terapeuta',
  call_center: 'Call Center',
  marketing: 'Marketing',
  enfermero: 'Enfermero/a',
};

// ─────────────── Cédula del paciente ───────────────
//
// Los datos de contacto del paciente son del administrador y el servidor los
// censura (ver CONTACT_FIELDS en patientController), con UNA excepción: la
// CÉDULA. La ve mostrador —identifica y factura con ella— y también QUIEN
// ATIENDE (sep-2026, a petición de los médicos): es el número que va en la
// receta, en el pedido de laboratorio y en las hojas del MSP, y es lo que
// distingue a dos homónimos antes de escribir en una historia clínica.
//
// Esta lista es el espejo de la capacidad `patients.cedula` del servidor: si se
// cambia una hay que cambiar la otra, o la pantalla pintaría un campo que no le
// van a mandar (o lo esconderá teniéndolo). 'optica' va enumerada porque en el
// cliente NO expande desde 'doctor' (ver DOCTOR_SPECIALTY_ROLES arriba).
// Call center y marketing ven los datos completos del perfil. Estas listas se
// comparten entre Datos, la cabecera del paciente y su formulario de edición.
export const ROLES_VEN_CEDULA = ['admin', 'administrador', 'cajero', 'doctor', 'optica', 'call_center', 'marketing'];

/**
 * Quién ve el CORREO: administración, quien atiende, mostrador y el CRM.
 *
 * El médico manda por correo un resultado, una receta o las indicaciones de un
 * examen; tenerlo que pedir a administración cada vez acababa con el dato en un
 * papel encima del escritorio. Caja lo ve por otro motivo: es la dirección a la
 * que se manda el RIDE de la factura (ver ROLES_VEN_DIRECCION).
 *
 * Espejo de la capacidad `patients.email` del servidor, que es quien manda: esto
 * solo decide si se pinta el hueco. 'optica' va enumerada porque en el cliente
 * NO expande desde 'doctor' (ver DOCTOR_SPECIALTY_ROLES arriba).
 */
export const ROLES_VEN_CORREO = ['admin', 'administrador', 'doctor', 'optica', 'cajero', 'call_center', 'marketing'];

/**
 * Quién ve la DIRECCIÓN: administración, mostrador, call center y marketing.
 *
 * Cédula + dirección + correo son los tres campos que lleva el comprobante
 * electrónico, y caja ya los recibía al facturar (`?withContact=1`): la ficha se
 * los seguía escondiendo, así que tenía que abrir Nueva venta para leerlos.
 *
 * Espejo de la capacidad `patients.address`.
 */
export const ROLES_VEN_DIRECCION = ['admin', 'administrador', 'cajero', 'call_center', 'marketing'];

/**
 * Quién ve el TELÉFONO y WHATSAPP: administración, mostrador, call center y marketing.
 *
 * Van juntos porque son el mismo número en dos campos. Recepción es quien llama
 * —confirma la cita, avisa de un resultado, localiza a quien no llegó—, y tenía
 * que pedirle cada número a un administrador.
 *
 * Espejo de `patients.phone`. Con esto mostrador ve los cinco datos de contacto;
 * lo que NO tiene es la capacidad entera `patients.contactData`, que además abre
 * la hoja MSP completa y las columnas del Excel de pacientes.
 */
export const ROLES_VEN_TELEFONO = ['admin', 'administrador', 'cajero', 'call_center', 'marketing'];

/**
 * Quién VE Y OPERA toda la organización, no solo su sucursal: administración,
 * mostrador y el call center. Espejo de `veTodaLaOrganizacion` en el servidor
 * (server/utils/clinicScope.js) — si cambia una, cambia la otra, o la pantalla
 * ofrece filtros que la API devuelve vacíos.
 *
 * El call center entra porque no trabaja EN una sede: atiende el teléfono y el
 * WhatsApp de la clínica entera y agenda donde le pida el paciente.
 */
export const ROLES_TODA_LA_ORG = ['admin', 'administrador', 'cajero', 'call_center'];

/**
 * Quién trabaja para TODAS LAS EMPRESAS (oct-2026): el CRM es uno solo, así que el
 * call center y marketing ven y agendan en la agenda de cualquier empresa, y el super
 * admin también (28-12-2026). Los demás ven la de la empresa de su sucursal activa.
 * Espejo de `veTodasLasEmpresas` en server/utils/clinicScope.js.
 */
export const veTodasLasEmpresas = (user, role) =>
  !!user?.isSuperAdmin || ['call_center', 'marketing'].includes(role);

/**
 * Quién LEE la historia clínica sin poder escribir nada: el call center y
 * marketing (sep-2026).
 *
 * Los dos atienden la misma bandeja de WhatsApp y agendan desde ella. El
 * paciente pregunta qué le recetaron, cuándo fue su última consulta o si tiene
 * que volver, y eso está escrito: interrumpir a un doctor para leerlo era el
 * trámite que se quitó.
 *
 * Espejo de `rolesQueLeen` en server/routes/clinicalRecords.js, que es quien
 * manda: esto solo evita enseñar formularios que darían 403 al guardar.
 */
export const ROLES_SOLO_LEEN_HISTORIA = ['call_center', 'marketing'];

// ─────────────── Tipo de doctor ───────────────
//
// El TIPO de doctor sale de su ROL en la sucursal, no de un campo aparte: quien
// solo tiene el rol 'doctor' es medicina general, y los roles especializados
// ('optica', 'ginecologia', …) se llaman por su especialidad. El backend manda
// ese rol en `roleInClinic` (GET /users/doctors).
export const DOCTOR_TYPE_LABELS = {
  doctor: 'General',
  optica: 'Óptica',
  ginecologia: 'Ginecología',
  podologia: 'Podología',
  odontologia: 'Odontología',
  odontologia_neurofocal: 'Odontología Neurofocal',
  cosmetologia: 'Cosmetología',
  cardiologia: 'Cardiología',
  terapeuta: 'Terapeuta',
};

// Rol nuevo que todavía no esté en el mapa de arriba: 'medicina_interna' se ve
// como 'Medicina interna'. Así una especialidad futura muestra su tipo el día
// que se crea, sin esperar a que alguien toque este archivo.
const prettifyRole = (role) =>
  String(role).replace(/_/g, ' ').replace(/^./, (c) => c.toUpperCase());

/**
 * Tipo del doctor para mostrar ('General', 'Óptica', …). Devuelve '' si no se
 * puede saber el rol: preferimos no poner tipo antes que poner uno equivocado.
 */
export function doctorTypeLabel(doctor) {
  const role = doctor?.roleInClinic || doctor?.role || '';
  if (!role) return '';
  return DOCTOR_TYPE_LABELS[role] || prettifyRole(role);
}

/**
 * Etiqueta completa para los selectores de doctor: «Dr. Ana Pérez — Óptica».
 * Si además tiene una especialidad escrita a mano que aporta algo distinta al
 * tipo, se agrega entre paréntesis: «Dr. Ana Pérez — General (Pediatría)».
 */
export function doctorOptionLabel(doctor) {
  if (!doctor) return '';
  const type = doctorTypeLabel(doctor);
  const specialty = (doctor.specialty || '').trim();
  const extra = specialty && specialty.toLowerCase() !== type.toLowerCase() ? ` (${specialty})` : '';
  return `Dr. ${doctor.name}${type ? ` — ${type}` : ''}${extra}`;
}

// ─────────────── Cómo se llama a cada quien ───────────────
//
// «Dr.» ES UN TÍTULO, NO UN ADORNO DE LA FILA.
//
// Los seguimientos los firma quien los escribió, y no siempre es un médico: el
// suero que manda mostrador desde caja se guarda como una consulta más, con el
// cajero de autor, y la ficha lo anunciaba como «Dr. <nombre del cajero>». Los
// médicos lo pidieron por escrito (sep-2026): el título es de ellos y de sus
// especialidades, y ponérselo a recepción no es un detalle cosmético —quien lee
// una historia clínica después cree que eso lo indicó un médico—.
//
// El rol de quien firma viaja en el propio seguimiento (`createdByRole`), que es
// el sombrero con el que se escribió: un enfermero que mañana pase a doctor no
// reescribe la firma de lo que ya redactó.
const TRATAMIENTOS = {
  enfermero: 'Enf.',
  // Mostrador, call center, marketing y contabilidad no llevan tratamiento: el
  // nombre a secas ya dice quién fue.
};

/**
 * El tratamiento que le corresponde a un rol: 'Dr.', 'Enf.' o '' (ninguno).
 *
 * 'optica' va enumerada a mano por lo de siempre: en el cliente NO expande desde
 * 'doctor' (ver DOCTOR_SPECIALTY_ROLES arriba).
 */
export function tratamientoDeRol(role) {
  const r = String(role || '');
  if (!r) return '';
  if (r === 'doctor' || r === 'optica' || DOCTOR_SPECIALTY_ROLES.includes(r)) return 'Dr.';
  return TRATAMIENTOS[r] || '';
}

/**
 * Nombre de una persona con su tratamiento delante, si le toca alguno.
 *
 * Sin rol conocido devuelve el nombre a secas: los seguimientos anteriores a
 * `createdByRole` no lo traen, y preferimos quedarnos cortos —un nombre sin
 * título— antes que llamar doctor a quien no lo es, que es justo lo que se está
 * arreglando.
 */
export function nombreConTratamiento(name, role) {
  const nombre = String(name || '').trim();
  if (!nombre) return '';
  const tratamiento = tratamientoDeRol(role);
  return tratamiento ? `${tratamiento} ${nombre}` : nombre;
}
