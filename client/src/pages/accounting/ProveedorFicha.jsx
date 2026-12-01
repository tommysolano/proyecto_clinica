import { useEffect, useState } from 'react';
import { useParams } from 'react-router-dom';
import toast from 'react-hot-toast';
import { HiOutlineDocumentArrowDown, HiOutlineBuildingStorefront } from 'react-icons/hi2';
import api from '../../api/axios';
import SourceDocLink from '../../components/SourceDocLink';
import { fmt, fmtDate } from './_utils';

/**
 * FICHA DEL PROVEEDOR (nov-2026, pedido del contador). Se abre en otra pestaña al pulsar el
 * RUC en Personas: todos los datos del proveedor, su régimen tributario y cuentas, y lo que
 * hay con él —compras, saldo por pagar, pagos, retenciones y, si también es cliente, ventas—.
 * Datos: GET /suppliers/:id/ficha.
 */

const ROLE_LABEL = { CLIENTE: 'Cliente', PROVEEDOR: 'Proveedor', EMPLEADO: 'Empleado', VENDEDOR: 'Vendedor' };
const TIPO_DOC = {
  FACTURA: 'Factura', NOTA_VENTA: 'Nota de venta', LIQUIDACION: 'Liquidación', NOTA_DEBITO_REC: 'Nota de débito',
  NOTA_CREDITO_REC: 'Nota de crédito', ANTICIPO_PROVEEDOR: 'Anticipo', NO_AUTORIZADO: 'No autorizado',
};
const RIMPE = { POPULAR: 'RIMPE Negocio popular', EMPRENDEDOR: 'RIMPE Emprendedor' };
const estadoCls = (s) => ({
  PAGADA: 'bg-emerald-100 text-emerald-700', ANULADA: 'bg-rose-100 text-rose-700', REGISTRADA: 'bg-slate-100 text-slate-600',
  POR_AUTORIZAR: 'bg-amber-100 text-amber-700',
}[s] || 'bg-slate-100 text-slate-600');

function Dato({ label, children }) {
  return (
    <div>
      <p className="text-[11px] uppercase tracking-wide text-slate-400 m-0">{label}</p>
      <p className="text-sm text-slate-800 m-0 break-words">{children || <span className="text-slate-300">—</span>}</p>
    </div>
  );
}

function Kpi({ label, value, tone = 'text-slate-800', sub }) {
  return (
    <div className="bg-white rounded-2xl border border-slate-200 px-4 py-3">
      <p className="text-xs text-slate-500 m-0">{label}</p>
      <p className={`text-xl font-bold m-0 ${tone}`}>{value}</p>
      {sub && <p className="text-[11px] text-slate-400 m-0">{sub}</p>}
    </div>
  );
}

function Seccion({ titulo, count, children }) {
  return (
    <div className="bg-white rounded-2xl border border-slate-200 overflow-hidden">
      <div className="px-4 py-3 border-b border-slate-100 flex items-center gap-2">
        <h2 className="text-sm font-semibold text-slate-800 m-0">{titulo}</h2>
        {count != null && <span className="text-xs text-slate-400">({count})</span>}
      </div>
      <div className="overflow-x-auto">{children}</div>
    </div>
  );
}

const Vacio = ({ cols, texto }) => <tr><td colSpan={cols} className="px-4 py-6 text-center text-slate-400 text-sm">{texto}</td></tr>;

export default function ProveedorFicha() {
  const { id } = useParams();
  const [data, setData] = useState(null);
  const [error, setError] = useState('');

  useEffect(() => {
    let vivo = true;
    api.get(`/suppliers/${id}/ficha`)
      .then((r) => { if (vivo) setData(r.data); })
      .catch((e) => { if (vivo) setError(e.response?.data?.message || 'No se pudo cargar el proveedor'); });
    return () => { vivo = false; };
  }, [id]);

  useEffect(() => {
    if (data?.supplier?.razonSocial) document.title = `${data.supplier.razonSocial} · Proveedor`;
  }, [data]);

  const descargarEstado = async () => {
    try {
      const res = await api.get('/subledger/estado-cuenta.pdf', { params: { side: 'AP', partyRef: id }, responseType: 'blob' });
      const url = URL.createObjectURL(res.data);
      const a = document.createElement('a');
      a.href = url; a.download = `estado_de_cuenta_${String(data.supplier.razonSocial).replace(/[^A-Za-z0-9]+/g, '_')}.pdf`; a.click();
      URL.revokeObjectURL(url);
    } catch (e) {
      let msg = 'No se pudo generar el estado de cuenta';
      try { msg = JSON.parse(await e.response?.data?.text())?.message || msg; } catch { /* blob sin JSON */ }
      toast.error(msg);
    }
  };

  if (error) return <p className="text-center text-rose-600 py-10">{error}</p>;
  if (!data) return <p className="text-center text-slate-400 py-10">Cargando…</p>;
  const { supplier: s, resumen: r, compras, porPagar, pagos, retenciones, ventas } = data;
  const cuenta = (c) => (c ? `${c.code} · ${c.name}` : '');

  return (
    <div className="space-y-4 max-w-6xl mx-auto">
      {/* Cabecera */}
      <div className="flex items-start justify-between gap-3 flex-wrap">
        <div className="flex items-start gap-3">
          <div className="w-11 h-11 rounded-xl bg-emerald-50 border border-emerald-200 flex items-center justify-center shrink-0">
            <HiOutlineBuildingStorefront className="w-6 h-6 text-emerald-600" />
          </div>
          <div>
            <h1 className="text-2xl font-bold text-slate-800 tracking-tight m-0">{s.razonSocial}</h1>
            <p className="text-sm text-slate-500 m-0">
              <span className="font-mono">{s.ruc}</span> · {s.tipoIdentificacion}
              {s.nombreComercial && s.nombreComercial !== s.razonSocial ? ` · ${s.nombreComercial}` : ''}
            </p>
            <div className="flex gap-1 flex-wrap mt-1">
              {(s.roles || []).map((ro) => <span key={ro} className="px-1.5 py-0.5 rounded text-[10px] font-semibold bg-slate-100 text-slate-700">{ROLE_LABEL[ro] || ro}</span>)}
              <span className={`px-1.5 py-0.5 rounded text-[10px] font-semibold ${s.active === false ? 'bg-rose-100 text-rose-700' : 'bg-emerald-100 text-emerald-700'}`}>
                {s.active === false ? 'Inactivo' : 'Activo'}
              </span>
            </div>
          </div>
        </div>
        {porPagar.length > 0 && (
          <button onClick={descargarEstado} className="px-3 py-2 bg-white border border-slate-300 rounded-xl text-sm font-medium flex items-center gap-1.5">
            <HiOutlineDocumentArrowDown className="w-4 h-4" /> Descargar estado de cuenta
          </button>
        )}
      </div>

      {/* Resumen */}
      <div className="grid grid-cols-2 lg:grid-cols-5 gap-3">
        <Kpi label="Total comprado" value={`$${fmt(r.totalComprado)}`} sub={`${r.compras} documento(s)`} />
        <Kpi label="Por pagar" value={`$${fmt(r.porPagar)}`} tone={r.porPagar > 0 ? 'text-amber-600' : 'text-slate-800'} sub={r.vencido > 0 ? `$${fmt(r.vencido)} vencido` : 'nada vencido'} />
        <Kpi label="Pagado" value={`$${fmt(r.totalPagado)}`} sub={`${pagos.length} pago(s)`} />
        <Kpi label="Retenido" value={`$${fmt(r.totalRetenido)}`} sub={`${retenciones.length} comprobante(s)`} />
        <Kpi label="Última compra" value={r.ultimaCompra ? fmtDate(r.ultimaCompra) : '—'} />
      </div>

      {/* Datos */}
      <div className="bg-white rounded-2xl border border-slate-200 p-4 grid grid-cols-2 md:grid-cols-4 gap-4">
        <Dato label="Correo">{s.email}</Dato>
        <Dato label="Teléfono">{s.phone}</Dato>
        <Dato label="Contacto">{s.contactName}</Dato>
        <Dato label="Dirección">{s.address}</Dato>
        <Dato label="Días de crédito">{s.creditDays ? `${s.creditDays} días` : 'Contado'}</Dato>
        <Dato label="Régimen">{RIMPE[s.rimpe] || 'General'}</Dato>
        <Dato label="Contribuyente especial">{s.isSpecialContributor ? 'Sí' : 'No'}</Dato>
        <Dato label="Agente de retención">{s.isWithholdingAgent ? 'Sí' : 'No'}</Dato>
        <Dato label="Cuenta de gasto por defecto">{cuenta(s.defaultExpenseAccount)}</Dato>
        <Dato label="Cuenta por pagar por defecto">{cuenta(s.defaultPayableAccount)}</Dato>
        <Dato label="Registrado">{fmtDate(s.createdAt)}</Dato>
        <Dato label="Última modificación">{fmtDate(s.updatedAt)}</Dato>
        {s.notes && <div className="col-span-2 md:col-span-4"><Dato label="Notas">{s.notes}</Dato></div>}
      </div>

      {/* Por pagar */}
      <Seccion titulo="Saldo por pagar" count={porPagar.length}>
        <table className="tbl text-sm">
          <thead className="text-xs text-slate-500"><tr>
            <th className="px-4 py-2 text-left">Documento</th><th className="px-3 py-2 text-left">Emisión</th><th className="px-3 py-2 text-left">Vence</th>
            <th className="px-3 py-2 text-right">Total</th><th className="px-3 py-2 text-right">Pagado</th><th className="px-4 py-2 text-right">Saldo</th>
          </tr></thead>
          <tbody>
            {porPagar.map((p) => {
              const vencido = p.dueDate && new Date(p.dueDate) < new Date();
              return (
                <tr key={p._id} className="border-t border-slate-100">
                  <td className="px-4 py-1.5 font-mono text-xs"><SourceDocLink model={p.sourceModel} id={p.sourceRef} number={p.number || p.docType} /></td>
                  <td className="px-3 py-1.5">{fmtDate(p.issueDate)}</td>
                  <td className={`px-3 py-1.5 ${vencido ? 'text-rose-600 font-semibold' : ''}`}>{fmtDate(p.dueDate) || '—'}</td>
                  <td className="px-3 py-1.5 text-right">${fmt(p.total)}</td>
                  <td className="px-3 py-1.5 text-right text-slate-500">${fmt(p.applied)}</td>
                  <td className="px-4 py-1.5 text-right font-semibold">${fmt(p.balance)}</td>
                </tr>
              );
            })}
            {!porPagar.length && <Vacio cols={6} texto="No se le debe nada." />}
          </tbody>
        </table>
      </Seccion>

      {/* Compras */}
      <Seccion titulo="Compras" count={compras.length}>
        <table className="tbl text-sm">
          <thead className="text-xs text-slate-500"><tr>
            <th className="px-4 py-2 text-left">Documento</th><th className="px-3 py-2 text-left">Tipo</th><th className="px-3 py-2 text-left">Emisión</th>
            <th className="px-3 py-2 text-right">Total</th><th className="px-3 py-2 text-right">Retención</th><th className="px-3 py-2 text-right">Saldo</th><th className="px-4 py-2 text-left">Estado</th>
          </tr></thead>
          <tbody>
            {compras.map((c) => (
              <tr key={c._id} className={`border-t border-slate-100 ${c.status === 'ANULADA' ? 'opacity-60' : ''}`}>
                <td className="px-4 py-1.5 font-mono text-xs"><SourceDocLink model="PurchaseInvoice" id={c._id} number={c.serie || `${c.estab || ''}-${c.ptoEmi || ''}-${c.secuencial || ''}`} /></td>
                <td className="px-3 py-1.5 text-xs">{TIPO_DOC[c.docType] || c.docType}</td>
                <td className="px-3 py-1.5">{fmtDate(c.fechaEmision)}</td>
                <td className="px-3 py-1.5 text-right">${fmt(c.total)}</td>
                <td className="px-3 py-1.5 text-right text-slate-500">{c.retentionTotal ? `$${fmt(c.retentionTotal)}` : '—'}</td>
                <td className="px-3 py-1.5 text-right">${fmt(c.balance)}</td>
                <td className="px-4 py-1.5"><span className={`px-2 py-0.5 rounded-full text-[11px] font-semibold ${estadoCls(c.status)}`}>{c.status}</span></td>
              </tr>
            ))}
            {!compras.length && <Vacio cols={7} texto="Sin compras registradas." />}
          </tbody>
        </table>
      </Seccion>

      <div className="grid lg:grid-cols-2 gap-4">
        {/* Pagos */}
        <Seccion titulo="Pagos" count={pagos.length}>
          <table className="tbl text-sm">
            <thead className="text-xs text-slate-500"><tr>
              <th className="px-4 py-2 text-left">Fecha</th><th className="px-3 py-2 text-left">N°</th><th className="px-3 py-2 text-left">Forma</th><th className="px-4 py-2 text-right">Monto</th>
            </tr></thead>
            <tbody>
              {pagos.map((p) => (
                <tr key={p._id} className="border-t border-slate-100">
                  <td className="px-4 py-1.5">{fmtDate(p.date)}</td>
                  <td className="px-3 py-1.5 font-mono text-xs"><SourceDocLink model="Payment" id={p._id} number={p.number} /></td>
                  <td className="px-3 py-1.5 text-xs">{p.method}{p.checkNumber ? ` #${p.checkNumber}` : ''}{p.reference ? ` · ${p.reference}` : ''}</td>
                  <td className="px-4 py-1.5 text-right font-semibold">${fmt(p.total)}</td>
                </tr>
              ))}
              {!pagos.length && <Vacio cols={4} texto="Sin pagos registrados." />}
            </tbody>
          </table>
        </Seccion>

        {/* Retenciones */}
        <Seccion titulo="Retenciones emitidas" count={retenciones.length}>
          <table className="tbl text-sm">
            <thead className="text-xs text-slate-500"><tr>
              <th className="px-4 py-2 text-left">Comprobante</th><th className="px-3 py-2 text-left">Fecha</th><th className="px-3 py-2 text-left">Factura</th><th className="px-4 py-2 text-right">Retenido</th>
            </tr></thead>
            <tbody>
              {retenciones.map((x) => (
                <tr key={x._id} className={`border-t border-slate-100 ${x.estado === 'ANULADO' ? 'opacity-60' : ''}`}>
                  <td className="px-4 py-1.5 font-mono text-xs">{x.serie}<span className="block text-[10px] text-slate-400 font-sans">{x.estado}</span></td>
                  <td className="px-3 py-1.5">{fmtDate(x.fechaEmision)}</td>
                  <td className="px-3 py-1.5 font-mono text-xs">{x.purchaseSerie}</td>
                  <td className="px-4 py-1.5 text-right font-semibold">${fmt(x.totalRetenido)}</td>
                </tr>
              ))}
              {!retenciones.length && <Vacio cols={4} texto="Sin retenciones." />}
            </tbody>
          </table>
        </Seccion>
      </div>

      {/* Ventas (si también es cliente) */}
      {(s.roles || []).includes('CLIENTE') && (
        <Seccion titulo={`Ventas a este cliente · $${fmt(r.totalVendido)}`} count={ventas.length}>
          <table className="tbl text-sm">
            <thead className="text-xs text-slate-500"><tr>
              <th className="px-4 py-2 text-left">Venta</th><th className="px-3 py-2 text-left">Factura</th><th className="px-3 py-2 text-left">Fecha</th>
              <th className="px-3 py-2 text-right">Total</th><th className="px-4 py-2 text-right">Saldo</th>
            </tr></thead>
            <tbody>
              {ventas.map((v) => (
                <tr key={v._id} className={`border-t border-slate-100 ${v.status === 'anulada' ? 'opacity-60' : ''}`}>
                  <td className="px-4 py-1.5 font-mono text-xs"><SourceDocLink model="Sale" id={v._id} number={v.saleNumber} /></td>
                  <td className="px-3 py-1.5 font-mono text-xs">{v.invoice ? `${v.invoice.estab}-${v.invoice.ptoEmi}-${v.invoice.secuencial}` : '—'}</td>
                  <td className="px-3 py-1.5">{fmtDate(v.date)}</td>
                  <td className="px-3 py-1.5 text-right">${fmt(v.total)}</td>
                  <td className="px-4 py-1.5 text-right">{v.balance > 0.005 ? `$${fmt(v.balance)}` : '—'}</td>
                </tr>
              ))}
              {!ventas.length && <Vacio cols={5} texto="Sin ventas a su identificación." />}
            </tbody>
          </table>
        </Seccion>
      )}
    </div>
  );
}
