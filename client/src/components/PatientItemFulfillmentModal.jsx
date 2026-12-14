import { useEffect, useState } from 'react';
import toast from 'react-hot-toast';
import api from '../api/axios';
import Modal from './Modal';
import NumericInput from './NumericInput';

/**
 * ENTREGAR lo que el paciente ya pagó y dejó en la clínica (lo retira). No se factura otra vez.
 * Sale de la bodega del punto de emisión de quien entrega: la pone el servidor, no se elige.
 * («Aplicar» a mano se quitó el 14-12-2026: lo aplicado se descuenta al administrar en enfermería.)
 */
export default function PatientItemFulfillmentModal({ item, onClose, onDone }) {
  const [quantity, setQuantity] = useState('1');
  const [note, setNote] = useState('');
  const [saving, setSaving] = useState(false);
  const [operationId, setOperationId] = useState('');
  useEffect(() => {
    if (!item) return;
    setQuantity(String(item.remaining ?? 1)); setNote('');
    setOperationId(crypto.randomUUID());
  }, [item]);
  const submit = async (e) => {
    e.preventDefault();
    if (!Number.isFinite(Number(quantity)) || Number(quantity) <= 0 || Number(quantity) > item.remaining) {
      toast.error(`Indica una cantidad mayor que cero y hasta ${item.remaining}.`); return;
    }
    setSaving(true);
    try {
      const { data } = await api.post(`/patients/${item.patient}/items/${item._id}/entregar`, {
        quantity: Number(quantity), note, operationId,
      });
      toast.success('Entrega registrada');
      for (const warning of data.warnings || []) toast(warning, { icon: '⚠️', duration: 8000 });
      onDone(data);
    } catch (err) {
      toast.error(err.response?.data?.message || 'No se pudo registrar. Puedes reintentar la misma operación.');
    } finally { setSaving(false); }
  };
  return <Modal isOpen={!!item} onClose={() => !saving && onClose()} title={`Entregar ${item?.productName || ''}`} size="sm">
    {item && <form className="space-y-4" onSubmit={submit}>
      <p className="text-sm text-slate-600">
        Ya está pagado ({item.saleNumber || 'venta anterior'}): no se factura otra vez. Tiene {item.remaining} pendiente{item.remaining === 1 ? '' : 's'}.
        Sale de la bodega de tu punto de emisión.
      </p>
      {item.saleBalance > 0 && <p className="text-sm text-amber-800">La venta todavía tiene ${item.saleBalance.toFixed(2)} por cobrar. Esta operación no registra un pago.</p>}
      <label className="block text-sm">Cantidad que se lleva<NumericInput value={quantity} onChange={(e) => setQuantity(e.target.value)} className="input mt-1 w-full" disabled={saving} /></label>
      <label className="block text-sm">Nota (opcional)<input className="input mt-1 w-full" value={note} onChange={(e) => setNote(e.target.value)} disabled={saving} /></label>
      <div className="flex justify-end gap-2"><button type="button" className="btn-secondary" onClick={onClose} disabled={saving}>Cancelar</button><button type="submit" className="btn-primary" disabled={saving}>{saving ? 'Guardando…' : 'Confirmar entrega'}</button></div>
    </form>}
  </Modal>;
}
