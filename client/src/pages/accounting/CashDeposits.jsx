import { useEffect, useState } from 'react';
import api from '../../api/axios';
import useProgressiveList from '../../hooks/useProgressiveList';
import useDebounce from '../../hooks/useDebounce';
import LoadMore from '../../components/LoadMore';
import toast from 'react-hot-toast';
import Modal from '../../components/Modal';
import { HiOutlinePlus, HiOutlineBanknotes, HiOutlineEye, HiOutlineXMark, HiOutlineMagnifyingGlass } from 'react-icons/hi2';
import { fmt, fmtDate } from './_utils';
import { ecDayKey } from '../../utils/date';
import useDocDeepLink from '../../hooks/useDocDeepLink';
import SourceDocLink from '../../components/SourceDocLink';
import NuevoDeposito from './NuevoDeposito';
import DateInput from '../../components/DateInput';

/**
 * DEPÓSITOS DE EFECTIVO — el efectivo del mostrador que se lleva al banco.
 *
 * Cada depósito es un documento: fecha, banco, número de papeleta y el DETALLE de qué facturas
 * y cobros lo componen, y de qué caja salió cada uno (el alta está en NuevoDeposito.jsx).
 * Antes esto era un botón suelto en Caja que movía el dinero sin dejar rastro: no había forma
 * de ver los depósitos hechos ni de saber qué entró en cada uno.
 *
 * Solo entra dinero EN EFECTIVO: lo cobrado por transferencia ya está en el banco y lo de
 * tarjeta se acredita por la liquidación del adquirente.
 */
// Día en Ecuador: un documento de las 20:00 ya es del día siguiente en UTC.
const dia = (v) => fmtDate(ecDayKey(v));

/** Lo que aportó cada caja a un depósito. */
const porCaja = (d) => {
  const cajas = new Map();
  for (const i of d.items || []) {
    const nombre = i.cajaNombre || 'Sin caja';
    cajas.set(nombre, (cajas.get(nombre) || 0) + Number(i.amount || 0));
  }
  return [...cajas].sort((a, b) => a[0].localeCompare(b[0]));
};

export default function CashDeposits() {

  const [banks, setBanks] = useState([]);
  const [filtros, setFiltros] = useState({ startDate: '', endDate: '', q: '' });
  const [detail, setDetail] = useState(null);

  const [show, setShow] = useState(false);

  const search = useDebounce(filtros.q, 300);
  const { items: list, stats, pagination, loading, loadMore, reload: load } = useProgressiveList('/cash-deposits', { ...filtros, q: search });

  useEffect(() => { api.get('/banks/accounts').then((r) => setBanks(r.data || [])).catch(() => setBanks([])); }, []);

  const anular = async (d) => {
    const motivo = prompt(`Motivo de la anulación del depósito ${d.number}:`, '');
    if (motivo === null) return;
    try {
      await api.post(`/cash-deposits/${d._id}/void`, { reason: motivo });
      toast.success('Depósito anulado: los documentos vuelven a quedar pendientes');
      load();
      if (detail?._id === d._id) setDetail(null);
    } catch (e) { toast.error(e.response?.data?.message || 'Error'); }
  };

  const verDetalle = async (d) => {
    try { const r = await api.get(`/cash-deposits/${d._id}`); setDetail(r.data); }
    catch (e) { toast.error(e.response?.data?.message || 'Error'); }
  };

  // Deep-link desde el movimiento bancario o el asiento (?doc=<idDeposito>).
  useDocDeepLink((id) => verDetalle({ _id: id }));

  const totalListado = stats?.total || 0;

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between flex-wrap gap-2">
        <div>
          <h1 className="text-2xl font-bold text-slate-800 tracking-tight flex items-center gap-2">
            <HiOutlineBanknotes className="text-emerald-600" /> Depósitos
          </h1>
          <p className="text-sm text-slate-500">Efectivo del mostrador llevado al banco, con su papeleta y el detalle de qué facturas lo componen.</p>
        </div>
        <button onClick={() => setShow(true)} className="px-4 py-2 bg-emerald-600 text-white rounded-xl shadow-sm shadow-emerald-600/20 flex items-center gap-2"><HiOutlinePlus /> Nuevo depósito</button>
      </div>

      <div className="bg-white rounded-2xl shadow-md shadow-slate-200/60 p-3 flex flex-wrap gap-2 items-end">
        <label className="text-xs text-slate-500">Desde
          <DateInput value={filtros.startDate} onChange={(e) => setFiltros({ ...filtros, startDate: e.target.value })} className="mt-1 block border border-slate-200 rounded-xl px-3 py-2 text-sm" />
        </label>
        <label className="text-xs text-slate-500">Hasta
          <DateInput value={filtros.endDate} onChange={(e) => setFiltros({ ...filtros, endDate: e.target.value })} className="mt-1 block border border-slate-200 rounded-xl px-3 py-2 text-sm" />
        </label>
        <label className="text-xs text-slate-500 flex-1 min-w-[220px]">Buscar
          <div className="relative mt-1">
            <HiOutlineMagnifyingGlass className="absolute left-2.5 top-1/2 -translate-y-1/2 text-slate-400" />
            <input value={filtros.q} onChange={(e) => setFiltros({ ...filtros, q: e.target.value })} placeholder="Nº de depósito o papeleta…" className="w-full border border-slate-200 rounded-xl pl-8 pr-3 py-2 text-sm" />
          </div>
        </label>
      </div>

      <div className="bg-white rounded-2xl shadow-md shadow-slate-200/60 overflow-x-auto">
        <table className="tbl">
          <thead className="bg-emerald-50 text-xs uppercase"><tr>
            <th className="px-3 py-2 text-left">Número</th><th className="px-3 py-2 text-left">Fecha</th>
            <th className="px-3 py-2 text-left">Banco</th><th className="px-3 py-2 text-left">Papeleta</th>
            <th className="px-3 py-2 text-left">Cajas</th>
            <th className="px-3 py-2 text-center">Documentos</th><th className="px-3 py-2 text-right">Valor</th>
            <th className="px-3 py-2 text-center">Estado</th><th></th>
          </tr></thead>
          <tbody>
            {list.map((d) => (
              <tr key={d._id} className={`border-t ${d.status === 'ANULADO' ? 'text-slate-400 line-through' : ''}`}>
                <td className="px-3 py-2 font-mono">
                  <button onClick={() => verDetalle(d)} className="text-emerald-700 hover:underline bg-transparent border-none cursor-pointer p-0">{d.number}</button>
                </td>
                <td className="px-3 py-2">{dia(d.date)}</td>
                <td className="px-3 py-2 text-xs">{d.bankAccount?.name || '—'}</td>
                <td className="px-3 py-2 font-mono text-xs">{d.voucherNumber}</td>
                <td className="px-3 py-2 text-xs">{porCaja(d).map(([nombre]) => nombre).join(', ') || '—'}</td>
                <td className="px-3 py-2 text-center text-xs">{d.items?.length || 0}</td>
                <td className="px-3 py-2 text-right font-mono font-semibold">${fmt(d.total)}</td>
                <td className="px-3 py-2 text-center text-[11px]">
                  {d.status === 'ANULADO'
                    ? <span className="px-2 py-0.5 rounded-full bg-rose-100 text-rose-700">Anulado</span>
                    : <span className="px-2 py-0.5 rounded-full bg-emerald-100 text-emerald-700">Registrado</span>}
                </td>
                <td className="px-3 py-2 text-right flex gap-1 justify-end">
                  <button onClick={() => verDetalle(d)} className="text-blue-600" title="Ver detalle"><HiOutlineEye className="w-4 h-4" /></button>
                  {d.status !== 'ANULADO' && <button onClick={() => anular(d)} className="text-rose-600" title="Anular"><HiOutlineXMark className="w-4 h-4" /></button>}
                </td>
              </tr>
            ))}
            {!list.length && (
              <tr><td colSpan={9} className="px-3 py-8 text-center text-slate-400">
                No hay depósitos con estos filtros. Con «Nuevo depósito» se listan las facturas y cobros en efectivo pendientes de llevar al banco.
              </td></tr>
            )}
          </tbody>
          {!!list.length && (
            <tfoot><tr className="border-t bg-slate-50 font-semibold">
              <td colSpan={6} className="px-3 py-2 text-right text-xs">Total depositado ({pagination?.total || 0}):</td>
              <td className="px-3 py-2 text-right font-mono">${fmt(totalListado)}</td>
              <td colSpan={2}></td>
            </tr></tfoot>
          )}
        </table>
      </div>

      <LoadMore pagination={pagination} loading={loading} onLoadMore={loadMore} count={list.length} />
      {show && <NuevoDeposito banks={banks} onClose={() => setShow(false)} onSaved={() => { setShow(false); load(); }} />}

      {/* Detalle */}
      <Modal isOpen={!!detail} onClose={() => setDetail(null)} title={`Depósito ${detail?.number || ''}`} size="lg">
        {detail && (
          <div className="space-y-3 text-sm">
            <div className="flex flex-wrap gap-x-5 gap-y-1">
              <span><b>Fecha:</b> {dia(detail.date)}</span>
              <span><b>Banco:</b> {detail.bankAccount?.name}{detail.bankAccount?.bank ? ` (${detail.bankAccount.bank})` : ''}</span>
              <span><b>Papeleta:</b> {detail.voucherNumber}</span>
              <span><b>Estado:</b> {detail.status}</span>
            </div>
            {detail.description && <p className="text-slate-600">{detail.description}</p>}
            {detail.items?.length > 0 && (
              <p className="text-xs text-slate-600 flex flex-wrap gap-x-5 gap-y-1">
                {porCaja(detail).map(([nombre, total]) => <span key={nombre}><b>{nombre}:</b> ${fmt(total)}</span>)}
              </p>
            )}
            <div className="border rounded-lg overflow-hidden">
              <table className="tbl text-xs">
                <thead className="bg-slate-100"><tr>
                  <th className="px-2 py-1 text-left">Documento</th><th className="px-2 py-1 text-left">Fecha</th>
                  <th className="px-2 py-1 text-left">Caja</th>
                  <th className="px-2 py-1 text-left">Cliente</th><th className="px-2 py-1 text-right">Efectivo</th>
                </tr></thead>
                <tbody>
                  {(detail.items || []).map((i, idx) => (
                    <tr key={idx} className="border-t">
                      {/* Cada documento del depósito lleva a su venta o cobro:
                          es la única forma de cuadrar la papeleta contra el origen. */}
                      <td className="px-2 py-1 font-mono">
                        <SourceDocLink model={i.sourceSale ? 'Sale' : i.docModel} id={i.sourceSale || i.docRef} number={i.number} />
                        <span className="text-slate-400 ml-1">{i.docModel === 'Sale' ? 'venta' : 'cobro'}</span>
                      </td>
                      <td className="px-2 py-1">{dia(i.docDate)}</td>
                      <td className="px-2 py-1">{i.cajaNombre || '—'}</td>
                      <td className="px-2 py-1">{i.party || '—'}</td>
                      <td className="px-2 py-1 text-right font-mono">${fmt(i.amount)}</td>
                    </tr>
                  ))}
                </tbody>
                <tfoot><tr className="bg-slate-50 font-semibold"><td colSpan={4} className="px-2 py-1 text-right">Total</td><td className="px-2 py-1 text-right font-mono">${fmt(detail.total)}</td></tr></tfoot>
              </table>
            </div>
            {detail.status === 'ANULADO' && detail.voidReason && (
              <p className="text-xs text-rose-600">Anulado: {detail.voidReason}</p>
            )}
          </div>
        )}
      </Modal>
    </div>
  );
}
