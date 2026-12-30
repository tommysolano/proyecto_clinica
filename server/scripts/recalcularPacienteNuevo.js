#!/usr/bin/env node
/**
 * PONER AL DÍA LA MARCA «PACIENTE NUEVO» DE LAS CITAS YA AGENDADAS (30-12-2026).
 *
 * Hasta esta fecha, quien faltaba a su primera cita salía como recurrente en la siguiente.
 * La regla nueva (utils/firstVisit.js) solo actúa al agendar o al cambiar un estado, así que
 * las citas que ya existían se corrigen aquí con esa misma regla. Se puede repetir: la
 * segunda vez no encuentra nada que cambiar.
 *
 *   node scripts/recalcularPacienteNuevo.js            (solo informa)
 *   node scripts/recalcularPacienteNuevo.js --commit   (corrige)
 */
const { connect, disconnect } = require('./_common');
const Appointment = require('../models/Appointment');
const { planPacienteNuevo, sincronizarPacienteNuevo, CAMPOS_CITA } = require('../utils/firstVisit');

async function recalcular({ commit = false, log = console.log } = {}) {
  const pacientes = await Appointment.distinct('patient', { isFirstVisit: true });
  const porPaciente = new Map();
  for (const c of await Appointment.find({ patient: { $in: pacientes } }).select(CAMPOS_CITA).lean()) {
    const k = String(c.patient);
    if (!porPaciente.has(k)) porPaciente.set(k, []);
    porPaciente.get(k).push(c);
  }
  const total = { pacientes: 0, quitar: 0, ponerAtendidas: 0, ponerAbiertas: 0, citas: { quitar: [], poner: [] } };
  for (const [paciente, citas] of porPaciente) {
    const plan = planPacienteNuevo(citas);
    if (!plan.quitar.length && !plan.poner.length) continue;
    const r = await sincronizarPacienteNuevo(paciente, { commit });
    if (!r.quitar.length && !r.poner.length) continue;
    const atendidas = r.poner.filter((id) => ['asistida', 'completada'].includes(citas.find((c) => String(c._id) === id)?.status));
    total.pacientes += 1;
    total.citas.quitar.push(...r.quitar);
    total.citas.poner.push(...r.poner);
    total.quitar += r.quitar.length;
    total.ponerAtendidas += atendidas.length;
    total.ponerAbiertas += r.poner.length - atendidas.length;
  }
  log(`Pacientes a corregir: ${total.pacientes}`);
  log(`  · su primera cita asistida pasa a «nuevo»: ${total.ponerAtendidas}`);
  log(`  · citas pendientes que pasan a «nuevo»: ${total.ponerAbiertas}`);
  log(`  · citas posteriores a la primera asistida que dejan de serlo: ${total.quitar}`);
  log(commit ? 'Corregido.' : 'DRY-RUN: no se cambió nada. Usa --commit para aplicar.');
  return total;
}

module.exports = { recalcular };

if (require.main === module) {
  connect()
    .then(() => recalcular({ commit: process.argv.includes('--commit') }))
    .then(() => disconnect())
    .catch((e) => { console.error('ERROR:', e.message); process.exit(1); });
}
