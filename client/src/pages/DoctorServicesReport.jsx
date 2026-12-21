/**
 * MÉTRICAS POR PROFESIONAL (rediseño dic-2026).
 *
 * Una sola vista: filtros, tarjetas de resumen y el ranking por profesional. Cada
 * profesional se despliega con lo que vendió, los sueros aplicados y los servicios
 * realizados, ítem por ítem, y su PDF. Las ventas cuentan para el doctor por la
 * receta vinculada o por el «Recomendado por» del cobro (services/prescribedProductSales).
 */
import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import toast from 'react-hot-toast';
import { HiOutlineArrowDownTray, HiOutlineMagnifyingGlass, HiOutlineUserGroup } from 'react-icons/hi2';
import api from '../api/axios';
import DateInput from '../components/DateInput';
import SearchableSelect from '../components/SearchableSelect';
import { downloadFile } from '../utils/download';
import { doctorOptionLabel } from '../utils/roles';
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

export default function DoctorServicesReport() {
  const { user } = useAuth();
  const [modo, setModo] = useState('mes');
  const [desde, setDesde] = useState(() => rangoDe('mes', hoyEc())[0]);
  const [hasta, setHasta] = useState(() => rangoDe('mes', hoyEc())[1]);
  const [doctor, setDoctor] = useState('');
  const [product, setProduct] = useState('');
  const [area, setArea] = useState('doctor');
  const [clinic, setClinic] = useState('all');
  const [clinics, setClinics] = useState([]);
  const [activity, setActivity] = useState(null);
  const [applied, setApplied] = useState(null);
  const [doctores, setDoctores] = useState([]);
  const [cargando, setCargando] = useState(false);

  useEffect(() => {
    api.get('/reports/professional-clinics').then(({ data: d }) => setClinics(d || [])).catch(() => setClinics([]));
  }, []);
  useEffect(() => {
    let active = true;
    api.get('/reports/professionals', { params: { area, clinic } }).then(({ data: d }) => { if (active) setDoctores(d || []); }).catch(() => { if (active) setDoctores([]); });
    return () => { active = false; };
  }, [area, clinic]);

  const params = { startDate: desde, endDate: hasta, area, clinic, ...(doctor ? { doctor } : {}), ...(product ? { product } : {}) };
  const consultar = async (query = params) => {
    setCargando(true);
    try {
      // `vista: 'ranking'`: el servidor no calcula recetas, recomendaciones ni comisiones.
      const { data: a } = await api.get('/reports/professional-activity', { params: { ...query, vista: 'ranking' } });
      setActivity(a);
      setApplied(query);
    } catch (e) {
      toast.error(e.response?.data?.message || 'No se pudo armar el reporte');
    } finally {
      setCargando(false);
    }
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

  const excel = () => downloadFile('/reports/professional-activity.xlsx', { params: applied, filename: 'metricas_profesionales.xlsx' })
    .catch(() => toast.error('No se pudo descargar el Excel'));
  const pdf = (d) => downloadFile('/reports/professional-activity/doctor.pdf', { params: { ...applied, doctor: d.id } })
    .catch((e) => toast.error(e.message || 'No se pudo descargar el PDF'));

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-xl font-semibold text-slate-800 flex items-center gap-2">
            <HiOutlineUserGroup className="w-6 h-6 text-emerald-600" /> Métricas por profesional
          </h1>
          <p className="text-sm text-slate-500">Lo que vendió, los sueros aplicados y los servicios realizados por cada profesional.</p>
        </div>
        <button type="button" onClick={excel} disabled={!applied || cargando}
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
        <div className="text-xs text-slate-500 min-w-[260px]">Producto, servicio o suero
          <div className="mt-1"><SearchableSelect options={activity?.productSales?.products || []} value={product} onChange={(v) => setProduct(v || '')} placeholder="Todos los vendidos" allowClear wrapOptions /></div>
        </div>
        <button type="button" onClick={() => consultar()} disabled={cargando}
          className="flex items-center gap-1.5 px-4 py-2 rounded-xl bg-emerald-600 text-white text-sm font-medium hover:bg-emerald-700 border-none cursor-pointer disabled:opacity-50">
          <HiOutlineMagnifyingGlass className="w-4 h-4" /> {cargando ? 'Consultando…' : 'Consultar'}
        </button>
      </div>
      {applied && JSON.stringify(params) !== JSON.stringify(applied) && <p className="text-sm text-amber-700">Hay filtros cambiados. Pulsa Consultar para actualizar los resultados.</p>}
      {user?.isSuperAdmin && <Link className="text-sm text-emerald-700 underline" to={`/commissions?tab=${applied?.area === 'enfermeria' ? 'enfermeria' : 'doctores'}`}>Ver tarifas y pagos en Comisiones</Link>}

      <ProfessionalProductSales data={activity?.productSales} onPdf={pdf} loading={cargando} />
    </div>
  );
}
