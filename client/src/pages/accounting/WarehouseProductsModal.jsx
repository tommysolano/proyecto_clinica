import { useEffect, useMemo, useState } from 'react';
import api from '../../api/axios';
import toast from 'react-hot-toast';
import Modal from '../../components/Modal';

const id = (value) => String(value?._id || value || '');
const normalize = (value) => String(value || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();

export default function WarehouseProductsModal({ warehouse, onClose, onSaved }) {
  const [catalog, setCatalog] = useState(null);
  const [totalPhysical, setTotalPhysical] = useState(0);
  const [mode, setMode] = useState('all');
  const [selected, setSelected] = useState([]);
  const [query, setQuery] = useState('');
  const [category, setCategory] = useState('');
  const [onlySelected, setOnlySelected] = useState(false);
  const [saving, setSaving] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    api.get(`/inventory-advanced/warehouses/${warehouse._id}/products`, { signal: controller.signal })
      .then(({ data }) => {
        setCatalog(data.products);
        setTotalPhysical(data.totalPhysical);
        setMode(Array.isArray(data.managedProducts) ? 'selected' : 'all');
        setSelected(Array.isArray(data.managedProducts) ? data.managedProducts.map(id) : data.products.map((p) => id(p)));
      }).catch((e) => {
        if (!controller.signal.aborted) toast.error(e.response?.data?.message || 'No se pudo cargar el catálogo');
      });
    return () => controller.abort();
  }, [warehouse._id]);
  const selectedIds = useMemo(() => new Set(selected), [selected]);
  const categories = useMemo(() => [...new Map((catalog || []).filter((p) => p.inventoryCategory)
    .map((p) => [id(p.inventoryCategory), p.inventoryCategory])).values()]
    .sort((a, b) => a.name.localeCompare(b.name)), [catalog]);
  const visible = (catalog || []).filter((p) => (!category || id(p.inventoryCategory) === category)
    && (!onlySelected || selectedIds.has(id(p)))
    && normalize(`${p.code} ${p.name} ${p.barcode}`).includes(normalize(query)));
  const selectedCount = mode === 'all' ? totalPhysical : selected.length;
  const selectVisible = (checked) => setSelected((prev) => checked
    ? [...new Set([...prev, ...visible.map(id)])]
    : prev.filter((pid) => !visible.some((p) => id(p) === pid)));
  const save = async () => {
    setSaving(true);
    try {
      const { data } = await api.put(`/inventory-advanced/warehouses/${warehouse._id}`, {
        managedProducts: mode === 'all' ? null : selected,
      });
      onSaved(data);
      toast.success('Productos de la bodega guardados');
      onClose();
    } catch (e) { toast.error(e.response?.data?.message || 'No se pudo guardar la selección'); }
    finally { setSaving(false); }
  };
  return (
    <Modal isOpen onClose={onClose} title={`Productos de ${warehouse.name}`} size="lg">
      <div className="space-y-4">
        <p className="text-sm text-slate-600">Elige los productos que maneja esta bodega. La selección se usará en las nuevas tomas físicas.</p>
        <div className="flex flex-wrap gap-4 text-sm">
          <label className="flex items-center gap-2"><input type="radio" name="warehouse-products-mode" checked={mode === 'all'} onChange={() => setMode('all')} /> Todos los productos del catálogo</label>
          <label className="flex items-center gap-2"><input type="radio" name="warehouse-products-mode" checked={mode === 'selected'} onChange={() => setMode('selected')} /> Solo los productos seleccionados</label>
        </div>
        {catalog === null ? <p className="text-sm text-slate-500">Cargando catálogo…</p> : (
          <>
            <div className="rounded-xl bg-emerald-50 border border-emerald-200 p-3 text-sm text-emerald-900">
              <b>{selectedCount}</b> habilitados · <b>{totalPhysical - selectedCount}</b> excluidos.
              {mode === 'selected' && <p className="mt-1 text-xs">El Excel traerá los habilitados de la categoría elegida. Al confirmar la toma, todos los excluidos quedarán en cero en esta bodega. Guardar esta selección no modifica existencias ni tomas ya iniciadas.</p>}
            </div>
            {mode === 'selected' && (
              <>
                <div className="flex flex-wrap gap-2">
                  <input aria-label="Buscar productos de la bodega" type="search" placeholder="Buscar por nombre, código o código de barras…" value={query} onChange={(e) => setQuery(e.target.value)} className="flex-1 min-w-[200px] rounded-lg border border-slate-200 px-3 py-2 text-sm" />
                  <select aria-label="Categoría de productos de la bodega" value={category} onChange={(e) => setCategory(e.target.value)} className="rounded-lg border border-slate-200 px-3 py-2 text-sm max-w-full">
                    <option value="">Todas las categorías</option>
                    {categories.map((c) => <option key={id(c)} value={id(c)}>{c.code} · {c.name}</option>)}
                  </select>
                </div>
                <div className="flex flex-wrap gap-3 items-center text-xs">
                  <button type="button" onClick={() => selectVisible(true)} className="text-emerald-700 underline">Seleccionar visibles ({visible.length})</button>
                  <button type="button" onClick={() => selectVisible(false)} className="text-slate-600 underline">Quitar visibles</button>
                  <label className="flex items-center gap-1"><input type="checkbox" checked={onlySelected} onChange={(e) => setOnlySelected(e.target.checked)} /> Ver solo seleccionados</label>
                </div>
                <div className="max-h-[45vh] overflow-y-auto rounded-xl border border-slate-200 divide-y divide-slate-100">
                  {visible.map((p) => (
                    <label key={id(p)} className="flex items-center gap-3 px-3 py-2.5 text-sm cursor-pointer hover:bg-emerald-50">
                      <input type="checkbox" checked={selectedIds.has(id(p))} onChange={(e) => setSelected((prev) => e.target.checked ? [...prev, id(p)] : prev.filter((pid) => pid !== id(p)))} />
                      <span className="min-w-0"><span className="block">{p.name}{(p.active === false || p.disabled) && <span className="ml-2 text-xs text-slate-500">(inactivo: no se cuenta)</span>}</span><span className="block text-xs text-slate-500">{p.code}{p.inventoryCategory?.name ? ` · ${p.inventoryCategory.name}` : ''}</span></span>
                    </label>
                  ))}
                  {!visible.length && <p className="p-4 text-center text-sm text-slate-500">No hay productos con estos filtros.</p>}
                </div>
              </>
            )}
          </>
        )}
        <div className="flex justify-end gap-2">
          <button type="button" onClick={onClose} className="px-4 py-2 rounded-xl border border-slate-200">Cancelar</button>
          <button type="button" onClick={save} disabled={saving || catalog === null} className="px-4 py-2 rounded-xl bg-emerald-600 text-white disabled:opacity-50">{saving ? 'Guardando…' : 'Guardar productos'}</button>
        </div>
      </div>
    </Modal>
  );
}
