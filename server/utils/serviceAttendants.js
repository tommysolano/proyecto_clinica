/**
 * QUIÉN ATIENDE CADA SERVICIO DE LA CITA (dic-2026).
 *
 * Pedido de la clínica: sacar métricas de cada doctor por separado. Hasta ahora
 * los doctores entraban a la cita como turnos sin decir qué servicio hacía cada
 * uno, así que con dos doctores la visita entera contaba para los dos.
 *
 * Reglas (decididas con la clínica):
 *  - Cada servicio de la visita (el principal y los adicionales) dice quién lo
 *    atiende: UN doctor, VARIOS doctores (servicios que incluyen a varios) o
 *    ENFERMERÍA. Se escoge al asignar la atención, como hasta ahora.
 *  - Un doctor puede atender varios servicios de la misma cita: sigue siendo UN
 *    turno suyo (un seguimiento, un cronómetro).
 *  - Los enfermeros se siguen añadiendo a la cola libremente, como siempre.
 *  - Lo que atendió un doctor que YA cerró su turno no se le quita.
 *  - Atención sin cita: todos los servicios a nombre de quien escribió el seguimiento.
 *  - Las citas anteriores no tienen esta lista: los reportes siguen con la regla de antes.
 *
 * ESTE ARCHIVO ES EL ÚNICO QUE ESCRIBE `appointment.serviceAttendants`.
 */

const idDe = (v) => (v && typeof v === 'object' && v._id ? String(v._id) : v ? String(v) : '');

/** Servicios de la visita, sin repetir: [{ id, name }] (el principal primero). */
function serviciosDeLaVisita(apt) {
  const out = [];
  const vistos = new Set();
  const sumar = (id, name) => {
    const k = idDe(id);
    if (!k || vistos.has(k)) return;
    vistos.add(k);
    out.push({ id: k, name: name || '' });
  };
  sumar(apt?.serviceItem, apt?.serviceName || apt?.serviceItem?.name);
  for (const s of apt?.additionalServices || []) sumar(s?.serviceItem, s?.name || s?.serviceItem?.name);
  return out;
}

/** Lo que manda la pantalla, limpio: [{ serviceItem, kind, doctors: [ids] }]. */
function normalizarAtendientes(lista) {
  if (!Array.isArray(lista)) return [];
  const out = [];
  const vistos = new Set();
  for (const bruto of lista) {
    const serviceItem = idDe(bruto?.serviceItem);
    if (!serviceItem || vistos.has(serviceItem)) continue;
    vistos.add(serviceItem);
    const kind = bruto?.kind === 'enfermeria' ? 'enfermeria' : 'doctor';
    const doctors = kind === 'doctor'
      ? [...new Set((Array.isArray(bruto?.doctors) ? bruto.doctors : [bruto?.doctor]).map(idDe).filter(Boolean))]
      : [];
    out.push({ serviceItem, kind, doctors });
  }
  return out;
}

/** Doctores que ya CERRARON su turno en la cita. */
function doctoresCompletados(apt) {
  return new Set(
    (apt?.turns || [])
      .filter((t) => t.kind === 'doctor' && t.status === 'completado' && t.user)
      .map((t) => idDe(t.user))
  );
}

/**
 * ¿Le falta algo a la lista? Devuelve el mensaje de error o null.
 *  - Todo servicio de la visita tiene que decir quién lo atiende.
 *  - «Doctor» exige al menos un doctor.
 *  - A quien ya atendió un servicio (turno cerrado) no se le quita de él.
 */
function validarAtendientes(apt, servicios, lista) {
  const porServicio = new Map(lista.map((a) => [a.serviceItem, a]));
  for (const s of servicios) {
    const a = porServicio.get(s.id);
    if (!a) return `Indica quién atiende «${s.name || 'el servicio'}»: un doctor o enfermería`;
    if (a.kind === 'doctor' && !a.doctors.length) return `Escoge el doctor que atiende «${s.name || 'el servicio'}»`;
  }
  const cerrados = doctoresCompletados(apt);
  for (const previo of apt?.serviceAttendants || []) {
    const sid = idDe(previo.serviceItem);
    if (!servicios.some((s) => s.id === sid)) continue;
    const nuevo = porServicio.get(sid);
    for (const d of (previo.doctors || []).map(idDe)) {
      if (cerrados.has(d) && !(nuevo?.kind === 'doctor' && nuevo.doctors.includes(d))) {
        return `«${previo.name || 'Ese servicio'}» ya lo atendió un doctor que cerró su turno: no se le puede quitar`;
      }
    }
  }
  return null;
}

/** Doctores de la lista, sin repetir, en el orden de los servicios. */
function doctoresDeAtendientes(lista) {
  const out = [];
  for (const a of lista || []) {
    if (a.kind !== 'doctor') continue;
    for (const d of a.doctors || []) {
      const k = idDe(d);
      if (k && !out.includes(k)) out.push(k);
    }
  }
  return out;
}

/** Escribe la lista en la cita (con el nombre de cada servicio como snapshot). */
function fijarAtendientes(apt, servicios, lista, { por = null } = {}) {
  const nombre = new Map(servicios.map((s) => [s.id, s.name]));
  const previos = new Map((apt.serviceAttendants || []).map((a) => [idDe(a.serviceItem), a]));
  apt.serviceAttendants = lista
    .filter((a) => nombre.has(a.serviceItem))
    .map((a) => {
      const previo = previos.get(a.serviceItem);
      const igual = previo && previo.kind === a.kind
        && (previo.doctors || []).map(idDe).join(',') === a.doctors.join(',');
      return {
        serviceItem: a.serviceItem,
        name: nombre.get(a.serviceItem) || '',
        kind: a.kind,
        doctors: a.kind === 'doctor' ? a.doctors : [],
        // Sin cambios, se conserva quién y cuándo lo decidió.
        assignedAt: igual ? previo.assignedAt : new Date(),
        assignedBy: igual ? previo.assignedBy : por,
      };
    });
  return apt;
}

/** Todos los servicios de la visita a nombre de UN doctor (atención sin cita, un solo doctor). */
function asignarTodoA(apt, doctorId, { por = null, soloLosQueFaltan = false } = {}) {
  const servicios = serviciosDeLaVisita(apt);
  if (!doctorId || !servicios.length) return apt;
  const actuales = normalizarAtendientes(apt.serviceAttendants || []);
  const lista = servicios.map((s) => {
    const ya = actuales.find((a) => a.serviceItem === s.id);
    return soloLosQueFaltan && ya ? ya : { serviceItem: s.id, kind: 'doctor', doctors: [idDe(doctorId)] };
  });
  return fijarAtendientes(apt, servicios, lista, { por });
}

/**
 * Cambia a un doctor por otro en los servicios que atendía (o lo quita, con
 * `nuevo` vacío). Un servicio que se queda sin doctores pierde su línea: tendrá
 * que volver a decirse quién lo atiende. Devuelve true si cambió algo.
 */
function reemplazarDoctor(apt, viejo, nuevo, { por = null } = {}) {
  const v = idDe(viejo);
  const n = idDe(nuevo);
  if (!v || v === n || !(apt.serviceAttendants || []).length) return false;
  let cambio = false;
  const servicios = serviciosDeLaVisita(apt);
  const lista = normalizarAtendientes(apt.serviceAttendants)
    .map((a) => {
      if (a.kind !== 'doctor' || !a.doctors.includes(v)) return a;
      cambio = true;
      const doctors = [...new Set(a.doctors.map((d) => (d === v ? n : d)).filter(Boolean))];
      return { ...a, doctors };
    })
    .filter((a) => a.kind !== 'doctor' || a.doctors.length);
  if (cambio) fijarAtendientes(apt, servicios, lista, { por });
  return cambio;
}

/** Quita las líneas de servicios que ya no están en la visita. Devuelve true si cambió algo. */
function podarAtendientes(apt) {
  const ids = new Set(serviciosDeLaVisita(apt).map((s) => s.id));
  const antes = (apt.serviceAttendants || []).length;
  if (!antes) return false;
  apt.serviceAttendants = (apt.serviceAttendants || []).filter((a) => ids.has(idDe(a.serviceItem)));
  return apt.serviceAttendants.length !== antes;
}

/** Servicios de la visita que todavía no dicen quién los atiende. */
function serviciosSinAtendiente(apt) {
  const con = new Set((apt?.serviceAttendants || []).map((a) => idDe(a.serviceItem)));
  return serviciosDeLaVisita(apt).filter((s) => !con.has(s.id));
}

module.exports = {
  serviciosDeLaVisita,
  normalizarAtendientes,
  validarAtendientes,
  doctoresDeAtendientes,
  doctoresCompletados,
  fijarAtendientes,
  asignarTodoA,
  reemplazarDoctor,
  podarAtendientes,
  serviciosSinAtendiente,
};
