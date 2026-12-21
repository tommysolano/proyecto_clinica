import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import api from '../api/axios';
import DateInput from '../components/DateInput';
import { fmtDate } from './accounting/_utils';

const money = (n) => Number(n || 0).toLocaleString('es-EC', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const STATUS = { asistida: 'Asistió', completada: 'Completada', pendiente: 'Pendiente', confirmada: 'Confirmada', no_asistio: 'No asistió', cancelada: 'Cancelada' };
const METHOD = { efectivo: 'Efectivo', transferencia: 'Transferencia', tarjeta_credito: 'Tarjeta de crédito', tarjeta_debito: 'Tarjeta de débito' };
const INITIAL = { from: '', to: '', dateBy: 'cita', attendance: '', agent: '', type: 'abono' };

export default function CallCenterAdvances() {
  const [filters, setFilters] = useState(INITIAL);
  const [page, setPage] = useState(1);
  const [agents, setAgents] = useState([]);
  const [response, setResponse] = useState({ key: '', data: null, error: '' });
  const [revision, setRevision] = useState(0);
  const key = JSON.stringify([filters, page, revision]);
  const loading = response.key !== key;
  const result = loading ? null : response.data;
  const error = loading ? '' : response.error;
  useEffect(() => { api.get('/call-center/agents').then((r) => setAgents(r.data || [])).catch(() => {}); }, []);
  useEffect(() => {
    const controller = new AbortController();
    api.get('/call-center/appointment-advances', { params: { ...filters, page }, signal: controller.signal })
      .then((r) => { if (!controller.signal.aborted) setResponse({ key, data: r.data, error: '' }); })
      .catch((e) => { if (!controller.signal.aborted) setResponse({ key, data: null, error: e.response?.data?.message || 'No se pudieron cargar los abonos.' }); });
    return () => controller.abort();
  }, [filters, page, key]);
  const change = (key, value) => { setFilters((old) => ({ ...old, [key]: value })); setPage(1); };
  const field = 'rounded-lg border border-slate-200 bg-white p-2 text-sm';
  return <div className="space-y-4 p-4 md:p-6">
    <div className="flex flex-wrap items-center justify-between gap-3"><div><h1 className="text-xl font-bold text-slate-800">Abonos de citas · CRM</h1><p className="text-sm text-slate-500">Abonos declarados desde call center o chats y estado actual de la cita. Son datos de agenda; este reporte no registra saldo a favor ni entradas de caja.</p></div><Link to="/chats" className="text-sm text-emerald-700">Volver al CRM</Link></div>
    <div className="flex flex-wrap items-end gap-3 rounded-xl bg-white p-4">
      <label className="text-xs text-slate-500">Filtrar por<select className={`${field} block`} value={filters.dateBy} onChange={(e) => change('dateBy', e.target.value)}><option value="cita">Fecha de la cita</option><option value="abono">Fecha de registro del abono</option></select></label>
      <label className="text-xs text-slate-500">Desde<DateInput className={`${field} block`} value={filters.from} onChange={(e) => change('from', e.target.value)} /></label>
      <label className="text-xs text-slate-500">Hasta<DateInput className={`${field} block`} value={filters.to} onChange={(e) => change('to', e.target.value)} /></label>
      <select aria-label="Asistencia" className={field} value={filters.attendance} onChange={(e) => change('attendance', e.target.value)}><option value="">Todos los estados</option><option value="asistio">Asistió / completada</option><option value="no_asistio">No asistió</option><option value="pendiente">Pendiente / confirmada</option><option value="cancelada">Cancelada</option></select>
      <select aria-label="Agente del abono" className={field} value={filters.agent} onChange={(e) => change('agent', e.target.value)}><option value="">Todos los agentes</option>{agents.map((agent) => <option key={agent._id} value={agent._id}>{agent.name}</option>)}</select>
      <select aria-label="Tipo de adelanto" className={field} value={filters.type} onChange={(e) => change('type', e.target.value)}><option value="abono">Solo abonos</option><option value="total">Pago total adelantado</option><option value="prepagado">Prepagado</option><option value="todos">Todos los adelantos</option></select>
      <button type="button" className={field} onClick={() => { setFilters(INITIAL); setPage(1); }}>Limpiar filtros</button><button type="button" className={field} onClick={() => setRevision((r) => r + 1)}>Actualizar</button>
    </div>
    {error && <p role="alert" className="text-sm text-rose-700">{error}</p>}
    {loading ? <p className="text-sm text-slate-500">Consultando abonos…</p> : result && <>
      <div className="grid grid-cols-2 gap-3 md:grid-cols-6">{[['Citas con adelanto', result.total], ['Importe declarado', `$${money(result.summary.amount)}`], ['Asistieron', result.summary.attended], ['Pendientes', result.summary.pending], ['No asistieron', result.summary.missed], ['Canceladas', result.summary.cancelled]].map(([label, value]) => <div key={label} className="rounded-xl bg-white p-3"><p className="text-xs text-slate-500">{label}</p><b className="text-lg text-slate-800">{value}</b></div>)}</div>
      <div className="overflow-x-auto rounded-xl bg-white"><table className="w-full text-left text-sm"><thead className="bg-slate-50 text-xs text-slate-500"><tr>{['Paciente', 'Registró abono', 'Servicio / sucursal', 'Cita', 'Asistencia', 'Abono registrado', 'Forma de pago', 'Chat'].map((label) => <th key={label} className="p-3">{label}</th>)}</tr></thead><tbody>{result.rows.map((row) => <tr key={row._id} className="border-t border-slate-100">
        <td className="p-3">{row.patient ? `${row.patient.firstName || ''} ${row.patient.lastName || ''}`.trim() : 'Paciente no disponible'}<div className="text-xs text-slate-500">{row.patient?.cedula} {row.patient?.phone}</div></td>
        <td className="p-3">{row.advanceReportedBy?.name || row.createdBy?.name || 'Sin registrar'}</td><td className="p-3">{row.serviceName || row.serviceItem?.name || 'Sin servicio'}<div className="text-xs text-slate-500">{row.clinic?.nombreComercial || row.clinic?.name}</div></td>
        <td className="whitespace-nowrap p-3">{fmtDate(row.date)} · {row.startTime}</td><td className="p-3">{STATUS[row.status] || row.status}</td><td className="p-3 font-mono">${money(row.advanceAmount)}<div className="text-xs text-slate-500">{fmtDate(row.advanceReportedAt || row.createdAt)}</div></td><td className="p-3">{METHOD[row.advanceMethod] || 'Sin registrar'}</td><td className="p-3">{row.conversation ? <Link className="text-emerald-700 underline" to={`/chats?chat=${row.conversation}`}>Ver chat</Link> : '—'}</td>
      </tr>)}{!result.rows.length && <tr><td colSpan={8} className="p-5 text-center text-slate-500">Sin abonos para estos filtros.</td></tr>}</tbody></table></div>
      <div className="flex items-center justify-end gap-3 text-sm"><button className={field} disabled={page <= 1} onClick={() => setPage((p) => p - 1)}>Anterior</button><span>{page} / {Math.max(1, result.pages)}</span><button className={field} disabled={page >= result.pages} onClick={() => setPage((p) => p + 1)}>Siguiente</button></div>
    </>}
  </div>;
}
