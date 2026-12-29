/**
 * Valores de una línea de la nota de crédito. Mismo cálculo que el servidor
 * (server/services/creditNotes: valoresDe y valoresConPrecio), que es el que manda: si
 * cambias uno, cambia el otro. Lo comprueba server/tests/notaCreditoDesdeFactura.
 *
 * `linea`: lo que devuelve GET /credit-debit-notes/facturas/:id (`precio` es sin IVA).
 * `pedido`: { cantidad, precio, descuento (%), tarifa }.
 */
export const r2 = (n) => Math.round((Number(n) || 0) * 100 + 1e-7) / 100;

/** Se cambió el precio, el descuento o el IVA que vienen de la factura. */
export const tocada = (linea, pedido) => Number(pedido.precio || 0) !== linea.precio
  || Number(pedido.descuento || 0) !== linea.descuento
  || Number(pedido.tarifa) !== linea.taxRate;

export function valores(linea, pedido) {
  const cantidad = Number(pedido?.cantidad) || 0;
  // Lo cobrado por esas unidades.
  let { base, iva } = linea;
  let descuento = r2(linea.precio * linea.disponible - linea.base);
  if (cantidad < linea.disponible) {
    const p = cantidad / linea.disponible;
    base = Math.min(linea.base, r2(linea.base * p));
    iva = Math.min(linea.iva, r2(base * linea.taxRate / 100));
    descuento = r2(descuento * p);
  }
  if (!cantidad || !tocada(linea, pedido)) return { base, iva, descuentoValor: Math.max(0, descuento), menor: false, excede: null };

  const tope = r2(base + iva);
  const tarifa = Number(pedido.tarifa);
  const bruto = r2(Number(pedido.precio || 0) * cantidad);
  const descuentoValor = r2(bruto * Number(pedido.descuento || 0) / 100);
  const nueva = r2(bruto - descuentoValor);
  const ivaNuevo = r2(nueva * tarifa / 100);
  const exceso = r2(nueva + ivaNuevo - tope);
  if (tarifa === linea.taxRate && (Math.abs(nueva - base) < 0.005 || (exceso > 0 && exceso <= 0.011))) {
    return { base, iva, descuentoValor, menor: false, excede: null };
  }
  return { base: nueva, iva: ivaNuevo, descuentoValor, menor: exceso < 0, excede: exceso > 0.009 ? tope : null };
}
