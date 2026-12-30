import { useEffect, useRef, useState } from 'react';
import api from '../api/axios';
import SearchableSelect from './SearchableSelect';
import { useAuth } from '../context/AuthContext';
import { ROLE_LABELS } from '../utils/roles';

/**
 * «AGENDADA POR»: a quién se le apunta la cita.
 *
 * En el call center las citas se cierran en pareja —una asesora habla con el
 * paciente y otra la escribe, porque la primera sigue en llamada o porque el
 * turno cambió a media conversación— y hasta ahora la cita se apuntaba SIEMPRE a
 * quien tecleaba. Con eso, el reporte de citas por asesor y el panel de
 * supervisión medían quién digita, no quién agenda.
 *
 * Por defecto queda quien la está escribiendo (lo de siempre): esto es la
 * excepción, no el camino normal. Quien la escribe queda igualmente guardado
 * («registrada por»), que es lo que impide que esto sea una forma de firmar por
 * otro. La misma regla la vuelve a aplicar el servidor
 * (utils/appointmentBooker.js), que es quien manda.
 *
 * PACIENTE NUEVO QUE FALTÓ (30-12-2026): si todavía no ha asistido a ninguna cita y la
 * primera se la agendó un call center, sale ESA persona ya elegida, para que la cita (y su
 * comisión) quede a nombre de quien consiguió al paciente. Se puede cambiar o vaciar: lo que
 * se elija a mano ya no se vuelve a tocar.
 *
 * Props: value (id o ''), onChange(id), pacientes (ids de para quién es la cita), className, label
 */
export default function AgendadoPorSelect({ value, onChange, pacientes = [], className = '', label = 'Agendada por' }) {
  const { user, hasRole } = useAuth();
  const miId = String(user?.id || user?._id || '');
  // Solo quien agenda puede acreditar la cita a otro (espejo de ROLES_QUE_AGENDAN
  // en el servidor, que devuelve 403 al resto). Marketing agenda desde el chat
  // igual que el call center, así que también elige.
  const puedeElegir = hasRole('admin', 'cajero', 'call_center', 'marketing');
  const [gente, setGente] = useState([]);

  useEffect(() => {
    if (!puedeElegir) return undefined;
    let vivo = true;
    api.get('/users/schedulers')
      .then((r) => { if (vivo) setGente(Array.isArray(r.data) ? r.data : []); })
      // Sin lista no se elige a ciegas: el campo desaparece y la cita queda a
      // nombre de quien la escribe, que es el comportamiento de siempre.
      .catch(() => { if (vivo) setGente([]); })
    return () => { vivo = false; };
  }, [puedeElegir]);

  const [original, setOriginal] = useState(null);
  const elegidoAMano = useRef(false);
  const actual = useRef({ value, onChange });
  useEffect(() => { actual.current = { value, onChange }; });
  // Con alguien sin ficha todavía en la tanda no se propone a nadie: es nuevo de verdad.
  const clave = pacientes.length && pacientes.every(Boolean) ? [...new Set(pacientes.map(String))].sort().join(',') : '';
  useEffect(() => {
    if (!puedeElegir || !gente.length) return undefined;
    let vivo = true;
    const proponer = (persona) => {
      if (!vivo) return;
      const valida = persona && gente.some((g) => String(g._id) === String(persona._id)) ? persona : null;
      setOriginal(valida);
      if (elegidoAMano.current) return;
      const id = valida && String(valida._id) !== miId ? String(valida._id) : '';
      if (id !== (actual.current.value || '')) actual.current.onChange(id);
    };
    if (!clave) proponer(null);
    else {
      api.get('/appointments/agendado-por-sugerido', { params: { patients: clave } })
        .then((r) => proponer(r.data?.user))
        .catch(() => proponer(null));
    }
    return () => { vivo = false; };
  }, [clave, gente, puedeElegir, miId]);

  // Con una sola persona (o ninguna) no hay nada que escoger.
  if (!puedeElegir || gente.length <= 1) return null;

  const opciones = gente.map((g) => ({
    ...g,
    esYo: String(g._id) === miId,
  }));

  return (
    <div className={className}>
      <label className="block text-sm font-medium text-slate-700 mb-1.5">
        {label} <span className="font-normal text-slate-400">(opcional)</span>
      </label>
      <SearchableSelect
        options={opciones}
        value={value || ''}
        onChange={(v) => { elegidoAMano.current = true; onChange(v || ''); }}
        getLabel={(g) =>
          `${g.name}${g.esYo ? ' (yo)' : ''}${g.role ? ` — ${ROLE_LABELS[g.role] || g.role}` : ''}`
        }
        getSearchText={(g) => `${g.name || ''} ${ROLE_LABELS[g.role] || g.role || ''}`}
        placeholder="Yo mismo"
        searchPlaceholder="Buscar por nombre…"
        allowClear
      />
      {original && (
        <p className="text-[11px] text-emerald-700 mt-1">
          Paciente nuevo: su primera cita la agendó <b>{original.name}</b> y todavía no ha asistido
          a ninguna. {String(value || miId) === String(original._id)
            ? 'Esta queda también a su nombre; puedes cambiarlo.' : 'Has elegido a otra persona.'}
        </p>
      )}
      <p className="text-[11px] text-slate-400 mt-1">
        Déjalo vacío si la agendaste tú. Si la cerró otra persona, escógela: la cita se cuenta a
        su nombre y queda anotado que la escribiste tú.
      </p>
    </div>
  );
}
