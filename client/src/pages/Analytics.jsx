import { Fragment, useEffect, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import api from '../api/axios';
import toast from 'react-hot-toast';
import {
  HiOutlinePresentationChartLine,
  HiOutlineCog6Tooth,
  HiOutlinePlus,
  HiOutlineTrash,
  HiOutlinePencilSquare,
  HiOutlineMegaphone,
  HiOutlineChevronDown,
  HiOutlineChevronRight,
  HiOutlineArrowTopRightOnSquare,
  HiOutlineChatBubbleLeftRight,
  HiOutlineClock,
} from 'react-icons/hi2';
import DateInput from '../components/DateInput';
import DayStepper from '../components/DayStepper';
import Modal from '../components/Modal';
import ServiceItemPicker from '../components/ServiceItemPicker';
import { GraficoSerie, GraficoInversion, GraficoEstados, GraficoAnuncios } from '../components/AnaliticasGraficos';
import { fmtDate, fmtDateTime, todayEc } from '../utils/date';

/**
 * ANALÍTICAS DEL CRM POR PROGRAMA DE PUBLICIDAD (oct-2026).
 *
 * Reemplaza la página anterior del embudo. Dos pestañas, como Comisiones:
 *   · PROGRAMAS: se definen los programas (los escribe el usuario, no salen del
 *     inventario), lo que se gasta en publicidad al día, los anuncios que los
 *     promocionan —escogidos en bloque desde las automatizaciones— y los
 *     servicios del inventario que se agendan para ellos.
 *   · RESULTADOS: las citas desde chat o de toda la agenda por programa, cómo terminaron
 *     y cuánto dejaron. Las cuentas las hace el servidor (/ad-programs/analytics).
 */

const money = (v) => `$${Number(v || 0).toLocaleString('es-EC', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const pct = (v) => (v === null || v === undefined ? '—' : `${(v * 100).toFixed(0)}%`);
// Con un decimal: el peso de la publicidad suele ser chico (3,4 % no es 3 %).
const pct1 = (v) => (v === null || v === undefined ? '—' : `${(v * 100).toLocaleString('es-EC', { minimumFractionDigits: 1, maximumFractionDigits: 1 })}%`);
/** La tarifa que rige el día 'YYYY-MM-DD': la más reciente que ya empezó. */
const tarifaVigente = (tarifas, dia) => (tarifas || [])
  .filter((t) => t.desde <= dia)
  .reduce((ultima, t) => (!ultima || t.desde > ultima.desde ? t : ultima), null);
/** 'YYYY-MM' → «diciembre de 2026». */
const nombreMes = (ym) => {
  const [y, m] = ym.split('-').map(Number);
  return new Date(y, m - 1, 1).toLocaleDateString('es-EC', { month: 'long', year: 'numeric' });
};
/** Días que tiene el mes 'YYYY-MM'. */
const diasDelMes = (ym) => {
  const [y, m] = String(ym || '').split('-').map(Number);
  return y && m ? new Date(y, m, 0).getDate() : 30;
};
/**
 * Solo números, con UN separador decimal (la coma se toma como punto) y dos
 * decimales. Es un campo de texto a propósito: el `type="number"` deja escribir
 * «e», signos y cambia el valor con la rueda del ratón.
 */
const soloMonto = (texto) => {
  const limpio = String(texto || '').replace(',', '.').replace(/[^\d.]/g, '');
  const [entero, ...resto] = limpio.split('.');
  return resto.length ? `${entero}.${resto.join('').slice(0, 2)}` : entero;
};
const ESTADO = {
  efectivas: { label: 'Efectiva', cls: 'bg-emerald-50 text-emerald-700 border-emerald-200' },
  canceladas: { label: 'Cancelada', cls: 'bg-rose-50 text-rose-700 border-rose-200' },
  noAsistio: { label: 'No asistió', cls: 'bg-amber-50 text-amber-800 border-amber-200' },
  pendientes: { label: 'Pendiente', cls: 'bg-slate-50 text-slate-600 border-slate-200' },
};

export default function Analytics() {
  const [tab, setTab] = useState('resultados');
  const [programas, setProgramas] = useState([]);
  const [cargandoProgramas, setCargandoProgramas] = useState(true);

  const cargarProgramas = async () => {
    setCargandoProgramas(true);
    try {
      const { data } = await api.get('/ad-programs');
      setProgramas(data || []);
      return data || [];
    } catch (err) {
      toast.error(err.response?.data?.message || 'No se pudieron cargar los programas');
      return [];
    } finally {
      setCargandoProgramas(false);
    }
  };

  useEffect(() => {
    cargarProgramas();
  }, []);

  const botonTab = (id, Icon, label) => (
    <button
      type="button"
      onClick={() => setTab(id)}
      className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-sm cursor-pointer border-none ${
        tab === id ? 'bg-white text-emerald-700 font-semibold shadow-sm' : 'text-slate-500 hover:text-slate-700'
      }`}
    >
      <Icon className="w-4 h-4" /> {label}
    </button>
  );

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0">
          <h1 className="text-xl sm:text-2xl font-bold text-slate-800 tracking-tight flex items-center gap-2">
            <HiOutlinePresentationChartLine className="text-emerald-600 shrink-0" /> Analíticas
          </h1>
          <p className="text-sm text-slate-500">
            Publicidad por programa y resultados de citas desde chat o de toda la agenda.
          </p>
        </div>
        <div className="flex gap-1 bg-slate-100 rounded-xl p-1">
          {botonTab('resultados', HiOutlinePresentationChartLine, 'Resultados')}
          {botonTab('programas', HiOutlineCog6Tooth, 'Programas')}
        </div>
      </div>

      {tab === 'programas' ? (
        <PestanaProgramas programas={programas} cargando={cargandoProgramas} onCambio={cargarProgramas} />
      ) : (
        <PestanaResultados programas={programas} onCambio={cargarProgramas} irAProgramas={() => setTab('programas')} />
      )}
    </div>
  );
}

// ─── Pestaña PROGRAMAS ──────────────────────────────────────────────────────

function PestanaProgramas({ programas, cargando, onCambio }) {
  const [editando, setEditando] = useState(null); // programa | {} (nuevo) | null
  const [historialDe, setHistorialDe] = useState(null); // programa cuyo historial se ve
  const hoy = todayEc();

  const eliminar = async (p) => {
    if (!confirm(`¿Eliminar el programa «${p.name}»? Sus citas dejarán de contarse para él.`)) return;
    try {
      await api.delete(`/ad-programs/${p._id}`);
      toast.success('Programa eliminado');
      onCambio();
    } catch (err) {
      toast.error(err.response?.data?.message || 'No se pudo eliminar');
    }
  };

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-sm text-slate-500 m-0">
          Cada programa reúne su <b>gasto en publicidad</b>, sus <b>anuncios</b> y sus <b>servicios</b>.
        </p>
        <button
          type="button"
          onClick={() => setEditando({})}
          className="inline-flex items-center gap-1.5 px-4 py-2 bg-emerald-600 text-white rounded-xl text-sm font-medium border-none cursor-pointer hover:bg-emerald-700"
        >
          <HiOutlinePlus className="w-4 h-4" /> Nuevo programa
        </button>
      </div>

      {cargando && <p className="text-sm text-slate-400">Cargando…</p>}
      {!cargando && !programas.length && (
        <div className="bg-white border border-dashed border-slate-300 rounded-xl p-6 text-center text-sm text-slate-500">
          Todavía no hay programas. Crea el primero: escribe su nombre, cuánto gastas en publicidad,
          escoge sus anuncios desde las automatizaciones y añade sus servicios.
        </div>
      )}

      <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
        {programas.map((p) => {
          const vigente = tarifaVigente(p.tarifas, hoy);
          const anterior = vigente && [...p.tarifas].reverse().find((t) => t.desde < vigente.desde);
          return (
            <div key={p._id} className="bg-white border border-slate-200 rounded-xl p-4 flex flex-col gap-2">
              <div className="flex items-start justify-between gap-2">
                <h3 className="m-0 text-base font-semibold text-slate-800 break-words">{p.name}</h3>
                <div className="flex gap-1 shrink-0">
                  <button type="button" title="Editar" onClick={() => setEditando(p)}
                    className="p-1.5 rounded-lg text-slate-500 hover:text-emerald-700 hover:bg-emerald-50 bg-transparent border-none cursor-pointer">
                    <HiOutlinePencilSquare className="w-4 h-4" />
                  </button>
                  <button type="button" title="Eliminar" onClick={() => eliminar(p)}
                    className="p-1.5 rounded-lg text-slate-500 hover:text-rose-600 hover:bg-rose-50 bg-transparent border-none cursor-pointer">
                    <HiOutlineTrash className="w-4 h-4" />
                  </button>
                </div>
              </div>
              <div className="text-sm text-slate-600">
                {vigente ? (
                  <>Gasto actual: <b className="text-slate-800">{money(vigente.montoDiario)} por día</b> <span className="text-xs text-slate-400">desde {fmtDate(vigente.desde)}</span></>
                ) : 'Sin gasto vigente'}
                {anterior && (
                  <div className="text-xs text-slate-500 mt-0.5">
                    Antes: {money(anterior.montoDiario)} por día, desde {fmtDate(anterior.desde)}
                  </div>
                )}
                {(p.historial || []).length > 0 && (
                  <button type="button" onClick={() => setHistorialDe(p)}
                    className="mt-1 inline-flex items-center gap-1 text-xs text-emerald-700 hover:underline bg-transparent border-none p-0 cursor-pointer">
                    <HiOutlineClock className="w-3.5 h-3.5" /> Ver historial de gasto
                  </button>
                )}
              </div>
              <div className="flex flex-wrap gap-1.5 text-[11px]">
                <span className="px-2 py-0.5 rounded-full bg-indigo-50 text-indigo-700 border border-indigo-100">
                  {(p.anuncios || []).length} anuncio(s)
                </span>
                <span className="px-2 py-0.5 rounded-full bg-sky-50 text-sky-700 border border-sky-100">
                  {(p.servicios || []).length} servicio(s)
                </span>
                {(p.servicios || []).some((s) => s.generaIngresos === false) && (
                  <span className="px-2 py-0.5 rounded-full bg-amber-50 text-amber-800 border border-amber-200">
                    {(p.servicios || []).filter((s) => s.generaIngresos === false).length} sin ingresos
                  </span>
                )}
              </div>
              {(p.servicios || []).length > 0 && (
                <p className="m-0 text-xs text-slate-500 break-words">
                  {(p.servicios || []).map((s) => s.name).join(' · ')}
                </p>
              )}
            </div>
          );
        })}
      </div>

      {historialDe && <HistorialGasto programa={historialDe} onClose={() => setHistorialDe(null)} />}
      {editando && (
        <EditorPrograma
          programa={editando}
          otros={programas.filter((p) => String(p._id) !== String(editando._id || ''))}
          onClose={() => setEditando(null)}
          onGuardado={() => { setEditando(null); onCambio(); }}
        />
      )}
    </div>
  );
}

/**
 * EL HISTORIAL DEL GASTO DE UN PROGRAMA, mes por mes: cada valor diario que rigió, en qué
 * días, cuánto cambió frente al anterior y cuánto sumó. Lo calcula el servidor.
 */
function HistorialGasto({ programa, onClose }) {
  const hoy = todayEc();
  const cambio = (t) => {
    if (t.antes === null) return <span className="text-slate-400">—</span>;
    const dif = t.montoDiario - t.antes;
    if (Math.abs(dif) < 0.005) return <span className="text-slate-400">Sin cambio</span>;
    return <>{money(t.antes)} → <b className="text-slate-800">{money(t.montoDiario)}</b> <span className="text-slate-500">({dif > 0 ? '+' : '−'}{money(Math.abs(dif))})</span></>;
  };
  return (
    <Modal isOpen onClose={onClose} title={`Historial de gasto: ${programa.name}`} size="lg">
      <div className="space-y-4">
        <p className="m-0 mb-3 text-xs text-slate-500">
          Lo que se gastó en publicidad cada mes, con cada valor diario que se usó. Son los valores escritos, sin impuestos.
        </p>
        {programa.historial.map((h) => (
          <section key={h.mes} className="border border-slate-200 rounded-xl overflow-hidden">
            <div className="flex flex-wrap items-baseline justify-between gap-2 px-3 py-2 bg-slate-50">
              <h4 className="m-0 text-sm font-semibold text-slate-700 first-letter:uppercase">{nombreMes(h.mes)}</h4>
              <span className="text-sm text-slate-600">
                {h.mes === hoy.slice(0, 7) && <span className="text-xs text-slate-500">hasta hoy {money(h.hastaHoy)} · </span>}
                {h.mes >= hoy.slice(0, 7) ? 'mes completo ' : ''}<b className="text-slate-800">{money(h.total)}</b>
              </span>
            </div>
            <div className="overflow-x-auto">
              <table className="w-full text-xs">
                <thead className="text-slate-500"><tr>
                  <th className="px-3 py-1.5 text-left">Días</th>
                  <th className="px-3 py-1.5 text-right">Por día</th>
                  <th className="px-3 py-1.5 text-left">Cambio</th>
                  <th className="px-3 py-1.5 text-right">N.º de días</th>
                  <th className="px-3 py-1.5 text-right">Subtotal</th>
                </tr></thead>
                <tbody>
                  {h.tramos.map((t) => (
                    <tr key={t.desde} className="border-t border-slate-100">
                      <td className="px-3 py-1.5 whitespace-nowrap">{fmtDate(t.desde)} al {fmtDate(t.hasta)}</td>
                      <td className="px-3 py-1.5 text-right">{money(t.montoDiario)}</td>
                      <td className="px-3 py-1.5 whitespace-nowrap">{cambio(t)}</td>
                      <td className="px-3 py-1.5 text-right">{t.dias}</td>
                      <td className="px-3 py-1.5 text-right font-semibold text-slate-800">{money(t.subtotal)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>
        ))}
      </div>
    </Modal>
  );
}

function EditorPrograma({ programa, otros, onClose, onGuardado }) {
  const hoy = todayEc();
  const [name, setName] = useState(programa.name || '');
  const [tarifas, setTarifas] = useState(() => [...(programa.tarifas || [])].sort((a, b) => b.desde.localeCompare(a.desde)));
  const [anuncios, setAnuncios] = useState((programa.anuncios || []).map((a) => ({ ...a })));
  const [servicios, setServicios] = useState((programa.servicios || []).map((s) => ({ ...s })));
  const [fuentes, setFuentes] = useState(null);
  const [idManual, setIdManual] = useState('');
  const [guardando, setGuardando] = useState(false);
  const [nuevaDesde, setNuevaDesde] = useState(hoy);
  const [nuevoMonto, setNuevoMonto] = useState('');
  // El gasto se puede escribir POR DÍA o del MES; se guarda siempre por día.
  const [modoGasto, setModoGasto] = useState('dia');

  useEffect(() => {
    api.get('/ad-programs/ad-sources')
      .then(({ data }) => setFuentes(data || []))
      .catch(() => setFuentes([]));
  }, []);

  /** Anuncio → programa que ya lo tiene (no puede estar en dos). */
  const deOtro = useMemo(() => {
    const m = new Map();
    otros.forEach((p) => (p.anuncios || []).forEach((a) => m.set(a.adId, p.name)));
    return m;
  }, [otros]);
  const mios = new Set(anuncios.map((a) => a.adId));

  const anadirIds = (ids, wf = null) => {
    const libres = ids.filter((id) => id && !mios.has(id) && !deOtro.has(id));
    const ocupados = ids.filter((id) => deOtro.has(id));
    if (ocupados.length) {
      toast(`${ocupados.length} anuncio(s) ya son de otro programa y no se añadieron.`, { icon: '⚠️' });
    }
    if (!libres.length) return;
    setAnuncios((prev) => [
      ...prev,
      ...libres.map((adId) => ({ adId, workflow: wf?._id || null, workflowName: wf?.name || '' })),
    ]);
  };

  /** La tarifa escrita, ya convertida a gasto por día (null si no hay una válida). */
  const tarifaEscrita = () => {
    if (!nuevoMonto || !nuevaDesde) return null;
    const valor = Number(nuevoMonto);
    if (!Number.isFinite(valor) || valor < 0) return null;
    const montoDiario = modoGasto === 'mes' ? valor / diasDelMes(nuevaDesde.slice(0, 7)) : valor;
    return { desde: nuevaDesde, montoDiario, nota: '' };
  };
  // Una tarifa por fecha: si ya estaba, se reemplaza.
  const conTarifa = (lista, t) =>
    [...lista.filter((x) => x.desde !== t.desde), t].sort((a, b) => b.desde.localeCompare(a.desde));

  /**
   * Reemplazar o quitar un valor que ya rigió lo borra del historial y cambia lo gastado en
   * esos días: se avisa, porque casi siempre lo que se quiere es añadir otro con su fecha.
   */
  const confirmaPerder = (previa, accion) => !previa || previa.desde > hoy || confirm(
    `${accion} ${money(previa.montoDiario)} por día desde ${fmtDate(previa.desde)}: ese valor desaparecerá del historial y se recalculará lo gastado en esos días. `
    + 'Si el gasto cambió después, cancela y añade el nuevo valor con la fecha en que empezó.\n\n¿Continuar?'
  );
  const confirmaReemplazo = (t) => confirmaPerder(
    tarifas.find((x) => x.desde === t.desde && Math.abs(x.montoDiario - t.montoDiario) >= 0.005), 'Vas a reemplazar',
  );
  const quitarTarifa = (t) => {
    if (confirmaPerder(t, 'Vas a quitar')) setTarifas((prev) => prev.filter((x) => x.desde !== t.desde));
  };

  const anadirTarifa = () => {
    const t = tarifaEscrita();
    if (!t) return toast.error('Escribe la fecha y el monto del gasto.');
    if (!confirmaReemplazo(t)) return undefined;
    setTarifas((prev) => conTarifa(prev, t));
    setNuevoMonto('');
  };
  const vigente = tarifaVigente(tarifas, hoy);

  const guardar = async () => {
    if (!name.trim()) return toast.error('Escribe el nombre del programa.');
    /**
     * EL MONTO ESCRITO Y SIN «AÑADIR» TAMBIÉN SE GUARDA (oct-2026): se escribía
     * el gasto, se pulsaba Guardar y el programa quedaba con $0 — el monto solo
     * entraba con el botón «Añadir», y nada lo decía.
     */
    const pendiente = tarifaEscrita();
    if (pendiente && !confirmaReemplazo(pendiente)) return undefined;
    const tarifasFinales = pendiente ? conTarifa(tarifas, pendiente) : tarifas;
    setGuardando(true);
    try {
      const body = { name: name.trim(), tarifas: tarifasFinales, anuncios, servicios };
      if (programa._id) await api.put(`/ad-programs/${programa._id}`, body);
      else await api.post('/ad-programs', body);
      toast.success('Programa guardado');
      onGuardado();
    } catch (err) {
      toast.error(err.response?.data?.message || 'No se pudo guardar');
    } finally {
      setGuardando(false);
    }
  };

  const input ='w-full border border-slate-200 rounded-xl px-3 py-2 text-sm';

  return (
    <Modal isOpen onClose={onClose} title={programa._id ? 'Editar programa' : 'Nuevo programa'} size="lg">
      <div className="space-y-5">
        <label className="block">
          <span className="text-xs font-medium text-slate-600">Nombre del programa</span>
          <input value={name} onChange={(e) => setName(e.target.value)} placeholder="Detox, Mujer Sana 360…" className={`mt-1 ${input}`} />
        </label>

        {/* GASTO EN PUBLICIDAD: TARIFA DIARIA DESDE UNA FECHA */}
        <section>
          <h4 className="m-0 mb-1 text-sm font-semibold text-slate-700">Gasto en publicidad</h4>
          <p className="m-0 mb-2 text-[11px] text-slate-500">
            Escribe cuánto se gasta y desde qué fecha: ese valor sigue contando todos los días y todos los meses,
            sin volver a cargarlo. Si cambia, añade el nuevo valor con la fecha desde la que rige; los días
            anteriores conservan el suyo. Para pausar la publicidad, registra $0.
            Escríbelo sin impuestos: en Resultados se suman aparte.
          </p>
          <div className="flex gap-1 bg-slate-100 rounded-lg p-0.5 w-fit mb-2">
            {[['dia', 'Gasto por día'], ['mes', 'Gasto del mes']].map(([id, label]) => (
              <button
                key={id}
                type="button"
                onClick={() => setModoGasto(id)}
                className={`px-2.5 py-1 rounded-md text-xs border-none cursor-pointer ${
                  modoGasto === id ? 'bg-white text-emerald-700 font-semibold shadow-sm' : 'bg-transparent text-slate-500'
                }`}
              >
                {label}
              </button>
            ))}
          </div>
          <div className="flex flex-wrap items-end gap-2">
            <label className="text-xs text-slate-500">Desde
              <DateInput value={nuevaDesde} onChange={(e) => setNuevaDesde(e.target.value)} className="block mt-1 border border-slate-200 rounded-xl px-2 py-2 text-sm" />
            </label>
            <div className="relative">
              <span className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-400 text-sm">$</span>
              <input
                type="text" inputMode="decimal" value={nuevoMonto}
                onChange={(e) => setNuevoMonto(soloMonto(e.target.value))}
                onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); anadirTarifa(); } }}
                placeholder={modoGasto === 'dia' ? '0.00 por día' : '0.00 del mes'}
                className="w-36 border border-slate-200 rounded-xl pl-6 pr-2 py-2 text-sm"
              />
            </div>
            {modoGasto === 'mes' && tarifaEscrita() && (
              <span className="text-[11px] text-slate-500 pb-2.5">
                = {money(tarifaEscrita().montoDiario)} por día ({diasDelMes(nuevaDesde.slice(0, 7))} días)
              </span>
            )}
            <button type="button" onClick={anadirTarifa}
              className="px-3 py-2 rounded-xl border border-emerald-200 bg-emerald-50 text-emerald-800 text-sm font-medium cursor-pointer">
              Añadir
            </button>
          </div>
          {tarifas.length > 0 && (
            <ul className="mt-2 divide-y divide-slate-100 border border-slate-200 rounded-xl overflow-hidden">
              {tarifas.map((t) => (
                <li key={t.desde} className="flex items-center justify-between gap-2 px-3 py-1.5 text-sm bg-white">
                  <span className="text-slate-700">
                    Desde {fmtDate(t.desde)}
                    {t.desde === vigente?.desde && <span className="ml-2 px-2 py-0.5 rounded-full text-[10px] bg-emerald-50 text-emerald-700 border border-emerald-200">Vigente</span>}
                    {t.desde > hoy && <span className="ml-2 px-2 py-0.5 rounded-full text-[10px] bg-sky-50 text-sky-700 border border-sky-200">Programado</span>}
                  </span>
                  <span className="flex items-center gap-2">
                    <b className="text-slate-800">{money(t.montoDiario)} por día</b>
                    <button type="button" title="Quitar" onClick={() => quitarTarifa(t)}
                      className="p-1 text-slate-400 hover:text-rose-600 bg-transparent border-none cursor-pointer">
                      <HiOutlineTrash className="w-4 h-4" />
                    </button>
                  </span>
                </li>
              ))}
            </ul>
          )}
        </section>

        {/* ANUNCIOS, ESCOGIDOS DESDE LAS AUTOMATIZACIONES */}
        <section>
          <h4 className="m-0 mb-1 text-sm font-semibold text-slate-700">Anuncios del programa</h4>
          <p className="m-0 mb-2 text-[11px] text-slate-500">
            Son los ids que pusiste en el disparador «Anuncio» de cada automatización. Marca una automatización
            para añadir todos sus anuncios, ábrela para escoger uno por uno, y desmárcala para quitarlos. Solo
            salen los anuncios que no están en otro programa. También puedes escribir un id suelto.
          </p>
          {fuentes === null ? (
            <p className="text-xs text-slate-400">Cargando automatizaciones…</p>
          ) : !fuentes.length ? (
            <p className="text-xs text-slate-400">Ninguna automatización tiene ids de anuncio.</p>
          ) : (
            <SelectorAnuncios
              fuentes={fuentes}
              deOtro={deOtro}
              mios={mios}
              onMarcar={(ids, wf) => anadirIds(ids, wf)}
              onDesmarcar={(ids) => setAnuncios((prev) => prev.filter((a) => !ids.includes(a.adId)))}
            />
          )}
          <div className="flex gap-2 mt-2">
            <input
              value={idManual}
              onChange={(e) => setIdManual(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') { e.preventDefault(); anadirIds(idManual.split(',').map((s) => s.trim())); setIdManual(''); }
              }}
              placeholder="Id de anuncio (o varios separados por coma)"
              className={input}
            />
            <button type="button" onClick={() => { anadirIds(idManual.split(',').map((s) => s.trim())); setIdManual(''); }}
              className="shrink-0 px-3 py-2 rounded-xl border border-slate-200 bg-white text-sm cursor-pointer">
              Añadir
            </button>
          </div>
          {anuncios.length > 0 && (
            <div className="flex flex-wrap gap-1.5 mt-2">
              {anuncios.map((a) => (
                <span key={a.adId} title={a.workflowName ? `De «${a.workflowName}»` : 'Escrito a mano'}
                  className="inline-flex items-center gap-1 pl-2.5 pr-1 py-0.5 rounded-full bg-indigo-50 border border-indigo-100 text-indigo-800 text-xs">
                  <HiOutlineMegaphone className="w-3 h-3" /> {a.adId}
                  <button type="button" onClick={() => setAnuncios((prev) => prev.filter((x) => x.adId !== a.adId))}
                    className="p-0.5 leading-none text-indigo-600 hover:text-rose-600 bg-transparent border-none cursor-pointer">×</button>
                </span>
              ))}
            </div>
          )}
        </section>

        {/* SERVICIOS DEL INVENTARIO */}
        <section>
          <h4 className="m-0 mb-1 text-sm font-semibold text-slate-700">Servicios del programa</h4>
          <p className="m-0 mb-2 text-[11px] text-slate-500">
            Los servicios del inventario que se agendan para este programa. Desmarca «Genera ingresos» en los que
            no se cobran (una valoración gratuita, por ejemplo): la cita se cuenta, pero su valor no suma.
          </p>
          <ServiceItemPicker
            value={null}
            onChange={(s) => {
              if (!s) return;
              if (servicios.some((x) => String(x.serviceItem) === String(s._id))) return;
              setServicios((prev) => [...prev, { serviceItem: s._id, name: s.name, generaIngresos: true }]);
            }}
            placeholder="+ Añadir un servicio del inventario…"
          />
          {servicios.length > 0 && (
            <ul className="mt-2 divide-y divide-slate-100 border border-slate-200 rounded-xl overflow-hidden">
              {servicios.map((s) => (
                <li key={String(s.serviceItem)} className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-sm bg-white">
                  <span className="text-slate-800 break-words min-w-0">{s.name}</span>
                  <span className="flex items-center gap-3">
                    <label className="flex items-center gap-1.5 text-xs text-slate-600 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={s.generaIngresos !== false}
                        onChange={(e) => setServicios((prev) => prev.map((x) => (
                          String(x.serviceItem) === String(s.serviceItem) ? { ...x, generaIngresos: e.target.checked } : x
                        )))}
                        className="accent-emerald-600"
                      />
                      Genera ingresos
                    </label>
                    <button type="button" title="Quitar" onClick={() => setServicios((prev) => prev.filter((x) => String(x.serviceItem) !== String(s.serviceItem)))}
                      className="p-1 text-slate-400 hover:text-rose-600 bg-transparent border-none cursor-pointer">
                      <HiOutlineTrash className="w-4 h-4" />
                    </button>
                  </span>
                </li>
              ))}
            </ul>
          )}
        </section>

        <div className="flex justify-end gap-2 pt-1">
          <button type="button" onClick={onClose} className="px-4 py-2 rounded-lg border border-slate-200 bg-white text-sm cursor-pointer">Cancelar</button>
          <button type="button" onClick={guardar} disabled={guardando}
            className="px-5 py-2 rounded-lg bg-emerald-600 hover:bg-emerald-700 text-white text-sm font-medium border-none cursor-pointer disabled:opacity-50">
            {guardando ? 'Guardando…' : 'Guardar'}
          </button>
        </div>
      </div>
    </Modal>
  );
}

/** Casilla con estado «a medias» (algunos anuncios de la automatización, no todos). */
function Casilla({ checked, indeterminate = false, onChange, title }) {
  const ref = useRef(null);
  useEffect(() => { if (ref.current) ref.current.indeterminate = indeterminate; }, [indeterminate]);
  return (
    <input ref={ref} type="checkbox" checked={checked} onChange={onChange} title={title}
      className="accent-indigo-600 w-4 h-4 cursor-pointer shrink-0" />
  );
}

/**
 * LOS ANUNCIOS DE LAS AUTOMATIZACIONES, PARA MARCAR Y DESMARCAR (oct-2026).
 *
 * Antes el botón «Añadir» quedaba en «Ya añadidos» y no había forma de quitar
 * la selección. Ahora cada automatización es una casilla (marca o desmarca
 * todos sus anuncios) y se puede abrir para escoger anuncio por anuncio.
 * Solo salen los anuncios LIBRES: los que ya son de otro programa no se
 * ofrecen, y la automatización que solo tiene de esos tampoco aparece.
 */
function SelectorAnuncios({ fuentes, deOtro, mios, onMarcar, onDesmarcar }) {
  const [abiertas, setAbiertas] = useState(() => new Set());
  const [buscar, setBuscar] = useState('');
  const texto = buscar.trim().toLowerCase();
  const visibles = fuentes
    .map((f) => ({ ...f, libres: f.adIds.filter((id) => !deOtro.has(id)) }))
    .filter((f) => f.libres.length)
    .filter((f) => !texto
      || f.name.toLowerCase().includes(texto)
      || f.libres.some((id) => id.includes(texto) || String(f.titulares?.[id] || '').toLowerCase().includes(texto)));
  const ocultas = fuentes.filter((f) => f.adIds.every((id) => deOtro.has(id))).length;
  const alternarAbierta = (id) => setAbiertas((prev) => {
    const s = new Set(prev);
    if (s.has(id)) s.delete(id); else s.add(id);
    return s;
  });

  return (
    <div className="space-y-1.5">
      {fuentes.length > 6 && (
        <input value={buscar} onChange={(e) => setBuscar(e.target.value)} placeholder="Buscar automatización, anuncio o titular…"
          className="w-full border border-slate-200 rounded-lg px-3 py-1.5 text-xs" />
      )}
      <div className="grid gap-1.5 max-h-64 overflow-y-auto pr-1">
        {!visibles.length && (
          <p className="m-0 text-xs text-slate-400 px-1">
            {texto ? 'Nada coincide con la búsqueda.' : 'Todos los anuncios de las automatizaciones ya están en otros programas.'}
          </p>
        )}
        {visibles.map((f) => {
          const marcados = f.libres.filter((id) => mios.has(id));
          const todos = marcados.length === f.libres.length;
          const abierta = abiertas.has(f._id) || (!!texto && f.libres.length > 1);
          return (
            <div key={f._id} className="border border-slate-200 rounded-lg bg-white">
              <div className="flex items-center gap-2.5 px-3 py-2">
                <Casilla
                  checked={todos}
                  indeterminate={!todos && marcados.length > 0}
                  title={todos ? 'Quitar todos sus anuncios' : 'Añadir todos sus anuncios'}
                  onChange={() => (todos ? onDesmarcar(f.libres) : onMarcar(f.libres.filter((id) => !mios.has(id)), f))}
                />
                <button type="button" onClick={() => alternarAbierta(f._id)}
                  className="flex-1 min-w-0 text-left bg-transparent border-none cursor-pointer p-0">
                  <div className="text-sm font-medium text-slate-800 break-words">
                    {f.name}{!f.active && <span className="ml-1 text-[10px] text-slate-400">(inactiva)</span>}
                  </div>
                  <div className="text-[11px] text-slate-500">
                    {marcados.length ? `${marcados.length} de ${f.libres.length} anuncio(s) en este programa` : `${f.libres.length} anuncio(s)`}
                  </div>
                </button>
                <button type="button" onClick={() => alternarAbierta(f._id)} title={abierta ? 'Cerrar' : 'Escoger anuncio por anuncio'}
                  className="p-1 text-slate-400 hover:text-slate-700 bg-transparent border-none cursor-pointer shrink-0">
                  <HiOutlineChevronDown className={`w-4 h-4 transition-transform ${abierta ? 'rotate-180' : ''}`} />
                </button>
              </div>
              {abierta && (
                <ul className="m-0 px-3 pb-2 pt-0 list-none space-y-1 border-t border-slate-100">
                  {f.libres.map((id) => (
                    <li key={id} className="pt-1">
                      <label className="flex items-start gap-2.5 cursor-pointer">
                        <Casilla checked={mios.has(id)} onChange={() => (mios.has(id) ? onDesmarcar([id]) : onMarcar([id], f))} />
                        <span className="min-w-0">
                          <span className="font-mono text-xs text-slate-700 break-all">{id}</span>
                          {f.titulares?.[id] && <span className="block text-[11px] text-slate-500 break-words">«{f.titulares[id]}»</span>}
                        </span>
                      </label>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          );
        })}
      </div>
      {ocultas > 0 && (
        <p className="m-0 text-[11px] text-slate-400">
          {ocultas} automatización(es) no se muestran: todos sus anuncios ya están en otros programas.
        </p>
      )}
    </div>
  );
}

// ─── Pestaña RESULTADOS ─────────────────────────────────────────────────────

function PestanaResultados({ programas, onCambio, irAProgramas }) {
  const hoy = todayEc();
  const [desde, setDesde] = useState(`${hoy.slice(0, 7)}-01`);
  const [hasta, setHasta] = useState(hoy);
  const [por, setPor] = useState('creacion');
  const [origen, setOrigen] = useState('chat');
  // '' = todos los programas; un id = la vista completa de ese programa.
  const [programaId, setProgramaId] = useState('');
  // El resultado recuerda de qué consulta es: mientras no llegue el de la
  // consulta actual, se está calculando.
  const [resultado, setResultado] = useState({ clave: '', data: null });
  const [abierto, setAbierto] = useState(null);
  const [recarga, setRecarga] = useState(0);
  const clave = `${desde}|${hasta}|${por}|${origen}|${recarga}`;
  const cargando = !!desde && !!hasta && resultado.clave !== clave;
  const data = resultado.clave === clave ? resultado.data : null;

  useEffect(() => {
    if (!desde || !hasta) return undefined;
    let vivo = true;
    const miClave = `${desde}|${hasta}|${por}|${origen}|${recarga}`;
    api.get('/ad-programs/analytics', { params: { from: desde, to: hasta, por, origen } })
      .then(({ data: d }) => { if (vivo) setResultado({ clave: miClave, data: d }); })
      .catch((err) => {
        if (!vivo) return;
        toast.error(err.response?.data?.message || 'No se pudieron calcular las analíticas');
        setResultado({ clave: miClave, data: null });
      });
    return () => { vivo = false; };
  }, [desde, hasta, por, origen, recarga]);

  const filas = useMemo(() => data?.programas || [], [data]);
  const elegido = programaId ? filas.find((p) => String(p._id) === programaId) : null;
  const totalProgramas = useMemo(() => filas.reduce((t, p) => ({
    gasto: t.gasto + p.gasto,
    impuestos: t.impuestos + p.impuestos,
    gastoTotal: t.gastoTotal + p.gastoTotal,
    chats: t.chats + (p.chats || 0),
    citas: t.citas + p.citas,
    efectivas: t.efectivas + p.efectivas,
    ingresos: t.ingresos + p.ingresos,
  }), { gasto: 0, impuestos: 0, gastoTotal: 0, chats: 0, citas: 0, efectivas: 0, ingresos: 0 }), [filas]);
  const total = origen === 'todas' && data?.totales ? { ...totalProgramas, ...data.totales } : totalProgramas;
  const filasEstado = origen === 'todas' && data?.sinPrograma?.citas
    ? [...filas, { ...data.sinPrograma, _id: 'sin-programa', name: 'Sin programa' }] : filas;

  /** Un anuncio sin programa → al programa escogido (sin salir de los resultados). */
  const asignarAnuncio = async (adId, destinoId) => {
    const p = programas.find((x) => String(x._id) === String(destinoId));
    if (!p) return;
    try {
      await api.put(`/ad-programs/${p._id}`, { ...p, anuncios: [...(p.anuncios || []), { adId }] });
      toast.success(`Anuncio añadido a «${p.name}»`);
      await onCambio();
      setRecarga((n) => n + 1);
    } catch (err) {
      toast.error(err.response?.data?.message || 'No se pudo asignar el anuncio');
    }
  };

  const subGasto = data?.diasDelGasto
    ? `proporcional a ${data.diasDelGasto} día(s) transcurrido(s)`
    : 'sin gasto en los días del rango';

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-2" role="group" aria-label="Origen de las citas">
        {[['chat', 'Solo desde chat'], ['todas', 'Todas las citas']].map(([value, label]) => <button type="button" key={value} aria-pressed={origen === value} onClick={() => { setOrigen(value); setAbierto(null); }} className={`rounded-xl px-4 py-2 text-sm font-medium cursor-pointer ${origen === value ? 'bg-emerald-600 text-white border border-emerald-600' : 'bg-white text-slate-600 border border-slate-200 hover:bg-slate-50'}`}>{label}</button>)}
      </div>
      <p className="text-xs text-slate-500">{origen === 'todas' ? 'Cada programa cuenta las citas de sus servicios principales, adicionales e históricos. Para comparar con el calendario, usa Fecha de la cita, el mismo rango y los mismos servicios. Los chats y la inversión corresponden al CRM.' : 'Incluye únicamente citas con un chat vinculado a este CRM, independientemente del rol de quien las agendó.'}</p>
      {!programas.length && <p className="text-sm text-slate-500">No hay programas configurados. Las citas se muestran en “Sin programa”. Puedes configurar uno en <button type="button" onClick={irAProgramas} className="text-emerald-700 underline bg-transparent border-none cursor-pointer p-0">Programas</button>.</p>}
      <div className="bg-white rounded-xl border border-slate-200 p-3 flex flex-wrap gap-3 items-end">
        <label className="text-sm">Programa
          <select value={programaId} onChange={(e) => setProgramaId(e.target.value)} className="block mt-1 border border-slate-200 rounded-xl px-2 py-1.5 text-sm min-w-[180px]">
            <option value="">Todos los programas</option>
            {programas.map((p) => <option key={p._id} value={String(p._id)}>{p.name}</option>)}
          </select>
        </label>
        <label className="text-sm">Desde<DateInput value={desde} onChange={(e) => setDesde(e.target.value)} className="block mt-1 border border-slate-200 rounded-xl px-2 py-1.5 text-sm" /></label>
        <label className="text-sm">Hasta<DateInput value={hasta} onChange={(e) => setHasta(e.target.value)} className="block mt-1 border border-slate-200 rounded-xl px-2 py-1.5 text-sm" /></label>
        {/* Día por día, como en la agenda: hoy, ayer, anteayer… */}
        <div className="flex items-center gap-1.5">
          <DayStepper from={desde} to={hasta} onChange={({ from, to }) => { setDesde(from); setHasta(to); }} />
          <button
            type="button"
            onClick={() => { setDesde(todayEc()); setHasta(todayEc()); }}
            className={`px-3 py-1.5 rounded-lg text-sm cursor-pointer shrink-0 ${desde === todayEc() && hasta === todayEc() ? 'bg-emerald-600 text-white border-none' : 'bg-white text-slate-600 border border-slate-200 hover:bg-slate-50'}`}
          >
            Hoy
          </button>
        </div>
        <label className="text-sm">Contar por
          <select value={por} onChange={(e) => setPor(e.target.value)} className="block mt-1 border border-slate-200 rounded-xl px-2 py-1.5 text-sm">
            <option value="creacion">Fecha en que se agendó</option>
            <option value="cita">Fecha de la cita</option>
          </select>
        </label>
        {programaId && (
          <button type="button" onClick={() => setProgramaId('')}
            className="px-3 py-1.5 rounded-xl border border-slate-200 bg-white text-sm cursor-pointer">
            Ver todos
          </button>
        )}
        {cargando && <span className="text-xs text-slate-400 pb-2">Calculando…</span>}
      </div>

      {programaId ? (
        elegido ? (
          <VistaPrograma p={elegido} subGasto={subGasto} data={data} desde={desde} hasta={hasta} por={por} />
        ) : <p className="text-sm text-slate-400">Cargando…</p>
      ) : (
        <>
          <div className="grid gap-3 grid-cols-2 lg:grid-cols-4 xl:grid-cols-7">
            <KpiInversion r={total} tasa={data?.tasaImpuesto} sub={subGasto} />
            <Kpi
              label="Chats de anuncios"
              valor={data?.chatsAnuncios?.total ?? total.chats}
              sub={`${total.chats} de los programas · ${data?.chatsAnuncios?.conCita ?? 0} agendaron`}
            />
            <Kpi label={origen === 'todas' ? 'Todas las citas' : 'Citas desde chat de programas'} valor={total.citas} sub={`${total.efectivas} asistieron`} />
            <Kpi label="Ingresos" valor={money(total.ingresos)} sub="servicios de citas efectivas, sin productos" />
            <Kpi
              label={origen === 'todas' ? 'Balance frente a publicidad' : 'Retorno (ROI)'}
              valor={pct(total.gastoTotal ? (total.ingresos - total.gastoTotal) / total.gastoTotal : null)}
              sub={total.gastoTotal && total.efectivas ? `costo por efectiva ${money(total.gastoTotal / total.efectivas)}` : 'sin gasto registrado'}
            />
            <Kpi
              label="Publicidad / ingresos"
              valor={pct1(total.ingresos ? total.gastoTotal / total.ingresos : null)}
              sub={total.ingresos ? 'del ingreso se fue en publicidad' : 'sin ingresos en el rango'}
            />
          </div>

          {data && (
            // Cada gráfico a todo el ancho (oct-2026): compartiendo fila, con
            // muchos programas los nombres no cabían y se pisaban.
            <div className="grid gap-3">
              <GraficoSerie
                serie={data.serie}
                porMes={data.seriePorMes}
                sub={`${data.seriePorMes ? 'Por mes' : 'Por día'} · chats de todos los anuncios; citas ${por === 'cita' ? 'por fecha de la cita' : 'por fecha en que se agendaron'}`}
              />
              {filas.length > 0 && <GraficoInversion programas={filas} />}
              {filasEstado.length > 0 && <GraficoEstados programas={filasEstado} />}
            </div>
          )}

          <div className="tbl-wrap">
            <div className="tbl-scroll">
              <table className="tbl">
                <thead className="bg-slate-50 text-slate-600">
                  <tr>
                    <th className="text-left px-3 py-2">Programa</th>
                    <th className="text-right px-3 py-2">Inversión</th>
                    <th className="text-right px-3 py-2">Impuestos</th>
                    <th className="text-right px-3 py-2">Inversión total</th>
                    <th className="text-right px-3 py-2">Chats</th>
                    <th className="text-right px-3 py-2">Citas</th>
                    <th className="text-right px-3 py-2">Efectivas</th>
                    <th className="text-right px-3 py-2">Canceladas</th>
                    <th className="text-right px-3 py-2">No asistió</th>
                    <th className="text-right px-3 py-2">Pendientes</th>
                    <th className="text-right px-3 py-2">Canjes</th>
                    <th className="text-right px-3 py-2">Cortesías</th>
                    <th className="text-right px-3 py-2">Ingresos</th>
                    <th className="text-right px-3 py-2">Costo / efectiva</th>
                    <th className="text-right px-3 py-2">ROI</th>
                    <th className="text-right px-3 py-2" title="Inversión total (con impuestos) × 100 / ingresos">Publicidad / ingresos</th>
                  </tr>
                </thead>
                <tbody>
                  {filas.map((p) => (
                    <tr
                      key={p._id}
                      className="border-t border-slate-100 cursor-pointer hover:bg-slate-50"
                      title="Ver todo el programa"
                      onClick={() => setProgramaId(String(p._id))}
                    >
                      <td className="px-3 py-2 font-medium text-slate-800 whitespace-nowrap">
                        <HiOutlineChevronRight className="inline w-4 h-4 mr-1" />{p.name}
                      </td>
                      <CeldasNumeros r={p} />
                    </tr>
                  ))}
                  {data?.sinPrograma?.citas > 0 && (
                    <>
                      <tr
                        className="border-t border-slate-200 text-slate-500 cursor-pointer hover:bg-slate-50"
                        onClick={() => setAbierto(abierto === 'sin' ? null : 'sin')}
                        title={origen === 'todas' ? 'Citas con algún servicio sin programa' : 'Citas que no corresponden a ningún programa'}
                      >
                        <td className="px-3 py-2 italic">
                          {abierto === 'sin' ? <HiOutlineChevronDown className="inline w-4 h-4 mr-1" /> : <HiOutlineChevronRight className="inline w-4 h-4 mr-1" />}
                          Sin programa{data.sinPrograma.conAnuncio ? ` (${data.sinPrograma.conAnuncio} con anuncio sin asignar)` : ''}
                        </td>
                        <CeldasNumeros r={{ ...data.sinPrograma, gasto: null, impuestos: null, gastoTotal: null, chats: null, costoPorEfectiva: null, roi: null, pesoPublicidad: null }} />
                      </tr>
                      {abierto === 'sin' && (
                        <tr className="bg-slate-50/60">
                          <td colSpan={16} className="px-3 py-3">
                            <AnunciosSinPrograma
                              anuncios={data.anunciosSinPrograma || []}
                              programas={programas}
                              onAsignar={asignarAnuncio}
                            />
                            <div className="mt-3"><DetalleCitas citas={data.sinPrograma.citasDetalle || []} /></div>
                          </td>
                        </tr>
                      )}
                    </>
                  )}
                </tbody>
              </table>
            </div>
          </div>

          {data?.chatsAnuncios && (
            <ChatsDeAnuncios key={`${desde}|${hasta}`} datos={data.chatsAnuncios} desde={desde} hasta={hasta} />
          )}
        </>
      )}

      <p className="text-[11px] text-slate-400 m-0">
        {origen === 'todas' && <><b>Todas las citas:</b> una visita puede aparecer en varios programas si recibió sus servicios; el total general cuenta visitas únicas. “Sin programa” incluye la parte de visitas con servicios sin asignar.
          Los ingresos se distribuyen por servicio; si solo existe un valor total de la visita, se reparte entre sus servicios. Si un servicio pertenece a varios programas, su ingreso se reparte entre ellos.
          El anuncio identifica el origen de la cita y no cambia el servicio contado. </>}
        <b>Efectivas</b> = asistidas o completadas. <b>Ingresos</b> = el valor de los servicios atendidos en las citas efectivas, sin los productos vendidos e incluidas las sesiones prepagadas utilizadas (si no hay factura, el valor escrito en la cita),
        sin canjes y cortesías no facturados ni servicios marcados «no genera ingresos». <b>Publicidad / ingresos</b> = inversión total × 100 / ingresos: qué
        parte de lo que entró se gastó en anuncios (cuanto más bajo, mejor). La <b>inversión</b> suma, día por día, el gasto vigente en cada fecha, y solo cuentan los días ya
        transcurridos. A la inversión se le suman los <b>impuestos</b> ({pct1(data?.tasaImpuesto)}), y esa <b>inversión total</b> es la que usan el costo por cita, el ROI y publicidad / ingresos. {origen === 'chat' && <>Una cita es del programa por el <b>anuncio</b> del que vino su chat; si el chat no vino de un
        anuncio de ningún programa, por su <b>servicio principal o adicional</b> (cuando los servicios identifican un único programa).</>}
      </p>
    </div>
  );
}

function Kpi({ label, valor, sub, className = '' }) {
  return (
    <div className={`bg-white border border-slate-200 rounded-xl px-4 py-3 min-w-0 ${className}`}>
      <div className="text-xs text-slate-500">{label}</div>
      <div className="text-xl font-bold text-slate-800 mt-0.5 break-words">{valor}</div>
      {sub && <div className="text-[11px] text-slate-400 mt-0.5">{sub}</div>}
    </div>
  );
}

/** Lo que costó la publicidad con impuestos en grande y, debajo, de dónde sale. Ocupa dos columnas. */
function KpiInversion({ r, tasa, sub }) {
  return (
    <Kpi
      className="col-span-2"
      label="Inversión total"
      valor={money(r.gastoTotal)}
      sub={(
        <>
          <span className="block text-slate-600">{money(r.gasto)} de publicidad + {money(r.impuestos)} de impuestos ({pct1(tasa)})</span>
          {sub && <span className="block">{sub}</span>}
        </>
      )}
    />
  );
}

/** Las columnas numéricas comunes a programa, anuncio y «sin programa». */
function CeldasNumeros({ r, sinGasto = false }) {
  const guion = (v, f = (x) => x) => (v === null || v === undefined ? '—' : f(v));
  return (
    <>
      {!sinGasto && (
        <>
          <td className="px-3 py-2 text-right">{guion(r.gasto, money)}</td>
          <td className="px-3 py-2 text-right text-slate-500">{guion(r.impuestos, money)}</td>
          <td className="px-3 py-2 text-right font-semibold">{guion(r.gastoTotal, money)}</td>
        </>
      )}
      <td className="px-3 py-2 text-right">{guion(r.chats)}</td>
      <td className="px-3 py-2 text-right font-semibold">{r.citas}</td>
      <td className="px-3 py-2 text-right text-emerald-700">{r.efectivas}</td>
      <td className="px-3 py-2 text-right text-rose-700">{r.canceladas}</td>
      <td className="px-3 py-2 text-right text-amber-700">{r.noAsistio}</td>
      <td className="px-3 py-2 text-right text-slate-500">{r.pendientes}</td>
      <td className="px-3 py-2 text-right">{r.canjes}</td>
      <td className="px-3 py-2 text-right">{r.cortesias || 0}</td>
      <td className="px-3 py-2 text-right font-semibold">{money(r.ingresos)}</td>
      {!sinGasto && (
        <>
          <td className="px-3 py-2 text-right">{guion(r.costoPorEfectiva, money)}</td>
          <td className={`px-3 py-2 text-right font-semibold ${r.roi === null || r.roi === undefined ? '' : r.roi >= 0 ? 'text-emerald-700' : 'text-rose-700'}`}>{pct(r.roi)}</td>
          <td className="px-3 py-2 text-right">{pct1(r.pesoPublicidad)}</td>
        </>
      )}
    </>
  );
}

/**
 * TODO UN PROGRAMA: su inversión, chats, citas, asistencias, ingresos y ROI;
 * cuántas citas trajo cada anuncio, y la lista de citas.
 */
function VistaPrograma({ p, subGasto, data, desde, hasta, por }) {
  const { costoPorCita } = p;
  // Los chats de SUS anuncios, del mismo cálculo que «Chats de anuncios».
  const chatsDelPrograma = useMemo(() => {
    const anuncios = (data?.chatsAnuncios?.anuncios || []).filter((a) => String(a.programaId || '') === String(p._id));
    return {
      total: p.chats,
      conCita: null,
      anuncios,
    };
  }, [data, p._id, p.chats]);
  return (
    <div className="space-y-4">
      <div className="grid gap-3 grid-cols-2 lg:grid-cols-4">
        <KpiInversion r={p} tasa={data?.tasaImpuesto} sub={subGasto} />
        <Kpi label="Chats" valor={p.chats} sub="llegaron por sus anuncios" />
        <Kpi label="Citas" valor={p.citas} sub={costoPorCita === null ? '' : `${money(costoPorCita)} por cita`} />
        <Kpi
          label="Asistencias"
          valor={p.efectivas}
          sub={`${p.citas ? Math.round((p.efectivas / p.citas) * 100) : 0}% · ${p.canceladas} canceladas · ${p.noAsistio} no asistió`}
        />
        <Kpi label="Ingresos" valor={money(p.ingresos)} sub={`servicios, sin productos · ${p.canjes} canje(s) · ${p.cortesias || 0} cortesía(s)`} />
        <Kpi
          label="ROI"
          valor={pct(p.roi)}
          sub={p.costoPorEfectiva === null ? 'sin gasto o sin asistencias' : `${money(p.costoPorEfectiva)} por asistencia`}
        />
        <Kpi
          label="Publicidad / ingresos"
          valor={pct1(p.pesoPublicidad)}
          sub={p.pesoPublicidad === null ? 'sin ingresos en el rango' : 'del ingreso se fue en publicidad'}
        />
      </div>

      <div className="grid gap-3 lg:grid-cols-2">
        <GraficoSerie
          serie={p.serie}
          porMes={data?.seriePorMes}
          titulo={`${p.name}: chats y citas`}
          sub={`${data?.seriePorMes ? 'Por mes' : 'Por día'} · citas ${por === 'cita' ? 'por fecha de la cita' : 'por fecha en que se agendaron'}`}
        />
        <GraficoAnuncios anuncios={p.anuncios} />
      </div>

      <div>
        <h3 className="m-0 mb-2 text-sm font-semibold text-slate-700">Por anuncio</h3>
        <div className="tbl-wrap">
          <div className="tbl-scroll">
            <table className="tbl">
              <thead className="bg-slate-50 text-slate-600">
                <tr>
                  <th className="text-left px-3 py-2">Anuncio</th>
                  <th className="text-right px-3 py-2">Chats</th>
                  <th className="text-right px-3 py-2">Citas</th>
                  <th className="text-right px-3 py-2">Efectivas</th>
                  <th className="text-right px-3 py-2">Canceladas</th>
                  <th className="text-right px-3 py-2">No asistió</th>
                  <th className="text-right px-3 py-2">Pendientes</th>
                  <th className="text-right px-3 py-2">Canjes</th>
                    <th className="text-right px-3 py-2">Cortesías</th>
                  <th className="text-right px-3 py-2">Ingresos</th>
                </tr>
              </thead>
              <tbody>
                {(p.anuncios || []).length === 0 && (
                  <tr><td colSpan={10} className="px-3 py-4 text-center text-slate-400">Este programa no tiene anuncios.</td></tr>
                )}
                {[...(p.anuncios || [])]
                  .sort((a, b) => b.citas - a.citas || b.chats - a.chats)
                  .map((a) => (
                    <tr key={a.adId || 'servicio'} className="border-t border-slate-100">
                      <td className="px-3 py-2">
                        {a.porServicio ? (
                          <span className="italic text-slate-500">Sin anuncio (por servicio)</span>
                        ) : (
                          <>
                            <span className="inline-flex items-center gap-1 font-mono text-xs text-slate-800">
                              <HiOutlineMegaphone className="w-3.5 h-3.5 text-indigo-500" /> {a.adId}
                            </span>
                            {(a.titular || a.workflowName) && (
                              <div className="text-[11px] text-slate-500 break-words">
                                {a.titular ? `«${a.titular}»` : ''}{a.titular && a.workflowName ? ' · ' : ''}{a.workflowName}
                              </div>
                            )}
                          </>
                        )}
                      </td>
                      <CeldasNumeros r={a} sinGasto />
                    </tr>
                  ))}
              </tbody>
            </table>
          </div>
        </div>
      </div>

      {chatsDelPrograma.anuncios.length > 0 && (
        <ChatsDeAnuncios key={`${desde}|${hasta}`} datos={chatsDelPrograma} desde={desde} hasta={hasta} sinGrafico titulo={`Chats de los anuncios de ${p.name}`} />
      )}

      <div>
        <h3 className="m-0 mb-2 text-sm font-semibold text-slate-700">Citas ({(p.citasDetalle || []).length})</h3>
        <div className="bg-white border border-slate-200 rounded-xl p-3">
          <DetalleCitas citas={p.citasDetalle || []} />
        </div>
      </div>
    </div>
  );
}

/**
 * CHATS DE ANUNCIOS (oct-2026): cuántos chats llegaron por los anuncios —en
 * total y anuncio por anuncio, sean o no de un programa— y cuántos agendaron.
 * Cada anuncio se abre para ver sus chats uno por uno e ir a cualquiera de
 * ellos; «Ver todos los chats» los lista todos juntos.
 */
function ChatsDeAnuncios({ datos, desde, hasta, sinGrafico = false, titulo = 'Chats de anuncios' }) {
  const [abierto, setAbierto] = useState(null); // adId | '*' (todos) | null
  const [buscar, setBuscar] = useState('');
  const anuncios = datos.anuncios || [];
  const texto = buscar.trim().toLowerCase();
  const visibles = texto
    ? anuncios.filter((a) => a.adId.toLowerCase().includes(texto)
      || String(a.titular || '').toLowerCase().includes(texto)
      || String(a.programa || '').toLowerCase().includes(texto))
    : anuncios;
  const alternar = (id) => setAbierto((v) => (v === id ? null : id));

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-end justify-between gap-2">
        <div>
          <h3 className="m-0 text-sm font-semibold text-slate-700 flex items-center gap-1.5">
            <HiOutlineChatBubbleLeftRight className="w-4 h-4 text-indigo-500" /> {titulo}
          </h3>
          <p className="m-0 text-[11px] text-slate-500">
            <b className="text-slate-700">{datos.total}</b> chat(s) llegaron por {anuncios.length} anuncio(s)
            {datos.conCita !== null && datos.conCita !== undefined && <> · <b className="text-slate-700">{datos.conCita}</b> agendaron alguna cita</>}.
            Abre un anuncio para ver sus chats.
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          {anuncios.length > 8 && (
            <input value={buscar} onChange={(e) => setBuscar(e.target.value)} placeholder="Buscar anuncio, titular o programa…"
              className="border border-slate-200 rounded-xl px-3 py-1.5 text-sm min-w-[220px]" />
          )}
          {!sinGrafico && datos.total > 0 && (
            <button type="button" onClick={() => alternar('*')}
              className={`px-3 py-1.5 rounded-xl border text-sm cursor-pointer ${abierto === '*' ? 'bg-indigo-600 text-white border-indigo-600' : 'bg-white text-slate-700 border-slate-200'}`}>
              {abierto === '*' ? 'Cerrar lista' : 'Ver todos los chats'}
            </button>
          )}
        </div>
      </div>

      {abierto === '*' && (
        <div className="bg-white border border-slate-200 rounded-xl p-3">
          <ListaChats desde={desde} hasta={hasta} />
        </div>
      )}

      {!sinGrafico && anuncios.length > 0 && (
        <GraficoAnuncios
          anuncios={anuncios.map((a) => ({ ...a, citas: a.conCita }))}
          titulo="Chats por anuncio"
          nombreCitas="Agendaron"
        />
      )}

      <div className="tbl-wrap">
        <div className="tbl-scroll">
          <table className="tbl">
            <thead className="bg-slate-50 text-slate-600">
              <tr>
                <th className="text-left px-3 py-2">Anuncio</th>
                <th className="text-left px-3 py-2">Programa</th>
                <th className="text-right px-3 py-2">Chats</th>
                <th className="text-right px-3 py-2">Agendaron</th>
                <th className="text-right px-3 py-2">% que agendó</th>
              </tr>
            </thead>
            <tbody>
              {!visibles.length && (
                <tr><td colSpan={5} className="px-3 py-4 text-center text-slate-400">
                  {texto ? 'Nada coincide con la búsqueda.' : 'Ningún chat llegó por un anuncio en estas fechas.'}
                </td></tr>
              )}
              {visibles.map((a) => (
                <Fragment key={a.adId}>
                  <tr className="border-t border-slate-100 cursor-pointer hover:bg-slate-50" onClick={() => alternar(a.adId)} title="Ver sus chats">
                    <td className="px-3 py-2">
                      <span className="inline-flex items-center gap-1 font-mono text-xs text-slate-800">
                        {abierto === a.adId ? <HiOutlineChevronDown className="w-3.5 h-3.5" /> : <HiOutlineChevronRight className="w-3.5 h-3.5" />}
                        <HiOutlineMegaphone className="w-3.5 h-3.5 text-indigo-500" /> {a.adId}
                      </span>
                      {a.titular && <div className="text-[11px] text-slate-500 break-words pl-[1.125rem]">«{a.titular}»</div>}
                    </td>
                    <td className="px-3 py-2 text-slate-600">{a.programa || <span className="italic text-slate-400">Sin programa</span>}</td>
                    <td className="px-3 py-2 text-right font-semibold">{a.chats}</td>
                    <td className="px-3 py-2 text-right text-emerald-700">{a.conCita}</td>
                    <td className="px-3 py-2 text-right text-slate-600">{a.chats ? `${Math.round((a.conCita / a.chats) * 100)}%` : '—'}</td>
                  </tr>
                  {abierto === a.adId && (
                    <tr className="bg-slate-50/60">
                      <td colSpan={5} className="px-3 py-3">
                        <ListaChats desde={desde} hasta={hasta} adId={a.adId} />
                      </td>
                    </tr>
                  )}
                </Fragment>
              ))}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}

/** Los chats de un anuncio (o de todos), con el botón para ir a cada uno. */
function ListaChats({ desde, hasta, adId = '' }) {
  // Como los resultados: lo cargado recuerda de qué consulta es.
  const clave = `${desde}|${hasta}|${adId}`;
  const [estado, setEstado] = useState({ clave: '', data: null });
  const [buscar, setBuscar] = useState('');

  useEffect(() => {
    let vivo = true;
    const miClave = `${desde}|${hasta}|${adId}`;
    api.get('/ad-programs/ad-chats', { params: { from: desde, to: hasta, ...(adId ? { adId } : {}) } })
      .then(({ data }) => { if (vivo) setEstado({ clave: miClave, data }); })
      .catch((err) => {
        if (!vivo) return;
        toast.error(err.response?.data?.message || 'No se pudieron cargar los chats');
        setEstado({ clave: miClave, data: { total: 0, chats: [] } });
      });
    return () => { vivo = false; };
  }, [desde, hasta, adId]);

  if (estado.clave !== clave) return <p className="m-0 text-sm text-slate-400">Cargando chats…</p>;
  const chats = estado.data?.chats || [];
  if (!chats.length) return <p className="m-0 text-sm text-slate-400">Sin chats en estas fechas.</p>;
  const texto = buscar.trim().toLowerCase();
  const visibles = texto
    ? chats.filter((c) => String(c.contacto || '').toLowerCase().includes(texto) || String(c.phone || '').includes(texto))
    : chats;

  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="m-0 text-xs text-slate-500">
          {estado.data.total} chat(s){estado.data.total > chats.length ? ` · se muestran los ${chats.length} más recientes` : ''}
        </p>
        {chats.length > 10 && (
          <input value={buscar} onChange={(e) => setBuscar(e.target.value)} placeholder="Buscar nombre o teléfono…"
            className="border border-slate-200 rounded-lg px-2.5 py-1 text-xs bg-white" />
        )}
      </div>
      <div className="overflow-x-auto max-h-96 overflow-y-auto">
        <table className="w-full text-xs">
          <thead className="text-slate-500 sticky top-0 bg-slate-50">
            <tr>
              <th className="text-left px-2 py-1">Contacto</th>
              <th className="text-left px-2 py-1">Llegó</th>
              {!adId && <th className="text-left px-2 py-1">Anuncio</th>}
              <th className="text-left px-2 py-1">Citas</th>
              <th className="text-right px-2 py-1">Chat</th>
            </tr>
          </thead>
          <tbody>
            {visibles.map((c) => (
              <tr key={c._id} className="border-t border-slate-200/70">
                <td className="px-2 py-1.5">
                  <div className="text-slate-800">{c.contacto || '—'}</div>
                  {c.phone && c.phone !== c.contacto && <div className="text-[11px] text-slate-400">{c.phone}</div>}
                </td>
                <td className="px-2 py-1.5 whitespace-nowrap">{fmtDateTime(c.llegada)}</td>
                {!adId && (
                  <td className="px-2 py-1.5">
                    {(c.anuncios || []).map((a) => (
                      <div key={a.adId} className="break-words">
                        {a.titular ? <span className="text-slate-700">«{a.titular}»</span> : <span className="font-mono text-slate-700">{a.adId}</span>}
                        {a.programa && <span className="text-[10px] text-slate-400"> · {a.programa}</span>}
                      </div>
                    ))}
                  </td>
                )}
                <td className="px-2 py-1.5 whitespace-nowrap">
                  {c.citas ? (
                    <span className="px-1.5 py-0.5 rounded border text-[10px] bg-emerald-50 text-emerald-700 border-emerald-200">
                      {c.citas} cita(s){c.ultimaCita ? ` · ${fmtDate(c.ultimaCita.fecha)}` : ''}
                    </span>
                  ) : <span className="text-slate-400">Sin cita</span>}
                </td>
                <td className="px-2 py-1.5 text-right">
                  <Link to={`/chats?chat=${c._id}`} target="_blank" rel="noopener" title="Abrir el chat"
                    className="inline-flex items-center gap-1 px-2 py-1 rounded-lg border border-emerald-200 bg-emerald-50 text-emerald-700 hover:bg-emerald-100 no-underline whitespace-nowrap">
                    Ir al chat <HiOutlineArrowTopRightOnSquare className="w-3.5 h-3.5" />
                  </Link>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

/** Los anuncios que trajeron citas sin ser de ningún programa, para asignarlos ahí mismo. */
function AnunciosSinPrograma({ anuncios, programas, onAsignar }) {
  if (!anuncios.length) {
    return <p className="m-0 text-sm text-slate-400">No hay anuncios pendientes de asignar a un programa.</p>;
  }
  return (
    <div className="space-y-2">
      <p className="m-0 text-xs text-slate-500">
        Anuncios que trajeron citas y no están en ningún programa. Asígnalos para que cuenten.
      </p>
      <div className="overflow-x-auto">
        <table className="w-full text-xs">
          <thead className="text-slate-500">
            <tr>
              <th className="text-left px-2 py-1">Anuncio</th>
              <th className="text-right px-2 py-1">Citas</th>
              <th className="text-right px-2 py-1">Efectivas</th>
              <th className="text-right px-2 py-1">Ingresos</th>
              <th className="text-left px-2 py-1">Asignar a</th>
            </tr>
          </thead>
          <tbody>
            {anuncios.map((a) => (
              <tr key={a.adId} className="border-t border-slate-200/70">
                <td className="px-2 py-1.5">
                  <span className="font-mono text-slate-800">{a.adId}</span>
                  {a.titular && <div className="text-[11px] text-slate-500 break-words">«{a.titular}»</div>}
                </td>
                <td className="px-2 py-1.5 text-right font-semibold">{a.citas}</td>
                <td className="px-2 py-1.5 text-right text-emerald-700">{a.efectivas}</td>
                <td className="px-2 py-1.5 text-right">{money(a.ingresos)}</td>
                <td className="px-2 py-1.5">
                  <select
                    value=""
                    onChange={(e) => e.target.value && onAsignar(a.adId, e.target.value)}
                    className="border border-slate-200 rounded-lg px-2 py-1 text-xs bg-white"
                  >
                    <option value="">Escoger programa…</option>
                    {programas.map((p) => <option key={p._id} value={String(p._id)}>{p.name}</option>)}
                  </select>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

function DetalleCitas({ citas }) {
  if (!citas.length) return <p className="m-0 text-sm text-slate-400">Sin citas en este rango.</p>;
  return (
    <div className="overflow-x-auto">
      <table className="w-full text-xs">
        <thead className="text-slate-500">
          <tr>
            <th className="text-left px-2 py-1">Paciente</th>
            <th className="text-left px-2 py-1">Agendada</th>
            <th className="text-left px-2 py-1">Cita</th>
            <th className="text-left px-2 py-1">Servicio</th>
            <th className="text-left px-2 py-1">Sucursal</th>
            <th className="text-left px-2 py-1">Estado</th>
            <th className="text-right px-2 py-1">Valor</th>
            <th className="text-left px-2 py-1">Por</th>
            <th className="text-left px-2 py-1">Origen</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {citas.map((c) => (
            <tr key={c._id} className="border-t border-slate-200/70">
              <td className="px-2 py-1.5 text-slate-800">{c.paciente || c.contacto || '—'}</td>
              <td className="px-2 py-1.5 whitespace-nowrap">{fmtDate(c.creada)}</td>
              <td className="px-2 py-1.5 whitespace-nowrap">{fmtDate(c.fecha)} {c.hora}</td>
              <td className="px-2 py-1.5">
                {c.servicio || '—'}
                {!c.generaIngresos && <span className="ml-1 text-[10px] text-amber-700">(sin ingresos)</span>}
              </td>
              <td className="px-2 py-1.5">{c.sucursal}</td>
              <td className="px-2 py-1.5">
                <span className={`px-1.5 py-0.5 rounded border text-[10px] ${ESTADO[c.grupo]?.cls || ''}`}>
                  {ESTADO[c.grupo]?.label || c.estado}
                </span>
              </td>
              <td className="px-2 py-1.5 text-right whitespace-nowrap">
                {c.canje ? <span className="text-violet-700 font-medium">Canje</span>
                  : c.cortesia ? <span className="text-violet-700 font-medium">Cortesía</span>
                  : c.valor === null || c.valor === undefined ? <span className="text-slate-400">sin valor</span>
                  : money(c.valor)}
                {/* Sesiones prepagadas (dic-2026): la cita vale lo atendido en ella. */}
                {(c.prepagoDejado || []).map((p, i) => (
                  <span key={`d${i}`} className="block text-[10px] text-indigo-700 whitespace-normal">
                    Dejó prepagado {p.sesiones} {p.sesiones === 1 ? 'sesión' : 'sesiones'} de {p.producto} = {money(p.total)}
                  </span>
                ))}
                {(c.sesionesPrepagadas || []).map((p, i) => (
                  <span key={`s${i}`} className="block text-[10px] text-indigo-700 whitespace-normal">
                    {p.n ? `Sesión ${p.n} de ${p.de}` : 'Sesión'} prepagada{p.vendidaEl ? ` el ${new Date(p.vendidaEl).toLocaleDateString('es-EC', { timeZone: 'America/Guayaquil' })}` : ''}
                  </span>
                ))}
              </td>
              <td className="px-2 py-1.5 text-slate-500">{c.atribucion === 'anuncio' ? 'Anuncio' : c.atribucion === 'servicio' ? 'Servicio' : 'Sin programa'}</td>
              <td className="px-2 py-1.5 text-slate-500">{c.origen === 'agenda' ? 'Agenda' : 'Chat'}</td>
              <td className="px-2 py-1.5">
                {c.conversation && (
                  <Link to={`/chats?chat=${c.conversation}`} target="_blank" rel="noopener" title="Abrir el chat"
                    className="text-emerald-700 hover:text-emerald-800">
                    <HiOutlineArrowTopRightOnSquare className="w-3.5 h-3.5" />
                  </Link>
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
