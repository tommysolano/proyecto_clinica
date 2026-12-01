/**
 * MÉTRICAS POR DOCTOR Y POR SERVICIO (dic-2026).
 *
 * Cada servicio de la cita cuenta para el doctor que lo atendió (se escoge al
 * asignar la atención). Un servicio de varios doctores se le cuenta a cada uno con
 * su valor completo y el reporte dice con quién lo trabajó. El valor es el
 * atendido: las sesiones prepagadas valen en la cita donde se usan.
 */
import { Fragment, useEffect, useState } from 'react';
import toast from 'react-hot-toast';
import { HiOutlineArrowDownTray, HiOutlineMagnifyingGlass, HiOutlineUserGroup } from 'react-icons/hi2';
import api from '../api/axios';
import DateInput from '../components/DateInput';
import SearchableSelect from '../components/SearchableSelect';
import { downloadFile } from '../utils/download';
import { doctorOptionLabel } from '../utils/roles';

const hoyEc = () => new Date().toLocaleDateString('en-CA', { timeZone: 'America/Guayaquil' });
const inicioMes = () => `${hoyEc().slice(0, 8)}01`;
const money = (n) => `$${Number(n || 0).toLocaleString('es-EC', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const fecha = (d) => new Date(d).toLocaleDateString('es-EC', { timeZone: 'America/Guayaquil' });

export default function DoctorServicesReport() {
  const [desde, setDesde] = useState(inicioMes());
  const [hasta, setHasta] = useState(hoyEc());
  const [doctor, setDoctor] = useState('');
  const [doctores, setDoctores] = useState([]);
  const [data, setData] = useState(null);
  const [cargando, setCargando] = useState(false);
  const [abierto, setAbierto] = useState(null);
  const [verDetalle, setVerDetalle] = useState(null);

  useEffect(() => {
    api.get('/users/doctors').then(({ data: d }) => setDoctores(d || [])).catch(() => setDoctores([]));
  }, []);

  const params = { startDate: desde, endDate: hasta, ...(doctor ? { doctor } : {}) };
  const consultar = async () => {
    setCargando(true);
    try {
      const { data: d } = await api.get('/reports/doctor-services', { params });
      setData(d);
      setAbierto(d.doctores.length === 1 ? d.doctores[0].doctorId : null);
    } catch (e) {
      toast.error(e.response?.data?.message || 'No se pudo armar el reporte');
    } finally {
      setCargando(false);
    }
  };
  useEffect(() => { consultar(); /* primera carga */ }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const excel = () => downloadFile('/reports/doctor-services.xlsx', { params, filename: 'metricas_doctores.xlsx' })
    .catch(() => toast.error('No se pudo descargar el Excel'));

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-xl font-semibold text-slate-800 flex items-center gap-2">
            <HiOutlineUserGroup className="w-6 h-6 text-emerald-600" /> Métricas por doctor
          </h1>
          <p className="text-sm text-slate-500">
            Citas, servicios y valor atendido de cada doctor, por servicio.
          </p>
        </div>
        <button type="button" onClick={excel} disabled={!data}
          className="flex items-center gap-1.5 px-4 py-2 rounded-xl border border-slate-200 bg-white text-sm text-slate-700 hover:bg-slate-50 cursor-pointer disabled:opacity-40">
          <HiOutlineArrowDownTray className="w-4 h-4" /> Excel
        </button>
      </div>

      <div className="bg-white border border-slate-200 rounded-2xl p-4 flex flex-wrap items-end gap-3">
        <label className="text-xs text-slate-500 flex flex-col">Desde
          <DateInput value={desde} max={hasta} onChange={(e) => setDesde(e.target.value)} className="block mt-1 border border-slate-200 rounded-xl px-2 py-1.5 text-sm" />
        </label>
        <label className="text-xs text-slate-500 flex flex-col">Hasta
          <DateInput value={hasta} min={desde} onChange={(e) => setHasta(e.target.value)} className="block mt-1 border border-slate-200 rounded-xl px-2 py-1.5 text-sm" />
        </label>
        <div className="text-xs text-slate-500 min-w-[260px]">Doctor
          <div className="mt-1">
            <SearchableSelect
              options={doctores}
              value={doctor}
              onChange={(v) => setDoctor(v || '')}
              getLabel={doctorOptionLabel}
              placeholder="Todos los doctores"
              allowClear
            />
          </div>
        </div>
        <button type="button" onClick={consultar} disabled={cargando}
          className="flex items-center gap-1.5 px-4 py-2 rounded-xl bg-emerald-600 text-white text-sm font-medium hover:bg-emerald-700 border-none cursor-pointer disabled:opacity-50">
          <HiOutlineMagnifyingGlass className="w-4 h-4" /> {cargando ? 'Consultando…' : 'Consultar'}
        </button>
      </div>

      {data && (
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
              <p className="text-xs text-slate-500">Valor atendido de la clínica</p>
              <p className="text-2xl font-semibold text-slate-800">{money(data.totales.valor)}</p>
            </div>
          </div>
          <p className="text-[11px] text-slate-500 -mt-1">
            Los totales cuentan cada servicio una vez. Un servicio con varios doctores se le cuenta a cada uno con su
            valor completo, así que la suma por doctor puede ser mayor.
          </p>

          <div className="bg-white border border-slate-200 rounded-2xl overflow-x-auto">
            <table className="w-full text-sm">
              <thead className="bg-slate-50 text-slate-500 text-xs">
                <tr>
                  <th className="text-left px-3 py-2">Doctor</th>
                  <th className="text-right px-3 py-2">Citas</th>
                  <th className="text-right px-3 py-2">Servicios</th>
                  <th className="text-right px-3 py-2">Con otros doctores</th>
                  <th className="text-right px-3 py-2">Valor atendido</th>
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
                      <td className="px-3 py-2 text-right font-semibold">{money(d.valor)}</td>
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
                                <th className="text-left py-1 pl-4">Trabajado con otros doctores</th>
                              </tr>
                            </thead>
                            <tbody>
                              {d.porServicio.map((p) => (
                                <tr key={p.servicio} className="border-t border-slate-100">
                                  <td className="py-1">{p.servicio}</td>
                                  <td className="py-1 text-right">{p.cantidad}</td>
                                  <td className="py-1 text-right">{money(p.valor)}</td>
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
                                    <td className="py-1 text-right">{money(x.valor)}</td>
                                    <td className="py-1 pl-4 text-slate-600">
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
