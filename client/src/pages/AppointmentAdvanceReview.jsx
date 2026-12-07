import { useCallback, useEffect, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import api from '../api/axios';
import { useAuth } from '../context/AuthContext';
import toast from 'react-hot-toast';

const when = (v) => new Date(v).toLocaleString('es-EC', { timeZone: 'America/Guayaquil' });
const safeUrl = (v) => typeof v === 'string' && (/^https?:\/\//i.test(v) || /^\/(?!\/)/.test(v)) ? v : null;

function Attachment({ message }) {
  const url = safeUrl(message.mediaUrl);
  if (!url) return message.mediaType ? <p className="text-amber-800 text-xs">Adjunto no disponible. Solicita al call center recuperar el comprobante antes de confirmar.</p> : null;
  if (['image', 'sticker'].includes(message.mediaType)) return <a href={url} target="_blank" rel="noopener noreferrer"><img src={url} alt={message.mediaName || 'Imagen del chat: abrir para ampliar'} loading="lazy" className="max-h-96 max-w-full rounded-lg object-contain" /></a>;
  if (message.mediaType === 'audio') return <audio src={url} controls preload="none" className="max-w-full" />;
  if (message.mediaType === 'video') return <video src={url} controls preload="metadata" className="max-h-96 max-w-full rounded-lg" />;
  return <a href={url} target="_blank" rel="noopener noreferrer" className="underline text-sky-800">Abrir {message.mediaName || 'comprobante / archivo adjunto'}</a>;
}

export default function AppointmentAdvanceReview() {
  const { patientId, appointmentId } = useParams();
  const { hasRole } = useAuth();
  const [data, setData] = useState(null);
  const [conversation, setConversation] = useState('');
  const [method, setMethod] = useState('');
  const [reviewed, setReviewed] = useState(false);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const path = `/patients/${patientId}/appointment-advances/${appointmentId}`;
  const load = useCallback(async () => {
    try {
      const { data: result } = await api.get(`${path}/chat`, { params: { conversation: conversation || undefined } });
      setData(result); setMethod(result.appointment.advanceMethod || ''); setReviewed(false); setError('');
    } catch (e) { setError(e.response?.data?.message || 'No se pudo cargar el chat del pago.'); }
  }, [path, conversation]);
  useEffect(() => { setData(null); load(); }, [load]);
  const older = async () => {
    setBusy(true);
    try {
      const { data: previous } = await api.get(`${path}/chat`, { params: { conversation: data.conversation, before: data.next } });
      setData((current) => ({ ...current, next: previous.next, messages: [...previous.messages, ...current.messages] }));
    } catch (e) { toast.error(e.response?.data?.message || 'No se pudieron cargar los mensajes anteriores.'); }
    finally { setBusy(false); }
  };
  const confirm = async () => {
    setBusy(true);
    try {
      await api.post(`${path}/confirm`, { conversation: data.conversation, amount: data.appointment.advanceAmount, advanceMethod: method, reviewed });
      toast.success('Saldo confirmado e incorporado. Ya puede utilizarse al cobrar.');
      await load();
    } catch (e) { toast.error(e.response?.data?.message || 'No se pudo confirmar el saldo.'); }
    finally { setBusy(false); }
  };
  if (error) return <div role="alert" className="p-4 text-red-700">{error}<button type="button" className="btn-secondary ml-3" onClick={load}>Reintentar</button></div>;
  if (!data) return <p role="status" className="p-4">Cargando conversación y comprobantes…</p>;
  return <div className="max-w-5xl mx-auto space-y-4">
    <header><h1 className="text-2xl font-bold">Revisar pago de call center</h1><p className="font-semibold">{data.patientName} · ${Number(data.appointment.advanceAmount).toFixed(2)}</p><p className="text-sm text-slate-600">{data.appointment.serviceName} · Registrado: {when(data.appointment.advanceReportedAt)}</p></header>
    <section className="rounded-xl border p-4 bg-white space-y-3">
      <p className="text-sm text-slate-600">Esta vista permite leer la conversación y abrir sus comprobantes. No envía mensajes ni modifica el chat.</p>
      {data.conversations.length > 1 && <label className="block text-sm">Selecciona el chat donde se realizó el pago<select className="input mt-1" value={conversation} onChange={(e) => setConversation(e.target.value)}><option value="">Seleccionar conversación</option>{data.conversations.map((c) => <option key={c._id} value={c._id}>{c.contactName || c.phone} · {c.channel || 'WhatsApp'} · {c.phone}</option>)}</select></label>}
      {!data.conversations.length && <p role="alert" className="text-amber-800">No hay un chat vinculado a este pago. Solicita al call center vincular el paciente con la conversación del comprobante antes de confirmar.</p>}
      {data.conversation && hasRole('admin') && <Link to={`/chats?chat=${data.conversation}`} target="_blank" rel="noopener noreferrer" className="text-sky-700 underline text-sm">Abrir chat de administración</Link>}
    </section>
    {data.conversation && <section aria-label="Conversación del pago" className="rounded-xl border bg-slate-50 p-3 sm:p-5 space-y-3">
      <button type="button" disabled={busy} onClick={load} className="btn-secondary">Actualizar conversación</button>
      {data.next && <button type="button" disabled={busy} onClick={older} className="btn-secondary ml-2">Cargar mensajes anteriores</button>}
      {!data.messages.length && <p>No hay mensajes disponibles en esta conversación. Verifica el respaldo antes de confirmar.</p>}
      {data.messages.map((m) => <article key={m._id} className={`rounded-xl border p-3 max-w-[95%] sm:max-w-[85%] break-words ${m.direction === 'out' ? 'ml-auto bg-emerald-50' : 'bg-white'}`}>
        <p className="text-xs text-slate-500 mb-2">{m.kind === 'event' ? 'Sistema' : m.direction === 'out' ? 'Clínica' : 'Contacto'} · {when(m.createdAt)}</p>
        {m.replyTo?.body && <blockquote className="border-l-2 pl-2 text-xs text-slate-500 mb-2">{m.replyTo.body}</blockquote>}
        <Attachment message={m} />
        {m.body && <p className="whitespace-pre-wrap text-sm">{m.body}</p>}
      </article>)}
    </section>}
    <section className="rounded-xl border bg-white p-4 space-y-3">
      {data.appointment.confirmed ? <p role="status" className="text-emerald-800 font-semibold">Este pago ya está incorporado al saldo a favor.{data.appointment.verifiedAt && ` Verificado: ${when(data.appointment.verifiedAt)}.`}</p> : hasRole('admin', 'cajero', 'contabilidad') ? <>
        <h2 className="font-semibold">Confirmar saldo a favor</h2>
        <p className="text-sm text-slate-600">Confirma únicamente si el dinero fue recibido y no está registrado ya en Cobros. Se registrará un anticipo, sin emitir factura.</p>
        <label className="block text-sm">Forma de pago verificada<select className="input mt-1" value={method} onChange={(e) => setMethod(e.target.value)}><option value="">Seleccionar cómo pagó</option><option value="efectivo">Efectivo</option><option value="transferencia">Transferencia</option><option value="tarjeta_credito">Tarjeta de crédito</option><option value="tarjeta_debito">Tarjeta de débito</option></select></label>
        <label className="flex gap-2 text-sm"><input type="checkbox" checked={reviewed} disabled={!data.conversation || !data.messages.length} onChange={(e) => setReviewed(e.target.checked)} />Revisé el chat y el comprobante, y verifiqué la recepción de este importe.</label>
        <button type="button" disabled={busy || !reviewed || !method || !data.conversation} onClick={confirm} className="btn-primary disabled:opacity-50">{busy ? 'Confirmando…' : `Confirmar saldo de $${Number(data.appointment.advanceAmount).toFixed(2)}`}</button>
      </> : <p>La confirmación del saldo corresponde a caja, contabilidad o administración.</p>}
    </section>
  </div>;
}
