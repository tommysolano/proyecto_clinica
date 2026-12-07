import { useCallback, useEffect, useRef, useState } from 'react';
import toast from 'react-hot-toast';
import api from '../api/axios';

// Solo guarda datos de la pantalla actual. Cambiar filtros cancela la consulta
// anterior y comienza por el primer bloque; no mezcla resultados de búsquedas.
export default function useProgressiveList(url, params = {}, { enabled = true, limit = 40, refreshKey = '' } = {}) {
  const [items, setItems] = useState([]);
  const [pagination, setPagination] = useState(null);
  const [stats, setStats] = useState(null);
  const [loading, setLoading] = useState(false);
  const current = useRef(null);
  const key = JSON.stringify(params);
  const request = useCallback(async (page = 1) => {
    current.current?.abort();
    if (!enabled) return;
    const controller = new AbortController();
    current.current = controller;
    setLoading(true);
    if (page === 1) { setItems([]); setPagination(null); setStats(null); }
    try {
      const response = await api.get(url, { params: { ...JSON.parse(key), paged: 1, page, limit }, signal: controller.signal });
      if (controller.signal.aborted) return;
      const rows = response.data.items || response.data.entries;
      if (!Array.isArray(rows)) throw new Error('Respuesta de lista no válida');
      setItems((previous) => page === 1 ? rows : [...previous, ...rows]);
      setPagination(response.data.pagination || { page: response.data.currentPage || page, limit, total: response.data.total, pages: response.data.pages });
      setStats(response.data.stats || null);
    } catch (e) {
      if (!controller.signal.aborted) toast.error(e.response?.data?.message || 'No se pudo cargar la lista');
    } finally {
      if (!controller.signal.aborted) setLoading(false);
    }
  }, [url, key, enabled, limit]);
  useEffect(() => { request(); return () => current.current?.abort(); }, [request, refreshKey]);
  const reload = useCallback(() => request(1), [request]);
  const loadMore = () => { if (!loading && pagination?.page < pagination?.pages) request(pagination.page + 1); };
  return { items, setItems, pagination, stats, loading, reload, loadMore };
}
