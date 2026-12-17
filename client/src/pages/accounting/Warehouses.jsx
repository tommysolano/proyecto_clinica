import { useAuth } from '../../context/AuthContext';
import { useEffect, useMemo, useState } from 'react';
import api from '../../api/axios';
import useProgressiveList from '../../hooks/useProgressiveList';
import useDebounce from '../../hooks/useDebounce';
import LoadMore from '../../components/LoadMore';
import toast from 'react-hot-toast';
import Modal from '../../components/Modal';
import Field from '../../components/Field';
import { HiOutlinePlus, HiOutlineCube, HiOutlinePencilSquare, HiOutlineTrash, HiOutlineArrowsRightLeft, HiOutlineDocumentText, HiOutlineMagnifyingGlass } from 'react-icons/hi2';
import { fmt } from './_utils';
import AccountSelect from '../../components/AccountSelect';
import JournalEntryViewModal from '../../components/JournalEntryViewModal';
import TransferStockModal from '../../components/TransferStockModal';
import WarehouseCountPanel from './WarehouseCountPanel';
import StockHistoryPanel from './StockHistoryPanel';
import WarehouseProductsModal from './WarehouseProductsModal';

// Clave de la bodega en el resumen; las capas sin bodega se agrupan como «Sin bodega».
const SIN_BODEGA = '__sin__';
const claveBodega = (w) => (w?._id ? String(w._id) : SIN_BODEGA);

const EMPTY_WH = {
  code: '', name: '', address: '', chartAccount: '', costCenter: '', isMain: false, active: true,
};

export default function Warehouses() {
  const { restrictedAdmin, hasRole } = useAuth();
  const [tab, setTab] = useState('list');
  const [list, setList] = useState([]);

  const [transfers, setTransfers] = useState([]);
  const [products, setProducts] = useState([]);

  // Existencias: '' = todas las bodegas (vista por producto); un id = solo esa bodega.
  const [bodegaSel, setBodegaSel] = useState('');
  const [busq, setBusq] = useState('');
  // Bodega con la que se abre la pestaña de toma física.
  const [bodegaToma, setBodegaToma] = useState('');

  // CRUD bodega
  const [show, setShow] = useState(false);
  const [editing, setEditing] = useState(null);
  const [form, setForm] = useState(EMPTY_WH);
  const [productsWarehouse, setProductsWarehouse] = useState(null);

  // Traslado (modal compartido con la página de Inventario: mismo documento
  // multi-producto, para que no haya dos formas distintas de trasladar).
  const [showTransfer, setShowTransfer] = useState(false);

  // Soporte contable del traslado (asiento o kardex)
  const [accounts, setAccounts] = useState([]);
  const [costCenters, setCostCenters] = useState([]);
  const [viewEntry, setViewEntry] = useState(null); // { model, ref, title }

  const loadWarehouses = async () => {
    try { const r = await api.get('/inventory-advanced/warehouses'); setList(r.data || []); }
    catch (e) { toast.error(e.response?.data?.message || 'Error'); }
  };
  const search = useDebounce(busq, 300);
  const { items: stock, stats: stockStats, pagination, loading: loadingStock, loadMore, reload: loadStock } = useProgressiveList('/inventory-advanced/warehouse-stock', { q: search }, { enabled: tab === 'stock' });
  const loadTransfers = async () => {
    try { const r = await api.get('/inventory-advanced/transfers'); setTransfers(r.data || []); }
    catch (e) { toast.error(e.response?.data?.message || 'Error'); }
  };
  useEffect(() => {
    api.get('/inventory-advanced/warehouses').then((r) => setList(r.data || [])).catch((e) => toast.error(e.response?.data?.message || 'Error'));
  }, []);

  useEffect(() => {
    if (showTransfer) api.get('/products', { params: { includeDisabled: 'true', ligero: 1 } }).then((r) => setProducts((r.data || []).filter((p) => !p.unlimited))).catch(() => {});
  }, [showTransfer]);
  useEffect(() => {
    if (!show) return;
    api.get('/chart-of-accounts', { params: { active: true } }).then((r) => setAccounts(r.data || [])).catch(() => {});
    api.get('/cost-centers', { params: { active: true } }).then((r) => setCostCenters(r.data || [])).catch(() => {});
  }, [show]);

  useEffect(() => {
    if (tab !== 'transfers') return;
    const controller = new AbortController();
    api.get('/inventory-advanced/transfers', { signal: controller.signal }).then((r) => setTransfers(r.data || []))
      .catch((e) => { if (!controller.signal.aborted) toast.error(e.response?.data?.message || 'Error'); });
    return () => controller.abort();
  }, [tab]);

  /** Totales POR BODEGA: unidades y cuántos productos tienen existencias en ella. */
  const resumenBodegas = useMemo(() => {
    const acc = new Map();
    list.filter((w) => w.active !== false).forEach((w) => acc.set(String(w._id), { warehouse: w, qty: 0, productos: 0 }));
    for (const item of stockStats?.warehouses || []) acc.set(item.key, { ...item, warehouse: acc.get(item.key)?.warehouse || item.warehouse });
    for (const s of stockStats ? [] : stock) {
      for (const w of s.warehouses) {
        const k = claveBodega(w.warehouse);
        if (!acc.has(k)) acc.set(k, { warehouse: w.warehouse, qty: 0, productos: 0 });
        const r = acc.get(k);
        r.qty += Number(w.qty) || 0;
        if (Number(w.qty)) r.productos += 1;
      }
    }
    return [...acc.entries()]
      .map(([key, r]) => ({ key, ...r, qty: +r.qty.toFixed(4) }))
      .sort((a, b) => (b.warehouse?.isMain ? 1 : 0) - (a.warehouse?.isMain ? 1 : 0)
        || String(a.warehouse?.code || '~').localeCompare(String(b.warehouse?.code || '~')));
  }, [list, stock, stockStats]);

  // Columnas: la bodega elegida, o todas las del resumen (activas + las que aún tienen stock).
  /** El reporte abre consolidado; sus propios filtros permiten elegir un centro. */
  const abrirReporteProducto = (productId) => {
    const qs = new URLSearchParams({ product: String(productId) });
    window.open(`/accounting/product-sales?${qs.toString()}`, '_blank', 'noopener');
  };
  const columnas = useMemo(() => (bodegaSel ? resumenBodegas.filter((r) => r.key === bodegaSel) : resumenBodegas), [resumenBodegas, bodegaSel]);
  const filas = useMemo(() => {
    const t = busq.trim().toLowerCase();
    return stock
      .filter((s) => !t || `${s.product.name || ''} ${s.product.code || ''} ${s.product.barcode || ''}`.toLowerCase().includes(t))
      .map((s) => {
        const porBodega = columnas.map((c) => {
          const sis = s.warehouses.find((w) => claveBodega(w.warehouse) === c.key);
          return { key: c.key, sistema: Number(sis?.qty) || 0 };
        });
        return {
          product: s.product,
          porBodega,
          sistema: +porBodega.reduce((a, b) => a + b.sistema, 0).toFixed(4),
        };
      });
  }, [stock, busq, columnas]);

  // --- CRUD bodega ---
  const submit = async (e) => {
    e.preventDefault();
    const payload = {
      ...form,
      chartAccount: form.chartAccount || null,
      costCenter: form.costCenter || null,
    };
    try {
      if (editing) await api.put(`/inventory-advanced/warehouses/${editing._id}`, payload);
      else await api.post('/inventory-advanced/warehouses', payload);
      toast.success('Guardado'); setShow(false); setEditing(null); setForm(EMPTY_WH); loadWarehouses();
    } catch (err) {
      // Mensajes controlados: el backend nunca devuelve un E11000 crudo, pero por si acaso.
      const msg = err.response?.data?.message || 'Error';
      toast.error(/E11000|duplicate key/i.test(msg) ? 'Ya existe una bodega con ese código.' : msg);
    }
  };
  /**
   * INACTIVAR / ACTIVAR (nov-2026, como en Contífico). Inactiva = no admite compras, ventas,
   * traslados, movimientos ni tomas nuevas, pero su historia sigue en el kardex. El servidor
   * no la deja inactivar si aún tiene stock, es la principal o la usan puntos de emisión.
   */
  const toggleActive = async (w) => {
    const activar = w.active === false;
    if (!confirm(activar
      ? `¿Activar la bodega ${w.code} — ${w.name}?`
      : `¿Inactivar la bodega ${w.code} — ${w.name}?\n\nNo se podrán registrar compras, ventas, traslados ni tomas físicas en ella. Su historial se conserva.`)) return;
    try {
      await api.post(`/inventory-advanced/warehouses/${w._id}/active`, { active: activar });
      toast.success(activar ? 'Bodega activada' : 'Bodega inactivada');
      loadWarehouses();
    } catch (e) { toast.error(e.response?.data?.message || 'No se pudo cambiar el estado', { duration: 8000 }); }
  };

  const remove = async (w) => {
    if (!confirm('¿Eliminar la bodega? (las existencias quedarán sin bodega asignada)')) return;
    try { await api.delete(`/inventory-advanced/warehouses/${w._id}`); loadWarehouses(); }
    catch (e) { toast.error(e.response?.data?.message || 'Error'); }
  };

  const tabBtn = (id, label) => (
    <button onClick={() => setTab(id)} className={`px-5 py-2.5 rounded-lg text-sm font-medium cursor-pointer border-none transition-colors ${tab === id ? 'bg-white text-emerald-700 shadow-sm' : 'text-slate-500 hover:text-emerald-700 bg-transparent'}`}>{label}</button>
  );

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between flex-wrap gap-2">
        <h1 className="text-2xl font-bold text-slate-800 tracking-tight flex items-center gap-2"><HiOutlineCube className="text-emerald-600" /> Bodegas</h1>
        <div className="flex gap-2">
          {list.length >= 2 && <button disabled={restrictedAdmin} onClick={() => setShowTransfer(true)} className="px-4 py-2 bg-sky-600 text-white rounded-xl shadow-sm shadow-sky-600/20 flex items-center gap-2"><HiOutlineArrowsRightLeft /> Traslado</button>}
          {tab === 'list' && <button disabled={restrictedAdmin} onClick={() => { setEditing(null); setForm(EMPTY_WH); setShow(true); }} className="px-4 py-2 bg-emerald-600 text-white rounded-xl shadow-sm shadow-emerald-600/20 flex items-center gap-2"><HiOutlinePlus /> Nueva</button>}
        </div>
      </div>

      <div className="flex gap-1 bg-emerald-50 rounded-xl p-1 w-fit">
        {tabBtn('list', 'Bodegas')}
        {tabBtn('stock', 'Existencias por bodega')}
        {tabBtn('count', 'Toma física')}
        {tabBtn('history', 'Movimiento por fechas')}
        {tabBtn('transfers', 'Traslados')}
      </div>

      {/* --- Pestaña Bodegas --- */}
      {tab === 'list' && (
        <div className="bg-white rounded-2xl shadow-md shadow-slate-200/60 overflow-hidden">
          <table className="tbl">
            <thead className="bg-emerald-50 text-xs uppercase"><tr>
              <th className="px-3 py-2 text-left">Código</th>
              <th className="px-3 py-2 text-left">Nombre</th>
              <th className="px-3 py-2 text-left">Dirección</th>
              <th className="px-3 py-2 text-left">Centro de costo</th>
              <th className="px-3 py-2 text-center">Estado</th>
              <th className="px-3 py-2 text-center">Principal</th>
              <th></th>
            </tr></thead>
            <tbody>
              {list.length === 0 && <tr><td colSpan={7} className="px-3 py-6 text-center text-slate-500">Sin bodegas. Crea una para ubicar tu inventario.</td></tr>}
              {list.map((w) => (
                <tr key={w._id} className={`border-t ${w.active === false ? 'opacity-60' : ''}`}>
                  <td className="px-3 py-2 font-mono">{w.code}</td>
                  <td className="px-3 py-2">{w.name}<div className="text-xs text-slate-500">{Array.isArray(w.managedProducts) ? `${w.managedProducts.length} productos habilitados` : 'Todos los productos'}</div></td>
                  <td className="px-3 py-2 text-slate-500">{w.address}</td>
                  <td className="px-3 py-2 text-slate-600">{w.costCenter?.name || '—'}</td>
                  <td className="px-3 py-2 text-center">
                    <span className={`text-[10px] font-bold px-1.5 py-0.5 rounded ${
                      w.active === false ? 'text-slate-600 bg-slate-100' : 'text-emerald-700 bg-emerald-50'
                    }`}>{w.active === false ? 'INACTIVA' : 'ACTIVA'}</span>
                  </td>
                  <td className="px-3 py-2 text-center">{w.isMain ? '✓' : '—'}</td>
                  <td className="px-3 py-2 flex gap-1 justify-end">
                    <button disabled={restrictedAdmin || !hasRole('admin', 'contabilidad')} type="button" onClick={() => setProductsWarehouse(w)} className="text-xs text-emerald-700 px-2 py-1 rounded-lg bg-emerald-50 disabled:opacity-40" title="Configurar los productos que maneja esta bodega">Productos</button>
                    <button disabled={restrictedAdmin} onClick={() => {
                      setEditing(w);
                      setForm({
                        code: w.code, name: w.name, address: w.address || '',
                        chartAccount: w.chartAccount?._id || w.chartAccount || '',
                        costCenter: w.costCenter?._id || w.costCenter || '',
                        isMain: !!w.isMain, active: w.active !== false,
                      });
                      setShow(true);
                    }} className="text-blue-600" title="Editar"><HiOutlinePencilSquare className="w-4 h-4" /></button>
                    <button disabled={restrictedAdmin}
                      onClick={() => toggleActive(w)}
                      title={w.active === false ? 'Activar la bodega' : 'Inactivar la bodega'}
                      className={`text-xs font-medium px-2 py-0.5 rounded-lg border ${w.active === false ? 'text-emerald-700 border-emerald-200 bg-emerald-50' : 'text-amber-700 border-amber-200 bg-amber-50'}`}
                    >
                      {w.active === false ? 'Activar' : 'Inactivar'}
                    </button>
                    <button disabled={restrictedAdmin} onClick={() => remove(w)} className="text-rose-600" title="Eliminar"><HiOutlineTrash className="w-4 h-4" /></button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {/* --- Pestaña Existencias por bodega --- */}
      {tab === 'stock' && (
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
          <button onClick={() => setBodegaSel('')}
            className={`text-left rounded-2xl p-3 border cursor-pointer transition-colors ${bodegaSel === '' ? 'bg-emerald-600 text-white border-emerald-600' : 'bg-white border-slate-200 hover:border-emerald-300'}`}>
            <p className={`text-[11px] uppercase m-0 ${bodegaSel === '' ? 'text-emerald-100' : 'text-slate-500'}`}>Todas las bodegas</p>
            <p className="text-xl font-bold font-mono m-0">{fmt(resumenBodegas.reduce((s, r) => s + r.qty, 0))}</p>
            <p className={`text-[11px] m-0 ${bodegaSel === '' ? 'text-emerald-100' : 'text-slate-500'}`}>
              unidades · {stockStats?.products ?? stock.length} productos
            </p>
          </button>
          {resumenBodegas.map((r) => {
            const sel = bodegaSel === r.key;
            return (
              <div key={r.key}
                className={`rounded-2xl p-3 border transition-colors ${sel ? 'bg-emerald-50 border-emerald-400' : 'bg-white border-slate-200 hover:border-emerald-300'}`}>
                <button onClick={() => setBodegaSel(r.key)} className="w-full text-left bg-transparent border-none p-0 cursor-pointer">
                  <p className="text-[11px] uppercase text-slate-500 m-0 truncate">
                    {r.warehouse ? `${r.warehouse.code || ''} · ${r.warehouse.name || ''}` : 'Sin bodega'}
                    {r.warehouse?.isMain && <span className="ml-1 text-emerald-700 font-semibold">(principal)</span>}
                  </p>
                  <p className={`text-xl font-bold font-mono m-0 ${r.qty < 0 ? 'text-rose-700' : 'text-slate-800'}`}>{fmt(r.qty)}</p>
                  <p className="text-[11px] text-slate-500 m-0">unidades · {r.productos} productos con stock</p>
                </button>
                {r.warehouse?._id && (
                  <button onClick={() => { setBodegaToma(String(r.warehouse._id)); setTab('count'); }}
                    className="mt-2 text-xs text-sky-700 bg-sky-50 rounded-lg px-2 py-1 border-none cursor-pointer">
                    Toma física de esta bodega →
                  </button>
                )}
              </div>
            );
          })}
        </div>
      )}

      {tab === 'stock' && (
        <div className="bg-white rounded-2xl shadow-md shadow-slate-200/60 overflow-hidden">
          <div className="px-3 py-2 border-b border-slate-100 flex flex-wrap items-center gap-2">
            <div className="flex-1 min-w-[200px] flex items-center gap-2 border border-slate-200 rounded-lg px-3 py-1.5 bg-white focus-within:ring-2 focus-within:ring-emerald-500">
              <HiOutlineMagnifyingGlass className="w-4 h-4 text-slate-400 shrink-0" />
              <input type="search" value={busq} onChange={(e) => setBusq(e.target.value)}
                placeholder="Buscar ítem por nombre, código o código de barras…"
                className="flex-1 min-w-0 border-none outline-none text-sm bg-transparent" />
            </div>
            <span className="text-xs text-slate-500">{filas.length} ítem(s)</span>
            {bodegaSel && (
              <span className="text-xs text-slate-600">
                Mostrando solo: <b>{resumenBodegas.find((r) => r.key === bodegaSel)?.warehouse?.name || 'Sin bodega'}</b>
                <button onClick={() => setBodegaSel('')} className="ml-2 text-emerald-700 bg-transparent border-none cursor-pointer underline">ver todas</button>
              </span>
            )}
          </div>
          <p className="px-3 py-1.5 text-[11px] text-slate-500 border-b border-slate-100">
            Existencias actuales por bodega, actualizadas con compras, ventas y traslados. Las tomas físicas verifican estas cantidades; al confirmarlas se registra el ajuste en el mismo kardex.
          </p>
          <div className="overflow-x-auto">
            <table className="tbl text-sm min-w-max">
              <thead className="bg-emerald-50 text-xs uppercase text-emerald-800">
                <tr>
                  <th className="px-3 py-2 text-left sticky left-0 z-10 bg-emerald-50 min-w-[220px] border-r border-emerald-100">Producto</th>
                  {!bodegaSel && <th className="px-3 py-1.5 text-right border-r border-emerald-100">Total</th>}
                  {columnas.map((c) => (
                    <th key={c.key} className="px-3 py-1.5 text-right border-r border-emerald-100 whitespace-nowrap normal-case font-semibold" title={c.warehouse?.name || 'Sin bodega'}>
                      {c.warehouse ? <><span className="font-mono">{c.warehouse.code}</span> · {c.warehouse.name}</> : 'Sin bodega'}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {loadingStock && <tr><td colSpan={99} className="px-3 py-6 text-center text-slate-500">Cargando...</td></tr>}
                {!loadingStock && filas.length === 0 && (
                  <tr><td colSpan={99} className="px-3 py-6 text-center text-slate-500">
                    {busq.trim() ? 'Ningún ítem coincide con la búsqueda.' : 'No hay ítems inventariables.'}
                  </td></tr>
                )}
                {filas.map((f) => {
                  const celdaSistema = (q) => <td className={`px-3 py-2 text-right font-mono ${q < 0 ? 'text-rose-700 font-semibold' : q === 0 ? 'text-slate-400' : ''}`}>{fmt(q)}</td>;
                  return (
                    <tr key={f.product._id} className="border-t hover:bg-slate-50">
                      <td className="px-3 py-2 sticky left-0 bg-white border-r border-slate-100 max-w-[280px]">
                        {/* Clic: reporte de ventas del producto en una pestaña nueva (como en Contífico). */}
                        <button
                          type="button"
                          onClick={() => abrirReporteProducto(f.product._id)}
                          title="Ver el reporte de ventas de este producto (pestaña nueva)"
                          className="block w-full text-left bg-transparent border-none p-0 cursor-pointer group"
                        >
                          <div className="font-medium text-slate-800 truncate group-hover:text-sky-700 group-hover:underline" title={f.product.name}>{f.product.name}</div>
                          <div className="text-[11px] text-slate-400 font-mono">{f.product.code}</div>
                        </button>
                      </td>
                      {!bodegaSel && celdaSistema(f.sistema)}
                      {f.porBodega.map((b) => (
                        <td key={b.key} className={`px-3 py-2 text-right font-mono ${b.sistema < 0 ? 'text-rose-700' : ''}`}>{fmt(b.sistema)}</td>
                      ))}
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* --- Pestaña Toma física: sistema vs. lo contado, por Excel --- */}
      {tab === 'count' && <WarehouseCountPanel warehouses={list} initialWarehouse={bodegaToma}
        onConfigure={!restrictedAdmin && hasRole('admin', 'contabilidad') ? setProductsWarehouse : undefined} />}

      {/* --- Pestaña Movimiento por fechas: existencias y rotación --- */}
      {tab === 'history' && <StockHistoryPanel warehouses={list} />}

      {/* --- Pestaña Traslados --- */}
      {tab === 'transfers' && (
        <div className="bg-white rounded-2xl shadow-md shadow-slate-200/60 overflow-hidden">
          <table className="tbl">
            <thead className="bg-emerald-50 text-xs uppercase"><tr>
              <th className="px-3 py-2 text-left">Fecha</th>
              <th className="px-3 py-2 text-left">Origen → Destino</th>
              <th className="px-3 py-2 text-left">Productos</th>
              <th className="px-3 py-2 text-right">Cantidad</th>
              <th className="px-3 py-2 text-right">Valor</th>
              <th className="px-3 py-2 text-left">Usuario</th>
              <th className="px-3 py-2 text-center">Soporte</th>
            </tr></thead>
            <tbody>
              {transfers.length === 0 && <tr><td colSpan={7} className="px-3 py-6 text-center text-slate-500">Sin traslados registrados.</td></tr>}
              {/* Una fila por TRASLADO (documento), con el detalle de sus productos debajo:
                  un traslado puede llevar varios y antes se veía como filas sueltas. */}
              {transfers.map((t) => (
                <tr key={t._id} className="border-t align-top">
                  <td className="px-3 py-2 text-xs whitespace-nowrap">
                    {new Date(t.date).toLocaleDateString('es-EC', { timeZone: 'America/Guayaquil' })}
                    <div className="text-[10px] text-slate-400">{t.reference}</div>
                  </td>
                  <td className="px-3 py-2 text-xs whitespace-nowrap">{t.fromWarehouse?.name || '?'} → {t.toWarehouse?.name || '?'}</td>
                  <td className="px-3 py-2 text-xs">
                    {t.items.map((it) => (
                      <div key={String(it.movementId)} className="flex gap-2">
                        <span className="text-slate-700">{it.product?.name || '—'}</span>
                        <span className="text-slate-400 font-mono">×{fmt(it.quantity)}</span>
                      </div>
                    ))}
                    {t.reason && <div className="text-[10px] text-slate-400 mt-0.5 italic">{t.reason}</div>}
                  </td>
                  <td className="px-3 py-2 text-right font-mono whitespace-nowrap">{fmt(t.totalQty)}</td>
                  <td className="px-3 py-2 text-right font-mono whitespace-nowrap">${fmt(t.totalCost)}</td>
                  <td className="px-3 py-2 text-xs text-slate-500 whitespace-nowrap">{t.createdBy?.name || '—'}</td>
                  <td className="px-3 py-2 text-center">
                    <button
                      onClick={() => setViewEntry({
                        model: 'InventoryMovement',
                        ref: t.items[0]?.movementId,
                        title: `Soporte del traslado — ${t.fromWarehouse?.name || ''} → ${t.toWarehouse?.name || ''}`,
                      })}
                      className="inline-flex items-center gap-1 px-2 py-1 text-xs text-emerald-700 bg-emerald-50 rounded-lg"
                      title="Ver asiento contable / soporte del traslado"
                    >
                      <HiOutlineDocumentText className="w-4 h-4" /> Asiento
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {productsWarehouse && <WarehouseProductsModal warehouse={productsWarehouse}
        onClose={() => setProductsWarehouse(null)}
        onSaved={(updated) => setList((prev) => prev.map((w) => w._id === updated._id ? { ...w, managedProducts: updated.managedProducts } : w))} />}

      {/* Modal CRUD bodega */}
      <Modal isOpen={show} onClose={() => setShow(false)} title={editing ? 'Editar bodega' : 'Nueva bodega'}>
        <form onSubmit={submit} className="space-y-3">
          <Field label="Código" required><input required placeholder="Ej: BOD-01" value={form.code} onChange={(e) => setForm({ ...form, code: e.target.value })} className="w-full border border-slate-200 rounded-xl px-3.5 py-2.5" /></Field>
          <Field label="Nombre" required><input required placeholder="Ej: Bodega principal" value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} className="w-full border border-slate-200 rounded-xl px-3.5 py-2.5" /></Field>
          <Field label="Dirección"><input placeholder="Dirección física" value={form.address} onChange={(e) => setForm({ ...form, address: e.target.value })} className="w-full border border-slate-200 rounded-xl px-3.5 py-2.5" /></Field>
          <Field label="Cuenta contable de inventario (opcional)">
            <AccountSelect accounts={accounts} value={form.chartAccount} onChange={(v) => setForm({ ...form, chartAccount: v })} placeholder="Sin cuenta específica" />
            <p className="text-xs text-slate-400 mt-1">Si dos bodegas tienen cuentas distintas, el traslado entre ellas genera asiento contable de reclasificación. Con la misma cuenta (o sin cuenta), el traslado es solo movimiento de kardex.</p>
          </Field>
          <Field label="Centro de costo predeterminado (opcional)">
            <select value={form.costCenter} onChange={(e) => setForm({ ...form, costCenter: e.target.value })}
              className="w-full border border-slate-200 rounded-xl px-3.5 py-2.5">
              <option value="">Sin centro de costo</option>
              {costCenters.map((c) => <option key={c._id} value={c._id}>{c.code} — {c.name}</option>)}
            </select>
            <p className="text-xs text-slate-400 mt-1">
              Se <b>propone</b> en los documentos que usen esta bodega (traslados, tomas físicas, ajustes).
              El usuario puede elegir otro: la operación se registra con el que realmente use.
            </p>
          </Field>
          <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={form.isMain} onChange={(e) => setForm({ ...form, isMain: e.target.checked })} /> Principal (bodega por defecto al registrar movimientos)</label>
          <label className="flex items-center gap-2 text-sm">
            <input type="checkbox" checked={form.active !== false} onChange={(e) => setForm({ ...form, active: e.target.checked })} />
            Bodega activa (una inactiva no admite compras, ventas, traslados, movimientos ni tomas físicas nuevas)
          </label>
          <div className="flex justify-end gap-2"><button type="button" onClick={() => setShow(false)} className="px-4 py-2 bg-slate-200 rounded-xl">Cancelar</button><button disabled={restrictedAdmin} className="px-4 py-2 bg-emerald-600 text-white rounded-xl shadow-sm shadow-emerald-600/20">Guardar</button></div>
        </form>
      </Modal>

      {/* Traslado: uno o VARIOS productos en el mismo documento (modal compartido). */}
      {tab === 'stock' && <LoadMore pagination={pagination} loading={loadingStock} onLoadMore={loadMore} count={stock.length} />}
      <TransferStockModal
        isOpen={showTransfer}
        onClose={() => setShowTransfer(false)}
        onDone={() => { loadStock(); loadTransfers(); }}
        warehouses={list}
        products={products}
      />

      {/* Asiento / soporte contable del traslado */}
      <JournalEntryViewModal
        isOpen={!!viewEntry}
        onClose={() => setViewEntry(null)}
        source={viewEntry ? { model: viewEntry.model, ref: viewEntry.ref } : null}
        title={viewEntry?.title || 'Soporte del traslado'}
        emptyHint="Este traslado no generó asiento financiero porque las bodegas comparten la misma cuenta contable de inventario (o no tienen cuenta asignada). El soporte es el movimiento de kardex: producto, cantidad, costo, bodega origen/destino, usuario y fecha que se muestran en la tabla."
      />
    </div>
  );
}
