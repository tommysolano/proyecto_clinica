import { useEffect, useRef, useState } from 'react';
import toast from 'react-hot-toast';
import api from '../api/axios';
import Modal from './Modal';

export default function ServiceAppointmentPicker({ item, onChange, onDuplicate, disabled }) {
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState('');
  const [patients, setPatients] = useState([]);
  const [patient, setPatient] = useState(null);
  const [appointments, setAppointments] = useState([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const version = useRef(0);

  useEffect(() => {
    if (!open || patient || search.trim().length < 2) { setPatients([]); return undefined; }
    let active = true;
    const timer = setTimeout(() => {
      api.get('/patients', { params: { search: search.trim(), limit: 10 } })
        .then(({ data }) => { if (active) setPatients(data.patients || []); })
        .catch(() => { if (active) setError('No se pudieron buscar los pacientes.'); });
    }, 300);
    return () => { active = false; clearTimeout(timer); };
  }, [open, patient, search]);

  const choosePatient = async (p) => {
    const current = ++version.current;
    setPatient(p); setPatients([]); setAppointments([]); setError(''); setLoading(true);
    try {
      const { data } = await api.get('/sales/billable-appointments', { params: { patient: p._id, product: item.product } });
      if (current === version.current) setAppointments(data);
    } catch (e) {
      if (current === version.current) setError(e.response?.data?.message || 'No se pudieron consultar las citas.');
    } finally { if (current === version.current) setLoading(false); }
  };
  const close = () => { ++version.current; setOpen(false); setLoading(false); };
  const choose = (a) => {
    const patientName = `${patient.firstName} ${patient.lastName}`.trim();
    onChange({ appointment: a._id, patient: patient._id,
      appointmentLabel: `${patientName} · ${String(a.date).slice(0, 10)} ${a.startTime}`,
      appointmentHasCharges: a.hasCharges, quantity: 1, prepaid: false,
      treatment: null, applicationIds: [], applicationMaterialIds: [],
      linked: (item.linked || []).map((l) => ({ ...l, source: 'inventario' })),
    });
    toast.success('Servicio asignado a la cita'); close();
  };

  return (
    <div className="mt-2 rounded-lg border border-sky-100 bg-sky-50 p-2 text-xs">
      {item.appointment && <p className="mb-1 font-medium text-sky-900">Para: {item.appointmentLabel}</p>}
      <button type="button" disabled={disabled} className="text-sky-700 underline disabled:opacity-50"
        onClick={() => { setSearch(''); setPatients([]); setPatient(null); setAppointments([]); setError(''); setOpen(true); }}>
        {item.appointment ? 'Cambiar paciente y cita' : 'Asignar paciente y cita a este servicio'}
      </button>
      {item.appointment && <button type="button" className="ml-3 text-slate-600 underline" onClick={() => onChange({
        appointment: undefined, patient: undefined, appointmentLabel: undefined, appointmentHasCharges: false,
        applicationIds: [], applicationMaterialIds: [], treatment: null,
        linked: (item.linked || []).map((l) => ({ ...l, source: 'inventario' })),
      })}>Quitar asignación</button>}
      {onDuplicate && <button type="button" disabled={disabled} className="ml-3 text-sky-700 underline disabled:opacity-50" onClick={onDuplicate}>Agregar este servicio para otra cita</button>}
      <Modal isOpen={open} onClose={close} title="Paciente y cita del servicio" size="lg">
        <div className="space-y-3 text-sm">
          <p className="text-slate-600">La factura conserva su titular. Este servicio cubrirá la cita que selecciones.</p>
          <input className="input" placeholder="Buscar paciente por nombre o cédula" value={search}
            onChange={(e) => { ++version.current; setSearch(e.target.value); setPatient(null); setAppointments([]); setLoading(false); setError(''); }} />
          {patients.map((p) => <button type="button" key={p._id} className="block w-full rounded border p-2 text-left hover:bg-sky-50"
            onClick={() => choosePatient(p)}>{p.firstName} {p.lastName} · {p.cedula}</button>)}
          {patient && <p className="font-medium">{patient.firstName} {patient.lastName}</p>}
          {loading && <p>Buscando citas con este servicio…</p>}
          {error && <p role="alert" className="text-rose-700">{error}</p>}
          {patient && !loading && !error && !appointments.length && <p>No hay citas disponibles con este servicio. Agenda primero la cita correspondiente.</p>}
          {appointments.map((a) => <button type="button" key={a._id} onClick={() => choose(a)}
            className="block w-full rounded border p-3 text-left hover:bg-sky-50">
            <span className="font-medium">{String(a.date).slice(0, 10)} · {a.startTime} · {a.serviceName}</span>
            <span className="block text-xs text-slate-500">{a.clinic} · {a.status}{a.hasCharges ? ' · Ya tiene cobros: requiere confirmar el cobro adicional' : ''}</span>
          </button>)}
        </div>
      </Modal>
    </div>
  );
}
