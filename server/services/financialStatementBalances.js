'use strict';

const mongoose = require('mongoose');
const JournalEntry = require('../models/JournalEntry');
const ChartOfAccount = require('../models/ChartOfAccount');
const Clinic = require('../models/Clinic');

const oid = (value) => value instanceof mongoose.Types.ObjectId ? value : new mongoose.Types.ObjectId(String(value));
const centerFilter = (value) => value?.$in ? { $in: value.$in.map(oid) } : oid(value);
const round2 = (value) => +value.toFixed(2) || 0;

// El mayor conserva la naturaleza de cada cuenta. En los estados financieros,
// una cuenta compensatoria resta de su grupo (descuentos, depreciación, etc.).
function statementBalance(account, debit, credit) {
  const debitGroup = ['ACTIVO', 'COSTO', 'GASTO'].includes(account.type);
  return debitGroup ? debit - credit : credit - debit;
}

function boundary(value, end = false) {
  if (!value) return null;
  if (value instanceof Date) return value;
  return new Date(`${value}T${end ? '23:59:59.999' : '00:00:00.000'}-05:00`);
}

async function scopeForRequest(req, { consolidate = false } = {}) {
  let clinicIds = req.companyClinicIds;
  if (!clinicIds?.length && consolidate) {
    const active = await Clinic.findById(req.userClinicId || req.clinicId).select('company').lean();
    if (active?.company) {
      clinicIds = (await Clinic.find({ company: active.company }).select('_id').lean()).map((c) => c._id);
    } else {
      clinicIds = req.user?.isSuperAdmin
        ? (await Clinic.find({ active: true }).select('_id').lean()).map((c) => c._id)
        : (req.user?.clinics || []).map((c) => c.clinic).filter(Boolean);
    }
  }
  return {
    clinicIds,
    costCenter: consolidate || req.companyClinicIds?.length ? null : req.costCenterScope,
    branchClinicId: req.userClinicId,
  };
}

async function getStatementBalances(clinicId, { startDate, endDate, clinicIds,
  costCenter = null, branchClinicId = null, bucket = null } = {}) {
  const ids = [...new Map((clinicIds?.length ? clinicIds : [clinicId]).map((id) => [String(id), oid(id)])).values()];
  const branch = branchClinicId && String(branchClinicId) !== String(clinicId) ? oid(branchClinicId) : null;
  if (branch && !ids.some((id) => String(id) === String(branch))) ids.push(branch);
  const match = { clinic: { $in: ids }, status: 'CONTABILIZADO' };
  if (startDate || endDate) {
    match.date = {};
    if (startDate) match.date.$gte = boundary(startDate);
    if (endDate) match.date.$lte = boundary(endDate, true);
  }
  const center = costCenter ? centerFilter(costCenter) : null;
  const lineScope = center ? (branch
    ? { $or: [{ clinic: oid(clinicId), 'lines.costCenter': center }, { clinic: branch }] }
    : { 'lines.costCenter': center }) : null;
  const [sums, accounts] = await Promise.all([
    JournalEntry.aggregate([
      { $match: match }, { $unwind: '$lines' },
      ...(lineScope ? [{ $match: lineScope }] : []),
      { $group: { _id: bucket ? { account: '$lines.account', bucket } : '$lines.account',
        debit: { $sum: '$lines.debit' }, credit: { $sum: '$lines.credit' } } },
    ]),
    ChartOfAccount.find({ clinic: { $in: ids } }).lean(),
  ]);
  const byCode = new Map();
  const accountToCode = new Map();
  for (const account of accounts) {
    accountToCode.set(String(account._id), String(account.code));
    if (!byCode.has(String(account.code)) || String(account.clinic) === String(clinicId)) {
      byCode.set(String(account.code), { ...account, debit: 0, credit: 0, balance: 0, byColumn: {} });
    }
  }
  const usados = new Set();
  for (const row of sums) {
    const account = byCode.get(accountToCode.get(String(bucket ? row._id.account : row._id)));
    if (!account) continue;
    account.debit += row.debit;
    account.credit += row.credit;
    account.balance = statementBalance(account, account.debit, account.credit);
    if (bucket) {
      const key = String(row._id.bucket ?? '__sin_centro__');
      usados.add(key);
      account.byColumn[key] = round2((account.byColumn[key] || 0) + statementBalance(account, row.debit, row.credit));
    }
  }
  const list = [...byCode.values()];
  list.usados = usados;
  return list;
}

module.exports = { statementBalance, boundary, scopeForRequest, getStatementBalances };
