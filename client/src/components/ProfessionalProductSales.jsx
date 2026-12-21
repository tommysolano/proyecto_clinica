/**
 * RANKING POR PROFESIONAL (rediseño dic-2026): tarjetas de resumen y una fila por
 * profesional que se despliega con lo que vendió, los sueros aplicados y los
 * servicios realizados, ítem por ítem, y el botón de su PDF.
 */
import { Fragment, useState } from 'react';
import { HiOutlineArrowDownTray } from 'react-icons/hi2';

const money = (v) => `$${Number(v || 0).toLocaleString('es-EC', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const box = 'bg-white border border-slate-200 rounded-2xl p-4';
const cell = 'p-3 border-t border-slate-100';

const COLUMNAS = [
  ['attendedPatients', 'Pacientes atendidos'],
  ['attendedBuyers', 'De ellos, compraron'],
  ['quantity', 'Unidades vendidas'],
  ['total', 'Importe vendido'],
  ['invoices', 'Ventas'],
  ['serumApplications', 'Sueros aplicados'],
  ['performedServices', 'Servicios realizados'],
];

function Lista({ titulo, filas, unidad, vacio }) {
  return (
    <div className="bg-white border border-slate-200 rounded-xl p-3 min-w-0">
      <h3 className="text-sm font-semibold text-slate-700 mb-2">{titulo}</h3>
      {!filas.length ? <p className="text-xs text-slate-400">{vacio}</p> : (
        <ul className="max-h-72 overflow-y-auto divide-y divide-slate-100 text-sm">
          {filas.map((f) => (
            <li key={`${f.name}-${f.kind || ''}`} className="flex items-start justify-between gap-3 py-1.5">
              <span className="text-slate-700 min-w-0">
                {f.name}
                {f.kind && f.kind !== 'Producto' && <span className="ml-1.5 text-[10px] uppercase tracking-wide text-indigo-600">{f.kind}</span>}
              </span>
              <span className="font-semibold text-slate-800 whitespace-nowrap">{f.quantity} <span className="font-normal text-xs text-slate-400">{unidad}</span></span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

export default function ProfessionalProductSales({ data, onPdf, loading }) {
  const [orden, setOrden] = useState({ key: 'total', dir: -1 });
  const [abierto, setAbierto] = useState(null);
  const [bajando, setBajando] = useState(null);
  if (!data) return null;
  const s = data.summary;
  const ranking = [...data.byDoctor].sort((a, b) => orden.dir * ((a[orden.key] || 0) - (b[orden.key] || 0)) || a.name.localeCompare(b.name));
  const ordenarPor = (key) => setOrden((o) => ({ key, dir: o.key === key ? -o.dir : -1 }));
  const descargar = async (d) => {
    setBajando(d.id);
    try { await onPdf(d); } finally { setBajando(null); }
  };

  return (
    <div className="space-y-4" aria-busy={loading}>
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
        {[
          ['Unidades vendidas', s.quantity], ['Importe vendido', money(s.total)], ['Compradores del período', s.patients], ['Profesionales con ventas', s.doctors],
          ['Sueros aplicados', data.serums.count], ['Pacientes con suero aplicado', data.serums.patients], ['Servicios realizados', data.services.count], ['Pacientes con servicios realizados', data.services.patients],
        ].map(([titulo, valor]) => (
          <div className={box} key={titulo}><p className="text-xs text-slate-500">{titulo}</p><p className="text-2xl font-semibold text-slate-800">{valor}</p></div>
        ))}
      </div>

      <div className={`${box} overflow-x-auto`}>
        <h2 className="font-semibold text-slate-800 mb-2">Ranking por profesional</h2>
        <table className="w-full text-sm">
          <thead className="text-xs text-slate-500">
            <tr>
              <th className="p-3 text-left">Profesional</th>
              {COLUMNAS.map(([key, label]) => (
                <th key={key} className="p-3 text-right">
                  <button type="button" onClick={() => ordenarPor(key)} className="bg-transparent border-none p-0 cursor-pointer text-xs text-slate-500 hover:text-emerald-700 font-semibold">
                    {label}{orden.key === key ? (orden.dir < 0 ? ' ↓' : ' ↑') : ''}
                  </button>
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {!ranking.length && <tr><td colSpan={COLUMNAS.length + 1} className="p-6 text-center text-slate-400">No hay profesionales para estos filtros.</td></tr>}
            {ranking.map((r, i) => (
              <Fragment key={r.id}>
                <tr className="hover:bg-slate-50 cursor-pointer" onClick={() => setAbierto(abierto === r.id ? null : r.id)}>
                  <td className={`${cell} font-medium text-slate-800`}>{abierto === r.id ? '▾' : '▸'} {i + 1}. {r.name}</td>
                  {COLUMNAS.map(([key]) => (
                    <td key={key} className={`${cell} text-right ${key === 'total' ? 'font-semibold' : ''}`}>{key === 'total' ? money(r.total) : r[key] || 0}</td>
                  ))}
                </tr>
                {abierto === r.id && (
                  <tr className="bg-slate-50/70">
                    <td colSpan={COLUMNAS.length + 1} className="p-3">
                      <div className="flex justify-end mb-3">
                        <button type="button" onClick={() => descargar(r)} disabled={bajando === r.id}
                          className="flex items-center gap-1.5 px-3 py-2 rounded-xl bg-emerald-600 text-white text-sm border-none cursor-pointer hover:bg-emerald-700 disabled:opacity-50">
                          <HiOutlineArrowDownTray className="w-4 h-4" /> {bajando === r.id ? 'Generando PDF…' : 'Descargar PDF'}
                        </button>
                      </div>
                      <div className="grid grid-cols-1 lg:grid-cols-3 gap-3">
                        <Lista titulo="Lo que más vendió" filas={r.items || []} unidad="u." vacio="Sin ventas en el período." />
                        <Lista titulo="Sueros aplicados" filas={r.serumsDetail || []} unidad="dosis" vacio="Sin sueros aplicados en el período." />
                        <Lista titulo="Servicios que más realizó" filas={r.servicesDetail || []} unidad="veces" vacio="Sin servicios realizados en el período." />
                      </div>
                    </td>
                  </tr>
                )}
              </Fragment>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}
