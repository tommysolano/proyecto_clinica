const mongoose = require('mongoose');
const Appointment = require('../models/Appointment');
const Payment = require('../models/Payment');
const PatientCredit = require('../models/PatientCredit');
const Patient = require('../models/Patient');
const JournalEntry = require('../models/JournalEntry');
const CashClosing = require('../models/CashClosing');
const AccountBalance = require('../models/AccountBalance');
const AuditLog = require('../models/AuditLog');
const credit = require('../utils/saldoAFavor');
const { runInTransaction, applyToBalances, createEntry, assertPeriodOpen } = require('../utils/accounting');
const { getAccount } = require('../utils/accountMap');
const sid = v => String(v?._id || v || '');
const crmFilter = { $or: [
  { advanceNeedsReview: true }, { conversation: { $ne: null } },
  { createdByRole: { $in: ['call_center', 'marketing'] } },
] };
const BACKUP_COLLECTION = 'crm_advance_cleanup_backup';

async function planRemoval(session = null) {
  const appointments = await Appointment.find(crmFilter).select('_id patient advancePaymentRef').session(session).lean();
  const appointmentById = new Map(appointments.map(a => [sid(a), a]));
  const payments = await Payment.find({ appointment: { $in: appointments.map(a => a._id) },
    type: 'COBRO', status: 'REGISTRADO', number: /^AC-\d{4}-\d+$/,
    description: /^Anticipo de cita / }).sort({ date: 1, _id: 1 }).session(session).lean();
  const groups = new Map();
  for (const p of payments) {
    const company = (await credit.sucursalesDelSaldo(p.clinic)).map(String).sort().join(',');
    const key = `${company}:${sid(p.partyRef)}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(p);
  }
  const removable = [], retained = [];
  for (const group of groups.values()) {
    const total = credit.r2(group.reduce((n, p) => n + p.total, 0));
    const balance = await credit.saldoDisponible(group[0].clinic, group[0].partyRef, { session });
    // No existe atribución del consumo a un anticipo concreto. Conservamos el
    // grupo completo si el saldo no alcanza, sin reabrir ventas ni crear deudas.
    if (balance + 0.005 < total) {
      retained.push(...group.map(p => ({ payment: p, reason: 'APLICADO' })));
      continue;
    }
    for (const p of group) {
      if (p.bankTransaction || p.cashDeposit || p.cardBatch || p.applications?.length || p.appliedAmount > 0) {
        retained.push({ payment: p, reason: 'MOVIMIENTOS_POSTERIORES' });
        continue;
      }
      const movements = await PatientCredit.find({ payment: p._id }).session(session).lean();
      const journal = await JournalEntry.findById(p.journalEntry).session(session).lean();
      const appointment = appointmentById.get(sid(p.appointment));
      if (sid(appointment.patient) !== sid(p.partyRef) || sid(appointment.advancePaymentRef) !== sid(p)
        || movements.length !== 1 || movements[0].type !== 'ANTICIPO'
        || sid(movements[0].patient) !== sid(p.partyRef) || credit.r2(movements[0].amount) !== credit.r2(p.total)
        || !journal || journal.sourceModel !== 'Payment' || sid(journal.sourceRef) !== sid(p._id)
        || journal.status !== 'CONTABILIZADO' || journal.isReversed || journal.reverses || journal.cashDeposit
        || credit.r2(journal.totalDebit) !== credit.r2(p.total) || credit.r2(journal.totalCredit) !== credit.r2(p.total)) {
        throw new Error('Un anticipo tiene referencias inesperadas; no se realizó la limpieza.');
      }
      const clinics = await credit.sucursalesDelSaldo(p.clinic);
      const closings = await CashClosing.find({ status: 'CERRADO', openedAt: { $lte: p.date }, closedAt: { $gte: p.date },
        $or: [{ puntoEmision: null, clinic: p.clinic },
          { puntoEmision: { $ne: null }, clinic: { $in: clinics }, openedBy: p.createdBy }],
      }).session(session).lean();
      removable.push({ payment: p, movements, journal, closings });
    }
  }
  const pending = await Appointment.find({ $and: [crmFilter, { advanceNeedsReview: true }] }).session(session).lean();
  return { removable, retained, pending };
}

const summary = plan => ({
  removed: plan.removable.length,
  removedAmount: credit.r2(plan.removable.reduce((n, r) => n + r.payment.total, 0)),
  retained: plan.retained.length,
  retainedAmount: credit.r2(plan.retained.reduce((n, r) => n + r.payment.total, 0)),
  pendingFlags: plan.pending.length,
  closedSessions: new Set(plan.removable.flatMap(r => r.closings.map(c => sid(c)))).size,
});

async function removeCrmAdvances({ commit = false, expectedCount, expectedAmount } = {}) {
  if (!commit) return { dryRun: true, ...summary(await planRemoval()) };
  // Crear la colección fuera de la transacción también permite usarla en MongoDB antiguos.
  if (!(await mongoose.connection.db.listCollections({ name: BACKUP_COLLECTION }).toArray()).length) {
    await mongoose.connection.db.createCollection(BACKUP_COLLECTION);
  }
  return runInTransaction(async session => {
    const plan = await planRemoval(session);
    const result = summary(plan);
    if ((expectedCount != null && result.removed !== expectedCount)
      || (expectedAmount != null && result.removedAmount !== credit.r2(expectedAmount))) {
      throw new Error('El alcance cambió desde la revisión. No se eliminó ningún cobro.');
    }
    const backup = async (model, doc) => {
      if (!doc) return;
      await mongoose.connection.db.collection(BACKUP_COLLECTION).updateOne(
        { _id: `${model.collection.collectionName}:${sid(doc)}` },
        { $setOnInsert: { collection: model.collection.collectionName, sourceId: doc._id, document: doc, savedAt: new Date() } },
        { upsert: true, session });
    };
    const rememberBalance = async entry => {
      const d = new Date(entry.date);
      for (const b of await AccountBalance.find({ clinic: entry.clinic, account: { $in: entry.lines.map(l => l.account) },
        year: d.getFullYear(), month: d.getMonth() + 1 }).session(session).lean()) await backup(AccountBalance, b);
    };
    const closingChanges = new Map();
    for (const row of plan.removable) {
      const { payment: p, movements, journal, closings } = row;
      // Usa el mismo candado que las aplicaciones de saldo: una venta concurrente
      // obliga a reintentar y volver a comprobar qué importes siguen sin utilizar.
      await Patient.updateOne({ _id: p.partyRef }, { $inc: { creditRevision: 1 } }, { session });
      const appointment = await Appointment.findById(p.appointment).session(session).lean();
      await backup(Appointment, appointment);
      await backup(Payment, p);
      for (const movement of movements) await backup(PatientCredit, movement);
      await backup(JournalEntry, journal);
      await rememberBalance(journal);
      await assertPeriodOpen(journal.clinic, journal.date, { session });
      await applyToBalances(journal.clinic, journal.date, journal.lines, -1, { session });
      await JournalEntry.deleteOne({ _id: journal._id }, { session });
      await PatientCredit.deleteMany({ _id: { $in: movements.map(m => m._id) } }, { session });
      await Payment.deleteOne({ _id: p._id }, { session });
      await Appointment.updateOne({ _id: p.appointment, advancePaymentRef: p._id }, { $set: {
        advancePaymentRef: null, advanceNeedsReview: false, advanceVerifiedAt: null,
        advanceVerifiedBy: null, advanceVerifiedConversation: null,
      } }, { session });
      for (const box of closings) {
        const key = sid(box);
        if (!closingChanges.has(key)) closingChanges.set(key, { box, efectivo: 0, tarjeta: 0, transferencia: 0 });
        const method = { EFECTIVO: 'efectivo', TARJETA: 'tarjeta', TRANSFERENCIA: 'transferencia', DEPOSITO: 'transferencia' }[p.method];
        if (method) closingChanges.get(key)[method] += p.total;
      }
      await AuditLog.create([{ clinic: p.clinic, action: 'DELETE', entity: 'Payment', entityId: sid(p),
        description: 'Retiro solicitado de abono CRM no aplicado; respaldo en crm_advance_cleanup_backup.',
        before: { number: p.number, total: p.total }, after: { deleted: true } }], { session });
    }
    for (const change of closingChanges.values()) {
      const box = await CashClosing.findById(change.box._id).session(session);
      await backup(CashClosing, box.toObject());
      box.expectedCash = credit.r2(box.expectedCash - change.efectivo);
      box.difference = credit.r2(box.countedCash - box.expectedCash);
      for (const method of ['efectivo', 'tarjeta', 'transferencia']) box.byMethod[method] = credit.r2(box.byMethod[method] - change[method]);
      if (!change.efectivo) {
        await box.save({ session });
        continue;
      }
      // Conserva el efectivo contado y recalcula únicamente el ajuste derivado.
      let old = box.journalEntry ? await JournalEntry.findById(box.journalEntry).session(session) : null;
      if (old) {
        if (old.sourceModel !== 'CashClosing' || sid(old.sourceRef) !== sid(box) || old.isReversed || old.reverses || old.status !== 'CONTABILIZADO') {
          throw new Error('El cierre tiene un ajuste posterior que debe revisarse; no se realizó la limpieza.');
        }
        await backup(JournalEntry, old.toObject());
        await rememberBalance(old);
        await applyToBalances(old.clinic, old.date, old.lines, -1, { session });
      }
      const amount = Math.abs(box.difference);
      if (amount >= 0.01) {
        await assertPeriodOpen(box.clinic, box.closedAt, { session });
        const cash = await getAccount(box.clinic, 'caja', { session });
        const counterpart = await getAccount(box.clinic, box.difference > 0 ? 'sobranteCaja' : 'faltanteCaja', { session });
        const lines = box.difference > 0
          ? [{ account: cash._id, debit: amount, credit: 0 }, { account: counterpart._id, debit: 0, credit: amount }]
          : [{ account: counterpart._id, debit: amount, credit: 0 }, { account: cash._id, debit: 0, credit: amount }];
        if (old) {
          old.lines = lines;
          await old.save({ session });
          await applyToBalances(old.clinic, old.date, old.lines, 1, { session });
        } else {
          old = await createEntry({ clinicId: box.clinic, date: box.closedAt, source: 'CIERRE', sourceModel: 'CashClosing',
            sourceRef: box._id, sourceAction: 'DIFFERENCE', description: 'Ajuste del cierre tras retirar abonos CRM',
            lines, userId: box.openedBy, session });
          box.journalEntry = old._id;
        }
      } else if (old) {
        await JournalEntry.deleteOne({ _id: old._id }, { session });
        box.journalEntry = null;
      }
      await box.save({ session });
    }
    for (const appointment of plan.pending) {
      await backup(Appointment, appointment);
      await Appointment.updateOne({ _id: appointment._id }, { $set: { advanceNeedsReview: false } }, { session });
    }
    return { dryRun: false, ...result };
  });
}

module.exports = { removeCrmAdvances, BACKUP_COLLECTION };
