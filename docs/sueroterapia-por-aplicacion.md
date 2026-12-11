# Sueroterapia: consumo al confirmar la aplicación

## Publicación

La activación en la base remota se realizará al publicar esta versión, por decisión del usuario. No ejecutar la migración con la aplicación anterior publicada.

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
- Al administrar, enfermería selecciona la sesión o servicio, la atención asignada y los materiales realmente consumidos. Se propone utilizar los precancelados disponibles. La bodega de la atención prevalece sobre una selección manual y sobre cambios posteriores en el punto de emisión.
- Confirmar consume las unidades del paciente, emite la salida de inventario y consume la sesión en una transacción. Reintentar la misma operación no duplica el consumo.
- Las sesiones de una cita pendiente de aplicación siguen apartadas aunque la cita figure asistida o completada. Cancelar sin aplicación las libera.
- Para una atención anterior que no tenga bodega, caja debe volver a asignarla desde su punto antes de confirmar una aplicación nueva.
- Las compras anteriores conservan su política. El registro de sus aplicaciones requiere revisar la venta histórica y la procedencia de los materiales para conservar las salidas ya contabilizadas.
- Corregir una aplicación conserva la trazabilidad; los materiales consumidos quedan como merma salvo devolución física confirmada por administración.

## Comprobación después de activar

Facturar una sesión con una ampolla incluida, verificar su pendiente en la ficha sin variación de stock, asignarla desde caja y confirmar la aplicación desde enfermería. Debe disminuir una unidad del pendiente y del stock de la bodega informada, y consumirse una sesión. Verificar también el caso compra en una sucursal y aplicación desde la caja de otra.
