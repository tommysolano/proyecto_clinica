export default function CountSelectionNotice({ count }) {
  if (!Array.isArray(count?.managedProducts)) return null;
  const items = count.items || [];
  const toCount = items.filter((it) => !it.automaticZero);
  const zeros = items.filter((it) => it.automaticZero);
  const pending = toCount.filter((it) => !it.counted).length;
  return (
    <div className="rounded-xl border border-amber-200 bg-amber-50 p-3 text-xs text-amber-950 space-y-1">
      <p><b>{toCount.length}</b> productos habilitados en esta toma · <b>{zeros.length}</b> excluidos {count.status === 'CONFIRMADO' ? 'ajustados a cero' : 'quedarán en cero al confirmar'} ({zeros.filter((it) => it.systemQty !== 0).length} tenían existencias al iniciar).</p>
      {count.status === 'BORRADOR' && <p>{pending ? `Falta contar ${pending} producto(s). Completa todas las cantidades; escribe 0 cuando no haya unidades.` : 'Todas las cantidades de los productos habilitados están completas.'}</p>}
      {count.category && <p>Los habilitados de otras categorías conservan sus existencias. Los excluidos de la bodega quedan en cero en todas las categorías.</p>}
      <p>Se usa la selección guardada al iniciar esta toma. El Excel incluye una hoja «Productos a cero» para revisar las exclusiones.</p>
    </div>
  );
}
