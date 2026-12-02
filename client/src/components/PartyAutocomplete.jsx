import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import api from '../api/axios';

/**
 * Campo «a nombre de quién» con sugerencias: se escribe libre, y mientras se teclea
 * aparecen las personas registradas que coinciden (Personas, Empleados y Pacientes,
 * por palabras y sin tildes: «villa» → VILLALVA). Elegir una pone su nombre; si no
 * está registrada, lo escrito vale igual.
 *
 * Props: value, onChange(nombre), placeholder, className.
 */
export default function PartyAutocomplete({ value = '', onChange, placeholder = '', className = '' }) {
  const [open, setOpen] = useState(false);
  const [items, setItems] = useState([]);
  const [loading, setLoading] = useState(false);
  const [highlight, setHighlight] = useState(0);
  const [coords, setCoords] = useState(null);
  const [tecleado, setTecleado] = useState(false); // solo busca cuando el usuario escribe
  const inputRef = useRef(null);
  const panelRef = useRef(null);
  const pedido = useRef(0);

  // Busca 300 ms después de la última tecla y descarta respuestas viejas.
  useEffect(() => {
    if (!tecleado) return undefined;
    const q = String(value || '').trim();
    if (q.length < 2) { setItems([]); setLoading(false); return undefined; }
    const n = ++pedido.current;
    setLoading(true);
    const t = setTimeout(() => {
      api.get('/banks/parties', { params: { q } })
        .then((r) => { if (n === pedido.current) { setItems(r.data || []); setHighlight(0); } })
        .catch(() => { if (n === pedido.current) setItems([]); })
        .finally(() => { if (n === pedido.current) setLoading(false); });
    }, 300);
    return () => clearTimeout(t);
  }, [value, tecleado]);

  const place = () => {
    const el = inputRef.current;
    if (!el) return;
    const r = el.getBoundingClientRect();
    const spaceBelow = window.innerHeight - r.bottom;
    const openUp = spaceBelow < 220 && r.top > spaceBelow;
    const width = Math.min(Math.max(r.width, 300), window.innerWidth - 16);
    let left = r.left;
    if (left + width > window.innerWidth - 8) left = Math.max(8, window.innerWidth - 8 - width);
    setCoords({
      left, width,
      top: openUp ? undefined : r.bottom + 4,
      bottom: openUp ? window.innerHeight - r.top + 4 : undefined,
      maxH: Math.min(320, Math.max(160, (openUp ? r.top : spaceBelow) - 12)),
    });
  };
  const visible = open && String(value || '').trim().length >= 2 && (loading || items.length > 0 || tecleado);
  useLayoutEffect(() => { if (visible) place(); }, [visible, items.length]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (!visible) return undefined;
    const reposition = () => place();
    const onDoc = (e) => {
      if (inputRef.current?.contains(e.target) || panelRef.current?.contains(e.target)) return;
      setOpen(false);
    };
    // Escape cierra solo las sugerencias, no el modal.
    const onEsc = (e) => { if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); setOpen(false); } };
    window.addEventListener('scroll', reposition, true);
    window.addEventListener('resize', reposition);
    document.addEventListener('mousedown', onDoc);
    document.addEventListener('keydown', onEsc, true);
    return () => {
      window.removeEventListener('scroll', reposition, true);
      window.removeEventListener('resize', reposition);
      document.removeEventListener('mousedown', onDoc);
      document.removeEventListener('keydown', onEsc, true);
    };
  }, [visible]); // eslint-disable-line react-hooks/exhaustive-deps

  const choose = (p) => { onChange(p.name); setOpen(false); setTecleado(false); setItems([]); };

  return (
    <>
      <input
        ref={inputRef}
        value={value}
        onChange={(e) => { onChange(e.target.value); setTecleado(true); setOpen(true); }}
        onFocus={() => setOpen(true)}
        onKeyDown={(e) => {
          if (!visible || !items.length) return;
          if (e.key === 'ArrowDown') { e.preventDefault(); setHighlight((h) => Math.min(h + 1, items.length - 1)); }
          else if (e.key === 'ArrowUp') { e.preventDefault(); setHighlight((h) => Math.max(h - 1, 0)); }
          else if (e.key === 'Enter') { e.preventDefault(); if (items[highlight]) choose(items[highlight]); }
        }}
        placeholder={placeholder}
        autoComplete="off"
        className={className}
      />
      {visible && coords && createPortal(
        <div
          ref={panelRef}
          style={{ position: 'fixed', left: coords.left, width: coords.width, top: coords.top, bottom: coords.bottom, zIndex: 10001, maxHeight: coords.maxH }}
          className="bg-white rounded-xl shadow-2xl shadow-slate-900/20 ring-1 ring-slate-900/10 overflow-y-auto"
        >
          {loading && !items.length && <div className="px-3 py-3 text-xs text-slate-400">Buscando…</div>}
          {!loading && !items.length && (
            <div className="px-3 py-3 text-xs text-slate-400">Nadie registrado con ese nombre: se guardará tal como lo escribiste.</div>
          )}
          {items.map((p, i) => (
            <button
              type="button"
              key={`${p.tipo}|${p.id}|${p.name}`}
              onMouseEnter={() => setHighlight(i)}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => choose(p)}
              className={`w-full text-left px-3 py-2 text-sm flex items-center justify-between gap-2 ${i === highlight ? 'bg-emerald-50' : ''}`}
            >
              <span className="min-w-0">
                <span className="block truncate text-slate-700">{p.name}</span>
                {p.id && <span className="block text-[11px] text-slate-400 font-mono">{p.id}</span>}
              </span>
              <span className="shrink-0 text-[10px] font-semibold px-2 py-0.5 rounded-full bg-slate-100 text-slate-500">{p.tipo}</span>
            </button>
          ))}
        </div>,
        document.body,
      )}
    </>
  );
}
