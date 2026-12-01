import { useEffect, useState } from 'react';
import api from '../api/axios';
import { HiOutlineArrowUturnRight, HiOutlineCheckCircle } from 'react-icons/hi2';

const fecha = (d) => (d ? new Intl.DateTimeFormat('es-EC', { timeZone: 'America/Guayaquil', day: '2-digit', month: '2-digit', year: 'numeric' }).format(new Date(d)) : '');

/**
 * DERIVACIONES DEL PACIENTE AL CREAR UNA CITA (nov-2026).
 *
 * Mostrador no busca la cita vieja donde el doctor derivó: aquí ve las derivaciones que el
 * paciente aún no agendó (GET /appointments/derivaciones-pendientes) y escoge una con un clic.
 * La cita nueva queda enlazada a la de origen (`derivationOf`) y acredita al doctor. Una vez
 * agendada, la derivación ya no vuelve a salir. Es opcional: sin escoger, la cita es normal.
 *
 * Props: patientId, seleccion (key | null), onSeleccionar(derivacion | null).
 */
export default function DerivacionesPendientes({ patientId, seleccion = null, onSeleccionar }) {
  // { de: patientId, lista }: mientras `de` no es el paciente actual, se está cargando.
  const [datos, setDatos] = useState({ de: null, lista: [] });
  const cargando = !!patientId && datos.de !== patientId;
  const lista = cargando ? [] : datos.lista;

  useEffect(() => {
    if (!patientId) return undefined;
    let vivo = true;
    api.get('/appointments/derivaciones-pendientes', { params: { patient: patientId } })
      .then((r) => { if (vivo) setDatos({ de: patientId, lista: Array.isArray(r.data) ? r.data : [] }); })
      .catch(() => { if (vivo) setDatos({ de: patientId, lista: [] }); });
    return () => { vivo = false; };
  }, [patientId]);

  if (!patientId || (!cargando && !lista.length)) return null;

  return (
    <div className="rounded-xl border border-indigo-200 bg-indigo-50/50 p-3 space-y-2">
      <div className="flex items-center gap-1.5 text-sm font-semibold text-indigo-900">
        <HiOutlineArrowUturnRight className="w-4 h-4" /> Derivaciones del doctor
        <span className="text-xs font-normal text-indigo-700">· escoge una si la cita es por una derivación (opcional)</span>
      </div>
      {cargando && <p className="text-xs text-slate-500 m-0">Buscando derivaciones…</p>}
      <div className="space-y-1.5">
        {lista.map((d) => {
          const activa = seleccion === d.key;
          return (
            <button
              key={d.key}
              type="button"
              onClick={() => onSeleccionar(activa ? null : d)}
              className={`w-full text-left rounded-lg border px-3 py-2 text-sm cursor-pointer flex items-start gap-2 ${activa ? 'border-indigo-500 bg-white ring-2 ring-indigo-200' : 'border-indigo-100 bg-white hover:border-indigo-300'}`}
            >
              <span className={`mt-0.5 w-4 h-4 shrink-0 rounded-full border-2 flex items-center justify-center ${activa ? 'border-indigo-600 bg-indigo-600' : 'border-slate-300'}`}>
                {activa && <HiOutlineCheckCircle className="w-3 h-3 text-white" />}
              </span>
              <span className="min-w-0">
                <span className="block font-semibold text-slate-800">{d.name || 'Servicio derivado'}</span>
                <span className="block text-xs text-slate-500">
                  Derivado {d.doctorName ? `por ${d.doctorName}` : ''}{d.fecha ? ` el ${fecha(d.fecha)}` : ''}
                  {d.instructions ? ` · ${d.instructions}` : ''}
                </span>
              </span>
            </button>
          );
        })}
      </div>
    </div>
  );
}
