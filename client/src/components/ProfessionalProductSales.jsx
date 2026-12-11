import { useState } from 'react';
import { Link } from 'react-router-dom';
import { BarChart, Bar, CartesianGrid, XAxis, YAxis, Tooltip, ResponsiveContainer, LineChart, Line } from 'recharts';
import Paginador from './Paginador';
import DateInput from './DateInput';

const money = (v) => `$${Number(v || 0).toLocaleString('es-EC', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const date = (v) => new Date(v).toLocaleDateString('es-EC', { timeZone: 'America/Guayaquil' });
const box = 'bg-white border border-slate-200 rounded-2xl p-4';
const cell = 'p-3 border-t border-slate-100 align-top';

export default function ProfessionalProductSales({ data, canSeeSales, onPage, onFilters, filters, loading }) {
  const [measure, setMeasure] = useState('quantity');
  const [period, setPeriod] = useState('day');
  const [anchor, setAnchor] = useState(new Date().toLocaleDateString('en-CA', { timeZone: 'America/Guayaquil' }));
  const applyPeriod = () => {
    if (!anchor) return;
    const start = new Date(`${anchor}T12:00:00Z`);
    const end = new Date(start);
    if (period === 'week') {
      start.setUTCDate(start.getUTCDate() - (start.getUTCDay() + 6) % 7);
      end.setTime(start.getTime());
      end.setUTCDate(end.getUTCDate() + 6);
    } else if (period === 'month') {
      start.setUTCDate(1);
      end.setUTCMonth(end.getUTCMonth() + 1, 0);
    }
    onFilters({ startDate: start.toISOString().slice(0, 10), endDate: end.toISOString().slice(0, 10) });
  };
  if (!data) return null;
  const label = { quantity: 'Unidades compradas', total: 'Importe vendido', serumApplications: 'Sueros aplicados', performedServices: 'Servicios realizados' }[measure];
  const chartTitle = { quantity: 'Profesionales con más unidades compradas', total: 'Profesionales con mayor importe vendido', serumApplications: 'Profesionales con más sueros aplicados', performedServices: 'Profesionales con más servicios realizados' }[measure];
  const trend = measure === 'serumApplications' ? data.serums.trend : measure === 'performedServices' ? data.services.trend : data.trend;
  const ranking = [...data.byDoctor].sort((a, b) => b[measure] - a[measure] || a.name.localeCompare(b.name));
  const summary = data.summary;
  return <div className="space-y-4" aria-busy={loading}>
    <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
      {[["Unidades compradas de recetas", summary.quantity], ['Importe de productos comprados', money(summary.total)], ['Compradores totales del período', summary.patients], ['Profesionales con compras', summary.doctors]].map(([title, value]) => <div className={box} key={title}><p className="text-xs text-slate-500">{title}</p><p className="text-2xl font-semibold text-slate-800">{value}</p>{title === 'Compradores totales del período' && <p className="text-xs text-slate-500 mt-1">Incluye pacientes atendidos antes del período.</p>}</div>)}
    </div>
    <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
      <div className={box}><p className="text-xs text-slate-500">Sueros aplicados de recetas</p><p className="text-2xl font-semibold text-slate-800">{data.serums.count}</p></div>
      <div className={box}><p className="text-xs text-slate-500">Pacientes con suero aplicado</p><p className="text-2xl font-semibold text-slate-800">{data.serums.patients}</p></div>
      <div className={box}><p className="text-xs text-slate-500">Servicios realizados</p><p className="text-2xl font-semibold text-slate-800">{data.services.count}</p></div>
      <div className={box}><p className="text-xs text-slate-500">Pacientes con servicios realizados</p><p className="text-2xl font-semibold text-slate-800">{data.services.patients}</p></div>
    </div>
    <p className="text-xs text-slate-500">Los sueros se cuentan por fecha de aplicación y se atribuyen a quien los recetó. Cada dosis aplicada cuenta una vez, aunque también se haya vendido o figure en el seguimiento de enfermería. Las dosis pendientes, los intentos sin aplicación y las aplicaciones anuladas quedan fuera. Estos conteos se muestran separados de las unidades e importes de productos comprados.</p>
    {data.serums.unscoped > 0 && <p className="text-xs text-amber-800 bg-amber-50 border border-amber-200 rounded-xl p-3">{data.serums.unscoped} aplicaciones antiguas no tienen sucursal identificable y quedan fuera del alcance seleccionado.</p>}
    <p className="text-xs text-slate-500">Compras por fecha de venta, aunque la receta sea anterior al período. Se cuentan las unidades compradas y el importe de esos productos, con descuentos e impuestos de la venta. Se excluyen servicios y ventas anuladas. El prescriptor es quien escribió la receta; “Recomendado por” se consulta en su propia pestaña.</p>
    <p className="text-xs text-slate-500">Se usa la receta vinculada a la venta. En ventas antiguas sin vínculo, solo se atribuye si el paciente tiene un único prescriptor para ese producto en los 60 días anteriores. El detalle identifica estas coincidencias.</p>
    {(summary.unattributedUnits > 0 || summary.reservedUnits > 0) && <p className="text-xs text-amber-800 bg-amber-50 border border-amber-200 rounded-xl p-3">En las sucursales y fechas consultadas hay {summary.unattributedUnits} unidades sin prescriptor identificable{summary.ambiguousUnits > 0 ? ` (${summary.ambiguousUnits} con varios posibles prescriptores)` : ''}. Quedan fuera del ranking, incluso al filtrar un profesional.{summary.reservedUnits > 0 ? ` Además, ${summary.reservedUnits} unidades tienen detalle de atención reservado.` : ''}</p>}
    <div className="flex items-center gap-3 flex-wrap">
      <label className="text-sm text-slate-600">Ordenar ranking y gráficas por <select className="ml-2 rounded-lg border border-slate-200 p-2 bg-white" value={measure} onChange={(e) => setMeasure(e.target.value)}><option value="quantity">Unidades compradas</option><option value="total">Importe vendido</option><option value="serumApplications">Sueros aplicados</option><option value="performedServices">Servicios realizados</option></select></label>
      <span className="text-xs text-slate-500">Unidades = cantidad de productos comprados. Importe = valor en dólares con descuentos e impuestos. Los totales y las gráficas incluyen todas las páginas.</span>
    </div>
    {ranking.length > 0 && <div className="grid grid-cols-1 xl:grid-cols-2 gap-4">
      <div className={`${box} min-w-0`}><h2 className="font-semibold text-slate-800 mb-3">{chartTitle} · Top 10</h2><div role="img" aria-label={`Ranking de profesionales por ${label.toLowerCase()}`}>
        <ResponsiveContainer width="100%" height={Math.max(240, Math.min(ranking.length, 10) * 42)}><BarChart data={ranking.slice(0, 10)} layout="vertical" margin={{ left: 0, right: 25 }}><CartesianGrid strokeDasharray="3 3" horizontal={false} /><XAxis type="number" allowDecimals={measure === 'total'} /><YAxis type="category" dataKey="name" width={155} tick={{ fontSize: 11 }} /><Tooltip formatter={(v) => [measure === 'total' ? money(v) : v, label]} /><Bar dataKey={measure} fill="#059669" radius={[0, 5, 5, 0]} /></BarChart></ResponsiveContainer>
      </div></div>
      <div className={`${box} min-w-0`}><h2 className="font-semibold text-slate-800 mb-3">{measure === 'performedServices' ? 'Servicios realizados por día' : measure === 'serumApplications' ? 'Sueros aplicados por día' : 'Compras por día'}</h2><div role="img" aria-label={`Evolución diaria de ${label.toLowerCase()}`}>
        <ResponsiveContainer width="100%" height={300}><LineChart data={trend} margin={{ left: 5, right: 20, bottom: 15 }}><CartesianGrid strokeDasharray="3 3" /><XAxis dataKey="name" tickFormatter={(v) => v.slice(5)} tick={{ fontSize: 11 }} /><YAxis allowDecimals={measure === 'total'} /><Tooltip formatter={(v) => [measure === 'total' ? money(v) : v, label]} /><Line type="monotone" dataKey={measure} stroke="#059669" strokeWidth={2} dot={{ r: 3 }} /></LineChart></ResponsiveContainer>
      </div></div>
    </div>}
    <div className={`${box} overflow-x-auto`}>
      <h2 className="font-semibold text-slate-800 mb-2">Ranking por profesional</h2>
      <table className="w-full text-sm">
        <thead className="text-xs text-slate-500"><tr>
          <th className="p-3 text-left">Profesional</th>
          <th className="p-3 text-right">Pacientes atendidos</th>
          <th className="p-3 text-right">De ellos, compraron</th>
          <th className="p-3 text-right">Unidades compradas</th>
          <th className="p-3 text-right">Importe vendido</th>
          <th className="p-3 text-right">Ventas</th>
          <th className="p-3 text-right">Sueros aplicados</th>
          <th className="p-3 text-right">Servicios realizados</th>
        </tr></thead>
        <tbody>
          {!ranking.length && <tr><td colSpan={8} className="p-6 text-center text-slate-400">No hay atenciones, compras ni sueros aplicados para estos filtros.</td></tr>}
          {ranking.map((r, i) => <tr key={r.id}>
            <td className={cell}>{i + 1}. {r.name}</td>
            <td className={`${cell} text-right font-semibold`}>{r.attendedPatients}</td>
            <td className={`${cell} text-right`}>{r.attendedBuyers}</td>
            <td className={`${cell} text-right`}>{r.quantity}</td>
            <td className={`${cell} text-right`}>{money(r.total)}</td>
            <td className={`${cell} text-right`}>{r.invoices}</td>
            <td className={`${cell} text-right`}>{r.serumApplications}</td>
            <td className={`${cell} text-right`}>{r.performedServices}</td>
          </tr>)}
        </tbody>
      </table>
      <p className="text-xs text-slate-500 mt-3">“De ellos, compraron” cuenta a los pacientes atendidos que compraron productos de sus recetas en el mismo período, aunque sea parcialmente. “Sueros aplicados” cuenta dosis, no personas. Un paciente puede recibir varios servicios.</p>
      <p className="text-xs text-slate-500 mt-1">Las unidades, importes y ventas incluyen todas las compras del período, también las de pacientes atendidos antes. El filtro de producto afecta compras y sueros, y conserva la base de pacientes atendidos.</p>
    </div>
    {data.byProduct.length > 0 && <details className={box}><summary className="cursor-pointer font-semibold text-slate-800">Productos comprados ({data.byProduct.length})</summary><div className="overflow-x-auto mt-3"><table className="w-full text-sm"><thead className="text-slate-500 text-xs"><tr><th className="p-3 text-left">Producto</th><th className="p-3 text-right">Unidades compradas</th><th className="p-3 text-right">Importe vendido</th></tr></thead><tbody>{data.byProduct.map((r) => <tr key={r.id}><td className={cell}>{r.name}</td><td className={`${cell} text-right`}>{r.quantity}</td><td className={`${cell} text-right`}>{money(r.total)}</td></tr>)}</tbody></table></div></details>}
    <div className={`${box} overflow-x-auto`}><h2 className="font-semibold text-slate-800 mb-2">Compras de recetas · detalle</h2>
    <div className="flex flex-wrap items-end gap-3 mb-3">
      <label className="text-sm text-slate-600">Ordenar compras
        <select className="block rounded-lg border border-slate-200 p-2 bg-white" value={filters?.productSort || 'date-desc'} disabled={loading} onChange={(e) => onFilters({ productSort: e.target.value })}>
          <option value="date-desc">Fecha: más recientes primero</option><option value="date-asc">Fecha: más antiguas primero</option>
          <option value="quantity-desc">Unidades: mayor a menor</option><option value="quantity-asc">Unidades: menor a mayor</option>
          <option value="total-desc">Importe: mayor a menor</option><option value="total-asc">Importe: menor a mayor</option>
        </select>
      </label>
      <label className="text-sm text-slate-600">Ver por
        <select className="block rounded-lg border border-slate-200 p-2 bg-white" value={period} onChange={(e) => setPeriod(e.target.value)}>
          <option value="day">Día</option><option value="week">Semana (lunes a domingo)</option><option value="month">Mes</option>
        </select>
      </label>
      <label className="text-sm text-slate-600">Fecha de referencia<DateInput value={anchor} onChange={(e) => setAnchor(e.target.value)} className="block rounded-lg border border-slate-200 p-2" /></label>
      <button type="button" disabled={loading || !anchor} onClick={applyPeriod} className="rounded-lg bg-emerald-600 px-3 py-2 text-sm text-white disabled:opacity-50">Ver período</button>
    </div><p className="text-xs text-slate-500 mb-3">El período actualiza las fechas de todo el reporte. El orden se aplica a todas las páginas y al Excel.</p>
    <table className="w-full text-sm"><thead className="text-xs text-slate-500"><tr><th className="p-3 text-left">Compra / factura</th><th className="p-3 text-left">Profesional / receta</th><th className="p-3 text-left">Paciente / sucursal</th><th className="p-3 text-left">Producto</th><th className="p-3 text-right">Unidades</th><th className="p-3 text-right">Importe</th></tr></thead><tbody>
      {!data.items.length && <tr><td colSpan={6} className="p-6 text-center text-slate-400">Sin compras para estos filtros.</td></tr>}
      {data.items.map((r) => <tr key={r.id}><td className={cell}>{date(r.date)}<p>{canSeeSales ? <Link className="text-emerald-700 underline" to={`/ventas/${r.saleId}`}>{r.invoiceNumber || 'Sin factura emitida'}</Link> : r.invoiceNumber || 'Sin factura emitida'}</p><p className="text-xs text-slate-500">{r.payment}{r.invoiceStatus ? ` · SRI: ${r.invoiceStatus}` : ''}</p></td><td className={cell}><b>{r.professional}</b><p className="text-xs text-slate-500">Receta: {date(r.recipeDate)}</p><p className="text-xs text-slate-500">{r.source}</p></td><td className={cell}>{r.patient}<p className="text-xs text-slate-500">{r.clinic}</p></td><td className={cell}>{r.product}</td><td className={`${cell} text-right`}>{r.quantity}</td><td className={`${cell} text-right`}>{money(r.total)}</td></tr>)}
    </tbody></table></div>
    <Paginador pagination={{ ...data, limit: 50 }} onPage={onPage} unidad="líneas de productos comprados" />
    <div className={`${box} overflow-x-auto`}><h2 className="font-semibold text-slate-800 mb-2">Sueros aplicados · detalle</h2>
      <table className="w-full text-sm"><thead className="text-xs text-slate-500"><tr><th className="p-3 text-left">Fecha de aplicación</th><th className="p-3 text-left">Profesional / receta</th><th className="p-3 text-left">Paciente / sucursal</th><th className="p-3 text-left">Suero</th><th className="p-3 text-left">Aplicado por</th><th className="p-3 text-right">Dosis aplicadas</th></tr></thead><tbody>
        {!data.serums.items.length && <tr><td colSpan={6} className="p-6 text-center text-slate-400">Sin sueros aplicados para estos filtros.</td></tr>}
        {data.serums.items.map((r) => <tr key={r.id}><td className={cell}>{date(r.date)}</td><td className={cell}><b>{r.professional}</b><p className="text-xs text-slate-500">Receta: {date(r.recipeDate)}</p></td><td className={cell}>{r.patient}<p className="text-xs text-slate-500">{r.clinic}</p></td><td className={cell}>{r.product}</td><td className={cell}>{r.appliedBy}</td><td className={`${cell} text-right`}>{r.quantity}</td></tr>)}
      </tbody></table>
    </div>
    <Paginador pagination={{ ...data.serums, limit: 50 }} onPage={onPage} unidad="dosis de suero aplicadas" />
    <div className={`${box} overflow-x-auto`}><h2 className="font-semibold text-slate-800 mb-2">Servicios realizados · detalle</h2>
      <p className="text-xs text-slate-500 mb-3">Servicios principales y adicionales realizados, por fecha de atención. Un servicio compartido figura para cada profesional que lo realizó y una sola vez en el total general. Las ventas y cobros no agregan servicios. Las citas antiguas sin un servicio identificado quedan fuera. El filtro de producto no afecta este detalle. Los sueros aplicados se muestran por separado; no sumes ambos conteos.</p>
      <table className="w-full text-sm"><thead className="text-xs text-slate-500"><tr><th className="p-3 text-left">Fecha / hora</th><th className="p-3 text-left">Profesional</th><th className="p-3 text-left">Paciente / sucursal</th><th className="p-3 text-left">Servicio</th><th className="p-3 text-left">Observación</th></tr></thead><tbody>
        {!data.services.items.length && <tr><td colSpan={5} className="p-6 text-center text-slate-400">Sin servicios realizados para estos filtros.</td></tr>}
        {data.services.items.map((r) => <tr key={r.id}><td className={cell}>{date(r.date)} {r.time}</td><td className={cell}>{r.professional}</td><td className={cell}>{r.patient}<p className="text-xs text-slate-500">{r.clinic}</p></td><td className={cell}>{r.service}</td><td className={cell}>{r.sharedWith.length > 0 && <p>Con {r.sharedWith.join(', ')}</p>}{r.legacy && <p className="text-xs text-slate-500">Cita anterior: sin detalle por servicio</p>}</td></tr>)}
      </tbody></table>
    </div>
    <Paginador pagination={{ ...data.services, limit: 50 }} onPage={onPage} unidad="servicios por profesional" />
  </div>;
}
