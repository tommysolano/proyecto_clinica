import { useState } from 'react';
import api from '../api/axios';
import toast from 'react-hot-toast';

export default function InventoryConsistencyPanel({ onUpdated }) {
  const [rows, setRows] = useState(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [selected, setSelected] = useState([]);
  const inspect = async () => {
    setLoading(true); setError(''); setSelected([]);
    try { setRows((await api.get('/products/consistency')).data.rows); }
    catch { setError('No se pudo revisar el inventario. Reintenta la consulta.'); }
    finally { setLoading(false); }
  };
  const recalculate = async () => {
    setLoading(true);
    try {
      const { data } = await api.post('/products/consistency/recalculate', { products: selected });
      toast.success(`${data.updated} resúmenes actualizados desde el kardex.`); onUpdated?.(); await inspect();
    } catch (e) { toast.error(e.response?.data?.message || 'No se pudo actualizar.'); }
    finally { setLoading(false); }
  };
  return <section className="rounded-xl border border-slate-200 bg-white p-4 space-y-3">
    <div className="flex flex-wrap items-center justify-between gap-3"><div><h2 className="font-semibold">Revisión de existencias</h2><p className="text-sm text-slate-600">Compara el catálogo con el kardex. Las cantidades físicas y las bodegas pendientes se corrigen mediante una toma física o un ajuste documentado.</p></div><button className="btn-secondary" onClick={inspect} disabled={loading}>{loading ? 'Revisando…' : 'Revisar diferencias'}</button></div>
    {error && <p role="alert" className="text-red-700">{error}</p>}
    {rows && <><p className="text-sm">{rows.length} productos requieren revisión. Un déficit se compensa con las entradas siguientes; los precancelados no bloquean stock.</p>
      <div className="max-h-80 overflow-auto"><table className="w-full text-sm text-left"><thead><tr>{['Seleccionar', 'Producto', 'Catálogo', 'Kardex', 'Revisión pendiente'].map((h) => <th key={h} className="p-2">{h}</th>)}</tr></thead><tbody>{rows.map((r) => <tr key={r._id} className="border-t"><td className="p-2"><input type="checkbox" aria-label={`Recalcular ${r.name}`} disabled={loading || !r.canRecalculate || !r.difference || (selected.length >= 200 && !selected.includes(r._id))} checked={selected.includes(r._id)} onChange={(e) => setSelected((v) => e.target.checked ? [...v, r._id] : v.filter((id) => id !== r._id))} /></td><td className="p-2">{r.code} · {r.name}</td><td className="p-2">{r.shown}</td><td className="p-2">{r.ledger ?? 'Sin capas'}</td><td className="p-2">{[r.needsOpening && 'Revisar saldo inicial', r.unassigned !== 0 && `${r.unassigned} sin bodega`, r.deficit !== 0 && `Déficit: ${r.deficit}`, r.difference !== 0 && r.difference !== null && 'Resumen desactualizado'].filter(Boolean).join(' · ')}</td></tr>)}</tbody></table></div>
      <p className="text-xs text-slate-500">Recalcular actualiza únicamente el resumen del catálogo desde las capas existentes. No cambia el kardex ni sustituye un conteo físico.</p><button className="btn-primary" disabled={loading || !selected.length} onClick={recalculate}>Recalcular {selected.length} resúmenes seleccionados</button>
    </>}
  </section>;
}
