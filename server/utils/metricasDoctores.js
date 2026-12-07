/**
 * MÉTRICAS POR DOCTOR Y POR SERVICIO (dic-2026).
 *
 * Reglas (decididas con la clínica):
 *  - Cada servicio cuenta para el doctor que lo atendió (`serviceAttendants`). Un
 *    servicio con VARIOS doctores se le cuenta a cada uno con su VALOR COMPLETO, y
 *    el reporte dice con quién lo trabajó. Por eso la suma de los doctores puede
 *    pasar de lo facturado: los totales generales cuentan cada servicio UNA vez.
 *  - Los servicios de enfermería no son de ningún doctor.
 *  - El valor es el ATENDIDO (utils/valorAtendido): las sesiones prepagadas valen
 *    en la cita donde se usan.
 *  - Citas anteriores sin la lista: todos sus servicios son de cada doctor de la
 *    cita (la regla de antes), marcadas como «sin detalle por servicio».
 *
 * Función pura: recibe las citas ya anotadas con `_atendido` y pobladas
 * (`patient`, `turns.user`, `doctor`, `serviceAttendants.doctors`).
 */
const { doctoresDeLaCita } = require('./appointmentTurns');

const idDe = (v) => (v && typeof v === 'object' && v._id ? String(v._id) : v ? String(v) : '');
const nombreDe = (v) => (v && typeof v === 'object' ? v.name || '' : '');
const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

/** Servicios de la visita con quién los atendió: [{ id, name, kind, doctores:[{id,name}], legado }]. */
function serviciosConAtendientes(c, { area = 'doctor' } = {}) {
  const servicios = [];
  const vistos = new Set();
  const sumar = (si, name) => {
    const k = idDe(si);
    if (!k || vistos.has(k)) return;
    vistos.add(k);
    servicios.push({ id: k, name: name || nombreDe(si) || 'Servicio' });
  };
  sumar(c.serviceItem, c.serviceName);
  for (const s of c.additionalServices || []) sumar(s.serviceItem, s.name);
  const lista = c.serviceAttendants || [];
  const legado = !lista.length;
  const turnosEnfermeria = (c.turns || []).filter((t) => t.kind === 'enfermeria' && t.status === 'completado' && t.user);
  const enfermeros = turnosEnfermeria.map((t) => t.user);
  if (!enfermeros.length && !(c.turns || []).some((t) => t.kind === 'enfermeria') && c.attendedByNurse) enfermeros.push(c.attendedByNurse);
  const participantes = area === 'enfermeria' ? [...new Map(enfermeros.map((u) => [idDe(u), u])).values()] : doctoresDeLaCita(c);
  const deLaCita = participantes.map((d) => ({ id: idDe(d), name: nombreDe(d) }));
  if (!servicios.length) {
    // Cita sin servicio: una sola fila «Sin servicio» para sus doctores.
    return deLaCita.length ? [{ id: '', name: 'Sin servicio', kind: 'doctor', doctores: deLaCita, legado: true }] : [];
  }
  return servicios.map((s) => {
    if (area === 'enfermeria') {
      const a = lista.find((x) => idDe(x.serviceItem) === s.id);
      if (!legado && a?.kind !== 'enfermeria') return { ...s, kind: 'sin_asignar', doctores: [], legado: false };
      const especificos = turnosEnfermeria.filter((t) => idDe(t.serviceItem) === s.id);
      // Los turnos antiguos sin servicio conservan el respaldo, identificado como tal.
      const candidatos = especificos.length ? especificos.map((t) => t.user)
        : turnosEnfermeria.length ? turnosEnfermeria.filter((t) => !t.serviceItem).map((t) => t.user) : participantes;
      const unicos = [...new Map(candidatos.map((u) => [idDe(u), u])).values()];
      return { ...s, kind: 'doctor', doctores: unicos.map((u) => ({ id: idDe(u), name: nombreDe(u) })), legado: !especificos.length };
    }
    if (legado) return { ...s, kind: 'doctor', doctores: deLaCita, legado: true };
    const a = lista.find((x) => idDe(x.serviceItem) === s.id);
    if (!a) return { ...s, kind: 'sin_asignar', doctores: [], legado: false };
    return {
      ...s,
      kind: a.kind === area ? 'doctor' : 'sin_asignar',
      doctores: a.kind !== area ? [] : (a.doctors || []).map((d) => ({ id: idDe(d), name: nombreDe(d) })),
      legado: false,
    };
  });
}

/**
 * @param citas  citas atendidas (asistida/completada), anotadas y pobladas.
 * @param opts.doctor  id para quedarse con un solo doctor (opcional).
 * @returns { doctores: [...], totales }
 */
function construirMetricas(citas, { doctor = null, area = 'doctor' } = {}) {
  const porDoctor = new Map();
  const totales = { citas: 0, servicios: 0, valor: 0, sinValor: 0 };
  const filaDoctor = (d) => {
    if (!porDoctor.has(d.id)) {
      porDoctor.set(d.id, {
        doctorId: d.id, doctor: d.name || 'Doctor', citas: new Set(), servicios: 0, valor: 0,
        compartidos: 0, porServicio: new Map(), detalle: [], sinValor: new Set(),
      });
    }
    return porDoctor.get(d.id);
  };

  for (const c of citas) {
    const servicios = serviciosConAtendientes(c, { area });
    if (!servicios.length) continue;
    const porServicio = c._atendido?.porServicio || {};
    const valorServicio = (s) => {
      if (s.id && Object.prototype.hasOwnProperty.call(porServicio, s.id)) return porServicio[s.id] == null ? null : Number(porServicio[s.id]) || 0;
      // Sin reparto (cita sin servicio o sin valor por servicio): lo de la visita entre sus servicios.
      const serv = c._atendido?.servicios;
      return serv == null ? null : (Number(serv) || 0) / servicios.length;
    };
    let contoLaCita = false;
    let sinValor = false;
    for (const s of servicios) {
      // Al filtrar enfermería o una persona, los totales corresponden a su trabajo.
      if ((area === 'enfermeria' && !s.doctores.length) || (doctor && !s.doctores.some((d) => d.id === String(doctor)))) continue;
      contoLaCita = true;
      const valor = valorServicio(s);
      if (valor === null) sinValor = true;
      totales.servicios += 1;
      totales.valor += valor;
      if (s.kind !== 'doctor') continue;
      for (const d of s.doctores) {
        if (doctor && d.id !== String(doctor)) continue;
        const otros = s.doctores.filter((x) => x.id !== d.id);
        const f = filaDoctor(d);
        f.citas.add(idDe(c._id));
        if (valor === null) f.sinValor.add(idDe(c._id));
        f.servicios += 1;
        f.valor += valor;
        if (otros.length && !s.legado) f.compartidos += 1;
        const ps = f.porServicio.get(s.name) || { servicio: s.name, cantidad: 0, valor: 0, sinValor: 0, compartidos: 0, conQuien: new Set() };
        ps.cantidad += 1;
        ps.valor += valor;
        if (valor === null) ps.sinValor += 1;
        if (otros.length && !s.legado) {
          ps.compartidos += 1;
          otros.forEach((o) => ps.conQuien.add(o.name || 'otro doctor'));
        }
        f.porServicio.set(s.name, ps);
        f.detalle.push({
          citaId: idDe(c._id),
          fecha: c.date,
          hora: c.startTime || '',
          paciente: c.patient ? `${c.patient.firstName || ''} ${c.patient.lastName || ''}`.trim() : '',
          servicio: s.name,
          valor: valor === null ? null : r2(valor),
          sales: c._atendido?.sales || [],
          // Con quién compartió ESTE servicio (dic-2026: el reporte tiene que decirlo).
          conOtros: s.legado ? [] : otros.map((o) => o.name || 'otro doctor'),
          sinDetalle: s.legado,
          prepagoDejado: c._atendido?.prepagoDejado || [],
          sesionesPrepagadas: c._atendido?.sesionesPrepagadas || [],
        });
      }
    }
    if (contoLaCita) totales.citas += 1;
    if (contoLaCita && sinValor) totales.sinValor += 1;
  }

  const doctores = [...porDoctor.values()]
    .map((f) => ({
      doctorId: f.doctorId,
      doctor: f.doctor,
      citas: f.citas.size,
      servicios: f.servicios,
      valor: r2(f.valor),
      sinValor: f.sinValor.size,
      compartidos: f.compartidos,
      porServicio: [...f.porServicio.values()]
        .map((p) => ({ ...p, valor: r2(p.valor), conQuien: [...p.conQuien].sort() }))
        .sort((a, b) => b.valor - a.valor || b.cantidad - a.cantidad),
      detalle: f.detalle.sort((a, b) => new Date(a.fecha) - new Date(b.fecha) || a.hora.localeCompare(b.hora)),
    }))
    .sort((a, b) => b.valor - a.valor || a.doctor.localeCompare(b.doctor));
  return { doctores, totales: { ...totales, valor: r2(totales.valor) } };
}

module.exports = { construirMetricas, serviciosConAtendientes };
