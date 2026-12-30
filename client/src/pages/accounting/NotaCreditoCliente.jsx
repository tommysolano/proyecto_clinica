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
import { vatRateOptions } from '../../constants/vatRates';
import { r2, tocada, valores } from './notaCreditoValores';

const Dato = ({ label, children }) => (
  <div>
    <div className="text-[11px] uppercase tracking-wide text-slate-400">{label}</div>
    <div className="text-sm text-slate-800 break-words">{children || '—'}</div>
  </div>
);

/** Hay algo que quitarle al paciente (sesiones, guardado) o que devolver al inventario. */
const dejoAlgo = (linea) => !!(linea.sesiones?.libres || linea.guardado?.quedan || linea.inventario.puede);

/** Qué pasa con lo vendido en la línea, en palabras. */
function Baja({ linea, pedido, onCambio }) {
  const avisos = [];
  const elegir = linea.menor && dejoAlgo(linea);
  const seDaDeBaja = !linea.menor || (elegir && pedido.conserva === false);
  if (seDaDeBaja) {
    if (linea.sesiones) avisos.push(`Sesiones sin usar: ${linea.sesiones.libres} de ${linea.sesiones.total}. Se quitan solo las que no usó.`);
    if (linea.guardado) avisos.push(`Guardado en la clínica: ${linea.guardado.quedan}. Se le quita lo que no se haya aplicado.`);
    if (linea.inventario.aviso) avisos.push(linea.inventario.aviso);
  }
  return (
    <div className="space-y-1">
      {elegir && (
        <fieldset className="mt-1 space-y-1 rounded-lg bg-amber-50 px-2.5 py-2 text-xs text-slate-700">
          <legend className="sr-only">Qué pasa con {linea.name}</legend>
          <p className="font-medium">Se acredita menos de lo cobrado. ¿Qué pasa con lo que compró?</p>
          {[[true, 'Lo conserva: solo se acredita el valor'], [false, 'Se da de baja']].map(([valor, texto]) => (
            <label key={texto} className="flex items-center gap-2">
              <input type="radio" required name={`conserva-${linea.index}`} checked={pedido.conserva === valor} onChange={() => onCambio({ conserva: valor })} />
              {texto}
            </label>
          ))}
        </fieldset>
      )}
      {seDaDeBaja && linea.inventario.puede && (
        <label className="inline-flex items-center gap-2 text-xs text-slate-700">
          <input type="checkbox" checked={pedido.alInventario} onChange={(e) => onCambio({ alInventario: e.target.checked })} />
          Vuelve al inventario
        </label>
      )}
      {avisos.map((a) => <p key={a} className="text-[11px] text-slate-500">{a}</p>)}
      {Number(pedido.tarifa) !== linea.taxRate && (
        <p className="text-[11px] text-amber-700">La factura se emitió con {linea.taxRate}% de IVA.</p>
      )}
    </div>
  );
}

const CAMPO = 'border border-slate-200 rounded-lg px-2 py-1.5 text-right text-sm bg-white';

/** Precio unitario sin IVA: se escribe o se elige de los precios de la ficha del producto. */
function Precio({ linea, pedido, onCambio }) {
  const opciones = [{ nombre: 'Facturado', precio: linea.precio }, ...linea.precios];
  return (
    <div className="inline-flex">
      <NumericInput
        aria-label={`Precio unitario de ${linea.name}`}
        value={pedido.precio}
        onChange={(e) => onCambio({ precio: e.target.value })}
        className={`${CAMPO} w-24 rounded-r-none`}
      />
      {/* Solo se ve la flecha: la lista se abre con los precios y su nombre. */}
      <select
        aria-label={`Elegir un precio de ${linea.name}`}
        title="Precios del producto"
        value=""
        onChange={(e) => onCambio({ precio: opciones[Number(e.target.value)].precio })}
        className="w-7 border border-l-0 border-slate-200 rounded-r-lg bg-slate-50 px-1 text-sm cursor-pointer"
      >
        <option value="" disabled hidden />
        {opciones.map((o, i) => <option key={i} value={i}>{o.nombre} — ${o.precio.toFixed(Number.isInteger(r2(o.precio * 100)) && r2(o.precio) === o.precio ? 2 : 4)}</option>)}
      </select>
    </div>
  );
}

/**
 * NOTA DE CRÉDITO A UN CLIENTE (dic-2026): se elige la factura y todo se llena solo. No se
 * escribe ningún número: lo pone el sistema al enviarla al SRI. El precio, el descuento y el
 * IVA vienen de la factura y se pueden cambiar en cada línea.
 *
 * Con varias líneas, ninguna viene elegida (30-12-2026): al venir todas, se emitieron notas por
 * la factura entera cuando solo se quería acreditar un producto.
 */
export default function NotaCreditoCliente({ isOpen, onClose, onDone }) {
  const [datos, setDatos] = useState(null);
  const [pedido, setPedido] = useState({});
  const [motivo, setMotivo] = useState('');
  const [cargando, setCargando] = useState(false);
  const [enviando, setEnviando] = useState(false);

  const limpiar = () => { setDatos(null); setPedido({}); setMotivo(''); };
  const cerrar = () => { if (enviando) return; limpiar(); onClose(); };

  const elegir = async (factura) => {
    setCargando(true);
    try {
      const { data } = await api.get(`/credit-debit-notes/facturas/${factura._id}`);
      setDatos(data);
      const unica = data.lineas.filter((l) => l.disponible > 0).length === 1;
      setPedido(Object.fromEntries(data.lineas.map((l) => [l.index, {
        cantidad: unica ? l.disponible : '', precio: l.precio, descuento: l.descuento, tarifa: l.taxRate,
        alInventario: l.inventario.porDefecto, conserva: null,
      }])));
    } catch (e) {
      toast.error(e.response?.data?.message || 'No se pudo abrir la factura');
    } finally { setCargando(false); }
  };

  const cambiar = (index, cambio) => setPedido((p) => ({ ...p, [index]: { ...p[index], ...cambio } }));
  /** Cambiar el precio, el descuento o el IVA de una línea sin cantidad también la elige. */
  const cambiarValor = (linea, cambio) => cambiar(linea.index, {
    ...cambio, ...(!Number(pedido[linea.index].cantidad) && { cantidad: linea.disponible }),
  });
  const elegirTodo = () => setPedido((p) => Object.fromEntries(datos.lineas.map((l) => [l.index, { ...p[l.index], cantidad: l.disponible }])));
  const lineas = (datos?.lineas || []).map((l) => ({ ...l, ...valores(l, pedido[l.index]) }));
  const subtotal = r2(lineas.reduce((s, l) => s + l.base, 0));
  const iva = r2(lineas.reduce((s, l) => s + l.iva, 0));
  const total = r2(subtotal + iva);
  // El tope es la factura, no cada línea.
  const excede = !!datos && r2(total - datos.disponible) > 0.009;
  const aLaDeuda = Math.min(total, datos?.saldoPendiente || 0);
  const aFavor = r2(total - aLaDeuda);
  const acreditables = lineas.filter((l) => l.disponible > 0);
  const elegidas = acreditables.filter((l) => Number(pedido[l.index].cantidad) > 0);

  const emitir = async (e) => {
    e.preventDefault();
    const { invoice, comprador } = datos;
    const detalle = elegidas.map((l) => `• ${pedido[l.index].cantidad} × ${l.name}: $${fmt(r2(l.base + l.iva))}`).join('\n');
    const alcance = r2(total - invoice.total) === 0 ? 'por TODA la factura' : 'por una parte de la factura';
    if (!window.confirm(`Se enviará al SRI una nota de crédito de $${fmt(total)} a nombre de ${comprador.nombre}, ${alcance} ${invoice.numero} ($${fmt(invoice.total)}):\n\n${detalle}\n\n¿Continuar?`)) return;
    setEnviando(true);
    try {
      const { data } = await api.post(`/credit-debit-notes/facturas/${invoice._id}`, {
        motivo,
        lineas: lineas.map((l) => {
          const p = pedido[l.index];
          return {
            index: l.index, cantidad: Number(p.cantidad) || 0, alInventario: !!p.alInventario,
            // Si no dejó nada que quitar, basta con acreditar el valor.
            conserva: l.menor && (!dejoAlgo(l) || p.conserva === true),
            cambio: tocada(l, p) ? { precio: Number(p.precio) || 0, descuento: Number(p.descuento) || 0, tarifa: Number(p.tarifa) } : undefined,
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
              {acreditables.length > 1 && (
                <div className="flex flex-wrap items-center justify-between gap-2 text-sm text-slate-600">
                  <p>Escriba la cantidad solo en lo que se va a acreditar. Elegidos: {elegidas.length} de {acreditables.length}.</p>
                  <button type="button" onClick={elegirTodo} disabled={enviando} className="text-emerald-700 hover:underline">Acreditar toda la factura</button>
                </div>
              )}
              <div className="overflow-x-auto">
                <table className="tbl">
                  <thead className="bg-slate-100 text-xs"><tr>
                    <th className="px-2 sm:px-3 py-2 text-left">Producto o servicio</th>
                    <th className="px-2 sm:px-3 py-2 text-right hidden sm:table-cell">Facturado</th>
                    <th className="px-2 sm:px-3 py-2 text-right">Se da de baja</th>
                    <th className="px-2 sm:px-3 py-2 text-right" title="Sin IVA">Precio unit.</th>
                    <th className="px-2 sm:px-3 py-2 text-right">Desc. %</th>
                    <th className="px-2 sm:px-3 py-2 text-right">Descuento</th>
                    <th className="px-2 sm:px-3 py-2 text-right">IVA</th>
                    <th className="px-2 sm:px-3 py-2 text-right">Valor</th>
                  </tr></thead>
                  <tbody>
                    {lineas.map((l) => (
                      <tr key={l.index} className="border-t align-top">
                        <td className="px-2 sm:px-3 py-2">
                          <div className="text-sm text-slate-800">{l.name}</div>
                          {l.disponible > 0 && Number(pedido[l.index]?.cantidad) > 0 && (
                            <Baja linea={l} pedido={pedido[l.index]} onCambio={(c) => cambiar(l.index, c)} />
                          )}
                        </td>
                        <td className="px-2 sm:px-3 py-2 text-right text-sm hidden sm:table-cell">{l.quantity}</td>
                        <td className="px-2 sm:px-3 py-2 text-right">
                          {l.disponible > 0 ? (
                            <NumericInput
                              aria-label={`Cantidad de ${l.name}`}
                              placeholder="0"
                              value={pedido[l.index]?.cantidad ?? ''}
                              onChange={(e) => cambiar(l.index, { cantidad: e.target.value === '' ? '' : Math.min(Number(e.target.value), l.disponible) })}
                              className="w-20 border border-slate-200 rounded-lg px-2 py-1.5 text-right"
                            />
                          ) : <span className="text-xs text-slate-400">Ya acreditado</span>}
                        </td>
                        {l.disponible > 0 ? (
                          <>
                            <td className="px-2 sm:px-3 py-2 text-right whitespace-nowrap">
                              <Precio linea={l} pedido={pedido[l.index]} onCambio={(c) => cambiarValor(l, c)} />
                            </td>
                            <td className="px-2 sm:px-3 py-2 text-right">
                              <NumericInput
                                aria-label={`Descuento en porcentaje de ${l.name}`}
                                value={pedido[l.index].descuento}
                                onChange={(e) => cambiarValor(l, { descuento: Number(e.target.value) > 100 ? 100 : e.target.value })}
                                className={`${CAMPO} w-16`}
                              />
                            </td>
                            <td className="px-2 sm:px-3 py-2 text-right font-mono text-sm">{fmt(l.descuentoValor)}</td>
                            <td className="px-2 sm:px-3 py-2 text-right">
                              <select
                                aria-label={`IVA de ${l.name}`}
                                value={pedido[l.index].tarifa}
                                onChange={(e) => cambiarValor(l, { tarifa: Number(e.target.value) })}
                                className={`${CAMPO} w-20`}
                              >
                                {vatRateOptions(l.taxRate).map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
                              </select>
                            </td>
                          </>
                        ) : <td colSpan={4} />}
                        <td className="px-2 sm:px-3 py-2 text-right font-mono text-sm">{fmt(l.base)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>

              <div className="grid md:grid-cols-2 gap-5">
                <Field label="Motivo" required>
                  <textarea
                    required minLength={5} maxLength={300} rows={3} value={motivo} onChange={(e) => setMotivo(e.target.value)}
                    placeholder="Sale impreso en la nota. Ej.: el paciente no se realizó el servicio"
                    className="w-full border border-slate-200 rounded-xl px-3.5 py-2.5"
                  />
                </Field>
                <div className="text-sm space-y-1 self-end">
                  <div className="flex justify-between"><span>Subtotal</span><span className="font-mono">{fmt(subtotal)}</span></div>
                  <div className="flex justify-between"><span>IVA</span><span className="font-mono">{fmt(iva)}</span></div>
                  <div className="flex justify-between font-bold text-base border-t pt-1"><span>Total de la nota</span><span className="font-mono">${fmt(total)}</span></div>
                  {excede && (
                    <p role="alert" className="text-xs text-rose-600">La nota pasa de lo que queda por acreditar de la factura (${fmt(datos.disponible)}). Baje algún precio o cantidad.</p>
                  )}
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
