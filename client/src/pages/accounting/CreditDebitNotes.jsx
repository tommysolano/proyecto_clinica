import { useState } from 'react';
import useProgressiveList from '../../hooks/useProgressiveList';
import LoadMore from '../../components/LoadMore';
import api from '../../api/axios';
import toast from 'react-hot-toast';
import Modal from '../../components/Modal';
import Field from '../../components/Field';
import DateInput from '../../components/DateInput';
import useDebounce from '../../hooks/useDebounce';
import RowMenu from '../../components/RowMenu';
import JournalEntryViewModal from '../../components/JournalEntryViewModal';
import { HiOutlinePlus, HiOutlineDocumentMinus, HiOutlineDocumentText, HiOutlineArrowPath, HiOutlineNoSymbol, HiOutlinePrinter } from 'react-icons/hi2';
import { fmt, fmtDate, RET_ESTADO_LABEL } from './_utils';
import { ecDayKey } from '../../utils/date';
import NotaCreditoCliente from './NotaCreditoCliente';
import NotaProveedor from './NotaProveedor';

const FILTROS = [['', 'Todas'], ['EMITIDA', 'A clientes'], ['RECIBIDA', 'De proveedores']];
const SIN_FILTROS = { startDate: '', endDate: '', contraparte: '', numero: '' };
const CAMPO = 'mt-1 block w-full border border-slate-200 bg-white rounded-xl px-3 py-2 text-sm';
const COLOR = {
  AUTORIZADO: 'bg-emerald-100 text-emerald-800', ANULADA: 'bg-slate-200 text-slate-600',
  NO_AUTORIZADO: 'bg-rose-100 text-rose-700', DEVUELTA: 'bg-rose-100 text-rose-700', ERROR: 'bg-rose-100 text-rose-700',
  EN_COLA: 'bg-amber-100 text-amber-800', RECIBIDA: 'bg-amber-100 text-amber-800', EN_PROCESO: 'bg-amber-100 text-amber-800',
};
const PENDIENTES = ['EN_COLA', 'RECIBIDA', 'EN_PROCESO'];

const esElectronica = (n) => n.kind === 'NC' && n.direction === 'EMITIDA' && n.refModel === 'Invoice' && !n.sourceModel;
const estadoDe = (n) => (esElectronica(n) && n.estado === 'REGISTRADA' ? 'Sin enviar al SRI' : RET_ESTADO_LABEL[n.estado] || n.estado);

export default function CreditDebitNotes() {
  const [direction, setDirection] = useState('');
  const [filtros, setFiltros] = useState(SIN_FILTROS);
  const filtrar = (campo) => (e) => setFiltros({ ...filtros, [campo]: e.target.value });
  const contraparte = useDebounce(filtros.contraparte.trim(), 350);
  const numero = useDebounce(filtros.numero.trim(), 350);
  const params = Object.fromEntries(Object.entries({ direction, startDate: filtros.startDate, endDate: filtros.endDate, contraparte, numero }).filter(([, v]) => v));
  const hayFiltros = Object.values(filtros).some(Boolean);
  const { items: list, loading, reload: load, pagination, loadMore } = useProgressiveList('/credit-debit-notes', params);
  const [nueva, setNueva] = useState('');
  const [viewEntry, setViewEntry] = useState(null);
  const [anular, setAnular] = useState(null); // { note, motivo, enSri }
  const [ocupada, setOcupada] = useState('');

  const enviar = async (n) => {
    setOcupada(n._id);
    try {
      const { data } = await api.post(`/credit-debit-notes/${n._id}/emit`, {}, { timeout: 90000 });
      if (data.note.estado === 'AUTORIZADO') toast.success(data.message);
      else toast(data.message, { icon: '⚠️', duration: 8000 });
    } catch (err) { toast.error(err.response?.data?.message || 'Error al enviar la nota'); }
    setOcupada('');
    load();
  };

  const verPdf = async (n) => {
    setOcupada(n._id);
    try {
      const { data } = await api.get(`/credit-debit-notes/${n._id}/pdf`, { responseType: 'blob' });
      window.open(URL.createObjectURL(new Blob([data], { type: 'application/pdf' })), '_blank');
    } catch { toast.error('No se pudo generar el PDF'); }
    setOcupada('');
  };

  const confirmarAnulacion = async (e) => {
    e.preventDefault();
    const { note, motivo, enSri } = anular;
    setOcupada(note._id);
    try {
      await api.post(`/credit-debit-notes/${note._id}/void`, { motivo, anuladaEnSri: enSri });
      toast.success('Nota anulada');
      setAnular(null);
      load();
    } catch (err) { toast.error(err.response?.data?.message || 'Error al anular', { duration: 7000 }); }
    setOcupada('');
  };

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="text-2xl font-bold text-slate-800 tracking-tight flex items-center gap-2"><HiOutlineDocumentMinus className="text-emerald-600" /> Notas de Crédito / Débito</h1>
        <div className="flex flex-wrap gap-2">
          <button onClick={() => setNueva('proveedor')} className="px-4 py-2 bg-white border border-slate-200 text-slate-700 rounded-xl">Nota de un proveedor</button>
          <button onClick={() => setNueva('cliente')} className="px-4 py-2 bg-emerald-600 text-white rounded-xl shadow-sm shadow-emerald-600/20 flex items-center gap-2"><HiOutlinePlus /> Nota de crédito a un cliente</button>
        </div>
      </div>

      <div className="flex flex-wrap items-end gap-x-4 gap-y-3">
        <div className="flex gap-1">
          {FILTROS.map(([valor, texto]) => (
            <button key={valor} onClick={() => setDirection(valor)} aria-pressed={direction === valor}
              className={`px-3 py-2 text-sm rounded-lg ${direction === valor ? 'bg-emerald-600 text-white' : 'text-slate-600 hover:bg-slate-100'}`}>{texto}</button>
          ))}
        </div>
        <div className="grid grid-cols-2 sm:flex sm:flex-wrap items-end gap-2 flex-1 min-w-full xl:min-w-0">
          <label className="text-xs text-slate-500 sm:w-36">Desde
            <DateInput value={filtros.startDate} onChange={filtrar('startDate')} className={CAMPO} />
          </label>
          <label className="text-xs text-slate-500 sm:w-36">Hasta
            <DateInput value={filtros.endDate} onChange={filtrar('endDate')} className={CAMPO} />
          </label>
          <label className="text-xs text-slate-500 col-span-2 sm:flex-1 sm:min-w-[180px]">Cliente o proveedor
            <input value={filtros.contraparte} onChange={filtrar('contraparte')} placeholder="Nombre, cédula o RUC" className={CAMPO} />
          </label>
          <label className="text-xs text-slate-500 col-span-2 sm:w-44">Número de nota
            <input value={filtros.numero} onChange={filtrar('numero')} placeholder="Ej: 001-002-7" className={CAMPO} />
          </label>
          {hayFiltros && <button onClick={() => setFiltros(SIN_FILTROS)} className="px-3 py-2 text-sm bg-slate-200 text-slate-700 rounded-xl">Limpiar</button>}
        </div>
      </div>

      <div className="bg-white rounded-2xl shadow-md shadow-slate-200/60 overflow-x-auto">
        <table className="tbl">
          <thead className="bg-emerald-50 text-xs uppercase"><tr>
            <th className="px-2 md:px-3 py-2 text-left">Nota</th><th className="px-2 md:px-3 py-2 text-left">Cliente / proveedor</th>
            <th className="px-2 md:px-3 py-2 text-left hidden md:table-cell">Documento que afecta</th><th className="px-2 md:px-3 py-2 text-left hidden md:table-cell">Fecha</th>
            <th className="px-2 md:px-3 py-2 text-right">Total</th><th className="px-2 md:px-3 py-2 text-left">Estado</th><th className="px-2 md:px-3 py-2"></th>
          </tr></thead>
          <tbody>
            {list.map((n) => {
              const electronica = esElectronica(n);
              const reenviable = electronica && !['AUTORIZADO', 'ANULADA'].includes(n.estado);
              return (
                <tr key={n._id} className="border-t">
                  <td className="px-2 md:px-3 py-2">
                    <div className="font-mono text-xs">{n.serie || 'Sin número'}</div>
                    <div className="text-[11px] text-slate-500">{n.kind === 'NC' ? 'Crédito' : 'Débito'} {n.direction === 'EMITIDA' ? 'a cliente' : 'de proveedor'}</div>
                  </td>
                  <td className="px-2 md:px-3 py-2 text-sm">{n.contraparte || '—'}</td>
                  <td className="px-2 md:px-3 py-2 font-mono text-xs hidden md:table-cell">{n.serieAfecta || '—'}</td>
                  <td className="px-2 md:px-3 py-2 text-sm hidden md:table-cell">{fmtDate(ecDayKey(n.fechaEmision))}</td>
                  <td className="px-2 md:px-3 py-2 text-right font-mono">{fmt(n.total)}</td>
                  <td className="px-2 md:px-3 py-2">
                    <span className={`inline-block px-2 py-0.5 rounded-md text-xs ${COLOR[n.estado] || 'bg-slate-100 text-slate-700'}`}>{estadoDe(n)}</span>
                    {n.errorUltimo && n.estado !== 'ANULADA' && <div className="text-[11px] text-rose-600 max-w-xs mt-1">{n.errorUltimo}</div>}
                  </td>
                  <td className="px-2 md:px-3 py-2">
                    <div className="flex items-center justify-end gap-1">
                      {reenviable && (
                        <button disabled={ocupada === n._id} onClick={() => enviar(n)} className="px-2.5 py-1 text-xs bg-emerald-600 text-white rounded-lg disabled:opacity-50 inline-flex items-center gap-1">
                          <HiOutlineArrowPath className="w-3.5 h-3.5" /> {n.estado === 'REGISTRADA' ? 'Enviar al SRI' : 'Reintentar'}
                        </button>
                      )}
                      <RowMenu items={[
                        { key: 'pdf', label: 'Ver PDF', icon: HiOutlinePrinter, onClick: () => verPdf(n), hidden: !electronica || !n.claveAcceso },
                        { key: 'asiento', label: 'Ver asiento contable', icon: HiOutlineDocumentText, onClick: () => setViewEntry(n) },
                        { key: 'anular', label: 'Anular', icon: HiOutlineNoSymbol, danger: true, onClick: () => setAnular({ note: n, motivo: '', enSri: false }),
                          hidden: n.estado === 'ANULADA' || !!n.sourceModel || (electronica && PENDIENTES.includes(n.estado)) },
                      ]} />
                    </div>
                  </td>
                </tr>
              );
            })}
            {!loading && !list.length && <tr><td colSpan={7} className="px-3 py-8 text-center text-sm text-slate-500">{hayFiltros ? 'No hay notas con esos filtros.' : 'No hay notas registradas.'}</td></tr>}
          </tbody>
        </table>
      </div>

      <LoadMore pagination={pagination} loading={loading} onLoadMore={loadMore} count={list.length} />

      <NotaCreditoCliente isOpen={nueva === 'cliente'} onClose={() => setNueva('')} onDone={load} />
      <NotaProveedor isOpen={nueva === 'proveedor'} onClose={() => setNueva('')} onDone={load} />

      <Modal isOpen={!!anular} onClose={() => setAnular(null)} title={`Anular la nota ${anular?.note.serie || ''}`}>
        {anular && (
          <form onSubmit={confirmarAnulacion} className="space-y-4">
            <p className="text-sm text-slate-600">
              Se deshace todo lo que hizo la nota: el asiento{anular.note.direction === 'EMITIDA' ? ', el saldo del cliente y lo que volvió al inventario.' : ' y el saldo del proveedor.'}
            </p>
            <Field label="Motivo" required>
              <input required minLength={5} value={anular.motivo} onChange={(e) => setAnular({ ...anular, motivo: e.target.value })} className="w-full border border-slate-200 rounded-xl px-3.5 py-2.5" />
            </Field>
            {electronicaAutorizada(anular.note) && (
              <label className="flex items-start gap-2 text-sm text-slate-700">
                <input type="checkbox" required checked={anular.enSri} onChange={(e) => setAnular({ ...anular, enSri: e.target.checked })} className="mt-1" />
                Ya la anulé en el portal del SRI. El sistema no puede hacerlo por mí.
              </label>
            )}
            <div className="flex justify-end gap-2">
              <button type="button" onClick={() => setAnular(null)} className="px-4 py-2 bg-slate-200 rounded-xl">Cancelar</button>
              <button disabled={ocupada === anular.note._id} className="px-4 py-2 bg-rose-600 text-white rounded-xl disabled:opacity-50">Anular nota</button>
            </div>
          </form>
        )}
      </Modal>

      <JournalEntryViewModal
        isOpen={!!viewEntry}
        onClose={() => setViewEntry(null)}
        source={viewEntry ? { model: 'CreditDebitNote', ref: viewEntry._id } : null}
        title={`Asiento de la nota ${viewEntry?.serie || ''}`}
      />
    </div>
  );
}

const electronicaAutorizada = (n) => esElectronica(n) && n.estado === 'AUTORIZADO';
