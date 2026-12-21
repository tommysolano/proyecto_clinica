/**
 * VOLVER A FACTURAR EN MASA las facturas NO AUTORIZADAS (dic-2026).
 *
 * Tras el certificado vencido quedaron decenas de facturas rechazadas por el SRI, que solo
 * acepta la facturación inmediata. A una rechazada no se le cambia la fecha: la venta se
 * factura de nuevo con fecha de hoy y el siguiente número de su misma caja
 * (POST /invoices/:id/reissue). Se procesan una por una, con avance y el resultado de cada
 * una. Se detiene sola si el certificado sigue vencido o el SRI vuelve a rechazar la firma,
 * para no gastar números.
 */
import { useRef, useState } from 'react';
import api from '../api/axios';
import Modal from './Modal';

const money = (v) => `$${Number(v || 0).toFixed(2)}`;
const numeroDe = (inv) => (inv ? `${inv.estab}-${inv.ptoEmi}-${String(inv.secuencial).padStart(9, '0')}` : '');
// Errores que valen para TODAS: seguir solo gastaría números.
const CODIGOS_QUE_DETIENEN = ['CERTIFICADO_VENCIDO', 'CERTIFICADO_DE_OTRO_RUC'];
const ESTADO = {
  AUTORIZADO: ['Autorizada', 'text-emerald-700'],
  RECIBIDA: ['Pendiente de autorización', 'text-amber-700'],
  EN_PROCESO: ['Pendiente de autorización', 'text-amber-700'],
  EN_COLA: ['En cola (SRI no disponible)', 'text-amber-700'],
  NO_AUTORIZADO: ['No autorizada', 'text-red-700'],
  DEVUELTA: ['Devuelta por el SRI', 'text-red-700'],
  ERROR: ['Error', 'text-red-700'],
};

export default function RefacturarNoAutorizadas({ items, onClose, onDone }) {
  const [fase, setFase] = useState('confirmar'); // confirmar | procesando | fin
  const [resultados, setResultados] = useState([]);
  const [detenido, setDetenido] = useState('');
  const detener = useRef(false);
  const total = items.reduce((s, i) => s + Number(i.total || 0), 0);

  const procesar = async () => {
    setFase('procesando');
    detener.current = false;
    for (const item of items) {
      if (detener.current) { setDetenido('Detenido por el usuario.'); break; }
      let fila;
      let parar = '';
      try {
        const { data } = await api.post(`/invoices/${item._id}/reissue`);
        const inv = data?.invoice || data;
        fila = { ...item, estado: inv.estado, nuevo: numeroDe(inv), mensaje: data?.message && inv.estado !== 'AUTORIZADO' ? data.message : '' };
      } catch (err) {
        const d = err.response?.data || {};
        if (d.invoice) {
          fila = { ...item, estado: d.invoice.estado, nuevo: numeroDe(d.invoice), mensaje: d.message || d.invoice.errorUltimo || '' };
          if (/FIRMA INVALIDA/i.test(fila.mensaje)) parar = `El SRI volvió a rechazar la firma: ${fila.mensaje}. Revise el certificado antes de continuar.`;
        } else {
          fila = { ...item, estado: 'SIN_EMITIR', nuevo: '', mensaje: d.message || d.error || err.message || 'No se pudo volver a facturar' };
          if (CODIGOS_QUE_DETIENEN.includes(d.code)) parar = d.message;
        }
      }
      setResultados((r) => [...r, fila]);
      if (parar) { setDetenido(parar); break; }
    }
    setFase('fin');
  };

  const cerrar = () => {
    if (fase === 'procesando') return; // se termina la que está en curso: usar «Detener»
    if (fase === 'fin') onDone?.();
    onClose();
  };

  const cuenta = (pred) => resultados.filter(pred).length;
  const autorizadas = cuenta((r) => r.estado === 'AUTORIZADO');
  const pendientes = cuenta((r) => ['RECIBIDA', 'EN_PROCESO', 'EN_COLA'].includes(r.estado));
  const fallidas = resultados.length - autorizadas - pendientes;
  const avance = items.length ? Math.round((resultados.length / items.length) * 100) : 0;

  return (
    <Modal isOpen onClose={cerrar} title="Volver a facturar con fecha de hoy" size="lg">
      {fase === 'confirmar' && (
        <div className="space-y-4 text-sm text-slate-700">
          <p>
            Se volverán a facturar <b>{items.length}</b> venta{items.length === 1 ? '' : 's'} con factura no autorizada,
            por <b>{money(total)}</b>.
          </p>
          <ul className="list-disc pl-5 space-y-1 text-slate-600">
            <li>Cada venta recibe una factura <b>nueva</b>, con fecha de hoy y el siguiente número de la <b>misma caja</b> que la emitió.</li>
            <li>Se firma con el certificado cargado ahora. Si sigue vencido, no se emite ninguna y no se gasta ningún número.</li>
            <li>La factura rechazada queda en el listado como constancia, enlazada a la nueva.</li>
            <li>La venta, la caja y las comisiones no cambian. El cliente recibe por correo la factura nueva.</li>
          </ul>
          <div className="flex justify-end gap-2 pt-2">
            <button type="button" onClick={cerrar} className="px-4 py-2 border border-slate-200 rounded-lg text-sm text-slate-600 hover:bg-slate-50 cursor-pointer bg-white">
              Cancelar
            </button>
            <button type="button" onClick={procesar} disabled={!items.length}
              className="px-4 py-2 bg-emerald-600 hover:bg-emerald-700 text-white rounded-lg text-sm font-medium disabled:opacity-50 cursor-pointer border-none">
              Volver a facturar ({items.length})
            </button>
          </div>
        </div>
      )}

      {fase !== 'confirmar' && (
        <div className="space-y-4 text-sm">
          <div>
            <div className="flex justify-between text-xs text-slate-500 mb-1">
              <span>{resultados.length} de {items.length}</span>
              <span>{avance}%</span>
            </div>
            <div className="h-2 rounded-full bg-slate-100 overflow-hidden">
              <div className="h-full bg-emerald-500 transition-all" style={{ width: `${avance}%` }} />
            </div>
          </div>
          {fase === 'fin' && (
            <p className="text-slate-700">
              <b className="text-emerald-700">{autorizadas}</b> autorizada{autorizadas === 1 ? '' : 's'}
              {pendientes > 0 && <> · <b className="text-amber-700">{pendientes}</b> pendiente{pendientes === 1 ? '' : 's'} del SRI (se consultan solas)</>}
              {fallidas > 0 && <> · <b className="text-red-700">{fallidas}</b> sin autorizar</>}
              {resultados.length < items.length && <> · {items.length - resultados.length} sin procesar</>}
            </p>
          )}
          {detenido && <p className="rounded-xl border border-red-200 bg-red-50 p-3 text-red-800">{detenido}</p>}
          <div className="max-h-80 overflow-y-auto border border-slate-100 rounded-xl">
            <table className="w-full text-xs">
              <thead className="bg-slate-50 text-slate-500 sticky top-0"><tr>
                <th className="px-3 py-2 text-left">Factura rechazada</th><th className="px-3 py-2 text-left">Cliente</th>
                <th className="px-3 py-2 text-left">Factura nueva</th><th className="px-3 py-2 text-left">Resultado</th>
              </tr></thead>
              <tbody>
                {resultados.map((r) => {
                  const [etiqueta, color] = ESTADO[r.estado] || ['No se emitió', 'text-red-700'];
                  return (
                    <tr key={r._id} className="border-t border-slate-100 align-top">
                      <td className="px-3 py-2 font-mono">{r.numero}</td>
                      <td className="px-3 py-2">{r.cliente}</td>
                      <td className="px-3 py-2 font-mono">{r.nuevo || '—'}</td>
                      <td className={`px-3 py-2 ${color}`}>{etiqueta}{r.mensaje && <span className="block text-slate-500">{r.mensaje}</span>}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          <div className="flex justify-end gap-2">
            {fase === 'procesando' ? (
              <button type="button" onClick={() => { detener.current = true; }}
                className="px-4 py-2 border border-red-200 text-red-700 rounded-lg text-sm hover:bg-red-50 cursor-pointer bg-white">
                Detener
              </button>
            ) : (
              <button type="button" onClick={cerrar}
                className="px-4 py-2 bg-emerald-600 hover:bg-emerald-700 text-white rounded-lg text-sm font-medium cursor-pointer border-none">
                Cerrar
              </button>
            )}
          </div>
        </div>
      )}
    </Modal>
  );
}
