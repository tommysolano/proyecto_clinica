import { useRef, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import api from '../../api/axios';
import useProgressiveList from '../../hooks/useProgressiveList';
import useDebounce from '../../hooks/useDebounce';
import LoadMore from '../../components/LoadMore';
import toast from 'react-hot-toast';
import Modal from '../../components/Modal';
import Field from '../../components/Field';
import SriStatus from '../../components/SriStatus';
import useSriLookup, { fillField } from '../../hooks/useSriLookup';
import EmailStatus from '../../components/EmailStatus';
import useEmailValidation from '../../hooks/useEmailValidation';
import { HiOutlinePlus, HiOutlinePencilSquare, HiOutlineTrash, HiOutlineUserGroup } from 'react-icons/hi2';

const ROLES = ['CLIENTE', 'PROVEEDOR', 'EMPLEADO', 'VENDEDOR'];
const ROLE_LABEL = { CLIENTE: 'Cliente', PROVEEDOR: 'Proveedor', EMPLEADO: 'Empleado', VENDEDOR: 'Vendedor' };
const ROLE_COLOR = { CLIENTE: 'bg-blue-100 text-blue-700', PROVEEDOR: 'bg-amber-100 text-amber-700', EMPLEADO: 'bg-emerald-100 text-emerald-700', VENDEDOR: 'bg-purple-100 text-purple-700' };
const EMPTY = { ruc: '', tipoIdentificacion: 'RUC', razonSocial: '', nombreComercial: '', email: '', phone: '', address: '', roles: ['CLIENTE'], isSpecialContributor: false, isWithholdingAgent: false, rimpe: '', active: true };

export default function Suppliers() {
  const [show, setShow] = useState(false);
  const [editing, setEditing] = useState(null);
  const [form, setForm] = useState(EMPTY);
  // El ref corta el segundo clic al instante; el estado solo pinta el botón (llega un render tarde).
  const guardandoRef = useRef(false);
  const [guardando, setGuardando] = useState(false);
  // «Abrir ficha» desde la cartera llega con ?q=<RUC o nombre> y deja al proveedor ya buscado.
  const [searchParams] = useSearchParams();
  const [q, setQ] = useState(() => searchParams.get('q') || '');
  const [roleFilter, setRoleFilter] = useState('');
  const debouncedQ = useDebounce(q, 300);
  const { items: list, loading, reload: load, pagination, loadMore } = useProgressiveList('/suppliers', { q: debouncedQ, role: roleFilter || undefined });

  // Autocompletado por cédula/RUC desde el SRI (razón social, nombre comercial,
  // dirección y clasificación tributaria).
  const rucLookup = useSriLookup(form.ruc, {
    enabled: show,
    onData: (d, prev) => {
      setForm((f) => ({
        ...f,
        razonSocial: fillField(f.razonSocial, d.found ? d.fullName || '' : '', prev?.fullName),
        nombreComercial: fillField(f.nombreComercial, d.found ? d.commercialName || '' : '', prev?.commercialName),
        address: fillField(f.address, d.found ? d.address || '' : '', prev?.address),
        isSpecialContributor: d.found ? !!d.isSpecialContributor : f.isSpecialContributor,
        isWithholdingAgent: d.found ? !!d.isWithholdingAgent : f.isWithholdingAgent,
      }));
    },
  });
  const emailCheck = useEmailValidation(form.email, { enabled: show });


  const toggleRole = (role) => {
    setForm((f) => ({ ...f, roles: f.roles.includes(role)
      ? f.roles.filter((value) => value !== role) : [...f.roles, role] }));
  };

  const submit = async (e) => {
    e.preventDefault();
    if (guardandoRef.current) return;
    if (!form.roles.length) return toast.error('Selecciona al menos un rol');
    guardandoRef.current = true;
    setGuardando(true);
    try {
      if (editing) await api.put(`/suppliers/${editing._id}`, form);
      else await api.post('/suppliers', form);
      toast.success('Guardado'); setShow(false); setEditing(null); setForm(EMPTY); load();
    } catch (err) {
      toast.error(err.response?.data?.message || 'Error');
      // La persona ya existe: se deja buscada en la lista, detrás del formulario.
      if (err.response?.data?.code === 'PERSONA_DUPLICADA') { setRoleFilter(''); setQ(form.ruc.trim()); }
    } finally { guardandoRef.current = false; setGuardando(false); }
  };
  const remove = async (s) => {
    if (!confirm('¿Eliminar?')) return;
    try { await api.delete(`/suppliers/${s._id}`); load(); }
    catch (e) { toast.error(e.response?.data?.message || 'Error'); }
  };

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between">
        <h1 className="text-2xl font-bold text-slate-800 tracking-tight flex items-center gap-2"><HiOutlineUserGroup className="text-emerald-600" /> Personas</h1>
        <button onClick={() => { setEditing(null); setForm(EMPTY); setShow(true); }} className="px-4 py-2 bg-emerald-600 text-white rounded-xl shadow-sm shadow-emerald-600/20 flex items-center gap-2"><HiOutlinePlus /> Nueva</button>
      </div>
      <div className="bg-white rounded-xl p-3 shadow-sm flex gap-2 flex-wrap items-center">
        <input placeholder="Buscar por RUC o nombre" value={q} onChange={(e) => setQ(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && load()} className="flex-1 min-w-[200px] px-3 py-2 border border-slate-200 rounded-lg" />
        <select value={roleFilter} onChange={(e) => setRoleFilter(e.target.value)} className="px-3 py-2 border border-slate-200 rounded-lg">
          <option value="">Todos los roles</option>
          {ROLES.map((r) => <option key={r} value={r}>{ROLE_LABEL[r]}</option>)}
        </select>
        <button onClick={load} className="px-4 py-2 bg-slate-700 text-white rounded-lg">Buscar</button>
      </div>
      <div className="bg-white rounded-2xl shadow-md shadow-slate-200/60 overflow-hidden">
        <table className="tbl">
          <thead className="bg-emerald-50 text-xs uppercase"><tr>
            <th className="px-3 py-2 text-left">RUC/CI</th><th className="px-3 py-2 text-left">Nombre</th>
            <th className="px-3 py-2 text-left">Roles</th><th className="px-3 py-2 text-left">Contacto</th>
            <th className="px-3 py-2 text-center">RIMPE</th><th></th>
          </tr></thead>
          <tbody>
            {list.map((s) => (
              <tr key={s._id} className="border-t hover:bg-slate-50">
                {/* El RUC abre la ficha completa del proveedor en otra pestaña (nov-2026). */}
                <td className="px-3 py-2 font-mono text-xs">
                  <a href={`/accounting/suppliers/${s._id}`} target="_blank" rel="noreferrer" className="text-sky-700 underline hover:text-sky-900" title="Ver todos los datos en otra pestaña">
                    {s.ruc}
                  </a>
                </td>
                <td className="px-3 py-2">{s.razonSocial}{s.nombreComercial ? <span className="text-slate-400 text-xs block">{s.nombreComercial}</span> : null}</td>
                <td className="px-3 py-2"><div className="flex gap-1 flex-wrap">{(s.roles || []).map((r) => <span key={r} className={`px-1.5 py-0.5 rounded text-[10px] font-semibold ${ROLE_COLOR[r] || 'bg-slate-100'}`}>{ROLE_LABEL[r] || r}</span>)}</div></td>
                <td className="px-3 py-2 text-xs">{s.email}<br />{s.phone}</td>
                <td className="px-3 py-2 text-center text-xs">{s.rimpe}</td>
                <td className="px-3 py-2 flex gap-1 justify-end">
                  <button onClick={() => { setEditing(s); setForm({ ...EMPTY, ...s, roles: s.roles?.length ? s.roles : ['PROVEEDOR'] }); setShow(true); }} className="text-blue-600"><HiOutlinePencilSquare className="w-4 h-4" /></button>
                  <button onClick={() => remove(s)} className="text-rose-600"><HiOutlineTrash className="w-4 h-4" /></button>
                </td>
              </tr>
            ))}
            {list.length === 0 && <tr><td colSpan={6} className="px-3 py-8 text-center text-slate-400">{loading ? 'Cargando…' : 'Sin registros'}</td></tr>}
          </tbody>
        </table>
      </div>
      <LoadMore pagination={pagination} loading={loading} onLoadMore={loadMore} count={list.length} />
      <Modal isOpen={show} onClose={() => setShow(false)} title={editing ? 'Editar persona' : 'Nueva persona'} size="lg">
        <form onSubmit={submit} className="space-y-3">
          <div>
            <p className="text-xs font-semibold text-slate-500 mb-1">Roles</p>
            <div className="flex gap-3 flex-wrap">
              {ROLES.map((r) => (
                <label key={r} className={`px-3 py-1.5 rounded-lg text-sm cursor-pointer border ${form.roles.includes(r) ? 'bg-emerald-600 text-white border-emerald-600' : 'bg-white border-slate-200'}`}>
                  <input type="checkbox" className="mr-1.5" checked={form.roles.includes(r)} onChange={() => toggleRole(r)} />{ROLE_LABEL[r]}
                </label>
              ))}
            </div>
          </div>
          <div className="grid grid-cols-2 gap-3">
            <Field label="Tipo de identificación"><select value={form.tipoIdentificacion} onChange={(e) => setForm({ ...form, tipoIdentificacion: e.target.value })} className="w-full border border-slate-200 rounded-xl px-3.5 py-2.5"><option>RUC</option><option>CEDULA</option><option>PASAPORTE</option></select></Field>
            <Field label="RUC / CI / Pasaporte" required><input required placeholder="Ej: 0991234567001" value={form.ruc} onChange={(e) => setForm({ ...form, ruc: e.target.value })} className="w-full border border-slate-200 rounded-xl px-3.5 py-2.5" maxLength={20} /><SriStatus status={rucLookup} /></Field>
            <Field label="Razón social / Nombre" required className="col-span-2"><input required placeholder="Nombre legal" value={form.razonSocial} onChange={(e) => setForm({ ...form, razonSocial: e.target.value })} className="w-full border border-slate-200 rounded-xl px-3.5 py-2.5" /></Field>
            <Field label="Nombre comercial" className="col-span-2"><input placeholder="Opcional" value={form.nombreComercial} onChange={(e) => setForm({ ...form, nombreComercial: e.target.value })} className="w-full border border-slate-200 rounded-xl px-3.5 py-2.5" /></Field>
            <Field label="Email"><input placeholder="correo@dominio.com" value={form.email} onChange={(e) => setForm({ ...form, email: e.target.value })} className="w-full border border-slate-200 rounded-xl px-3.5 py-2.5" /><EmailStatus status={emailCheck} onApplySuggestion={(s) => setForm({ ...form, email: s })} /></Field>
            <Field label="Teléfono"><input placeholder="09xxxxxxxx" value={form.phone} onChange={(e) => setForm({ ...form, phone: e.target.value })} className="w-full border border-slate-200 rounded-xl px-3.5 py-2.5" /></Field>
            <Field label="Dirección" className="col-span-2"><input placeholder="Dirección" value={form.address} onChange={(e) => setForm({ ...form, address: e.target.value })} className="w-full border border-slate-200 rounded-xl px-3.5 py-2.5" /></Field>
            <Field label="Régimen tributario"><select value={form.rimpe} onChange={(e) => setForm({ ...form, rimpe: e.target.value })} className="w-full border border-slate-200 rounded-xl px-3.5 py-2.5"><option value="">Régimen General</option><option value="POPULAR">RIMPE Popular</option><option value="EMPRENDEDOR">RIMPE Emprendedor</option></select></Field>
            <Field label="Clasificación SRI">
              <div className="flex gap-3 items-center h-[42px]">
                <label className="text-sm flex items-center gap-1"><input type="checkbox" checked={form.isSpecialContributor} onChange={(e) => setForm({ ...form, isSpecialContributor: e.target.checked })} /> Especial</label>
                <label className="text-sm flex items-center gap-1"><input type="checkbox" checked={form.isWithholdingAgent} onChange={(e) => setForm({ ...form, isWithholdingAgent: e.target.checked })} /> Ag. retención</label>
              </div>
            </Field>
          </div>
          <div className="flex justify-end gap-2"><button type="button" onClick={() => setShow(false)} className="px-4 py-2 bg-slate-200 rounded-xl">Cancelar</button><button disabled={guardando} className="px-4 py-2 bg-emerald-600 text-white rounded-xl shadow-sm shadow-emerald-600/20 disabled:opacity-60 disabled:cursor-not-allowed">{guardando ? 'Guardando…' : 'Guardar'}</button></div>
        </form>
      </Modal>
    </div>
  );
}
