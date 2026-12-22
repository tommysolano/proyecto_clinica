import { useEffect, useState } from 'react';
import { BarChart, Bar, PieChart, Pie, Cell, LineChart, Line, XAxis, YAxis, Tooltip, ResponsiveContainer, CartesianGrid, Legend } from 'recharts';
import api from '../../api/axios';
import toast from 'react-hot-toast';
import DateInput from '../../components/DateInput';
import { fmt } from './_utils';

const methods = { EFECTIVO: 'Efectivo', TARJETA: 'Tarjeta', TRANSFERENCIA: 'Transferencia', CHEQUE: 'Cheque', DEPOSITO: 'Depósito', OTRO: 'Otro' };
const colors = ['#10b981', '#6366f1', '#0ea5e9', '#f59e0b', '#ec4899', '#64748b'];
const origins = { VENTA: 'Venta', COBRO_VENTA: 'Cobro de venta', COBRO: 'Cartera / anticipo', ANTICIPO_CITA: 'Anticipo de cita' };
const attributions = { CAJERO_VENTA: 'Cajero de la venta', CREADOR_VENTA: 'Creador de la venta (sin cajero indicado)', REGISTRADO_POR: 'Persona que registró el cobro' };
const money = (v) => `$${fmt(v)}`;
const card = 'bg-white rounded-2xl border border-slate-200 p-4';
const inputClass = 'block border border-slate-300 rounded-lg px-3 py-2 bg-white';
const ecDate = (value) => new Intl.DateTimeFormat('es-EC', { timeZone: 'America/Guayaquil', day: '2-digit', month: '2-digit', year: 'numeric' }).format(new Date(value));
const today = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Guayaquil', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
const startOfMonth = () => `${today().slice(0, 7)}-01`;

function ChartCard({ title, empty, children, note }) {
  return <section className={`${card} min-w-0`}><h2 className="font-semibold text-slate-800 mb-3">{title}</h2>
    {note && <p className="text-xs text-slate-500 mb-3">{note}</p>}
    {empty ? <p className="h-64 flex items-center justify-center text-slate-500">Sin datos en el período</p> : children}
  </section>;
}

function SummaryTable({ rows, loading, other = false }) {
  return <div className="overflow-x-auto"><table className="tbl w-full text-sm"><thead className="bg-slate-50"><tr>
    <th className="px-3 py-2 text-left">{other ? 'Registrado por' : 'Cajero / punto de emisión'}</th>
    {['Movimientos', 'Efectivo', 'Tarjeta', 'Transferencia', 'Otros', 'Total'].map((h) => <th key={h} className="px-3 py-2 text-right">{h}</th>)}
  </tr></thead><tbody>{rows.map((r) => <tr key={r.cashier || 'sin-asignar'} className="border-t border-slate-100">
    <td className="px-3 py-2">{r.name}{!other && <span className="block text-xs text-slate-500">{r.points.map((p) => `${p.series}${p.active ? '' : ' (inactivo)'}`).join(', ') || 'Sin punto de emisión'}</span>}</td>
    <td className="px-3 py-2 text-right">{r.count}</td>
    {['EFECTIVO', 'TARJETA', 'TRANSFERENCIA'].map((m) => <td key={m} className="px-3 py-2 text-right">{fmt(r.byMethod[m])}</td>)}
    <td className="px-3 py-2 text-right">{fmt((r.byMethod.CHEQUE || 0) + (r.byMethod.DEPOSITO || 0) + (r.byMethod.OTRO || 0))}</td>
    <td className="px-3 py-2 text-right font-semibold">{fmt(r.total)}</td>
  </tr>)}{!loading && !rows.length && <tr><td colSpan={7} className="text-center px-3 py-6 text-slate-500">Sin cobros en el período</td></tr>}</tbody></table></div>;
}

export default function CashierCollections() {
  const [range, setRange] = useState({ startDate: startOfMonth(), endDate: today() });
  const [data, setData] = useState({ total: 0, cashierTotal: 0, otherTotal: 0, summary: [], otherSummary: [], products: [], events: [] });
  const [loading, setLoading] = useState(true);
  const [selection, setSelection] = useState('cashiers');
  const [visible, setVisible] = useState(50);
  const [appliedRange, setAppliedRange] = useState(null);
  const fetchData = async (params, signal) => {
    setLoading(true);
    try {
      const response = await api.get('/accounting-reports/collections/by-cashier', { params, signal });
      setData(response.data);
      setAppliedRange(params);
      setSelection('cashiers');
      setVisible(50);
    } catch (e) {
      if (e.code !== 'ERR_CANCELED') toast.error(e.response?.data?.message || 'No se pudieron cargar los cobros');
    } finally { if (!signal?.aborted) setLoading(false); }
  };
  useEffect(() => {
    const controller = new AbortController();
    fetchData({ startDate: startOfMonth(), endDate: today() }, controller.signal);
    return () => controller.abort();
  }, []);

  const matches = (r) => selection === 'all' || (selection === 'cashiers' ? r.isCashier : selection === 'others' ? !r.isCashier : r.cashier === selection);
  const rows = [...data.summary, ...data.otherSummary].filter(matches).sort((a, b) => b.total - a.total);
  const events = data.events.filter(matches);
  const total = rows.reduce((n, r) => n + r.total, 0);
  const byMethod = Object.keys(methods).map((method, i) => ({ method, name: methods[method], color: colors[i], total: events.filter((e) => e.method === method).reduce((n, e) => n + e.amount, 0) })).filter((r) => r.total > 0);
  const byDay = new Map();
  for (const e of events) {
    const day = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Guayaquil', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(e.date));
    byDay.set(day, (byDay.get(day) || 0) + e.amount);
  }
  const daily = [...byDay].sort(([a], [b]) => a.localeCompare(b)).map(([date, amount]) => ({ date, total: amount }));
  const productMap = new Map();
  for (const p of data.products.filter(matches)) {
    const row = productMap.get(p.name) || { name: p.name, total: 0, quantity: 0 };
    row.total += p.total;
    row.quantity += p.quantity;
    productMap.set(p.name, row);
  }
  const products = [...productMap.values()].sort((a, b) => b.total - a.total).slice(0, 12);
  const ranking = rows.filter((r) => r.total > 0);
  const billingRanking = rows.filter((r) => r.invoiceCount > 0).sort((a, b) => b.invoicedTotal - a.invoicedTotal);
  const title = selection === 'cashiers' ? 'Cajeros con punto de emisión' : selection === 'others' ? 'Personal sin punto de emisión' : selection === 'all' ? 'Todo el personal' : rows[0]?.name || 'Persona seleccionada';

  return <div className="space-y-4" aria-busy={loading}>
    <div><h1 className="text-2xl font-bold text-slate-800">Cobros por cajero</h1>
      <p className="text-sm text-slate-500">Cajeros: todo el personal con punto de emisión asignado, incluidos administradores. Crédito y saldo a favor utilizado no suman como dinero nuevo.</p></div>
    <form onSubmit={(e) => { e.preventDefault(); fetchData({ ...range }); }} className={`${card} flex flex-wrap items-end gap-3`}>
      <label className="text-sm text-slate-700">Desde<DateInput value={range.startDate} onChange={(e) => setRange({ ...range, startDate: e.target.value })} className={inputClass} /></label>
      <label className="text-sm text-slate-700">Hasta<DateInput value={range.endDate} onChange={(e) => setRange({ ...range, endDate: e.target.value })} className={inputClass} /></label>
      <button disabled={loading} className="px-4 py-2 bg-emerald-600 text-white rounded-lg disabled:opacity-50">{loading ? 'Cargando…' : 'Consultar'}</button>
      <label className="text-sm text-slate-700 min-w-0 w-full sm:w-auto">Ver análisis de<select value={selection} disabled={loading} onChange={(e) => { setSelection(e.target.value); setVisible(50); }} className={`${inputClass} w-full max-w-full`}>
        <option value="cashiers">Todos los cajeros con punto de emisión</option><option value="all">Todo el personal</option><option value="others">Personal sin punto de emisión</option>
        {[...data.summary, ...data.otherSummary].filter((r) => r.cashier).map((r) => <option key={r.cashier} value={r.cashier}>{r.name}</option>)}
      </select></label>
    </form>
    {appliedRange && <p className="text-sm text-slate-500">Período consultado: {appliedRange.startDate} al {appliedRange.endDate} · {title}</p>}
    <div className="grid sm:grid-cols-2 xl:grid-cols-4 gap-4">
      {[[`Cobrado · ${title}`, money(total)], ['Movimientos de cobro', events.length], ['Medio principal (por importe)', [...byMethod].sort((a, b) => b.total - a.total)[0]?.name || '—'], ['Mayor cobro acumulado', ranking[0]?.name || '—']].map(([label, value]) => <div className={card} key={label}><p className="text-sm text-slate-500">{label}</p><p className="mt-2 text-lg font-bold text-emerald-700">{value}</p></div>)}
    </div>
    <div className="grid grid-cols-1 xl:grid-cols-2 gap-4">
      <ChartCard title="Cuánto cobra cada persona y por qué medio" empty={!ranking.length}>
        <ResponsiveContainer width="100%" height={Math.max(280, ranking.length * 45)}><BarChart data={ranking.map((r) => ({ ...r, ...r.byMethod }))} layout="vertical" margin={{ left: 10, right: 15 }}>
          <CartesianGrid strokeDasharray="3 3" stroke="#f1f5f9" /><XAxis type="number" /><YAxis type="category" dataKey="name" width={155} tick={{ fontSize: 10 }} /><Tooltip formatter={money} /><Legend />
          {Object.keys(methods).map((m, i) => <Bar isAnimationActive={false} key={m} dataKey={m} name={methods[m]} stackId="payments" fill={colors[i]} />)}
        </BarChart></ResponsiveContainer>
      </ChartCard>
      <ChartCard title="Cómo se recibieron los cobros" empty={!byMethod.length}>
        <ResponsiveContainer width="100%" height={300}><PieChart><Pie isAnimationActive={false} data={byMethod} dataKey="total" nameKey="name" innerRadius={55} outerRadius={95}>
          {byMethod.map((m) => <Cell key={m.method} fill={m.color} />)}</Pie><Tooltip formatter={money} /><Legend /></PieChart></ResponsiveContainer>
      </ChartCard>
      <ChartCard title="Cobros por día" empty={!daily.length}>
        <ResponsiveContainer width="100%" height={300}><LineChart data={daily}><CartesianGrid strokeDasharray="3 3" stroke="#f1f5f9" /><XAxis dataKey="date" tick={{ fontSize: 10 }} /><YAxis /><Tooltip formatter={money} /><Line isAnimationActive={false} dataKey="total" name="Cobrado" stroke="#10b981" strokeWidth={2} /></LineChart></ResponsiveContainer>
      </ChartCard>
      <ChartCard title="Productos y servicios más vendidos · top 12" empty={!products.length} note="Importe de las líneas de ventas registradas en el período, atribuidas al cajero de la venta o a su creador. Incluye crédito; no equivale al dinero cobrado ni a facturas autorizadas por el SRI.">
        <ResponsiveContainer width="100%" height={Math.max(300, products.length * 32)}><BarChart data={products} layout="vertical" margin={{ right: 15 }}><CartesianGrid strokeDasharray="3 3" stroke="#f1f5f9" /><XAxis type="number" /><YAxis type="category" dataKey="name" width={155} tick={{ fontSize: 10 }} /><Tooltip formatter={money} /><Bar isAnimationActive={false} dataKey="total" name="Vendido" fill="#6366f1" radius={[0, 4, 4, 0]} /></BarChart></ResponsiveContainer>
      </ChartCard>
      <ChartCard title="Facturación autorizada por persona" empty={!billingRanking.length} note="Facturas creadas en el período y actualmente autorizadas por el SRI, atribuidas a quien las emitió. No suma como cobro.">
        <ResponsiveContainer width="100%" height={Math.max(280, billingRanking.length * 45)}><BarChart data={billingRanking} layout="vertical" margin={{ right: 15 }}><CartesianGrid strokeDasharray="3 3" stroke="#f1f5f9" /><XAxis type="number" /><YAxis type="category" dataKey="name" width={155} tick={{ fontSize: 10 }} /><Tooltip formatter={money} /><Bar isAnimationActive={false} dataKey="invoicedTotal" name="Facturado" fill="#0ea5e9" /></BarChart></ResponsiveContainer>
        <p className="text-sm text-slate-500 mt-2">{rows.reduce((n, r) => n + r.invoiceCount, 0)} facturas · {money(rows.reduce((n, r) => n + r.invoicedTotal, 0))}</p>
      </ChartCard>
    </div>
    <section className="bg-white rounded-xl border border-slate-200 overflow-hidden"><h2 className="p-3 font-semibold text-slate-800">Resumen · {title}</h2><SummaryTable rows={rows} loading={loading} other={selection === 'others'} /></section>
    <section className={`${card} text-sm text-slate-600`}>
      <h2 className="font-semibold text-slate-800 mb-2">Conciliación del período completo</h2>
      <p>Con punto de emisión: <strong>{money(data.cashierTotal)}</strong> + sin punto de emisión: <strong>{money(data.otherTotal)}</strong> = total recibido: <strong>{money(data.total)}</strong>.</p>
      <p className="mt-2">La clasificación usa la asignación actual de puntos, incluidos los inactivos. Cada movimiento conserva la persona que lo registró; en ventas se usa el cajero indicado o, si falta, su creador. Un pago dividido cuenta como varios movimientos.</p>
      {data.otherSummary.length > 0 && <details className="mt-3"><summary className="cursor-pointer font-medium">Ver cobros sin punto de emisión ({data.otherSummary.length} personas)</summary><SummaryTable rows={data.otherSummary} other /></details>}
    </section>
    <section className="bg-white rounded-xl border border-slate-200 overflow-x-auto"><h2 className="p-3 font-semibold text-slate-800">Detalle de cobros · {title}</h2><table className="tbl w-full text-sm"><thead className="bg-slate-50"><tr>
      {['Fecha', 'Cajero / registrado por', 'Documento', 'Origen', 'Medio', 'Importe'].map((h) => <th key={h} className={`px-3 py-2 ${h === 'Importe' ? 'text-right' : 'text-left'}`}>{h}</th>)}
    </tr></thead><tbody>{events.slice(0, visible).map((e, i) => <tr key={`${e.origin}-${e.number}-${i}`} className="border-t border-slate-100">
      <td className="px-3 py-2">{ecDate(e.date)}</td><td className="px-3 py-2" title={attributions[e.attribution]}>{e.cashierName}<span className="block text-xs text-slate-500">{e.isCashier ? 'Con punto de emisión' : 'Sin punto de emisión'}</span></td><td className="px-3 py-2 font-mono">{e.number || '—'}</td><td className="px-3 py-2">{origins[e.origin] || e.origin}</td><td className="px-3 py-2">{methods[e.method] || e.method}</td><td className="px-3 py-2 text-right">{fmt(e.amount)}</td>
    </tr>)}{!loading && !events.length && <tr><td colSpan={6} className="p-6 text-center text-slate-500">Sin cobros en el período</td></tr>}</tbody></table>
      {events.length > visible && <button className="p-4 text-sm text-emerald-700" onClick={() => setVisible((n) => n + 50)}>Mostrar más ({events.length - visible} restantes)</button>}
    </section>
  </div>;
}
