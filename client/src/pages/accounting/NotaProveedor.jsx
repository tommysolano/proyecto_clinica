import { useState } from 'react';
import toast from 'react-hot-toast';
import api from '../../api/axios';
import Modal from '../../components/Modal';
import Field from '../../components/Field';
import DateInput from '../../components/DateInput';
import NumericInput from '../../components/NumericInput';
import { todayEc } from '../../utils/date';
import BuscadorDocumento from './BuscadorDocumento';
import { fmt, fmtDate } from './_utils';

const INPUT = 'w-full border border-slate-200 rounded-xl px-3.5 py-2.5';
const vacia = () => ({ kind: 'NC', numero: '', autorizacion: '', fecha: todayEc(), motivo: '', subtotal: '', ivaRate: 15 });

/**
 * NOTA QUE ENVÍA UN PROVEEDOR: es un documento de él, así que aquí sí se copia su número.
 * Se elige la compra a la que corresponde.
 */
export default function NotaProveedor({ isOpen, onClose, onDone }) {
  const [compra, setCompra] = useState(null);
  const [form, setForm] = useState(vacia);
  const [guardando, setGuardando] = useState(false);
  const poner = (c) => setForm((f) => ({ ...f, ...c }));
  const cerrar = () => { if (guardando) return; setCompra(null); setForm(vacia()); onClose(); };

  const subtotal = Number(form.subtotal) || 0;
  const iva = Math.round(subtotal * form.ivaRate + 1e-7) / 100;
  const total = Math.round((subtotal + iva) * 100) / 100;

  const guardar = async (e) => {
    e.preventDefault();
    const m = form.numero.trim().match(/^(\d{3})-?(\d{3})-?(\d{1,9})$/);
    if (!m) { toast.error('El número de la nota tiene la forma 001-001-000000123'); return; }
    setGuardando(true);
    try {
      await api.post('/credit-debit-notes', {
        kind: form.kind, direction: 'RECIBIDA', refModel: 'PurchaseInvoice', refDoc: compra._id,
        estab: m[1], ptoEmi: m[2], secuencial: m[3].padStart(9, '0'), autorizacion: form.autorizacion.trim(),
        fechaEmision: form.fecha, motivo: form.motivo.trim(), subtotal, iva, total, ivaRate: form.ivaRate,
        items: [{ descripcion: form.motivo.trim(), cantidad: 1, base: subtotal, iva }],
      });
      toast.success('Nota del proveedor registrada');
      setCompra(null); setForm(vacia());
      onClose();
      onDone();
    } catch (err) {
      toast.error(err.response?.data?.message || 'No se pudo registrar la nota');
    } finally { setGuardando(false); }
  };

  return (
    <Modal isOpen={isOpen} onClose={cerrar} title="Nota de un proveedor" size="lg">
      {!compra ? (
        <BuscadorDocumento
          url="/purchase-invoices"
          label="Busque la compra por proveedor o por número"
          placeholder="Nombre o RUC del proveedor, o número de la compra"
          vacio="No hay compras con esa búsqueda."
          onPick={setCompra}
          render={(c) => ({
            titulo: `${c.serie || 'Sin número'} · ${c.supplier?.razonSocial || 'Sin proveedor'}`,
            detalle: [fmtDate(c.fechaEmision), c.supplier?.ruc, `por pagar $${fmt(c.balance)}`].filter(Boolean).join(' · '),
            valor: `$${fmt(c.total)}`,
          })}
        />
      ) : (
        <form onSubmit={guardar} className="space-y-4">
          <div className="bg-slate-50 rounded-xl p-4 text-sm">
            <div className="font-semibold text-slate-800">{compra.supplier?.razonSocial}</div>
            <div className="text-slate-600">Compra {compra.serie} del {fmtDate(compra.fechaEmision)} · total ${fmt(compra.total)} · por pagar ${fmt(compra.balance)}</div>
            <button type="button" onClick={() => setCompra(null)} className="mt-1 text-emerald-700 hover:underline">Elegir otra compra</button>
          </div>
          <div className="grid sm:grid-cols-2 gap-3">
            <Field label="Tipo">
              <select value={form.kind} onChange={(e) => poner({ kind: e.target.value })} className={INPUT}>
                <option value="NC">Nota de crédito (baja lo que le debemos)</option>
                <option value="ND">Nota de débito (sube lo que le debemos)</option>
              </select>
            </Field>
            <Field label="Fecha de la nota" required><DateInput required value={form.fecha} max={todayEc()} onChange={(e) => poner({ fecha: e.target.value })} className={INPUT} /></Field>
            <Field label="Número de la nota del proveedor" required><input required value={form.numero} onChange={(e) => poner({ numero: e.target.value })} placeholder="001-001-000000123" className={INPUT} /></Field>
            <Field label="Autorización"><input value={form.autorizacion} onChange={(e) => poner({ autorizacion: e.target.value })} className={INPUT} /></Field>
            <Field label="Subtotal sin IVA" required><NumericInput required value={form.subtotal} onChange={(e) => poner({ subtotal: e.target.value })} className={INPUT} /></Field>
            <Field label="IVA">
              <select value={form.ivaRate} onChange={(e) => poner({ ivaRate: Number(e.target.value) })} className={INPUT}>
                <option value={15}>15%</option><option value={5}>5%</option><option value={0}>0%</option>
              </select>
            </Field>
            <Field label="Motivo" required className="sm:col-span-2"><input required value={form.motivo} onChange={(e) => poner({ motivo: e.target.value })} className={INPUT} /></Field>
          </div>
          <div className="text-right text-sm">IVA <b className="font-mono">{fmt(iva)}</b> · Total <b className="font-mono text-base">${fmt(total)}</b></div>
          <div className="flex justify-end gap-2">
            <button type="button" onClick={cerrar} className="px-4 py-2 bg-slate-200 rounded-xl">Cancelar</button>
            <button disabled={guardando || total <= 0} className="px-4 py-2 bg-emerald-600 text-white rounded-xl shadow-sm shadow-emerald-600/20 disabled:opacity-50">{guardando ? 'Guardando…' : 'Registrar'}</button>
          </div>
        </form>
      )}
    </Modal>
  );
}
