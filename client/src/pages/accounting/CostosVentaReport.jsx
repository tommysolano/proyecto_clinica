import { useEffect, useMemo, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import toast from 'react-hot-toast';
import { HiOutlineCalculator, HiOutlineMagnifyingGlass, HiOutlinePrinter, HiOutlineArrowDownTray } from 'react-icons/hi2';
import api from '../../api/axios';
import SearchableSelect from '../../components/SearchableSelect';
import ProductSelect from '../../components/ProductSelect';
import { downloadFile } from '../../utils/download';
import { fmt } from './_utils';

/**
 * REPORTE DE COSTOS DE VENTA (nov-2026), como el de Contífico: se elige el MES y la CATEGORÍA de
 * producto (opcional producto y bodega) y sale, por producto, lo vendido, su costo y el margen.
 * Sin categoría: todas, con subtotal por categoría. El costo es el histórico de cada venta
 * (kardex o, en ventas importadas, el promedio de Contífico de ese día): ver
 * server/services/costosVentaReport.
 */
const MESES = ['Enero', 'Febrero', 'Marzo', 'Abril', 'Mayo', 'Junio', 'Julio', 'Agosto', 'Septiembre', 'Octubre', 'Noviembre', 'Diciembre'];
const hoyEc = () => new Date().toLocaleDateString('en-CA', { timeZone: 'America/Guayaquil' });
const num = (n, d) => Number(n || 0).toLocaleString('es-EC', { minimumFractionDigits: d, maximumFractionDigits: d });
const cant = (n) => num(n, 2);
const UNIDAD = (u) => {
  const s = String(u || '').trim().toLowerCase();
  return !s || s === 'unidad' ? 'Unid.' : u;
};

export default function CostosVentaReport() {
  const [params, setParams] = useSearchParams();
  const [filtros, setFiltros] = useState(() => {
    const [y, m] = hoyEc().split('-');
    return {
      month: params.get('month') || String(Number(m)),
      year: params.get('year') || y,
      category: params.get('category') || '',
      product: params.get('product') || '',
      warehouse: params.get('warehouse') || '',
    };
  });
  const [categorias, setCategorias] = useState([]);
  const [products, setProducts] = useState([]);
  const [bodegas, setBodegas] = useState([]);
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    api.get('/inventory-advanced/categories', { params: { catalog: 'company' } }).then((r) => setCategorias(r.data || [])).catch(() => {});
    api.get('/products', { params: { includeDisabled: 'true', ligero: 'lista' } }).then((r) => setProducts(r.data || [])).catch(() => {});
    api.get('/inventory-advanced/warehouses').then((r) => setBodegas(r.data || [])).catch(() => {});
  }, []);

  const opcionesCategoria = useMemo(() => [
    ...categorias.map((c) => ({ value: c._id, label: c.name })),
    { value: 'sin', label: 'Sin categoría (servicios y otros)' },
  ], [categorias]);
  // Con una categoría elegida, el producto se busca solo entre los suyos.
  const productosFiltro = useMemo(() => {
    if (!filtros.category || filtros.category === 'sin') return products;
    return products.filter((p) => String(p.inventoryCategory?._id || p.inventoryCategory || '') === filtros.category);
  }, [products, filtros.category]);

  const query = (f) => Object.fromEntries(Object.entries(f).filter(([, v]) => v !== '' && v != null));

  const consultar = async (f = filtros) => {
    if (!f.month || !/^\d{4}$/.test(String(f.year))) return toast.error('Elige el mes y escribe el año (4 dígitos)');
    setLoading(true);
    try {
      const r = await api.get('/sales-reports/costos-venta', { params: query(f) });
      setData(r.data);
      setParams(query(f), { replace: true });
    } catch (e) {
      toast.error(e.response?.data?.message || 'No se pudo generar el reporte');
    } finally {
      setLoading(false);
    }
  };
  useEffect(() => { if (params.get('month')) consultar(); }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const set = (k, v) => setFiltros((f) => ({ ...f, [k]: v, ...(k === 'category' ? { product: '' } : {}) }));
  const exportarExcel = () => downloadFile('/sales-reports/costos-venta.xlsx', {
    filename: `costos_venta_${MESES[Number(filtros.month) - 1] || ''}_${filtros.year}.xlsx`.toLowerCase(),
    params: query(filtros),
  }).catch((e) => toast.error(e?.message || 'No se pudo exportar'));

  const input = 'w-full border border-slate-200 rounded-lg px-3 py-2 text-sm bg-white';
  const campo = (label, control) => (
    <div className="grid grid-cols-1 sm:grid-cols-[150px_1fr] items-center gap-1 sm:gap-3">
      <label className="text-sm text-slate-600 sm:text-right">{label}</label>
      {control}
    </div>
  );
  // Agrupado por categoría solo cuando no se eligió una (o hay varias en el resultado).
  const agrupar = (data?.categorias?.length || 0) > 1;

  const filaProducto = (p) => (
    <tr key={p.productId} className="border-t border-slate-100">
      <td className="px-2 py-1.5 whitespace-nowrap">{p.codigo}</td>
      <td className="px-2 py-1.5">
        {p.nombre}
        {p.estimado && <span title="Parte del costo no estaba valorada en el kardex: se tomó el último costo promedio conocido" className="ml-1 text-[10px] px-1.5 py-0.5 rounded bg-amber-100 text-amber-800 align-middle cursor-help">estimado</span>}
      </td>
      <td className="px-2 py-1.5">{UNIDAD(p.unidad)}</td>
      <td className="px-2 py-1.5 text-right font-mono">${num(p.pvpPromedio, 4)}</td>
      <td className="px-2 py-1.5 text-right font-mono">${num(p.costoPromedio, 6)}</td>
      <td className="px-2 py-1.5 text-right font-mono">{cant(p.cantidad)}</td>
      <td className="px-2 py-1.5 text-right font-mono">${fmt(p.ventas)}</td>
      <td className="px-2 py-1.5 text-right font-mono">${fmt(p.costo)}</td>
      <td className="px-2 py-1.5 text-right font-mono">${fmt(p.margen)}</td>
      <td className="px-2 py-1.5 text-right font-mono">{num(p.pctCosto, 2)}%</td>
    </tr>
  );
  const filaTotal = (label, t, clase, key) => (
    <tr key={key} className={`border-t border-slate-200 font-semibold ${clase}`}>
      <td className="px-2 py-1.5" colSpan={5}>{label}</td>
      <td className="px-2 py-1.5 text-right font-mono">{cant(t.cantidad)}</td>
      <td className="px-2 py-1.5 text-right font-mono">${fmt(t.ventas)}</td>
      <td className="px-2 py-1.5 text-right font-mono">${fmt(t.costo)}</td>
      <td className="px-2 py-1.5 text-right font-mono">${fmt(t.margen)}</td>
      <td className="px-2 py-1.5 text-right font-mono">{num(t.pctCosto, 2)}%</td>
    </tr>
  );

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between flex-wrap gap-3">
        <div className="min-w-0">
          <h1 className="text-2xl font-bold text-slate-800 tracking-tight flex items-center gap-2">
            <HiOutlineCalculator className="text-emerald-600" /> Reporte de Costos de Venta
          </h1>
          {data && (
            <p className="text-sm text-slate-500 truncate">
              {data.periodo.etiqueta}
              {data.filtros?.categoria ? ` · ${data.filtros.categoria.name}` : ' · Todas las categorías'}
              {data.filtros?.producto ? ` · ${data.filtros.producto.name}` : ''}
              {data.filtros?.bodega ? ` · Bodega ${data.filtros.bodega.name}` : ''}
            </p>
          )}
        </div>
        {data && (
          <div className="flex gap-2 print:hidden">
            <button type="button" onClick={exportarExcel} className="px-3 py-2 bg-white border border-slate-200 rounded-lg text-sm text-slate-700 inline-flex items-center gap-1.5 cursor-pointer hover:bg-slate-50">
              <HiOutlineArrowDownTray className="w-4 h-4 text-emerald-600" /> Excel
            </button>
            <button type="button" onClick={() => window.print()} className="px-3 py-2 bg-white border border-slate-200 rounded-lg text-sm text-slate-700 inline-flex items-center gap-1.5 cursor-pointer hover:bg-slate-50">
              <HiOutlinePrinter className="w-4 h-4 text-sky-600" /> PDF
            </button>
          </div>
        )}
      </div>

      <form onSubmit={(e) => { e.preventDefault(); consultar(); }} className="bg-white rounded-xl border border-slate-200 p-4 space-y-3 print:hidden">
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-x-8 gap-y-3">
          {campo('Mes', (
            <select value={filtros.month} onChange={(e) => set('month', e.target.value)} className={input}>
              {MESES.map((m, i) => <option key={m} value={String(i + 1)}>{m}</option>)}
            </select>
          ))}
          {campo('Año', (
            <input value={filtros.year} onChange={(e) => set('year', e.target.value.replace(/\D/g, '').slice(0, 4))} inputMode="numeric" className={input} />
          ))}
          {campo('Categoría producto', (
            <SearchableSelect options={opcionesCategoria} value={filtros.category} onChange={(v) => set('category', v || '')}
              allowClear placeholder="Todas las categorías" searchPlaceholder="Buscar categoría…" />
          ))}
          {campo('Bodega', (
            <SearchableSelect options={bodegas.map((b) => ({ value: b._id, label: `${b.code ? `${b.code} - ` : ''}${b.name}` }))}
              value={filtros.warehouse} onChange={(v) => set('warehouse', v || '')} allowClear placeholder="Todas las bodegas" searchPlaceholder="Buscar bodega…" />
          ))}
          {campo('Producto', (
            <ProductSelect products={productosFiltro} value={filtros.product} onChange={(v) => set('product', v || '')} allowClear placeholder="Todos los productos" showStock={false} />
          ))}
        </div>
        <button type="submit" disabled={loading} className="px-4 py-2 bg-sky-500 text-white rounded-lg border-none cursor-pointer inline-flex items-center gap-2 disabled:opacity-50 hover:bg-sky-600">
          <HiOutlineMagnifyingGlass className="w-4 h-4" /> {loading ? 'Consultando…' : 'Consultar'}
        </button>
      </form>

      {!data ? (
        <div className="text-center text-slate-400 py-10">{loading ? 'Cargando…' : 'Elige el mes y la categoría y pulsa Consultar.'}</div>
      ) : (
        <>
          {/* Encabezado solo para el PDF (window.print) */}
          <div className="hidden print:block text-center">
            <p className="text-lg font-bold">Reporte de Costos de Venta - {data.periodo.etiqueta}</p>
          </div>
          <div className="bg-white rounded-xl border border-slate-200 overflow-x-auto">
            <table className="w-full text-sm">
              <thead className="bg-slate-100 text-slate-700">
                <tr>
                  <th className="px-2 py-2 text-left">Código</th>
                  <th className="px-2 py-2 text-left">Nombre</th>
                  <th className="px-2 py-2 text-left">Uni.</th>
                  <th className="px-2 py-2 text-right">PVP Prom.</th>
                  <th className="px-2 py-2 text-right">Costo Prom.</th>
                  <th className="px-2 py-2 text-right">Cant.</th>
                  <th className="px-2 py-2 text-right">Total Ventas</th>
                  <th className="px-2 py-2 text-right">Total Costo</th>
                  <th className="px-2 py-2 text-right">Margen</th>
                  <th className="px-2 py-2 text-right">% Costo</th>
                </tr>
              </thead>
              <tbody>
                {data.productos.length === 0 && (
                  <tr><td colSpan={10} className="px-3 py-8 text-center text-slate-400">No hubo ventas con esos filtros en {data.periodo.etiqueta}.</td></tr>
                )}
                {agrupar
                  ? data.categorias.map((c) => [
                    <tr key={`h-${c.categoriaId}`} className="bg-emerald-50/60 border-t border-slate-200">
                      <td colSpan={10} className="px-2 py-1.5 font-semibold text-emerald-800">{c.categoria}</td>
                    </tr>,
                    ...c.productos.map(filaProducto),
                    filaTotal(`Subtotal ${c.categoria}`, c.totales, "bg-slate-50 text-slate-700", `t-${c.categoriaId}`),
                  ])
                  : data.productos.map(filaProducto)}
                {data.productos.length > 0 && filaTotal('TOTAL', data.totales, 'bg-slate-100 text-slate-800')}
              </tbody>
            </table>
          </div>
          <div className="text-xs text-slate-500 space-y-1">
            <p>Ventas sin IVA (con descuento) de ventas completadas. % Costo = costo ÷ ventas. El costo es el de cada venta: salida de kardex, o en ventas importadas de Contífico su costo promedio de ese día (Contífico lo entrega con 2 decimales, por eso puede haber centavos de diferencia con su reporte).</p>
            {data.hayEstimados && (
              <p className="text-amber-700">
                <span className="px-1.5 py-0.5 rounded bg-amber-100 text-amber-800 mr-1">estimado</span>
                parte del costo de ese producto no estaba valorada en el kardex del sistema (capas en $0 o venta sin stock) y se tomó el último costo promedio conocido. En esos productos el reporte no coincide con el asiento de costo.
              </p>
            )}
          </div>
        </>
      )}
    </div>
  );
}
