import { useCallback, useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import toast from 'react-hot-toast';
import { HiOutlineArrowDownTray, HiOutlineDocumentArrowDown, HiOutlineArrowPath } from 'react-icons/hi2';
import api from '../../api/axios';
import DateInput from '../../components/DateInput';
import SourceDocLink from '../../components/SourceDocLink';
import { fmt, fmtDate } from './_utils';

/**
 * CUENTAS POR COBRAR / POR PAGAR (nov-2026, pedido del contador).
 *
 * Una tarjeta por cliente (o proveedor) con sus facturas PENDIENTES —solo el saldo: si
 * debía 100 y abonó 50, aparece 50—, el atraso de cada una y el botón «Descargar estado
 * de cuenta» (PDF). Los datos salen de GET /subledger/cartera (services/estadoCuenta), la
 * misma fuente que el PDF.
 */

const hoyLocal = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Guayaquil' }).format(new Date());
const POR_PAGINA = 40;

const FILTROS = [
  { k: 'todos', t: 'Todos' },
  { k: 'vencidos', t: 'Vencidos' },
  { k: 'mas30', t: 'Vencidos +30 días' },
  { k: 'porVencer', t: 'Al día' },
];

function Kpi({ titulo, valor, detalle, tono = 'slate' }) {
  const color = { slate: 'text-slate-800', amber: 'text-amber-600', red: 'text-rose-600', green: 'text-emerald-700' }[tono];
  return (
    <div className="bg-white rounded-2xl border border-slate-200 px-4 py-3">
      <p className="text-xs text-slate-500">{titulo}</p>
      <p className={`text-2xl font-bold ${color}`}>${fmt(valor)}</p>
      <p className="text-xs text-slate-400">{detalle}</p>
    </div>
  );
}

function diasTexto(d) {
  if (d > 0) return { t: `${d} d`, cls: d > 60 ? 'text-rose-600 font-semibold' : 'text-amber-600 font-semibold' };
  if (d === 0) return { t: 'vence hoy', cls: 'text-amber-600' };
  return { t: `faltan ${-d} d`, cls: 'text-slate-400' };
}

export default function CarteraContraparte({ side = 'AR' }) {
  const esProveedor = side === 'AP';
  const quien = esProveedor ? 'proveedor' : 'cliente';
  const quienes = esProveedor ? 'proveedores' : 'clientes';
  const [asOf, setAsOf] = useState(hoyLocal());
  const [q, setQ] = useState('');
  const [busqueda, setBusqueda] = useState('');
  const [filtro, setFiltro] = useState('todos');
  const [data, setData] = useState(null);
  const [cargando, setCargando] = useState(false);
  const [visibles, setVisibles] = useState(POR_PAGINA);
  const [bajando, setBajando] = useState('');

  // El buscador espera a que se deje de escribir.
  useEffect(() => {
    const t = setTimeout(() => setBusqueda(q.trim()), 350);
    return () => clearTimeout(t);
  }, [q]);

  const cargar = useCallback(async () => {
    setCargando(true);
    try {
      const r = await api.get('/subledger/cartera', { params: { side, asOf, q: busqueda || undefined } });
      setData(r.data);
      setVisibles(POR_PAGINA);
    } catch (e) {
      toast.error(e.response?.data?.message || 'No se pudo cargar la cartera');
    } finally {
      setCargando(false);
    }
  }, [side, asOf, busqueda]);
  useEffect(() => { cargar(); }, [cargar]);

  const partes = useMemo(() => {
    const todas = data?.partes || [];
    if (filtro === 'vencidos') return todas.filter((p) => p.vencido > 0.005);
    if (filtro === 'mas30') return todas.filter((p) => (p.maxAtraso || 0) > 30);
    if (filtro === 'porVencer') return todas.filter((p) => p.vencido <= 0.005);
    return todas;
  }, [data, filtro]);

  const descargarEstado = async (p) => {
    setBajando(p.clave);
    try {
      const params = { side, asOf, ...(p.partyRef ? { partyRef: p.partyRef } : { doc: p.docId }) };
      const res = await api.get('/subledger/estado-cuenta.pdf', { params, responseType: 'blob' });
      const url = URL.createObjectURL(res.data);
      const a = document.createElement('a');
      const nombre = String(p.partyName || quien).normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^A-Za-z0-9]+/g, '_');
      a.href = url; a.download = `estado_de_cuenta_${nombre}.pdf`; a.click();
      URL.revokeObjectURL(url);
    } catch (e) {
      let msg = 'No se pudo generar el estado de cuenta';
      try { msg = JSON.parse(await e.response?.data?.text())?.message || msg; } catch { /* blob sin JSON */ }
      toast.error(msg);
    } finally {
      setBajando('');
    }
  };

  /** Reporte de TODAS las facturas pendientes (Excel), con los mismos filtros de corte y búsqueda. */
  const descargarExcel = async () => {
    try {
      const params = { side, view: 'documents', status: 'PENDING', asOf, ...(busqueda ? { q: busqueda } : {}) };
      const res = await api.get('/subledger/export.xlsx', { params, responseType: 'blob' });
      const url = URL.createObjectURL(res.data);
      const a = document.createElement('a');
      a.href = url; a.download = `${esProveedor ? 'cuentas_por_pagar' : 'cuentas_por_cobrar'}_pendientes_${asOf}.xlsx`; a.click();
      URL.revokeObjectURL(url);
    } catch { toast.error('Error al exportar'); }
  };

  const fichaDe = (p) => {
    if (!p.partyRef) return null;
    if (p.partyModel === 'Patient') return `/patients/${p.partyRef}`;
    if (p.partyModel === 'Supplier') return `/accounting/suppliers?q=${encodeURIComponent(p.identificacion || p.partyName)}`;
    return null;
  };

  const k = data?.kpis;
  return (
    <div className="space-y-4">
      <div className="flex items-start justify-between flex-wrap gap-3">
        <div>
          <p className="text-xs font-semibold tracking-wider text-slate-400 uppercase">Cobranzas y pagos</p>
          <h1 className="text-2xl font-bold text-slate-800 tracking-tight">{esProveedor ? 'Cuentas por pagar' : 'Cuentas por cobrar'}</h1>
          <p className="text-sm text-slate-500">
            Facturas pendientes de {esProveedor ? 'pago' : 'cobro'} por {quien}: solo el saldo que queda
            (lo abonado ya está descontado). Atraso = días desde el vencimiento a la fecha de corte.
          </p>
        </div>
        <button onClick={cargar} disabled={cargando} className="px-3 py-2 bg-white border border-slate-200 rounded-xl text-sm flex items-center gap-1.5 disabled:opacity-50">
          <HiOutlineArrowPath className={`w-4 h-4 ${cargando ? 'animate-spin' : ''}`} /> Actualizar
        </button>
      </div>

      {k && (
        <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
          <Kpi titulo={esProveedor ? 'Por pagar' : 'Cartera abierta'} valor={k.total} detalle={`${k.contrapartes} ${k.contrapartes === 1 ? quien : quienes} · ${k.documentos} facturas`} />
          <Kpi titulo="Vencido" valor={k.vencido} detalle={`${k.pctVencido}% del total · ${k.contrapartesVencidas} ${quienes}`} tono="amber" />
          <Kpi titulo="Vencido más de 30 días" valor={k.vencidoMas30} detalle={`${k.contrapartesMas30} ${quienes}`} tono="red" />
          <Kpi titulo="Al día (por vencer)" valor={k.porVencer} detalle="todavía no vence" tono="green" />
        </div>
      )}

      <div className="flex flex-wrap items-end gap-2">
        <div className="flex flex-wrap gap-1.5">
          {FILTROS.map((f) => (
            <button key={f.k} onClick={() => { setFiltro(f.k); setVisibles(POR_PAGINA); }}
              className={`px-3.5 py-1.5 rounded-full text-sm border ${filtro === f.k ? 'bg-slate-800 text-white border-slate-800' : 'bg-white text-slate-600 border-slate-200'}`}>
              {f.t}
            </button>
          ))}
        </div>
        <div className="flex-1" />
        <label className="text-xs text-slate-500 flex flex-col gap-1">
          Fecha de corte
          <DateInput value={asOf} onChange={(e) => setAsOf(e.target.value || hoyLocal())} className="px-3 py-2 border border-slate-200 rounded-lg text-sm" />
        </label>
        <label className="text-xs text-slate-500 flex flex-col gap-1 min-w-[220px]">
          Buscar
          <input type="text" value={q} onChange={(e) => setQ(e.target.value)} placeholder={`Nombre del ${quien} o N° de factura`}
            className="px-3 py-2 border border-slate-200 rounded-lg text-sm" />
        </label>
        <button onClick={descargarExcel} className="px-3 py-2 bg-slate-700 text-white rounded-xl text-sm flex items-center gap-1.5">
          <HiOutlineArrowDownTray className="w-4 h-4" /> Excel de pendientes
        </button>
      </div>

      {cargando && !data && <p className="text-center text-slate-400 py-10">Cargando…</p>}
      {data && !partes.length && (
        <p className="text-center text-slate-400 py-10 bg-white rounded-2xl border border-slate-200">
          {filtro === 'todos' ? `No hay facturas pendientes de ${esProveedor ? 'pago' : 'cobro'}.` : 'Nadie en este filtro.'}
        </p>
      )}

      <div className="space-y-3">
        {partes.slice(0, visibles).map((p) => {
          const ficha = fichaDe(p);
          const atraso = p.maxAtraso > 0 ? diasTexto(p.maxAtraso) : null;
          return (
            <div key={p.clave} className="bg-white rounded-2xl border border-slate-200 overflow-hidden">
              <div className="flex items-start justify-between gap-3 flex-wrap px-4 py-3 border-b border-slate-100">
                <div className="min-w-0">
                  <p className="font-semibold text-slate-800">{p.partyName}</p>
                  <p className="text-xs text-slate-500">
                    {[p.identificacion, `Condición: ${p.condicion}`, p.responsables?.length ? `${esProveedor ? 'Registró' : 'Cajero'}: ${p.responsables.join(', ')}` : '']
                      .filter(Boolean).join(' · ')}
                  </p>
                </div>
                <div className="text-right">
                  <p className="text-xl font-bold text-slate-800">${fmt(p.total)}</p>
                  {p.vencido > 0.005
                    ? <p className="text-xs text-rose-600 font-semibold">${fmt(p.vencido)} vencido · atraso máx. {atraso?.t}</p>
                    : <p className="text-xs text-emerald-600">Al día</p>}
                </div>
              </div>
              <div className="overflow-x-auto">
                <table className="tbl text-sm">
                  <thead className="text-xs text-slate-500">
                    <tr>
                      <th className="px-4 py-2 text-left">Factura</th>
                      <th className="px-3 py-2 text-left">Emisión</th>
                      <th className="px-3 py-2 text-left">Vence</th>
                      <th className="px-3 py-2 text-right">Atraso</th>
                      <th className="px-3 py-2 text-right">Total</th>
                      <th className="px-3 py-2 text-right">Abonado</th>
                      <th className="px-4 py-2 text-right">Saldo</th>
                    </tr>
                  </thead>
                  <tbody>
                    {p.documentos.map((d) => {
                      const dt = diasTexto(d.dias);
                      return (
                        <tr key={d.id} className="border-t border-slate-100">
                          <td className="px-4 py-1.5 font-mono text-xs"><SourceDocLink model={d.sourceModel} id={d.sourceRef} number={d.numero || d.docType} /></td>
                          <td className="px-3 py-1.5">{fmtDate(d.emision)}</td>
                          <td className={`px-3 py-1.5 ${d.dias > 0 ? 'text-rose-600' : ''}`}>{fmtDate(d.vence)}</td>
                          <td className={`px-3 py-1.5 text-right ${dt.cls}`}>{dt.t}</td>
                          <td className="px-3 py-1.5 text-right text-slate-500">${fmt(d.total)}</td>
                          <td className="px-3 py-1.5 text-right text-slate-500">{d.abonado > 0.005 ? `$${fmt(d.abonado)}` : '—'}</td>
                          <td className="px-4 py-1.5 text-right font-semibold">${fmt(d.saldo)}</td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
              <div className="flex flex-wrap items-center gap-2 px-4 py-2.5 bg-slate-50/60 border-t border-slate-100">
                <button onClick={() => descargarEstado(p)} disabled={bajando === p.clave}
                  className="px-3 py-1.5 bg-white border border-slate-300 rounded-lg text-sm font-medium flex items-center gap-1.5 disabled:opacity-50">
                  <HiOutlineDocumentArrowDown className="w-4 h-4" /> {bajando === p.clave ? 'Generando…' : 'Descargar estado de cuenta'}
                </button>
                {ficha && <Link to={ficha} className="text-sm text-sky-700 underline">Abrir ficha</Link>}
              </div>
            </div>
          );
        })}
      </div>
      {partes.length > visibles && (
        <div className="text-center">
          <button onClick={() => setVisibles((v) => v + POR_PAGINA)} className="px-4 py-2 bg-white border border-slate-200 rounded-xl text-sm">
            Ver más ({partes.length - visibles} {quienes} más)
          </button>
        </div>
      )}
    </div>
  );
}
