const Treatment = require('../models/Treatment');
const id = (v) => String(v?._id || v || '');

async function complete(app, treatmentId, clinics, session) {
  if (!treatmentId || app.treatmentProgress) return;
  const treatment = await Treatment.findOne({ _id: treatmentId, patient: app.patient, clinic: { $in: clinics } }).session(session);
  if (!treatment) throw Object.assign(new Error('El tratamiento no corresponde al paciente y empresa de la aplicación.'), { status: 400 });
  const item = treatment.items.find((i) => id(i.product) === id(app.service));
  if (!item || item.completed >= item.quantity || item.completionRefs.some((r) => r.type === 'application' && id(r.ref) === id(app))) return;
  item.completed += 1; item.completionRefs.push({ type: 'application', ref: app._id, date: new Date() });
  treatment.lastActivityAt = new Date();
  if (treatment.status === 'abandonado') { treatment.status = 'activo'; treatment.abandonedAt = undefined; }
  if (treatment.progress >= 100) treatment.status = 'completado';
  await treatment.save({ session }); app.treatmentProgress = { treatment: treatment._id, product: app.service };
}

async function undo(app, session) {
  if (!app.treatmentProgress) return;
  const treatment = await Treatment.findById(app.treatmentProgress.treatment).session(session);
  const item = treatment?.items.find((i) => id(i.product) === id(app.treatmentProgress.product));
  if (!item?.completionRefs.some((r) => r.type === 'application' && id(r.ref) === id(app))) return;
  item.completed = Math.max(0, item.completed - 1);
  item.completionRefs = item.completionRefs.filter((r) => r.type !== 'application' || id(r.ref) !== id(app));
  if (treatment.status === 'completado' && treatment.progress < 100) treatment.status = 'activo';
  await treatment.save({ session });
}
module.exports = { complete, undo };
