import { useEffect, useState } from 'react';
import api from '../../api/axios';
import Field from '../../components/Field';
import Spinner from '../../components/Spinner';
import useDebounce from '../../hooks/useDebounce';

/**
 * Elegir un documento (factura o compra) buscándolo en el servidor. Sin escribir nada
 * muestra los últimos. `render(doc)` devuelve { titulo, detalle, valor }.
 */
export default function BuscadorDocumento({ url, params, label, placeholder, vacio, render, onPick }) {
  const [texto, setTexto] = useState('');
  const [hallado, setHallado] = useState({});
  const q = useDebounce(texto.trim(), 350);
  const fijos = JSON.stringify(params || {});
  // Lo hallado vale solo para la búsqueda que lo pidió; mientras llega la nueva se ve «cargando».
  const clave = `${url}|${fijos}|${q}`;
  const { filas, error } = hallado.clave === clave ? hallado : {};

  useEffect(() => {
    const control = new AbortController();
    api.get(url, { params: { ...JSON.parse(fijos), q }, signal: control.signal })
      .then(({ data }) => setHallado({ clave, filas: Array.isArray(data) ? data : data.items || [] }))
      .catch((e) => { if (!control.signal.aborted) setHallado({ clave, filas: [], error: e.response?.data?.message || 'No se pudo buscar' }); });
    return () => control.abort();
  }, [url, fijos, q, clave]);

  return (
    <div className="space-y-3">
      <Field label={label}>
        <input autoFocus value={texto} onChange={(e) => setTexto(e.target.value)} placeholder={placeholder}
          className="w-full border border-slate-200 rounded-xl px-3.5 py-2.5" />
      </Field>
      <div className="border border-slate-200 rounded-xl divide-y max-h-[50vh] overflow-y-auto">
        {!filas && <div className="p-6 flex justify-center"><Spinner className="h-5 w-5" /></div>}
        {filas && !filas.length && <p className="p-5 text-sm text-slate-500">{error || vacio}</p>}
        {filas?.map((f) => {
          const { titulo, detalle, valor } = render(f);
          return (
            <button key={f._id} type="button" onClick={() => onPick(f)} className="w-full text-left px-4 py-3 flex items-center justify-between gap-4 hover:bg-emerald-50">
              <span className="min-w-0">
                <span className="block text-sm font-medium text-slate-800">{titulo}</span>
                <span className="block text-xs text-slate-500">{detalle}</span>
              </span>
              <span className="font-mono text-sm shrink-0">{valor}</span>
            </button>
          );
        })}
      </div>
    </div>
  );
}
