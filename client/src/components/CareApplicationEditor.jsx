import { useEffect, useState } from 'react';
import api from '../api/axios';
import NumericInput from './NumericInput';

const sid = (v) => String(v?._id || v || '');
export default function CareApplicationEditor({ path, components, via, onChange }) {
  const [options, setOptions] = useState(null);
  const [error, setError] = useState('');
  const [selection, setSelection] = useState('');
  const [warehouse, setWarehouse] = useState('');
  const [appointment, setAppointment] = useState('');
  const [rows, setRows] = useState({});
  const [base, setBase] = useState('');
  const [wasteOnly, setWasteOnly] = useState(false);
  const [legacyReason, setLegacyReason] = useState('');
  useEffect(() => {
    let alive = true;
    api.get(`${path}/application-options`).then(({ data }) => { if (alive) {
      setOptions(data);
      const matching = data.appointments.filter((a) => a.matchesRecipe && a.applicationWarehouse);
      const eligible = data.appointments.filter((a) => a.applicationWarehouse && ['asistida', 'confirmada', 'pendiente'].includes(a.status));
      if (matching.length === 1) setAppointment(sid(matching[0]));
      else if (eligible.length === 1) setAppointment(sid(eligible[0]));
    } })
      .catch((e) => { if (alive) setError(e.response?.data?.message || 'No se pudo consultar el inventario. Vuelve a abrir la ventana.'); });
    return () => { alive = false; };
  }, [path]);
  const choices = options ? [
    ...options.prepaid.map((p) => ({ key: `p:${p._id}`, label: `${p.legacySale ? 'Prepagado anterior' : 'Prepagado'} · ${p.name} · ${p.remaining} pendientes · ${p.saleNumber || ''}`, service: sid(p.product), prepaid: p._id, policy: p.policy, legacySale: p.legacySale, recordOnly: p.recordOnly })),
    ...options.legacySales.map((s) => ({ key: `l:${s.sale}:${s.line}`, label: `Venta anterior · ${s.saleNumber || ''} · ${s.name}`, service: sid(s.service), legacySale: s.sale, legacyLine: s.line, legacyMaterials: s.materials,
      policy: s.applicationPolicy || options.services.find((p) => sid(p) === sid(s.service))?.policy, recordOnly: s.recordOnly })),
    ...options.services.map((s) => ({ key: `s:${s._id}`, label: `${s.policy.allowUnpaid ? 'Sin sesión prepagada' : 'Requiere autorización sin cobro en la cita'} · ${s.name}`, service: s._id, policy: s.policy })),
  ] : [];
  const choice = choices.find((c) => c.key === selection);
  const policy = choice?.policy;
  const assignedWarehouse = options?.appointments.find((a) => sid(a) === appointment)?.applicationWarehouse;
  const consumptionWarehouse = sid(assignedWarehouse) || warehouse || policy?.defaultWarehouse;
  const products = options?.products || [];
  const productById = (pid) => products.find((p) => sid(p) === sid(pid));
  const pendingUnits = (product) => (options?.holdings || []).filter((h) => h.mode === 'en_clinica' && sid(h.product) === sid(product?.holdingProduct || product))
    .reduce((n, h) => n + Number(h.remaining || 0), 0) / (product?.holdingFactor || 1);
  const applicable = (policy?.materials || []).filter((m) => (m.when !== 'infusion' || via !== 'directa') && (m.when !== 'direct' || via === 'directa'));
  const presetComponents = components.length ? [] : (policy?.suggestedComponents || []).map((m) => {
    const p = productById(m.product); return { code: p?.code, name: p?.name || 'Componente habitual', quantityApplied: m.quantity };
  });
  const componentRows = (components.length ? components : presetComponents).map((c, index) => {
    const product = products.find((p) => c.code && p.code === c.code);
    const qty = Number(c.quantityApplied) || 0;
    const consumed = product?.supplyProfile?.wholeUnits !== false ? Math.ceil(qty) : qty;
    const covered = Math.min(consumed, pendingUnits(product));
    return { key: `c:${index}`, kind: 'component', index, label: c.name,
      product: product?._id || '', quantityConsumed: consumed,
      quantityApplied: qty, source: covered > 0 ? 'patient_pending' : 'clinic', coveredQuantity: covered,
      reason: c.omitReason || '', ...rows[`c:${index}`] };
  });
  const materialRows = applicable.map((m) => ({ key: `m:${m.product}`, kind: 'material', product: m.product,
    label: `${productById(m.product)?.name || 'Material'} · ${m.requirement === 'alternative' ? `Elegir uno: ${m.group}` : m.requirement === 'required' ? 'Obligatorio' : 'Opcional'}`,
    quantityConsumed: m.requirement === 'required' ? m.quantity : 0, source: 'clinic', reason: '', ...rows[`m:${m.product}`] }));
  const baseRow = via !== 'directa' && base ? [{ key: 'base', kind: 'base', label: 'Solución base', product: base, quantityConsumed: 1, source: 'clinic', reason: '', ...rows.base }] : [];
  const materials = [...componentRows, ...materialRows, ...baseRow];
  const workflowRequired = Boolean(options && (options.services.length || options.prepaid.length));
  const payload = !options || error ? null : workflowRequired ? (choice && (choice.recordOnly || !policy.requireAssignedWarehouse || assignedWarehouse) ? {
    applicationService: choice.service, prepaid: choice.prepaid, legacySale: choice.legacySale,
    legacyLine: choice.legacyLine, legacyReason, warehouse: consumptionWarehouse, appointment: appointment || undefined,
    recordOnly: choice.recordOnly, wasteOnly: choice.recordOnly ? false : wasteOnly, materials: choice.recordOnly ? [] : materials.filter((r) => r.product).map((r) => ({ kind: r.kind, index: r.index,
      product: r.product, quantityApplied: r.quantityApplied, quantityConsumed: r.quantityConsumed, coveredQuantity: r.coveredQuantity,
      source: r.source, reason: r.reason, lot: r.lot || '' })),
  } : null) : {};
  const payloadKey = JSON.stringify(payload);
  useEffect(() => { onChange(payloadKey === 'null' ? null : JSON.parse(payloadKey)); }, [payloadKey, onChange]);
  const update = (key, patch) => setRows((r) => ({ ...r, [key]: { ...r[key], ...patch } }));
  if (error) return <p role="alert" className="text-red-700">{error}</p>;
  if (!options) return <p role="status">Consultando sesiones y materiales…</p>;
  if (!workflowRequired) return <p className="text-xs text-amber-800">Este catálogo conserva el registro anterior. Configura el consumo «Al confirmar la aplicación» en el servicio para vincular esta atención con el inventario.</p>;
  return <section className="rounded-xl border border-sky-200 bg-sky-50/40 p-3 space-y-3">
    <h4 className="font-semibold text-sm">Sesión y materiales realmente utilizados</h4>
    <select aria-label="Sesión o servicio" className="input" value={selection} onChange={(e) => { setSelection(e.target.value); setRows({}); setBase(''); setWarehouse(''); }}>
      <option value="">Selecciona la sesión prepagada o el servicio pendiente de cobro</option>{choices.map((c) => <option key={c.key} value={c.key}>{c.label}</option>)}
    </select>
    {choice?.recordOnly ? <>
      <p className="text-xs text-amber-800">Este servicio conserva el consumo al cobrar. Se registra la aplicación con su venta y saldo anteriores, sin emitir otra salida de inventario. Si se utilizaron materiales nuevos, configura el servicio por aplicación y confírmalos con su procedencia.</p>
      <input className="input" aria-label="Revisión de venta anterior" placeholder="Explica la revisión del cobro y sus consumos anteriores" value={legacyReason} onChange={(e) => setLegacyReason(e.target.value)} />
      <label className="block text-xs">Cita asociada<select className="input" value={appointment} onChange={(e) => setAppointment(e.target.value)}><option value="">Sin cita asociada</option>{options.appointments.map((a) => <option key={a._id} value={a._id}>{new Date(a.date).toLocaleDateString()} · {a.startTime} · {a.status}</option>)}</select></label>
    </> : choice && <>
      {!choice.prepaid && !choice.legacySale && <p className="text-xs text-amber-800">Sin una cortesía o canje autorizado para este servicio en la cita asociada, la aplicación queda pendiente de cobro.</p>}
      {choice.legacySale && <p className="text-xs text-amber-800">Revisa la venta anterior. Solo usa «Ya descontado en esa venta» para materiales respaldados por sus movimientos; el servidor verifica las cantidades.</p>}
      {choice.legacySale && <input className="input" aria-label="Revisión de venta anterior" placeholder="Explica cómo verificaste las sesiones y materiales de esta venta anterior" value={legacyReason} onChange={(e) => setLegacyReason(e.target.value)} />}
      <label className="block text-xs">Atención asignada por caja<select className="input" value={appointment} onChange={(e) => setAppointment(e.target.value)}><option value="">Selecciona la atención</option>{options.appointments.map((a) => <option key={a._id} value={a._id}>{new Date(a.date).toLocaleDateString()} · {a.startTime} · {a.status} · {a.applicationWarehouse?.name || 'Sin bodega asignada'}</option>)}</select></label>
      {assignedWarehouse ? <p role="status" className="text-xs text-sky-900">Los materiales saldrán de {assignedWarehouse.name}, la bodega asignada por caja a esta atención.</p>
        : policy.requireAssignedWarehouse ? <p className="text-xs text-amber-800">Selecciona una atención con bodega asignada. Si no aparece, caja debe volver a asignarla desde su punto de emisión.</p>
        : <label className="block text-xs">Bodega de consumo<select className="input" value={consumptionWarehouse || ''} onChange={(e) => setWarehouse(e.target.value)}><option value="">Seleccionar bodega</option>{options.warehouses.map((w) => <option key={w._id} value={w._id}>{w.code} · {w.name}</option>)}</select></label>}
      {via !== 'directa' && (policy.baseProducts || []).length > 0 && <label className="block text-xs">Presentación de cloruro / solución base {policy.requireBase && '(obligatoria)'}<select className="input" value={base} onChange={(e) => { setBase(e.target.value); setRows((r) => ({ ...r, base: undefined })); }}><option value="">Seleccionar presentación física</option>{policy.baseProducts.map((pid) => <option key={pid} value={pid}>{productById(pid)?.name || 'Producto inactivo: revisar configuración'}</option>)}</select></label>}
      {materials.map((r) => <div key={r.key} className="bg-white border rounded p-2 space-y-2">
        <p className="text-xs font-semibold m-0">{r.label}</p>
        {r.kind === 'component' && presetComponents.length > 0 && <label className="block text-xs">Cantidad aplicada del componente habitual<NumericInput className="input" min={0} value={r.quantityApplied} onChange={(e) => update(r.key, { quantityApplied: e.target.value })} /></label>}
        {r.kind === 'component' && <select aria-label={`Producto de ${r.label}`} className="input" value={r.product} onChange={(e) => {
          const covered = Math.min(Number(r.quantityConsumed), pendingUnits(productById(e.target.value)));
          update(r.key, { product: e.target.value, source: covered > 0 ? 'patient_pending' : 'clinic', coveredQuantity: covered, lot: '' });
        }}><option value="">Vincular con inventario</option>{products.map((p) => <option key={p._id} value={p._id}>{p.code} · {p.name}</option>)}</select>}
        <div className="grid sm:grid-cols-2 gap-2"><label className="text-xs">Unidades / envases consumidos<NumericInput className="input" min={0} value={r.quantityConsumed} onChange={(e) => update(r.key, { quantityConsumed: e.target.value })} /></label>
          <label className="text-xs">Procedencia<select className="input" value={r.source} onChange={(e) => update(r.key, { source: e.target.value, coveredQuantity: e.target.value === 'patient_pending' ? Math.min(Number(r.quantityConsumed), pendingUnits(productById(r.product))) : Number(r.quantityConsumed) })}><option value="clinic">Inventario de la clínica</option><option value="patient_pending">Precancelado del paciente, dejado aquí</option><option value="patient_brought">Lo trajo el paciente</option>{choice.legacySale && <option value="billed">Ya descontado en esa venta</option>}</select></label></div>
        {options.holdings.some((h) => sid(h.product) === sid(productById(r.product)?.holdingProduct || r.product) && h.mode === 'en_clinica') && <p className="text-xs text-sky-800">Pendiente a nombre del paciente: {options.holdings.filter((h) => sid(h.product) === sid(productById(r.product)?.holdingProduct || r.product) && h.mode === 'en_clinica').reduce((n, h) => n + h.remaining, 0) / (productById(r.product)?.holdingFactor || 1)} unidades de este producto. Selecciona su procedencia para usar ese saldo.</p>}
        {r.source === 'patient_brought' && <p className="text-xs text-sky-800">Registra el uso sin descontar inventario de la clínica.</p>}
        {r.source !== 'clinic' && <label className="block text-xs">De esas unidades, cuántas son del paciente / ya descontadas<NumericInput className="input" min={0} value={r.coveredQuantity ?? r.quantityConsumed} onChange={(e) => update(r.key, { coveredQuantity: e.target.value })} /><span>El resto lo aporta la clínica. Los precancelados dejados aquí también salen físicamente del inventario al utilizarse.</span></label>}
        {['clinic', 'patient_pending'].includes(r.source) && <label className="block text-xs">Lote utilizado<select className="input" value={r.lot || ''} onChange={(e) => update(r.key, { lot: e.target.value })}><option value="">Automático por orden de ingreso</option>{(options.lots || []).filter((l) => sid(l.product) === sid(r.product) && sid(l.warehouse) === sid(consumptionWarehouse)).filter((l, i, all) => all.findIndex((a) => a.lot === l.lot) === i).map((l) => <option key={l._id} value={l.lot}>{l.lot}{l.expiryDate ? ` · vence ${new Date(l.expiryDate).toLocaleDateString()}` : ''}</option>)}</select></label>}
        {productById(r.product)?.supplyProfile?.contentUnit && <p className="text-xs text-slate-500">Contenido por envase: {productById(r.product).supplyProfile.contentsPerUnit} {productById(r.product).supplyProfile.contentUnit}. La cantidad aplicada se registra por separado.</p>}
        <input aria-label={`Motivo de ${r.label}`} className="input text-xs" value={r.reason} placeholder="Motivo de omisión, variación, sustitución o desperdicio" onChange={(e) => update(r.key, { reason: e.target.value })} />
      </div>)}
      <label className="flex gap-2 text-xs text-amber-900"><input type="checkbox" checked={wasteOnly} onChange={(e) => setWasteOnly(e.target.checked)} />Se prepararon materiales, pero NO se aplicó. Registrar merma sin consumir sesión (explica el motivo en la nota).</label>
      <p className="text-xs text-slate-600">Confirma los envases abiertos o consumidos. Las fracciones sobrantes se registran como desperdicio. Las existencias no se reservan por los precancelados.</p>
    </>}
  </section>;
}
