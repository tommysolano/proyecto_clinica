const money = (n) => Number(n || 0).toLocaleString('es-EC', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const METHOD = { efectivo: 'Efectivo', tarjeta: 'Tarjeta', transferencia: 'Transferencia', mixto: 'Mixto', otro: 'Otro' };

export default function CashSessionPatientCredits({ report }) {
  return <section className="mt-4 rounded-xl border border-sky-200 bg-sky-50/40 p-3">
    <div className="flex flex-wrap items-center justify-between gap-2"><h3 className="text-sm font-semibold text-slate-800">Saldo a favor recibido en este turno</h3><b className="text-sky-800">${money(report?.total)}</b></div>
    <p className="my-2 text-xs text-slate-500">Dinero recibido para saldo a favor de pacientes, separado de lo facturado. Ya está incluido en los cobros; el efectivo ya forma parte del efectivo esperado. No se suma otra vez.</p>
    <div className="flex flex-wrap gap-3 text-xs text-slate-700">{Object.entries(report?.byMethod || {}).map(([method, amount]) => <span key={method}>{METHOD[method] || method}: <b>${money(amount)}</b></span>)}</div>
    {report?.byMethod?.mixto > 0 && <p className="mt-2 text-xs text-slate-500">En pagos mixtos se muestra el excedente total y los medios utilizados; no se presume de cuál medio salió el excedente.</p>}
    {report?.rows?.length ? <div className="mt-2 max-h-64 overflow-auto"><table className="w-full text-xs"><thead className="text-left text-slate-500"><tr><th className="p-2">Paciente</th><th className="p-2">Cajero</th><th className="p-2">Referencia</th><th className="p-2">Forma de pago</th><th className="p-2 text-right">Saldo registrado</th></tr></thead><tbody>{report.rows.map((row) => <tr key={row._id} className="border-t border-sky-100"><td className="p-2">{row.patient}</td><td className="p-2">{row.cashier || '—'}</td><td className="p-2">{row.reference}</td><td className="p-2">{row.methods.map((m) => METHOD[m] || m).join(' + ')}</td><td className="p-2 text-right font-mono">${money(row.amount)}</td></tr>)}</tbody></table></div> : <p className="mt-2 text-xs text-slate-500">Sin saldos a favor recibidos en este turno.</p>}
  </section>;
}
