import { useEffect, useMemo, useRef, useState } from 'react';
import LoadMore from '../components/LoadMore';
import { mergeCommissionPage } from '../utils/progressiveCommissions';
import NursingRecommendations from '../components/NursingRecommendations';
import { useSearchParams } from 'react-router-dom';
import api from '../api/axios';
import toast from 'react-hot-toast';
import {
  HiOutlineCurrencyDollar, HiOutlineMegaphone, HiOutlineUserGroup, HiOutlineDocumentArrowDown,
  HiOutlinePlusCircle, HiOutlineCheckBadge, HiOutlineArrowsRightLeft,
  HiOutlineBeaker, HiOutlineEye, HiOutlineTrash,
} from 'react-icons/hi2';
import DateInput from '../components/DateInput';
import Modal from '../components/Modal';
import NumericInput from '../components/NumericInput';
import ProductAutocomplete from '../components/ProductAutocomplete';
import { doctorOptionLabel, doctorTypeLabel } from '../utils/roles';
import { fmtDate, todayEc } from '../utils/date';
import { useAuth } from '../context/AuthContext';
import {
  STATUS_COLORS, STATUS_OPTIONS, money, doctorRolesLabel, doctorSearchOption,
} from '../utils/commissionsFormat';
import { soloActivos } from '../utils/activeUsers';

const today = () => todayEc();
const monthAgo = () => {
  const [y, m, d] = todayEc().split('-').map(Number);
  const f = new Date(y, m - 1, d - 30);
  return `${f.getFullYear()}-${String(f.getMonth() + 1).padStart(2, '0')}-${String(f.getDate()).padStart(2, '0')}`;
};

/**
 * DOCTORES Y ENFERMERÍA son el mismo apartado con otra gente (oct-2026): las mismas
 * rutas con `area=enfermeria`, las mismas tarifas, ajustes, pagos y PDF. Cambian los
 * rótulos y que enfermería no tiene derivaciones.
 */
const TEXTOS = {
  doctores: {
    area: 'doctor',
    persona: 'doctor',
    Persona: 'Doctor',
    plural: 'doctores',
    buscar: 'Escribe un doctor o especialidad...',
    etiqueta: doctorOptionLabel,
    derivaciones: true,
  },
  enfermeria: {
    area: 'enfermeria',
    persona: 'enfermero/a',
    Persona: 'Enfermero/a',
    plural: 'enfermeros',
    buscar: 'Escribe un enfermero...',
    // Sin «Dr.»: el título es solo de los médicos.
    etiqueta: (d) => d?.name || '',
    derivaciones: false,
  },
};

const RULE_ENDPOINT = {
  service: '/commissions/doctor-service-rule',
  patient: '/commissions/doctor-patient-rule',
  referral: '/commissions/doctor-referral-rule',
  recommendation: '/commissions/nurse-recommendation-rule',
};

/** ¿La tarifa del editor paga por PORCENTAJE (la general o algún horario)? */
const usaPorcentaje = (form, bands = form.timeBands) =>
  form.amountType === 'percent' || (bands || []).some((b) => b.amountType === 'percent');

/** Una cifra del doctor: etiqueta arriba, valor grande, explicación al pasar el ratón. */
function Stat({ label, value, hint, tone = 'slate' }) {
  const tones = {
    slate: 'bg-white border-slate-200 text-slate-800',
    sky: 'bg-sky-50 border-sky-200 text-sky-800',
    emerald: 'bg-emerald-50 border-emerald-200 text-emerald-800',
    teal: 'bg-teal-50 border-teal-200 text-teal-800',
    amber: 'bg-amber-50 border-amber-200 text-amber-800',
  };
  return (
    <div title={hint} className={`rounded-xl border px-3 py-2 min-w-0 ${tones[tone]}`}>
      <div className="text-[10px] uppercase tracking-wide opacity-70 font-semibold leading-tight">{label}</div>
      <div className="text-base font-bold tabular-nums mt-0.5">{value}</div>
    </div>
  );
}

export default function Commissions() {
  /**
   * MARKETING ENTRA SOLO AL APARTADO DE MARKETING (sep-2026). Los doctores
   * —tarifas, pagos, ajustes— siguen siendo del super-admin: para marketing no
   * hay pestañas, ni se piden los datos de doctores (el servidor se los niega).
   */
  const { user } = useAuth();
  const isSuper = !!user?.isSuperAdmin;
  const [searchParams] = useSearchParams();
  const [tab, setTab] = useState(() => {
    if (!isSuper) return 'marketing';
    return searchParams.get('tab') === 'enfermeria' ? 'enfermeria' : 'doctores';
  });
  // Doctores o enfermería: el mismo apartado (ver TEXTOS).
  const esPersonal = tab === 'doctores' || tab === 'enfermeria';
  const T = TEXTOS[tab] || TEXTOS.doctores;
  const area = T.area;
  const [start, setStart] = useState(monthAgo());
  const [end, setEnd] = useState(today());
  const [clinic, setClinic] = useState('all');
  const [doctorFilter, setDoctorFilter] = useState([]);
  const [statusFilter, setStatusFilter] = useState(['asistida', 'completada']);
  const [serviceFilter, setServiceFilter] = useState([]);
  const [clinics, setClinics] = useState([]);
  const [doctors, setDoctors] = useState([]);
  // El doctor elegido sigue en el filtro al cambiar de sucursal: su nombre se recuerda
  // aunque no esté en la lista de la sucursal nueva.
  const [personasVistas, setPersonasVistas] = useState({});
  const [services, setServices] = useState([]);
  const filterCatalogRequested = useRef(false);
  const loadFilterServices = () => {
    if (filterCatalogRequested.current || !isSuper) return;
    filterCatalogRequested.current = true;
    api.get('/appointment-service-items', { params: { all: 1 } }).then((r) => setServices(r.data || []))
      .catch(() => { filterCatalogRequested.current = false; toast.error('No se pudo cargar el filtro de servicios'); });
  };
  const [rawData, setData] = useState(null);
  const [recommendationRevision, setRecommendationRevision] = useState(0);
  // El resumen solo vale para su área: al cambiar de pestaña no se enseñan los
  // doctores bajo «Enfermería» mientras llega la respuesta (ni al revés).
  const data = rawData && (rawData.area || 'doctor') === area ? rawData : null;
  const [dataCC, setDataCC] = useState(null);
  // Apartado marketing: por qué fecha se filtra (la de la cita o el día en que se
  // agendó). El listado de pacientes vive en su propia pestaña (CommissionMarketingDetail).
  const [fechaCC, setFechaCC] = useState('cita');
  // TARIFA POR PACIENTE NUEVO (nov-2026): con vigencia por fecha, general o por agente.
  // Marketing la ve; solo el super-admin la cambia.
  const [ratesCC, setRatesCC] = useState([]);
  const [agentesCC, setAgentesCC] = useState([]);
  const [rateEditor, setRateEditor] = useState(false);
  const [rateForm, setRateForm] = useState({ user: '', amount: '', validFrom: today(), note: '' });
  const [savingRate, setSavingRate] = useState(false);
  // Cambia al guardar/borrar una tarifa: el listado vuelve a pedir la comisión de cada fila.
  const [versionTarifas, setVersionTarifas] = useState(0);
  const [loading, setLoading] = useState(false);
  const [commissionEditor, setCommissionEditor] = useState(null);
  const [legacyDoctors, setLegacyDoctors] = useState([]);
  const [serviceToRemove, setServiceToRemove] = useState(null);
  const [commissionForm, setCommissionForm] = useState({ amountType: 'fixed', value: '', firstTimeOnly: false, legacyAbsentDoctor: '', minStartTime: '', percentWithoutVat: false, timeBands: [] });
  const [savingCommission, setSavingCommission] = useState(false);
  const [addServiceFor, setAddServiceFor] = useState(null);
  const [serviceSearch, setServiceSearch] = useState('');
  const [commissionServices, setCommissionServices] = useState([]);
  const [searchingServices, setSearchingServices] = useState(false);
  const [excludedEditor, setExcludedEditor] = useState(false);
  const [excludedServices, setExcludedServices] = useState([]);
  const [excludedSearch, setExcludedSearch] = useState('');
  const [savingExcluded, setSavingExcluded] = useState('');
  const [adjustEditor, setAdjustEditor] = useState(null);
  const [adjustForm, setAdjustForm] = useState({ amount: '', note: '' });
  const [savingAdjust, setSavingAdjust] = useState(false);
  // Pago por período de UN doctor: { start, end, note, doctorId, name, doctor }
  const [payout, setPayout] = useState(null);
  const [payoutPreview, setPayoutPreview] = useState(null);
  const [loadingPreview, setLoadingPreview] = useState(false);
  const [savingPayout, setSavingPayout] = useState(false);

  useEffect(() => {
    if (commissionEditor?.scope !== 'service' || area !== 'doctor') return;
    let cancelled = false;
    api.get('/commissions/doctors', { params: { clinic: 'all' } })
      .then((r) => { if (!cancelled) setLegacyDoctors(r.data || []); })
      .catch(() => { if (!cancelled) toast.error('No se pudieron cargar los doctores de la condición de ausencia'); });
    return () => { cancelled = true; };
  }, [commissionEditor?.scope, area]);
  const summaryRequest = useRef(null);
  useEffect(() => () => summaryRequest.current?.abort(), []);
  useEffect(() => {
    if (!addServiceFor) return;
    const controller = new AbortController();
    setCommissionServices([]);
    setSearchingServices(true);
    const timer = setTimeout(() => {
      api.get('/commissions/services', { params: { q: serviceSearch }, signal: controller.signal })
        .then((r) => setCommissionServices(r.data || []))
        .catch(() => { if (!controller.signal.aborted) toast.error('No se pudieron buscar los servicios'); })
        .finally(() => { if (!controller.signal.aborted) setSearchingServices(false); });
    }, 250);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [addServiceFor, serviceSearch]);

  const filtrosBase = () => {
    const params = { start, end };
    if (clinic) params.clinic = clinic;
    return params;
  };

  const openExcludedServices = async (doctor) => {
    try {
      const res = await api.get('/commissions/doctor-excluded-services', { params: { doctor: doctor.doctorId } });
      setExcludedServices(res.data || []);
      setExcludedSearch('');
      setExcludedEditor(doctor);
    } catch (err) { toast.error(err.response?.data?.message || 'Error al cargar los servicios'); }
  };

  const toggleExcludedService = async (service) => {
    setSavingExcluded(service._id);
    try {
      const res = await api.put(`/commissions/doctor-excluded-services/${service._id}`, { doctor: excludedEditor.doctorId, excluded: !service.excluded });
      setExcludedServices((items) => items.map((item) => item._id === service._id ? res.data : item));
      await load();
    } catch (err) { toast.error(err.response?.data?.message || 'Error al actualizar el servicio'); }
    finally { setSavingExcluded(''); }
  };

  const filtrosActuales = () => {
    const params = filtrosBase();
    if (doctorFilter.length) params.doctor = doctorFilter.join(',');
    if (statusFilter.length) params.status = statusFilter.join(',');
    if (serviceFilter.length) params.service = serviceFilter.join(',');
    if (tab === 'enfermeria') params.area = 'enfermeria';
    return params;
  };

  const filtrosCC = () => ({ ...filtrosBase(), fecha: fechaCC });

  const load = async (requestedPage = 1) => {
    const page = Number.isInteger(requestedPage) ? requestedPage : 1;
    summaryRequest.current?.abort();
    const controller = new AbortController();
    summaryRequest.current = controller;
    setLoading(true);
    try {
      const [resDoc, resCC] = await Promise.all([
        isSuper && esPersonal ? api.get('/commissions/doctor-summary', { params: { ...filtrosActuales(), paged: 1, limit: 5, page }, signal: controller.signal }) : null,
        tab === 'marketing' ? api.get('/commissions/callcenter-summary', { params: filtrosCC(), signal: controller.signal }) : null,
      ]);
      if (controller.signal.aborted) return;
      if (resDoc) setData((previous) => mergeCommissionPage(previous, resDoc.data));
      if (resCC) setDataCC(resCC.data);
    } catch (err) {
      if (!controller.signal.aborted) toast.error(err.response?.data?.message || 'Error al cargar el resumen');
    } finally {
      if (!controller.signal.aborted) setLoading(false);
    }
  };

  useEffect(() => {
    api.get('/clinics').then((r) => setClinics(r.data || [])).catch(() => {});
    // Con `all`: el filtro y los nombres tienen que alcanzar también las citas
    // viejas, con servicios del catálogo anterior al inventario (oct-2026).
    // The full legacy catalogue is only needed when the service filter is opened.
  }, [isSuper]);

  /**
   * Doctores del filtro: los de la sucursal elegida o los de TODAS, cada uno con
   * su rol (general o especialidad). Antes el filtro solo salía con una
   * sucursal concreta y listaba los de la sucursal activa de la sesión.
   */
  useEffect(() => {
    if (!isSuper || !esPersonal) return;
    setDoctors([]);
    api.get('/commissions/doctors', { params: { clinic, area } })
      .then((r) => {
        setDoctors(r.data || []);
        setPersonasVistas((prev) => ({ ...prev, ...Object.fromEntries((r.data || []).map((d) => [String(d._id), d])) }));
      })
      .catch(() => setDoctors([]));
  }, [clinic, isSuper, esPersonal, area]);

  // Doctores y enfermeros son gente distinta: el filtro de personas no pasa de una
  // pestaña a la otra.
  const cambiarTab = (t) => {
    if (t === tab) return;
    setDoctorFilter([]);
    setTab(t);
  };

  /**
   * LA PÁGINA SE ACTUALIZA SOLA. Cualquier cambio de filtro —fechas, sucursal,
   * doctores, estados o servicios— recalcula el resumen solo, con un cuarto de
   * segundo de respiro para no disparar una petición por cada tecla. El botón
   * «Calcular» queda para forzar el recálculo a mano.
   */
  useEffect(() => {
    setData(null);
    const t = setTimeout(load, 250);
    return () => { clearTimeout(t); summaryRequest.current?.abort(); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [start, end, clinic, doctorFilter, statusFilter, serviceFilter, tab, fechaCC]);

  useEffect(() => {
    if (tab !== 'marketing') return;
    api.get('/commissions/callcenter-rates').then((r) => setRatesCC(r.data || [])).catch(() => setRatesCC([]));
    api.get('/commissions/callcenter-agents').then((r) => setAgentesCC(r.data || [])).catch(() => setAgentesCC([]));
  }, [tab, versionTarifas]);

  const tarifasCambiadas = () => {
    setVersionTarifas((v) => v + 1);
    load();
  };

  const saveRate = async (e) => {
    e.preventDefault();
    if (rateForm.amount === '' || !(Number(rateForm.amount) >= 0)) return toast.error('Escribe cuánto gana por paciente nuevo');
    if (!rateForm.validFrom) return toast.error('Escoge desde qué fecha rige');
    setSavingRate(true);
    try {
      await api.post('/commissions/callcenter-rates', { ...rateForm, amount: Number(rateForm.amount) });
      toast.success('Tarifa guardada');
      setRateEditor(false);
      tarifasCambiadas();
    } catch (err) {
      toast.error(err.response?.data?.message || 'No se pudo guardar la tarifa');
    } finally {
      setSavingRate(false);
    }
  };

  const deleteRate = async (r) => {
    if (!window.confirm(`¿Eliminar la tarifa de ${money(r.amount)} (${r.userName || 'todos los agentes'}) vigente desde el ${fmtDate(r.validFrom)}?`)) return;
    try {
      await api.delete(`/commissions/callcenter-rates/${r._id}`);
      toast.success('Tarifa eliminada');
      tarifasCambiadas();
    } catch (err) {
      toast.error(err.response?.data?.message || 'No se pudo eliminar la tarifa');
    }
  };

  const nameOfService = (sid) =>
    services.find((s) => String(s._id) === String(sid))?.name || 'Servicio';

  const toggleStatus = (s) =>
    setStatusFilter((prev) =>
      prev.includes(s) ? prev.filter((x) => x !== s) : [...prev, s]
    );

  const columnas = useMemo(() => {
    const presentes = new Set();
    (data?.doctors || []).forEach((d) => {
      Object.entries(d.byStatus || {}).forEach(([k, v]) => {
        if (v > 0) presentes.add(k);
      });
    });
    return STATUS_OPTIONS.filter((s) => presentes.has(s.value));
  }, [data]);

  const urlDetalle = (doctorId, doctorName) => {
    const params = new URLSearchParams();
    if (start) params.set('start', start);
    if (end) params.set('end', end);
    if (clinic) params.set('clinic', clinic);
    if (statusFilter.length) params.set('status', statusFilter.join(','));
    if (serviceFilter.length) params.set('service', serviceFilter.join(','));
    if (doctorId === 'todos' && doctorFilter.length) params.set('doctor', doctorFilter.join(','));
    if (doctorName) params.set('name', doctorName);
    if (tab === 'enfermeria') params.set('area', 'enfermeria');
    return `/commissions/${doctorId}?${params.toString()}`;
  };

  /** El DETALLE GENERAL: todas las citas de todos los doctores que cumplan los filtros. */
  const urlDetalleGeneral = () => urlDetalle('todos');

  // ─── Editor de tarifas (servicio, paciente, derivación) ───
  const openEditor = (scope, doctor, service = null) => {
    if (service && !service.serviceId) {
      toast.error('Este servicio antiguo no está vinculado al catálogo de Agenda');
      return;
    }
    const current = scope === 'patient'
      ? doctor.patientCommission
      : scope === 'referral' && !service ? doctor.referralCommission
      : service?.commission;
    const fixedPatient = scope === 'patient' && !doctor.legacyCalculation;
    setCommissionEditor({ scope, doctor, service, commission: current });
    setCommissionForm({
      amountType: fixedPatient ? 'fixed' : !current?.mixed && current?.amountType ? current.amountType : 'fixed',
      value: fixedPatient && current?.amountType === 'percent' ? '' : !current?.mixed && current?.value != null ? String(current.value) : '',
      firstTimeOnly: !!current?.firstTimeOnly,
      legacyAbsentDoctor: !current?.mixed ? current?.legacyAbsentDoctor || '' : '',
      minStartTime: !current?.mixed ? current?.minStartTime || '' : '',
      percentWithoutVat: !current?.mixed && !!current?.percentWithoutVat,
      timeBands: fixedPatient && current?.amountType === 'percent' ? [] : !current?.mixed
        ? (current?.timeBands || []).map((b) => ({ ...b, value: String(b.value) }))
        : [],
    });
  };

  // Tarifas por horario del editor: filas { startTime, endTime, amountType, value }.
  const setBand = (i, patch) => setCommissionForm((f) => ({
    ...f,
    timeBands: f.timeBands.map((b, j) => (j === i ? { ...b, ...patch } : b)),
  }));
  const addBand = () => setCommissionForm((f) => {
    const last = f.timeBands[f.timeBands.length - 1];
    // Propone el tramo siguiente: primero la mañana, luego desde donde acabó el anterior.
    const startTime = last?.endTime || '07:00';
    const endTime = last ? '20:00' : '13:00';
    return {
      ...f,
      timeBands: [...f.timeBands, { startTime, endTime, amountType: f.amountType, value: '' }],
    };
  });
  const removeBand = (i) => setCommissionForm((f) => ({ ...f, timeBands: f.timeBands.filter((_, j) => j !== i) }));

  const editorClinics = (ed) => {
    // Recomendar no depende de la sede: el servidor la guarda para todas.
    if (ed.scope === 'recommendation') return [];
    if (ed.service) return ed.service.clinicIds?.length ? ed.service.clinicIds : ed.doctor.clinicIds;
    if (ed.scope === 'referral') return ed.doctor.referralClinicIds?.length ? ed.doctor.referralClinicIds : ed.doctor.clinicIds;
    return ed.doctor.clinicIds;
  };

  const putRule = (body, editor = commissionEditor) => api.put(RULE_ENDPOINT[editor.scope], {
    doctor: editor.doctor.doctorId,
    ...(editor.service ? { service: editor.service.serviceId } : {}),
    clinics: editorClinics(editor),
    ...body,
  });

  const saveCommission = async (e) => {
    e.preventDefault();
    const value = Number(commissionForm.value);
    if (!Number.isFinite(value) || value < 0) return toast.error('Ingresa un valor válido');
    if (commissionForm.amountType === 'percent' && value > 100) return toast.error('El porcentaje no puede superar 100');
    const timeBands = commissionForm.timeBands.map((b) => ({ ...b, value: Number(b.value) }));
    for (const b of timeBands) {
      if (!b.startTime || !b.endTime) return toast.error('Cada horario necesita hora de inicio y de fin');
      if (b.startTime >= b.endTime) return toast.error(`El horario ${b.startTime}–${b.endTime} termina antes de empezar`);
      if (!Number.isFinite(b.value) || b.value < 0 || (b.amountType === 'percent' && b.value > 100)) {
        return toast.error(`Revisa el valor del horario ${b.startTime}–${b.endTime}`);
      }
    }
    setSavingCommission(true);
    try {
      await putRule({
        amountType: commissionForm.amountType,
        value,
        timeBands,
        // Solo tiene sentido si algún valor es porcentaje; con montos fijos se guarda apagado.
        percentWithoutVat: usaPorcentaje(commissionForm, timeBands) && commissionForm.percentWithoutVat,
        ...(commissionEditor.scope !== 'referral' ? { minStartTime: commissionForm.minStartTime || '' } : {}),
        ...(commissionEditor.scope === 'service' ? { firstTimeOnly: commissionForm.firstTimeOnly, legacyAbsentDoctor: commissionForm.legacyAbsentDoctor || null } : {}),
      });
      toast.success('Comisión guardada');
      setCommissionEditor(null);
      setRecommendationRevision((v) => v + 1);
      await load();
    } catch (err) {
      toast.error(err.response?.data?.message || 'Error al guardar la comisión');
    } finally {
      setSavingCommission(false);
    }
  };

  const removeCommission = async (editor = commissionEditor) => {
    if (!editor?.commission || savingCommission) return;
    setSavingCommission(true);
    try {
      await putRule({ active: false }, editor);
      toast.success('Comisión eliminada');
      setCommissionEditor(null);
      setServiceToRemove(null);
      setRecommendationRevision((v) => v + 1);
      await load();
    } catch (err) {
      toast.error(err.response?.data?.message || 'Error al eliminar la comisión');
    } finally {
      setSavingCommission(false);
    }
  };

  const commissionLabel = (commission) => {
    if (!commission) return 'Definir comisión';
    const pendiente = commission.pendingCount > 0 ? `${commission.pendingCount} pendiente(s) de cálculo` : '';
    const ganado = pendiente && !commission.earned ? pendiente
      : `ganó ${money(commission.earned)}${pendiente ? ` · ${pendiente}` : ''}`;
    if (commission.mixed) return `Valores distintos · ${ganado}`;
    const label = commission.amountType === 'percent'
      ? `${Number(commission.value).toFixed(2)}%`
      : money(commission.value);
    const primera = commission.firstTimeOnly ? ' · solo 1ª vez' : '';
    const sinIva = commission.percentWithoutVat ? ' sin IVA' : '';
    const desde = commission.minStartTime ? ` · desde ${commission.minStartTime}` : '';
    const n = commission.timeBands?.length || 0;
    const horarios = n ? ` · ${n} horario${n > 1 ? 's' : ''}` : '';
    const antes = commission.beforeTime ? ` · ${commission.beforeTime} antes de hora (sin comisión)` : '';
    return `${label}${sinIva}${desde}${horarios}${primera}${commission.partial ? ' (parcial)' : ''} · ${ganado}${antes}`;
  };

  // ─── Ajustes ───
  const openAdjustEditor = (doctor) => {
    setAdjustEditor(doctor);
    setAdjustForm({ amount: '', note: '' });
  };

  const saveAdjust = async (e) => {
    e.preventDefault();
    const value = Number(adjustForm.amount);
    if (!Number.isFinite(value) || value === 0) return toast.error('Ingresa un valor distinto de cero');
    setSavingAdjust(true);
    try {
      await api.post('/commissions/doctor-adjustment', {
        doctor: adjustEditor.doctorId,
        amount: value,
        note: adjustForm.note,
        start,
        end,
      });
      toast.success('Ajuste agregado');
      setAdjustEditor(null);
      await load();
    } catch (err) {
      toast.error(err.response?.data?.message || 'Error al guardar el ajuste');
    } finally {
      setSavingAdjust(false);
    }
  };

  const removeAdjust = async (adjId) => {
    if (!confirm('¿Eliminar este ajuste?')) return;
    try {
      await api.delete(`/commissions/doctor-adjustment/${adjId}`);
      toast.success('Ajuste eliminado');
      await load();
    } catch (err) {
      toast.error(err.response?.data?.message || 'Error al eliminar el ajuste');
    }
  };

  // ─── Pago por período, DE UN DOCTOR ───
  // Se paga doctor por doctor, desde su tarjeta: cada uno puede cobrar en
  // fechas distintas.
  const openPayout = (doctor) => {
    setPayoutPreview(null);
    setPayout({ start, end, note: '', doctorId: doctor.doctorId, name: doctor.name, doctor, area });
  };

  /**
   * Lo pendiente del doctor en el PERÍODO DEL PAGO (que puede no ser el del
   * filtro de la pantalla: p. ej. la pantalla enseña el mes y se paga la primera
   * quincena). Sin filtros de estado ni servicio: se paga todo lo devengado.
   */
  useEffect(() => {
    if (!payout?.start || !payout?.end || !payout?.doctorId) return undefined;
    const t = setTimeout(async () => {
      setLoadingPreview(true);
      try {
        const r = await api.get('/commissions/doctor-summary', {
          params: { start: payout.start, end: payout.end, clinic, doctor: payout.doctorId, area: payout.area },
        });
        setPayoutPreview((r.data?.doctors || []).find((d) => d.doctorId === payout.doctorId) || null);
      } catch {
        setPayoutPreview(null);
      } finally {
        setLoadingPreview(false);
      }
    }, 300);
    return () => clearTimeout(t);
  }, [payout?.start, payout?.end, payout?.doctorId, payout?.area, clinic]);

  const payoutTotal = Number(payoutPreview?.pendingTotal || 0);

  const savePayout = async (e) => {
    e.preventDefault();
    setSavingPayout(true);
    try {
      const r = await api.post('/commissions/payouts', {
        start: payout.start,
        end: payout.end,
        clinic,
        doctors: [payout.doctorId],
        note: payout.note,
        area: payout.area,
      });
      const creado = r.data?.created?.[0];
      toast.success(`Pago registrado: ${payout.name}, ${money(creado?.amount)}`);
      setRecommendationRevision((v) => v + 1);
      setPayout(null);
      await load();
    } catch (err) {
      toast.error(err.response?.data?.message || 'Error al registrar el pago');
    } finally {
      setSavingPayout(false);
    }
  };

  const removePayout = async (p) => {
    if (!confirm(`¿Deshacer el pago del ${fmtDate(p.start)} al ${fmtDate(p.end)}? Sus comisiones vuelven a «Por pagar».`)) return;
    try {
      await api.delete(`/commissions/payouts/${p.id}`);
      toast.success('Pago eliminado');
      setRecommendationRevision((v) => v + 1);
      await load();
    } catch (err) {
      toast.error(err.response?.data?.message || 'Error al eliminar el pago');
    }
  };

  const downloadPdf = async (doctor) => {
    try {
      const params = filtrosActuales();
      params.doctor = doctor.doctorId;
      const res = await api.get('/commissions/doctor-report.pdf', { params, responseType: 'blob' });
      const url = URL.createObjectURL(new Blob([res.data], { type: 'application/pdf' }));
      const a = document.createElement('a');
      a.href = url;
      a.download = `comisiones_${doctor.name.replace(/[^a-z0-9]+/gi, '_').toLowerCase()}_${start}_${end}.pdf`;
      document.body.appendChild(a); a.click(); a.remove();
      URL.revokeObjectURL(url);
    } catch (err) {
      toast.error(err.response?.data?.message || 'Error al generar el PDF');
    }
  };

  /** PDF de un agente de call center, por sucursal (dic-2026), con los filtros de la pantalla. */
  const [pdfCC, setPdfCC] = useState(null);
  const downloadPdfCC = async (agent) => {
    setPdfCC(agent.userId);
    try {
      const res = await api.get('/commissions/callcenter-report.pdf', { params: { ...filtrosCC(), agent: agent.userId }, responseType: 'blob' });
      const url = URL.createObjectURL(new Blob([res.data], { type: 'application/pdf' }));
      const a = document.createElement('a');
      a.href = url;
      a.download = `call_center_${agent.name.normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9]+/gi, '_').toLowerCase()}_${start}_${end}.pdf`;
      document.body.appendChild(a); a.click(); a.remove();
      URL.revokeObjectURL(url);
    } catch (err) {
      // Con responseType 'blob' el mensaje del servidor llega como Blob.
      let msg = 'Error al generar el PDF';
      try { msg = JSON.parse(await err.response?.data?.text?.())?.message || msg; } catch { /* sin detalle */ }
      toast.error(msg);
    } finally {
      setPdfCC(null);
    }
  };

  /**
   * «Ver pacientes» de marketing: el detalle de un agente (o `todos`) en otra pestaña,
   * con las mismas fechas, sucursal y tipo de fecha de esta pantalla.
   */
  const urlMarketing = (agentId, { name, tipo } = {}) => {
    const params = new URLSearchParams();
    if (start) params.set('start', start);
    if (end) params.set('end', end);
    if (clinic) params.set('clinic', clinic);
    if (fechaCC !== 'cita') params.set('fecha', fechaCC);
    if (tipo) params.set('tipo', tipo);
    if (name) params.set('name', name);
    return `/commissions/marketing/${agentId}?${params.toString()}`;
  };

  const chipBtn = (active, extra = '') => `border-none rounded-full px-2 py-0.5 text-[10px] font-semibold cursor-pointer ${
    active ? 'bg-sky-100 text-sky-700 hover:bg-sky-200' : 'bg-slate-100 text-slate-500 hover:bg-slate-200'
  } ${extra}`;

  const editorTitle = !commissionEditor ? '' : commissionEditor.scope === 'patient'
    ? 'Comisión por paciente atendido'
    : commissionEditor.scope === 'referral' ? 'Comisión por derivación realizada'
      : commissionEditor.scope === 'recommendation' ? 'Comisión por servicio vendido' : 'Comisión por servicio';
  const esRecomendar = commissionEditor?.scope === 'recommendation';

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="text-2xl font-bold text-slate-800 tracking-tight flex items-center gap-2">
          <HiOutlineCurrencyDollar className="text-emerald-600" /> Comisiones
        </h1>
        {isSuper && (
        <div className="flex gap-1 bg-slate-100 rounded-xl p-1">
          <button
            type="button"
            onClick={() => cambiarTab('doctores')}
            className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-sm cursor-pointer border-none ${
              tab === 'doctores' ? 'bg-white text-emerald-700 font-semibold shadow-sm' : 'text-slate-500 hover:text-slate-700'
            }`}
          >
            <HiOutlineUserGroup className="w-4 h-4" /> Doctores
          </button>
          <button
            type="button"
            onClick={() => cambiarTab('enfermeria')}
            className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-sm cursor-pointer border-none ${
              tab === 'enfermeria' ? 'bg-white text-emerald-700 font-semibold shadow-sm' : 'text-slate-500 hover:text-slate-700'
            }`}
          >
            <HiOutlineBeaker className="w-4 h-4" /> Enfermería
          </button>
          <button
            type="button"
            onClick={() => cambiarTab('marketing')}
            className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-sm cursor-pointer border-none ${
              tab === 'marketing' ? 'bg-white text-emerald-700 font-semibold shadow-sm' : 'text-slate-500 hover:text-slate-700'
            }`}
          >
            <HiOutlineMegaphone className="w-4 h-4" /> Marketing
          </button>
        </div>
        )}
      </div>

      <div className="bg-white rounded-xl border border-slate-200 p-3 space-y-3">
        <div className="flex flex-wrap gap-3 items-end">
          <label className="text-sm">Desde<DateInput value={start} onChange={(e) => setStart(e.target.value)} className="block mt-1 border border-slate-200 rounded-xl px-2 py-1.5 text-sm" /></label>
          <label className="text-sm">Hasta<DateInput value={end} onChange={(e) => setEnd(e.target.value)} className="block mt-1 border border-slate-200 rounded-xl px-2 py-1.5 text-sm" /></label>
          <label className="text-sm">Sucursal
            <select
              value={clinic}
              onChange={(e) => setClinic(e.target.value)}
              className="block mt-1 border border-slate-200 rounded-xl px-2 py-1.5 text-sm min-w-[180px]"
            >
              <option value="all">Todas las sucursales</option>
              {clinics.map((c) => (
                <option key={c._id} value={c._id}>{c.nombreComercial || c.name}</option>
              ))}
            </select>
          </label>
          {tab === 'marketing' && (
            <label className="text-sm">Filtrar por
              <select
                value={fechaCC}
                onChange={(e) => setFechaCC(e.target.value)}
                className="block mt-1 border border-slate-200 rounded-xl px-2 py-1.5 text-sm"
              >
                <option value="cita">Fecha de la cita</option>
                <option value="agendada">Fecha en que se agendó</option>
              </select>
            </label>
          )}
          {esPersonal && (
            <label className="text-sm">{T.Persona}
              <div className="mt-1 min-w-[240px]">
                {/* CON BUSCADOR: se escribe el nombre o el rol («gineco»,
                    «general») y el resultado se añade como chip. Debajo de cada
                    nombre va su rol, general o especialidad. */}
                <ProductAutocomplete
                  products={soloActivos(doctors)
                    .filter((d) => !doctorFilter.some((x) => String(x) === String(d._id)))
                    .map(doctorSearchOption)}
                  value=""
                  onSelect={(p) => {
                    if (p && !doctorFilter.some((x) => String(x) === String(p._id))) {
                      setDoctorFilter([...doctorFilter, p._id]);
                    }
                  }}
                  placeholder={T.buscar}
                />
              </div>
            </label>
          )}
          {esPersonal && (
            <label className="text-sm">Servicio
              <div className="mt-1" onFocusCapture={loadFilterServices} onMouseEnter={loadFilterServices}>
                <ProductAutocomplete
                  products={services}
                  value=""
                  onSelect={(p) => {
                    if (p && !serviceFilter.some((sid) => String(sid) === String(p._id))) {
                      setServiceFilter([...serviceFilter, p._id]);
                    }
                  }}
                  placeholder="Filtrar por servicio..."
                />
              </div>
            </label>
          )}
          <button
            onClick={() => { setRecommendationRevision((v) => v + 1); load(); }}
            className="px-4 py-2 bg-emerald-600 text-white rounded-xl shadow-sm shadow-emerald-600/20 text-sm border-none cursor-pointer hover:bg-emerald-700"
          >
            Calcular
          </button>
        </div>

        {esPersonal && (
          <>
            <div className="flex flex-wrap gap-1.5 items-center">
              <span className="text-xs text-slate-500">Estados:</span>
              {STATUS_OPTIONS.map((s) => (
                <button
                  key={s.value}
                  type="button"
                  onClick={() => toggleStatus(s.value)}
                  className={`px-2.5 py-1 rounded-full text-xs cursor-pointer border-none ${
                    statusFilter.includes(s.value)
                      ? `${STATUS_COLORS[s.value]} font-semibold`
                      : 'bg-slate-50 text-slate-400 border border-slate-200'
                  }`}
                >
                  {s.label}
                </button>
              ))}
            </div>

            {(doctorFilter.length > 0 || serviceFilter.length > 0 || statusFilter.length !== 2) && (
              <div className="flex flex-wrap gap-1.5">
                {doctorFilter.map((id) => (
                  <span key={id} className="inline-flex items-center gap-1.5 pl-2 pr-1 py-1 rounded-full bg-slate-100 text-xs text-slate-700">
                    {T.etiqueta(personasVistas[String(id)] || { name: T.Persona, roleInClinic: '' })}
                    <button
                      type="button"
                      onClick={() => setDoctorFilter(doctorFilter.filter((x) => String(x) !== String(id)))}
                      className="text-slate-400 hover:text-slate-700 bg-transparent border-none cursor-pointer leading-none"
                    >
                      ✕
                    </button>
                  </span>
                ))}
                {serviceFilter.map((sid) => (
                  <span key={sid} className="inline-flex items-center gap-1.5 pl-2 pr-1 py-1 rounded-full bg-slate-100 text-xs text-slate-700">
                    {nameOfService(sid)}
                    <button
                      type="button"
                      onClick={() => setServiceFilter(serviceFilter.filter((x) => String(x) !== String(sid)))}
                      className="text-slate-400 hover:text-slate-700 bg-transparent border-none cursor-pointer leading-none"
                    >
                      ✕
                    </button>
                  </span>
                ))}
                <button
                  onClick={() => { setDoctorFilter([]); setServiceFilter([]); setStatusFilter(['asistida', 'completada']); }}
                  className="text-xs text-emerald-600 hover:underline bg-transparent border-none cursor-pointer px-1"
                >
                  Limpiar filtros
                </button>
              </div>
            )}
          </>
        )}
      </div>

      {loading && <div className="text-slate-500">Cargando...</div>}

      {isSuper && tab === 'enfermeria' && <NursingRecommendations refresh={recommendationRevision} start={start} end={end} clinic={clinic} nurses={doctorFilter.join(',')} services={serviceFilter.join(',')}
        etiqueta={commissionLabel} onDefinir={(n, svc) => openEditor('recommendation', { doctorId: n.nurseId, name: n.name, legacyCalculation: true }, svc)} />}

      {esPersonal && data && (
        <div className="space-y-3">
          {/* Totales del filtro: lo que pagaron los pacientes y lo que se debe a los doctores. */}
          <div className="bg-white rounded-xl border border-slate-200 p-3 space-y-3">
            {data.pagination && <p className="text-xs text-slate-500">
              Mostrando {data.doctors.length} de {data.pagination.total} profesionales. Los totales corresponden a los profesionales cargados{data.pagination.page < data.pagination.pages ? '; carga los siguientes para completar el período.' : '.'}
            </p>}
            <div className="grid grid-cols-2 sm:grid-cols-5 gap-2">
              <Stat label="Citas en el filtro" value={data.totals?.total ?? 0} />
              <Stat
                label={tab === 'doctores' ? 'Tarifas por servicio' : 'Generado'}
                tone="sky"
                value={tab === 'doctores' ? data.doctors.reduce((n, d) => n + (d.services?.length || 0), 0) : money(data.totals?.generated)}
                hint={tab === 'doctores' ? 'Tarifas por servicio de los doctores cargados' : 'Lo que pagaron los pacientes por las citas atendidas en el filtro'}
              />
              <Stat
                label="Comisiones ganadas"
                tone="emerald"
                value={money(data.totals?.commissions)}
                hint={`Lo que ganaron los ${T.plural}: servicios, paciente atendido${T.derivaciones ? ', derivaciones realizadas' : ', servicios vendidos'} y ajustes`}
              />
              <Stat label="Ya pagado" tone="teal" value={money(data.totals?.paid)} hint="Comisiones que caen dentro de un pago registrado" />
              <Stat label="Por pagar" tone="amber" value={money(data.totals?.pending)} hint="Comisiones ganadas que aún no se han pagado" />
            </div>
            <p className="text-xs text-slate-500">
              {data.statuses && data.statuses.length > 0 && <>Estados: {data.statuses.join(', ')} · </>}
              {/* EL DETALLE GENERAL: la misma información del detalle por doctor
                  —fecha, paciente, servicios, estado, pago, seguimientos y
                  derivaciones— pero de TODOS los doctores que cumplan los filtros. */}
              <a href={urlDetalleGeneral()} target="_blank" rel="noreferrer" className="text-emerald-600 hover:underline font-semibold">
                {T.derivaciones ? 'Ver todas las citas y derivaciones' : 'Ver todas las citas'}
              </a>
            </p>
          </div>

          <div className="space-y-3">
            {(data.doctors || []).map((d) => {
              const ref = d.referrals || {};
              const visiblePriceIssues = (d.priceIssues || []).filter((issue) =>
                !issue.endsWith(': Precio de inventario histórico no verificado'));
              return (
                <div key={d.doctorId} className="bg-white rounded-xl border border-slate-200 overflow-hidden">
                  <div className="px-4 py-3 bg-slate-50 border-b border-slate-100 space-y-3">
                    <div className="flex flex-wrap items-start justify-between gap-3">
                      <div className="min-w-0">
                        <span className="font-semibold text-slate-800">{d.name}</span>
                        {(d.roles?.length ? d.roles : [d.roleInClinic].filter(Boolean)).map((role) => (
                          <span key={role} className="ml-2 text-xs px-2 py-0.5 rounded bg-sky-100 text-sky-700 font-semibold">
                            {doctorTypeLabel({ roleInClinic: role })}
                          </span>
                        ))}
                        {d.specialty && !(d.roles?.length ? d.roles : [d.roleInClinic].filter(Boolean))
                          .some((role) => doctorTypeLabel({ roleInClinic: role }).toLowerCase() === d.specialty.trim().toLowerCase()) ? (
                          <span className="ml-2 text-xs px-2 py-0.5 rounded bg-slate-200/70 text-slate-600">
                            Especialidad: {d.specialty}
                          </span>
                        ) : null}
                        {(d.clinics || []).length > 0 && (
                          <span className="block text-xs text-slate-500 mt-0.5">{d.clinics.join(', ')}</span>
                        )}
                      </div>
                      <div className="flex items-center gap-2 flex-wrap justify-end">
                        {tab === 'doctores' && <button type="button" onClick={() => openExcludedServices(d)} className="inline-flex items-center rounded-full px-2.5 py-1 text-[11px] font-semibold border border-slate-200 bg-white text-slate-600 hover:bg-slate-100 cursor-pointer">Servicios sin comisión</button>}
                        {columnas.map((s) => (
                          <span
                            key={s.value}
                            title={`${s.label}: ${d.byStatus?.[s.value] || 0}`}
                            className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-xs ${
                              (d.byStatus?.[s.value] || 0) > 0
                                ? `${STATUS_COLORS[s.value]} font-semibold`
                                : 'bg-white border border-slate-200 text-slate-300'
                            }`}
                          >
                            {s.label} {d.byStatus?.[s.value] || 0}
                          </span>
                        ))}
                        <button
                          type="button"
                          onClick={() => downloadPdf(d)}
                          title={`Descargar reporte PDF de comisiones del ${T.persona} (fecha, paciente, concepto, comisión y si está pagada)`}
                          className="inline-flex items-center gap-1 border border-slate-200 bg-white text-slate-600 hover:bg-slate-100 hover:text-emerald-700 rounded-full px-2.5 py-1 text-[11px] font-semibold cursor-pointer"
                        >
                          <HiOutlineDocumentArrowDown className="w-3.5 h-3.5" /> PDF
                        </button>
                        <button
                          type="button"
                          onClick={() => openAdjustEditor(d)}
                          title={`Sumar (o restar) un valor a las comisiones del ${T.persona} con una observación`}
                          className="inline-flex items-center gap-1 border border-amber-200 bg-white text-amber-700 hover:bg-amber-50 rounded-full px-2.5 py-1 text-[11px] font-semibold cursor-pointer"
                        >
                          <HiOutlinePlusCircle className="w-3.5 h-3.5" /> Ajuste
                        </button>
                        <button
                          type="button"
                          onClick={() => openPayout(d)}
                          disabled={!(d.pendingTotal > 0)}
                          title={`Marcar como pagadas las comisiones de este ${T.persona} en un período`}
                          className="inline-flex items-center gap-1 border-none bg-teal-600 text-white hover:bg-teal-700 rounded-full px-3 py-1 text-[11px] font-semibold cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
                        >
                          <HiOutlineCheckBadge className="w-3.5 h-3.5" /> Marcar como pagado
                        </button>
                      </div>
                    </div>

                    {/* LAS CIFRAS DEL DOCTOR, con nombre claro: cuánto pagaron sus
                        pacientes y cuánto ganó él, cuánto ya se le pagó y cuánto falta. */}
                    <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-2">
                      <Stat label="Citas" value={d.total} hint={`Citas del ${T.persona} en el filtro`} />
                      <Stat
                        label="Pacientes"
                        value={d.patients ?? '—'}
                        hint={`Pacientes distintos que atendió este ${T.persona} (un paciente con varias citas cuenta una vez)`}
                      />
                      <Stat
                        label={d.legacyCalculation ? 'Generado (pacientes)' : 'Generado por servicios'}
                        tone="sky"
                        value={money(d.legacyCalculation ? d.generated : d.servicesGenerated)}
                        hint={d.legacyCalculation ? `Lo que pagaron los pacientes por las citas que atendió este ${T.persona}`
                          : `Valor de los servicios que atendió este doctor, sin productos (igual que en Métricas por profesional)${d.servicesWithoutValue ? `. ${d.servicesWithoutValue} cita(s) sin valor identificado no suman` : ''}`}
                      />
                      <Stat
                        label="Comisión ganada"
                        tone="emerald"
                        value={money(d.commissionTotalWithAdjustments)}
                        hint={`Servicios${T.derivaciones ? ', paciente atendido y derivaciones' : ', paciente atendido y servicios vendidos'}: ${money(d.commissionTotal)}${d.adjustments?.length ? ` · ajustes ${d.adjustmentTotal >= 0 ? '+' : ''}${money(d.adjustmentTotal)}` : ''}`}
                      />
                      <Stat label="Ya pagado" tone="teal" value={money(d.paidTotal)} />
                      <Stat label="Por pagar" tone="amber" value={money(d.pendingTotal)} />
                      {visiblePriceIssues.length > 0 && <div className="col-span-full text-xs text-amber-800 bg-amber-50 border border-amber-200 rounded-lg p-2">
                        {visiblePriceIssues.map((issue) => <p key={issue}>{issue}</p>)}
                      </div>}
                    </div>
                    {!d.hasConfiguredCommissions && (
                      <p className="text-[11px] text-slate-400">
                        Sin comisiones configuradas: define abajo lo que gana por servicio{T.derivaciones ? ', por paciente o por derivación' : ' o por paciente'}.
                      </p>
                    )}
                  </div>

                  <div className="px-4 py-3 space-y-4">
                    <div>
                      <div className="flex flex-wrap items-center justify-between gap-2 mb-2">
                        <p className="text-xs font-semibold text-emerald-700 uppercase tracking-wide">
                          Servicios con comisión
                        </p>
                        <button
                          type="button"
                          onClick={() => openEditor('patient', d)}
                          title="Comisión base por cada paciente atendido, salvo cuando la cita ya paga por servicio"
                          className={`border-none rounded-full px-2.5 py-1 text-[11px] font-semibold cursor-pointer ${
                            d.patientCommission
                              ? 'bg-violet-100 text-violet-700 hover:bg-violet-200'
                              : 'bg-white text-slate-500 border border-slate-200 hover:bg-slate-100'
                          }`}
                        >
                          {d.needsServiceConfiguration ? 'Configurar base fija' : `Por paciente: ${commissionLabel(d.patientCommission)}`}
                        </button>
                      </div>
                      <button type="button" onClick={() => { setServiceSearch(''); setAddServiceFor({ doctor: d, scope: 'service' }); }}
                        className="mb-2 inline-flex items-center gap-1 rounded-lg bg-emerald-700 px-3 py-2 text-xs font-semibold text-white hover:bg-emerald-800">
                        <HiOutlinePlusCircle className="w-4 h-4" /> Agregar servicio con comisión
                      </button>
                      {d.services && d.services.length > 0 ? (
                        <div className="flex flex-wrap gap-1.5 bg-emerald-50/40 border border-emerald-100 rounded-lg p-3">
                          {[...d.services].sort((a, b) => b.count - a.count).map((svc) => (
                            <div
                              key={svc.name}
                              title={Object.entries(svc.byStatus || {}).map(([k, v]) => `${k}: ${v}`).join(' · ')}
                              className="inline-flex items-center gap-1.5 bg-white border border-emerald-200 text-slate-700 text-xs pl-2.5 pr-1 py-1 rounded-full"
                            >
                              <span>{svc.name}</span>
                              <span className="bg-emerald-600 text-white text-[10px] font-bold px-1.5 py-0.5 rounded-full">{svc.count}</span>
                              <button
                                type="button"
                                onClick={() => openEditor('service', d, svc)}
                                disabled={!svc.serviceId}
                                title={svc.serviceId
                                  ? `Definir lo que gana el ${T.persona} por esta atención${svc.commission?.repeated ? ` · ${svc.commission.repeated} cita(s) sin comisión: el paciente ya lo había recibido` : ''}`
                                  : 'Servicio sin vínculo al catálogo de Agenda'}
                                className={svc.serviceId
                                  ? chipBtn(!!svc.commission)
                                  : 'border-none rounded-full px-2 py-0.5 text-[10px] font-semibold bg-slate-50 text-slate-300 cursor-not-allowed'}
                              >
                                {commissionLabel(svc.commission)}
                              </button>
                              {svc.serviceId && svc.commission && (
                                <button
                                  type="button"
                                  onClick={() => setServiceToRemove({ scope: 'service', doctor: d, service: svc, commission: svc.commission })}
                                  disabled={savingCommission}
                                  aria-label={`Quitar comisión de ${svc.name} para ${d.name}`}
                                  title="Quitar este servicio de las comisiones del profesional"
                                  className="inline-flex items-center gap-1 rounded-full border-none bg-transparent px-2 py-1 text-xs font-semibold text-red-600 hover:bg-red-50 focus-visible:outline-2 focus-visible:outline-red-600 disabled:opacity-50"
                                >
                                  <HiOutlineTrash className="h-3.5 w-3.5" aria-hidden="true" /> Quitar
                                </button>
                              )}
                            </div>
                          ))}
                        </div>
                      ) : (
                        <p className="text-xs text-slate-400">Agrega los servicios por los que gana comisión este {T.persona}.</p>
                      )}
                    </div>

                    {/* DERIVACIONES: el doctor gana solo cuando el paciente SE HACE
                        la derivación. Las indicadas que no se realizaron no pagan.
                        Enfermería no deriva. */}
                    {T.derivaciones && (
                    <div>
                      <div className="flex flex-wrap items-center justify-between gap-2 mb-2">
                        <p className="text-xs font-semibold text-violet-700 uppercase tracking-wide inline-flex items-center gap-1">
                          <HiOutlineArrowsRightLeft className="w-3.5 h-3.5" /> Derivaciones con comisión
                        </p>
                        <button
                          type="button"
                          onClick={() => { setServiceSearch(''); setAddServiceFor({ doctor: d, scope: 'referral' }); }}
                          className="inline-flex items-center gap-1 rounded-lg bg-violet-700 px-3 py-2 text-xs font-semibold text-white hover:bg-violet-800"
                        >
                          <HiOutlinePlusCircle className="w-4 h-4" /> Agregar servicio derivado
                        </button>
                      </div>
                      <p className="text-xs text-slate-600 mb-2">
                        Realizadas en el período: {ref.realizadasEnPeriodo || 0} · comisión {money(ref.earned)}.
                        Consulta las indicaciones y su estado en «Ver citas y derivaciones».
                      </p>
                      {(d.referralServices || []).length > 0 && (
                        <div className="flex flex-wrap gap-1.5 bg-violet-50/40 border border-violet-100 rounded-lg p-3">
                          {d.referralServices.map((svc) => (
                            <div
                              key={svc.name}
                              className="inline-flex items-center gap-1.5 bg-white border border-violet-200 text-slate-700 text-xs pl-2.5 pr-1 py-1 rounded-full"
                            >
                              <span>{svc.name}</span>
                              <span title="Derivaciones realizadas en el período" className="bg-violet-600 text-white text-[10px] font-bold px-1.5 py-0.5 rounded-full">{svc.realizadas}</span>
                              <button
                                type="button"
                                onClick={() => openEditor('referral', d, svc)}
                                disabled={!svc.serviceId}
                                title="Tarifa propia por derivar a este servicio (reemplaza a la base de derivación)"
                                className={svc.serviceId
                                  ? chipBtn(!!svc.commission)
                                  : 'border-none rounded-full px-2 py-0.5 text-[10px] font-semibold bg-slate-50 text-slate-300 cursor-not-allowed'}
                              >
                                {svc.commission ? commissionLabel(svc.commission) : 'Usa la base'}
                              </button>
                              {svc.serviceId && svc.commission && (
                                <button
                                  type="button"
                                  onClick={() => setServiceToRemove({ scope: 'referral', doctor: d, service: svc, commission: svc.commission })}
                                  disabled={savingCommission}
                                  aria-label={`Quitar comisión por derivar a ${svc.name} para ${d.name}`}
                                  title="Quitar este servicio de las comisiones por derivación"
                                  className="inline-flex items-center gap-1 rounded-full border-none bg-transparent px-2 py-1 text-xs font-semibold text-red-600 hover:bg-red-50 focus-visible:outline-2 focus-visible:outline-red-600 disabled:opacity-50"
                                >
                                  <HiOutlineTrash className="h-3.5 w-3.5" aria-hidden="true" /> Quitar
                                </button>
                              )}
                            </div>
                          ))}
                        </div>
                      )}
                    </div>
                    )}

                    {/* VENTAS DE ENFERMERÍA: gana por cada servicio cobrado con él en «Recomendado por». */}
                    {tab === 'enfermeria' && (
                    <div>
                      <p className="text-xs font-semibold text-violet-700 uppercase tracking-wide mb-2">Servicios vendidos con comisión</p>
                      <button
                        type="button"
                        onClick={() => { setServiceSearch(''); setAddServiceFor({ doctor: d, scope: 'recommendation' }); }}
                        className="mb-2 inline-flex items-center gap-1 rounded-lg bg-violet-700 px-3 py-2 text-xs font-semibold text-white hover:bg-violet-800"
                      >
                        <HiOutlinePlusCircle className="w-4 h-4" /> Agregar servicio vendido
                      </button>
                      {(d.recommendationServices || []).length > 0 && (
                        <div className="flex flex-wrap gap-1.5 bg-violet-50/40 border border-violet-100 rounded-lg p-3">
                          {d.recommendationServices.map((svc) => (
                            <div key={svc.name} className="inline-flex items-center gap-1.5 bg-white border border-violet-200 text-slate-700 text-xs pl-2.5 pr-1 py-1 rounded-full">
                              <span>{svc.name}</span>
                              <span title="Vendidos en el período" className="bg-violet-600 text-white text-[10px] font-bold px-1.5 py-0.5 rounded-full">{svc.quantity}</span>
                              <button
                                type="button"
                                onClick={() => openEditor('recommendation', d, svc)}
                                disabled={!svc.serviceId}
                                title={svc.serviceId ? 'Definir lo que gana por cada uno que vende' : 'Servicio sin vínculo al catálogo de Agenda'}
                                className={svc.serviceId
                                  ? chipBtn(!!svc.commission)
                                  : 'border-none rounded-full px-2 py-0.5 text-[10px] font-semibold bg-slate-50 text-slate-300 cursor-not-allowed'}
                              >
                                {commissionLabel(svc.commission)}
                              </button>
                            </div>
                          ))}
                        </div>
                      )}
                    </div>
                    )}

                    {(d.adjustments || []).length > 0 && (
                      <div>
                        <p className="text-xs font-semibold text-amber-700 uppercase tracking-wide mb-2">
                          Ajustes manuales del período
                        </p>
                        <div className="space-y-1.5">
                          {d.adjustments.map((adj) => (
                            <div key={adj.id} className="flex items-center justify-between gap-3 bg-amber-50/60 border border-amber-200 rounded-lg px-3 py-2 text-xs">
                              <div className="min-w-0">
                                <span className={`font-bold ${adj.amount >= 0 ? 'text-emerald-700' : 'text-red-600'}`}>
                                  {adj.amount >= 0 ? '+' : ''}{money(adj.amount)}
                                </span>
                                {adj.note && <span className="text-slate-600 ml-2">{adj.note}</span>}
                                {adj.pagado && <span className="ml-2 px-1.5 py-0.5 rounded bg-teal-100 text-teal-700 font-semibold text-[10px]">Pagado</span>}
                                <span className="block text-[10px] text-slate-400 mt-0.5">
                                  {fmtDate(adj.start)} — {fmtDate(adj.end)}
                                  {adj.createdBy ? ` · registrado por ${adj.createdBy}` : ''}
                                </span>
                              </div>
                              <button
                                type="button"
                                onClick={() => removeAdjust(adj.id)}
                                title="Eliminar ajuste"
                                className="text-slate-400 hover:text-red-600 bg-transparent border-none cursor-pointer text-sm leading-none"
                              >
                                ✕
                              </button>
                            </div>
                          ))}
                        </div>
                      </div>
                    )}

                    {(d.payouts || []).length > 0 && (
                      <div>
                        <p className="text-xs font-semibold text-teal-700 uppercase tracking-wide mb-2">
                          Pagos registrados
                        </p>
                        <div className="space-y-1.5">
                          {d.payouts.map((p) => (
                            <div key={p.id} className="flex items-center justify-between gap-3 bg-teal-50/60 border border-teal-200 rounded-lg px-3 py-2 text-xs">
                              <div className="min-w-0">
                                <span className="font-bold text-teal-800">{money(p.amount)}</span>
                                <span className="text-slate-700 ml-2">del {fmtDate(p.start)} al {fmtDate(p.end)}</span>
                                {!p.allClinics && <span className="text-slate-400 ml-1">(una sucursal)</span>}
                                {p.note && <span className="text-slate-500 ml-2">· {p.note}</span>}
                                <span className="block text-[10px] text-slate-400 mt-0.5">
                                  {p.count} comisión(es){p.createdBy ? ` · registrado por ${p.createdBy}` : ''}{p.createdAt ? ` el ${fmtDate(p.createdAt)}` : ''}
                                </span>
                              </div>
                              <button
                                type="button"
                                onClick={() => removePayout(p)}
                                title="Deshacer este pago"
                                className="text-slate-400 hover:text-red-600 bg-transparent border-none cursor-pointer text-sm leading-none"
                              >
                                ✕
                              </button>
                            </div>
                          ))}
                        </div>
                      </div>
                    )}

                    <div>
                      <a
                        href={urlDetalle(d.doctorId, d.name)}
                        target="_blank"
                        rel="noreferrer"
                        className="inline-flex items-center gap-2 rounded-lg border border-blue-300 bg-white px-4 py-2.5 text-sm font-semibold text-blue-700 hover:border-blue-500 hover:bg-blue-50 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-700"
                      >
                        <HiOutlineEye className="h-5 w-5" aria-hidden="true" />
                        {T.derivaciones ? 'Ver citas y derivaciones' : 'Ver citas'} ({d.total})
                      </a>
                    </div>
                  </div>
                </div>
              );
            })}
            {(!data.doctors || data.doctors.length === 0) && (
              <div className="bg-white rounded-xl border border-slate-200 px-4 py-6 text-center text-slate-400">
                Sin atenciones en el período con los filtros aplicados.
              </div>
            )}
          </div>
        </div>
      )}

      {esPersonal && data?.pagination && <LoadMore pagination={data.pagination} loading={loading} count={data.doctors.length} onLoadMore={() => load(data.pagination.page + 1)} />}
      {tab === 'marketing' && dataCC && (
        <div className="space-y-3">
          {/* Totales del filtro: lo agendado por el call center y lo que se le paga. */}
          <div className="bg-white rounded-xl border border-slate-200 p-3 space-y-3">
            <div className="grid grid-cols-2 sm:grid-cols-5 gap-2">
              <Stat label="Citas agendadas" value={dataCC.totals?.total ?? 0} hint="Citas que agendó el call center en el filtro" />
              <Stat
                label="Pacientes nuevos"
                tone="emerald"
                value={dataCC.totals?.nuevos ?? 0}
                hint="Pacientes nuevos cuya primera cita quedó asistida o completada: son los que pagan comisión"
              />
              <Stat
                label="Nuevos sin asistir"
                tone="amber"
                value={dataCC.totals?.nuevosSinAsistir ?? 0}
                hint="Pacientes nuevos que todavía no han asistido: cuentan cuando asistan"
              />
              <Stat label="Recurrentes" value={dataCC.totals?.recurrentes ?? 0} hint="Pacientes que ya se habían atendido antes" />
              <Stat
                label="Total a pagar"
                tone="sky"
                value={money(dataCC.totals?.ganado || 0)}
                hint="Lo que ganan los agentes por sus pacientes nuevos, con la tarifa vigente el día en que cada uno asistió"
              />
            </div>
            <p className="text-xs text-slate-500 m-0">
              Por {fechaCC === 'agendada' ? 'fecha en que se agendó' : 'fecha de la cita'} · solo agentes con el perfil activo ·{' '}
              <a href={urlMarketing('todos')} target="_blank" rel="noreferrer" className="text-emerald-600 hover:underline font-semibold">
                Ver todos los pacientes
              </a>
              {' · '}
              <a href={urlMarketing('todos', { tipo: 'nuevo' })} target="_blank" rel="noreferrer" className="text-emerald-600 hover:underline font-semibold">
                Ver solo los nuevos
              </a>
            </p>
            {dataCC.totals?.sinTarifa > 0 && (
              <p className="text-[11px] text-amber-700 bg-amber-50 border border-amber-200 rounded-lg px-3 py-1.5 m-0">
                {dataCC.totals.sinTarifa} paciente(s) nuevo(s) no tenían tarifa vigente el día en que asistieron y suman $0.
              </p>
            )}
          </div>

          <div className="grid grid-cols-1 lg:grid-cols-2 gap-3">
            {/* TARIFA POR PACIENTE NUEVO: vale la vigente el día en que el paciente
                asistió; la de un agente manda sobre la general. */}
            <div className="bg-white rounded-xl border border-slate-200 overflow-hidden">
              <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-3 bg-slate-50 border-b border-slate-100">
                <div>
                  <p className="text-xs font-semibold text-emerald-700 uppercase tracking-wide m-0">Tarifa por paciente nuevo</p>
                  <p className="text-[11px] text-slate-500 m-0 mt-0.5">
                    Vale la vigente el día en que el paciente asistió. La de un agente manda sobre la general.
                  </p>
                </div>
                {isSuper && (
                  <button
                    type="button"
                    onClick={() => { setRateForm({ user: '', amount: '', validFrom: today(), note: '' }); setRateEditor(true); }}
                    className="inline-flex items-center gap-1 border-none bg-emerald-600 text-white hover:bg-emerald-700 rounded-full px-3 py-1 text-[11px] font-semibold cursor-pointer"
                  >
                    <HiOutlinePlusCircle className="w-3.5 h-3.5" /> Nueva tarifa
                  </button>
                )}
              </div>
              <div className="px-4 py-3">
                {ratesCC.length === 0 ? (
                  <p className="text-xs text-amber-700 bg-amber-50 border border-amber-200 rounded-lg px-3 py-2 m-0">
                    Todavía no hay tarifa: los pacientes nuevos cuentan pero no suman dinero.
                  </p>
                ) : (
                  <div className="space-y-1.5">
                    {ratesCC.map((r) => (
                      <div key={r._id} className="flex items-center justify-between gap-3 bg-emerald-50/50 border border-emerald-100 rounded-lg px-3 py-2 text-xs">
                        <div className="min-w-0">
                          <span className="font-bold text-emerald-800">{money(r.amount)}</span>
                          <span className="text-slate-700 ml-2">{r.userName || 'Todos los agentes'}</span>
                          <span className="text-slate-400 ml-2">desde el {fmtDate(r.validFrom)}</span>
                          {r.note && <span className="block text-[10px] text-slate-400 mt-0.5">{r.note}</span>}
                        </div>
                        {isSuper && (
                          <button
                            type="button"
                            onClick={() => deleteRate(r)}
                            title="Eliminar tarifa"
                            className="text-slate-400 hover:text-red-600 bg-transparent border-none cursor-pointer text-sm leading-none"
                          >
                            ✕
                          </button>
                        )}
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>

            {/* NUEVOS POR SUCURSAL: dónde se atendieron los pacientes nuevos del período. */}
            <div className="bg-white rounded-xl border border-slate-200 overflow-hidden">
              <div className="px-4 py-3 bg-slate-50 border-b border-slate-100">
                <p className="text-xs font-semibold text-emerald-700 uppercase tracking-wide m-0">Pacientes nuevos por sucursal</p>
                <p className="text-[11px] text-slate-500 m-0 mt-0.5">Dónde se atendió su primera cita.</p>
              </div>
              <div className="px-4 py-3">
                {(dataCC.porSucursal || []).length === 0 ? (
                  <p className="text-xs text-slate-400 m-0">No hay pacientes nuevos en el período.</p>
                ) : (
                  <div className="grid grid-cols-2 sm:grid-cols-3 gap-2">
                    {dataCC.porSucursal.map((p) => (
                      <Stat key={p.clinic} label={p.clinic} tone="emerald" value={p.nuevos} hint={`A pagar por los nuevos de ${p.clinic}: ${money(p.ganado)}`} />
                    ))}
                  </div>
                )}
              </div>
            </div>
          </div>

          <div className="space-y-3">
            {(dataCC.agents || []).map((a) => (
              <div key={a.userId} className="bg-white rounded-xl border border-slate-200 overflow-hidden">
                <div className="px-4 py-3 bg-slate-50 border-b border-slate-100 space-y-3">
                  <div className="flex flex-wrap items-start justify-between gap-3">
                    <div className="min-w-0">
                      <span className="font-semibold text-slate-800">{a.name}</span>
                      <span className="ml-2 text-xs px-2 py-0.5 rounded bg-sky-100 text-sky-700 font-semibold">Call center</span>
                      {(a.clinics || []).length > 0 && (
                        <span className="block text-xs text-slate-500 mt-0.5">Agendó en: {a.clinics.join(', ')}</span>
                      )}
                    </div>
                    <div className="flex items-center gap-2 flex-wrap justify-end">
                      <a
                        href={urlMarketing(a.userId, { name: a.name })}
                        target="_blank"
                        rel="noreferrer"
                        className="inline-flex items-center gap-1 border border-slate-200 bg-white text-slate-600 hover:bg-slate-100 hover:text-emerald-700 rounded-full px-2.5 py-1 text-[11px] font-semibold no-underline"
                      >
                        <HiOutlineUserGroup className="w-3.5 h-3.5" /> Ver pacientes ({a.total})
                      </a>
                      <a
                        href={urlMarketing(a.userId, { name: a.name, tipo: 'nuevo' })}
                        target="_blank"
                        rel="noreferrer"
                        className="inline-flex items-center gap-1 border-none bg-emerald-600 text-white hover:bg-emerald-700 rounded-full px-3 py-1 text-[11px] font-semibold no-underline"
                      >
                        Ver solo nuevos ({a.nuevos})
                      </a>
                      <button
                        type="button"
                        onClick={() => downloadPdfCC(a)}
                        disabled={pdfCC === a.userId}
                        title="Descargar reporte PDF del agente por sucursal (agendadas, nuevos, recurrentes, pacientes nuevos y lo que se paga)"
                        className="inline-flex items-center gap-1 border border-slate-200 bg-white text-slate-600 hover:bg-slate-100 hover:text-emerald-700 rounded-full px-2.5 py-1 text-[11px] font-semibold cursor-pointer disabled:opacity-50 disabled:cursor-wait"
                      >
                        <HiOutlineDocumentArrowDown className="w-3.5 h-3.5" /> {pdfCC === a.userId ? 'Generando…' : 'PDF'}
                      </button>
                    </div>
                  </div>

                  <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 gap-2">
                    <Stat label="Agendadas" value={a.total} hint="Citas que agendó en el filtro" />
                    <Stat label="Nuevos" tone="emerald" value={a.nuevos} hint="Pacientes nuevos cuya primera cita quedó asistida o completada" />
                    <Stat label="Nuevos sin asistir" tone="amber" value={a.nuevosSinAsistir} hint="Pacientes nuevos que todavía no han asistido: no cuentan hasta que asistan" />
                    <Stat label="Recurrentes" value={a.recurrentes} hint="Pacientes que ya se habían atendido antes" />
                    <Stat
                      label="Gana"
                      tone="sky"
                      value={money(a.ganado || 0)}
                      hint={`Por sus pacientes nuevos, con la tarifa vigente el día en que cada uno asistió${a.sinTarifa ? ` · ${a.sinTarifa} sin tarifa vigente ($0)` : ''}`}
                    />
                  </div>
                </div>

                <div className="px-4 py-3">
                  <p className="text-xs font-semibold text-emerald-700 uppercase tracking-wide mb-2">Nuevos por sucursal</p>
                  {(a.porSucursal || []).length > 0 ? (
                    <div className="flex flex-wrap gap-1.5 bg-emerald-50/40 border border-emerald-100 rounded-lg p-3">
                      {a.porSucursal.map((p) => (
                        <div
                          key={p.clinic}
                          title={`A pagar: ${money(p.ganado)}`}
                          className="inline-flex items-center gap-1.5 bg-white border border-emerald-200 text-slate-700 text-xs pl-2.5 pr-1 py-1 rounded-full"
                        >
                          <span>{p.clinic}</span>
                          <span className="bg-emerald-600 text-white text-[10px] font-bold px-1.5 py-0.5 rounded-full">{p.nuevos}</span>
                          <span className="text-[10px] font-semibold text-emerald-700 pr-1">{money(p.ganado)}</span>
                        </div>
                      ))}
                    </div>
                  ) : (
                    <p className="text-xs text-slate-400 m-0">Sin pacientes nuevos en el período.</p>
                  )}
                </div>
              </div>
            ))}
            {(!dataCC.agents || dataCC.agents.length === 0) && (
              <div className="bg-white rounded-xl border border-slate-200 px-4 py-6 text-center text-slate-400">
                No hay agentes de call center activos (o no agendaron citas) en el período.
              </div>
            )}
          </div>
        </div>
      )}

      <Modal isOpen={!!addServiceFor} onClose={() => setAddServiceFor(null)} title="Agregar servicio con comisión">
        <div className="space-y-3">
          <p className="text-sm text-slate-600">{addServiceFor?.doctor.name} · {addServiceFor?.scope === 'referral' ? 'Derivación realizada' : addServiceFor?.scope === 'recommendation' ? 'Servicio vendido (recomendado)' : 'Servicio atendido'}</p>
          <input autoFocus value={serviceSearch} onChange={(e) => setServiceSearch(e.target.value)} placeholder="Buscar servicio de inventario..."
            className="w-full rounded-xl border border-slate-300 px-3 py-2" />
          <div className="max-h-80 overflow-y-auto divide-y divide-slate-100">
            {searchingServices && <p className="py-3 text-sm text-slate-500">Buscando...</p>}
            {!searchingServices && !commissionServices.length && <p className="py-3 text-sm text-slate-500">No se encontraron servicios disponibles.</p>}
            {commissionServices.map((svc) => <button key={svc.serviceId} type="button"
              className="block w-full py-3 text-left text-sm text-slate-700 hover:bg-emerald-50"
              onClick={() => {
                const { doctor, scope } = addServiceFor;
                const current = scope === 'recommendation'
                  // Cada empresa tiene su copia del servicio: el mismo nombre es la misma tarifa.
                  ? doctor.recommendationServices?.find((s) => s.serviceId === svc.serviceId || (s.serviceId && s.name === svc.name))
                  : (scope === 'referral' ? doctor.referralServices : doctor.services)?.find((s) => s.serviceId === svc.serviceId);
                setAddServiceFor(null);
                openEditor(scope, doctor, current || { ...svc, clinicIds: doctor.clinicIds });
              }}>
              <span className="font-medium">{svc.name}</span>
              <span className="block text-xs text-slate-500">{svc.companyName && `${svc.companyName} · `}Inventario: {money(svc.salePrice)} · IVA {svc.taxRate || 0}% {svc.priceIncludesVat ? 'incluido' : 'no incluido'}</span>
            </button>)}
          </div>
        </div>
      </Modal>

      <Modal isOpen={!!excludedEditor} onClose={() => !savingExcluded && setExcludedEditor(false)} title={`Servicios sin comisión · ${excludedEditor?.name || ''}`}>
        <div className="space-y-3">
          <p className="text-sm text-slate-600">Los servicios marcados no generan comisión para este doctor, incluida la base por paciente y la de derivación. Si hay otros servicios permitidos en la cita, se calculan sus comisiones. Este ajuste también afecta los cálculos de períodos anteriores.</p>
          <p className="text-xs text-slate-500">Las comisiones porcentuales se calculan por servicio. Para Rosi Echeverria se aplica la excepción acordada: sus servicios con tarifa comisionan en las citas atendidas, salvo canjes y cortesías.</p>
          <input value={excludedSearch} onChange={(e) => setExcludedSearch(e.target.value)} placeholder="Buscar servicio" className="w-full border border-slate-200 rounded-xl px-3 py-2 text-sm" />
          <div className="max-h-96 overflow-y-auto divide-y divide-slate-100">
            {excludedServices.filter((s) => s.name.toLocaleLowerCase().includes(excludedSearch.toLocaleLowerCase())).map((service) => (
              <label key={service._id} className="flex items-center gap-3 py-2 text-sm text-slate-700 cursor-pointer">
                <input type="checkbox" checked={!!service.excluded} disabled={!!savingExcluded} onChange={() => toggleExcludedService(service)} className="accent-emerald-600" />
                <span>{service.name}{!service.active && ' (inactivo)'}</span>
              </label>
            ))}
          </div>
        </div>
      </Modal>

      <Modal
        isOpen={!!commissionEditor}
        onClose={() => !savingCommission && setCommissionEditor(null)}
        title={editorTitle}
        size="sm"
      >
        {commissionEditor && (
          <form onSubmit={saveCommission} className="space-y-4">
            <div className="rounded-xl bg-slate-50 border border-slate-200 px-3 py-2.5 text-sm">
              <div className="font-semibold text-slate-800">{commissionEditor.doctor.name}</div>
              <div className="text-slate-500">
                {commissionEditor.scope === 'patient' && 'Cada paciente atendido'}
                {commissionEditor.scope === 'service' && commissionEditor.service.name}
                {esRecomendar && `Por cada «${commissionEditor.service.name}» que vende`}
                {commissionEditor.scope === 'referral' && (commissionEditor.service
                  ? `Derivaciones a ${commissionEditor.service.name}`
                  : 'Cualquier derivación sin tarifa propia')}
              </div>
              {(editorClinics(commissionEditor) || []).length > 1 && (
                <div className="text-xs text-sky-700 mt-1">
                  Se aplicará en {editorClinics(commissionEditor).length} sucursales seleccionadas.
                </div>
              )}
            </div>

            {commissionEditor.commission?.mixed && (
              <p className="text-xs text-amber-700 bg-amber-50 border border-amber-200 rounded-lg px-3 py-2">
                Actualmente existen valores distintos por sucursal. Al guardar se unificarán con este valor.
              </p>
            )}

            {commissionEditor.scope === 'patient' && (
              <p className="text-xs text-violet-700 bg-violet-50 border border-violet-200 rounded-lg px-3 py-2">
                Esta comisión se paga una vez por cita atendida. Si la cita tiene un servicio con comisión propia, se paga la del servicio y esta base no se suma.
              </p>
            )}

            {commissionEditor.scope === 'referral' && (
              <p className="text-xs text-violet-700 bg-violet-50 border border-violet-200 rounded-lg px-3 py-2">
                El doctor gana esta comisión solo cuando el paciente <b>se realiza</b> la derivación (la cita derivada queda asistida o completada). Si el paciente no se la hace, no gana nada.
                {!commissionEditor.service && ' Un servicio derivado con tarifa propia usa la suya en vez de esta.'}
              </p>
            )}

            <label className="block text-sm text-slate-700">Forma de cálculo
              <select
                value={commissionForm.amountType}
                onChange={(e) => setCommissionForm({ ...commissionForm, amountType: e.target.value })}
                className="block w-full mt-1 border border-slate-200 rounded-xl px-3 py-2.5 bg-white"
              >
                <option value="fixed">{commissionEditor.scope === 'referral' ? 'Valor fijo por derivación realizada' : commissionEditor.scope === 'patient' ? 'Valor fijo por cita atendida' : esRecomendar ? 'Valor fijo por cada servicio vendido' : 'Valor fijo por servicio atendido'}</option>
                {(commissionEditor.scope !== 'patient' || commissionEditor.doctor.legacyCalculation) && <option value="percent">{esRecomendar ? 'Porcentaje del valor facturado' : commissionEditor.doctor.legacyCalculation ? 'Porcentaje según configuración actual' : 'Porcentaje del precio de inventario vigente al atender'}</option>}
              </select>
            </label>

            <label className="block text-sm text-slate-700">
              {commissionForm.amountType === 'percent' ? 'Porcentaje (%)' : 'Valor fijo ($)'}
              {commissionForm.timeBands.length > 0 && (
                <span className="text-xs text-slate-400"> — fuera de los horarios de abajo</span>
              )}
              <NumericInput
                value={commissionForm.value}
                onChange={(e) => setCommissionForm({ ...commissionForm, value: e.target.value })}
                min="0"
                max={commissionForm.amountType === 'percent' ? '100' : undefined}
                required
                placeholder={commissionForm.amountType === 'percent' ? 'Ej. 20' : 'Ej. 15.00'}
                className="block w-full mt-1 border border-slate-200 rounded-xl px-3 py-2.5"
              />
              {commissionForm.amountType === 'percent' && !esRecomendar && (
                <span className="block mt-1 text-xs text-slate-400">
                  {commissionEditor.doctor.legacyCalculation ? 'Conserva el cálculo actual de esta profesional hasta definir sus nuevas reglas.' : commissionForm.percentWithoutVat
                    ? 'Se calcula sobre el precio de inventario vigente al realizar el servicio, sin el IVA incluido.'
                    : 'Se calcula sobre el precio de inventario vigente al realizar el servicio, tal como está registrado.'}
                </span>
              )}
            </label>

            {/* PORCENTAJE SIN IVA: cobrado 115 (100 + 15% IVA) → el % va sobre 100. */}
            {usaPorcentaje(commissionForm) && (
              <label className="flex items-start gap-2 text-sm text-slate-700 cursor-pointer bg-slate-50 border border-slate-200 rounded-xl px-3 py-2.5">
                <input
                  type="checkbox"
                  checked={commissionForm.percentWithoutVat}
                  onChange={(e) => setCommissionForm({ ...commissionForm, percentWithoutVat: e.target.checked })}
                  className="mt-0.5 accent-emerald-600"
                />
                <span>
                  <b>Descontar el IVA</b> antes de calcular el porcentaje
                  <span className="block text-xs text-slate-500 mt-0.5">
                    {esRecomendar ? 'Si se facturó $115 con IVA del 15%, el porcentaje se calcula sobre $100.' : <>Si el precio de inventario es $115 e incluye IVA del 15%, la base es $100. Si está registrado sin IVA o su tasa es 0%, no se descuenta otra vez. Se usa la configuración vigente al realizar el servicio.</>}
                  </span>
                </span>
              </label>
            )}

            {/* TARIFA POR HORARIO: el mismo servicio paga distinto según la hora
                a la que empieza la cita (p. ej. mañana y tarde). */}
            {!esRecomendar && <div className="rounded-xl border border-slate-200 px-3 py-2.5 space-y-2">
              <div className="flex items-center justify-between gap-2">
                <span className="text-sm font-semibold text-slate-700">Valor según el horario</span>
                <button
                  type="button"
                  onClick={addBand}
                  className="text-xs text-emerald-700 hover:underline bg-transparent border-none cursor-pointer"
                >
                  + Agregar horario
                </button>
              </div>
              {commissionForm.timeBands.length === 0 ? (
                <p className="text-xs text-slate-400">
                  Opcional. Úsalo si el {T.persona} gana distinto en la mañana y en la tarde. Sin horarios, paga el mismo valor todo el día.
                </p>
              ) : (
                <>
                  {commissionForm.timeBands.map((b, i) => (
                    <div key={i} className="flex flex-wrap items-center gap-1.5 text-xs">
                      <span className="text-slate-500">De</span>
                      <input
                        type="time"
                        value={b.startTime}
                        onChange={(e) => setBand(i, { startTime: e.target.value })}
                        className="border border-slate-200 rounded-lg px-2 py-1.5"
                      />
                      <span className="text-slate-500">a</span>
                      <input
                        type="time"
                        value={b.endTime}
                        onChange={(e) => setBand(i, { endTime: e.target.value })}
                        className="border border-slate-200 rounded-lg px-2 py-1.5"
                      />
                      <select
                        value={b.amountType}
                        onChange={(e) => setBand(i, { amountType: e.target.value })}
                        className="border border-slate-200 rounded-lg px-1.5 py-1.5 bg-white"
                      >
                        <option value="fixed">$</option>
                        {(commissionEditor.scope !== 'patient' || commissionEditor.doctor.legacyCalculation) && <option value="percent">%</option>}
                      </select>
                      <NumericInput
                        value={b.value}
                        onChange={(e) => setBand(i, { value: e.target.value })}
                        min="0"
                        max={b.amountType === 'percent' ? '100' : undefined}
                        required
                        placeholder={b.amountType === 'percent' ? '%' : '$'}
                        className="w-20 border border-slate-200 rounded-lg px-2 py-1.5"
                      />
                      <button
                        type="button"
                        onClick={() => removeBand(i)}
                        title="Quitar horario"
                        className="text-slate-400 hover:text-red-600 bg-transparent border-none cursor-pointer text-sm leading-none"
                      >
                        ✕
                      </button>
                    </div>
                  ))}
                  <p className="text-[11px] text-slate-400">
                    Cuenta la hora de inicio de la cita: una cita de las 13:00 entra en «13:00 a 19:00», no en «07:00 a 13:00». Si no cae en ningún horario se paga el valor general.
                  </p>
                </>
              )}
            </div>}

            {/* GANA DESDE: atendido antes de esta hora, no gana comisión. */}
            {commissionEditor.scope !== 'referral' && !esRecomendar && (
              <div className="rounded-xl border border-slate-200 px-3 py-2.5 space-y-1.5">
                <div className="flex flex-wrap items-center gap-2 text-sm">
                  <span className="font-semibold text-slate-700">Gana desde las</span>
                  <input
                    type="time"
                    value={commissionForm.minStartTime}
                    onChange={(e) => setCommissionForm({ ...commissionForm, minStartTime: e.target.value })}
                    className="border border-slate-200 rounded-lg px-2 py-1.5 text-xs"
                  />
                  {commissionForm.minStartTime && (
                    <button
                      type="button"
                      onClick={() => setCommissionForm({ ...commissionForm, minStartTime: '' })}
                      className="text-xs text-slate-500 hover:text-slate-700 bg-transparent border-none cursor-pointer"
                    >
                      Quitar
                    </button>
                  )}
                </div>
                <p className="text-[11px] text-slate-400">
                  {commissionForm.minStartTime
                    ? `Si atiende a un paciente antes de las ${commissionForm.minStartTime}, no gana esta comisión. Cuenta la hora en que el ${T.persona} empezó a atender (si no consta, la hora de la cita).`
                    : 'Opcional. Sin hora, gana a cualquier hora del día.'}
                </p>
              </div>
            )}

            {commissionEditor.scope === 'service' && (
              <label className="flex items-start gap-2 text-sm text-slate-700 cursor-pointer bg-slate-50 border border-slate-200 rounded-xl px-3 py-2.5">
                <input
                  type="checkbox"
                  checked={commissionForm.firstTimeOnly}
                  onChange={(e) => setCommissionForm({ ...commissionForm, firstTimeOnly: e.target.checked })}
                  className="mt-0.5 accent-emerald-600"
                />
                <span>
                  <b>Solo la primera vez</b> que el paciente recibe este servicio
                  <span className="block text-xs text-slate-500 mt-0.5">
                    Si el paciente vuelve a hacérselo (con cualquier profesional o en cualquier sucursal), el {T.persona} ya no gana comisión por esa cita.
                  </span>
                </span>
              </label>
            )}

            {commissionEditor.scope === 'service' && area === 'doctor' && (
              <label className="block rounded-xl border border-slate-200 p-3 text-sm text-slate-700">
                <span className="font-medium">En citas antiguas, solo contar si este doctor no participa</span>
                <select
                  value={commissionForm.legacyAbsentDoctor}
                  onChange={(e) => setCommissionForm({ ...commissionForm, legacyAbsentDoctor: e.target.value })}
                  className="mt-2 block w-full rounded-xl border border-slate-200 px-3 py-2"
                >
                  <option value="">Sin condición de ausencia</option>
                  {legacyDoctors.filter((doctor) => String(doctor._id) !== String(commissionEditor.doctor.doctorId)).map((doctor) => (
                    <option key={doctor._id} value={doctor._id}>{doctor.name}</option>
                  ))}
                </select>
                <span className="mt-2 block text-xs text-slate-500">
                  Aplica a citas sin asignación de doctor por servicio. Si cada servicio ya tiene su doctor asignado, se respeta esa asignación.
                </span>
              </label>
            )}

            <div className="flex items-center justify-between gap-3 pt-1">
              <div>
                {commissionEditor.commission && (
                  <button
                    type="button"
                    onClick={() => removeCommission()}
                    disabled={savingCommission}
                    className="px-3 py-2 text-sm text-red-600 hover:bg-red-50 rounded-xl bg-transparent border-none cursor-pointer disabled:opacity-50"
                  >
                    Quitar comisión
                  </button>
                )}
              </div>
              <div className="flex gap-2">
                <button type="button" onClick={() => setCommissionEditor(null)} disabled={savingCommission} className="px-3 py-2 text-sm border border-slate-200 rounded-xl bg-white cursor-pointer disabled:opacity-50">
                  Cancelar
                </button>
                <button disabled={savingCommission} className="px-4 py-2 text-sm bg-emerald-600 text-white rounded-xl border-none cursor-pointer disabled:opacity-50">
                  {savingCommission ? 'Guardando...' : 'Guardar'}
                </button>
              </div>
            </div>
          </form>
        )}
      </Modal>

      <Modal
        isOpen={!!serviceToRemove}
        onClose={() => !savingCommission && setServiceToRemove(null)}
        title="Quitar servicio de las comisiones"
        size="sm"
      >
        {serviceToRemove && (
          <div className="space-y-4">
            <p className="text-sm text-slate-700">
              Se quitará la comisión {serviceToRemove.scope === 'referral' ? 'por derivar a ' : 'por atender '}
              <strong>{serviceToRemove.service.name}</strong> de <strong>{serviceToRemove.doctor.name}</strong>.
            </p>
            <p className="text-sm text-slate-600">
              Los cálculos pendientes se actualizarán. Las citas, el servicio del inventario y los pagos ya registrados se conservarán.
            </p>
            {serviceToRemove.scope === 'service' && serviceToRemove.doctor.patientCommission && (
              <p className="rounded-lg bg-amber-50 p-3 text-sm text-amber-800">
                Este profesional tiene una comisión por paciente atendido: esa comisión seguirá aplicándose cuando corresponda.
              </p>
            )}
            <div className="flex justify-end gap-2">
              <button type="button" onClick={() => setServiceToRemove(null)} disabled={savingCommission}
                className="rounded-lg border border-slate-200 bg-white px-3 py-2 text-sm disabled:opacity-50">
                Cancelar
              </button>
              <button type="button" onClick={() => removeCommission(serviceToRemove)} disabled={savingCommission}
                className="inline-flex items-center gap-2 rounded-lg bg-red-600 px-3 py-2 text-sm font-semibold text-white hover:bg-red-700 disabled:opacity-50">
                <HiOutlineTrash className="h-4 w-4" aria-hidden="true" />
                {savingCommission ? 'Quitando…' : 'Quitar comisión'}
              </button>
            </div>
          </div>
        )}
      </Modal>

      <Modal
        isOpen={rateEditor}
        onClose={() => !savingRate && setRateEditor(false)}
        title="Nueva tarifa por paciente nuevo"
        size="sm"
      >
        <form onSubmit={saveRate} className="space-y-4">
          <label className="block text-sm text-slate-700">
            Agente
            <select
              value={rateForm.user}
              onChange={(e) => setRateForm({ ...rateForm, user: e.target.value })}
              className="block w-full mt-1 border border-slate-200 rounded-xl px-3 py-2.5"
            >
              <option value="">Todos los agentes (tarifa general)</option>
              {agentesCC.map((u) => <option key={u._id} value={u._id}>{u.name}</option>)}
            </select>
          </label>
          <label className="block text-sm text-slate-700">
            Gana por cada paciente nuevo ($)
            <NumericInput
              value={rateForm.amount}
              onChange={(e) => setRateForm({ ...rateForm, amount: e.target.value })}
              required
              placeholder="Ej. 0.25"
              className="block w-full mt-1 border border-slate-200 rounded-xl px-3 py-2.5"
            />
          </label>
          <label className="block text-sm text-slate-700">
            Vigente desde
            <DateInput
              value={rateForm.validFrom}
              onChange={(e) => setRateForm({ ...rateForm, validFrom: e.target.value })}
              className="block w-full mt-1 border border-slate-200 rounded-xl px-3 py-2.5"
            />
          </label>
          <label className="block text-sm text-slate-700">
            Observación
            <input
              value={rateForm.note}
              onChange={(e) => setRateForm({ ...rateForm, note: e.target.value })}
              placeholder="Opcional"
              className="block w-full mt-1 border border-slate-200 rounded-xl px-3 py-2.5"
            />
          </label>
          <p className="text-xs text-slate-500 m-0">
            Rige para los pacientes que asistan desde esa fecha hasta que otra tarifa la reemplace.
            Lo ya ganado antes con otra tarifa no cambia.
          </p>
          <div className="flex justify-end gap-2 pt-1">
            <button type="button" onClick={() => setRateEditor(false)} disabled={savingRate} className="px-3 py-2 text-sm border border-slate-200 rounded-xl bg-white cursor-pointer disabled:opacity-50">
              Cancelar
            </button>
            <button disabled={savingRate} className="px-4 py-2 text-sm bg-emerald-600 text-white rounded-xl border-none cursor-pointer disabled:opacity-50">
              {savingRate ? 'Guardando...' : 'Guardar tarifa'}
            </button>
          </div>
        </form>
      </Modal>

      <Modal
        isOpen={!!adjustEditor}
        onClose={() => !savingAdjust && setAdjustEditor(null)}
        title="Ajuste de comisiones"
        size="sm"
      >
        {adjustEditor && (
          <form onSubmit={saveAdjust} className="space-y-4">
            <div className="rounded-xl bg-slate-50 border border-slate-200 px-3 py-2.5 text-sm">
              <div className="font-semibold text-slate-800">{adjustEditor.name}</div>
              <div className="text-slate-500">
                Período: {fmtDate(start)} — {fmtDate(end)}
              </div>
              <div className="text-xs text-emerald-700 mt-1">
                Comisión calculada por el sistema: {money(adjustEditor.commissionTotal)}
              </div>
            </div>

            <p className="text-xs text-amber-700 bg-amber-50 border border-amber-200 rounded-lg px-3 py-2">
              Este valor se suma al total de comisiones del {T.persona} en el período (también admite un valor negativo para descontar). Úsalo cuando una comisión no se contabilizó correctamente en el sistema.
            </p>

            <label className="block text-sm text-slate-700">
              Valor a sumar ($)
              <NumericInput
                value={adjustForm.amount}
                onChange={(e) => setAdjustForm({ ...adjustForm, amount: e.target.value })}
                required
                placeholder="Ej. 25.00 (usa - para descontar)"
                className="block w-full mt-1 border border-slate-200 rounded-xl px-3 py-2.5"
              />
            </label>

            <label className="block text-sm text-slate-700">
              Observación
              <textarea
                value={adjustForm.note}
                onChange={(e) => setAdjustForm({ ...adjustForm, note: e.target.value })}
                rows={3}
                placeholder="Motivo del ajuste (p. ej. comisión de la cita del 12/09 no registrada)"
                className="block w-full mt-1 border border-slate-200 rounded-xl px-3 py-2.5 resize-y"
              />
            </label>

            <div className="flex justify-end gap-2 pt-1">
              <button type="button" onClick={() => setAdjustEditor(null)} disabled={savingAdjust} className="px-3 py-2 text-sm border border-slate-200 rounded-xl bg-white cursor-pointer disabled:opacity-50">
                Cancelar
              </button>
              <button disabled={savingAdjust} className="px-4 py-2 text-sm bg-amber-600 text-white rounded-xl border-none cursor-pointer disabled:opacity-50">
                {savingAdjust ? 'Guardando...' : 'Agregar ajuste'}
              </button>
            </div>
          </form>
        )}
      </Modal>

      <Modal
        isOpen={!!payout}
        onClose={() => !savingPayout && setPayout(null)}
        title="Marcar comisiones como pagadas"
        size="sm"
      >
        {payout && (
          <form onSubmit={savePayout} className="space-y-4">
            <div className="rounded-xl bg-slate-50 border border-slate-200 px-3 py-2.5 text-sm">
              <div className="font-semibold text-slate-800">{payout.name}</div>
              {doctorRolesLabel(payout.doctor) && (
                <div className="text-xs text-slate-500">{doctorRolesLabel(payout.doctor)}</div>
              )}
            </div>
            <p className="text-xs text-teal-800 bg-teal-50 border border-teal-200 rounded-lg px-3 py-2">
              Elige el período que se le paga (p. ej. la primera quincena del mes). Sus comisiones de citas dentro de esas fechas quedan como <b>pagadas</b> y dejan de sumar en «Por pagar». Se puede deshacer desde su tarjeta.
            </p>
            <div className="flex flex-wrap gap-3">
              <label className="text-sm">Desde
                <DateInput value={payout.start} onChange={(e) => setPayout({ ...payout, start: e.target.value })} className="block mt-1 border border-slate-200 rounded-xl px-2 py-1.5 text-sm" />
              </label>
              <label className="text-sm">Hasta
                <DateInput value={payout.end} onChange={(e) => setPayout({ ...payout, end: e.target.value })} className="block mt-1 border border-slate-200 rounded-xl px-2 py-1.5 text-sm" />
              </label>
              <div className="text-xs text-slate-500 self-end pb-2">
                Sucursal: <b>{clinic === 'all' ? 'todas' : (clinics.find((c) => c._id === clinic)?.nombreComercial || clinics.find((c) => c._id === clinic)?.name || 'la elegida')}</b>
              </div>
            </div>

            {/* Lo del doctor EN EL PERÍODO DEL PAGO, recalculado al cambiar las fechas. */}
            <div className="grid grid-cols-3 gap-2">
              {loadingPreview ? (
                <div className="col-span-3 text-sm text-slate-400 px-1 py-2">Calculando lo pendiente del período...</div>
              ) : (
                <>
                  <Stat label="Ganado" tone="emerald" value={money(payoutPreview?.commissionTotalWithAdjustments)} />
                  <Stat label="Ya pagado" tone="teal" value={money(payoutPreview?.paidTotal)} />
                  <Stat label="A pagar ahora" tone="amber" value={money(payoutTotal)} />
                </>
              )}
            </div>
            {!loadingPreview && !(payoutTotal > 0) && (
              <p className="text-xs text-slate-500">No tiene comisiones pendientes en ese período.</p>
            )}

            <label className="block text-sm text-slate-700">
              Observación (opcional)
              <input
                value={payout.note}
                onChange={(e) => setPayout({ ...payout, note: e.target.value })}
                placeholder="Ej. transferencia del 16/09"
                className="block w-full mt-1 border border-slate-200 rounded-xl px-3 py-2.5"
              />
            </label>

            <div className="flex items-center justify-end gap-3 pt-1">
              <div className="flex gap-2">
                <button type="button" onClick={() => setPayout(null)} disabled={savingPayout} className="px-3 py-2 text-sm border border-slate-200 rounded-xl bg-white cursor-pointer disabled:opacity-50">
                  Cancelar
                </button>
                <button
                  disabled={savingPayout || loadingPreview || !(payoutTotal > 0)}
                  className="px-4 py-2 text-sm bg-teal-600 text-white rounded-xl border-none cursor-pointer disabled:opacity-50"
                >
                  {savingPayout ? 'Guardando...' : 'Marcar como pagado'}
                </button>
              </div>
            </div>
          </form>
        )}
      </Modal>
    </div>
  );
}
