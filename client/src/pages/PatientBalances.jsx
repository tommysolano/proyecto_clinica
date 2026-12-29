import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import api from '../api/axios';
import { useAuth } from '../context/AuthContext';
import PatientItemFulfillmentModal from '../components/PatientItemFulfillmentModal';
import ApplicationChargesPanel from '../components/ApplicationChargesPanel';
import toast from 'react-hot-toast';
import { fmtDate } from '../utils/date';

const tabs = [['money', 'Saldos a favor'], ['items', 'Productos precancelados'], ['services', 'Servicios prepagados']];
const date = (value) => fmtDate(value) || '—';
const qty = (value) => Number(value || 0).toLocaleString('es-EC', { maximumFractionDigits: 4 });

export default function PatientBalances() {
  const { activeClinic, role, user } = useAuth();
  const [type, setType] = useState('items');
  const [search, setSearch] = useState('');
  const [clinic, setClinic] = useState('');
  const [status, setStatus] = useState('pending');
  const [minAge, setMinAge] = useState('');
  const [page, setPage] = useState(1);
  const [data, setData] = useState(null);
  const [clinics, setClinics] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [revision, setRevision] = useState(0);
  const [operation, setOperation] = useState(null);
  const [detail, setDetail] = useState(null);
  const [exporting, setExporting] = useState(false);
  const params = { type, search, clinic: type === 'money' ? '' : clinic, status, minAge, page };
  useEffect(() => {
    const controller = new AbortController();
    setLoading(true); setError(''); setData(null);
    const timer = setTimeout(() => api.get('/patients/balances', {
      params: { type, search, clinic: type === 'money' ? '' : clinic, status, minAge, page }, signal: controller.signal,
    }).then((r) => { if (!controller.signal.aborted) { setData(r.data); setClinics(r.data.clinics); } })
      .catch((e) => { if (!controller.signal.aborted) setError(e.response?.data?.message || 'No se pudieron cargar los pendientes.'); })
      .finally(() => { if (!controller.signal.aborted) setLoading(false); }), 250);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [type, search, clinic, status, minAge, page, revision, activeClinic?._id, role, user?._id]);
  const filter = (setter) => (e) => { setter(e.target.value); setPage(1); setDetail(null); };
  const exportRows = async () => {
    setExporting(true);
    try {
      const { data: file } = await api.get('/patients/balances', { params: { ...params, format: 'xlsx' }, responseType: 'blob' });
      const url = URL.createObjectURL(file); const a = document.createElement('a'); a.href = url; a.download = `saldos-${type}.xlsx`; a.click(); URL.revokeObjectURL(url);
    } catch { toast.error('No se pudo exportar el listado.'); } finally { setExporting(false); }
  };
  return <div className="space-y-5">
    <div className="flex flex-wrap justify-between gap-3"><div><h1 className="text-2xl font-bold">Saldos y pendientes de pacientes</h1><p className="text-sm text-slate-600">Consulta de toda la empresa. Los productos precancelados no apartan ni bloquean existencias para otras ventas.</p></div><button className="btn-secondary" disabled={loading || exporting || !!error} onClick={exportRows}>{exporting ? 'Exportando…' : 'Exportar Excel'}</button></div>
    <div role="tablist" aria-label="Tipo de saldo" className="flex flex-wrap gap-2">{tabs.map(([key, label]) => <button key={key} role="tab" aria-selected={type === key} className={type === key ? 'btn-primary' : 'btn-secondary'} onClick={() => { setType(key); setPage(1); setDetail(null); }}>{label}</button>)}</div>
    <div className="flex flex-wrap gap-3">
      <label className="text-sm">Buscar<input className="input block" value={search} placeholder="Paciente, identificación, producto o venta" onChange={filter(setSearch)} /></label>
      {type !== 'money' && <label className="text-sm">Sucursal de origen<select className="input block" value={clinic} onChange={filter(setClinic)}><option value="">Toda la empresa</option>{clinics.map((c) => <option key={c._id} value={c._id}>{c.name}</option>)}</select></label>}
      {type !== 'money' && <label className="text-sm">Estado<select className="input block" value={status} onChange={filter(setStatus)}><option value="pending">Con pendientes</option><option value="all">Incluye completados</option></select></label>}
      <label className="text-sm">Antigüedad<select className="input block" value={minAge} onChange={filter(setMinAge)}><option value="">Cualquiera</option><option value="30">30 días o más</option><option value="90">90 días o más</option><option value="180">180 días o más</option></select></label>
      <button className="btn-secondary self-end" onClick={() => setRevision((n) => n + 1)}>Actualizar</button>
    </div>
    {loading ? <p role="status">Cargando saldos y pendientes…</p> : error ? <p role="alert" className="text-red-700">{error} <button onClick={() => setRevision((n) => n + 1)}>Reintentar</button></p> : <>
      <p className="font-semibold">{data?.total || 0} registros · {type === 'money' ? `$${Number(data?.totalRemaining || 0).toFixed(2)} disponibles` : `${qty(data?.totalRemaining)} ${type === 'services' ? 'sesiones libres' : 'unidades pendientes'}`}</p>
      {type === 'money' && <p className="text-sm text-slate-600">El saldo monetario es de toda la empresa. Las fechas muestran el último movimiento; no limitan el dinero disponible.</p>}
      <div className="overflow-x-auto rounded-xl border border-slate-200"><table className="w-full text-left text-sm"><thead className="bg-slate-50"><tr>{['Paciente', type === 'money' ? 'Saldo disponible' : 'Producto / Servicio', 'Origen', 'Fecha', ...(type === 'money' ? [] : ['Pendiente']), 'Acciones'].map((h) => <th key={h} className="p-3">{h}</th>)}</tr></thead><tbody>
        {(data?.rows || []).map((r) => <tr key={r._id} className="border-t border-slate-100"><td className="p-3"><span className="font-medium">{r.patientName}</span>{r.cedula && <small className="block text-slate-500">{r.cedula}</small>}</td><td className="p-3">{type === 'money' ? <>${r.remaining.toFixed(2)}{r.creditNotes > 0.005 && <small className="block text-violet-800">${r.creditNotes.toFixed(2)} en notas de crédito</small>}</> : <>{r.productName}<small className="block text-slate-500">{r.productCode}</small></>}</td>
          <td className="p-3">{type === 'money' ? 'Toda la empresa' : <>{r.clinicName}<Link className="block text-sky-700 underline" to={`/sales?doc=${r.sale}`}>{r.saleNumber}</Link>{r.saleBalance > 0 && <span className="text-amber-800">Venta con ${r.saleBalance.toFixed(2)} por cobrar</span>}</>}</td><td className="p-3">{date(r.date)}</td>
          {type !== 'money' && <td className="p-3"><strong>{qty(r.remaining)}</strong><small className="block text-slate-500">{type === 'services' ? `${r.used} utilizadas · ${r.scheduled} agendadas` : `${qty(r.quantity)} compradas \u00b7 ${qty(Math.max(0, r.used - r.delivered - r.transferred))} aplicadas \u00b7 ${qty(r.delivered)} entregadas · ${qty(r.transferred)} cedidas`}</small></td>}
          <td className="p-3"><div className="flex flex-wrap gap-2"><button className="text-sky-700 underline" onClick={() => setDetail(detail?._id === r._id ? null : r)}>Historial</button>{(user?.isSuperAdmin || ['admin', 'administrador', 'cajero'].includes(role)) && <Link className="text-sky-700 underline" to={`/patients/${r.patient}`}>Ficha</Link>}
            {type === 'items' && r.remaining > 0 && r.reservadoPara && <span className="text-xs text-sky-800">Sesiones de {r.reservadoPara}</span>}{type === 'items' && r.remaining > 0 && data.canFulfill && !r.reservadoPara && <button className="btn-secondary" onClick={() => setOperation({ item: r })}>Entregar</button>}
          </div></td></tr>)}
        {!data?.rows?.length && <tr><td colSpan={type === 'money' ? 5 : 6} className="p-8 text-center text-slate-500">No hay registros con estos filtros.</td></tr>}
      </tbody></table></div>
      <div className="flex items-center justify-end gap-3"><button className="btn-secondary" disabled={page === 1} onClick={() => setPage((n) => n - 1)}>Anterior</button><span>Página {page} de {Math.max(1, Math.ceil((data?.total || 0) / (data?.limit || 30)))}</span><button className="btn-secondary" disabled={page * (data?.limit || 30) >= (data?.total || 0)} onClick={() => setPage((n) => n + 1)}>Siguiente</button></div>
    </>}
    {detail && <section className="rounded-xl border bg-white p-4"><div className="flex justify-between"><h2 className="font-semibold">Historial · {detail.patientName} · {detail.productName || 'Saldo a favor'}</h2><button onClick={() => setDetail(null)}>Cerrar</button></div>{detail.saleNumber && <p>Venta de origen: <Link className="text-sky-700 underline" to={`/sales?doc=${detail.sale}`}>{detail.saleNumber}</Link>. Las anulaciones o devoluciones se revisan desde el documento de origen.</p>}<ul className="mt-3 space-y-2">{detail.uses.map((u, i) => <li key={i}>{date(u.at)} · {u.quantity !== undefined && `${qty(u.quantity)} · `}{u.detail || u.action || 'Uso'}{u.voidedAt && ' (corregido)'}{u.byName && ` · ${u.byName}`}</li>)}</ul>{!detail.uses.length && <p className="text-slate-500">Sin entregas ni aplicaciones registradas.</p>}</section>}
    <ApplicationChargesPanel />
    <PatientItemFulfillmentModal item={operation?.item} onClose={() => setOperation(null)} onDone={() => { setOperation(null); setDetail(null); setRevision((n) => n + 1); }} />
  </div>;
}
