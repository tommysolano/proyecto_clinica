export function mergeCommissionPage(previous, next) {
  const append = next.pagination?.page > 1;
  const doctors = new Map((append ? previous?.doctors || [] : []).map((d) => [d.doctorId, d]));
  for (const d of next.doctors || []) doctors.set(d.doctorId, d);
  const appointments = new Map((append ? previous?.appointmentsTotals || [] : []).map((a) => [a.id, a]));
  for (const a of next.appointmentsTotals || []) appointments.set(a.id, a);
  const rows = [...doctors.values()].sort((a, b) => b.total - a.total || b.commissionTotal - a.commissionTotal);
  const byStatus = Object.fromEntries((next.statuses || []).map((status) => [status, 0]));
  for (const a of appointments.values()) byStatus[a.status] = (byStatus[a.status] || 0) + 1;
  const sum = (key) => +rows.reduce((n, d) => n + (Number(d[key]) || 0), 0).toFixed(2);
  return { ...next, doctors: rows, appointmentsTotals: [...appointments.values()], totals: {
    total: appointments.size, byStatus,
    generated: +[...appointments.values()].reduce((n, a) => n + (Number(a.generated) || 0), 0).toFixed(2),
    commissions: sum('commissionTotalWithAdjustments'), paid: sum('paidTotal'), pending: sum('pendingTotal'),
  } };
}
