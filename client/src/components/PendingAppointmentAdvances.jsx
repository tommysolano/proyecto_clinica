import { Link } from 'react-router-dom';

export default function PendingAppointmentAdvances({ items = [], patientId }) {
  if (!items.length) return null;
  return <div className="mb-3 rounded-xl border border-amber-200 bg-amber-50 p-3 space-y-3">
    <h3 className="font-semibold text-sm text-amber-900">Pagos adelantados pendientes de verificar</h3>
    <p className="text-xs text-amber-900">Revisa el chat y el comprobante, verifica la recepción del dinero y confirma el saldo desde esa pestaña. Estos importes todavía no están disponibles para cobrar.</p>
    {items.map((a) => <div key={a._id} className="border-t border-amber-200 pt-2 space-y-2 text-xs">
      <p><b>${Number(a.advanceAmount).toFixed(2)}</b> · {a.serviceName} · Pago registrado: {new Date(a.advanceReportedAt || a.createdAt).toLocaleString('es-EC', { timeZone: 'America/Guayaquil' })}</p>
      <Link to={`/chats/payment-review/${patientId}/${a._id}`} target="_blank" rel="noopener noreferrer" className="inline-block rounded-lg bg-sky-700 text-white px-3 py-2 font-semibold">Revisar chat y confirmar saldo</Link>
    </div>)}
  </div>;
}
