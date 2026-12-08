import { useState } from 'react';
import { PODOLOGIA_EXAMEN_GRUPOS, PODOLOGIA_COMPLEMENTARIOS } from '../constants/specialtyCatalogs';

export function PodologiaExploracion({ value: p, onChange }) {
  const [lesion, setLesion] = useState('');
  const rows = p.exploracion || [];
  const setRow = (key, patch) => {
    const current = rows.find(r => r.key === key) || { key };
    const updated = { ...current, ...patch };
    onChange({ ...p, exploracion: [...rows.filter(r => r.key !== key), updated].filter(r => r.derecho || r.izquierdo || r.detalle) });
  };
  return <div className="space-y-4">
    <p className="text-xs text-slate-500">Exploración física: D = pie derecho; I = pie izquierdo. Marque cada lado y añada observaciones cuando corresponda.</p>
    <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
      {PODOLOGIA_EXAMEN_GRUPOS.map(g => <fieldset key={g.key} className="border border-slate-200 rounded-lg p-3 space-y-2">
        <legend className="text-sm font-semibold px-1">{g.label}</legend>
        {g.options.map(o => {
          const r = rows.find(r => r.key === o.key) || {};
          return <div key={o.key} className="space-y-1">
            <div className="flex items-center gap-3 text-sm"><span className="flex-1">{o.label}</span>
              {['derecho','izquierdo'].map((side,i) => <label key={side} className="flex items-center gap-1"><input type="checkbox" checked={!!r[side]} onChange={e => setRow(o.key, { [side]: e.target.checked })} aria-label={`${g.label}: ${o.label}, pie ${side}`} />{i === 0 ? 'D' : 'I'}</label>)}
            </div>
            {(r.derecho || r.izquierdo || r.detalle) && <input className="input" value={r.detalle || ''} onChange={e => setRow(o.key, { detalle: e.target.value })} placeholder="Observaciones" aria-label={`Observaciones: ${o.label}`} />}
          </div>;
        })}
      </fieldset>)}
    </div>
    <fieldset className="border border-slate-200 rounded-lg p-3"><legend className="text-sm font-semibold">Exámenes complementarios</legend>
      <div className="grid grid-cols-1 md:grid-cols-3 gap-3">{PODOLOGIA_COMPLEMENTARIOS.map(o => <label key={o.key} className="text-xs">{o.label}<input className="input" value={(p.complementarios || []).find(r => r.key === o.key)?.resultado || ''} onChange={e => onChange({ ...p, complementarios: [...(p.complementarios || []).filter(r => r.key !== o.key), { key: o.key, resultado: e.target.value }].filter(r => r.resultado) })} /></label>)}</div>
    </fieldset>
    <fieldset className="border border-slate-200 rounded-lg p-3 space-y-3"><legend className="text-sm font-semibold">Mapa de lesiones</legend>
      <p className="text-xs text-slate-500">Escriba la lesión y pulse su ubicación en el esquema. Cada marca queda numerada; puede eliminarla desde la lista.</p>
      <input className="input" value={lesion} onChange={e => setLesion(e.target.value)} placeholder="Descripción / símbolo de la lesión (p. ej. heloma, úlcera, onicomicosis)" aria-label="Lesión a marcar" />
      <MapasPies lesiones={p.lesiones || []} onAdd={(pie,vista,x,y) => { if (lesion.trim()) onChange({ ...p, lesiones: [...(p.lesiones || []), { pie,vista,x,y,descripcion:lesion.trim() }] }); }} />
      <p className="text-xs text-slate-500">Referencia de la hoja: HSP ⊕ · CC ⊙ · Tilosis ★ · Tilomas Ø · Helomas V · Onicocriptosis C · Onicomicosis M · Onicogrifosis G · Úlceras U.</p>
      {(p.lesiones || []).map((r,i) => <div key={i} className="text-sm flex gap-2"><span className="flex-1">{i+1}. Pie {r.pie}, {r.vista}: {r.descripcion}</span><button type="button" onClick={() => onChange({ ...p, lesiones: p.lesiones.filter((_,j)=>i!==j) })} className="text-red-600" aria-label={`Eliminar lesión ${i+1}`}>Eliminar</button></div>)}
    </fieldset>
    <label className="block text-sm font-medium">Tratamiento y evolución<textarea className="input mt-1" rows={4} value={p.tratamientoEvolucion || ''} onChange={e => onChange({ ...p, tratamientoEvolucion: e.target.value })} /></label>
  </div>;
}

export function MapasPies({ lesiones, onAdd }) {
  return <div className="grid grid-cols-2 md:grid-cols-4 gap-3">{['derecho','izquierdo'].flatMap(pie => ['dorso','planta'].map(vista => <div key={pie+vista} className="text-center text-xs">
    <span>Pie {pie} · {vista}</span>
    <svg viewBox="0 0 100 180" className={`w-full max-h-64 border rounded bg-slate-50 ${onAdd ? 'cursor-crosshair' : ''}`} role="img" aria-label={`Mapa del pie ${pie}, ${vista}`} onClick={e => {
      if (!onAdd) return;
      const point = e.currentTarget.createSVGPoint(); point.x=e.clientX; point.y=e.clientY;
      const pos = point.matrixTransform(e.currentTarget.getScreenCTM().inverse());
      onAdd(pie,vista,Math.max(0,Math.min(100,pos.x)),Math.max(0,Math.min(100,pos.y / 1.8)));
    }}>
      <g transform={pie === 'izquierdo' ? 'translate(100 0) scale(-1 1)' : ''} fill="#e2e8f0" stroke="#64748b">
        <path d="M28 54 C12 68 18 97 27 118 C31 132 24 154 36 167 C46 177 65 171 68 157 C70 144 60 132 65 112 C74 88 79 67 65 53 Z" />
        <ellipse cx="28" cy="37" rx="12" ry="20" /><ellipse cx="49" cy="30" rx="8" ry="17" /><ellipse cx="65" cy="35" rx="7" ry="15" /><ellipse cx="77" cy="44" rx="6" ry="13" /><ellipse cx="86" cy="56" rx="5" ry="11" />
      </g>
      {lesiones.map((r,i)=>r.pie===pie && r.vista===vista ? <g key={i}><circle cx={r.x} cy={r.y*1.8} r="6" fill="#be123c" /><text x={r.x} y={r.y*1.8+2.5} textAnchor="middle" fontSize="7" fill="white">{i+1}</text></g>:null)}
    </svg>
  </div>))}</div>;
}

export function PodologiaExploracionSummary({ p }) {
  return <div className="w-full space-y-2 text-sm">
    {PODOLOGIA_EXAMEN_GRUPOS.map(g => {
      const rows=g.options.flatMap(o => (p.exploracion || []).filter(r=>r.key===o.key && (r.derecho || r.izquierdo || r.detalle)).map(r=>`${o.label} (${[r.derecho && 'D',r.izquierdo && 'I'].filter(Boolean).join('/') || 'sin lado'}): ${r.detalle || ''}`));
      return rows.length ? <p key={g.key}><b>{g.label}:</b> {rows.join(' · ')}</p> : null;
    })}
    {PODOLOGIA_COMPLEMENTARIOS.map(o => { const r=(p.complementarios || []).find(r=>r.key===o.key); return r?.resultado ? <p key={o.key}><b>{o.label}:</b> {r.resultado}</p> : null; })}
    {p.lesiones?.length > 0 && <><MapasPies lesiones={p.lesiones} />{p.lesiones.map((r,i)=><p key={i}>{i+1}. Pie {r.pie}, {r.vista}: {r.descripcion}</p>)}</>}
    {p.tratamientoEvolucion && <p className="whitespace-pre-wrap"><b>Tratamiento y evolución:</b> {p.tratamientoEvolucion}</p>}
  </div>;
}
