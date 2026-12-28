import { useEffect, useState } from 'react';
import toast from 'react-hot-toast';
import { HiOutlineDocumentArrowDown } from 'react-icons/hi2';
import api from '../api/axios';

const money = (v) => new Intl.NumberFormat('es-EC', { style: 'currency', currency: 'USD' }).format(Number(v) || 0);
const date = (v) => new Date(v).toLocaleDateString('es-EC', { timeZone: 'America/Guayaquil' });
const plural = (n, uno, varios) => `${n} ${n === 1 ? uno : varios}`;

/**
 * Lo que vendió cada enfermero («Recomendado por») y su comisión. `onDefinir(enfermero, servicio)`
 * abre el editor de la tarifa; `etiqueta(commission)` la escribe como en el resto de la página.
 */
export default function NursingRecommendations({ start, end, clinic, nurses, services, refresh, onDefinir, etiqueta }) {
  const [data, setData] = useState(null);
  const [error, setError] = useState('');
  const [descargando, setDescargando] = useState(false);
  const params = { start, end, clinic, doctor: nurses, service: services };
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

  const descargarPdf = async () => {
    setDescargando(true);
    try {
      const res = await api.get('/commissions/nursing-recommendations.pdf', { params, responseType: 'blob' });
      const url = URL.createObjectURL(new Blob([res.data], { type: 'application/pdf' }));
      const a = document.createElement('a');
      a.href = url;
      a.download = `servicios_recomendados_enfermeria_${start}_${end}.pdf`;
      document.body.appendChild(a); a.click(); a.remove();
      URL.revokeObjectURL(url);
    } catch {
      toast.error('Error al generar el PDF');
    } finally {
      setDescargando(false);
    }
  };

  return <section className="bg-white rounded-xl border border-slate-200 p-4 space-y-3">
    <div className="flex flex-wrap items-center justify-between gap-2">
      <h2 className="font-semibold text-slate-800">Servicios recomendados por enfermería</h2>
      {data?.nurses.length > 0 && (
        <button type="button" onClick={descargarPdf} disabled={descargando}
          className="inline-flex items-center gap-1 border border-slate-200 bg-white text-slate-600 hover:bg-slate-100 hover:text-emerald-700 rounded-full px-2.5 py-1 text-[11px] font-semibold cursor-pointer disabled:opacity-50">
          <HiOutlineDocumentArrowDown className="w-3.5 h-3.5" /> {descargando ? 'Generando…' : 'Descargar PDF'}
        </button>
      )}
    </div>
    <p className="text-xs text-slate-500">Servicios facturados con el enfermero en «Recomendado por», según la fecha de la venta. No incluye ventas anuladas ni productos. Pulsa la comisión de cada servicio para definirla.</p>
    {error ? <p role="alert" className="text-sm text-rose-600">{error}</p> : !data ? <p className="text-sm text-slate-500">Cargando recomendaciones...</p> : <>
      <p className="text-sm text-slate-700">{plural(data.summary.nurses, 'enfermero', 'enfermeros')} · {plural(data.summary.sales, 'venta', 'ventas')} · {plural(data.summary.quantity, 'servicio', 'servicios')} · {money(data.summary.total)} facturado · <strong className="text-emerald-700">{money(data.summary.commission)} de comisión</strong></p>
      {!data.nurses.length && <p className="text-sm text-slate-500">No hay servicios recomendados por enfermería en este filtro.</p>}
      {data.nurses.map((nurse) => <details key={nurse.nurseId} open className="border border-slate-200 rounded-lg">
        <summary className="cursor-pointer p-3 text-sm">
          <strong>{nurse.name}</strong> · {plural(nurse.quantity, 'servicio', 'servicios')} · {plural(nurse.sales, 'venta', 'ventas')} · {money(nurse.total)} facturado · <strong className="text-emerald-700">{money(nurse.commission)} de comisión</strong>
        </summary>
        <div className="flex flex-wrap gap-1.5 px-3 pb-3">
          {nurse.services.map((s) => <span key={s.name} className="inline-flex items-center gap-1.5 bg-white border border-emerald-200 text-slate-700 text-xs pl-2.5 pr-1 py-1 rounded-full">
            {s.name} <span className="bg-emerald-600 text-white text-[10px] font-bold px-1.5 py-0.5 rounded-full">{s.quantity}</span>
            <button type="button" onClick={() => onDefinir(nurse, s)} disabled={!s.serviceId}
              title={s.serviceId ? 'Definir lo que gana por cada uno que vende' : 'Servicio sin vínculo al catálogo de Agenda'}
              className={`border-none rounded-full px-2 py-0.5 text-[10px] font-semibold cursor-pointer disabled:cursor-not-allowed disabled:opacity-50 ${s.commission ? 'bg-sky-100 text-sky-700 hover:bg-sky-200' : 'bg-amber-100 text-amber-800 hover:bg-amber-200'}`}>
              {etiqueta(s.commission)}
            </button>
          </span>)}
        </div>
        <div className="overflow-x-auto px-3 pb-3">
          <table className="w-full text-xs text-left">
            <thead><tr className="border-b"><th className="p-2">Fecha</th><th className="p-2">Venta / factura</th><th className="p-2">Paciente / cliente</th><th className="p-2">Sucursal</th><th className="p-2">Servicio</th><th className="p-2">Cantidad</th><th className="p-2">Valor facturado</th><th className="p-2">Comisión</th><th className="p-2">Pago de la venta</th></tr></thead>
            <tbody>{nurse.lines.map((line, i) => <tr key={`${line.saleId}-${i}`} className="border-b border-slate-100">
              <td className="p-2 whitespace-nowrap">{date(line.date)}</td><td className="p-2"><a className="text-emerald-700 hover:underline" href={`/ventas/${line.saleId}`} target="_blank" rel="noreferrer">{line.number || 'Ver venta'}</a></td>
              <td className="p-2">{line.patient}</td><td className="p-2">{line.clinic}</td><td className="p-2">{line.service}</td><td className="p-2">{line.quantity}</td><td className="p-2 whitespace-nowrap">{money(line.total)}</td><td className="p-2 whitespace-nowrap font-semibold">{line.commission == null ? <span className="font-normal text-slate-400">Sin definir</span> : money(line.commission)}{line.paid && <span className="ml-1 text-teal-700">· pagada</span>}</td><td className="p-2">{line.payment}</td>
            </tr>)}</tbody>
          </table>
        </div>
      </details>)}
    </>}
  </section>;
}
