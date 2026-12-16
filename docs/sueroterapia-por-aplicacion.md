# Sueroterapia: consumo al confirmar la aplicación

## Publicación

La activación en la base remota se realiza desde `deploy.sh`, después de publicar y reiniciar el servidor. No ejecutar la migración con la aplicación anterior publicada. Para otros despliegues, los pasos manuales son:

1. Publicar el cliente y el servidor de esta versión y reiniciar el servidor. Las pantallas abiertas deben recargarse.
2. Desde `server`, revisar el cambio de configuración sin escribir datos:

   ```powershell
   node scripts/activarSueroterapiaPorAplicacion.js
   ```

3. Activar en la base configurada para ese despliegue:

   ```powershell
   node scripts/activarSueroterapiaPorAplicacion.js --apply
   ```

La migración es idempotente y afecta únicamente al servicio activo `STSU01` (SUEROTERAPIAS), sus servicios de agenda vinculados y las presentaciones físicas de cloruro `P00025` (100 ml), `P00026` (250 ml), `P00042` (500 ml) y `P00043` (1000 ml), de su sucursal de catálogo. Mantiene las categorías y cantidades incluidas, y las reglas de sustituciones y adicionales existentes. No reescribe ventas, saldos ni aplicaciones anteriores.

## Operación

- Facturar componentes incluidos con origen «Del inventario» crea productos precancelados a nombre del paciente; no descuenta stock. Los componentes que ya pertenecen al paciente no crean un segundo saldo.
- Crear la cita por sí solo no fija una bodega de consumo. Asignar enfermería guarda la bodega activa del punto de emisión del cajero que hace esa asignación, aunque sea distinto del creador de la cita o de quien facturó. Si se asigna enfermería al crear la cita, ese mismo gesto determina la bodega. El comunicado identifica esa bodega. El navegador no puede imponer otra mediante el cuerpo de la petición.
- Enfermería conserva el formulario habitual: vía, volumen, componentes aplicados y nota. No elige sesiones, ventas, bodegas, productos de inventario ni procedencias. El servidor resuelve esos datos desde la atención abierta y su receta dentro de la transacción de confirmación. Un prepago de otro servicio no participa ni bloquea la aplicación.
- Se consumen primero los pendientes de productos guardados en la clínica y se descuenta físicamente lo utilizado de la bodega asignada por caja. Los componentes omitidos no consumen pendientes ni stock. La vía directa no consume cloruro ni materiales exclusivos de infusión; el volumen seleccionado determina la presentación física de cloruro.
- Excepción temporal: el cloruro no bloquea la confirmación automática, incluso con «Sin consignar». Si el volumen no identifica exactamente una presentación configurada, se registra la aplicación y sus demás consumos sin emitir salida de cloruro. La aplicación conserva una advertencia y `dose.baseInventoryStatus: unresolved` para revisión posterior; no se sustituye por otra presentación.
- Los límites comerciales de cantidad y categoría de componentes incluidos no bloquean la confirmación automática de la receta asignada. Se descuenta todo lo realmente aplicado y se registra la diferencia en `materials[].inclusionException` para revisión de caja. Solo se generan cargos adicionales cuando la política comprada/configurada ya establece `pending_charge`; no se agrega un cobro por desbloquear la aplicación. Se conservan las validaciones de composición recetada, dosis, inventario y bodega.
- Los procedimientos o componentes recetados sin un insumo físico inequívoco (por ejemplo, ozonoterapia o plasma rico en plaquetas) permiten confirmar y quedan en la administración y el seguimiento con su nombre y cantidad aplicada. Se guarda `source: unlinked`, producto nulo y consumo físico cero, con una advertencia trazable. Los componentes identificados de la misma preparación sí consumen inventario y saldos a favor. La excepción se resuelve en el servidor; el navegador no puede declarar un componente como no vinculado para omitir su consumo.
- Lo traído se toma de la procedencia registrada por caja en la venta asociada; no se presume que un producto llevado a casa volvió a la clínica. Si una venta anterior ya descontó materiales vinculados, se conserva ese respaldo para evitar otra salida.
- Confirmar consume las unidades del paciente, emite la salida de inventario y consume la sesión en una transacción. Reintentar la misma operación no duplica el consumo.
- Las sesiones de una cita pendiente de aplicación siguen apartadas aunque la cita figure asistida o completada. Cancelar sin aplicación las libera.
- Para una atención anterior que no tenga bodega, caja debe volver a asignarla desde su punto antes de confirmar una aplicación nueva.
- Las compras anteriores conservan su política. La vinculación con su venta y sus movimientos se resuelve automáticamente. Las configuraciones incompletas o ambiguas se corrigen desde caja o administración; no abren nuevos selectores para enfermería.
- **Corregir lo registrado** (botón «Corregir» en el suero): para cuando el suero se puso pero se anotó mal (cloruro, ampolla, vía o nota). Lo usa quien lo registró o administración, incluso con el turno ya cerrado. En una sola transacción se anula el registro equivocado y entra el correcto: no cuenta como otra dosis, el inventario queda con lo que de verdad se usó y se conservan quién lo puso y la hora. Queda escrito quién corrigió, cuándo y qué decía antes, y se actualiza el parte de enfermería.
- **Anular una aplicación** (administración, en «Ver trazabilidad»): para cuando el suero no se puso. Los materiales consumidos quedan como merma salvo devolución física confirmada.

## Comprobación después de activar

Facturar una sesión con una ampolla incluida, verificar su pendiente en la ficha sin variación de stock, asignarla desde caja y confirmar la aplicación desde enfermería. Debe disminuir una unidad del pendiente y del stock de la bodega informada, y consumirse una sesión. Verificar también el caso compra en una sucursal y aplicación desde la caja de otra.
