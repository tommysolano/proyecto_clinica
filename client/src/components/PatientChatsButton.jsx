import { useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { HiOutlineChatBubbleLeftRight } from 'react-icons/hi2';
import toast from 'react-hot-toast';
import api from '../api/axios';
import { useAuth } from '../context/AuthContext';
import { fmtDateTime } from '../utils/date';
import Modal from './Modal';

const channels = { whatsapp: 'WhatsApp', messenger: 'Messenger', instagram: 'Instagram', tiktok: 'TikTok', sms: 'SMS', web: 'Web' };
const statuses = { open: 'Abierto', closed: 'Cerrado', archived: 'Archivado' };

export default function PatientChatsButton({ patientId }) {
  const { hasRole, user } = useAuth();
  const navigate = useNavigate();
  const [loading, setLoading] = useState(false);
  const [chats, setChats] = useState(null);
  const requestRef = useRef(null);
  useEffect(() => () => requestRef.current?.abort(), []);

  if (!user?.isSuperAdmin && !hasRole('admin', 'call_center', 'marketing')) return null;

  const openChat = (chat) => navigate(`/chats?chat=${encodeURIComponent(chat._id)}`);
  const findChats = async () => {
    if (loading || requestRef.current) return;
    const controller = new AbortController();
    requestRef.current = controller;
    setLoading(true);
    try {
      const { data } = await api.get(`/chats/patient/${patientId}`, { signal: controller.signal });
      if (controller.signal.aborted) return;
      if (data.items.length === 1) openChat(data.items[0]);
      else if (data.items.length > 1) setChats(data.items);
      else toast('Este paciente no tiene chats vinculados disponibles para tu usuario.');
    } catch (error) {
      if (!controller.signal.aborted) toast.error(error.response?.data?.message || 'No se pudieron consultar los chats del paciente');
    } finally {
      requestRef.current = null;
      if (!controller.signal.aborted) setLoading(false);
    }
  };

  return <>
    <button type="button" onClick={findChats} disabled={loading}
      className="mt-2 ml-2 inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs sm:text-sm font-medium bg-white border border-emerald-200 text-emerald-700 hover:bg-emerald-50 cursor-pointer disabled:opacity-50 disabled:cursor-wait">
      <HiOutlineChatBubbleLeftRight className="w-4 h-4" />{loading ? 'Buscando chats…' : 'Abrir chat'}
    </button>
    <Modal isOpen={chats !== null} onClose={() => setChats(null)} title="¿A cuál chat quieres ingresar?" size="lg">
      <p className="text-sm text-slate-500 mb-4">Este paciente tiene varios chats vinculados. Selecciona el que quieres abrir.</p>
      <div className="space-y-3">
        {(chats || []).map((chat) => {
          const account = chat.lastInboundAccount || chat.whatsappAccount;
          return <button type="button" key={chat._id} onClick={() => openChat(chat)}
            className="w-full text-left rounded-xl border border-slate-200 p-4 bg-white hover:bg-emerald-50 hover:border-emerald-300 cursor-pointer">
            <div className="flex flex-wrap justify-between items-center gap-2"><span className="font-semibold text-slate-800">{channels[chat.channel] || chat.channel} · {chat.contactName || 'Sin nombre'}</span><span className="text-xs text-slate-500">{statuses[chat.status] || chat.status}</span></div>
            <p className="text-sm text-slate-600 mt-1">{chat.externalUsername ? `@${chat.externalUsername}` : chat.phone}</p>
            {account && <p className="text-xs text-slate-500 mt-1">Número de atención: {[account.label, account.displayPhone || account.connectedPhone].filter(Boolean).join(' · ') || 'Sin nombre'}</p>}
            <p className="text-xs text-slate-500 mt-1">Asignado a: {chat.assignedTo?.name || chat.assignedToName || 'Sin asignar'}</p>
            <p className="text-xs text-slate-500 mt-1">Última actividad: {fmtDateTime(chat.lastMessageAt) || 'Sin mensajes'}</p>
          </button>;
        })}
      </div>
    </Modal>
  </>;
}
