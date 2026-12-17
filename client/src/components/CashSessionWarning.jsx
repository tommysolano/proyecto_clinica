import { useEffect, useState } from 'react';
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
    let lastAt = 0;
    // Abrir o cerrar caja ya avisa al instante ('cash-session-changed', en esta pestaña y
    // por el socket en las demás). Lo demás es RESPALDO: antes cada pestaña abierta, oculta
    // o de un doctor sin caja, preguntaba cada 30 s y eran decenas de miles de lecturas.
    const refresh = async () => {
      if (pending) return;
      pending = true;
      lastAt = Date.now();
      try {
        const { data } = await api.get('/cash-closings/session-status');
        if (alive) setOpen(data.puntoEmision && data.open ? { ownerKey, ...data.open } : null);
      } catch { /* Conserva el aviso si se pierde la conexión. */ }
      finally { pending = false; }
    };
    const refreshIfStale = () => {
      if (document.visibilityState === 'visible' && Date.now() - lastAt > 60 * 1000) refresh();
    };
    refresh();
    const interval = setInterval(refreshIfStale, 5 * 60 * 1000);
    window.addEventListener('focus', refreshIfStale);
    window.addEventListener('cash-session-changed', refresh);
    document.addEventListener('visibilitychange', refreshIfStale);
    return () => { alive = false; clearInterval(interval); window.removeEventListener('focus', refreshIfStale); window.removeEventListener('cash-session-changed', refresh); document.removeEventListener('visibilitychange', refreshIfStale); };
  }, [userId, activeClinic?._id, ownerKey]);
  const active = open?.ownerKey === ownerKey && !!userId && !!activeClinic?._id;
  useEffect(() => {
    if (!active) return undefined;
    const warn = (event) => { event.preventDefault(); event.returnValue = true; };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [active]);
  return null;
}
