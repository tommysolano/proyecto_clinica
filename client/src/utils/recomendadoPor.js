/**
 * «RECOMENDADO POR» de una venta ya registrada (dic-2026). Con recetas de varios doctores
 * cada línea dice quién la recomendó; las ventas de antes solo tienen el de la venta.
 * Espejo de server/utils/recomendadoPor.js (con los usuarios ya poblados).
 */
const nombreDe = (u) => (u && typeof u === 'object' ? u.name || '' : '');

export function recomendadorDeLinea(sale, item) {
  if (item?.recommendedBy) return item.recommendedBy;
  if (item?.recommendedByNoAplica) return null;
  return sale?.recommendedBy || null;
}

/** «Dra. A, Dr. B»: quienes recomendaron algo en la venta, sin repetir. */
export function nombresRecomendadores(sale) {
  const nombres = (sale?.items || []).map((it) => nombreDe(recomendadorDeLinea(sale, it))).filter(Boolean);
  if (!nombres.length && nombreDe(sale?.recommendedBy)) nombres.push(nombreDe(sale.recommendedBy));
  return [...new Set(nombres)].join(', ');
}

/** ¿La venta tiene líneas recomendadas por personas distintas? */
export function variosRecomendadores(sale) {
  return new Set((sale?.items || []).map((it) => nombreDe(recomendadorDeLinea(sale, it))).filter(Boolean)).size > 1;
}
