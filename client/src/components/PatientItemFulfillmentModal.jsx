import { useEffect, useState } from 'react';
import toast from 'react-hot-toast';
import api from '../api/axios';
import Modal from './Modal';
import NumericInput from './NumericInput';

export default function PatientItemFulfillmentModal({ item, action = 'aplicar', onClose, onDone }) {
  const [quantity, setQuantity] = useState('1');
  const [warehouse, setWarehouse] = useState('');
  const [warehouses, setWarehouses] = useState([]);
  const [note, setNote] = useState('');
  const [saving, setSaving] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [attempt, setAttempt] = useState(0);
  const [operationId, setOperationId] = useState('');
  const inClinic = item?.mode !== 'llevado';
  const delivering = action === 'entregar';
  useEffect(() => {
    if (!item) return undefined;
    let alive = true;
    setQuantity('1'); setNote(''); setWarehouse(''); setError('');
    setOperationId(crypto.randomUUID());
    if (item.mode === 'llevado') { setLoading(false); return undefined; }
    setLoading(true);
    api.get('/patients/balances/warehouses').then(({ data }) => {
      if (!alive) return;
      setWarehouses(data); if (data.length === 1) setWarehouse(data[0]._id);
    }).catch(() => { if (alive) setError('No se pudieron cargar las bodegas.'); })
      .finally(() => { if (alive) setLoading(false); });
    return () => { alive = false; };
  }, [item, attempt]);
  const submit = async (e) => {
    e.preventDefault();
    if (!Number.isFinite(Number(quantity)) || Number(quantity) <= 0 || Number(quantity) > item.remaining) {
      toast.error(`Indica una cantidad mayor que cero y hasta ${item.remaining}.`); return;
    }
    if (inClinic && !warehouse) { toast.error('Selecciona la bodega de salida.'); return; }
    setSaving(true);
    try {
      const { data } = await api.post(`/patients/${item.patient}/items/${item._id}/${action}`, {
        quantity: Number(quantity), warehouse: inClinic ? warehouse : null, note, operationId,
      });
      toast.success(delivering ? 'Entrega registrada' : 'Aplicación registrada');
      for (const warning of data.warnings || []) toast(warning, { icon: '⚠️', duration: 8000 });
      onDone(data);
    } catch (err) {
      toast.error(err.response?.data?.message || 'No se pudo registrar. Puedes reintentar la misma operación.');
    } finally { setSaving(false); }
  };
  return <Modal isOpen={!!item} onClose={() => !saving && onClose()} title={`${delivering ? 'Entregar' : 'Aplicar'} ${item?.productName || ''}`} size="sm">
    {item && <form className="space-y-4" onSubmit={submit}>
      <p className="text-sm text-slate-600">Tiene {item.remaining} pendientes. {inClinic ? 'Se registrará la salida de la bodega seleccionada, sin cobrar otra vez.' : 'El paciente trajo el producto: se registra el uso sin descontar inventario.'}</p>
      {item.saleBalance > 0 && <p className="text-sm text-amber-800">La venta todavía tiene ${item.saleBalance.toFixed(2)} por cobrar. Esta operación no registra un pago.</p>}
      <label className="block text-sm">Cantidad<NumericInput value={quantity} onChange={(e) => setQuantity(e.target.value)} className="input mt-1 w-full" disabled={saving} /></label>
      {inClinic && <label className="block text-sm">Bodega de salida<select value={warehouse} onChange={(e) => setWarehouse(e.target.value)} className="input mt-1 w-full" disabled={saving || loading} required>
        <option value="">{loading ? 'Cargando…' : 'Selecciona una bodega'}</option>{warehouses.map((w) => <option key={w._id} value={w._id}>{w.code} · {w.name}</option>)}
      </select></label>}
      {error && <p role="alert" className="text-sm text-red-700">{error} <button type="button" onClick={() => setAttempt((n) => n + 1)}>Reintentar</button></p>}
      <label className="block text-sm">Nota<input className="input mt-1 w-full" value={note} onChange={(e) => setNote(e.target.value)} disabled={saving} /></label>
      <div className="flex justify-end gap-2"><button type="button" className="btn-secondary" onClick={onClose} disabled={saving}>Cancelar</button><button type="submit" className="btn-primary" disabled={saving || loading || !!error}>{saving ? 'Guardando…' : delivering ? 'Confirmar entrega' : 'Confirmar aplicación'}</button></div>
    </form>}
  </Modal>;
}
