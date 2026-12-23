const Appointment = require('../models/Appointment');
const Payment = require('../models/Payment');
const Sale = require('../models/Sale');
const Counter = require('../models/Counter');
const Patient = require('../models/Patient');
const { runInTransaction, createEntry, reverseEntry } = require('../utils/accounting');
const { getAccount } = require('../utils/accountMap');
const credit = require('../utils/saldoAFavor');
const id = (v) => String(v?._id || v || '');
const financial = ['advancePayment', 'advanceAmount', 'advanceMethod', 'agreedValue', 'isCanje', 'isCortesia'];
const methodOf = (v) => ({ efectivo: 'EFECTIVO', transferencia: 'TRANSFERENCIA', tarjeta_credito: 'TARJETA', tarjeta_debito: 'TARJETA' })[v];
const fail = (message, status = 400) => Object.assign(new Error(message), { status });
// Fecha de activación, fija: no se mueve al día siguiente ni usa la fecha de la cita.
const REVIEW_START = new Date('2026-12-07T00:00:00-05:00');
const reviewDate = (apt) => apt.advanceReportedAt || apt.createdAt;
const requiresReview = (apt) => !!reviewDate(apt) && new Date(reviewDate(apt)) >= REVIEW_START;
const fromCrm = (apt, req) => apt.advanceFromCrm || apt.advanceNeedsReview || apt.conversation
  || ['call_center', 'marketing'].includes(apt.advanceReportedByRole)
  || ['call_center', 'marketing'].includes(apt.createdByRole) || ['call_center', 'marketing'].includes(req.role);

async function sync(apt, req, session, { legacy = false, confirmed = false } = {}) {
  // Lo declarado por el CRM es información de agenda, no una entrada de caja.
  // Los cobros ya aplicados se conservan, pero no se crean ni corrigen desde aquí.
  if (fromCrm(apt, req)) {
    apt.advanceNeedsReview = false;
    return;
  }
  const amount = apt.advancePayment && !apt.isCanje && !apt.isCortesia ? credit.r2(apt.advanceAmount) : 0;
  const method = methodOf(apt.advanceMethod);
  const previous = await Payment.findOne({ appointment: apt._id, status: 'REGISTRADO' }).session(session);
  let sameCompany = false;
  if (previous && id(previous.clinic) !== id(apt.clinic)) {
    const companies = require('../utils/companies');
    await companies.ensureCompanyCache();
    const originalCompany = companies.companyOfClinicSync(id(previous.clinic));
    sameCompany = !!originalCompany && originalCompany === companies.companyOfClinicSync(id(apt.clinic));
  }
  if (previous && (id(previous.partyRef) !== id(apt.patient) || (id(previous.clinic) !== id(apt.clinic) && !sameCompany))) {
    throw fail('Esta cita tiene un anticipo registrado. Reversa el anticipo antes de cambiar el paciente o la sucursal.');
  }
  if (previous && previous.total === amount && previous.method === method) {
    apt.advancePaymentRef = previous._id;
    return;
  }
  if (previous && !confirmed && ['call_center', 'marketing'].includes(req.role)) throw fail('El pago ya fue confirmado. Solicita a caja o contabilidad corregirlo desde Cobros.', 409);
  if (previous && amount > 0 && !method) throw fail('Selecciona la forma de pago para corregir el anticipo registrado.');
  if (previous) {
    // Nunca se elimina dinero ya consumido, conciliado o depositado mediante una edición de agenda.
    if (previous.bankTransaction || previous.cashDeposit || previous.cardBatch) throw fail('El anticipo ya tiene movimientos posteriores. Corrígelo desde Cobros.');
    await credit.revertirDe({ clinicId: previous.clinic, filtro: { payment: previous._id }, userId: req.user._id, session });
    await reverseEntry({ clinicId: previous.clinic, entryId: previous.journalEntry, userId: req.user._id, reason: 'Corrección del anticipo de la cita', session });
    previous.status = 'ANULADO';
    await previous.save({ session });
  }
  apt.advancePaymentRef = null;
  if (!previous && !confirmed && !requiresReview(apt)) return;
  // La declaración del CRM no acredita dinero hasta la revisión de caja/contabilidad.
  if (!previous && !confirmed && fromCrm(apt, req)) return;
  // Sin forma de pago, queda visible como pendiente de verificar; nunca se supone efectivo.
  if (!(amount > 0) || !method) return;
  // No se transforma retrospectivamente una marca ya facturada en otro saldo disponible.
  if (!previous && legacy && await Sale.exists({ ...require('./saleAppointmentLinks').appointmentQuery([apt._id]), status: 'completada' }).session(session)) {
    throw fail('La cita ya tiene una venta. Revisa sus cobros antes de incorporar un anticipo para evitar duplicarlo.', 409);
  }
  const patient = await Patient.findById(apt.patient).session(session);
  if (!patient) throw fail('Paciente no encontrado');
  await require('./puntoEmision').assertCajaAbiertaParaFacturar(apt.clinic, req.user._id);
  const date = new Date();
  const counter = await Counter.findOneAndUpdate({ clinic: apt.clinic, key: `appointment-advance-${date.getFullYear()}` }, { $inc: { seq: 1 } }, { upsert: true, new: true, session });
  const number = `AC-${date.getFullYear()}-${String(counter.seq).padStart(6, '0')}`;
  const [payment] = await Payment.create([{
    clinic: apt.clinic, appointment: apt._id, type: 'COBRO', number, date,
    partyModel: 'Patient', partyRef: patient._id, partyName: `${patient.firstName || ''} ${patient.lastName || ''}`.trim(), partyId: patient.cedula || '',
    method, total: amount, advanceAmount: amount, description: `Anticipo de cita ${id(apt)}`, createdBy: req.user._id,
  }], { session });
  const debit = await getAccount(apt.clinic, method === 'EFECTIVO' ? 'caja' : method === 'TARJETA' ? 'tarjetasPorLiquidar' : 'bancos', { session });
  const liability = await getAccount(apt.clinic, 'anticipoClientes', { session });
  const entry = await createEntry({ clinicId: apt.clinic, date, source: 'COBRO', sourceModel: 'Payment', sourceRef: payment._id, sourceAction: 'REGISTER',
    description: payment.description, userId: req.user._id, session,
    lines: [{ account: debit._id, debit: amount, credit: 0 }, { account: liability._id, debit: 0, credit: amount }],
  });
  payment.journalEntry = entry._id;
  await payment.save({ session });
  await credit.registrar({ clinic: apt.clinic, patient: apt.patient, type: 'ANTICIPO', amount, date, payment: payment._id, description: `${number}: pago adelantado de cita`, createdBy: req.user._id }, { session });
  apt.advancePaymentRef = payment._id;
}

async function saveAppointment(apt, req, { confirmLegacy = false, verification = null, session: outerSession = null } = {}) {
  const paths = [...new Set(apt.modifiedPaths().map((p) => p.split('.')[0]))].filter((p) => p !== 'advancePaymentRef');
  const isNew = apt.isNew;
  if (!confirmLegacy && Number(apt.advanceAmount) > 0 && (isNew || apt.isModified('advanceAmount') || apt.isModified('advancePayment'))) {
    apt.advanceReportedAt = new Date();
    apt.advanceReportedBy = req.user._id;
    apt.advanceReportedByRole = req.role || '';
    apt.advanceFromCrm = !!fromCrm(apt, req);
    if (!paths.includes('advanceFromCrm')) paths.push('advanceFromCrm');
    for (const field of ['advanceReportedBy', 'advanceReportedByRole']) if (!paths.includes(field)) paths.push(field);
    if (!paths.includes('advanceReportedAt')) paths.push('advanceReportedAt');
    if (fromCrm(apt, req)) {
      apt.advanceNeedsReview = true;
      if (!paths.includes('advanceNeedsReview')) paths.push('advanceNeedsReview');
    }
  }
  if (isNew && (!(Number(apt.advanceAmount) > 0) || !methodOf(apt.advanceMethod))) return apt.save(outerSession ? { session: outerSession } : {});
  if (!isNew && !confirmLegacy && !paths.some((p) => financial.includes(p) || (apt.advancePaymentRef && ['patient', 'clinic'].includes(p)))) return apt.save(outerSession ? { session: outerSession } : {});
  const snapshot = apt.toObject({ depopulate: true });
  const saved = await runInTransaction(async (session) => {
    const fresh = isNew ? new Appointment(snapshot) : await Appointment.findById(apt._id).session(session);
    if (!fresh) throw fail('Cita no encontrada', 404);
    if (verification && (credit.r2(fresh.advanceAmount) !== credit.r2(verification.amount)
      || id(fresh.patient) !== id(verification.patient) || id(fresh.clinic) !== id(verification.clinic)
      || id(fresh.conversation) !== id(verification.appointmentConversation))) throw fail('El pago cambió. Actualiza el chat y vuelve a verificarlo.', 409);
    const alreadyConfirmed = !!fresh.advancePaymentRef;
    if (!isNew) for (const p of paths) fresh.set(p, snapshot[p]);
    await sync(fresh, req, session, { legacy: !isNew, confirmed: confirmLegacy });
    if (verification && fresh.advancePaymentRef && !alreadyConfirmed) {
      fresh.advanceVerifiedAt = new Date();
      fresh.advanceVerifiedBy = req.user._id;
      fresh.advanceVerifiedConversation = verification.conversation || null;
    }
    await fresh.save({ session });
    return fresh;
  }, { session: outerSession });
  saved.$session(null);
  apt.advancePaymentRef = saved.advancePaymentRef;
  return saved;
}

async function createAppointment(data, req, options) {
  return saveAppointment(new Appointment(data), req, options);
}

async function updateAppointment(filter, update, req) {
  const financialChange = financial.some((p) => Object.prototype.hasOwnProperty.call(update, p)) || ['patient', 'clinic'].some((p) => Object.prototype.hasOwnProperty.call(update, p));
  if (!financialChange) return Appointment.findOneAndUpdate(filter, update, { new: true, runValidators: true });
  const saved = await runInTransaction(async (session) => {
    const before = await Appointment.findOne(filter).session(session);
    if (before && financial.some((p) => ['advanceAmount', 'advancePayment'].includes(p) && Object.prototype.hasOwnProperty.call(update, p) && String(update[p]) !== String(before[p]))) {
      update.advanceReportedAt = new Date();
      update.advanceReportedBy = req.user._id;
      update.advanceReportedByRole = req.role || '';
      update.advanceFromCrm = !!fromCrm(before, req);
    }
    if (before && update.advanceReportedAt && fromCrm(before, req)) update.advanceNeedsReview = true;
    const doc = await Appointment.findOneAndUpdate(filter, update, { new: true, runValidators: true, session });
    if (doc) { await sync(doc, req, session, { legacy: true }); await doc.save({ session }); }
    return doc;
  });
  if (saved) saved.$session(null);
  return saved;
}

async function pending() {
  // Compatibilidad para clientes anteriores: la cola de revisión fue retirada.
  return [];
}

module.exports = { createAppointment, saveAppointment, updateAppointment, pending, requiresReview, REVIEW_START };
