import { useEffect, useState } from 'react';
import api from '../api/axios';
import toast from 'react-hot-toast';
import { useAuth } from '../context/AuthContext';
import Modal from './Modal';

const sources = { clinic: 'Inventario de clínica', patient_pending: 'Precancelado del paciente', patient_brought: 'Traído por paciente', billed: 'Descontado en venta anterior' };
export default function CareApplicationHistory({ path, patientId, revision, onChange }) {
  const { hasRole, user } = useAuth();
  const admin = user?.isSuperAdmin || hasRole('admin');
  const [open, setOpen] = useState(false);
  const [apps, setApps] = useState([]);
  const [error, setError] = useState('');
  const [selected, setSelected] = useState(null);
  const [reason, setReason] = useState('');
  const [returnUnused, setReturnUnused] = useState(false);
  const [busy, setBusy] = useState(false);
  const [reload, setReload] = useState(0);
  useEffect(() => {
    if (!open) return undefined;
    let alive = true;
    api.get(`${path}/applications`).then(({ data }) => { if (alive) { setApps(data); setError(''); } })
      .catch(() => { if (alive) setError('No se pudo consultar la trazabilidad.'); });
    return () => { alive = false; };
  }, [open, path, revision, reload]);
  const correct = async () => {
    setBusy(true);
    try {
      await api.post(`${path}/applications/${selected._id}/correct`, { reason, returnUnused });
      const { data } = await api.get(`/clinical-records/${patientId}`);
      onChange(data); setReload((r) => r + 1); setSelected(null);
      toast.success(returnUnused ? 'Corrección y devolución física registradas.' : 'Corrección registrada. Los materiales consumidos permanecen como merma.');
    } catch (e) { toast.error(e.response?.data?.message || 'No se pudo corregir.'); }
    finally { setBusy(false); }
  };
  return <div className="mt-2">
    <button className="text-xs text-sky-800 underline" type="button" onClick={() => setOpen((v) => !v)}>{open ? 'Ocultar' : 'Ver'} trazabilidad de aplicaciones y materiales</button>
    {open && <div className="space-y-2 mt-2">{error && <p role="alert">{error}</p>}{!error && !apps.length && <p className="text-xs">Sin movimientos de aplicación registrados con el nuevo control.</p>}
      {apps.map((app) => <article key={app._id} className="border rounded p-2 bg-white text-xs">
        <p className="font-semibold">{app.serviceName} · {new Date(app.createdAt).toLocaleString()} · {app.byName} · {app.status === 'voided' ? 'Corregida' : app.status === 'waste' ? 'Preparación sin aplicar' : 'Aplicación confirmada'}</p>
        <p>{app.serviceNoCharge ? 'Servicio sin cobro autorizado en la cita' : app.prepaid || app.sale ? 'Con venta asociada' : 'Servicio pendiente de cobro'} · Ref. {app._id}</p>
        <p>Bodega: {app.warehouse?.code} · {app.warehouse?.name}</p>
        {app.dose?.baseVolumeMl && <p>Volumen administrado: {app.dose.baseVolumeMl} ml</p>}
        <ul className="list-disc pl-4">{app.materials.map((m, i) => <li key={i}>{m.productName}: {m.quantityConsumed} unidades consumidas · {m.quantityApplied} unidades equivalentes aplicadas{m.waste > 0 && ` · merma ${m.waste}`} · {sources[m.source]}{m.coveredQuantity > 0 && ` (${m.coveredQuantity} del paciente / ya descontadas)`}{m.reason && ` · ${m.reason}`}{(m.trace || []).map((t, index) => <small className="block text-slate-600" key={index}>Lote: {t.lot || 'Sin lote'} · {t.quantity} unidades{t.expiryDate && ` · vence ${new Date(t.expiryDate).toLocaleDateString()}`}</small>)}</li>)}</ul>
        {app.legacyReview && <p>Revisión de venta anterior: {app.legacyReview}</p>}
        {app.note && <p>Nota: {app.note}</p>}
        {app.pendingCharges.length > 0 && <p className="text-amber-800">Materiales adicionales: {app.pendingCharges.map((p) => `${p.quantity} × ${p.productName} (${p.sale ? 'cobrado' : 'pendiente de cobro'})`).join(', ')}</p>}
        {app.correction && <p className="text-amber-900">Corrección: {app.correction.reason} · {app.correction.byName} · {new Date(app.correction.at).toLocaleString()} · {app.correction.replacedBy ? 'Reemplazada por el registro corregido; el inventario se ajustó' : app.correction.returnUnused ? 'Devolución física confirmada' : 'Sin devolución de stock'}</p>}
        {app.status !== 'voided' && (admin || String(app.by) === String(user?._id)) && <button type="button" className="underline text-red-700 mt-1" onClick={() => { setSelected(app); setReason(''); setReturnUnused(false); }}>Corregir aplicación</button>}
      </article>)}
    </div>}
    <Modal isOpen={!!selected} onClose={() => !busy && setSelected(null)} title="Corregir aplicación" size="sm"><div className="space-y-3">
      <p className="text-sm">La corrección conserva el historial y restituye la sesión y los pendientes del paciente. Los materiales consumidos quedan como merma, salvo devolución física confirmada por administración.</p>
      <textarea aria-label="Motivo de corrección" className="input" value={reason} onChange={(e) => setReason(e.target.value)} placeholder="Motivo obligatorio" />
      {admin && <label className="flex gap-2 text-sm"><input type="checkbox" checked={returnUnused} onChange={(e) => setReturnUnused(e.target.checked)} />Confirmo que TODOS los materiales de esta aplicación regresaron físicamente sin utilizar y se pueden reutilizar.</label>}
      <button type="button" className="btn-primary" disabled={busy || !reason.trim()} onClick={correct}>{busy ? 'Guardando…' : 'Registrar corrección'}</button>
    </div></Modal>
  </div>;
}
