const mongoose = require('mongoose');
const Sale = require('../models/Sale');
const CashClosing = require('../models/CashClosing');
const JournalEntry = require('../models/JournalEntry');
const CreditCard = require('../models/CreditCard');
const BankAccount = require('../models/BankAccount');
const BankTransaction = require('../models/BankTransaction');
const ChartOfAccount = require('../models/ChartOfAccount');
const { createEntry, reverseEntry, runInTransaction, assertPeriodOpen } = require('../utils/accounting');
const { getAccount } = require('../utils/accountMap');
const { cuentaEnSucursal } = require('../utils/planEmpresa');
const { bancoDeEmpresa, sedesEmpresa } = require('../utils/bancosEmpresa');
const { fingerprint } = require('../utils/idempotency');
const { paymentCorrectionHelpers: helpers } = require('./cashClosingController');

const fail = (message, status = 400) => { throw Object.assign(new Error(message), { status }); };
const money = (value) => +Number(value || 0).toFixed(2);
const immediate = ['efectivo', 'tarjeta', 'transferencia'];
const MAX_COBROS = 20;
const campos = ['method', 'bankAccount', 'reference', 'creditCard', 'cardTypeSnapshot', 'cardPos', 'cardLote', 'cardVoucher', 'cardDeferredType', 'cardDeferredMonths'];
const firma = (p) => JSON.stringify([money(p.amount), ...campos.map((key) => String(p[key] || ''))]);
const suma = (list) => money(list.reduce((total, p) => total + Number(p.amount || 0), 0));
const snapshotClosing = (box) => ({ expectedCash: box.expectedCash, countedCash: box.countedCash,
  difference: box.difference, byMethod: box.byMethod.toObject(), journalEntry: box.journalEntry });

async function context(req, session = null) {
  if (!req.user.isSuperAdmin && !['admin', 'administrador', 'contabilidad', 'asistente_contable', 'cajero'].includes(req.role)) fail('No tienes permiso para corregir cobros', 403);
  if (![req.params.id, req.params.saleId].every(mongoose.isValidObjectId)) fail('Caja o venta no encontrada', 404);
  const box = await CashClosing.findOne({ _id: req.params.id, clinic: { $in: await helpers.sucursalesEmpresa(req.clinicId) } }).session(session);
  if (!box) fail('Caja no encontrada', 404);
  if (!req.user.isSuperAdmin && req.role === 'cajero'
    && ![box.openedBy, box.closedBy].some((id) => String(id) === String(req.user._id))) fail('Solo puedes corregir cobros de tus propias cajas', 403);
  if (box.status === 'ANULADO') fail('La caja está anulada', 409);
  const window = helpers.ventanaDeCaja(box);
  const sale = await Sale.findOne({ _id: req.params.saleId, clinic: { $in: await helpers.sucursalesDeLaCaja(box) },
    createdAt: { $gte: window.start, $lte: window.end }, ...(box.puntoEmision ? { puntoEmision: box.puntoEmision } : {}) }).session(session);
  if (!sale) fail('La venta no pertenece a esta caja', 404);
  if (sale.status !== 'completada') fail('Solo se corrigen cobros de ventas completadas', 409);
  if (sale.paymentEvidenceStatus === 'INCOMPLETA' || sale.unverifiedPaymentAmount > 0) fail('Esta venta requiere revisar sus cobros sin verificar antes de corregirlos', 409);
  if (!sale.payments.length) {
    if (!immediate.includes(sale.paymentMethod) || sale.balance > 0 || sale.advanceCreated > 0) fail('Esta venta antigua requiere revisar su desglose de cobros antes de corregirla', 409);
    sale.payments = [{ method: sale.paymentMethod, amount: sale.total, date: sale.createdAt,
      bankAccount: sale.bankAccount, creditCard: sale.creditCard, cardPos: sale.cardPos,
      cardLote: sale.cardLote, cardVoucher: sale.cardVoucher }];
  }
  return { box, sale };
}

exports.options = async (req, res) => {
  try {
    const { box, sale } = await context(req);
    const banks = await BankAccount.find({ clinic: { $in: await sedesEmpresa(sale.clinic) }, active: true }).select('name bank accountNumber').lean();
    const cards = await CreditCard.find({ clinic: sale.clinic, active: true }).select('name brand accountType pos').lean();
    res.json({ saleNumber: sale.saleNumber, payments: sale.payments, revision: sale.paymentRevision || 0,
      history: sale.paymentCorrections, boxStatus: box.status, banks, cards });
  } catch (error) { res.status(error.status || 400).json({ message: error.message }); }
};

async function newPayment(sale, date, body, session) {
  if (!immediate.includes(body.method)) fail('Escoge efectivo, tarjeta o transferencia');
  const next = { method: body.method, amount: money(body.amount), date };
  let account;
  let bank = null;
  if (next.method === 'efectivo') account = await getAccount(sale.clinic, 'caja', { session });
  if (next.method === 'transferencia') {
    if (!mongoose.isValidObjectId(body.bankAccount)) fail('Escoge una cuenta bancaria');
    bank = await bancoDeEmpresa(body.bankAccount, sale.clinic, session);
    if (!bank || !bank.active) fail('La cuenta bancaria no está disponible');
    next.bankAccount = bank._id;
    next.reference = String(body.reference || '').trim().slice(0, 200);
    if (!next.reference) fail('Indica la referencia de la transferencia');
    account = await cuentaEnSucursal(await ChartOfAccount.findById(bank.chartAccount).session(session), sale.clinic, session);
  }
  if (next.method === 'tarjeta') {
    if (!mongoose.isValidObjectId(body.creditCard)) fail('Escoge la tarjeta o adquirente');
    const card = await CreditCard.findOne({ _id: body.creditCard, clinic: sale.clinic, active: true }).session(session);
    if (!card) fail('La tarjeta no está disponible');
    const type = body.cardType || card.accountType;
    if (!['CREDITO', 'DEBITO', 'CORRIENTE'].includes(type)) fail('Tipo de tarjeta inválido');
    const pos = body.cardPos ? card.pos.find((p) => String(p._id) === String(body.cardPos) && p.active) : null;
    if (body.cardPos && !pos) fail('El POS no pertenece a la tarjeta o está inactivo');
    Object.assign(next, { creditCard: card._id, cardTypeSnapshot: type, cardBrandSnapshot: card.brand,
      cardPos: pos?._id || null, cardLote: String(body.cardLote || '').trim().slice(0, 100),
      cardVoucher: String(body.cardVoucher || '').trim().slice(0, 100),
      cardDeferredType: type === 'DEBITO' ? 'CORRIENTE' : (body.cardDeferredType || 'CORRIENTE'), cardDeferredMonths: 0 });
    if (!['CORRIENTE', 'SIN_INTERES', 'CON_INTERES'].includes(next.cardDeferredType)) fail('Tipo de diferido inválido');
    if (next.cardDeferredType !== 'CORRIENTE') {
      next.cardDeferredMonths = Number(body.cardDeferredMonths);
      if (!Number.isInteger(next.cardDeferredMonths) || next.cardDeferredMonths < 1 || next.cardDeferredMonths > 48) fail('Indica los meses de diferido (1 a 48)');
    }
    account = card.chartAccount ? await cuentaEnSucursal(await ChartOfAccount.findById(card.chartAccount).session(session), sale.clinic, session)
      : await getAccount(sale.clinic, 'tarjetasPorLiquidar', { session });
  }
  if (!account) fail('El medio de cobro no tiene una cuenta contable configurada');
  return { next: sale.payments.create(next).toObject(), account, bank };
}

/**
 * Los renglones que pide la corrección. Cada uno es `{ keepIndex }` (el cobro de esa posición queda
 * como está) o un cobro completo con su importe. Las pantallas en caché todavía mandan un solo
 * cobro (`paymentIndex` + método, mismo importe): se traduce al mismo formato.
 */
function renglonesPedidos(sale, body, editables) {
  if (Array.isArray(body.payments)) return body.payments;
  if (!Number.isInteger(body.paymentIndex) || body.paymentIndex < 0 || body.paymentIndex >= sale.payments.length) fail('Escoge el cobro que deseas corregir');
  if (!editables.includes(body.paymentIndex)) fail('Los créditos y anticipos se corrigen desde sus documentos de origen');
  return editables.map((i) => (i === body.paymentIndex ? { ...body, amount: sale.payments[i].amount } : { keepIndex: i }));
}

/** Cuenta contable en la que está HOY cada cobro: la del asiento de venta más las correcciones. */
function cuentasActuales(sale, original) {
  let cuentas = sale.payments.map((p, i) => {
    const linea = original.lines[i];
    return linea && money(linea.debit) === money(p.amount) && !linea.credit ? linea.account : null;
  });
  for (const c of sale.paymentCorrections) {
    if (c.afterPayments) cuentas = c.afterPayments.map((p) => p.account || null);
    else cuentas[c.paymentIndex] = c.afterAccount; // correcciones de un solo cobro (antes del 30-12-2026)
  }
  return cuentas;
}

async function assertUnsettled(sale, antes, despues, session) {
  const efectivo = (list) => suma(list.filter((p) => p.method === 'efectivo'));
  if (efectivo(antes) !== efectivo(despues) && sale.cashDeposit
    && await require('../models/CashDeposit').exists({ _id: sale.cashDeposit, status: 'REGISTRADO' }).session(session)) {
    fail('Anula primero el depósito de efectivo vinculado a esta venta', 409);
  }
  // Las liquidaciones reconocen cada voucher por su POSICIÓN en `payments`: tampoco puede moverse.
  const tarjetas = (list) => list.map((p, i) => (p.method === 'tarjeta' ? `${i}:${firma(p)}` : '')).filter(Boolean).join('|');
  if (tarjetas(antes) !== tarjetas(despues)) {
    const settlement = await require('../models/CardSettlement').exists({ clinic: sale.clinic, status: 'CONTABILIZADO',
      $or: [{ 'sourceSales.sale': sale._id }, ...(sale.cardSettlement ? [{ _id: sale.cardSettlement }] : [])] }).session(session);
    const batch = await require('../models/CreditCardBatch').exists({ clinic: sale.clinic, status: { $ne: 'ANULADO' }, 'vouchers.sale': sale._id }).session(session);
    if (settlement || batch) fail('Anula primero el lote o la liquidación de tarjeta de esta venta', 409);
  }
}

/** El movimiento bancario vigente de cada transferencia que se retira. */
async function movimientosDe(sale, retiradas, session) {
  const referencia = (p) => p.reference || sale.saleNumber;
  const elegidos = [];
  for (const old of retiradas) {
    const iguales = sale.payments.filter((p) => p.method === 'transferencia' && String(p.bankAccount) === String(old.bankAccount)
      && money(p.amount) === money(old.amount) && referencia(p) === referencia(old)).length;
    const matches = await BankTransaction.find({ sourceModel: 'Sale', sourceRef: sale._id, bankAccount: old.bankAccount,
      type: 'COBRO', voided: false, amount: old.amount, reference: referencia(old) }).session(session);
    if (matches.length !== iguales) fail('No se pudo identificar un movimiento bancario único para este cobro', 409);
    const libre = matches.find((m) => !m.reconciled && !m.reconciliation && !elegidos.some((e) => e._id.equals(m._id)));
    if (!libre) fail('Deshaz primero la conciliación bancaria de este cobro', 409);
    elegidos.push(libre);
  }
  return elegidos;
}

exports.correct = async (req, res) => {
  try {
    const result = await runInTransaction(async (session) => {
      const { box, sale } = await context(req, session);
      const body = req.body;
      const operationId = String(body.operationId || '');
      if (!/^[\w-]{12,100}$/.test(operationId)) fail('Identificador de corrección inválido');
      const requestFingerprint = fingerprint(Object.fromEntries(['expectedRevision', 'paymentIndex', 'method', 'bankAccount',
        'reference', 'creditCard', 'cardType', 'cardPos', 'cardLote', 'cardVoucher', 'cardDeferredType', 'cardDeferredMonths', 'reason', 'payments']
        .map((key) => [key, body[key]])));
      const previous = sale.paymentCorrections.find((c) => c.operationId === operationId);
      if (previous) {
        if (previous.requestFingerprint !== requestFingerprint) fail('Esta corrección ya se guardó con otros datos. Vuelve a abrir el cobro para revisarlo', 409);
        return { correction: previous, revision: sale.paymentRevision };
      }
      const reason = String(body.reason || '').trim();
      if (reason.length < 5 || reason.length > 1000) fail('Indica el motivo de la corrección (5 a 1000 caracteres)');
      if (!Number.isInteger(body.expectedRevision) || body.expectedRevision !== (sale.paymentRevision || 0)) fail('El cobro cambió. Vuelve a abrir la corrección para revisar los datos actuales', 409);
      const antes = sale.payments.map((p) => p.toObject());
      const editables = antes.map((p, i) => i).filter((i) => immediate.includes(antes[i].method) && antes[i].amount > 0);
      if (!editables.length) fail('Los créditos y anticipos se corrigen desde sus documentos de origen');
      const pedidos = renglonesPedidos(sale, body, editables);
      if (!pedidos.length || pedidos.length > MAX_COBROS) fail(`Indica entre 1 y ${MAX_COBROS} cobros`);
      const original = sale.journalEntry && await JournalEntry.findOne({ _id: sale.journalEntry, clinic: sale.clinic, status: 'CONTABILIZADO', isReversed: false }).session(session);
      if (!original) fail('No se encontró un asiento de venta vigente para corregir el cobro', 409);
      await assertPeriodOpen(sale.clinic, original.date, { session });
      const cuentas = cuentasActuales(sale, original);
      const conservados = new Set();
      const renglones = [];
      for (const pedido of pedidos) {
        if (!pedido || typeof pedido !== 'object') fail('Los datos del cobro no son válidos');
        const keep = pedido.keepIndex;
        if (keep !== undefined && keep !== null) {
          if (!editables.includes(keep) || conservados.has(keep)) fail('Escoge el cobro que deseas corregir');
          conservados.add(keep);
          renglones.push({ next: antes[keep], account: cuentas[keep], keep: true });
        } else {
          if (!(money(pedido.amount) > 0)) fail('Cada cobro debe tener un importe mayor que cero');
          renglones.push(await newPayment(sale, antes[editables[0]].date || sale.createdAt, pedido, session));
        }
      }
      // El total cobrado no se toca: solo se reparte de otra forma entre los métodos.
      const cobrado = suma(editables.map((i) => antes[i]));
      const repartido = suma(renglones.map((r) => r.next));
      if (repartido !== cobrado) fail(`Los cobros suman $${repartido.toFixed(2)} y deben sumar $${cobrado.toFixed(2)}, que es lo que se cobró`);
      // Un renglón reenviado sin cambios es el mismo cobro: conserva su movimiento bancario.
      for (const r of renglones) {
        if (r.keep) continue;
        const igual = editables.find((i) => !conservados.has(i) && firma(antes[i]) === firma(r.next));
        if (igual === undefined) continue;
        conservados.add(igual);
        Object.assign(r, { next: antes[igual], account: cuentas[igual], bank: null, keep: true });
      }
      const retirados = editables.filter((i) => !conservados.has(i));
      const nuevos = renglones.filter((r) => !r.keep);
      if (!retirados.length && !nuevos.length) fail('El cobro no tiene cambios');
      if (retirados.some((i) => !cuentas[i])) fail('No se pudo identificar la cuenta del cobro original. Solicita una revisión contable', 409);
      // Créditos y anticipos conservan su posición; los cobros van en los demás huecos, en orden.
      const cola = [...renglones];
      const final = [];
      antes.forEach((p, i) => {
        if (!editables.includes(i)) final.push({ next: p, account: cuentas[i] });
        else if (cola.length) final.push(cola.shift());
      });
      final.push(...cola);
      const despues = final.map((r) => r.next);
      await assertUnsettled(sale, antes, despues, session);
      const bancarios = await movimientosDe(sale, retirados.map((i) => antes[i]).filter((p) => p.method === 'transferencia'), session);
      const revision = (sale.paymentRevision || 0) + 1;
      const closingBefore = snapshotClosing(box);
      // Revertir el ajuste anterior permite recalcular el esperado sin su faltante/sobrante.
      if (box.status === 'CERRADO' && box.journalEntry) {
        await reverseEntry({ clinicId: box.clinic, entryId: box.journalEntry, userId: req.user._id,
          reason: `Corrección de cobro ${sale.saleNumber}`, date: box.closedAt || box.date, session });
        box.journalEntry = null;
      }
      // Reclasificación por el NETO de cada cuenta: lo que entra a una sale de las otras.
      const neto = new Map();
      const mover = (account, value) => neto.set(String(account), money((neto.get(String(account)) || 0) + value));
      nuevos.forEach((r) => mover(r.account._id, r.next.amount));
      retirados.forEach((i) => mover(cuentas[i], -antes[i].amount));
      const lines = [...neto].filter(([, value]) => value).sort((a, b) => b[1] - a[1]).map(([account, value]) => ({
        account, debit: value > 0 ? value : 0, credit: value < 0 ? -value : 0, costCenter: original.costCenter }));
      let entry = null;
      if (lines.length) {
        entry = await createEntry({ clinicId: sale.clinic, date: original.date,
          description: `Corrección de cobro ${sale.saleNumber}: ${reason}`, source: 'VENTA', sourceModel: 'Sale',
          sourceRef: sale._id, sourceAction: `PAYMENT_CORRECTION:${revision}`, userId: req.user._id,
          cashOwner: original.createdBy || box.openedBy, costCenter: original.costCenter, lines, session });
      }
      for (const tx of bancarios) {
        Object.assign(tx, { voided: true, voidedAt: new Date(), voidedBy: req.user._id, voidReason: reason });
        await tx.save({ session });
        await BankAccount.updateOne({ _id: tx.bankAccount }, { $inc: { bookBalance: -tx.amount } }).session(session);
      }
      for (const { next, bank } of nuevos) {
        if (!bank) continue;
        await BankTransaction.create([{ clinic: bank.clinic, bankAccount: bank._id, date: original.date,
          type: 'COBRO', amount: next.amount, direction: 1, description: `Corrección cobro ${sale.saleNumber}`,
          reference: next.reference, sourceModel: 'Sale', sourceRef: sale._id, journalEntry: entry?._id || original._id,
          costCenter: original.costCenter, createdBy: req.user._id }], { session });
      }
      sale.payments = despues;
      sale.paymentRevision = revision;
      const methods = [...new Set(sale.payments.map((p) => p.method))];
      sale.paymentMethod = methods.length === 1 ? methods[0] : 'mixto';
      const firstCard = sale.payments.find((p) => p.method === 'tarjeta');
      const firstBank = sale.payments.find((p) => p.method === 'transferencia');
      for (const key of ['creditCard', 'cardPos', 'cardLote', 'cardVoucher', 'cardDeferredType', 'cardDeferredMonths']) {
        sale[key] = firstCard?.[key] ?? ({ cardDeferredType: 'CORRIENTE', cardDeferredMonths: 0, cardLote: '', cardVoucher: '' }[key] ?? null);
      }
      sale.bankAccount = firstBank?.bankAccount || null;
      await sale.save({ session });
      const window = helpers.ventanaDeCaja(box);
      const summaryBox = box.toObject();
      summaryBox.openedAt = window.start;
      const summary = await helpers.resumenSesion(summaryBox, window.end, session);
      Object.assign(box, { expectedCash: summary.expectedCash, byMethod: summary.byMethod,
        salesCount: summary.salesCount, totalSales: summary.totalSales, patientCredits: summary.patientCredits });
      if (box.status === 'CERRADO') {
        box.difference = money(box.countedCash - box.expectedCash);
        const adjustment = await helpers.postDifferenceEntry(box.clinic, box, req.user._id,
          session, `PAYMENT_CORRECTION:${sale._id}:${revision}`, box.puntoEmision ? box.openedBy : null);
        box.journalEntry = adjustment.entry?._id || null;
      }
      box.paymentRevision = (box.paymentRevision || 0) + 1;
      await box.save({ session }); // serializa también correcciones simultáneas en ventas distintas de la caja
      const correction = { at: new Date(), by: req.user._id, byName: req.user.name || '', reason, operationId, requestFingerprint,
        // before/after (un solo cobro) los sigue leyendo el historial de las pantallas en caché.
        before: antes[retirados[0]], after: nuevos[0].next,
        beforePayments: antes.map((p, i) => ({ ...p, account: cuentas[i] })),
        afterPayments: final.map((r) => ({ ...r.next, account: r.account?._id || r.account || null })),
        journalEntry: entry?._id || null, cashClosing: box._id,
        closingBefore, closingAfter: snapshotClosing(box) };
      sale.paymentCorrections.push(correction);
      await sale.save({ session });
      return { correction, revision };
    });
    res.json({ message: 'Cobro corregido', ...result });
  } catch (error) { res.status(error.status || 400).json({ message: error.message }); }
};
