import { useState } from 'react';
import { Link } from 'react-router-dom';
import { BarChart, Bar, CartesianGrid, XAxis, YAxis, Tooltip, ResponsiveContainer, LineChart, Line } from 'recharts';
import Paginador from './Paginador';

const money = (v) => `$${Number(v || 0).toLocaleString('es-EC', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const date = (v) => new Date(v).toLocaleDateString('es-EC', { timeZone: 'America/Guayaquil' });
const box = 'bg-white border border-slate-200 rounded-2xl p-4';
const cell = 'p-3 border-t border-slate-100 align-top';

export default function ProfessionalProductSales({ data, canSeeSales, onPage, loading }) {
  const [measure, setMeasure] = useState('quantity');
  if (!data) return null;
  const label = measure === 'quantity' ? 'Unidades compradas' : 'Importe vendido';
  const ranking = [...data.byDoctor].sort((a, b) => b[measure] - a[measure] || a.name.localeCompare(b.name));
  const summary = data.summary;
  return <div className="space-y-4" aria-busy={loading}>
    <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
      {[["Unidades compradas de recetas", summary.quantity], ['Importe de productos comprados', money(summary.total)], ['Pacientes compradores', summary.patients], ['Profesionales con compras', summary.doctors]].map(([title, value]) => <div className={box} key={title}><p className="text-xs text-slate-500">{title}</p><p className="text-2xl font-semibold text-slate-800">{value}</p></div>)}
    </div>
    <p className="text-xs text-slate-500">Compras por fecha de venta, aunque la receta sea anterior al período. Se cuentan las unidades compradas y el importe de esos productos, con descuentos e impuestos de la venta. Se excluyen servicios y ventas anuladas. El prescriptor es quien escribió la receta; “Recomendado por” se consulta en su propia pestaña.</p>
    <p className="text-xs text-slate-500">Se usa la receta vinculada a la venta. En ventas antiguas sin vínculo, solo se atribuye si el paciente tiene un único prescriptor para ese producto en los 60 días anteriores. El detalle identifica estas coincidencias.</p>
    {(summary.unattributedUnits > 0 || summary.reservedUnits > 0) && <p className="text-xs text-amber-800 bg-amber-50 border border-amber-200 rounded-xl p-3">En las sucursales y fechas consultadas hay {summary.unattributedUnits} unidades sin prescriptor identificable{summary.ambiguousUnits > 0 ? ` (${summary.ambiguousUnits} con varios posibles prescriptores)` : ''}. Quedan fuera del ranking, incluso al filtrar un profesional.{summary.reservedUnits > 0 ? ` Además, ${summary.reservedUnits} unidades tienen detalle de atención reservado.` : ''}</p>}
    <div className="flex items-center gap-3 flex-wrap">
      <label className="text-sm text-slate-600">Ordenar ranking y gráficas por <select className="ml-2 rounded-lg border border-slate-200 p-2 bg-white" value={measure} onChange={(e) => setMeasure(e.target.value)}><option value="quantity">Unidades compradas</option><option value="total">Importe vendido</option></select></label>
      <span className="text-xs text-slate-500">Los totales y las gráficas incluyen todas las páginas.</span>
    </div>
    {ranking.length > 0 && <div className="grid grid-cols-1 xl:grid-cols-2 gap-4">
      <div className={`${box} min-w-0`}><h2 className="font-semibold text-slate-800 mb-3">Profesionales con más productos comprados · Top 10</h2><div role="img" aria-label={`Ranking de profesionales por ${label.toLowerCase()}`}>
        <ResponsiveContainer width="100%" height={Math.max(240, Math.min(ranking.length, 10) * 42)}><BarChart data={ranking.slice(0, 10)} layout="vertical" margin={{ left: 0, right: 25 }}><CartesianGrid strokeDasharray="3 3" horizontal={false} /><XAxis type="number" allowDecimals={measure !== 'quantity'} /><YAxis type="category" dataKey="name" width={155} tick={{ fontSize: 11 }} /><Tooltip formatter={(v) => [measure === 'total' ? money(v) : v, label]} /><Bar dataKey={measure} fill="#059669" radius={[0, 5, 5, 0]} /></BarChart></ResponsiveContainer>
      </div></div>
      <div className={`${box} min-w-0`}><h2 className="font-semibold text-slate-800 mb-3">Compras por día</h2><div role="img" aria-label={`Evolución diaria de ${label.toLowerCase()}`}>
        <ResponsiveContainer width="100%" height={300}><LineChart data={data.trend} margin={{ left: 5, right: 20, bottom: 15 }}><CartesianGrid strokeDasharray="3 3" /><XAxis dataKey="name" tickFormatter={(v) => v.slice(5)} tick={{ fontSize: 11 }} /><YAxis allowDecimals={measure !== 'quantity'} /><Tooltip formatter={(v) => [measure === 'total' ? money(v) : v, label]} /><Line type="monotone" dataKey={measure} stroke="#059669" strokeWidth={2} dot={{ r: 3 }} /></LineChart></ResponsiveContainer>
      </div></div>
    </div>}
    <div className={`${box} overflow-x-auto`}><h2 className="font-semibold text-slate-800 mb-2">Ranking por profesional</h2><table className="w-full text-sm"><thead className="text-xs text-slate-500"><tr><th className="p-3 text-left">Profesional</th><th className="p-3 text-right">Unidades compradas</th><th className="p-3 text-right">Importe vendido</th><th className="p-3 text-right">Ventas</th><th className="p-3 text-right">Pacientes</th></tr></thead><tbody>
      {!ranking.length && <tr><td colSpan={5} className="p-6 text-center text-slate-400">No hay compras de productos recetados para estos filtros.</td></tr>}
      {ranking.map((r, i) => <tr key={r.id}><td className={cell}>{i + 1}. {r.name}</td><td className={`${cell} text-right font-semibold`}>{r.quantity}</td><td className={`${cell} text-right`}>{money(r.total)}</td><td className={`${cell} text-right`}>{r.invoices}</td><td className={`${cell} text-right`}>{r.patients}</td></tr>)}
    </tbody></table></div>
    {data.byProduct.length > 0 && <details className={box}><summary className="cursor-pointer font-semibold text-slate-800">Productos comprados ({data.byProduct.length})</summary><div className="overflow-x-auto mt-3"><table className="w-full text-sm"><thead className="text-slate-500 text-xs"><tr><th className="p-3 text-left">Producto</th><th className="p-3 text-right">Unidades compradas</th><th className="p-3 text-right">Importe vendido</th></tr></thead><tbody>{data.byProduct.map((r) => <tr key={r.id}><td className={cell}>{r.name}</td><td className={`${cell} text-right`}>{r.quantity}</td><td className={`${cell} text-right`}>{money(r.total)}</td></tr>)}</tbody></table></div></details>}
    <div className={`${box} overflow-x-auto`}><h2 className="font-semibold text-slate-800 mb-2">Compras de recetas · detalle</h2><table className="w-full text-sm"><thead className="text-xs text-slate-500"><tr><th className="p-3 text-left">Compra / factura</th><th className="p-3 text-left">Profesional / receta</th><th className="p-3 text-left">Paciente / sucursal</th><th className="p-3 text-left">Producto</th><th className="p-3 text-right">Unidades</th><th className="p-3 text-right">Importe</th></tr></thead><tbody>
      {!data.items.length && <tr><td colSpan={6} className="p-6 text-center text-slate-400">Sin compras para estos filtros.</td></tr>}
      {data.items.map((r) => <tr key={r.id}><td className={cell}>{date(r.date)}<p>{canSeeSales ? <Link className="text-emerald-700 underline" to={`/ventas/${r.saleId}`}>{r.invoiceNumber || 'Sin factura emitida'}</Link> : r.invoiceNumber || 'Sin factura emitida'}</p><p className="text-xs text-slate-500">{r.payment}{r.invoiceStatus ? ` · SRI: ${r.invoiceStatus}` : ''}</p></td><td className={cell}><b>{r.professional}</b><p className="text-xs text-slate-500">Receta: {date(r.recipeDate)}</p><p className="text-xs text-slate-500">{r.source}</p></td><td className={cell}>{r.patient}<p className="text-xs text-slate-500">{r.clinic}</p></td><td className={cell}>{r.product}</td><td className={`${cell} text-right`}>{r.quantity}</td><td className={`${cell} text-right`}>{money(r.total)}</td></tr>)}
    </tbody></table></div>
    <Paginador pagination={{ ...data, limit: 50 }} onPage={onPage} unidad="líneas de productos comprados" />
  </div>;
}
