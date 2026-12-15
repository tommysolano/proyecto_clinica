# Productos por bodega y toma física

En **Bodegas → Productos**, administración o contabilidad puede elegir el catálogo
completo o una selección propia para cada bodega. Hay búsqueda por código, nombre
y código de barras, filtro por categoría y selección de todos los productos visibles.
También se puede abrir desde **Toma física → Configurar productos**.

Guardar esta configuración no modifica existencias. Cada toma nueva conserva una
copia de la selección; cambiar la bodega después no cambia un Excel ya descargado.
Las bodegas sin selección y las tomas anteriores conservan su funcionamiento.

Con una selección explícita:

- La hoja **Toma fisica** contiene únicamente los productos habilitados de la
  categoría elegida, o todos los habilitados si no hay filtro de categoría.
- La hoja **Productos a cero** muestra los excluidos, sin pedir contarlos.
- Debe completarse cada cantidad de la primera hoja, escribiendo `0` si no hay
  unidades. Blancos, filas omitidas, códigos ajenos, duplicados y cantidades
  inválidas rechazan toda la carga, sin guardar cantidades parciales.
- Los productos excluidos quedan marcados con cero automático. No se puede
  sobrescribir esa cantidad desde la edición manual.
- La carga solo actualiza el borrador. El inventario se ajusta al **confirmar**,
  con los movimientos y asientos de toma física habituales.
- Una toma por categoría conserva las existencias de los productos habilitados de
  otras categorías; los excluidos se ponen en cero en todas las categorías.
- El cero automático usa el saldo de la bodega al confirmar, incluso si hubo
  movimientos posteriores al inicio. Se conserva `systemQty` como referencia
  original y `quantityBeforeZero` como cantidad previa al ajuste.

Los servicios, productos ilimitados y productos compuestos no forman parte de la
selección física. Los productos inactivos habilitados no se cuentan; si están
excluidos, sus existencias residuales también se ajustan a cero. El ajuste solo
afecta la bodega de la toma y mantiene la trazabilidad del kardex.
