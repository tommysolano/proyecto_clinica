const mongoose = require('mongoose');
const JournalEntry = require('../models/JournalEntry');
const AccountBalance = require('../models/AccountBalance');
const Receivable = require('../models/Receivable');
const Payable = require('../models/Payable');
const Sale = require('../models/Sale');
const PurchaseInvoice = require('../models/PurchaseInvoice');
const Reconciliation = require('../models/Reconciliation');
const { getAccount } = require('../utils/accountMap');
const { resolveReceivableEconomicObligations } = require('../services/receivableObligations');

function round2(n) {
  return +Number(n || 0).toFixed(2);
}

/**
 * Chequeo de salud contable: detecta inconsistencias entre el mayor, los
 * documentos y el subledger. Pensado para correrse antes de un cierre o como
 * verificación periódica.
 *
 * Reporta:
 *  - Partida doble global (sum débitos == sum créditos).
 *  - Asientos descuadrados.
 *  - Cartera (subledger) vs cuenta de control del mayor (Clientes / Proveedores).
 *  - Documentos con saldo pero sin asiento contable.
 */
exports.check = async (req, res) => {
  try {
    const clinicId = mongoose.Types.ObjectId.createFromHexString(String(req.clinicId));
    const findings = [];

    async function ledgerBalanceFor(role) {
      const acc = await getAccount(req.clinicId, role);
      const agg = await AccountBalance.aggregate([
        { $match: { clinic: clinicId, account: acc._id } },
        { $group: { _id: null, debit: { $sum: '$debit' }, credit: { $sum: '$credit' } } },
      ]);
      return { acc, balance: round2((agg[0]?.debit || 0) - (agg[0]?.credit || 0)) };
    }
    async function subledgerBalance(Model) {
      const docs = await Model.find({ clinic: req.clinicId, status: { $in: ['ABIERTO', 'PARCIAL'] } }).select('balance').lean();
      return round2(docs.reduce((s, d) => s + Number(d.balance || 0), 0));
    }

    // Las comprobaciones no dependen unas de otras: se leen todas a la vez.
    const localClosed = { clinic: req.clinicId, status: 'CONCILIADO', source: { $ne: 'CONTIFICO' } };
    const [
      totalsAgg, unbalanced, cxc, obligations, arDocs, cxp, apSub,
      salesNoEntry, purchasesNoEntry, legacyReconciliations, unbalancedReconciliations,
    ] = await Promise.all([
      JournalEntry.aggregate([
        { $match: { clinic: clinicId, status: 'CONTABILIZADO' } },
        { $group: { _id: null, debit: { $sum: '$totalDebit' }, credit: { $sum: '$totalCredit' } } },
      ]),
      JournalEntry.aggregate([
        { $match: { clinic: clinicId, status: 'CONTABILIZADO' } },
        { $project: { number: 1, diff: { $abs: { $subtract: ['$totalDebit', '$totalCredit'] } } } },
        { $match: { diff: { $gt: 0.01 } } },
        { $limit: 50 },
      ]),
      ledgerBalanceFor('clientes'),
      resolveReceivableEconomicObligations({ clinicId: req.clinicId }),
      Receivable.find({ clinic: req.clinicId, status: { $in: ['ABIERTO', 'PARCIAL'] } }).select('_id balance').lean(),
      ledgerBalanceFor('proveedores'),
      subledgerBalance(Payable),
      Sale.countDocuments({ clinic: req.clinicId, status: 'completada', journalEntry: null }),
      PurchaseInvoice.countDocuments({ clinic: req.clinicId, status: { $in: ['REGISTRADA', 'PAGADA'] }, journalEntry: null }),
      Reconciliation.countDocuments({ ...localClosed, adjustedDifference: null }),
      Reconciliation.countDocuments({ ...localClosed,
        $or: [{ adjustedDifference: { $gt: 0.01 } }, { adjustedDifference: { $lt: -0.01 } }] }),
    ]);

    // 1. Partida doble global
    const gDebit = round2(totalsAgg[0]?.debit || 0);
    const gCredit = round2(totalsAgg[0]?.credit || 0);
    const globalBalanced = Math.abs(gDebit - gCredit) <= 0.01;
    if (!globalBalanced) {
      findings.push({ level: 'error', code: 'GLOBAL_UNBALANCED', message: `Mayor descuadrado: débitos ${gDebit} vs créditos ${gCredit}` });
    }

    // 2. Asientos individuales descuadrados
    if (unbalanced.length) {
      findings.push({ level: 'error', code: 'ENTRY_UNBALANCED', message: `${unbalanced.length} asiento(s) descuadrado(s)`, sample: unbalanced.map((e) => e.number) });
    }

    // 3. Subledger vs cuenta de control del mayor
    const paired = new Set();
    let arAmount = 0;
    for (const doc of arDocs) {
      const linked = obligations.byReceivable.get(String(doc._id));
      if (!linked) { arAmount += Number(doc.balance || 0); continue; }
      if (paired.has(linked.obligation.key)) continue;
      paired.add(linked.obligation.key);
      arAmount += linked.obligation.balance;
    }
    const arSub = round2(arAmount);
    if (obligations.duplicadas.length) {
      findings.push({ level: 'warn', code: 'AR_DUPLICATE_DOCUMENTS',
        message: `${obligations.duplicadas.length} par(es) venta/factura comparten una obligación; se contaron una sola vez` });
    }
    if (obligations.ambiguas.length) {
      findings.push({ level: 'error', code: 'AR_AMBIGUOUS',
        message: `${obligations.ambiguas.length} obligación(es) tienen cobros divergentes y requieren revisión` });
    }
    const cxcDiff = round2(cxc.balance - arSub);
    if (Math.abs(cxcDiff) > 0.01) {
      findings.push({ level: 'warn', code: 'AR_MISMATCH', message: `CxC mayor (${cxc.balance}) ≠ subledger Receivables (${arSub}); diferencia ${cxcDiff}` });
    }

    // Proveedores es de naturaleza crédito: el saldo del mayor es negativo (credit>debit).
    const cxpLedger = round2(-cxp.balance);
    const cxpDiff = round2(cxpLedger - apSub);
    if (Math.abs(cxpDiff) > 0.01) {
      findings.push({ level: 'warn', code: 'AP_MISMATCH', message: `CxP mayor (${cxpLedger}) ≠ subledger Payables (${apSub}); diferencia ${cxpDiff}` });
    }

    // 4. Documentos con saldo pero sin asiento
    if (salesNoEntry > 0) {
      findings.push({ level: 'warn', code: 'SALE_NO_ENTRY', message: `${salesNoEntry} venta(s) completada(s) sin asiento contable` });
    }
    if (purchasesNoEntry > 0) {
      findings.push({ level: 'warn', code: 'PURCHASE_NO_ENTRY', message: `${purchasesNoEntry} compra(s) sin asiento contable` });
    }

    // Las hojas locales cerradas antes del saldo ajustado conservan sus cifras originales.
    // Se identifican para revisión documental; nunca se reabren ni se corrigen por suma.
    if (legacyReconciliations) findings.push({ level: 'warn', code: 'RECONCILIATION_LEGACY_UNVERIFIED',
      message: `${legacyReconciliations} conciliación(es) local(es) cerrada(s) antes del cálculo de partidas en tránsito; revisar contra el extracto` });
    if (unbalancedReconciliations) findings.push({ level: 'error', code: 'RECONCILIATION_UNBALANCED',
      message: `${unbalancedReconciliations} conciliación(es) cerrada(s) con diferencia ajustada; revisar el extracto y sus movimientos` });

    res.json({
      ok: findings.filter((f) => f.level === 'error').length === 0,
      checkedAt: new Date(),
      summary: {
        globalDebit: gDebit,
        globalCredit: gCredit,
        cxcLedger: cxc.balance,
        cxcSubledger: arSub,
        cxpLedger,
        cxpSubledger: apSub,
        legacyReconciliations,
        unbalancedReconciliations,
      },
      findings,
      warningCount: findings.filter((f) => f.level === 'warn').length,
      errorCount: findings.filter((f) => f.level === 'error').length,
    });
  } catch (e) {
    res.status(500).json({ message: 'Error en chequeo de salud contable', error: e.message });
  }
};
