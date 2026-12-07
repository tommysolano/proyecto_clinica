import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import api from '../api/axios';

export default function ApplicationChargesPanel() {
  const [page, setPage] = useState(1);
  const [search, setSearch] = useState('');
  const [revision, setRevision] = useState(0);
  const [data, setData] = useState(null);
  const [error, setError] = useState('');
  useEffect(() => {
    const controller = new AbortController();
    const timer = setTimeout(() => { setError(''); setData(null); api.get('/patients/application-charges', { params: { page, search }, signal: controller.signal })
      .then(({ data: result }) => { if (!controller.signal.aborted) setData(result); })
      .catch(() => { if (!controller.signal.aborted) setError('No se pudieron cargar las aplicaciones pendientes.'); }); }, 250);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [page, search, revision]);
  return <section className="rounded-xl border p-4 space-y-3">
    <h2 className="text-lg font-semibold">Aplicaciones y materiales pendientes de cobro</h2>
    <p className="text-sm">En Nueva venta selecciona al paciente y agrega el servicio o material. Marca la aplicación pendiente para asociar su cobro; los materiales ya utilizados no vuelven a descontarse.</p>
    <div className="flex gap-2"><input className="input" aria-label="Buscar aplicaciones pendientes" placeholder="Buscar paciente o servicio" value={search} onChange={(e) => { setSearch(e.target.value); setPage(1); }} /><button type="button" className="btn-secondary" onClick={() => setRevision((r) => r + 1)}>Actualizar</button></div>
    {error ? <p role="alert">{error}</p> : !data ? <p role="status">Cargando…</p> : <>
      <p>{data.total} aplicaciones con cobros pendientes</p>
      <div className="overflow-x-auto"><table className="w-full text-sm text-left"><thead><tr><th className="p-2">Paciente</th><th className="p-2">Fecha</th><th className="p-2">Pendiente</th></tr></thead><tbody>{data.rows.map((a) => <tr key={a._id} className="border-t"><td className="p-2">{a.patientName}</td><td className="p-2">{new Date(a.date).toLocaleDateString()}</td><td className="p-2">{a.servicePending && <p>{a.serviceName} · 1 sesión</p>}{a.materials.map((m) => <p key={m.index}>{m.quantity} × {m.name}</p>)}<Link to="/sales" className="underline text-sky-700">Ir a ventas</Link></td></tr>)}</tbody></table></div>
      <div className="flex justify-end gap-3"><button className="btn-secondary" disabled={page === 1} onClick={() => setPage((p) => p - 1)}>Anterior</button><span>Página {page}</span><button className="btn-secondary" disabled={page * data.limit >= data.total} onClick={() => setPage((p) => p + 1)}>Siguiente</button></div>
    </>}
  </section>;
}
