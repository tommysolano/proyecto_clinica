#!/usr/bin/env node
/**
 * DICIEMBRE 2026: LA CITA ES DEL CALL CENTER QUE CONSIGUIÓ AL PACIENTE NUEVO (30-12-2026).
 *
 * Pacientes nuevos a los que un call center les agendó la primera cita, faltaron (o se
 * canceló, o tenían otra más temprano ese día) y la siguiente la creó OTRO usuario. Desde
 * hoy el formulario ya propone al primero (utils/appointmentBooker.primerCallCenter); esto
 * corrige las que se crearon antes.
 *
 * La lista va escrita a mano porque la revisó el usuario caso por caso. NO están a propósito
 * las 7 que se borraron y se volvieron a crear a nombre de otra asesora (fue una decisión),
 * ni las de un call center ya inactivo.
 *
 * Cada cambio queda en auditoría con lo que había antes. Se puede repetir: la que ya está a
 * nombre de quien toca se salta, y la que alguien cambió entretanto no se pisa.
 *
 *   node scripts/corregirAgendadoPorDiciembre.js            (solo informa)
 *   node scripts/corregirAgendadoPorDiciembre.js --commit   (corrige)
 */
const { connect, disconnect } = require('./_common');
const Appointment = require('../models/Appointment');
const User = require('../models/User');
const AuditLog = require('../models/AuditLog');
const { sincronizarPacienteNuevo } = require('../utils/firstVisit');

const EMILY = '6a0daecf3568ba4d6bba0ddd';
const ANDREINA = '6a5e9a5a91f8e10427c31b9c';
const JENIFFER = '6a91f74e82ed8d2c715cbc2d';
const JUAN_CARLOS = '6ab3dbed9fc39b49919b4626';
const JAIME = '6a0dadc43568ba4d6bba0d6c';
const ANGIE = '6a95c7f22c75398815045c27';

/** [cita, a nombre de quién estaba, a quién pasa] */
const CASOS = [
  ['6b11cc8f3bec37a91249e25d', JENIFFER, ANDREINA],
  ['6b22ebbb0874c2c545c2daa5', JUAN_CARLOS, EMILY],
  // Tenía dos el mismo día y se borró la del call center.
  ['6b31dc1b5a9a532efebacd46', JAIME, ANDREINA],
  // Asistió a las dos del mismo día.
  ['6b219a1275e7bcb4f7f84a9a', ANGIE, EMILY],
  ['6b25c02b937c2f81f3fdde26', ANDREINA, EMILY],
  ['6b2fcaeab11ca39f66b258c2', JENIFFER, EMILY],
  // Todavía no asiste a ninguna.
  ['6b0eb0a32641b9fcef91629b', ANDREINA, EMILY],
  ['6b0ecc192641b9fcef922897', ANDREINA, EMILY],
  ['6b0de4da56f164447ebf0cec', ANDREINA, EMILY],
  ['6b219e4d75e7bcb4f7f8ad61', ANDREINA, EMILY],
  ['6b1861763e509c149c1f69a8', EMILY, ANDREINA],
  ['6b1327ce3bec37a91255a5c3', JENIFFER, ANDREINA],
  ['6b2fe95cb11ca39f66b5aa0b', JUAN_CARLOS, EMILY],
  ['6b33d5ee4c766ff587633093', JAIME, EMILY],
];

async function corregir({ commit = false, casos = CASOS, log = console.log } = {}) {
  const total = { corregidas: 0, yaEstaban: 0, saltadas: 0 };
  for (const [id, de, a] of casos) {
    /* eslint-disable no-await-in-loop */
    const cita = await Appointment.findById(id)
      .select('clinic patient status createdBy createdByName createdByRole registeredBy registeredByName isFirstVisit').lean();
    const persona = await User.findById(a).select('name').lean();
    const duenio = String(cita?.createdBy || '');
    if (duenio === a) { total.yaEstaban += 1; continue; }
    if (!cita || !persona || duenio !== de) {
      total.saltadas += 1;
      log(`  · ${id}: se salta (${cita ? 'ya no está a nombre de quien se esperaba' : 'no existe'}).`);
      continue;
    }
    total.corregidas += 1;
    log(`  · ${id} (${cita.status}): ${cita.createdByName} → ${persona.name}`);
    if (!commit) continue;
    const { clinic, patient, _id, ...antes } = cita;
    const despues = {
      createdBy: persona._id,
      createdByName: persona.name,
      createdByRole: 'call_center',
      // Quien la escribió no se pierde.
      registeredBy: cita.registeredBy || cita.createdBy,
      registeredByName: cita.registeredBy ? cita.registeredByName : cita.createdByName,
      isFirstVisit: true,
    };
    await Appointment.updateOne({ _id, createdBy: de }, { $set: despues }, { timestamps: false });
    await AuditLog.create({
      clinic, action: 'UPDATE', entity: 'Appointment', entityId: id, method: 'SCRIPT', userName: 'Corrección diciembre 2026',
      description: `La cita pasa a nombre de ${persona.name}, que agendó primero a este paciente nuevo (antes: ${cita.createdByName})`,
      before: antes, after: despues,
    });
    // Si asistió a esta, las posteriores dejan de ser de paciente nuevo.
    await sincronizarPacienteNuevo(patient);
    /* eslint-enable no-await-in-loop */
  }
  log(`Corregidas: ${total.corregidas} · ya estaban: ${total.yaEstaban} · saltadas: ${total.saltadas}`);
  log(commit ? 'Corregido.' : 'DRY-RUN: no se cambió nada. Usa --commit para aplicar.');
  return total;
}

module.exports = { corregir };

if (require.main === module) {
  connect()
    .then(() => corregir({ commit: process.argv.includes('--commit') }))
    .then(() => disconnect())
    .catch((e) => { console.error('ERROR:', e.message); process.exit(1); });
}
