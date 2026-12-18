import { Link } from 'react-router-dom';
import Paginador from './Paginador';

const money = (v) => `$${Number(v || 0).toLocaleString('es-EC', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const date = (v) => new Date(v).toLocaleDateString('es-EC', { timeZone: 'America/Guayaquil' });
const cell = 'px-3 py-3 text-left align-top border-t border-slate-100';
const SaleLink = ({ enabled, id, children }) => enabled ? <Link className="text-emerald-700 underline" to={`/ventas/${id}`}>{children}</Link> : <span>{children}</span>;

export default function ProfessionalActivityReport({ data, tab, onPage, loading }) {
  if (!data) return null;
  const section = data[tab];
  if (!section) return null;
  return (
    <div className="space-y-3" aria-busy={loading}>
      <p className="text-xs text-slate-500">
        {tab === 'recipes' ? 'Recetas por fecha de emisión. El estado de compra considera las ventas vinculadas hasta hoy, aunque se hayan registrado después del período. Se excluyen ventas anuladas. “Sin venta vinculada” puede incluir compras antiguas sin enlace.'
          : tab === 'recommendations' ? 'Ventas por fecha de registro, atribuidas a la persona elegida en “Recomendado por”. El importe de venta y la comisión son valores diferentes.'
            : 'Comisiones por recomendación calculadas con las reglas activas del módulo de Comisiones. Contabilizada no significa pagada; los pagos de recomendaciones no se registran por venta individual.'}
      </p>
      {tab === 'recipes' && data.unscopedRecipes > 0 && <p className="text-xs text-amber-800 bg-amber-50 border border-amber-200 rounded-xl p-3">Hay {data.unscopedRecipes} recetas del período sin una cita o venta que permita identificar una sucursal del alcance seleccionado. No se atribuyen a la sucursal donde se abrió la historia clínica.</p>}
      <div className="bg-white border border-slate-200 rounded-2xl overflow-x-auto">
        <table className="w-full text-sm">
          <thead className="bg-slate-50 text-xs text-slate-500">
            {tab === 'recipes' ? <tr><th className="p-3 text-left">Fecha / profesional</th><th className="p-3 text-left">Paciente / sucursal</th><th className="p-3 text-left">Receta</th><th className="p-3 text-left">Compra / cobro</th><th className="p-3 text-left">Facturas vinculadas</th></tr>
              : tab === 'recommendations' ? <tr><th className="p-3 text-left">Factura / fecha</th><th className="p-3 text-left">Recomendado por</th><th className="p-3 text-left">Paciente / sucursal</th><th className="p-3 text-left">Productos / servicios</th><th className="p-3 text-left">Cobro</th>{data.canSeeCommissions && <th className="p-3 text-left">Comisión</th>}</tr>
                : <tr><th className="p-3 text-left">Fecha / profesional</th><th className="p-3 text-left">Factura / paciente</th><th className="p-3 text-left">Servicio / producto</th><th className="p-3 text-left">Regla aplicada</th><th className="p-3 text-left">Comisión</th><th className="p-3 text-left">Contabilización</th></tr>}
          </thead>
          <tbody>
            {!section.items.length && <tr><td colSpan={6} className="p-6 text-center text-slate-400">No hay {tab === 'recipes' ? 'recetas' : tab === 'recommendations' ? 'recomendaciones' : 'comisiones por recomendación'} en este período.</td></tr>}
            {tab === 'recipes' && section.items.map((r) => <tr key={r.id}>
              <td className={cell}>{date(r.date)}<p className="font-medium text-slate-800">{r.professional}</p></td>
              <td className={cell}>{r.patient}<p className="text-xs text-slate-500">{r.clinics.join(', ') || 'Sin sucursal identificada'}</p><p className="text-[11px] text-slate-400">{r.scopeSource}</p></td>
              <td className={cell}>{r.redacted ? <span className="text-slate-500">Detalle de atención reservada</span> : <><ul>{r.items.map((i, n) => <li key={n}>{i.name} <b>× {i.quantity}</b></li>)}</ul>{r.legacyText && <p className="whitespace-pre-wrap">{r.legacyText}</p>}</>}</td>
              <td className={cell}><b className={r.status === 'Pagada' ? 'text-emerald-700' : 'text-amber-700'}>{r.status}</b><p className="text-xs text-slate-500">{r.coverage}</p></td>
              <td className={cell}>{r.sales.map((v) => <div key={v.id} className="mb-2"><SaleLink enabled={data.canSeeCommissions} id={v.id}>{v.number}</SaleLink> · {date(v.date)}<p className="text-xs">Venta: {money(v.total)} · saldo: {money(v.balance)}</p><p className="text-xs text-slate-500">Registrado por: {v.cashier || 'Sin registro'}</p></div>)}{r.hiddenSales > 0 && <p className="text-xs text-slate-500">Venta vinculada en otra sucursal fuera del filtro.</p>}</td>
            </tr>)}
            {tab === 'recommendations' && section.items.map((r) => <tr key={r.id}>
              <td className={cell}><SaleLink enabled={data.canSeeCommissions} id={r.saleId || r.id}>{r.number}</SaleLink><p className="text-xs">{date(r.date)}</p><p className="text-xs text-slate-500">Registrado por: {r.cashier || 'Sin registro'}</p></td>
              <td className={`${cell} font-medium`}>{r.professional}</td>
              <td className={cell}>{r.patient}<p className="text-xs text-slate-500">{r.clinic}</p></td>
              <td className={cell}><ul>{r.items.map((i, n) => <li key={n}>{i.name} × {i.quantity} · {money(i.total)}</li>)}</ul></td>
              <td className={cell}>{money(r.total)}<p className="text-xs">{r.payment}</p><p className="text-xs text-slate-500">Saldo: {money(r.balance)}</p></td>
              {data.canSeeCommissions && <td className={cell}>{r.hasRule ? money(r.commission) : <span className="text-slate-400">Sin regla aplicable</span>}</td>}
            </tr>)}
            {tab === 'commissions' && section.items.map((r, n) => <tr key={`${r.saleId}-${r.ruleId}-${n}`}>
              <td className={cell}>{date(r.date)}<p className="font-medium">{r.userName}</p><p className="text-xs text-slate-500">{r.clinic}</p></td>
              <td className={cell}><Link className="text-emerald-700 underline" to={`/ventas/${r.saleId}`}>{r.invoiceNumber}</Link><p className="text-xs">{r.patient}</p></td>
              <td className={cell}>{r.service}</td><td className={cell}>{r.ruleName}</td><td className={`${cell} font-semibold`}>{money(r.amount)}</td><td className={cell}>{r.posting}</td>
            </tr>)}
          </tbody>
        </table>
      </div>
      <Paginador pagination={{ ...section, limit: 50 }} onPage={onPage} />
    </div>
  );
}
