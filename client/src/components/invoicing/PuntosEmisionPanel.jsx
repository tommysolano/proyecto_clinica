import { useEffect, useState } from 'react';
import toast from 'react-hot-toast';
import { HiOutlinePlus, HiOutlinePencilSquare, HiOutlineTrash, HiOutlineComputerDesktop } from 'react-icons/hi2';
import api from '../../api/axios';
import Modal from '../Modal';
import NumericInput from '../NumericInput';

const ROLE_LABEL = { admin: 'Director general', administrador: 'Administrador', cajero: 'Cajero', contabilidad: 'Contabilidad' };
const pad9 = (n) => String(n || 1).padStart(9, '0');
const AMBIENTE_LABEL = { 1: 'Pruebas', 2: 'Producción' };

/** El ambiente del SRI con su color: producción en verde, pruebas en ámbar. */
function AmbienteBadge({ ambiente, heredado }) {
  const prod = ambiente === '2';
  return (
    <span
      className={`px-2 py-0.5 rounded-full text-xs font-medium ${prod ? 'bg-emerald-100 text-emerald-700' : 'bg-amber-100 text-amber-800'}`}
      title={heredado ? 'Este punto aún no tiene ambiente propio: usa el de la configuración. Edítelo para fijarlo.' : undefined}
    >
      {AMBIENTE_LABEL[ambiente] || 'Pruebas'}{heredado ? ' *' : ''}
    </span>
  );
}
const solo3 = (v) => String(v || '').replace(/\D/g, '').slice(0, 3);

const EMPTY = {
  establecimiento: '001',
  codigo: '',
  nombre: '',
  direccionEstablecimiento: '',
  usuario: '',
  // Bodega que atiende la caja: su usuario puede pedir traslados hacia ella (nov-2026).
  bodega: '',
  secuencialFactura: '',
  secuencialNotaCredito: '',
  // Ambiente del SRI del punto ('1' pruebas, '2' producción). Vacío a propósito al crear:
  // se escoge, nunca se hereda sin que nadie lo decida.
  ambiente: '',
  activo: true,
};

/**
 * PUNTOS DE EMISIÓN (cajas). Cada uno es una serie estab-ptoEmi con su numeración propia y un
 * único usuario: lo que ese usuario factura, sus notas de crédito y su caja salen de su punto.
 * Mientras no haya ninguno, la sucursal sigue facturando con la serie única de arriba.
 */
export default function PuntosEmisionPanel({ canEdit }) {
  const [data, setData] = useState({ puntos: [], usuarios: [], bodegas: [], legacy: null });
  const [loading, setLoading] = useState(true);
  const [modal, setModal] = useState(null); // { punto|null }
  const [form, setForm] = useState(EMPTY);
  const [saving, setSaving] = useState(false);

  const load = async () => {
    try {
      const res = await api.get('/puntos-emision');
      setData(res.data || { puntos: [], usuarios: [], bodegas: [], legacy: null });
    } catch (err) {
      toast.error(err.response?.data?.message || 'Error al cargar los puntos de emisión');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => { load(); }, []);

  const { puntos, usuarios, legacy } = data;
  const bodegas = data.bodegas || [];
  const usuarioOcupado = new Map(puntos.filter((p) => p.usuario).map((p) => [String(p.usuario._id), p]));

  const abrirNuevo = () => {
    // El primer punto propone la serie que ya se venía usando, para que la numeración siga.
    const primero = puntos.length === 0 && legacy;
    const usados = new Set(puntos.map((p) => `${p.establecimiento}-${p.codigo}`));
    const estab = legacy?.establecimiento || '001';
    let siguiente = 1;
    while (usados.has(`${estab}-${String(siguiente).padStart(3, '0')}`)) siguiente += 1;
    setForm({
      ...EMPTY,
      establecimiento: estab,
      codigo: primero ? legacy.puntoEmision : String(siguiente).padStart(3, '0'),
      nombre: primero ? 'Caja principal' : `Caja ${siguiente}`,
    });
    setModal({ punto: null });
  };

  const abrirEdicion = (p) => {
    setForm({
      establecimiento: p.establecimiento,
      codigo: p.codigo,
      nombre: p.nombre || '',
      direccionEstablecimiento: p.direccionEstablecimiento || '',
      usuario: p.usuario?._id || '',
      bodega: p.bodega?._id || '',
      secuencialFactura: p.secuencialFactura,
      secuencialNotaCredito: p.secuencialNotaCredito,
      // Un punto antiguo sin ambiente propio enseña el que usa hoy (el de la configuración).
      ambiente: p.ambiente || p.ambienteEfectivo || '',
      activo: p.activo,
    });
    setModal({ punto: p });
  };

  const guardar = async (e) => {
    e.preventDefault();
    if (!/^\d{3}$/.test(form.establecimiento) || !/^\d{3}$/.test(form.codigo)) {
      return toast.error('Establecimiento y punto de emisión deben tener 3 dígitos (001, 002…)');
    }
    if (!form.ambiente) return toast.error('Escoja el ambiente del punto: Pruebas o Producción.');
    setSaving(true);
    try {
      const body = {
        ...form,
        usuario: form.usuario || null,
        bodega: form.bodega || null,
        secuencialFactura: form.secuencialFactura === '' ? undefined : Number(form.secuencialFactura),
        secuencialNotaCredito: form.secuencialNotaCredito === '' ? undefined : Number(form.secuencialNotaCredito),
      };
      if (modal.punto) await api.put(`/puntos-emision/${modal.punto._id}`, body);
      else await api.post('/puntos-emision', body);
      toast.success(modal.punto ? 'Punto de emisión actualizado' : 'Punto de emisión creado');
      setModal(null);
      load();
    } catch (err) {
      toast.error(err.response?.data?.message || 'Error al guardar el punto de emisión');
    } finally {
      setSaving(false);
    }
  };

  const eliminar = async (p) => {
    if (!window.confirm(`¿Eliminar el punto ${p.establecimiento}-${p.codigo}?`)) return;
    try {
      await api.delete(`/puntos-emision/${p._id}`);
      toast.success('Punto de emisión eliminado');
      load();
    } catch (err) {
      toast.error(err.response?.data?.message || 'No se pudo eliminar');
    }
  };

  const set = (k, v) => setForm((f) => ({ ...f, [k]: v }));

  return (
    <div className="bg-white rounded-2xl shadow-md shadow-slate-200/60 border border-slate-200 p-6 space-y-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 className="text-lg font-semibold text-slate-800 flex items-center gap-2">
            <HiOutlineComputerDesktop className="w-5 h-5 text-emerald-600" />
            Puntos de emisión (cajas)
          </h2>
          <p className="text-sm text-slate-500 mt-1 max-w-2xl">
            Cada caja tiene su serie (establecimiento-punto), su numeración y un solo usuario. Lo que ese usuario
            factura, sus notas de crédito y su cierre de caja salen de su punto.
          </p>
        </div>
        {canEdit && (
          <button
            type="button"
            onClick={abrirNuevo}
            className="inline-flex items-center gap-1.5 px-4 py-2 bg-emerald-600 hover:bg-emerald-700 text-white rounded-lg text-sm font-medium cursor-pointer border-none"
          >
            <HiOutlinePlus className="w-4 h-4" /> Nuevo punto
          </button>
        )}
      </div>

      {!loading && puntos.length === 0 && (
        <div className="p-4 rounded-xl bg-amber-50 border border-amber-200 text-sm text-amber-800">
          Aún no hay puntos de emisión: todas las facturas salen con la serie{' '}
          <strong className="font-mono">{legacy ? `${legacy.establecimiento}-${legacy.puntoEmision}` : '001-001'}</strong>{' '}
          en ambiente de <strong>{AMBIENTE_LABEL[legacy?.ambiente || '1']}</strong>, la que se usaba hasta ahora.
          Cree los puntos de emisión para definir la serie y el ambiente de cada caja. Al crear el primero,{' '}
          <strong>solo podrán facturar y abrir caja los usuarios que tengan un punto asignado</strong>.
        </div>
      )}

      {puntos.some((p) => p.ambienteHeredado) && (
        <p className="text-xs text-amber-700">
          * Puntos sin ambiente propio: usan el de la configuración anterior. Edítelos para fijar si son de Pruebas o de Producción.
        </p>
      )}

      {puntos.length > 0 && (
        <div className="overflow-x-auto">
          <table className="tbl tbl-cards w-full">
            <thead>
              <tr className="border-b border-slate-200 text-xs uppercase text-slate-500">
                <th className="text-left px-3 py-2">Serie</th>
                <th className="text-left px-3 py-2">Caja</th>
                <th className="text-left px-3 py-2">Usuario</th>
                <th className="text-left px-3 py-2">Bodega</th>
                <th className="text-left px-3 py-2">Ambiente</th>
                <th className="text-right px-3 py-2">Próx. factura</th>
                <th className="text-right px-3 py-2">Próx. N/C</th>
                <th className="text-left px-3 py-2">Estado</th>
                {canEdit && <th className="px-3 py-2"></th>}
              </tr>
            </thead>
            <tbody>
              {puntos.map((p) => (
                <tr key={p._id} className="md:border-b md:border-slate-100">
                  <td data-cell="principal" className="md:px-3 md:py-2.5 text-sm text-slate-800">
                    <span className="font-mono font-semibold">{p.establecimiento}-{p.codigo}</span>
                    {p.nombre && <span className="md:hidden"> · {p.nombre}</span>}
                  </td>
                  {/* Móvil: la tarjeta tiene una sola franja de detalle; en escritorio, columnas. */}
                  <td data-cell="detalle" className="md:hidden text-slate-600">
                    {p.usuario ? p.usuario.name : <span className="text-amber-600">Sin asignar</span>}
                    {p.bodega && <>{' · '}Bodega {p.bodega.name}</>}
                    {' · '}Próx. factura <span className="font-mono">{pad9(p.secuencialFactura)}</span>
                    {' · '}N/C <span className="font-mono">{pad9(p.secuencialNotaCredito)}</span>
                    {' · '}<AmbienteBadge ambiente={p.ambienteEfectivo || p.ambiente} heredado={p.ambienteHeredado} />
                  </td>
                  <td className="hidden md:table-cell md:px-3 md:py-2.5 text-sm text-slate-700">
                    {p.nombre || '—'}
                    {p.direccionEstablecimiento && <span className="block text-xs text-slate-400">{p.direccionEstablecimiento}</span>}
                  </td>
                  <td className="hidden md:table-cell md:px-3 md:py-2.5 text-sm">
                    {p.usuario ? <span className="text-slate-800">{p.usuario.name}</span> : <span className="text-amber-600">Sin asignar</span>}
                  </td>
                  <td className="hidden md:table-cell md:px-3 md:py-2.5 text-sm text-slate-700">
                    {p.bodega ? `${p.bodega.code} — ${p.bodega.name}` : <span className="text-slate-400">—</span>}
                  </td>
                  <td className="hidden md:table-cell md:px-3 md:py-2.5 text-sm">
                    <AmbienteBadge ambiente={p.ambienteEfectivo || p.ambiente} heredado={p.ambienteHeredado} />
                  </td>
                  <td className="hidden md:table-cell md:px-3 md:py-2.5 text-xs font-mono text-slate-600 text-right">
                    {pad9(p.secuencialFactura)}
                  </td>
                  <td className="hidden md:table-cell md:px-3 md:py-2.5 text-xs font-mono text-slate-600 text-right">
                    {pad9(p.secuencialNotaCredito)}
                  </td>
                  <td data-cell="estado" className="md:px-3 md:py-2.5 text-xs">
                    <span className={`px-2 py-0.5 rounded-full font-medium ${p.activo ? 'bg-emerald-100 text-emerald-700' : 'bg-slate-200 text-slate-600'}`}>
                      {p.activo ? 'Activo' : 'Inactivo'}
                    </span>
                    {p.cajaAbiertaDesde && (
                      <span className="ml-1 px-2 py-0.5 rounded-full font-medium bg-blue-100 text-blue-700">Caja abierta</span>
                    )}
                  </td>
                  {canEdit && (
                    <td data-cell="acciones" className="md:px-3 md:py-2.5 text-right whitespace-nowrap">
                      <button
                        type="button"
                        onClick={() => abrirEdicion(p)}
                        className="p-1.5 rounded-lg hover:bg-emerald-50 text-slate-400 hover:text-emerald-600 bg-transparent border-none cursor-pointer"
                        title="Editar"
                      >
                        <HiOutlinePencilSquare className="w-4 h-4" />
                      </button>
                      <button
                        type="button"
                        onClick={() => eliminar(p)}
                        className="p-1.5 rounded-lg hover:bg-red-50 text-slate-400 hover:text-red-600 bg-transparent border-none cursor-pointer"
                        title="Eliminar"
                      >
                        <HiOutlineTrash className="w-4 h-4" />
                      </button>
                    </td>
                  )}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      <Modal
        isOpen={!!modal}
        onClose={() => setModal(null)}
        title={modal?.punto ? `Punto de emisión ${modal.punto.establecimiento}-${modal.punto.codigo}` : 'Nuevo punto de emisión'}
        size="lg"
      >
        <form onSubmit={guardar} className="space-y-4">
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <Campo label="Establecimiento (3 dígitos)" required>
              <input
                className="input font-mono"
                inputMode="numeric"
                maxLength={3}
                value={form.establecimiento}
                onChange={(e) => set('establecimiento', solo3(e.target.value))}
                onBlur={() => form.establecimiento && set('establecimiento', form.establecimiento.padStart(3, '0'))}
              />
            </Campo>
            <Campo label="Punto de emisión (3 dígitos)" required>
              <input
                className="input font-mono"
                inputMode="numeric"
                maxLength={3}
                value={form.codigo}
                onChange={(e) => set('codigo', solo3(e.target.value))}
                onBlur={() => form.codigo && set('codigo', form.codigo.padStart(3, '0'))}
              />
            </Campo>
            <Campo label="Nombre de la caja">
              <input className="input" value={form.nombre} onChange={(e) => set('nombre', e.target.value)} placeholder="Caja recepción" />
            </Campo>
            <Campo label="Usuario asignado">
              <select className="input" value={form.usuario} onChange={(e) => set('usuario', e.target.value)}>
                <option value="">— Sin asignar —</option>
                {usuarios.map((u) => {
                  const ocupado = usuarioOcupado.get(String(u._id));
                  const deOtro = ocupado && String(ocupado._id) !== String(modal?.punto?._id || '');
                  return (
                    <option key={u._id} value={u._id} disabled={deOtro}>
                      {u.name} · {ROLE_LABEL[u.role] || u.role}
                      {deOtro ? ` (ya tiene ${ocupado.establecimiento}-${ocupado.codigo})` : ''}
                    </option>
                  );
                })}
              </select>
            </Campo>
            <div className="sm:col-span-2">
              <Campo label="Bodega del punto">
                <select className="input" value={form.bodega} onChange={(e) => set('bodega', e.target.value)}>
                  <option value="">— Sin bodega —</option>
                  {bodegas.map((b) => <option key={b._id} value={b._id}>{b.code} — {b.name}</option>)}
                </select>
              </Campo>
              <p className="text-xs text-slate-500 mt-1">
                Opcional. El usuario de este punto podrá pedir traslados de ítems hacia esta bodega; un administrador escoge desde qué bodega salen.
              </p>
            </div>
            <div className="sm:col-span-2">
              <Campo label="Ambiente del SRI" required>
                <select className="input" value={form.ambiente} onChange={(e) => set('ambiente', e.target.value)}>
                  <option value="">— Escoger —</option>
                  <option value="1">Pruebas (los comprobantes no tienen validez tributaria)</option>
                  <option value="2">Producción</option>
                </select>
              </Campo>
              {modal?.punto?.ambienteHeredado && (
                <p className="text-xs text-amber-700 mt-1">
                  Este punto aún usa el ambiente de la configuración ({AMBIENTE_LABEL[modal.punto.ambienteEfectivo]}).
                  Al guardar queda fijado en el que escoja aquí.
                </p>
              )}
            </div>
            <div className="sm:col-span-2">
              <Campo label="Dirección del establecimiento">
                <input
                  className="input"
                  value={form.direccionEstablecimiento}
                  onChange={(e) => set('direccionEstablecimiento', e.target.value)}
                  placeholder={legacy?.direccionEstablecimiento || 'Vacía = la dirección de la configuración'}
                />
              </Campo>
            </div>
            <Campo label="Próximo número de factura">
              <NumericInput
                className="input font-mono"
                min={1}
                allowDecimal={false}
                value={form.secuencialFactura}
                onChange={(e) => set('secuencialFactura', e.target.value)}
                placeholder="Automático"
              />
            </Campo>
            <Campo label="Próximo número de nota de crédito">
              <NumericInput
                className="input font-mono"
                min={1}
                allowDecimal={false}
                value={form.secuencialNotaCredito}
                onChange={(e) => set('secuencialNotaCredito', e.target.value)}
                placeholder="Automático"
              />
            </Campo>
          </div>
          {!modal?.punto && (
            <p className="text-xs text-slate-500">
              Si deja los números vacíos, el punto continúa la numeración que ya tenga esa serie
              {legacy ? ` (la serie ${legacy.establecimiento}-${legacy.puntoEmision} va por la factura ${pad9(legacy.secuencial)})` : ''}.
            </p>
          )}
          <label className="flex items-center gap-2 text-sm text-slate-700">
            <input type="checkbox" className="w-4 h-4" checked={form.activo} onChange={(e) => set('activo', e.target.checked)} />
            Punto activo
          </label>
          <div className="flex justify-end gap-2 pt-2">
            <button
              type="button"
              onClick={() => setModal(null)}
              className="px-4 py-2 rounded-lg text-sm border border-slate-200 bg-white text-slate-600 cursor-pointer"
            >
              Cancelar
            </button>
            <button
              type="submit"
              disabled={saving}
              className="px-5 py-2 bg-emerald-600 hover:bg-emerald-700 text-white rounded-lg text-sm font-medium disabled:opacity-50 cursor-pointer border-none"
            >
              {saving ? 'Guardando...' : 'Guardar'}
            </button>
          </div>
        </form>
      </Modal>
    </div>
  );
}

function Campo({ label, required, children }) {
  return (
    <div>
      <label className="block text-sm font-semibold text-slate-700 mb-1.5">
        {label} {required && <span className="text-red-500">*</span>}
      </label>
      {children}
    </div>
  );
}
