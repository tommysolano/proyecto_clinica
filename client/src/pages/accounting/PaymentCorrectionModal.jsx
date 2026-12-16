import { useEffect, useState } from 'react';
import toast from 'react-hot-toast';
import api from '../../api/axios';
import Modal from '../../components/Modal';
import { newIdempotencyKey } from '../../utils/idempotency';

const METHODS = { efectivo: 'Efectivo', tarjeta: 'Tarjeta', transferencia: 'Transferencia', credito: 'Crédito', anticipo: 'Anticipo' };
const inputClass = 'w-full border border-slate-300 rounded-lg p-2 mt-1 bg-white';
const amount = (v) => `$${Number(v || 0).toFixed(2)}`;
const initial = (p) => ({ method: p.method, bankAccount: p.bankAccount || '', reference: p.reference || '',
  creditCard: p.creditCard || '', cardType: p.cardTypeSnapshot || 'CREDITO', cardPos: p.cardPos || '',
  cardLote: p.cardLote || '', cardVoucher: p.cardVoucher || '', cardDeferredType: p.cardDeferredType || 'CORRIENTE',
  cardDeferredMonths: p.cardDeferredMonths || 0 });

export default function PaymentCorrectionModal({ closingId, saleId, onClose, onSaved }) {
  const [data, setData] = useState(null);
  const [error, setError] = useState('');
  const [index, setIndex] = useState(0);
  const [form, setForm] = useState({});
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [operationId] = useState(newIdempotencyKey);
  const path = `/cash-closings/${closingId}/sales/${saleId}/payment-method`;

  useEffect(() => {
    let active = true;
    api.get(path).then(({ data: result }) => {
      if (!active) return;
      setData(result);
      const first = result.payments.findIndex((p) => ['efectivo', 'tarjeta', 'transferencia'].includes(p.method));
      setIndex(first < 0 ? 0 : first);
      setForm(initial(result.payments[first < 0 ? 0 : first] || {}));
    }).catch((e) => { if (active) setError(e.response?.data?.message || 'No se pudo cargar el cobro'); });
    return () => { active = false; };
  }, [path]);

  const set = (key, value) => setForm((old) => ({ ...old, [key]: value }));
  const card = data?.cards.find((c) => c._id === form.creditCard);
  const selected = data?.payments[index];
  const editable = selected && ['efectivo', 'tarjeta', 'transferencia'].includes(selected.method);
  const save = async (event) => {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      await api.post(path, { ...form, cardDeferredMonths: Number(form.cardDeferredMonths), paymentIndex: index,
        expectedRevision: data.revision, reason, operationId });
      toast.success('Método de cobro corregido');
      onSaved();
    } catch (e) { setError(e.response?.data?.message || 'No se pudo corregir el cobro'); }
    finally { setBusy(false); }
  };

  return (
    <Modal isOpen onClose={() => { if (!busy) onClose(); }} title={`Corregir cobro${data ? ` · ${data.saleNumber}` : ''}`} size="lg">
      <p className="text-sm text-slate-600 mb-4">Corrige el medio con el que se recibió el dinero. La factura emitida se conserva y el importe del cobro permanece igual.</p>
      {error && <p role="alert" className="bg-rose-50 text-rose-700 p-3 rounded-lg mb-3">{error}</p>}
      {!data ? <p className="text-sm text-slate-500">{error ? 'Cierra esta ventana y vuelve a intentar.' : 'Cargando cobros…'}</p> : (
        <>
          {data.boxStatus === 'CERRADO' && <p className="bg-amber-50 text-amber-800 p-3 rounded-lg text-sm mb-4">Esta caja está cerrada. Se recalcularán sus totales y diferencia conservando el efectivo contado.</p>}
          <form onSubmit={save} className="space-y-4">
            <fieldset disabled={busy} className="space-y-4 disabled:opacity-60">
              <label className="block text-sm">Cobro que deseas corregir
                <select className={inputClass} value={index} onChange={(e) => { const i = Number(e.target.value); setIndex(i); setForm(initial(data.payments[i])); }}>
                  {data.payments.map((p, i) => <option key={i} value={i}>{i + 1}. {METHODS[p.method] || p.method} · {amount(p.amount)}</option>)}
                </select>
              </label>
              {editable ? <>
                <p className="text-sm font-semibold">Importe: {amount(selected.amount)}</p>
                <label className="block text-sm">Método correcto
                  <select className={inputClass} value={form.method} onChange={(e) => set('method', e.target.value)}>
                    {['efectivo', 'tarjeta', 'transferencia'].map((method) => <option key={method} value={method}>{METHODS[method]}</option>)}
                  </select>
                </label>
                {form.method === 'transferencia' && <>
                  <label className="block text-sm">Cuenta bancaria
                    <select required className={inputClass} value={form.bankAccount} onChange={(e) => set('bankAccount', e.target.value)}>
                      <option value="">Selecciona una cuenta</option>
                      {data.banks.map((b) => <option key={b._id} value={b._id}>{b.name} · {b.bank} · {b.accountNumber}</option>)}
                    </select>
                  </label>
                  <label className="block text-sm">Referencia de transferencia<input required maxLength={200} className={inputClass} value={form.reference} onChange={(e) => set('reference', e.target.value)} /></label>
                </>}
                {form.method === 'tarjeta' && <>
                  <label className="block text-sm">Tarjeta / adquirente
                    <select required className={inputClass} value={form.creditCard} onChange={(e) => {
                      const chosen = data.cards.find((c) => c._id === e.target.value);
                      setForm((old) => ({ ...old, creditCard: e.target.value, cardPos: '', cardType: chosen?.accountType || 'CREDITO' }));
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
                <label className="block text-sm">Motivo de la corrección<textarea required minLength={5} maxLength={1000} rows={3} className={inputClass} value={reason} onChange={(e) => setReason(e.target.value)} placeholder="Ej.: Se recibió tarjeta y se registró efectivo por error" /></label>
              </> : <p className="text-sm text-amber-700">Los créditos y anticipos se corrigen desde sus documentos de origen.</p>}
              <div className="flex justify-end gap-3"><button type="button" className="btn-secondary" onClick={onClose}>Cancelar</button>{editable && <button type="submit" className="btn-primary">{busy ? 'Guardando…' : 'Guardar corrección'}</button>}</div>
            </fieldset>
          </form>
          {!!data.history?.length && <div className="mt-6 border-t border-slate-200 pt-4"><h3 className="font-semibold text-sm mb-2">Historial de correcciones</h3><ul className="space-y-3 text-sm">{data.history.map((h, i) => <li key={h._id || i} className="bg-slate-50 rounded-lg p-3"><div>{new Date(h.at).toLocaleString('es-EC', { timeZone: 'America/Guayaquil' })} · {h.byName || 'Usuario registrado'}</div><div className="font-medium">{METHODS[h.before.method]} → {METHODS[h.after.method]} · {amount(h.after.amount)}</div><p>{h.reason}</p></li>)}</ul></div>}
        </>
      )}
    </Modal>
  );
}
