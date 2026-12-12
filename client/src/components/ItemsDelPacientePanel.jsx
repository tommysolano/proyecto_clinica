import { useEffect, useState } from 'react';
import api from '../api/axios';
import PatientItemFulfillmentModal from './PatientItemFulfillmentModal';
import { useAuth } from '../context/AuthContext';
import { useSocketEvent } from '../context/SocketContext';
import { fmtDate } from '../utils/date';
import CederAPacienteModal from './CederAPacienteModal';

/**
 * LO QUE EL PACIENTE TIENE A SU NOMBRE (oct-2026, ver server models/PatientItem).
 *
 *  · Guardado en la clínica — lo compró y NO se lo llevó. Ya está pagado: no se le
 *    cobra otra vez. Sale del inventario cuando se le aplica (en el cobro del
 *    servicio que lo usa, o aquí con «Aplicar» si vino solo a ponérselo).
 *  · Se lo llevó — ítems vinculados de un servicio que compró y se llevó: si los
 *    trae, al cobrar se marcan «Lo trajo el paciente» y no se descuentan.
 *
 * Arriba de la ficha, para que lo vea quien cobra y quien lo aplica. Sin nada a su
 * nombre no se pinta.
 */
export default function ItemsDelPacientePanel({ patientId }) {
  const { hasRole, activeClinic } = useAuth();
  const puedeVer = hasRole('admin', 'cajero', 'contabilidad') && !hasRole('doctor', 'enfermero');
  const puedeAplicar = hasRole('admin', 'enfermero');
  // Ceder a otro paciente (nov-2026): es plata del paciente, lo hace caja o administración.
  const puedeCeder = hasRole('admin', 'cajero');
  const [cediendo, setCediendo] = useState(null);
  const [items, setItems] = useState([]);
  const [aplicando, setAplicando] = useState(null); // { item, quantity, note }
  const [error, setError] = useState('');
  const [revision, setRevision] = useState(0);
  useSocketEvent('clinicalRecord:updated', (event) => {
    if (String(event?.patient?._id || event?.patient) === String(patientId)) setRevision((n) => n + 1);
  });

  useEffect(() => {
    if (!puedeVer || !patientId) return undefined;
    let vivo = true;
    api.get(`/patients/${patientId}/items`)
      .then((r) => { if (vivo) { setItems(Array.isArray(r.data) ? r.data : []); setError(''); } })
      .catch(() => { if (vivo) setError('No se pudieron consultar los productos pendientes.'); });
    return () => { vivo = false; };
  }, [patientId, puedeVer, revision, activeClinic?._id]);

  if (!puedeVer) return null;
  if (error) return <p role="alert" className="text-red-700">{error} <button onClick={() => setRevision((n) => n + 1)}>Reintentar</button></p>;
  if (!items.length) return null;
  const enClinica = items.filter((i) => i.mode === 'en_clinica');
  const llevados = items.filter((i) => i.mode === 'llevado');

  const fila = (i) => (
    <li key={i._id} className="flex flex-wrap items-center gap-x-2 gap-y-1 py-1.5 border-t border-amber-100 first:border-t-0">
      <span className="flex-1 min-w-[10rem] text-sm text-slate-800 break-words">
        <strong>{i.productName}</strong>
        <span className="text-slate-600"> · le quedan <strong>{i.remaining}</strong>{i.quantity !== i.remaining ? ` de ${i.quantity}` : ''}</span>
        <span className="block text-[11px] text-slate-500">
          {i.mode === 'en_clinica' ? 'Comprado' : 'Comprado y llevado'} el {fmtDate(i.date)}{i.saleNumber ? ` · ${i.saleNumber}` : ''}
          {i.cedidoPor && <span className="text-indigo-700"> · cedido por {i.cedidoPor}</span>}
        </span>
      </span>
      {puedeCeder && i.mode === 'en_clinica' && (
        <button
          type="button"
          onClick={() => setCediendo(i)}
          className="px-2.5 py-1 text-xs rounded-lg cursor-pointer bg-white border border-amber-300 text-amber-800 hover:bg-amber-100"
        >
          Ceder
        </button>
      )}
      {puedeCeder && i.mode === 'en_clinica' && <button type="button" className="btn-secondary" onClick={() => setAplicando({ item: { ...i, patient: patientId }, action: 'entregar' })}>Entregar</button>}
      {i.requiresApplication && <span className="text-xs text-sky-800">Se confirma al administrar el suero.</span>}
      {puedeAplicar && !i.requiresApplication && (
        <button
          type="button"
          onClick={() => setAplicando({ item: { ...i, patient: patientId }, action: 'aplicar' })}
          className="px-2.5 py-1 text-xs rounded-lg border-none cursor-pointer bg-amber-600 hover:bg-amber-700 text-white"
        >
          Aplicar
        </button>
      )}
    </li>
  );

  return (
    <section className="rounded-2xl border border-amber-300 bg-amber-50/70 px-4 py-3">
      {enClinica.length > 0 && (
        <>
          <h3 className="text-sm font-semibold text-amber-900 m-0">Guardado en la clínica a su nombre · ya pagado</h3>
          <p className="text-[11px] text-amber-800 mt-0.5 mb-1">
            Lo compró y lo dejó en la clínica. No se le cobra otra vez: enfermería confirma los materiales desde Administrar en la receta del suero. Para otros productos se utiliza Aplicar. Con «Ceder» pasa a nombre de otro paciente.
          </p>
          <ul className="list-none m-0 p-0">{enClinica.map(fila)}</ul>
        </>
      )}
      {llevados.length > 0 && (
        <div className={enClinica.length ? 'mt-3' : ''}>
          <h3 className="text-sm font-semibold text-amber-900 m-0">Se lo llevó (puede traerlo para aplicárselo)</h3>
          <p className="text-[11px] text-amber-800 mt-0.5 mb-1">
            Si lo trae, enfermería indica «Lo trajo el paciente» al confirmar la aplicación: no se descuenta del inventario.
          </p>
          <ul className="list-none m-0 p-0">{llevados.map(fila)}</ul>
        </div>
      )}

      <PatientItemFulfillmentModal item={aplicando?.item} action={aplicando?.action} onClose={() => setAplicando(null)} onDone={(data) => { setItems(data.items || []); setAplicando(null); }} />
      <CederAPacienteModal
        isOpen={!!cediendo}
        onClose={() => setCediendo(null)}
        titulo={cediendo ? `Ceder ${cediendo.productName}` : ''}
        maximo={Number(cediendo?.remaining || 0)}
        enteros={false}
        excluir={patientId}
        url={cediendo ? `/patients/${patientId}/items/${cediendo._id}/ceder` : ''}
        onDone={(data) => setItems(Array.isArray(data?.items) ? data.items : items)}
      />
    </section>
  );
}
