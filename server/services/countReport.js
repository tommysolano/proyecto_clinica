/**
 * REPORTE DE LA TOMA FÍSICA EN EXCEL (29-12-2026): qué falta y qué sobra después de contar.
 *
 * No es la hoja para contar (esa va sin stock del sistema a propósito, para no influir en quien
 * cuenta): es el resultado, con el sistema junto a lo contado. Sale de la misma toma que se ve
 * en pantalla (`getCount`), ya sin costos si el rol no puede verlos.
 */
const { newWorkbook, addSheet, xlsDate } = require('../utils/excelReport');

const NADA = 0.00001;
const r2 = (n) => +Number(n || 0).toFixed(2);
const r4 = (n) => +Number(n || 0).toFixed(4);
const ESTADOS = {
  FALTANTE: 'Faltante', SOBRANTE: 'Sobrante', CUADRA: 'Sin diferencia', PENDIENTE: 'Sin contar', EXCLUIDO: 'A cero por exclusión',
};
const COLOR = { [ESTADOS.FALTANTE]: 'FFFFE4E6', [ESTADOS.SOBRANTE]: 'FFD1FAE5', [ESTADOS.PENDIENTE]: 'FFF1F5F9', [ESTADOS.EXCLUIDO]: 'FFFEF3C7' };

/** Una fila del reporte por producto de la toma. */
function filaDe(it, { confirmada, unidad }) {
  // Lo excluido de la bodega no se cuenta: queda en cero al confirmar, con lo que hubiera entonces.
  const sistema = it.automaticZero && confirmada ? it.quantityBeforeZero ?? it.systemQty : it.systemQty;
  const contado = it.automaticZero ? 0 : it.counted ? Number(it.countedQty) || 0 : null;
  const diferencia = contado == null ? null
    : it.automaticZero ? r4(-(sistema || 0)) : r4(it.difference);
  let estado = ESTADOS.PENDIENTE;
  if (it.automaticZero) estado = ESTADOS.EXCLUIDO;
  else if (contado != null) estado = Math.abs(diferencia) < NADA ? ESTADOS.CUADRA : diferencia < 0 ? ESTADOS.FALTANTE : ESTADOS.SOBRANTE;
  const valor = diferencia == null || it.unitCost == null ? null
    : it.automaticZero && !confirmada ? r2(diferencia * it.unitCost) : r2(it.adjustmentValue);
  return {
    codigo: it.productCode || '', barras: it.barcode || '', producto: it.productName || '', unidad: unidad || '',
    sistema: r4(sistema), contado, diferencia, estado, costo: it.unitCost, valor, nota: it.notes || '',
  };
}

/**
 * @param {object} toma     la toma tal como la devuelve `getCount` (productos y nombres incluidos)
 * @param {Map}    unidades id de producto → unidad de medida
 */
function libroDeToma(toma, unidades = new Map()) {
  const confirmada = toma.status === 'CONFIRMADO';
  const conCostos = !toma.costsHidden;
  const filas = (toma.items || [])
    .map((it) => filaDe(it, { confirmada, unidad: unidades.get(String(it.product)) }))
    .sort((a, b) => a.producto.localeCompare(b.producto, 'es'));
  const de = (estado) => filas.filter((f) => f.estado === estado);
  const faltantes = de(ESTADOS.FALTANTE);
  const sobrantes = de(ESTADOS.SOBRANTE);
  const suma = (lista, k) => lista.reduce((s, f) => s + (Number(f[k]) || 0), 0);

  const meta = [
    ['Toma física', toma.code],
    ['Bodega', toma.warehouse ? `${toma.warehouse.code} - ${toma.warehouse.name}` : ''],
    ['Categoría', toma.category?.name || 'Todas'],
    ['Fecha de la toma', xlsDate(toma.date)],
    ['Responsable', toma.responsible?.name || 'Sin responsable'],
    ['Estado', confirmada ? `Confirmada${toma.confirmedBy?.name ? ` por ${toma.confirmedBy.name}` : ''}` : 'Borrador (sin confirmar)'],
  ];
  const aviso = confirmada
    ? 'La toma está confirmada: el stock de la bodega ya se ajustó con estas diferencias.'
    : `Borrador: el inventario todavía no se ha ajustado. El stock del sistema es el del ${xlsDate(new Date())}, al descargar este reporte.`;

  // Sin un costo válido el valor engaña: hay productos con costo cero o, por saldos negativos
  // arrastrados, con costo menor que cero. Se dice cuántos en vez de callarlo.
  const sinCosto = [...faltantes, ...sobrantes].filter((f) => !(f.costo > 0)).length;

  const wb = newWorkbook();
  // «General» y no el formato numérico común: ese pinta los enteros con un punto suelto («22.»).
  const enteros = (ws, columnas) => columnas.forEach((c, i) => { if (c.number) ws.getColumn(i + 1).numFmt = 'General'; });
  const linea = (resultado, lista, signo = 1) => ({
    resultado, productos: lista.length, unidades: r4(signo * suma(lista, 'diferencia')), valor: r2(signo * suma(lista, 'valor')),
  });
  const excluidos = de(ESTADOS.EXCLUIDO).filter((f) => Math.abs(f.diferencia) >= NADA);
  const resumen = [
    linea('Faltantes', faltantes, -1),
    linea('Sobrantes', sobrantes),
    { resultado: 'Sin diferencia', productos: de(ESTADOS.CUADRA).length },
    { resultado: 'Sin contar', productos: de(ESTADOS.PENDIENTE).length },
    ...(excluidos.length ? [linea('Quedan en cero por estar excluidos de la bodega', excluidos, -1)] : []),
  ];
  const columnasResumen = [
    { header: 'Resultado', key: 'resultado', width: 46 },
    { header: 'Productos', key: 'productos', width: 30, number: true },
    { header: 'Unidades', key: 'unidades', width: 14, number: true },
    ...(conCostos ? [{ header: 'Valor al costo', key: 'valor', width: 16, money: true }] : []),
  ];
  enteros(addSheet(wb, {
    title: 'Resumen',
    meta,
    columns: columnasResumen,
    rows: resumen,
    autoTotals: false,
    notes: [
      aviso,
      ...(conCostos ? [`Diferencia neta (sobrantes menos faltantes): $${r2(suma(sobrantes, 'valor') + suma(faltantes, 'valor')).toFixed(2)}`] : []),
      ...(conCostos && sinCosto ? [`Productos con diferencia sin un costo válido en el sistema (cero o negativo): ${sinCosto}. Su valor no es fiable.`] : []),
    ],
  }), columnasResumen);

  const columns = [
    { header: 'Código', key: 'codigo', width: 18 },
    { header: 'Código de barras', key: 'barras', width: 18 },
    { header: 'Producto', key: 'producto', width: 46 },
    { header: 'Unidad', key: 'unidad', width: 12 },
    { header: 'Stock del sistema', key: 'sistema', width: 13, number: true },
    { header: 'Contado', key: 'contado', width: 12, number: true },
    { header: 'Diferencia', key: 'diferencia', width: 12, number: true },
    { header: 'Estado', key: 'estado', width: 20 },
    ...(conCostos ? [
      { header: 'Costo unitario', key: 'costo', width: 14, money: true },
      { header: 'Valor de la diferencia', key: 'valor', width: 16, money: true },
    ] : []),
    { header: 'Observación', key: 'nota', width: 40 },
  ];
  const iEstado = columns.findIndex((c) => c.key === 'estado') + 1;
  const hoja = (title, rows, vacio) => {
    const ws = addSheet(wb, { title, meta: meta.slice(0, 4), columns, rows, notes: rows.length ? [] : [vacio] });
    enteros(ws, columns);
    ws.eachRow((row) => {
      const color = COLOR[row.getCell(iEstado).value];
      if (color) row.getCell(iEstado).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: color } };
    });
  };
  // Primero lo que falta, y dentro de cada grupo lo de mayor importe.
  const porImporte = (a, b) => Math.abs(b.valor || 0) - Math.abs(a.valor || 0) || Math.abs(b.diferencia) - Math.abs(a.diferencia);
  hoja('Faltantes y sobrantes', [...[...faltantes].sort(porImporte), ...[...sobrantes].sort(porImporte)], 'No hay diferencias entre el sistema y lo contado.');
  hoja('Todos los productos', filas, 'La toma no tiene productos.');
  return wb;
}

module.exports = { libroDeToma };
