const Sale = require('../models/Sale');
const Payment = require('../models/Payment');
const PatientCredit = require('../models/PatientCredit');
const sid = (v) => String(v?._id || v || '');
const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const METHODS = { EFECTIVO: 'efectivo', TARJETA: 'tarjeta', TRANSFERENCIA: 'transferencia', DEPOSITO: 'transferencia' };

function summarizeCredits(rows) {
  const unique = [...new Map(rows.map((row) => [sid(row._id), row])).values()];
  const byMethod = {};
  for (const row of unique) byMethod[row.method] = r2((byMethod[row.method] || 0) + row.amount);
  return { total: r2(unique.reduce((n, row) => n + row.amount, 0)), count: unique.length, byMethod, rows: unique };
}

async function cashSessionPatientCredits({ clinics, start, end, point, owner, session = null }) {
  const sales = await Sale.find({ clinic: { $in: clinics }, status: 'completada', createdAt: { $gte: start, $lte: end },
      ...(point ? { puntoEmision: point } : {}) })
      .select('paymentMethod payments saleNumber createdAt createdBy').populate('createdBy', 'name').session(session).lean();
  const payments = await Payment.find({ clinic: { $in: clinics }, type: 'COBRO', status: 'REGISTRADO',
      date: { $gte: start, $lte: end }, advanceAmount: { $gt: 0 }, ...(owner ? { createdBy: owner } : {}) })
      .select('method number date createdBy').populate('createdBy', 'name').session(session).lean();
  const saleById = new Map(sales.map((s) => [sid(s), s]));
  const paymentById = new Map(payments.map((p) => [sid(p), p]));
  const movements = await PatientCredit.find({ clinic: { $in: clinics }, type: 'ANTICIPO', amount: { $gt: 0 }, creditNote: null,
    $or: [{ sale: { $in: sales.map((s) => s._id) } }, { payment: { $in: payments.map((p) => p._id) } }] })
    .populate('patient', 'firstName lastName cedula').session(session).lean();
  return summarizeCredits(movements.map((m) => {
    const sale = saleById.get(sid(m.sale));
    const payment = paymentById.get(sid(m.payment));
    const methods = sale ? [...new Set((sale.payments?.length ? sale.payments : [{ method: sale.paymentMethod }])
      .map((p) => p.method).filter((method) => !['anticipo', 'credito'].includes(method)))] : [METHODS[payment?.method] || 'otro'];
    return {
      _id: sid(m), patientId: sid(m.patient), patient: m.patient ? `${m.patient.firstName || ''} ${m.patient.lastName || ''}`.trim() : 'Paciente',
      identification: m.patient?.cedula || '', amount: r2(m.amount), date: sale?.createdAt || payment?.date,
      method: methods.length === 1 ? methods[0] : 'mixto', methods,
      cashier: sale?.createdBy?.name || payment?.createdBy?.name || '',
      reference: sale?.saleNumber || payment?.number || '',
    };
  }));
}

module.exports = { cashSessionPatientCredits, summarizeCredits };
