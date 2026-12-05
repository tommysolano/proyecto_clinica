import { useEffect, useState } from 'react';
import api from '../api/axios';

const money = (v) => new Intl.NumberFormat('es-EC', { style: 'currency', currency: 'USD' }).format(Number(v) || 0);
const date = (v) => new Date(v).toLocaleDateString('es-EC', { timeZone: 'America/Guayaquil' });

export default function NursingRecommendations({ start, end, clinic, nurses, services, refresh }) {
  const [data, setData] = useState(null);
  const [error, setError] = useState('');
  useEffect(() => {
    const controller = new AbortController();
    const timer = setTimeout(() => {
      setData(null);
      setError('');
      api.get('/commissions/nursing-recommendations', { params: { start, end, clinic, doctor: nurses, service: services }, signal: controller.signal })
        .then((r) => { if (!controller.signal.aborted) setData(r.data); })
        .catch((e) => { if (!controller.signal.aborted) setError(e.response?.data?.message || 'No se pudieron cargar las recomendaciones'); });
    }, 250);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [start, end, clinic, nurses, services, refresh]);
  return <section className="bg-white rounded-xl border border-slate-200 p-4 space-y-3">
    <h2 className="font-semibold text-slate-800">Bioresonancias recomendadas por enfermería</h2>
    <p className="text-xs text-slate-500">BIO SCANER COMPUTARIZADO atribuido al enfermero indicado en “Recomendado por” al facturar. Se usa la fecha de venta y la sucursal seleccionada; las ventas anuladas se excluyen. Los estados de las citas no aplican a este listado.</p>
    {error ? <p role="alert" className="text-sm text-rose-600">{error}</p> : !data ? <p className="text-sm text-slate-500">Cargando recomendaciones...</p> : <>
      <p className="text-sm text-slate-700">{data.summary.nurses} enfermeros · {data.summary.sales} ventas · {data.summary.quantity} bioresonancias · <strong>{money(data.summary.total)} facturado</strong></p>
      {!data.nurses.length && <p className="text-sm text-slate-500">No hay bioresonancias recomendadas por enfermería en este filtro.</p>}
      {data.nurses.map((nurse) => <details key={nurse.nurseId} className="border border-slate-200 rounded-lg">
        <summary className="cursor-pointer p-3 text-sm"><strong>{nurse.name}</strong> · {nurse.quantity} bioresonancias · {nurse.sales.length} ventas · {money(nurse.total)} facturado</summary>
        <div className="overflow-x-auto px-3 pb-3">
          <table className="w-full text-xs text-left">
            <thead><tr className="border-b"><th className="p-2">Fecha</th><th className="p-2">Venta / factura</th><th className="p-2">Paciente / cliente</th><th className="p-2">Sucursal</th><th className="p-2">Servicio</th><th className="p-2">Cantidad</th><th className="p-2">Valor facturado</th><th className="p-2">Pago de la venta</th></tr></thead>
            <tbody>{nurse.sales.map((sale) => <tr key={sale.id} className="border-b border-slate-100">
              <td className="p-2 whitespace-nowrap">{date(sale.date)}</td><td className="p-2"><a className="text-emerald-700 hover:underline" href={`/ventas/${sale.id}`} target="_blank" rel="noreferrer">{sale.number || 'Ver venta'}</a></td>
              <td className="p-2">{sale.patient}</td><td className="p-2">{sale.clinic}</td><td className="p-2">{sale.services}</td><td className="p-2">{sale.quantity}</td><td className="p-2 whitespace-nowrap">{money(sale.total)}</td><td className="p-2">{sale.payment}</td>
            </tr>)}</tbody>
          </table>
        </div>
      </details>)}
    </>}
  </section>;
}
