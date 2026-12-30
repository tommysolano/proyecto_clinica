import { useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { HiOutlineCreditCard, HiOutlineCheckCircle, HiOutlineEye, HiOutlineMagnifyingGlass } from 'react-icons/hi2';
import useProgressiveList from '../../hooks/useProgressiveList';
import LoadMore from '../../components/LoadMore';
import Modal from '../../components/Modal';
import DateInput from '../../components/DateInput';
import ExcelButton from '../../components/ExcelButton';
import { fmt, fmtDate } from './_utils';

/**
 * LOTES DE TARJETAS DE CRÉDITO, con las columnas de Contífico (dic-2026).
 *
 * Los lotes salen solos de los cobros con tarjeta, agrupados por el N° de lote que digita el
 * cajero (ver server/services/cardRecaps.js): aquí no se crea ni se borra nada. «Liquidar»
 * abre la liquidación con los vales pendientes ya cargados.
 */
const FILTROS = { recap: '', documento: '', pos: '', red: '', desde: '', hasta: '', estado: '', importadas: '' };
const inputClass = 'mt-1 w-full border border-slate-200 rounded-xl px-3 py-2 text-sm bg-white';
const ESTADO_CLASE = {
  LIQUIDADO: 'text-emerald-700', FALTANTE: 'text-amber-700', SOBRANTE: 'text-rose-700', CONTIFICO: 'text-slate-500',
};
const TIPO = { CREDITO: 'Crédito', DEBITO: 'Débito', CORRIENTE: 'Corriente' };
const nombreLote = (l) => l.recap || 'Sin lote';
const pendientes = (l) => l.vouchers.filter((v) => !v.liquidacion);
// Los cobros sin N° de lote mezclan varios cierres del POS: no se pueden liquidar juntos.
const sePuedeLiquidar = (l) => l.estado === 'FALTANTE' && Boolean(l.recap) && pendientes(l).length > 0;

export default function CreditCardBatches() {
  const navigate = useNavigate();
  const [form, setForm] = useState(FILTROS);
  const [filtros, setFiltros] = useState(FILTROS);
  const { items: list, pagination, stats, loading, loadMore, reload } = useProgressiveList('/credit-card-batches/recaps', filtros);
  const [viewItem, setViewItem] = useState(null);

  const set = (campo) => (e) => setForm((f) => ({ ...f, [campo]: e.target.value }));
  const consultar = (e) => {
    e.preventDefault();
    if (JSON.stringify(form) === JSON.stringify(filtros)) reload();
    else setFiltros(form);
  };
  const limpiar = () => { setForm(FILTROS); setFiltros(FILTROS); };
  const liquidar = (l) => navigate('/accounting/card-settlements', {
    state: { recap: { recap: l.recap, hasta: l.hasta, vouchers: pendientes(l) } },
  });

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="text-2xl font-bold text-slate-800 tracking-tight flex items-center gap-2"><HiOutlineCreditCard className="text-emerald-600" /> Lotes de Tarjetas de Crédito</h1>
        <ExcelButton url="/credit-card-batches/recaps.xlsx" params={filtros} filename="lotes-tarjetas.xlsx" />
      </div>

      <form onSubmit={consultar} className="bg-white rounded-2xl shadow-md shadow-slate-200/60 p-4 space-y-3">
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
          <label className="text-xs text-slate-500"># RECAP
            <input value={form.recap} onChange={set('recap')} placeholder="Ej. 1224" className={inputClass} />
          </label>
          <label className="text-xs text-slate-500">Documento
            <input value={form.documento} onChange={set('documento')} placeholder="N° de venta o factura" className={inputClass} />
          </label>
          <label className="text-xs text-slate-500">Desde
            <DateInput value={form.desde} onChange={set('desde')} className={inputClass} />
          </label>
          <label className="text-xs text-slate-500">Hasta
            <DateInput value={form.hasta} onChange={set('hasta')} className={inputClass} />
          </label>
          <label className="text-xs text-slate-500">POS
            <select value={form.pos} onChange={set('pos')} className={inputClass}>
              <option value="">Todos</option>
              {(stats?.pos || []).map((p) => <option key={p} value={p}>{p}</option>)}
            </select>
          </label>
          <label className="text-xs text-slate-500">Red
            <select value={form.red} onChange={set('red')} className={inputClass}>
              <option value="">Todos</option>
              {(stats?.redes || []).map((r) => <option key={r} value={r}>{r}</option>)}
            </select>
          </label>
          <label className="text-xs text-slate-500">Estado
            <select value={form.estado} onChange={set('estado')} className={inputClass}>
              <option value="">Todos</option>
              <option value="PENDIENTE">Pendiente</option>
              <option value="FALTANTE">Pendiente (Faltante)</option>
              <option value="SOBRANTE">Pendiente (Sobrante)</option>
              <option value="LIQUIDADO">Liquidado</option>
            </select>
          </label>
          <label className="text-sm text-slate-600 flex items-center gap-2 self-end pb-2">
            <input type="checkbox" checked={form.importadas === '1'} onChange={(e) => setForm((f) => ({ ...f, importadas: e.target.checked ? '1' : '' }))} />
            Incluir cobros traídos de Contífico
          </label>
        </div>
        <div className="flex gap-2">
          <button type="submit" className="px-4 py-2 bg-emerald-600 text-white rounded-xl text-sm flex items-center gap-1.5"><HiOutlineMagnifyingGlass /> Consultar</button>
          <button type="button" onClick={limpiar} className="px-4 py-2 bg-slate-100 text-slate-600 rounded-xl text-sm">Limpiar</button>
        </div>
      </form>

      <div className="bg-white rounded-2xl shadow-md shadow-slate-200/60 overflow-x-auto">
        <table className="tbl min-w-[960px]">
          <thead className="bg-emerald-50 text-xs uppercase"><tr>
            <th className="px-3 py-2 text-left">RECAP</th><th className="px-3 py-2 text-left">POS</th>
            <th className="px-3 py-2 text-left">Red</th><th className="px-3 py-2 text-left">Fecha</th>
            <th className="px-3 py-2 text-right">No. Vales</th><th className="px-3 py-2 text-right">Total Cobrado</th>
            <th className="px-3 py-2 text-right">Total Liquidado</th><th className="px-3 py-2 text-right">Diferencia</th>
            <th className="px-3 py-2 text-left">Estado</th><th className="px-3 py-2 text-right">Acciones</th>
          </tr></thead>
          <tbody>
            {list.map((l) => (
              <tr key={l.key} className="border-t hover:bg-slate-50">
                <td className="px-3 py-2"><button type="button" onClick={() => setViewItem(l)} className="font-mono text-sky-600 hover:underline">{nombreLote(l)}</button></td>
                <td className="px-3 py-2">{l.pos || '—'}</td>
                <td className="px-3 py-2">{l.red || '—'}</td>
                <td className="px-3 py-2 whitespace-nowrap">{fmtDate(l.desde)} - {fmtDate(l.hasta)}</td>
                <td className="px-3 py-2 text-right font-mono">{l.vales}</td>
                <td className="px-3 py-2 text-right font-mono">${fmt(l.totalCobrado)}</td>
                <td className="px-3 py-2 text-right font-mono">{l.estado === 'CONTIFICO' ? '—' : `$${fmt(l.totalLiquidado)}`}</td>
                <td className="px-3 py-2 text-right font-mono">{l.estado === 'CONTIFICO' ? '—' : `$${fmt(l.diferencia)}`}</td>
                <td className={`px-3 py-2 ${ESTADO_CLASE[l.estado] || ''}`}>
                  {l.estadoLabel}
                  {l.borradores.length > 0 && <span className="block text-xs text-slate-500">En borrador: {l.borradores.join(', ')}</span>}
                </td>
                <td className="px-3 py-2">
                  <div className="flex items-center justify-end gap-1.5">
                    <button type="button" onClick={() => setViewItem(l)} className="text-slate-500 hover:text-slate-700" title="Ver los vales del lote" aria-label={`Ver los vales del lote ${nombreLote(l)}`}><HiOutlineEye className="w-5 h-5" /></button>
                    {sePuedeLiquidar(l) && <button type="button" onClick={() => liquidar(l)} className="text-emerald-600" title="Liquidar este lote" aria-label={`Liquidar el lote ${nombreLote(l)}`}><HiOutlineCheckCircle className="w-5 h-5" /></button>}
                  </div>
                </td>
              </tr>
            ))}
            {!list.length && (
              <tr><td colSpan={10} className="px-3 py-8 text-center text-slate-400">
                {loading ? 'Cargando lotes…' : 'No hay cobros con tarjeta en esta sucursal con esos filtros. Los que vinieron de Contífico se ven marcando «Incluir cobros traídos de Contífico».'}
              </td></tr>
            )}
          </tbody>
          {list.length > 0 && stats && (
            <tfoot><tr className="border-t font-semibold bg-slate-50">
              <td colSpan={4} className="px-3 py-2">Total de {pagination?.total ?? list.length} lote(s)</td>
              <td className="px-3 py-2 text-right font-mono">{stats.vales}</td>
              <td className="px-3 py-2 text-right font-mono">${fmt(stats.totalCobrado)}</td>
              <td className="px-3 py-2 text-right font-mono">${fmt(stats.totalLiquidado)}</td>
              <td colSpan={3} />
            </tr></tfoot>
          )}
        </table>
      </div>
      <LoadMore pagination={pagination} loading={loading} onLoadMore={loadMore} count={list.length} />

      <Modal isOpen={!!viewItem} onClose={() => setViewItem(null)} title={viewItem ? `Lote ${nombreLote(viewItem)}` : ''} size="xl">
        {viewItem && (
          <div className="space-y-3 text-sm">
            <div className="grid grid-cols-2 md:grid-cols-4 gap-2">
              <div><span className="text-slate-500">Fecha:</span> {fmtDate(viewItem.desde)} - {fmtDate(viewItem.hasta)}</div>
              <div><span className="text-slate-500">Red:</span> {viewItem.red || '—'}</div>
              <div><span className="text-slate-500">POS:</span> {viewItem.pos || '—'}</div>
              <div><span className="text-slate-500">Estado:</span> {viewItem.estadoLabel}</div>
            </div>
            {!viewItem.recap && <p className="text-xs text-amber-700 bg-amber-50 border border-amber-200 rounded-lg px-3 py-2">Estos cobros se registraron sin N° de lote. Corrígelo desde el cierre de caja de cada venta («Corregir cobro») y pasarán a su lote.</p>}
            <div className="overflow-x-auto">
              <table className="tbl text-xs min-w-[720px]">
                <thead className="bg-slate-50"><tr>
                  <th className="px-2 py-1 text-left">Venta</th><th className="px-2 py-1 text-left">Factura</th>
                  <th className="px-2 py-1 text-left">Fecha</th><th className="px-2 py-1 text-left">Cliente</th>
                  <th className="px-2 py-1 text-left">Tipo</th><th className="px-2 py-1 text-left">Voucher</th>
                  <th className="px-2 py-1 text-left">Liquidación</th><th className="px-2 py-1 text-right">Monto</th>
                </tr></thead>
                <tbody>
                  {viewItem.vouchers.map((v) => (
                    <tr key={`${v.sale}:${v.paymentIndex ?? '*'}`} className="border-t">
                      <td className="px-2 py-1 font-mono"><Link to={`/ventas/${v.sale}`} className="text-sky-600 hover:underline">{v.saleNumber || 'Ver venta'}</Link></td>
                      <td className="px-2 py-1 font-mono">{v.factura || '—'}</td>
                      <td className="px-2 py-1">{fmtDate(v.date)}</td>
                      <td className="px-2 py-1">{v.clientName}</td>
                      <td className="px-2 py-1">{TIPO[v.tipo] || '—'}</td>
                      <td className="px-2 py-1 font-mono">{v.voucher || '—'}</td>
                      <td className="px-2 py-1 font-mono">{v.liquidacion || (v.importado ? 'Contífico' : 'Pendiente')}</td>
                      <td className="px-2 py-1 text-right font-mono">${fmt(v.monto)}</td>
                    </tr>
                  ))}
                </tbody>
                <tfoot><tr className="font-semibold border-t">
                  <td colSpan={7} className="px-2 py-1 text-right">{viewItem.vales} vale(s):</td>
                  <td className="px-2 py-1 text-right font-mono">${fmt(viewItem.totalCobrado)}</td>
                </tr></tfoot>
              </table>
            </div>
            {sePuedeLiquidar(viewItem) && (
              <div className="flex justify-end">
                <button type="button" onClick={() => liquidar(viewItem)} className="px-4 py-2 bg-emerald-600 text-white rounded-xl flex items-center gap-1.5"><HiOutlineCheckCircle /> Liquidar este lote</button>
              </div>
            )}
          </div>
        )}
      </Modal>
    </div>
  );
}
