import { useEffect, useState } from 'react';
import api from '../api/axios';
import NumericInput from './NumericInput';

export default function ApplicationConfigEditor({ value, profile, category, products, onChange, onProfileChange }) {
  const [warehouses, setWarehouses] = useState([]);
  const [error, setError] = useState('');
  const config = { mode: 'sale', materials: [], baseProducts: [], allowUnpaid: true, ...value };
  const supply = { kind: '', contentsPerUnit: 1, wholeUnits: true, contentUnit: '', ...profile };
  const physical = products.filter((p) => p.category === 'insumo' && !p.unlimited && !p.isComposite);
  const set = (key, val) => onChange({ ...config, [key]: val });
  const material = (index, patch) => set('materials', config.materials.map((m, i) => i === index ? { ...m, ...patch } : m));
  useEffect(() => {
    if (category !== 'servicio') return undefined;
    let alive = true;
    api.get('/patients/balances/warehouses').then(({ data }) => { if (alive) { setWarehouses(data); setError(''); } })
      .catch(() => { if (alive) setError('No se pudieron cargar las bodegas.'); });
    return () => { alive = false; };
  }, [category]);
  if (category === 'insumo') return <section className="sm:col-span-2 rounded-xl border border-slate-200 p-4 space-y-3">
    <h3 className="font-semibold">Presentación y uso en aplicaciones</h3>
    <label className="block text-sm">Tipo de material<select className="input mt-1" value={supply.kind} onChange={(e) => onProfileChange({ ...supply, kind: e.target.value })}>
      <option value="">Sin clasificación especial</option><option value="component">Ampolla / molécula / componente</option><option value="equipment">Equipo o utensilio</option><option value="base">Cloruro / solución base</option>
    </select></label>
    <div className="grid sm:grid-cols-2 gap-3"><label className="text-sm">Contenido por unidad de stock<NumericInput className="input mt-1" value={supply.contentsPerUnit} onChange={(e) => onProfileChange({ ...supply, contentsPerUnit: e.target.value })} /></label>
      <label className="text-sm">Unidad de contenido<input className="input mt-1" placeholder="Ej.: ml o unidades" value={supply.contentUnit} onChange={(e) => onProfileChange({ ...supply, contentUnit: e.target.value })} /></label></div>
    <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={supply.wholeUnits} onChange={(e) => onProfileChange({ ...supply, wholeUnits: e.target.checked })} />Se consumen envases / unidades de stock completos</label>
    <p className="text-xs text-slate-500">Ejemplo: una bolsa de 500 ml tiene contenido 500 y unidad «ml». Consumir una bolsa descuenta 1 unidad del stock; el volumen administrado se registra por separado.</p>
    <p className="text-xs text-slate-500">Crea un producto distinto para cada presentación. Si el frasco permite consumos parciales reutilizables, desmarca el consumo por envases completos.</p>
  </section>;
  if (category !== 'servicio') return null;
  return <section className="sm:col-span-2 rounded-xl border border-sky-200 bg-sky-50/40 p-4 space-y-3">
    <h3 className="font-semibold">Entrega, atención y consumo de materiales</h3>
    <label className="block text-sm">Momento del consumo<select className="input mt-1" value={config.mode} onChange={(e) => set('mode', e.target.value)}><option value="sale">Al cobrar: comportamiento anterior</option><option value="application">Al confirmar la aplicación o atención</option></select></label>
    <p className="text-xs text-slate-600">La configuración nueva se conserva en cada compra. No modifica ventas anteriores ni aparta existencias.</p>
    {config.mode === 'application' && <>
      <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={!!config.requireAssignedWarehouse} onChange={(e) => set('requireAssignedWarehouse', e.target.checked)} />Usar obligatoriamente la bodega que caja guardó al asignar la atención</label>
      <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={config.allowUnpaid !== false} onChange={(e) => set('allowUnpaid', e.target.checked)} />Permitir registrar atención pendiente de cobro</label>
      <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={!!config.allowSubstitution} onChange={(e) => set('allowSubstitution', e.target.checked)} />Permitir sustituciones de productos con motivo obligatorio</label>
      <label className="block text-sm">Componentes fuera de lo incluido<select className="input mt-1" value={config.extraPolicy || 'forbid'} onChange={(e) => set('extraPolicy', e.target.value)}><option value="forbid">No permitir exceder lo configurado</option><option value="pending_charge">Registrar como pendiente de cobro, sin cobrar automáticamente</option></select></label>
      <label className="block text-sm">Lotes vencidos<select className="input mt-1" value={config.expiryPolicy || 'warn'} onChange={(e) => set('expiryPolicy', e.target.value)}><option value="warn">Advertir y conservar constancia del consumo real</option><option value="block">Impedir confirmar consumo de lotes vencidos</option></select></label>
      <label className="block text-sm">Bodega sugerida<select className="input mt-1" value={config.defaultWarehouse || ''} onChange={(e) => set('defaultWarehouse', e.target.value)}><option value="">Seleccionar al aplicar</option>{warehouses.map((w) => <option key={w._id} value={w._id}>{w.code} · {w.name}</option>)}</select></label>{error && <p role="alert">{error}</p>}
      <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={!!config.requireBase} onChange={(e) => set('requireBase', e.target.checked)} />Exigir solución base cuando la aplicación no sea directa</label>
      <fieldset><legend className="text-sm font-medium">Soluciones base permitidas</legend><div className="max-h-40 overflow-auto space-y-1">{physical.filter((p) => p.supplyProfile?.kind === 'base' || config.baseProducts.includes(p._id)).map((p) => <label key={p._id} className="flex gap-2 text-sm"><input type="checkbox" checked={config.baseProducts.includes(p._id)} onChange={(e) => set('baseProducts', e.target.checked ? [...config.baseProducts, p._id] : config.baseProducts.filter((id) => id !== p._id))} />{p.name}</label>)}</div><p className="text-xs text-slate-500">Clasifica las presentaciones físicas como «Cloruro / solución base» para ofrecerlas aquí.</p></fieldset>
      <h4 className="text-sm font-semibold">Materiales propuestos por cada aplicación</h4>
      {config.materials.map((m, index) => <div key={index} className="rounded border bg-white p-3 space-y-2">
        <select aria-label={`Material ${index + 1}`} className="input" value={m.product} onChange={(e) => material(index, { product: e.target.value })}><option value="">Seleccionar insumo</option>{physical.map((p) => <option key={p._id} value={p._id}>{p.code} · {p.name}</option>)}</select>
        <div className="grid sm:grid-cols-3 gap-2"><label className="text-xs">Unidades de stock<NumericInput className="input" value={m.quantity} onChange={(e) => material(index, { quantity: e.target.value })} /></label>
          <label className="text-xs">Requisito<select className="input" value={m.requirement} onChange={(e) => material(index, { requirement: e.target.value })}><option value="required">Confirmación obligatoria</option><option value="optional">Opcional</option><option value="alternative">Alternativa de un grupo</option></select></label>
          <label className="text-xs">Cuándo proponer<select className="input" value={m.when || 'always'} onChange={(e) => material(index, { when: e.target.value })}><option value="always">Siempre</option><option value="infusion">Con solución base</option><option value="direct">Aplicación directa</option></select></label></div>
        {m.requirement === 'alternative' && <input aria-label="Grupo de alternativas" className="input" placeholder="Nombre del grupo (elegir una opción)" value={m.group || ''} onChange={(e) => material(index, { group: e.target.value })} />}
        <button type="button" className="text-red-700 text-sm" onClick={() => set('materials', config.materials.filter((_, i) => i !== index))}>Quitar material</button>
      </div>)}
      <button type="button" className="btn-secondary" onClick={() => set('materials', [...config.materials, { product: '', quantity: 1, requirement: 'required', when: 'always', group: '' }])}>Agregar material habitual</button>
      <p className="text-xs text-slate-500">Los ítems vinculados y las categorías permitidas de abajo definen los componentes sugeridos o incluidos. Enfermería confirma las cantidades reales, las omisiones y su procedencia.</p>
    </>}
  </section>;
}
