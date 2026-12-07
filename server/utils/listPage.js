// Paginación opcional: los selectores antiguos conservan la respuesta completa.
function listPage(query = {}) {
  if (String(query.paged) !== '1') return null;
  const limit = Math.min(100, Math.max(1, parseInt(query.limit, 10) || 40));
  const page = Math.max(1, parseInt(query.page, 10) || 1);
  return { page, limit, skip: (page - 1) * limit };
}
function pageResult(items, total, paging) {
  return { items, pagination: { page: paging.page, limit: paging.limit, total, pages: Math.ceil(total / paging.limit) } };
}
module.exports = { listPage, pageResult };
