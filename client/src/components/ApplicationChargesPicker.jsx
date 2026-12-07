import { useEffect, useState } from 'react';
import api from '../api/axios';

export default function ApplicationChargesPicker({ patient, product, value = [], materialIds = [], quantity, onChange }) {
  const [data, setData] = useState({ rows: [], total: 0 });
  const [page, setPage] = useState(1);
  const [error, setError] = useState('');
  useEffect(() => {
    if (!patient) return undefined;
    let alive = true;
    api.get(`/patients/${patient}/application-charges`, { params: { page } }).then(({ data: result }) => {
      if (alive) { setData((old) => ({ ...result, rows: page === 1 ? result.rows : [...old.rows, ...result.rows.filter((r) => !old.rows.some((a) => a._id === r._id))] })); setError(''); }
    }).catch(() => { if (alive) setError('No se pudieron consultar las aplicaciones pendientes de cobro.'); });
    return () => { alive = false; };
  }, [patient, page]);
  if (!patient) return null;
  const services = data.rows.filter((a) => a.servicePending && String(a.service) === String(product?._id));
  const materials = data.rows.flatMap((a) => a.materials.filter((m) => String(m.product) === String(product?._id)).map((m) => ({ ...m, application: a._id, date: a.date })));
  return <div className="text-xs mt-2 space-y-1">
    {error && <p role="alert" className="text-red-700">{error}</p>}
    {(value.length > 0 || materialIds.length > 0) && <p className="text-sky-800">{value.length + materialIds.length} aplicaciones / adicionales asociados. <button type="button" className="underline" onClick={() => onChange({ applicationIds: [], applicationMaterialIds: [], quantity: Math.max(1, Number(quantity)) })}>Quitar asociación</button></p>}
    {services.map((a) => <label key={a._id} className="flex gap-1 text-sky-800"><input type="checkbox" checked={value.includes(a._id)} onChange={(e) => {
      const ids = e.target.checked ? [...value, a._id] : value.filter((v) => v !== a._id);
      onChange({ applicationIds: ids, quantity: Math.max(Number(quantity), ids.length) });
    }} />Cobrar aplicación ya realizada · {new Date(a.date).toLocaleDateString()}</label>)}
    {materials.map((m) => <label key={`${m.application}:${m.index}`} className="flex gap-1 text-amber-800"><input type="checkbox" checked={materialIds.some((r) => r.application === m.application && r.index === m.index)} onChange={(e) => {
      const refs = e.target.checked ? [...materialIds, { application: m.application, index: m.index }] : materialIds.filter((r) => !(r.application === m.application && r.index === m.index));
      const qty = materials.filter((r) => refs.some((v) => v.application === r.application && v.index === r.index)).reduce((n, r) => n + Number(r.quantity), 0);
      onChange({ applicationMaterialIds: refs, quantity: qty || 1, delivery: 'llevado' });
    }} />Cobrar {m.quantity} unidades ya utilizadas · {new Date(m.date).toLocaleDateString()} (sin nueva salida de inventario)</label>)}
    {data.rows.length < data.total && <button type="button" className="underline text-sky-700" onClick={() => setPage((p) => p + 1)}>Consultar más aplicaciones pendientes</button>}
  </div>;
}
