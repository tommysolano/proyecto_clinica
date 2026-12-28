import { useEffect, useRef, useState } from 'react';
import api from '../../api/axios';
import toast from 'react-hot-toast';
import Modal from '../../components/Modal';
import Field from '../../components/Field';
import { HiOutlineChartBar, HiOutlineArrowDownTray, HiOutlinePlus, HiOutlineTag, HiOutlineTrash, HiOutlinePencilSquare } from 'react-icons/hi2';
import { BarChart, Bar, LineChart, Line, PieChart, Pie, Cell, XAxis, YAxis, Tooltip, ResponsiveContainer, CartesianGrid, Legend } from 'recharts';
import { fmt, startOfMonth, endOfMonth } from './_utils';
import { downloadFile } from '../../utils/download';
import SalesDetailReport from './_SalesDetailReport';
import DateInput from '../../components/DateInput';

const COLORS = ['#10b981', '#0ea5e9', '#f59e0b', '#ef4444', '#8b5cf6', '#ec4899', '#14b8a6', '#f97316'];
const METHOD_LABELS = { efectivo: 'Efectivo', tarjeta: 'Tarjeta', transferencia: 'Transferencia',
  tarjeta_debito: 'Tarjeta débito', tarjeta_credito: 'Tarjeta crédito', tarjeta_sin_tipo: 'Tarjeta sin tipo',
  deposito: 'Depósito', cheque: 'Cheque', otro: 'Otros' };
const fmtUnits = (n) => Number(n || 0).toLocaleString('es-EC', { maximumFractionDigits: 6 });

function UnidadesPorSucursal({ data, tipo, colorDe }) {
  const { centers, items, totalUnits } = data;
  if (!items.length) return <p className="text-xs text-slate-400 text-center py-4">Sin {tipo} vendidos con los filtros seleccionados.</p>;
  return (
    <>
      <ResponsiveContainer width="100%" height={260}>
        <BarChart data={centers}>
          <CartesianGrid strokeDasharray="3 3" stroke="#f1f5f9" />
          <XAxis dataKey="name" tick={{ fontSize: 10 }} />
          <YAxis tick={{ fontSize: 11 }} />
          <Tooltip formatter={(value) => [fmtUnits(value), 'Unidades']} />
          <Bar dataKey="quantity" name="Unidades vendidas" radius={[4, 4, 0, 0]}>
            {centers.map((c) => <Cell key={c.id} fill={colorDe(c.id)} />)}
          </Bar>
        </BarChart>
      </ResponsiveContainer>
      <div className="overflow-auto max-h-80 mt-2">
        <table className="w-full text-xs">
          <caption className="sr-only">Unidades vendidas de {tipo} por centro de costo</caption>
          <thead className="sticky top-0 bg-white text-slate-500"><tr>
            <th className="px-2 py-1.5 text-left">Ítem</th>
            {centers.map((c) => <th key={c.id} className="px-2 py-1.5 text-right">{c.name}</th>)}
            <th className="px-2 py-1.5 text-right">Total unidades</th>
          </tr></thead>
          <tbody>{items.map((item) => (
            <tr key={item.productId} className="border-t border-slate-100">
              <td className="px-2 py-1.5 text-slate-700 min-w-40">{item.name}
                {item.code && <span className="block text-[10px] text-slate-400">{item.code}</span>}
              </td>
              {centers.map((c) => <td key={c.id} className="px-2 py-1.5 text-right font-mono tabular-nums">{fmtUnits(item.byCostCenter[c.id])}</td>)}
              <td className="px-2 py-1.5 text-right font-mono font-semibold tabular-nums">{fmtUnits(item.quantity)}</td>
            </tr>
          ))}</tbody>
          <tfoot className="sticky bottom-0 bg-emerald-50 font-semibold text-emerald-900"><tr>
            <td className="px-2 py-2">Total unidades</td>
            {centers.map((c) => <td key={c.id} className="px-2 py-2 text-right font-mono tabular-nums">{fmtUnits(c.quantity)}</td>)}
            <td className="px-2 py-2 text-right font-mono tabular-nums">{fmtUnits(totalUnits)}</td>
          </tr></tfoot>
        </table>
      </div>
    </>
  );
}

/** Cabecera compartida por las dos vistas: rango y cambio de pestaña. */
function Cabecera({ vista, setVista, rango, setRango }) {
  return (
    <div className="flex items-center justify-between flex-wrap gap-2">
      <h1 className="text-2xl font-bold text-slate-800 tracking-tight flex items-center gap-2">
        <HiOutlineChartBar className="text-emerald-600" /> Reportes de Ventas
      </h1>
      <div className="flex items-end gap-2">
        <label className="text-xs text-slate-500">Desde
          <DateInput value={rango.startDate} onChange={(e) => setRango({ ...rango, startDate: e.target.value })}
            className="block border border-slate-200 rounded-lg px-2 py-1.5" />
        </label>
        <label className="text-xs text-slate-500">Hasta
          <DateInput value={rango.endDate} onChange={(e) => setRango({ ...rango, endDate: e.target.value })}
            className="block border border-slate-200 rounded-lg px-2 py-1.5" />
        </label>
        <button onClick={() => setVista(vista === 'detalle' ? 'resumen' : 'detalle')}
          className="px-3 py-2 bg-white border border-slate-200 text-slate-700 rounded-lg text-sm">
          {vista === 'detalle' ? 'Ver gráficos' : 'Detalle conciliable'}
        </button>
      </div>
    </div>
  );
}

/**
 * Tabla bajo los gráficos por centro de costo y por punto de emisión: documentos, ventas
 * sin IVA, total con IVA y su peso. `conCentros` añade en qué centro vendió cada punto.
 */
function ResumenTabla({ primera, filas, conCentros = false }) {
  const total = filas.reduce((s, f) => s + (f.total || 0), 0);
  if (!filas.length) return <p className="text-xs text-slate-400 text-center py-4">Sin ventas en el período</p>;
  return (
    <div className="overflow-x-auto mt-2">
      <table className="w-full text-xs">
        <thead className="text-slate-500"><tr>
          <th className="px-2 py-1.5 text-left">{primera}</th>
          {conCentros && <th className="px-2 py-1.5 text-left">Centro de costo</th>}
          <th className="px-2 py-1.5 text-right">Documentos</th><th className="px-2 py-1.5 text-right">Sin IVA</th>
          <th className="px-2 py-1.5 text-right">Con IVA</th><th className="px-2 py-1.5 text-right">%</th>
        </tr></thead>
        <tbody>
          {filas.map((f) => (
            <tr key={f.name} className="border-t border-slate-100">
              <td className="px-2 py-1.5 text-slate-700">{f.name}</td>
              {conCentros && <td className="px-2 py-1.5 text-slate-500">{(f.costCenters || []).map((c) => c.name).join(', ')}</td>}
              <td className="px-2 py-1.5 text-right">{f.count}</td>
              <td className="px-2 py-1.5 text-right font-mono">${fmt(f.subtotal)}</td>
              <td className="px-2 py-1.5 text-right font-mono font-semibold">${fmt(f.total)}</td>
              <td className="px-2 py-1.5 text-right text-slate-500">{total ? ((f.total / total) * 100).toFixed(1) : '0.0'}%</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export default function SalesReports() {
  const [vista, setVista] = useState('resumen');   // resumen (gráficos) | detalle (conciliable)
  const [products, setProducts] = useState([]);
  const [categories, setCategories] = useState([]);
  const [filters, setFilters] = useState({ startDate: startOfMonth(), endDate: endOfMonth(), products: [], categories: [] });
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(false);
  const [visibleDocuments, setVisibleDocuments] = useState(25);
  const requestId = useRef(0);

  const [showCat, setShowCat] = useState(false);
  const [catForm, setCatForm] = useState({ name: '', description: '', products: [] });
  const [editCatId, setEditCatId] = useState(null);
  const [prodSearch, setProdSearch] = useState('');
  const [catProdSearch, setCatProdSearch] = useState('');

  const loadMeta = async () => {
    const [p, c] = await Promise.all([
      api.get('/products', { params: { limit: 500, includeDisabled: 'true', ligero: 1 } }).catch(() => ({ data: [] })),
      api.get('/sales-reports/categories').catch(() => ({ data: [] })),
    ]);
    setProducts(p.data.products || p.data || []);
    setCategories(c.data || []);
  };
  useEffect(() => { loadMeta(); }, []);

  const params = () => ({
    startDate: filters.startDate, endDate: filters.endDate,
    products: filters.products.join(','), categories: filters.categories.join(','),
  });

  const run = async () => {
    const currentRequest = ++requestId.current;
    setLoading(true);
    try {
      const r = await api.get('/sales-reports/summary', { params: params() });
      if (currentRequest === requestId.current) { setData(r.data); setVisibleDocuments(25); }
    } catch (e) {
      if (currentRequest === requestId.current) toast.error(e.response?.data?.message || 'Error');
    } finally { if (currentRequest === requestId.current) setLoading(false); }
  };
  // Las categorías se aplican al instante; las fechas y productos se pueden generar manualmente.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => { run(); }, [filters.categories]);

  /**
   * Excel DETALLADO: sale del mismo motor que la pantalla (`buildSalesReport`) y trae
   * cuatro hojas — Ventas (una fila por documento), Detalle (una por línea), Pagos
   * (una por cobro real, con el método, si la tarjeta fue de crédito o débito, la
   * cuenta y la referencia: así un pago mixto se ve partido en sus componentes) y
   * Resumen. Antes este botón apuntaba a `/sales-reports/excel`, la exportación
   * vieja de dos hojas que no desglosaba los pagos.
   */
  const downloadExcel = async () => {
    try {
      await downloadFile('/sales-reports/report.xlsx', {
        params: params(),
        filename: `reporte-ventas_${filters.startDate}_${filters.endDate}.xlsx`,
      });
    } catch (e) { toast.error(e.message || 'Error al exportar'); }
  };

  /**
   * Excel de VENTAS en el formato con el que trabaja la contadora: exactamente el mismo
   * archivo que se baja desde la pantalla de Ventas (una fila por venta, con el desglose
   * por forma de pago, la factura y el estado del SRI), pero acotado a los filtros de
   * este reporte. Lo arma el mismo servicio del servidor, así que no pueden divergir.
   */
  const downloadVentasExcel = async () => {
    try {
      await downloadFile('/sales-reports/ventas.xlsx', {
        params: params(),
        filename: `ventas_${filters.startDate}_${filters.endDate}.xlsx`,
      });
    } catch (e) { toast.error(e.message || 'Error al exportar'); }
  };

  const toggleProduct = (id) => setFilters((f) => ({ ...f, products: f.products.includes(id) ? f.products.filter((x) => x !== id) : [...f.products, id] }));
  const toggleCategory = (id) => setFilters((f) => ({ ...f, categories: f.categories.includes(id) ? f.categories.filter((x) => x !== id) : [...f.categories, id] }));

  // Categorías
  const openNewCat = () => { setEditCatId(null); setCatForm({ name: '', description: '', products: [] }); setShowCat(true); };
  const openEditCat = (c) => { setEditCatId(c._id); setCatForm({ name: c.name, description: c.description || '', products: (c.products || []).map((p) => p._id || p) }); setShowCat(true); };
  const saveCat = async (e) => {
    e.preventDefault();
    try {
      if (editCatId) await api.put(`/sales-reports/categories/${editCatId}`, catForm);
      else await api.post('/sales-reports/categories', catForm);
      toast.success('Categoría guardada'); setShowCat(false); loadMeta();
      if (editCatId && filters.categories.includes(editCatId)) run();
    } catch (err) { toast.error(err.response?.data?.message || 'Error'); }
  };
  const delCat = async (c) => { if (!confirm(`¿Eliminar categoría "${c.name}"?`)) return; try { await api.delete(`/sales-reports/categories/${c._id}`); loadMeta(); } catch { toast.error('Error'); } };
  const toggleCatProduct = (id) => setCatForm((f) => ({ ...f, products: f.products.includes(id) ? f.products.filter((x) => x !== id) : [...f.products, id] }));

  const g = data?.general || {};
  const v = data?.voided || {};
  const collectionsData = (data?.collections || []).map((c) => ({ name: METHOD_LABELS[c._id] || c._id || 'Otro', value: c.total, count: c.count }));
  const topServices = (data?.byService || []).slice(0, 12).map((s) => ({ name: s.name || s.code || '—', total: s.total, quantity: s.quantity }));
  const unidadesVacias = { centers: [], items: [], totalUnits: 0 };
  const unitsByType = data?.unitsByType || { servicios: unidadesVacias, insumos: unidadesVacias };
  // Cada sucursal lleva el mismo color en las dos gráficas, aunque cambie su posición.
  const idsCentros = [...new Set([...unitsByType.servicios.centers, ...unitsByType.insumos.centers].map((c) => c.id))];
  const colorCentro = (id) => COLORS[idsCentros.indexOf(id) % COLORS.length];
  const emissionPointData = (data?.byEmissionPoint || []).map((p) => ({
    ...p, label: p.serie || 'Sin factura', name: p.serie ? `${p.serie}${p.name ? ` · ${p.name}` : ''}` : 'Sin factura',
  }));

  const KPI = ({ label, value, sub, color = 'text-slate-800' }) => (
    <div className="bg-white rounded-2xl shadow-md shadow-slate-200/60 p-4">
      <p className="text-xs text-slate-500">{label}</p>
      <p className={`text-2xl font-bold ${color}`}>{value}</p>
      {sub && <p className="text-xs text-slate-400 mt-0.5">{sub}</p>}
    </div>
  );

  if (vista === 'detalle') {
    return (
      <div className="space-y-4">
        <Cabecera vista={vista} setVista={setVista} rango={filters} setRango={setFilters} />
        {/* Reporte CONCILIABLE: documentos, líneas y pagos reales (motor único del backend). */}
        <SalesDetailReport
          rango={{ startDate: filters.startDate, endDate: filters.endDate }}
          categories={categories}
          products={products}
          initialSelection={{ categories: filters.categories, products: filters.products }}
        />
      </div>
    );
  }

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between flex-wrap gap-2">
        <h1 className="text-2xl font-bold text-slate-800 tracking-tight flex items-center gap-2"><HiOutlineChartBar className="text-emerald-600" /> Reportes de Ventas</h1>
        <div className="flex gap-2">
          <button onClick={() => setVista('detalle')} className="px-3 py-2 bg-white border border-slate-200 text-slate-700 rounded-lg text-sm">
            Detalle conciliable
          </button>
          <button onClick={openNewCat} className="px-3 py-2 bg-slate-700 text-white rounded-lg flex items-center gap-2 text-sm"><HiOutlineTag /> Categorías</button>
          {/* El formato del contador (idéntico al de la pantalla de Ventas) va primero:
              es el que se usa a diario. El conciliable de 4 hojas queda al lado. */}
          <button onClick={downloadVentasExcel} title="Una fila por venta con el desglose por forma de pago, la factura y el estado del SRI (el mismo archivo de la pantalla de Ventas)"
            className="px-3 py-2 bg-emerald-600 text-white rounded-xl shadow-sm shadow-emerald-600/20 flex items-center gap-2 text-sm"><HiOutlineArrowDownTray /> Excel de ventas</button>
          <button onClick={downloadExcel} title="Reporte conciliable: documentos, líneas, pagos y resumen (4 hojas)"
            className="px-3 py-2 bg-white border border-emerald-200 text-emerald-700 rounded-xl flex items-center gap-2 text-sm"><HiOutlineArrowDownTray /> Conciliable (4 hojas)</button>
        </div>
      </div>

      {/* Filtros */}
      <div className="bg-white rounded-2xl shadow-md shadow-slate-200/60 p-4 space-y-3">
        <div className="flex flex-wrap items-end gap-3">
          <label className="text-xs text-slate-500">Desde
            <DateInput value={filters.startDate} onChange={(e) => setFilters({ ...filters, startDate: e.target.value })} className="mt-1 block border border-slate-200 rounded-xl px-3.5 py-2.5 text-sm" />
          </label>
          <label className="text-xs text-slate-500">Hasta
            <DateInput value={filters.endDate} onChange={(e) => setFilters({ ...filters, endDate: e.target.value })} className="mt-1 block border border-slate-200 rounded-xl px-3.5 py-2.5 text-sm" />
          </label>
          <button onClick={run} className="px-4 py-2 bg-emerald-600 text-white rounded-xl shadow-sm shadow-emerald-600/20 text-sm">{loading ? 'Cargando...' : 'Generar'}</button>
        </div>
        {/* Categorías guardadas como chips */}
        {!!categories.length && (
          <div className="flex flex-wrap gap-1.5">
            <span className="text-xs text-slate-500 self-center mr-1">Categorías:</span>
            {categories.map((c) => (
              <button key={c._id} onClick={() => toggleCategory(c._id)} className={`px-2.5 py-1 rounded-full text-xs border ${filters.categories.includes(c._id) ? 'bg-emerald-600 text-white border-emerald-600' : 'bg-white text-slate-600 border-slate-200'}`}>{c.name}</button>
            ))}
          </div>
        )}
        {/* Productos/servicios multiselección con buscador */}
        <details>
          <summary className="cursor-pointer text-xs text-slate-500">Filtrar por producto/servicio ({filters.products.length} seleccionados)</summary>
          <div className="mt-2 space-y-2">
            <div className="flex items-center gap-2">
              <input
                value={prodSearch}
                onChange={(e) => setProdSearch(e.target.value)}
                placeholder="Buscar producto o servicio..."
                className="flex-1 border border-slate-200 rounded-xl px-3 py-2 text-xs"
              />
              {!!filters.products.length && (
                <button type="button" onClick={() => setFilters((f) => ({ ...f, products: [] }))} className="text-xs text-rose-600">Limpiar ({filters.products.length})</button>
              )}
            </div>
            <div className="max-h-40 overflow-y-auto grid grid-cols-2 md:grid-cols-4 gap-1">
              {products
                .filter((p) => {
                  const q = prodSearch.trim().toLowerCase();
                  if (!q) return true;
                  return p.name?.toLowerCase().includes(q) || p.code?.toLowerCase().includes(q);
                })
                .map((p) => (
                  <label key={p._id} className="flex items-center gap-1.5 text-xs">
                    <input type="checkbox" checked={filters.products.includes(p._id)} onChange={() => toggleProduct(p._id)} />
                    <span className="truncate" title={p.name}>{p.name}</span>
                  </label>
                ))}
              {!products.length && <span className="text-xs text-slate-400">Sin productos.</span>}
            </div>
          </div>
        </details>
      </div>

      {/* Unidades por sucursal (servicios e insumos aparte) y valores por punto de emisión, con los filtros actuales. */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
        {['servicios', 'insumos'].map((tipo) => (
          <div key={tipo} className="bg-white rounded-2xl shadow-md shadow-slate-200/60 p-4 min-w-0">
            <h3 className="text-sm font-semibold text-slate-700 mb-1">Unidades vendidas de {tipo} por sucursal</h3>
            <p className="text-xs text-slate-500 mb-2">Solo {tipo} de los filtros seleccionados. Excluye ventas anuladas.</p>
            <UnidadesPorSucursal data={unitsByType[tipo]} tipo={tipo} colorDe={colorCentro} />
          </div>
        ))}
        <div className="bg-white rounded-2xl shadow-md shadow-slate-200/60 p-4 lg:col-span-2">
          <h3 className="text-sm font-semibold text-slate-700 mb-2">Ventas por punto de emisión</h3>
          <ResponsiveContainer width="100%" height={260}>
            <BarChart data={emissionPointData}>
              <CartesianGrid strokeDasharray="3 3" stroke="#f1f5f9" />
              <XAxis dataKey="label" tick={{ fontSize: 11 }} />
              <YAxis tick={{ fontSize: 11 }} />
              <Tooltip formatter={(val) => `$${fmt(val)}`} />
              <Bar dataKey="total" name="Total con IVA" radius={[4, 4, 0, 0]}>
                {emissionPointData.map((_, i) => <Cell key={i} fill={COLORS[i % COLORS.length]} />)}
              </Bar>
            </BarChart>
          </ResponsiveContainer>
          <ResumenTabla primera="Punto de emisión" filas={emissionPointData} conCentros />
        </div>
      </div>

      {/* KPIs */}
      <div className="grid grid-cols-2 md:grid-cols-4 lg:grid-cols-6 gap-3">
        <KPI label="Ventas netas sin IVA" value={`$${fmt(g.subtotal)}`} color="text-emerald-700" />
        <KPI label="Total con IVA" value={`$${fmt(g.total)}`} />
        <KPI label="IVA" value={`$${fmt(g.tax)}`} />
        <KPI label="Descuentos sin IVA" value={`$${fmt(g.discount)}`} color="text-amber-600" />
        <KPI label="Documentos" value={data?.documentCount || 0} sub={`${g.count || 0} completados`} />
        <KPI label="Anulados" value={v.count || 0} sub={`$${fmt(v.total)}`} color="text-rose-600" />
      </div>

      <p className="text-xs text-slate-600">
        Las ventas netas sin IVA ya restan descuentos y anulaciones. Se comparan con los ingresos por ventas del mismo período y sucursal; otros ingresos y ajustes contables se concilian por separado.
      </p>

      <div className="bg-white rounded-2xl shadow-md shadow-slate-200/60 overflow-x-auto">
        <div className="p-4">
          <h3 className="text-sm font-semibold text-slate-700">Facturas y ventas del período</h3>
          <p className="text-xs text-slate-500 mt-1">Importes completos de las ventas que contienen los servicios seleccionados. La fecha corresponde a la venta.</p>
        </div>
        <table className="tbl">
          <thead className="bg-emerald-50 text-xs uppercase"><tr>
            <th className="px-3 py-2 text-left">Fecha de venta</th><th className="px-3 py-2 text-left">Factura</th>
            <th className="px-3 py-2 text-left">Venta</th><th className="px-3 py-2 text-left">Cliente</th>
            <th className="px-3 py-2 text-left">Estado</th><th className="px-3 py-2 text-right">Total venta</th>
          </tr></thead>
          <tbody>
            {(data?.documents || []).slice(0, visibleDocuments).map((doc) => (
              <tr key={doc.id} className="border-t">
                <td className="px-3 py-2 whitespace-nowrap">{new Date(doc.date).toLocaleDateString('es-EC', { timeZone: 'America/Guayaquil' })}</td>
                <td className="px-3 py-2 font-mono text-xs whitespace-nowrap">
                  {/* El número abre el detalle completo de la factura en una pestaña nueva. */}
                  {doc.invoiceNumber
                    ? <a href={`/ventas/${doc.id}`} target="_blank" rel="noopener" title="Ver el detalle completo (pestaña nueva)" className="text-sky-700 hover:underline">{doc.invoiceNumber}</a>
                    : doc.invoiceId ? <a href={`/ventas/${doc.id}`} target="_blank" rel="noopener" className="text-amber-700 hover:underline">Factura pendiente de emisión</a> : 'Sin factura vinculada'}
                </td>
                <td className="px-3 py-2 text-xs">{doc.saleNumber ? <a href={`/ventas/${doc.id}`} target="_blank" rel="noopener" className="hover:underline">{doc.saleNumber}</a> : '—'}</td>
                <td className="px-3 py-2">{doc.client || '—'}</td>
                <td className="px-3 py-2 text-xs">{doc.status === 'anulada' ? 'Venta anulada' : 'Completada'}{doc.invoiceStatus ? ` · SRI: ${doc.invoiceStatus}` : ''}</td>
                <td className="px-3 py-2 text-right font-mono">${fmt(doc.total)}</td>
              </tr>
            ))}
            {!loading && !(data?.documents || []).length && <tr><td colSpan={6} className="px-3 py-8 text-center text-slate-400">Sin ventas en el período</td></tr>}
          </tbody>
        </table>
        {(data?.documents || []).length > visibleDocuments && <div className="p-4"><button type="button" onClick={() => setVisibleDocuments((n) => n + 25)} className="text-sm text-emerald-700">Mostrar más ({data.documents.length - visibleDocuments} restantes)</button></div>}
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
        {/* Ventas en el tiempo */}
        <div className="bg-white rounded-2xl shadow-md shadow-slate-200/60 p-4">
          <h3 className="text-sm font-semibold text-slate-700 mb-2">Ventas en el período</h3>
          <ResponsiveContainer width="100%" height={260}>
            <LineChart data={data?.timeSeries || []}>
              <CartesianGrid strokeDasharray="3 3" stroke="#f1f5f9" />
              <XAxis dataKey="date" tick={{ fontSize: 11 }} />
              <YAxis tick={{ fontSize: 11 }} />
              <Tooltip formatter={(val) => `$${fmt(val)}`} />
              <Line type="monotone" dataKey="total" stroke="#10b981" strokeWidth={2} dot={false} />
            </LineChart>
          </ResponsiveContainer>
        </div>

        {/* Resumen de cobros */}
        <div className="bg-white rounded-2xl shadow-md shadow-slate-200/60 p-4">
          <h3 className="text-sm font-semibold text-slate-700 mb-2">Resumen de cobros (cómo se cobró)</h3>
          <ResponsiveContainer width="100%" height={260}>
            <PieChart>
              <Pie data={collectionsData} dataKey="value" nameKey="name" cx="50%" cy="50%" outerRadius={90} label={(e) => `${e.name}: $${fmt(e.value)}`}>
                {collectionsData.map((_, i) => <Cell key={i} fill={COLORS[i % COLORS.length]} />)}
              </Pie>
              <Tooltip formatter={(val) => `$${fmt(val)}`} />
              <Legend />
            </PieChart>
          </ResponsiveContainer>
        </div>
      </div>

      {/* Top servicios */}
      <div className="bg-white rounded-2xl shadow-md shadow-slate-200/60 p-4">
        <h3 className="text-sm font-semibold text-slate-700 mb-2">Ventas por servicio (top 12)</h3>
        <ResponsiveContainer width="100%" height={320}>
          <BarChart data={topServices} layout="vertical" margin={{ left: 40 }}>
            <CartesianGrid strokeDasharray="3 3" stroke="#f1f5f9" />
            <XAxis type="number" tick={{ fontSize: 11 }} />
            <YAxis type="category" dataKey="name" width={140} tick={{ fontSize: 10 }} />
            <Tooltip formatter={(val) => `$${fmt(val)}`} />
            <Bar dataKey="total" fill="#10b981" radius={[0, 4, 4, 0]} />
          </BarChart>
        </ResponsiveContainer>
      </div>

      {/* Tabla detalle por servicio */}
      <div className="bg-white rounded-2xl shadow-md shadow-slate-200/60 overflow-x-auto">
        <table className="tbl">
          <thead className="bg-emerald-50 text-xs uppercase"><tr>
            <th className="px-3 py-2 text-left">Servicio</th><th className="px-3 py-2 text-left">Código</th>
            <th className="px-3 py-2 text-right">Cantidad</th><th className="px-3 py-2 text-right">Descuento</th><th className="px-3 py-2 text-right">Total</th>
          </tr></thead>
          <tbody>
            {(data?.byService || []).map((s) => (
              <tr key={s._id} className="border-t">
                <td className="px-3 py-2">{s.name || '—'}</td>
                <td className="px-3 py-2 text-xs font-mono">{s.code}</td>
                <td className="px-3 py-2 text-right">{s.quantity}</td>
                <td className="px-3 py-2 text-right font-mono text-amber-600">{fmt(s.discount)}</td>
                <td className="px-3 py-2 text-right font-mono font-semibold">${fmt(s.total)}</td>
              </tr>
            ))}
            {!(data?.byService || []).length && <tr><td colSpan={5} className="px-3 py-8 text-center text-slate-400">Sin datos en el período</td></tr>}
          </tbody>
        </table>
      </div>

      {/* Modal categorías */}
      <Modal isOpen={showCat} onClose={() => setShowCat(false)} title={editCatId ? 'Editar categoría' : 'Categorías de servicios'} size="xl">
        {!editCatId && (
          <div className="mb-4">
            <div className="flex justify-between items-center mb-2"><p className="text-sm font-semibold">Categorías guardadas</p><button onClick={openNewCat} className="text-emerald-600 text-sm flex items-center gap-1"><HiOutlinePlus /> Nueva</button></div>
            <div className="space-y-1">
              {categories.map((c) => (
                <div key={c._id} className="flex items-center justify-between border rounded-lg px-3 py-2">
                  <div><span className="font-medium text-sm">{c.name}</span> <span className="text-xs text-slate-400">({(c.products || []).length} servicios)</span></div>
                  <div className="flex gap-2"><button onClick={() => openEditCat(c)} className="text-sky-600"><HiOutlinePencilSquare className="w-5 h-5" /></button><button onClick={() => delCat(c)} className="text-rose-500"><HiOutlineTrash className="w-5 h-5" /></button></div>
                </div>
              ))}
              {!categories.length && <p className="text-xs text-slate-400">No hay categorías. Crea una para agrupar servicios.</p>}
            </div>
          </div>
        )}
        <form onSubmit={saveCat} className="space-y-3 border-t pt-3">
          <p className="text-sm font-semibold">{editCatId ? 'Editar' : 'Nueva'} categoría</p>
          <div className="grid grid-cols-2 gap-3">
            <Field label="Nombre" required><input required placeholder="Ej: Tratamientos faciales" value={catForm.name} onChange={(e) => setCatForm({ ...catForm, name: e.target.value })} className="w-full border border-slate-200 rounded-xl px-3.5 py-2.5 text-sm" /></Field>
            <Field label="Descripción"><input placeholder="Opcional" value={catForm.description} onChange={(e) => setCatForm({ ...catForm, description: e.target.value })} className="w-full border border-slate-200 rounded-xl px-3.5 py-2.5 text-sm" /></Field>
          </div>
          <div>
            <p className="text-xs text-slate-500 mb-1">Productos/servicios incluidos ({catForm.products.length})</p>
            <input
              value={catProdSearch}
              onChange={(e) => setCatProdSearch(e.target.value)}
              placeholder="Buscar producto o servicio..."
              className="w-full border border-slate-200 rounded-xl px-3 py-2 text-xs mb-1"
            />
            <div className="max-h-48 overflow-y-auto grid grid-cols-2 md:grid-cols-3 gap-1 border rounded-lg p-2">
              {products
                .filter((p) => {
                  const q = catProdSearch.trim().toLowerCase();
                  if (!q) return true;
                  return p.name?.toLowerCase().includes(q) || p.code?.toLowerCase().includes(q);
                })
                .map((p) => (
                  <label key={p._id} className="flex items-center gap-1.5 text-xs">
                    <input type="checkbox" checked={catForm.products.includes(p._id)} onChange={() => toggleCatProduct(p._id)} />
                    <span className="truncate" title={p.name}>{p.name}</span>
                  </label>
                ))}
            </div>
          </div>
          <div className="flex justify-end gap-2">
            {editCatId && <button type="button" onClick={() => { setEditCatId(null); setCatForm({ name: '', description: '', products: [] }); }} className="px-4 py-2 bg-slate-200 rounded-xl text-sm">Nueva</button>}
            <button className="px-4 py-2 bg-emerald-600 text-white rounded-xl shadow-sm shadow-emerald-600/20 text-sm">Guardar categoría</button>
          </div>
        </form>
      </Modal>
    </div>
  );
}
