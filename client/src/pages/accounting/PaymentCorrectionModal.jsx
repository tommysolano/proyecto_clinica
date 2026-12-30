import { useEffect, useState } from 'react';
import toast from 'react-hot-toast';
import { HiOutlineArrowsUpDown, HiOutlinePlus, HiOutlineTrash } from 'react-icons/hi2';
import api from '../../api/axios';
import Modal from '../../components/Modal';
import { newIdempotencyKey } from '../../utils/idempotency';

const METHODS = { efectivo: 'Efectivo', tarjeta: 'Tarjeta', transferencia: 'Transferencia', credito: 'Crédito', anticipo: 'Anticipo' };
const EDITABLES = ['efectivo', 'tarjeta', 'transferencia'];
const MAX_COBROS = 20;
const inputClass = 'w-full border border-slate-300 rounded-lg p-2 mt-1 bg-white';
const amount = (v) => `$${Number(v || 0).toFixed(2)}`;
const cents = (v) => Math.round((Number(v) || 0) * 100);
const initial = (p) => ({ method: p.method, amount: Number(p.amount || 0).toFixed(2), bankAccount: p.bankAccount || '', reference: p.reference || '',
  creditCard: p.creditCard || '', cardType: p.cardTypeSnapshot || 'CREDITO', cardPos: p.cardPos || '',
  cardLote: p.cardLote || '', cardVoucher: p.cardVoucher || '', cardDeferredType: p.cardDeferredType || 'CORRIENTE',
  cardDeferredMonths: p.cardDeferredMonths || 0 });
const editable = (p) => EDITABLES.includes(p.method) && p.amount > 0;
const reparto = (payments) => payments.map((p) => `${METHODS[p.method] || p.method} ${amount(p.amount)}`).join(' + ');

/** Un cobro del reparto: método, importe y los datos propios del método. */
function Cobro({ form, numero, data, onChange, onRemove }) {
  const set = (key, value) => onChange({ ...form, [key]: value });
  const card = data.cards.find((c) => c._id === form.creditCard);
  return (
    <div className="border border-slate-200 rounded-xl p-3 space-y-3" role="group" aria-label={`Cobro ${numero}`}>
      <div className="flex items-end gap-2 sm:gap-3">
        <label className="block text-sm flex-1 min-w-0">Método
          <select className={inputClass} value={form.method} onChange={(e) => set('method', e.target.value)}>
            {EDITABLES.map((method) => <option key={method} value={method}>{METHODS[method]}</option>)}
          </select>
        </label>
        <label className="block text-sm w-24 sm:w-32 shrink-0">Importe
          <input required type="number" inputMode="decimal" min="0.01" step="0.01" className={`${inputClass} text-right font-mono`}
            value={form.amount} onChange={(e) => set('amount', e.target.value)} />
        </label>
        {onRemove && <button type="button" onClick={onRemove} title="Quitar este cobro" aria-label={`Quitar cobro ${numero}`}
          className="p-2 mb-0.5 text-slate-400 hover:text-rose-600"><HiOutlineTrash className="w-5 h-5" /></button>}
      </div>
      {form.method === 'transferencia' && <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
        <label className="block text-sm">Cuenta bancaria
          <select required className={inputClass} value={form.bankAccount} onChange={(e) => set('bankAccount', e.target.value)}>
            <option value="">Selecciona una cuenta</option>
            {data.banks.map((b) => <option key={b._id} value={b._id}>{b.name} · {b.bank} · {b.accountNumber}</option>)}
          </select>
        </label>
        <label className="block text-sm">Referencia de transferencia<input required maxLength={200} className={inputClass} value={form.reference} onChange={(e) => set('reference', e.target.value)} /></label>
      </div>}
      {form.method === 'tarjeta' && <>
        <label className="block text-sm">Tarjeta / adquirente
          <select required className={inputClass} value={form.creditCard} onChange={(e) => {
            const chosen = data.cards.find((c) => c._id === e.target.value);
            onChange({ ...form, creditCard: e.target.value, cardPos: '', cardType: chosen?.accountType || 'CREDITO' });
          }}>
            <option value="">Selecciona una tarjeta</option>
            {data.cards.map((c) => <option key={c._id} value={c._id}>{c.name}</option>)}
          </select>
        </label>
        <div className="grid grid-cols-2 gap-3">
          <label className="block text-sm">Tipo<select className={inputClass} value={form.cardType} onChange={(e) => set('cardType', e.target.value)}><option value="CREDITO">Crédito</option><option value="DEBITO">Débito</option><option value="CORRIENTE">Corriente</option></select></label>
          <label className="block text-sm">POS<select className={inputClass} value={form.cardPos} onChange={(e) => set('cardPos', e.target.value)}><option value="">Sin POS</option>{card?.pos.filter((p) => p.active).map((p) => <option key={p._id} value={p._id}>{p.name || p.code}</option>)}</select></label>
          <label className="block text-sm">Lote<input maxLength={100} className={inputClass} value={form.cardLote} onChange={(e) => set('cardLote', e.target.value)} /></label>
          <label className="block text-sm">Voucher<input maxLength={100} className={inputClass} value={form.cardVoucher} onChange={(e) => set('cardVoucher', e.target.value)} /></label>
        </div>
        {form.cardType !== 'DEBITO' && <div className="grid grid-cols-2 gap-3">
          <label className="block text-sm">Modalidad<select className={inputClass} value={form.cardDeferredType} onChange={(e) => set('cardDeferredType', e.target.value)}><option value="CORRIENTE">Corriente</option><option value="SIN_INTERES">Diferido sin interés</option><option value="CON_INTERES">Diferido con interés</option></select></label>
          {form.cardDeferredType !== 'CORRIENTE' && <label className="block text-sm">Meses<input required type="number" min="1" max="48" step="1" className={inputClass} value={form.cardDeferredMonths} onChange={(e) => set('cardDeferredMonths', e.target.value)} /></label>}
        </div>}
      </>}
    </div>
  );
}

export default function PaymentCorrectionModal({ closingId, saleId, onClose, onSaved }) {
  const [data, setData] = useState(null);
  const [error, setError] = useState('');
  // Cada fila: { key, index (posición del cobro original, o null si es nuevo), form, original }.
  const [rows, setRows] = useState([]);
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [operationId] = useState(newIdempotencyKey);
  const path = `/cash-closings/${closingId}/sales/${saleId}/payment-method`;

  useEffect(() => {
    let active = true;
    api.get(path).then(({ data: result }) => {
      if (!active) return;
      setData(result);
      setRows(result.payments.map((p, index) => ({ p, index })).filter(({ p }) => editable(p))
        .map(({ p, index }) => ({ key: `o${index}`, index, form: initial(p), original: JSON.stringify(initial(p)) })));
    }).catch((e) => { if (active) setError(e.response?.data?.message || 'No se pudo cargar el cobro'); });
    return () => { active = false; };
  }, [path]);

  const cobrado = (data?.payments || []).filter(editable).reduce((sum, p) => sum + cents(p.amount), 0);
  const fijos = (data?.payments || []).filter((p) => !editable(p) && p.amount > 0);
  const falta = cobrado - rows.reduce((sum, r) => sum + cents(r.form.amount), 0);
  const sinCambios = rows.length === (data?.payments || []).filter(editable).length
    && rows.every((r) => r.index !== null && JSON.stringify(r.form) === r.original);

  const change = (key, form) => setRows((old) => old.map((r) => (r.key === key ? { ...r, form } : r)));
  const add = () => setRows((old) => [...old, { key: newIdempotencyKey(), index: null, original: '',
    form: { ...initial({ method: EDITABLES.find((m) => !old.some((r) => r.form.method === m)) || 'efectivo' }), amount: falta > 0 ? (falta / 100).toFixed(2) : '' } }]);
  const swap = () => setRows(([a, b]) => [{ ...a, form: { ...a.form, amount: b.form.amount } }, { ...b, form: { ...b.form, amount: a.form.amount } }]);

  const save = async (event) => {
    event.preventDefault();
    if (busy || falta !== 0 || sinCambios) return;
    setBusy(true);
    setError('');
    try {
      await api.post(path, {
        // Lo que no se tocó viaja solo con su posición: el servidor lo deja exactamente como está.
        payments: rows.map(({ index, form, original }) => (index !== null && JSON.stringify(form) === original ? { keepIndex: index }
          : { ...form, amount: cents(form.amount) / 100, cardDeferredMonths: Number(form.cardDeferredMonths) })),
        expectedRevision: data.revision, reason, operationId });
      toast.success('Cobro corregido');
      onSaved();
    } catch (e) { setError(e.response?.data?.message || 'No se pudo corregir el cobro'); }
    finally { setBusy(false); }
  };

  return (
    <Modal isOpen onClose={() => { if (!busy) onClose(); }} title={`Corregir cobro${data ? ` · ${data.saleNumber}` : ''}`} size="lg">
      <p className="text-sm text-slate-600 mb-4">Corrige con qué métodos se recibió el dinero y cuánto fue en cada uno. El total cobrado no cambia y la factura emitida se conserva.</p>
      {error && <p role="alert" className="bg-rose-50 text-rose-700 p-3 rounded-lg mb-3">{error}</p>}
      {!data ? <p className="text-sm text-slate-500">{error ? 'Cierra esta ventana y vuelve a intentar.' : 'Cargando cobros…'}</p> : (
        <>
          {data.boxStatus === 'CERRADO' && <p className="bg-amber-50 text-amber-800 p-3 rounded-lg text-sm mb-4">Esta caja está cerrada. Se recalcularán sus totales y diferencia conservando el efectivo contado.</p>}
          <form onSubmit={save} className="space-y-4">
            <fieldset disabled={busy} className="space-y-4 disabled:opacity-60">
              {cobrado > 0 ? <>
                {rows.map((r, i) => <Cobro key={r.key} numero={i + 1} form={r.form} data={data} onChange={(form) => change(r.key, form)}
                  onRemove={rows.length > 1 ? () => setRows((old) => old.filter((x) => x.key !== r.key)) : null} />)}
                <div className="flex flex-wrap gap-2">
                  {rows.length < MAX_COBROS && <button type="button" onClick={add} className="btn-secondary inline-flex items-center gap-1.5 text-sm"><HiOutlinePlus className="w-4 h-4" /> Añadir método de cobro</button>}
                  {rows.length === 2 && <button type="button" onClick={swap} className="btn-secondary inline-flex items-center gap-1.5 text-sm"><HiOutlineArrowsUpDown className="w-4 h-4" /> Intercambiar importes</button>}
                </div>
                <div className={`rounded-lg p-3 text-sm ${falta === 0 ? 'bg-emerald-50 text-emerald-800' : 'bg-amber-50 text-amber-800'}`} aria-live="polite">
                  Total cobrado: <b>{amount(cobrado / 100)}</b>
                  {falta > 0 && <> · Falta repartir <b>{amount(falta / 100)}</b></>}
                  {falta < 0 && <> · Te pasas por <b>{amount(-falta / 100)}</b></>}
                </div>
                {fijos.length > 0 && <p className="text-xs text-slate-500">{reparto(fijos)} no se modifica aquí: los créditos y anticipos se corrigen desde sus documentos de origen.</p>}
                <label className="block text-sm">Motivo de la corrección<textarea required minLength={5} maxLength={1000} rows={3} className={inputClass} value={reason} onChange={(e) => setReason(e.target.value)} placeholder="Ej.: Se registraron al revés los valores de tarjeta y efectivo" /></label>
              </> : <p className="text-sm text-amber-700">Los créditos y anticipos se corrigen desde sus documentos de origen.</p>}
              <div className="flex justify-end gap-3"><button type="button" className="btn-secondary" onClick={onClose}>Cancelar</button>{cobrado > 0 && <button type="submit" disabled={falta !== 0 || sinCambios} className="btn-primary disabled:opacity-50">{busy ? 'Guardando…' : 'Guardar corrección'}</button>}</div>
            </fieldset>
          </form>
          {!!data.history?.length && <div className="mt-6 border-t border-slate-200 pt-4"><h3 className="font-semibold text-sm mb-2">Historial de correcciones</h3><ul className="space-y-3 text-sm">{data.history.map((h, i) => <li key={h._id || i} className="bg-slate-50 rounded-lg p-3"><div>{new Date(h.at).toLocaleString('es-EC', { timeZone: 'America/Guayaquil' })} · {h.byName || 'Usuario registrado'}</div><div className="font-medium">{reparto(h.beforePayments || [h.before])} → {reparto(h.afterPayments || [h.after])}</div><p>{h.reason}</p></li>)}</ul></div>}
        </>
      )}
    </Modal>
  );
}
