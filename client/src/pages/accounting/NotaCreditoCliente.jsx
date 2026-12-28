import { useState } from 'react';
import toast from 'react-hot-toast';
import { HiOutlineExclamationTriangle } from 'react-icons/hi2';
import api from '../../api/axios';
import Modal from '../../components/Modal';
import Field from '../../components/Field';
import Spinner from '../../components/Spinner';
import NumericInput from '../../components/NumericInput';
import BuscadorDocumento from './BuscadorDocumento';
import { fmt } from './_utils';

const r2 = (n) => Math.round(Number(n || 0) * 100 + 1e-7) / 100;

const pctDe = (pedido) => Math.min(Math.max(Number(pedido?.descuento) || 0, 0), 100);
/** Se eligió otro precio de la lista u otro descuento que los cobrados. */
const cambioPrecio = (linea, pedido) => !!pedido && (pedido.precio !== 0 || Math.abs(pctDe(pedido) - linea.descuento) > 0.004);

/**
 * Mismo cálculo que el servidor (services/creditNotes: valoresDe y valoresConPrecio), que es
 * el que manda. Devolución: las unidades al precio elegido. Corregir precio: la diferencia.
 */
function valores(linea, pedido, soloPrecio) {
  const cantidad = Number(pedido?.cantidad) || 0;
  let { base, iva } = linea;
  if (cantidad < linea.disponible) {
    base = Math.min(linea.base, r2(linea.base * cantidad / linea.disponible));
    iva = Math.min(linea.iva, r2(base * linea.taxRate / 100));
  }
  if (!cambioPrecio(linea, pedido)) return soloPrecio ? { base: 0, iva: 0 } : { base, iva };
  const antes = r2(base + iva);
  const { precio, conIva } = linea.precios[pedido.precio];
  const bruto = r2(precio * cantidad);
  const neto = r2(bruto - r2(bruto * pctDe(pedido) / 100));
  const nuevo = conIva ? neto : r2(neto + r2(neto * linea.taxRate / 100));
  if (nuevo > antes + 0.009) return { base: 0, iva: 0, excede: `Es más de lo cobrado ($${fmt(antes)}).` };
  const total = soloPrecio ? r2(antes - nuevo) : nuevo;
  if (Math.abs(total - antes) < 0.005) return { base, iva };
  const parte = Math.max(0, Math.min(base, r2(total / (1 + linea.taxRate / 100))));
  return { base: parte, iva: Math.max(0, Math.min(iva, r2(total - parte))) };
}

const TIPOS = [
  { id: 'DEVOLUCION', titulo: 'Devolución', detalle: 'Se da de baja lo que se vendió.' },
  { id: 'PRECIO', titulo: 'Corregir precio', detalle: 'Se acredita la diferencia. El paciente conserva lo que compró.' },
];

const Dato = ({ label, children }) => (
  <div>
    <div className="text-[11px] uppercase tracking-wide text-slate-400">{label}</div>
    <div className="text-sm text-slate-800 break-words">{children || '—'}</div>
  </div>
);

/** Qué pasa con lo vendido en la línea, en palabras. */
function Baja({ linea, pedido, onInventario }) {
  const avisos = [];
  if (linea.sesiones) avisos.push(`Sesiones sin usar: ${linea.sesiones.libres} de ${linea.sesiones.total}. Se quitan solo las que no usó.`);
  if (linea.guardado) avisos.push(`Guardado en la clínica: ${linea.guardado.quedan}. Se le quita lo que no se haya aplicado.`);
  if (linea.inventario.aviso) avisos.push(linea.inventario.aviso);
  return (
    <div className="space-y-1">
      {linea.inventario.puede && (
        <label className="inline-flex items-center gap-2 text-xs text-slate-700">
          <input type="checkbox" checked={pedido.alInventario} onChange={(e) => onInventario(e.target.checked)} />
          Vuelve al inventario
        </label>
      )}
      {avisos.map((a) => <p key={a} className="text-[11px] text-slate-500">{a}</p>)}
    </div>
  );
}

/**
 * NOTA DE CRÉDITO A UN CLIENTE (dic-2026): se elige la factura y todo se llena solo. No se
 * escribe ningún número: lo pone el sistema al enviarla al SRI.
 */
export default function NotaCreditoCliente({ isOpen, onClose, onDone }) {
  const [datos, setDatos] = useState(null);
  const [pedido, setPedido] = useState({});
  const [motivo, setMotivo] = useState('');
  const [tipo, setTipo] = useState('DEVOLUCION');
  const [cargando, setCargando] = useState(false);
  const [enviando, setEnviando] = useState(false);

  const limpiar = () => { setDatos(null); setPedido({}); setMotivo(''); setTipo('DEVOLUCION'); };
  const cerrar = () => { if (enviando) return; limpiar(); onClose(); };

  const elegir = async (factura) => {
    setCargando(true);
    try {
      const { data } = await api.get(`/credit-debit-notes/facturas/${factura._id}`);
      setDatos(data);
      setPedido(Object.fromEntries(data.lineas.map((l) => [l.index, { cantidad: l.disponible, alInventario: l.inventario.porDefecto, precio: 0, descuento: l.descuento || '' }])));
    } catch (e) {
      toast.error(e.response?.data?.message || 'No se pudo abrir la factura');
    } finally { setCargando(false); }
  };

  const cambiar = (index, cambio) => setPedido((p) => ({ ...p, [index]: { ...p[index], ...cambio } }));
  const soloPrecio = tipo === 'PRECIO';
  const lineas = (datos?.lineas || []).map((l) => ({ ...l, ...valores(l, pedido[l.index], soloPrecio) }));
  const excede = lineas.some((l) => l.excede);
  const subtotal = r2(lineas.reduce((s, l) => s + l.base, 0));
  const iva = r2(lineas.reduce((s, l) => s + l.iva, 0));
  const total = r2(subtotal + iva);
  const aLaDeuda = Math.min(total, datos?.saldoPendiente || 0);
  const aFavor = r2(total - aLaDeuda);

  const emitir = async (e) => {
    e.preventDefault();
    const { invoice, comprador } = datos;
    if (!window.confirm(`Se enviará al SRI una nota de crédito de $${fmt(total)} a nombre de ${comprador.nombre}, por la factura ${invoice.numero}. ¿Continuar?`)) return;
    setEnviando(true);
    try {
      const { data } = await api.post(`/credit-debit-notes/facturas/${invoice._id}`, {
        motivo,
        tipo,
        lineas: datos.lineas.map((l) => {
          const p = pedido[l.index];
          const { nombre, precio } = l.precios[p.precio];
          return {
            index: l.index, cantidad: Number(p.cantidad) || 0, alInventario: !!p.alInventario,
            precio: cambioPrecio(l, p) ? { nombre, precio, descuento: pctDe(p) } : undefined,
          };
        }),
      }, { timeout: 90000 });
      if (data.note.estado === 'AUTORIZADO') toast.success(`${data.message} N.º ${data.note.serie}`);
      else toast(data.message, { icon: '⚠️', duration: 9000 });
      limpiar();
      onClose();
      onDone();
    } catch (err) {
      toast.error(err.response?.data?.message || 'No se recibió respuesta. Revisa la lista antes de volver a intentarlo.', { duration: 8000 });
      if (!err.response) onDone();
    } finally { setEnviando(false); }
  };

  return (
    <Modal isOpen={isOpen} onClose={cerrar} title="Nota de crédito a un cliente" size="2xl">
      {!datos && !cargando && (
        <BuscadorDocumento
          url="/credit-debit-notes/facturas"
          label="Busque la factura por cliente o por número"
          placeholder="Nombre o cédula del cliente, o número de factura"
          vacio="No hay facturas autorizadas con esa búsqueda."
          onPick={elegir}
          render={(f) => ({
            titulo: `${f.numero} · ${f.cliente || 'Sin nombre'}`,
            detalle: [f.fecha, f.identificacion, f.sucursal, f.acreditado > 0 && `ya acreditado $${fmt(f.acreditado)}`].filter(Boolean).join(' · '),
            valor: `$${fmt(f.total)}`,
          })}
        />
      )}
      {cargando && <div className="py-10 flex justify-center"><Spinner className="h-6 w-6" /></div>}
      {datos && (
        <form onSubmit={emitir} className="space-y-5">
          <section className="grid sm:grid-cols-2 lg:grid-cols-4 gap-3 bg-slate-50 rounded-xl p-4">
            <div className="sm:col-span-2"><Dato label="Cliente"><b>{datos.comprador.nombre}</b></Dato></div>
            <Dato label="Cédula / RUC">{datos.comprador.identificacion}</Dato>
            <Dato label="Correo">{datos.comprador.email}</Dato>
            <Dato label="Factura"><span className="font-mono">{datos.invoice.numero}</span></Dato>
            <Dato label="Fecha de la factura">{datos.invoice.fechaEmision}</Dato>
            <Dato label="Total de la factura">${fmt(datos.invoice.total)}</Dato>
            <Dato label="Sucursal">{datos.invoice.sucursal}</Dato>
            {datos.acreditado > 0 && (
              <p className="sm:col-span-2 lg:col-span-4 text-xs text-amber-700">
                Ya tiene notas de crédito por ${fmt(datos.acreditado)} ({datos.notas.map((n) => n.serie || 'sin número').join(', ')}). Quedan ${fmt(datos.disponible)}.
              </p>
            )}
            <button type="button" onClick={limpiar} disabled={enviando} className="justify-self-start text-sm text-emerald-700 hover:underline">Elegir otra factura</button>
          </section>

          {datos.bloqueo ? (
            <p className="flex items-center gap-2 text-sm text-rose-700"><HiOutlineExclamationTriangle className="w-5 h-5 shrink-0" /> {datos.bloqueo}</p>
          ) : (
            <>
              <div role="radiogroup" aria-label="Tipo de nota de crédito" className="grid sm:grid-cols-2 gap-3">
                {TIPOS.map((t) => (
                  <label key={t.id} className={`flex items-start gap-2 rounded-xl border px-4 py-3 cursor-pointer ${tipo === t.id ? 'border-emerald-500 bg-emerald-50' : 'border-slate-200'}`}>
                    <input type="radio" name="tipo-nota" className="mt-1" checked={tipo === t.id} onChange={() => setTipo(t.id)} />
                    <span>
                      <span className="block text-sm font-semibold text-slate-800">{t.titulo}</span>
                      <span className="block text-xs text-slate-500">{t.detalle}</span>
                    </span>
                  </label>
                ))}
              </div>
              <div className="overflow-x-auto">
                <table className="tbl">
                  <thead className="bg-slate-100 text-xs"><tr>
                    <th className="px-2 sm:px-3 py-2 text-left">Producto o servicio</th>
                    <th className="px-2 sm:px-3 py-2 text-right hidden sm:table-cell">Facturado</th>
                    <th className="px-2 sm:px-3 py-2 text-right">{soloPrecio ? 'Cantidad' : 'Se da de baja'}</th>
                    <th className="px-2 sm:px-3 py-2 text-right">{soloPrecio ? 'Precio correcto' : 'Precio'}</th>
                    <th className="px-2 sm:px-3 py-2 text-right">Descuento %</th>
                    <th className="px-2 sm:px-3 py-2 text-right hidden sm:table-cell">IVA</th>
                    <th className="px-2 sm:px-3 py-2 text-right">{soloPrecio ? 'Diferencia' : 'Valor'}</th>
                  </tr></thead>
                  <tbody>
                    {lineas.map((l) => (
                      <tr key={l.index} className="border-t align-top">
                        <td className="px-2 sm:px-3 py-2">
                          <div className="text-sm text-slate-800">{l.name}</div>
                          {!soloPrecio && l.disponible > 0 && Number(pedido[l.index]?.cantidad) > 0 && (
                            <Baja linea={l} pedido={pedido[l.index]} onInventario={(v) => cambiar(l.index, { alInventario: v })} />
                          )}
                        </td>
                        <td className="px-2 sm:px-3 py-2 text-right text-sm hidden sm:table-cell">{l.quantity}</td>
                        <td className="px-2 sm:px-3 py-2 text-right">
                          {l.disponible > 0 ? (
                            <NumericInput
                              aria-label={`Cantidad de ${l.name}`}
                              value={pedido[l.index]?.cantidad ?? ''}
                              onChange={(e) => cambiar(l.index, { cantidad: e.target.value === '' ? '' : Math.min(Number(e.target.value), l.disponible) })}
                              className="w-20 border border-slate-200 rounded-lg px-2 py-1.5 text-right"
                            />
                          ) : <span className="text-xs text-slate-400">Ya acreditado</span>}
                        </td>
                        <td className="px-2 sm:px-3 py-2 text-right">
                          {l.disponible > 0 && (
                            <select
                              aria-label={`Precio de ${l.name}`}
                              value={pedido[l.index]?.precio ?? 0}
                              onChange={(e) => cambiar(l.index, { precio: Number(e.target.value) })}
                              className="w-64 border border-slate-200 rounded-lg px-2 py-1.5 text-sm bg-white text-right"
                            >
                              {l.precios.map((p, i) => <option key={i} value={i}>{p.nombre} — ${fmt(p.precio)}{!p.conIva && l.taxRate > 0 ? ' + IVA' : ''}</option>)}
                            </select>
                          )}
                        </td>
                        <td className="px-2 sm:px-3 py-2 text-right">
                          {l.disponible > 0 && (
                            <NumericInput
                              aria-label={`Descuento en porcentaje de ${l.name}`}
                              placeholder="0"
                              value={pedido[l.index]?.descuento ?? ''}
                              onChange={(e) => cambiar(l.index, { descuento: e.target.value === '' ? '' : Math.min(Number(e.target.value), 100) })}
                              className="w-16 border border-slate-200 rounded-lg px-2 py-1.5 text-right"
                            />
                          )}
                        </td>
                        <td className="px-2 sm:px-3 py-2 text-right text-sm hidden sm:table-cell">{l.taxRate}%</td>
                        <td className="px-2 sm:px-3 py-2 text-right font-mono text-sm">
                          {fmt(l.base)}
                          {l.excede && <span className="block font-sans text-[11px] text-rose-600">{l.excede}</span>}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>

              <div className="grid md:grid-cols-2 gap-5">
                <Field label="Motivo" required>
                  <textarea
                    required minLength={5} maxLength={300} rows={3} value={motivo} onChange={(e) => setMotivo(e.target.value)}
                    placeholder={`Sale impreso en la nota. Ej.: ${soloPrecio ? 'se cobró el precio normal y correspondía el precio con descuento' : 'el paciente no se realizó el servicio'}`}
                    className="w-full border border-slate-200 rounded-xl px-3.5 py-2.5"
                  />
                </Field>
                <div className="text-sm space-y-1 self-end">
                  <div className="flex justify-between"><span>Subtotal</span><span className="font-mono">{fmt(subtotal)}</span></div>
                  <div className="flex justify-between"><span>IVA</span><span className="font-mono">{fmt(iva)}</span></div>
                  <div className="flex justify-between font-bold text-base border-t pt-1"><span>Total de la nota</span><span className="font-mono">${fmt(total)}</span></div>
                </div>
              </div>

              {total > 0 && (
                <ul className="text-sm text-slate-700 bg-emerald-50 rounded-xl px-4 py-3 space-y-1">
                  {aLaDeuda > 0 && <li>${fmt(aLaDeuda)} baja lo que el cliente todavía debe de esta factura.</li>}
                  {aFavor > 0 && (datos.paciente
                    ? <li>${fmt(aFavor)} ya pagados quedan como saldo a favor de <b>{datos.paciente.nombre}</b>.</li>
                    : <li>${fmt(aFavor)} ya pagados quedan en la cuenta Anticipos de clientes. La venta no tiene un paciente a quien dejarle el saldo.</li>)}
                  <li>El número de la nota lo asigna el sistema al enviarla al SRI, con fecha de hoy.</li>
                </ul>
              )}

              <div className="flex justify-end gap-2">
                <button type="button" onClick={cerrar} disabled={enviando} className="px-4 py-2 bg-slate-200 rounded-xl">Cancelar</button>
                <button disabled={enviando || total <= 0 || excede} className="px-4 py-2 bg-emerald-600 text-white rounded-xl shadow-sm shadow-emerald-600/20 disabled:opacity-50 inline-flex items-center gap-2">
                  {enviando && <Spinner className="h-4 w-4" />}{enviando ? 'Enviando al SRI…' : 'Emitir nota de crédito'}
                </button>
              </div>
            </>
          )}
        </form>
      )}
    </Modal>
  );
}
