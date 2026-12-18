/**
 * «RECOMENDADO POR» POR LÍNEA (dic-2026).
 *
 * Un cobro puede llevar recetas de varios doctores: cada línea de la venta guarda quién la
 * recomendó. Las ventas de antes solo tienen el `recommendedBy` de la venta. Todo lo que
 * atribuye una línea a alguien (comisión por recomendación, métricas, reportes) pasa por
 * aquí para no mezclar las dos formas.
 */
const id = (v) => (v && v._id ? String(v._id) : v ? String(v) : '');

/** Quién recomendó ESTA línea: la línea manda; sin dato en la línea, el de la venta. */
function recomendadorDeLinea(sale, item) {
  if (item?.recommendedBy) return item.recommendedBy;
  if (item?.recommendedByNoAplica) return null;
  return sale?.recommendedBy || null;
}

/** Los que recomendaron algo en la venta, sin repetir y en el orden de las líneas. */
function recomendadoresDeVenta(sale) {
  const vistos = new Map();
  for (const it of sale?.items || []) {
    const r = recomendadorDeLinea(sale, it);
    if (r && !vistos.has(id(r))) vistos.set(id(r), r);
  }
  if (!vistos.size && sale?.recommendedBy) vistos.set(id(sale.recommendedBy), sale.recommendedBy);
  return [...vistos.values()];
}

/** Nombres de quienes recomendaron, «Dra. A, Dr. B» (con los usuarios ya poblados). */
function nombresRecomendadores(sale) {
  return recomendadoresDeVenta(sale).map((u) => u?.name).filter(Boolean).join(', ');
}

/** Filtro de Mongo: ventas donde alguno de `ids` recomendó la venta o una de sus líneas. */
function filtroRecomendadoPor(ids) {
  return { $or: [{ recommendedBy: { $in: ids } }, { 'items.recommendedBy': { $in: ids } }] };
}

/** Filtro de Mongo: ventas que cobraron alguna de estas recetas (una o varias por venta). */
function filtroRecetas(followUpIds) {
  return { $or: [{ 'receta.followUp': { $in: followUpIds } }, { 'recetas.followUp': { $in: followUpIds } }] };
}

/** Las recetas (seguimientos) cobradas en una venta, con o sin la lista nueva. */
function recetasDeVenta(sale) {
  if (Array.isArray(sale?.recetas) && sale.recetas.length) return sale.recetas;
  return sale?.receta?.followUp ? [sale.receta] : [];
}

module.exports = {
  recomendadorDeLinea, recomendadoresDeVenta, nombresRecomendadores,
  filtroRecomendadoPor, filtroRecetas, recetasDeVenta,
};
