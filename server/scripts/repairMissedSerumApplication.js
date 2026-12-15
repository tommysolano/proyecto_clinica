/**
 * Registra una aplicación omitida en una cita cerrada. Por defecto simula y
 * revierte toda la transacción. --apply guarda después de respaldar los datos.
 * Requiere --appointment= --item= --patient= --recorded-by= (administrador).
 */
require('dotenv').config();
const mongoose = require('mongoose');
const fs = require('fs');
const os = require('os');
const path = require('path');
const Appointment = require('../models/Appointment');
const ClinicalRecord = require('../models/ClinicalRecord');
const User = require('../models/User');
const PatientItem = require('../models/PatientItem');
const CareApplication = require('../models/CareApplication');
const { cashierWarehouse, assignWarehouse } = require('../services/applicationWarehouse');
const { confirm } = require('../services/careApplications');
const { aplicacionesDelTurno, resumenAplicacion } = require('../utils/nurseApplications');

async function repair(args, { apply = false } = {}) {
  const { appointmentId, patientId, itemId, recordedBy } = args;
  if ([appointmentId, patientId, itemId, recordedBy].some((v) => !mongoose.isValidObjectId(v))) {
    throw new Error('Indica referencias válidas de cita, paciente, receta y administrador.');
  }
  const actor = await User.findById(recordedBy);
  if (!actor || (!actor.isSuperAdmin && !actor.clinics.some((c) => ['admin', 'administrador'].includes(c.role)))) {
    throw new Error('La corrección debe identificar al administrador que la solicitó.');
  }
  const appointment = await Appointment.findOne({ _id: appointmentId, patient: patientId });
  if (!appointment || appointment.status !== 'completada') throw new Error('La cita debe estar completada y pertenecer al paciente indicado.');
  if (!actor.isSuperAdmin && !actor.clinics.some((c) => String(c.clinic) === String(appointment.clinic)
    && ['admin', 'administrador'].includes(c.role))) throw new Error('El administrador no pertenece a la sucursal de la cita.');
  const record = await ClinicalRecord.findOne({ patient: patientId });
  const followUp = record?.followUps.find((f) => f.recetaItems.some((i) => String(i._id) === itemId));
  const item = followUp?.recetaItems.id(itemId);
  const turn = appointment.turns.find((t) => t.kind === 'enfermeria' && t.status === 'completado'
    && [t.serumFollowUp, ...(t.extraSerums || []).map((x) => x.serumFollowUp)]
      .some((ref) => String(ref) === String(followUp?._id)));
  if (!item?.isSerum || !turn?.completedAt || !turn.user || !turn.followUp) {
    throw new Error('No se encuentra el suero vinculado a un turno de enfermería cerrado con su parte.');
  }
  const operationId = `repair-missed-serum:${appointmentId}:${itemId}`;
  const previous = await CareApplication.findOne({ record: record._id, item: item._id, operationId });
  if (previous) return { alreadyRepaired: true, application: previous._id };
  if (item.administrations.length || item.noAplicaciones.length || Number(item.quantity) !== 1) {
    throw new Error('La receta debe tener una sola dosis y ninguna acción registrada. Revisar antes de corregir.');
  }
  const nurse = await User.findById(turn.user);
  if (!nurse) throw new Error('No se encuentra el enfermero del turno original.');
  const holdings = await PatientItem.find({ patient: patientId, status: 'activo' }).lean();
  if (apply) {
    const backup = path.join(os.tmpdir(), `serum-repair-${appointmentId}-${Date.now()}.json`);
    fs.writeFileSync(backup, JSON.stringify({ appointment, record, holdings }, null, 2), { flag: 'wx' });
    console.log(JSON.stringify({ backup }));
  }
  const session = await mongoose.startSession();
  const simulated = new Error('SIMULATION_ROLLBACK');
  let result;
  try {
    await session.withTransaction(async () => {
      const apt = await Appointment.findById(appointmentId).session(session);
      if (!apt.applicationWarehouse) {
        // Recuperar la bodega del cajero que asignó este turno, sin cambiar la cola.
        const resolved = await cashierWarehouse({ clinicId: apt.clinic, user: { _id: turn.assignedBy } }, { required: true });
        if (!resolved) throw new Error('No se puede resolver la bodega del cajero original.');
        assignWarehouse(apt, resolved, turn.assignedBy);
        await apt.save({ session });
      }
      const note = `Registro retrospectivo: aplicación del ${turn.completedAt.toISOString()} omitida al cerrar la cita. `
        + `Corrección solicitada por ${actor.name} (${actor._id}), registrada el ${new Date().toISOString()}.`;
      const req = { clinicId: apt.clinic, role: 'enfermero', user: nurse,
        params: { patientId, followUpId: String(followUp._id), itemId },
        body: { appointment: appointmentId, operationId, note } };
      const dose = { _id: new mongoose.Types.ObjectId(), at: turn.completedAt,
        by: nurse._id, byName: nurse.name, note, baseVolumeMl: item.serumBase?.volumeMl ?? null,
        via: 'suero', components: item.serumComponents.map((c) => ({
          code: c.code, name: c.name, grupo: c.grupo, quantityPrescribed: c.quantity,
          quantityApplied: c.quantity, omitReason: '', via: 'suero',
        })) };
      const application = await confirm(req, dose, { automatic: true, session });
      if (!application) throw new Error('El servicio no permite registrar la aplicación por el flujo transaccional.');
      const fresh = await ClinicalRecord.findById(record._id).session(session);
      const part = fresh.followUps.id(turn.followUp);
      if (!part) throw new Error('No se encuentra el parte original de enfermería.');
      part.aplicaciones = aplicacionesDelTurno(fresh, nurse._id, turn.startedAt);
      const summary = `Se aplicó: ${part.aplicaciones.map(resumenAplicacion).join(' · ')}.`;
      part.observaciones = `${part.observaciones || ''}\n${summary}\n${note}`.trim();
      part.updatedBy = actor._id;
      part.editedAt = new Date();
      fresh.updatedBy = actor._id;
      await fresh.save({ session });
      const after = await PatientItem.find({ patient: patientId, status: 'activo' }).select('productName remaining uses').session(session).lean();
      result = { applied: apply, application: application._id, materials: application.materials,
        before: holdings.map((h) => ({ name: h.productName, remaining: h.remaining })),
        after: after.map((h) => ({ name: h.productName, remaining: h.remaining })) };
      if (!apply) throw simulated;
    });
  } catch (error) {
    if (error !== simulated) throw error;
  } finally {
    await session.endSession();
  }
  return result;
}

if (require.main === module) {
  const arg = (name) => process.argv.find((a) => a.startsWith(`--${name}=`))?.split('=')[1];
  (async () => {
    try {
      await mongoose.connect(process.env.MONGODB_URI, { serverSelectionTimeoutMS: 10000 });
      console.log(JSON.stringify(await repair({ appointmentId: arg('appointment'), patientId: arg('patient'),
        itemId: arg('item'), recordedBy: arg('recorded-by') }, { apply: process.argv.includes('--apply') })));
    } finally { await mongoose.disconnect(); }
  })().catch((e) => { console.error(e.message); process.exitCode = 1; });
}

module.exports = { repair };
