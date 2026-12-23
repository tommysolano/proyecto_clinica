const CareApplication = require('../models/CareApplication');
const { sucursalesDelSaldo } = require('../utils/saldoAFavor');
const id = (v) => String(v?._id || v || '');
const fail = (message, status = 409) => { throw Object.assign(new Error(message), { status }); };

// Solo referencias operativas para caja: sin notas clínicas, receta ni costos.
async function list(req, res) {
  try {
    const clinics = await sucursalesDelSaldo(req.clinicId);
    const page = Math.max(1, Number(req.query.page) || 1); const limit = 30;
    const query = { clinic: { $in: clinics }, status: { $in: ['confirmed', 'waste'] }, $or: [
      { status: 'confirmed', sale: null, serviceNoCharge: { $ne: true } }, { pendingCharges: { $elemMatch: { sale: null } } },
    ] };
    if (req.params.id) query.patient = req.params.id;
    if (req.query.search) {
      const escaped = String(req.query.search).slice(0, 100).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const patientIds = await CareApplication.distinct('patient', query);
      const patients = await require('../models/Patient').find({ _id: { $in: patientIds }, $expr: { $regexMatch: {
        input: { $concat: [{ $ifNull: ['$firstName', ''] }, ' ', { $ifNull: ['$lastName', ''] }] }, regex: escaped, options: 'i',
      } } }).select('_id').lean();
      query.$and = [{ $or: [{ serviceName: new RegExp(escaped, 'i') }, { patient: { $in: patients.map((p) => p._id) } }] }];
    }
    const [total, apps] = await Promise.all([CareApplication.countDocuments(query), CareApplication.find(query)
      .populate('patient', 'firstName lastName').sort({ createdAt: -1 }).skip((page - 1) * limit).limit(limit).lean()]);
    res.json({ total, page, limit, rows: apps.map((a) => ({ _id: a._id, patient: a.patient?._id,
      patientName: `${a.patient?.firstName || ''} ${a.patient?.lastName || ''}`.trim(), date: a.createdAt,
      service: a.service, serviceName: a.serviceName, servicePending: a.status === 'confirmed' && !a.sale && !a.serviceNoCharge,
      materials: a.pendingCharges.map((m, index) => ({ index, product: m.product, name: m.productName, quantity: m.quantity, sale: m.sale }))
        .filter((m) => !m.sale) })) });
  } catch (e) { res.status(e.status || 500).json({ message: e.status ? e.message : 'No se pudieron consultar los pendientes de cobro.' }); }
}

async function validate({ items, patient, clinicId, session }) {
  const clinics = await sucursalesDelSaldo(clinicId); const seen = new Set(); const policies = new Map();
  for (const [index, item] of items.entries()) {
    const linePatient = item.appointment ? item.patient : patient;
    if ((item.applicationIds?.length || item.applicationMaterialIds?.length) && !linePatient) fail('Selecciona al paciente de las aplicaciones a cobrar.', 400);
    if (item.applicationIds?.length) {
      if (!Array.isArray(item.applicationIds) || new Set(item.applicationIds.map(String)).size !== item.applicationIds.length
        || item.applicationIds.length > Number(item.quantity)) fail('Revisa las aplicaciones y la cantidad del servicio.', 400);
      const apps = await CareApplication.find({ _id: { $in: item.applicationIds }, patient: linePatient, ...(item.appointment ? { appointment: item.appointment } : {}), service: item.product,
        clinic: { $in: clinics }, status: 'confirmed', sale: null, serviceNoCharge: { $ne: true } }).session(session).lean();
      if (apps.length !== item.applicationIds.length) fail('Alguna aplicación ya fue cobrada o no corresponde al paciente.');
      policies.set(index, apps[0].policy);
    }
    const refs = item.applicationMaterialIds || [];
    if (!Array.isArray(refs)) fail('Referencias de materiales inválidas.', 400);
    if (!refs.length) continue;
    if (item.applicationIds?.length) fail('No mezcles sesiones y materiales en una misma línea.', 400);
    let quantity = 0;
    for (const ref of refs) {
      const key = `${ref.application}:${ref.index}`;
      if (seen.has(key) || !Number.isSafeInteger(ref.index) || ref.index < 0) fail('Un material adicional aparece más de una vez.', 400);
      seen.add(key);
      const app = await CareApplication.findOne({ _id: ref.application, patient: linePatient, clinic: { $in: clinics },
        status: { $in: ['confirmed', 'waste'] } }).session(session);
      const extra = app?.pendingCharges[ref.index];
      if (!extra || extra.sale || id(extra.product) !== id(item.product)) fail('El adicional ya fue cobrado o no corresponde al paciente y producto.');
      quantity += Number(extra.quantity);
    }
    if (Math.abs(quantity - Number(item.quantity)) > 0.00001) fail('La cantidad a cobrar debe coincidir con los materiales ya consumidos.', 400);
  }
  return policies;
}

async function claim(sale, session) {
  for (const item of sale.items) for (const ref of item.applicationMaterialIds || []) {
    const app = await CareApplication.findById(ref.application).session(session);
    if (app.pendingCharges[ref.index].sale) fail('El material adicional ya fue cobrado.');
    app.pendingCharges[ref.index].sale = sale._id;
    app.markModified('pendingCharges'); await app.save({ session });
  }
}
async function release(sale, session) {
  for (const item of sale.items) for (const ref of item.applicationMaterialIds || []) {
    const app = await CareApplication.findById(ref.application).session(session);
    if (id(app?.pendingCharges[ref.index]?.sale) !== id(sale)) continue;
    app.pendingCharges[ref.index].sale = null;
    app.markModified('pendingCharges'); await app.save({ session });
  }
}
module.exports = { list, validate, claim, release };
