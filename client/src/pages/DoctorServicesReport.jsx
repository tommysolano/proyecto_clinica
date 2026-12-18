/**
 * MÉTRICAS POR DOCTOR Y POR SERVICIO (dic-2026).
 *
 * Cada servicio de la cita cuenta para el doctor que lo atendió (se escoge al
 * asignar la atención). Un servicio de varios doctores se le cuenta a cada uno con
 * su valor completo y el reporte dice con quién lo trabajó. El valor es el
 * atendido: las sesiones prepagadas valen en la cita donde se usan.
 */
import { Fragment, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import toast from 'react-hot-toast';
import { HiOutlineArrowDownTray, HiOutlineMagnifyingGlass, HiOutlineUserGroup } from 'react-icons/hi2';
import api from '../api/axios';
import DateInput from '../components/DateInput';
import SearchableSelect from '../components/SearchableSelect';
import { downloadFile } from '../utils/download';
import { doctorOptionLabel } from '../utils/roles';
import ProfessionalActivityReport from '../components/ProfessionalActivityReport';
import ProfessionalProductSales from '../components/ProfessionalProductSales';
import { useAuth } from '../context/AuthContext';

const hoyEc = () => new Date().toLocaleDateString('en-CA', { timeZone: 'America/Guayaquil' });

/*
 * PERÍODO (dic-2026), como la navegación de días de la agenda: Día, Semana (lunes
 * a domingo) o Mes con anterior / siguiente / actual; o Período personalizado con
 * Desde–Hasta. Las fechas se cuentan sobre 'YYYY-MM-DD' en UTC para que el cambio
 * de hora del equipo no corra el día.
 */
const ymd = (d) => d.toISOString().slice(0, 10);
const utc = (s) => new Date(`${s}T12:00:00Z`);
const sumarDias = (s, n) => { const d = utc(s); d.setUTCDate(d.getUTCDate() + n); return ymd(d); };
function rangoDe(modo, ref) {
  if (modo === 'semana') { const lunes = sumarDias(ref, -((utc(ref).getUTCDay() + 6) % 7)); return [lunes, sumarDias(lunes, 6)]; }
  if (modo === 'mes') { const d = utc(ref); return [`${ref.slice(0, 8)}01`, ymd(new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0, 12)))]; }
  return [ref, ref];
}
function moverRango(modo, desde, n) {
  if (modo === 'mes') { const d = utc(desde); return rangoDe('mes', ymd(new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + n, 1, 12)))); }
  return rangoDe(modo, sumarDias(desde, modo === 'semana' ? 7 * n : n));
}
const PASO = {
  dia: { atras: 'Día anterior', adelante: 'Día siguiente', actual: 'Hoy' },
  semana: { atras: 'Semana anterior', adelante: 'Semana siguiente', actual: 'Esta semana' },
  mes: { atras: 'Mes anterior', adelante: 'Mes siguiente', actual: 'Este mes' },
};
const etiquetaRango = (modo, desde, hasta) => modo === 'mes'
  ? utc(desde).toLocaleDateString('es-EC', { month: 'long', year: 'numeric', timeZone: 'UTC' }).replace(/^./, (c) => c.toUpperCase())
  : `${utc(desde).toLocaleDateString('es-EC', { timeZone: 'UTC' })} – ${utc(hasta).toLocaleDateString('es-EC', { timeZone: 'UTC' })}`;
const money = (n) => `$${Number(n || 0).toLocaleString('es-EC', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const fecha = (d) => new Date(d).toLocaleDateString('es-EC', { timeZone: 'America/Guayaquil' });

export default function DoctorServicesReport() {
  const { user } = useAuth();
  const [modo, setModo] = useState('mes');
  const [desde, setDesde] = useState(() => rangoDe('mes', hoyEc())[0]);
  const [hasta, setHasta] = useState(() => rangoDe('mes', hoyEc())[1]);
  const [doctor, setDoctor] = useState('');
  const [product, setProduct] = useState('');
  const [productSort, setProductSort] = useState('date-desc');
  const [area, setArea] = useState('doctor');
  const [clinic, setClinic] = useState('all');
  const [clinics, setClinics] = useState([]);
  const [activity, setActivity] = useState(null);
  const [tab, setTab] = useState('productSales');
  const [applied, setApplied] = useState(null);
  const [doctores, setDoctores] = useState([]);
  const [data, setData] = useState(null);
  const [cargando, setCargando] = useState(false);
  const [abierto, setAbierto] = useState(null);
  const [verDetalle, setVerDetalle] = useState(null);

  useEffect(() => {
    api.get('/reports/professional-clinics').then(({ data: d }) => setClinics(d || [])).catch(() => setClinics([]));
  }, []);
  useEffect(() => {
    let active = true;
    api.get('/reports/professionals', { params: { area, clinic } }).then(({ data: d }) => { if (active) setDoctores(d || []); }).catch(() => { if (active) setDoctores([]); });
    return () => { active = false; };
  }, [area, clinic]);

  const params = { startDate: desde, endDate: hasta, area, clinic, productSort, ...(doctor ? { doctor } : {}), ...(product ? { product } : {}) };
  const consultar = async (query = params) => {
    setCargando(true);
    try {
      const [{ data: d }, { data: a }] = await Promise.all([
        api.get('/reports/doctor-services', { params: query }), api.get('/reports/professional-activity', { params: query }),
      ]);
      setData(d);
      setActivity(a);
      setApplied(query);
      setAbierto(d.doctores.length === 1 ? d.doctores[0].doctorId : null);
    } catch (e) {
      toast.error(e.response?.data?.message || 'No se pudo armar el reporte');
    } finally {
      setCargando(false);
    }
  };
  const filterPurchases = async (changes) => {
    if (cargando) return;
    if (changes.startDate) { setDesde(changes.startDate); setModo('personalizado'); }
    if (changes.endDate) setHasta(changes.endDate);
    if (changes.productSort) setProductSort(changes.productSort);
    await consultar({ ...applied, ...changes });
  };
  const pageActivity = async (page) => {
    if (cargando) return;
    setCargando(true);
    try { setActivity((await api.get('/reports/professional-activity', { params: { ...applied, page } })).data); }
    catch (e) { toast.error(e.response?.data?.message || 'No se pudo cargar la página'); }
    finally { setCargando(false); }
  };
  useEffect(() => { consultar(); /* primera carga */ }, []); // eslint-disable-line react-hooks/exhaustive-deps

  // Día, semana y mes consultan al moverse, como la agenda; el personalizado espera a Consultar.
  const irA = ([d, h]) => {
    if (cargando) return;
    setDesde(d);
    setHasta(h);
    consultar({ ...params, startDate: d, endDate: h });
  };
  const cambiarModo = (m) => {
    setModo(m);
    if (m !== 'personalizado') irA(rangoDe(m, hoyEc()));
  };
  const rangoActual = modo === 'personalizado' ? null : rangoDe(modo, hoyEc());
  const enActual = rangoActual && rangoActual[0] === desde && rangoActual[1] === hasta;
  const botonNav = 'px-3 py-2 rounded-lg bg-white border border-slate-200 hover:bg-slate-50 cursor-pointer text-sm shrink-0 disabled:opacity-50';

  const excel = () => downloadFile(tab === 'atenciones' ? '/reports/doctor-services.xlsx' : '/reports/professional-activity.xlsx', { params: applied, filename: 'metricas_profesionales.xlsx' })
    .catch(() => toast.error('No se pudo descargar el Excel'));

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-xl font-semibold text-slate-800 flex items-center gap-2">
            <HiOutlineUserGroup className="w-6 h-6 text-emerald-600" /> Métricas por profesional
          </h1>
          <p className="text-sm text-slate-500">
            Productos comprados, sueros aplicados y servicios realizados por profesional.
          </p>
        </div>
        <button type="button" onClick={excel} disabled={!data || cargando}
          className="flex items-center gap-1.5 px-4 py-2 rounded-xl border border-slate-200 bg-white text-sm text-slate-700 hover:bg-slate-50 cursor-pointer disabled:opacity-40">
          <HiOutlineArrowDownTray className="w-4 h-4" /> Excel
        </button>
      </div>

      <div className="bg-white border border-slate-200 rounded-2xl p-4 flex flex-wrap items-end gap-3">
        <label className="text-xs text-slate-500">Período
          <select value={modo} onChange={(e) => cambiarModo(e.target.value)} disabled={cargando} className="block mt-1 border border-slate-200 rounded-xl px-2 py-2 text-sm">
            <option value="dia">Día</option><option value="semana">Semana</option><option value="mes">Mes</option><option value="personalizado">Período personalizado</option>
          </select>
        </label>
        {modo === 'personalizado' ? <>
          <label className="text-xs text-slate-500 flex flex-col">Desde
            <DateInput value={desde} max={hasta} onChange={(e) => setDesde(e.target.value)} className="block mt-1 border border-slate-200 rounded-xl px-2 py-1.5 text-sm" />
          </label>
          <label className="text-xs text-slate-500 flex flex-col">Hasta
            <DateInput value={hasta} min={desde} onChange={(e) => setHasta(e.target.value)} className="block mt-1 border border-slate-200 rounded-xl px-2 py-1.5 text-sm" />
          </label>
        </> : (
          <div className="flex items-center gap-1.5">
            <button type="button" onClick={() => irA(moverRango(modo, desde, -1))} disabled={cargando} title={PASO[modo].atras} aria-label={PASO[modo].atras} className={botonNav}>
              <span className="md:hidden">‹</span><span className="hidden md:inline">‹ {PASO[modo].atras}</span>
            </button>
            {modo === 'dia'
              ? <DateInput value={desde} onChange={(e) => /^\d{4}-\d{2}-\d{2}$/.test(e.target.value) && irA([e.target.value, e.target.value])} className="px-3 py-2 border border-slate-200 rounded-xl text-sm bg-slate-50/50" />
              : <span className="px-3 py-2 border border-slate-200 rounded-xl text-sm bg-slate-50/50 text-slate-700 whitespace-nowrap">{etiquetaRango(modo, desde, hasta)}</span>}
            <button type="button" onClick={() => irA(moverRango(modo, desde, 1))} disabled={cargando} title={PASO[modo].adelante} aria-label={PASO[modo].adelante} className={botonNav}>
              <span className="md:hidden">›</span><span className="hidden md:inline">{PASO[modo].adelante} ›</span>
            </button>
            <button type="button" onClick={() => irA(rangoActual)} disabled={cargando}
              className={`px-3 py-2 rounded-lg cursor-pointer text-sm shrink-0 disabled:opacity-50 ${enActual ? 'bg-emerald-600 text-white border-none' : 'bg-white text-slate-600 border border-slate-200 hover:bg-slate-50'}`}>
              {PASO[modo].actual}
            </button>
          </div>
        )}
        <label className="text-xs text-slate-500">Área
          <select value={area} onChange={(e) => { setArea(e.target.value); setDoctor(''); }} className="block mt-1 border border-slate-200 rounded-xl px-2 py-2 text-sm">
            <option value="doctor">Doctores</option><option value="enfermeria">Enfermería</option>
          </select>
        </label>
        <div className="text-xs text-slate-500 min-w-[220px]">Sucursal
          <div className="mt-1"><SearchableSelect options={clinics} value={clinic === 'all' ? '' : clinic} onChange={(v) => { setClinic(v || 'all'); setDoctor(''); }} placeholder="Todas las accesibles" allowClear /></div>
        </div>
        <div className="text-xs text-slate-500 min-w-[260px]">Profesional
          <div className="mt-1">
            <SearchableSelect
              options={doctores}
              value={doctor}
              onChange={(v) => setDoctor(v || '')}
              getLabel={(d) => `${area === 'doctor' ? doctorOptionLabel(d) : d.name}${d.active === false ? ' (inactivo)' : ''}`}
              placeholder={area === 'doctor' ? 'Todos los doctores' : 'Todo el personal de enfermería'}
              allowClear
            />
          </div>
        </div>
        <div className="text-xs text-slate-500 min-w-[260px]">Producto o suero de receta
          <div className="mt-1"><SearchableSelect options={activity?.productSales?.products || []} value={product} onChange={(v) => { setProduct(v || ''); setTab('productSales'); }} placeholder="Todos los productos vendidos" allowClear wrapOptions /></div>
          <span className="block mt-1">Filtra compras y sueros aplicados con producto identificado.</span>
        </div>
        <button type="button" onClick={() => consultar()} disabled={cargando}
          className="flex items-center gap-1.5 px-4 py-2 rounded-xl bg-emerald-600 text-white text-sm font-medium hover:bg-emerald-700 border-none cursor-pointer disabled:opacity-50">
          <HiOutlineMagnifyingGlass className="w-4 h-4" /> {cargando ? 'Consultando…' : 'Consultar'}
        </button>
      </div>
      {cargando && <p className="text-sm text-slate-500" role="status">Consultando métricas…</p>}

      {activity && <>
        {tab !== 'productSales' && <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
          {[
            ['Recetas emitidas', activity.summary.recipes], ['Recetas con venta vinculada', activity.summary.soldRecipes],
            ['Recetas con venta pagada', activity.summary.paidRecipes], ['Recetas sin venta vinculada', activity.summary.pendingRecipes],
            ['Ventas recomendadas', activity.summary.recommendations], ['Importe de ventas recomendadas', money(activity.summary.recommendedSales)],
            ...(activity.canSeeCommissions ? [['Comisión por recomendaciones', money(activity.summary.recommendationCommission)]] : []),
          ].map(([label, value]) => <div key={label} className="bg-white border border-slate-200 rounded-2xl px-4 py-3"><p className="text-xs text-slate-500">{label}</p><p className="text-2xl font-semibold text-slate-800">{value}</p></div>)}
        </div>}
        {user?.isSuperAdmin && <Link className="text-sm text-emerald-700 underline" to={`/commissions?tab=${applied?.area === 'enfermeria' ? 'enfermeria' : 'doctores'}`}>Ver tarifas y pagos en Comisiones</Link>}
        {applied && JSON.stringify(params) !== JSON.stringify(applied) && <p className="text-sm text-amber-700">Hay filtros cambiados. Pulsa Consultar para actualizar los resultados y la exportación.</p>}
        <div className="flex gap-1 flex-wrap bg-emerald-50 p-1 rounded-xl w-fit">
          {[['productSales', 'Productos, sueros y servicios'], ['atenciones', 'Atenciones'], ['recipes', 'Recetas'], ['recommendations', 'Recomendaciones'], ...(activity.canSeeCommissions ? [['commissions', 'Comisiones por recomendación']] : [])].map(([key, label]) => <button type="button" key={key} onClick={() => setTab(key)} className={`px-4 py-2 rounded-lg text-sm border-none cursor-pointer ${tab === key ? 'bg-white text-emerald-700 shadow-sm' : 'bg-transparent text-slate-600'}`}>{label}</button>)}
        </div>
      </>}
      {tab === 'productSales' && <ProfessionalProductSales data={activity?.productSales} filters={applied} onFilters={filterPurchases} canSeeSales={activity?.canSeeCommissions} onPage={pageActivity} loading={cargando} />}
      {tab !== 'atenciones' && tab !== 'productSales' && <ProfessionalActivityReport data={activity} tab={tab} onPage={pageActivity} loading={cargando} />}

      {data && tab === 'atenciones' && (
        <>
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
            <div className="bg-white border border-slate-200 rounded-2xl px-4 py-3">
              <p className="text-xs text-slate-500">Citas atendidas</p>
              <p className="text-2xl font-semibold text-slate-800">{data.totales.citas}</p>
            </div>
            <div className="bg-white border border-slate-200 rounded-2xl px-4 py-3">
              <p className="text-xs text-slate-500">Servicios realizados</p>
              <p className="text-2xl font-semibold text-slate-800">{data.totales.servicios}</p>
            </div>
            <div className="bg-white border border-slate-200 rounded-2xl px-4 py-3">
              <p className="text-xs text-slate-500">Valor atendido identificado</p>
              <p className="text-2xl font-semibold text-slate-800">{money(data.totales.valor)}</p>
              {data.totales.sinValor > 0 && <p className="text-xs text-amber-700">{data.totales.sinValor} citas sin valor identificado</p>}
            </div>
          </div>
          <p className="text-[11px] text-slate-500 -mt-1">
            Los totales cuentan cada servicio una vez. Un servicio compartido se le cuenta a cada profesional con su
            valor completo, así que la suma por profesional puede ser mayor. Las citas antiguas sin detalle por servicio se identifican en el listado. Los cobros sin enlace a una cita solo se concilian por coincidencia única de paciente y servicio, hasta 7 días antes o después y dentro de la misma empresa; el detalle lo indica. Los valores sin identificar quedan fuera de la suma.
          </p>

          <div className="bg-white border border-slate-200 rounded-2xl overflow-x-auto">
            <table className="w-full text-sm">
              <thead className="bg-slate-50 text-slate-500 text-xs">
                <tr>
                  <th className="text-left px-3 py-2">Profesional</th>
                  <th className="text-right px-3 py-2">Citas</th>
                  <th className="text-right px-3 py-2">Servicios</th>
                  <th className="text-right px-3 py-2">Atenciones compartidas</th>
                  <th className="text-right px-3 py-2">Valor identificado</th>
                </tr>
              </thead>
              <tbody>
                {data.doctores.length === 0 && (
                  <tr><td colSpan={5} className="px-3 py-6 text-center text-slate-400">No hay citas atendidas en ese rango.</td></tr>
                )}
                {data.doctores.map((d) => (
                  <Fragment key={d.doctorId}>
                    <tr className="border-t border-slate-100 hover:bg-slate-50 cursor-pointer" onClick={() => setAbierto(abierto === d.doctorId ? null : d.doctorId)}>
                      <td className="px-3 py-2 font-medium text-slate-800">{abierto === d.doctorId ? '▾' : '▸'} {d.doctor}</td>
                      <td className="px-3 py-2 text-right">{d.citas}</td>
                      <td className="px-3 py-2 text-right">{d.servicios}</td>
                      <td className="px-3 py-2 text-right">{d.compartidos || '—'}</td>
                      <td className="px-3 py-2 text-right font-semibold">{d.sinValor === d.citas ? 'Sin valor identificado' : money(d.valor)}{d.sinValor > 0 && <p className="text-xs font-normal text-amber-700">{d.sinValor} citas sin valor</p>}</td>
                    </tr>
                    {abierto === d.doctorId && (
                      <tr className="bg-slate-50/60">
                        <td colSpan={5} className="px-3 py-3">
                          <table className="w-full text-xs">
                            <thead className="text-slate-500">
                              <tr>
                                <th className="text-left py-1">Servicio</th>
                                <th className="text-right py-1">Cantidad</th>
                                <th className="text-right py-1">Valor</th>
                                <th className="text-left py-1 pl-4">Trabajado con otros profesionales</th>
                              </tr>
                            </thead>
                            <tbody>
                              {d.porServicio.map((p) => (
                                <tr key={p.servicio} className="border-t border-slate-100">
                                  <td className="py-1">{p.servicio}</td>
                                  <td className="py-1 text-right">{p.cantidad}</td>
                                  <td className="py-1 text-right">{p.sinValor === p.cantidad ? "Sin valor identificado" : money(p.valor)}{p.sinValor > 0 && <p className="text-amber-700">{p.sinValor} sin valor</p>}</td>
                                  <td className="py-1 pl-4 text-slate-600">
                                    {p.compartidos ? `${p.compartidos} ${p.compartidos === 1 ? 'vez' : 'veces'} con ${p.conQuien.join(', ')}` : '—'}
                                  </td>
                                </tr>
                              ))}
                            </tbody>
                          </table>
                          <button type="button" onClick={() => setVerDetalle(verDetalle === d.doctorId ? null : d.doctorId)}
                            className="mt-2 text-[11px] text-emerald-700 hover:underline bg-transparent border-none cursor-pointer p-0">
                            {verDetalle === d.doctorId ? 'Ocultar las citas' : `Ver las ${d.detalle.length} atenciones`}
                          </button>
                          {verDetalle === d.doctorId && (
                            <table className="w-full text-xs mt-2">
                              <thead className="text-slate-500">
                                <tr>
                                  <th className="text-left py-1">Fecha</th>
                                  <th className="text-left py-1">Paciente</th>
                                  <th className="text-left py-1">Servicio</th>
                                  <th className="text-right py-1">Valor</th>
                                  <th className="text-left py-1 pl-4">Observación</th>
                                </tr>
                              </thead>
                              <tbody>
                                {d.detalle.map((x, i) => (
                                  <tr key={`${x.citaId}-${i}`} className="border-t border-slate-100 align-top">
                                    <td className="py-1 whitespace-nowrap">{fecha(x.fecha)} {x.hora}</td>
                                    <td className="py-1">{x.paciente}</td>
                                    <td className="py-1">{x.servicio}</td>
                                    <td className="py-1 text-right">{x.valor == null ? "Sin valor identificado" : money(x.valor)}</td>
                                    <td className="py-1 pl-4 text-slate-600">
                                      {x.sales?.map((v) => <span key={v.id} className="block">Factura: {v.invoiceNumber || 'Sin factura emitida'}{v.reconciliation && <span className="block text-amber-700">{v.reconciliation}</span>}</span>)}
                                      {x.conOtros.length > 0 && <span className="block text-amber-700">Con {x.conOtros.join(', ')}</span>}
                                      {x.sinDetalle && <span className="block text-slate-400">Cita anterior: sin detalle por servicio</span>}
                                      {x.prepagoDejado.map((p, j) => (
                                        <span key={`d${j}`} className="block text-indigo-700">Dejó prepagado {p.sesiones} sesiones de {p.producto} = {money(p.total)}</span>
                                      ))}
                                      {x.sesionesPrepagadas.map((p, j) => (
                                        <span key={`s${j}`} className="block text-indigo-700">{p.n ? `Sesión ${p.n} de ${p.de}` : 'Sesión'} prepagada</span>
                                      ))}
                                    </td>
                                  </tr>
                                ))}
                              </tbody>
                            </table>
                          )}
                        </td>
                      </tr>
                    )}
                  </Fragment>
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}
    </div>
  );
}
