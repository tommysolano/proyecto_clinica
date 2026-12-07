export default function LoadMore({ pagination, loading, onLoadMore, count }) {
  if (!pagination) return null;
  return <div className="flex flex-wrap items-center justify-center gap-3 py-3 text-sm text-slate-500">
    <span>{count} de {pagination.total} registros</span>
    {pagination.page < pagination.pages && <button type="button" disabled={loading} onClick={onLoadMore} className="px-4 py-2 rounded-xl border border-emerald-200 bg-white text-emerald-700 disabled:opacity-50">
      {loading ? 'Cargando…' : 'Cargar más'}
    </button>}
  </div>;
}
