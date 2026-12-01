/**
 * ¿QUIÉN ATIENDE CADA SERVICIO? (dic-2026)
 *
 * Por cada servicio de la visita: un doctor, VARIOS doctores (casilla «Varios
 * doctores», para servicios que incluyen a varios) o enfermería. Es obligatorio:
 * de aquí salen las métricas de cada doctor (ver server/utils/serviceAttendants.js).
 *
 * `value` es un objeto { [idServicio]: { kind: 'doctor'|'enfermeria', doctors: [ids], varios } }.
 * `bloqueados` es { [idServicio]: [ids] }: doctores que ya cerraron su turno con ese
 * servicio — no se pueden quitar.
 */
import SearchableSelect from './SearchableSelect';
import { doctorOptionLabel } from '../utils/roles';

const idDe = (v) => (v && typeof v === 'object' && v._id ? String(v._id) : v ? String(v) : '');

/** Estado inicial a partir de lo guardado en la cita. */
export function atendientesDeLaCita(apt) {
  const out = {};
  for (const a of apt?.serviceAttendants || []) {
    const doctors = (a.doctors || []).map(idDe).filter(Boolean);
    out[idDe(a.serviceItem)] = { kind: a.kind === 'enfermeria' ? 'enfermeria' : 'doctor', doctors, varios: doctors.length > 1 };
  }
  return out;
}

/** Lo que se manda al servidor, solo de los servicios de la visita. */
export function atendientesParaEnviar(servicios, value) {
  return servicios.map((s) => {
    const a = value?.[s.id] || {};
    return { serviceItem: s.id, kind: a.kind === 'enfermeria' ? 'enfermeria' : 'doctor', doctors: a.kind === 'enfermeria' ? [] : (a.doctors || []) };
  });
}

/** Mensaje si falta algo, o null. */
export function faltaAtendiente(servicios, value) {
  for (const s of servicios) {
    const a = value?.[s.id];
    if (!a || (a.kind !== 'enfermeria' && !(a.doctors || []).length)) {
      return `Indica quién atiende «${s.name || 'el servicio'}»: un doctor o enfermería`;
    }
  }
  return null;
}

/** Doctores de los servicios, sin repetir, en el orden de los servicios. */
export function doctoresDeLosServicios(servicios, value) {
  const out = [];
  for (const s of servicios) {
    const a = value?.[s.id];
    if (!a || a.kind === 'enfermeria') continue;
    for (const d of a.doctors || []) if (d && !out.includes(d)) out.push(d);
  }
  return out;
}

export default function ServiceAttendantsPicker({
  servicios = [],
  value = {},
  onChange,
  doctors = [],
  nombreDe = () => '',
  bloqueados = {},
  soloEstos = null,
}) {
  const porId = new Map(doctors.map((d) => [String(d._id), d]));
  const nombre = (id) => porId.get(String(id))?.name || nombreDe(id) || 'Doctor';
  const editar = (sid, patch) => {
    const previo = value[sid] || { kind: 'doctor', doctors: [], varios: false };
    onChange({ ...value, [sid]: { ...previo, ...patch } });
  };
  const lista = soloEstos ? servicios.filter((s) => soloEstos.includes(s.id)) : servicios;
  if (!lista.length) return null;
  // Con un servicio ya decidido, los demás pueden copiarlo de un clic.
  const primero = value[lista[0].id];
  const puedeCopiar = lista.length > 1 && primero && (primero.kind === 'enfermeria' || (primero.doctors || []).length);

  return (
    <div className="space-y-2">
      {lista.map((s) => {
        const a = value[s.id] || { kind: 'doctor', doctors: [], varios: false };
        const esEnf = a.kind === 'enfermeria';
        const fijos = (bloqueados[s.id] || []).map(String);
        const falta = !esEnf && !(a.doctors || []).length;
        return (
          <div key={s.id} className={`rounded-lg border px-3 py-2 ${falta ? 'border-amber-300 bg-amber-50/40' : 'border-slate-200 bg-white'}`}>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-sm font-medium text-slate-800">{s.name || 'Servicio'}</span>
              <span className="flex items-center gap-3 text-xs">
                <label className="flex items-center gap-1 cursor-pointer">
                  <input type="radio" checked={!esEnf} onChange={() => editar(s.id, { kind: 'doctor' })} /> Doctor
                </label>
                <label className={`flex items-center gap-1 ${fijos.length ? 'opacity-40' : 'cursor-pointer'}`}>
                  <input type="radio" checked={esEnf} disabled={fijos.length > 0} onChange={() => editar(s.id, { kind: 'enfermeria', doctors: [], varios: false })} /> Enfermería
                </label>
              </span>
            </div>
            {!esEnf && (
              <div className="mt-2 space-y-1.5">
                {a.varios ? (
                  <>
                    {(a.doctors || []).length > 0 && (
                      <div className="flex flex-wrap gap-1.5">
                        {a.doctors.map((d) => (
                          <span key={d} className="inline-flex items-center gap-1.5 pl-2.5 pr-1 py-1 rounded-full bg-emerald-50 text-emerald-800 text-xs font-medium">
                            {nombre(d)}
                            {!fijos.includes(String(d)) && (
                              <button
                                type="button"
                                title="Quitar"
                                onClick={() => editar(s.id, { doctors: a.doctors.filter((x) => x !== d) })}
                                className="p-0.5 rounded-full hover:bg-emerald-100 text-emerald-700 bg-transparent border-none cursor-pointer leading-none"
                              >
                                ×
                              </button>
                            )}
                          </span>
                        ))}
                      </div>
                    )}
                    <SearchableSelect
                      options={doctors.filter((d) => !(a.doctors || []).includes(String(d._id)))}
                      value=""
                      onChange={(v) => v && editar(s.id, { doctors: [...(a.doctors || []), String(v)] })}
                      getLabel={doctorOptionLabel}
                      getSearchText={(d) => `${d.name || ''} ${d.specialty || ''} ${doctorOptionLabel(d)}`}
                      placeholder="+ Añadir doctor a este servicio…"
                      searchPlaceholder="Buscar por nombre o especialidad…"
                      size="sm"
                    />
                  </>
                ) : (
                  <SearchableSelect
                    options={doctors}
                    value={(a.doctors || [])[0] || ''}
                    onChange={(v) => {
                      if (fijos.length && !fijos.includes(String(v))) return;
                      editar(s.id, { doctors: v ? [String(v)] : [] });
                    }}
                    getLabel={doctorOptionLabel}
                    getSearchText={(d) => `${d.name || ''} ${d.specialty || ''} ${doctorOptionLabel(d)}`}
                    placeholder="¿Qué doctor lo atiende?"
                    searchPlaceholder="Buscar por nombre o especialidad…"
                    fallbackLabel={(a.doctors || [])[0] ? nombre(a.doctors[0]) : ''}
                    disabled={fijos.length > 0}
                    size="sm"
                  />
                )}
                <label className="flex items-center gap-1.5 text-[11px] text-slate-500 cursor-pointer w-fit">
                  <input
                    type="checkbox"
                    checked={!!a.varios}
                    disabled={!!a.varios && (a.doctors || []).length > 1}
                    onChange={(e) => editar(s.id, { varios: e.target.checked })}
                  />
                  Varios doctores en este servicio
                </label>
              </div>
            )}
          </div>
        );
      })}
      {puedeCopiar && (
        <button
          type="button"
          onClick={() => {
            const copia = { ...value };
            for (const s of lista.slice(1)) {
              if (!(bloqueados[s.id] || []).length) copia[s.id] = { ...primero, doctors: [...(primero.doctors || [])] };
            }
            onChange(copia);
          }}
          className="text-[11px] text-emerald-700 hover:underline bg-transparent border-none cursor-pointer p-0"
        >
          Usar «{primero.kind === 'enfermeria' ? 'Enfermería' : primero.doctors.map(nombre).join(', ')}» en todos los servicios
        </button>
      )}
    </div>
  );
}
