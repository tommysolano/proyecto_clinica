import { useEffect, useMemo, useRef, useState } from 'react';
import toast from 'react-hot-toast';
import api from '../../api/axios';
import Modal from '../../components/Modal';
import Field from '../../components/Field';
import DateInput from '../../components/DateInput';
import { ecDayKey, todayEc } from '../../utils/date';
import { newIdempotencyKey, withIdempotencyKey, intentKey } from '../../utils/idempotency';
import { fmt, fmtDate } from './_utils';

/**
 * NUEVO DEPÓSITO: primero se escoge el efectivo (por caja y por fecha) y después los datos de
 * la papeleta.
 *
 * Lo marcado se conserva al cambiar los filtros: así se juntan la Caja 1 del lunes y la Caja 3
 * del martes en un mismo depósito. Como parte de lo marcado puede no verse con el filtro
 * actual, el resumen de abajo dice siempre cuánto sale de cada caja y avisa de lo que no se ve.
 *
 * Nada viene marcado: con cinco cajas hay miles de facturas pendientes, y un depósito de todo
 * por un clic de más sería difícil de deshacer.
 */
const SIN_CAJA = 'sin-caja';
const IMPORTADAS = 'importadas';
const FILAS = 150;
const ORIGEN = { Sale: 'Venta', Payment: 'Cobro', JournalEntry: 'Cobro' };

const claveDe = (i) => `${i.docModel}:${i.docRef}`;
const suma = (lista) => lista.reduce((s, i) => s + Number(i.amount || 0), 0);
const chip = (activo) => `text-left px-3 py-2 rounded-xl border cursor-pointer transition-colors ${activo
  ? 'bg-emerald-600 border-emerald-600 text-white' : 'bg-white border-slate-200 text-slate-700 hover:border-emerald-300'}`;

export default function NuevoDeposito({ banks, onClose, onSaved }) {
  const [form, setForm] = useState({ date: todayEc(), bankAccount: banks[0]?._id || '', voucherNumber: '', description: '' });
  const [rango, setRango] = useState({ desde: '', hasta: todayEc() });
  const [elegidas, setElegidas] = useState(new Set()); // cajas; vacío = todas
  const [conImportadas, setConImportadas] = useState(false);
  const [datos, setDatos] = useState({ items: [], cajas: [], importadas: 0, truncado: false });
  const [cargando, setCargando] = useState(true);
  const [recarga, setRecarga] = useState(0);
  const [marcados, setMarcados] = useState(new Map()); // clave → documento
  const [filas, setFilas] = useState(FILAS);
  const [busy, setBusy] = useState(false);
  const [intent] = useState(newIdempotencyKey);
  const todosRef = useRef(null);

  const rangoInvertido = !!(rango.desde && rango.hasta && rango.desde > rango.hasta);

  useEffect(() => {
    if (rangoInvertido) return undefined;
    const control = new AbortController();
    setCargando(true);
    api.get('/cash-deposits/pending', {
      params: { porCaja: 1, startDate: rango.desde || undefined, cutDate: rango.hasta || undefined, importadas: conImportadas ? 1 : undefined },
      signal: control.signal,
    }).then(({ data }) => {
      setDatos(data);
      // Empresa sin cajas (todo viene de Contífico): se muestra eso directamente.
      if (!data.cajas.length && !data.items.length && data.importadas) setConImportadas(true);
      // Se desmarca lo que debería salir en este rango y ya no está: otra persona lo depositó o lo anuló.
      const siguen = new Set(data.items.map(claveDe));
      setMarcados((prev) => new Map([...prev].filter(([k, i]) => {
        const dia = ecDayKey(i.docDate);
        const fuera = (rango.desde && dia < rango.desde) || (rango.hasta && dia > rango.hasta);
        return siguen.has(k) || fuera || data.truncado || (i.caja === IMPORTADAS && !conImportadas);
      })));
      setCargando(false);
    }).catch((e) => {
      if (control.signal.aborted) return;
      setDatos((d) => ({ ...d, items: [] }));
      setCargando(false);
      toast.error(e.response?.data?.message || 'No se pudo cargar el efectivo pendiente');
    });
    return () => control.abort();
  }, [rango.desde, rango.hasta, rangoInvertido, conImportadas, recarga]);

  // Las cajas que se pueden escoger, con lo pendiente de cada una en el rango de fechas.
  const opciones = useMemo(() => {
    const porCaja = new Map();
    for (const i of datos.items) {
      const c = porCaja.get(i.caja) || { n: 0, total: 0 };
      c.n += 1; c.total += Number(i.amount || 0);
      porCaja.set(i.caja, c);
    }
    const lista = datos.cajas.map((c) => ({ ...c, n: 0, total: 0, ...porCaja.get(c._id) }));
    if (porCaja.has(SIN_CAJA)) lista.push({ _id: SIN_CAJA, nombre: 'Sin caja', serie: '', usuario: 'Cobrado por alguien sin caja', ...porCaja.get(SIN_CAJA) });
    return lista;
  }, [datos]);
  const nombres = useMemo(() => new Map([[IMPORTADAS, 'Contífico'], [SIN_CAJA, 'Sin caja'], ...datos.cajas.map((c) => [c._id, c.nombre])]), [datos.cajas]);

  const visibles = useMemo(
    () => (rangoInvertido ? [] : datos.items.filter((i) => !elegidas.size || i.caja === IMPORTADAS || elegidas.has(i.caja))),
    [datos.items, elegidas, rangoInvertido],
  );
  const visiblesMarcados = visibles.filter((i) => marcados.has(claveDe(i))).length;
  const todoMarcado = visibles.length > 0 && visiblesMarcados === visibles.length;
  useEffect(() => { if (todosRef.current) todosRef.current.indeterminate = visiblesMarcados > 0 && !todoMarcado; });
  useEffect(() => { setFilas(FILAS); }, [visibles]);

  const seleccion = [...marcados.values()];
  const total = suma(seleccion);
  const ocultos = seleccion.length - visiblesMarcados;
  const porCaja = [...nombres].map(([id, nombre]) => {
    const suyos = seleccion.filter((i) => i.caja === id);
    return { id, nombre, n: suyos.length, total: suma(suyos) };
  }).filter((c) => c.n);
  const ultimoDia = seleccion.reduce((max, i) => { const d = ecDayKey(i.docDate); return d > max ? d : max; }, '');

  const alternarCaja = (id) => setElegidas((prev) => {
    const next = new Set(prev);
    if (next.has(id)) next.delete(id); else next.add(id);
    return next;
  });
  const marcar = (lista, poner) => setMarcados((prev) => {
    const next = new Map(prev);
    for (const i of lista) { if (poner) next.set(claveDe(i), i); else next.delete(claveDe(i)); }
    return next;
  });
  const soloVisibles = () => setMarcados(new Map(visibles.filter((i) => marcados.has(claveDe(i))).map((i) => [claveDe(i), i])));

  const submit = async (e) => {
    e.preventDefault();
    if (busy) return;
    if (!seleccion.length) return toast.error('Marca al menos una factura o cobro en efectivo');
    if (!form.bankAccount) return toast.error('Selecciona la cuenta bancaria');
    if (!form.voucherNumber.trim()) return toast.error('Ingresa el número de papeleta del banco');
    if (!form.date) return toast.error('Indica la fecha del depósito');
    if (ultimoDia > form.date) return toast.error(`Hay facturas marcadas del ${fmtDate(ultimoDia)}, después de la fecha del depósito`);
    setBusy(true);
    try {
      const huella = [form.date, form.bankAccount, form.voucherNumber, form.description, ...seleccion.map(claveDe).sort()];
      await api.post('/cash-deposits', {
        date: form.date,
        bankAccount: form.bankAccount,
        voucherNumber: form.voucherNumber.trim(),
        description: form.description,
        items: seleccion.map((i) => ({ docModel: i.docModel, docRef: i.docRef })),
      }, withIdempotencyKey(intentKey(intent, huella)));
      toast.success(`Depósito registrado por $${fmt(total)}`);
      onSaved();
    } catch (err) {
      toast.error(err.response?.data?.message || 'Error al registrar el depósito');
      setRecarga((n) => n + 1);
    } finally { setBusy(false); }
  };

  return (
    <Modal isOpen onClose={onClose} title="Nuevo depósito de efectivo" size="2xl">
      <form onSubmit={submit} className="space-y-4">
        <section aria-label="Filtros" className="space-y-3">
          <div>
            <p className="text-xs font-medium text-slate-600 mb-1.5">Cajas <span className="text-slate-400">(puedes escoger varias)</span></p>
            <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-2">
              <button type="button" aria-pressed={!elegidas.size} onClick={() => setElegidas(new Set())} className={chip(!elegidas.size)}>
                <span className="block text-sm font-semibold">Todas las cajas</span>
                <span className="block text-xs opacity-80 font-mono mt-1">${fmt(opciones.reduce((s, c) => s + c.total, 0))}</span>
              </button>
              {opciones.map((c) => (
                <button key={c._id} type="button" aria-pressed={elegidas.has(c._id)} onClick={() => alternarCaja(c._id)} className={chip(elegidas.has(c._id))} title={c.usuario}>
                  <span className="block text-sm font-semibold truncate">{c.nombre}</span>
                  <span className="block text-[11px] opacity-80 truncate">{[c.serie, c.usuario].filter(Boolean).join(' · ')}</span>
                  <span className="block text-xs font-mono">${fmt(c.total)} <span className="opacity-80">({c.n})</span></span>
                </button>
              ))}
            </div>
          </div>
          <div className="flex flex-wrap items-end gap-3">
            <Field label="Facturas desde">
              <DateInput value={rango.desde} onChange={(e) => setRango((r) => ({ ...r, desde: e.target.value || '' }))} className="w-40 border border-slate-200 rounded-xl px-3 py-2 text-sm" />
            </Field>
            <Field label="Hasta">
              <DateInput value={rango.hasta} onChange={(e) => setRango((r) => ({ ...r, hasta: e.target.value || '' }))} className="w-40 border border-slate-200 rounded-xl px-3 py-2 text-sm" />
            </Field>
            <button type="button" onClick={() => setRango({ desde: todayEc(), hasta: todayEc() })} className="px-3 py-2 rounded-xl border border-slate-200 bg-white text-sm text-slate-600 cursor-pointer">Hoy</button>
            <button type="button" onClick={() => setRango({ desde: '', hasta: '' })} className="px-3 py-2 rounded-xl border border-slate-200 bg-white text-sm text-slate-600 cursor-pointer">Todas las fechas</button>
            {(datos.importadas > 0 || conImportadas) && (
              <label className="flex items-center gap-2 text-xs text-slate-500 py-2 cursor-pointer">
                <input type="checkbox" checked={conImportadas} onChange={(e) => setConImportadas(e.target.checked)} />
                Incluir lo importado de Contífico ({datos.importadas.toLocaleString('es-EC')}, sin caja)
              </label>
            )}
          </div>
          {rangoInvertido && <p role="alert" className="text-xs text-rose-600">La fecha «desde» es posterior a la fecha «hasta».</p>}
          {datos.truncado && <p role="alert" className="text-xs text-amber-700">Hay demasiados documentos y no se muestran los más antiguos. Acota las fechas para verlos.</p>}
        </section>

        <div className="border border-slate-200 rounded-xl overflow-hidden">
          <label className="px-3 py-2.5 bg-slate-50 flex flex-wrap items-center gap-2 text-sm cursor-pointer">
            <input ref={todosRef} type="checkbox" disabled={!visibles.length || cargando} checked={todoMarcado} onChange={() => marcar(visibles, !todoMarcado)} />
            <span className="font-semibold">Marcar todas</span>
            <span className="text-xs text-slate-500 ml-auto">
              {cargando ? 'Cargando…' : `${visiblesMarcados} de ${visibles.length} marcadas · $${fmt(suma(visibles))} pendientes`}
            </span>
          </label>
          <div className="max-h-72 overflow-auto">
            <table className="tbl text-sm">
              <thead className="bg-slate-100 text-xs uppercase sticky top-0"><tr>
                <th className="px-2 py-2 w-8"><span className="sr-only">Marcar</span></th>
                <th className="px-2 py-2 text-left">Documento</th>
                <th className="px-2 py-2 text-left">Fecha</th>
                <th className="px-2 py-2 text-left">Caja</th>
                <th className="px-2 py-2 text-left">Cliente</th>
                <th className="px-2 py-2 text-right">Total doc.</th>
                <th className="px-2 py-2 text-right">Efectivo</th>
              </tr></thead>
              <tbody className={cargando ? 'opacity-50' : ''}>
                {visibles.slice(0, filas).map((i) => {
                  const k = claveDe(i);
                  const puesto = marcados.has(k);
                  return (
                    <tr key={k} onClick={() => marcar([i], !puesto)} className={`border-t cursor-pointer ${puesto ? 'bg-emerald-50/60' : ''}`}>
                      <td className="px-2 py-1 text-center">
                        <input type="checkbox" aria-label={`Marcar ${i.number || 'documento'}`} checked={puesto} onClick={(e) => e.stopPropagation()} onChange={() => marcar([i], !puesto)} />
                      </td>
                      <td className="px-2 py-1 font-mono text-xs whitespace-nowrap">
                        {i.number || '—'}
                        <span className="ml-1 text-[10px] uppercase text-slate-400">{ORIGEN[i.docModel]}</span>
                        {i.mixta && <span className="ml-1 text-[10px] uppercase text-amber-600" title="Venta con varias formas de pago: solo entra la parte en efectivo">mixta</span>}
                      </td>
                      <td className="px-2 py-1 text-xs whitespace-nowrap">{fmtDate(ecDayKey(i.docDate))}</td>
                      <td className="px-2 py-1 text-xs whitespace-nowrap">{nombres.get(i.caja) || '—'}</td>
                      <td className="px-2 py-1 text-xs">{i.party || '—'}</td>
                      <td className="px-2 py-1 text-right font-mono text-slate-500">{fmt(i.total)}</td>
                      <td className="px-2 py-1 text-right font-mono font-semibold">{fmt(i.amount)}</td>
                    </tr>
                  );
                })}
                {!cargando && !visibles.length && (
                  <tr><td colSpan={7} className="px-3 py-6 text-center text-slate-400">No hay efectivo pendiente de depositar con estos filtros.</td></tr>
                )}
              </tbody>
            </table>
            {visibles.length > filas && (
              <button type="button" onClick={() => setFilas((n) => n + FILAS * 2)} className="w-full py-2 text-xs text-emerald-700 bg-transparent border-0 border-t border-slate-100 cursor-pointer">
                Se ven {filas} de {visibles.length}. Mostrar más
              </button>
            )}
          </div>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-4 gap-3">
          <Field label="Fecha del depósito" required>
            <DateInput required value={form.date} onChange={(e) => setForm((f) => ({ ...f, date: e.target.value || '' }))} className="w-full border border-slate-200 rounded-xl px-3.5 py-2.5" />
          </Field>
          <Field label="Banco" required className="sm:col-span-2">
            <select required value={form.bankAccount} onChange={(e) => setForm({ ...form, bankAccount: e.target.value })} className="w-full border border-slate-200 rounded-xl px-3.5 py-2.5">
              <option value="">Seleccione…</option>
              {banks.map((b) => <option key={b._id} value={b._id}>{b.name}{b.bank ? ` — ${b.bank}` : ''}</option>)}
            </select>
          </Field>
          <Field label="N° de papeleta" required>
            <input required value={form.voucherNumber} onChange={(e) => setForm({ ...form, voucherNumber: e.target.value })} placeholder="El que entrega el banco" className="w-full border border-slate-200 rounded-xl px-3.5 py-2.5" />
          </Field>
          <Field label="Descripción" className="sm:col-span-4">
            <input value={form.description} onChange={(e) => setForm({ ...form, description: e.target.value })} placeholder="Ej: Depósito Caja 1 y Caja 3 del 28 de diciembre" className="w-full border border-slate-200 rounded-xl px-3.5 py-2.5" />
          </Field>
        </div>

        <section aria-label="Resumen del depósito" className="bg-emerald-50 border border-emerald-200 rounded-xl px-4 py-3 space-y-1.5">
          <div className="flex items-center justify-between gap-3">
            <span className="text-sm text-emerald-800">Total a depositar <span className="text-xs">({seleccion.length} documento{seleccion.length === 1 ? '' : 's'})</span></span>
            <span className="text-2xl font-bold text-emerald-800">${fmt(total)}</span>
          </div>
          {porCaja.length > 0 && (
            <ul className="m-0 p-0 list-none flex flex-wrap gap-x-5 gap-y-1 text-xs text-emerald-900">
              {porCaja.map((c) => <li key={c.id}><b>{c.nombre}</b>: ${fmt(c.total)} ({c.n})</li>)}
            </ul>
          )}
          {ocultos > 0 && (
            <p className="m-0 text-xs text-amber-800">
              {ocultos} de los documentos marcados no se ve{ocultos === 1 ? '' : 'n'} con el filtro actual y también entra{ocultos === 1 ? '' : 'n'} en el depósito.{' '}
              <button type="button" onClick={soloVisibles} className="underline bg-transparent border-none p-0 text-amber-800 cursor-pointer">Quitar</button>
            </p>
          )}
        </section>

        <div className="flex justify-end gap-2">
          <button type="button" onClick={onClose} className="px-4 py-2 bg-slate-200 rounded-xl">Cancelar</button>
          <button disabled={busy || cargando || !seleccion.length} className="px-4 py-2 bg-emerald-600 text-white rounded-xl shadow-sm shadow-emerald-600/20 disabled:opacity-50">
            {busy ? 'Registrando…' : 'Registrar depósito'}
          </button>
        </div>
      </form>
    </Modal>
  );
}
