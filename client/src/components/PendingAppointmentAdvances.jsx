import { useState } from 'react';
import api from '../api/axios';
import toast from 'react-hot-toast';

export default function PendingAppointmentAdvances({ items = [], patientId, onRegistered }) {
  const [methods, setMethods] = useState({});
  const [busy, setBusy] = useState(null);
  if (!items.length) return null;
  const register = async (a) => {
    const advanceMethod = methods[a._id] ?? a.advanceMethod;
    if (!advanceMethod) return toast.error('Selecciona la forma de pago verificada');
    setBusy(a._id);
    try {
      await api.post(`/patients/${patientId}/appointment-advances/${a._id}/confirm`, { advanceMethod });
      await onRegistered(); toast.success('Anticipo incorporado al saldo a favor');
    } catch (e) { toast.error(e.response?.data?.message || 'No se pudo registrar el anticipo'); }
    finally { setBusy(null); }
  };
  return <div className="mb-3 rounded-xl border border-amber-200 bg-amber-50 p-3 space-y-3"><h3 className="font-semibold text-sm text-amber-900">Pagos adelantados pendientes de verificar</h3><p className="text-xs text-amber-900">Estos importes todavía no forman parte del saldo disponible. Verifica la recepción del dinero y que no esté registrado ya en Cobros antes de incorporarlo. Se registrará un anticipo, sin emitir una factura.</p>{items.map((a) => <div key={a._id} className="border-t border-amber-200 pt-2 space-y-2 text-xs"><p><b>${Number(a.advanceAmount).toFixed(2)}</b> · {a.serviceName} · {new Date(a.date).toLocaleDateString('es-EC', { timeZone: 'America/Guayaquil' })}</p><select aria-label="Forma de pago verificada" value={methods[a._id] ?? a.advanceMethod ?? ''} onChange={(e) => setMethods({ ...methods, [a._id]: e.target.value })} className="w-full rounded-lg border border-amber-200 p-2 bg-white"><option value="">Selecciona cómo pagó</option><option value="efectivo">Efectivo</option><option value="transferencia">Transferencia</option><option value="tarjeta_credito">Tarjeta de crédito</option><option value="tarjeta_debito">Tarjeta de débito</option></select><button type="button" disabled={!!busy} onClick={() => register(a)} className="rounded-lg bg-emerald-600 text-white px-3 py-2 cursor-pointer disabled:opacity-50">{busy === a._id ? 'Registrando…' : 'Verificado: incorporar al saldo'}</button></div>)}</div>;
}
