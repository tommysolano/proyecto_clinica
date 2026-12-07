import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import api from '../api/axios';
import { useAuth } from '../context/AuthContext';
import { useSocketEvent } from '../context/SocketContext';

export default function CashSessionWarning() {
  const { user, activeClinic } = useAuth();
  const userId = user?._id || user?.id;
  const [open, setOpen] = useState(null);
  const ownerKey = `${userId || ''}:${activeClinic?._id || ''}`;
  useSocketEvent('cash-session:changed', () => window.dispatchEvent(new Event('cash-session-changed')));
  useEffect(() => {
    if (!userId || !activeClinic?._id) return undefined;
    let alive = true;
    let pending = false;
    const refresh = async () => {
      if (pending) return;
      pending = true;
      try {
        const { data } = await api.get('/cash-closings/session-status');
        if (alive) setOpen(data.puntoEmision && data.open ? { ownerKey, ...data.open } : null);
      } catch { /* Conserva el aviso si se pierde la conexión. */ }
      finally { pending = false; }
    };
    refresh();
    const interval = setInterval(refresh, 30000);
    window.addEventListener('focus', refresh);
    window.addEventListener('cash-session-changed', refresh);
    const visible = () => { if (document.visibilityState === 'visible') refresh(); };
    document.addEventListener('visibilitychange', visible);
    return () => { alive = false; clearInterval(interval); window.removeEventListener('focus', refresh); window.removeEventListener('cash-session-changed', refresh); document.removeEventListener('visibilitychange', visible); };
  }, [userId, activeClinic?._id, ownerKey]);
  const active = open?.ownerKey === ownerKey && !!userId && !!activeClinic?._id;
  useEffect(() => {
    if (!active) return undefined;
    const warn = (event) => { event.preventDefault(); event.returnValue = true; };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [active]);
  if (!active) return null;
  return <div role="status" className="mb-3 rounded-xl border border-amber-300 bg-amber-50 p-3 text-sm text-amber-900"><b>No has cerrado tu caja.</b> Ciérrala antes de salir del sistema. <Link to="/cash-register" className="font-semibold underline">Ir a Caja</Link></div>;
}
