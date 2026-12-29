# Carga de Contífico de Dermazen

Destino único: empresa **Dermazen**, sucursal `6ab186986a9bfa2425249f0d`.
El ejecutor comprueba el identificador, el nombre y la empresa antes de escribir.
La clave se carga exclusivamente en ese proceso desde
`server/storage/dermazen-contifico/credentials.env`; no sustituye las credenciales
de otras empresas ni se incluye en Git.

La carga conserva los JSON originales comprimidos en `ContificoRecord`, con
identidad por sucursal, entidad e identificador de origen. Las proyecciones usan
llaves idempotentes y mantienen los datos financieros dentro de Dermazen.
Los pacientes son compartidos en la arquitectura existente: se enlazan las
fichas previas sin modificar sus datos ni sus timestamps.

## Evidencia y respaldo

Los archivos privados están en `server/storage/dermazen-contifico/`:

- `before-import.ejson.gz`: estado completo anterior de los registros de Dermazen.
- `shared-patients-before.ejson.gz`: fichas compartidas existentes antes de la carga.
- `excluded-local-report.json`: operaciones locales excluidas por decisión del usuario.
- `reconciliation.json`: comparación por registro y control de referencias a otras empresas.
- `verification.json`: igualdad completa de las citas y fichas compartidas preexistentes.
- `document-downloads.json` y `documents/`: XML y PDF originales, tamaños, resultados y checksums.
- `xml-attachment-report.json`: enlace de XML a las facturas y datos fiscales del emisor.
- `local-catalog-report.json`: elementos locales desactivados y cuentas técnicas conservadas.

Las 2 ventas locales, sus 2 facturas, 7 asientos, 5 cobros y 3 movimientos de
inventario vinculados se conservaron íntegros en la colección
`dermazenexcludedrecords`, con empresa, sucursal, colección y `_id` original.
Se retiraron de las colecciones operativas para excluirlos de los reportes.
No se solicitó ninguna anulación al SRI ni se modificaron citas.

Los productos y contactos locales ausentes del origen se desactivan conservando
sus identificadores para las referencias históricas. Los productos locales sin
existencias en Contífico quedan sin stock operativo. Se conservan 62 cuentas
técnicas del plan interno que no tienen movimientos después de la exclusión;
son auxiliares de la aplicación y no se presentan como cuentas importadas.

El emisor comprobado en los XML es **SHILUV DERMAZEN S.A.S.**, RUC
**0993409902001**. El nombre de la empresa y la sucursal permanece **Dermazen**.
Completar los datos fiscales no habilita emisión ni configura certificados.

## Herramientas

Desde `server/`:

```powershell
node scripts/importDermazenContifico.js verify
node scripts/auditDermazenContifico.js
node scripts/downloadDermazenContificoFiles.js
```

Las herramientas originales de extracción y proyección fueron recuperadas del
historial para esta importación. No se reactivaron tareas automáticas en el
servidor. Esta carga representa el estado descargado; no es una sincronización
permanente. Antes de una nueva carga completa hay que conservar un nuevo
respaldo y verificar las retiradas y los cambios del origen.

## Alcance de la comprobación

Se comparan identidades, importes y estados de documentos, los cobros/pagos,
productos, bancos y retenciones; en los asientos se comparan fecha, glosa y
líneas con cuenta, centro de costo, lado e importe. Se comprueba la integridad
del archivo comprimido y que los enlaces financieros permanezcan en Dermazen.
La igualdad se refiere a estos campos comprobados.

La API no permite certificar por sí sola el universo completo de empleados
históricos. Se consultaron los empleados actuales y las personas detectadas
en egresos históricos. Los roles pendientes se mantienen sin pagos inventados.

El origen contiene stock negativo, ventas sin desglose completo del medio de
cobro y autorizaciones históricas de retención que no tienen formato de clave
SRI. Se conserva la información original y se informa la limitación; las
autorizaciones históricas reutilizadas no se usan como identidad única local.
Un enlace de XML exige sesión de Contífico; su falta se registra en el manifiesto
de descargas, sin inventar el comprobante.

## Resultado de esta carga

- 1.038 facturas de venta y 231 documentos de compra.
- 3.067 asientos, comprobados por fecha y líneas; 1.274 cobros/pagos.
- 125 productos, 777 personas de origen, 514 cuentas, 13 categorías, 2 bodegas y 2 bancos.
- 222 comprobantes de retención, 102 movimientos bancarios y 63 movimientos de inventario.
- 2 roles de nómina, pendientes de pago como en el origen.
- 2.077 archivos originales: 1.038 XML y 1.039 PDF.
- 1.037 XML enlazados a sus facturas; el XML de la liquidación se conserva en el archivo de documentos.
- 1.375 citas y 645 fichas compartidas preexistentes verificadas sin cambios.

La conciliación final de los campos comprobados terminó sin diferencias ni
enlaces financieros hacia otras empresas. Se conservaron 62 cuentas técnicas
auxiliares sin líneas en el mayor importado; no se computan como cuentas del origen.

Pendiente de acceso: XML de la factura **001-001-000000805**, del **03/12/2026**,
identificador Contífico `BXdL1OqxBFRvvleJ`. Su enlace devuelve el inicio de sesión
de Contífico. Los datos de la factura y su PDF sí están importados. Para completar
ese archivo hace falta exportarlo desde una sesión autorizada de Contífico.

## Actualizaciones posteriores

Para volver a poner Dermazen al día se usa `refreshDermazenContifico.js`; no hay
que repetir la carga inicial ni sus fases `exclude-local` y `catalog`. Desde `server/`:

```powershell
node scripts/refreshDermazenContifico.js backup  --run=AAAA-MM-DD
node scripts/refreshDermazenContifico.js extract --run=AAAA-MM-DD
node scripts/refreshDermazenContifico.js preview --run=AAAA-MM-DD
node scripts/refreshDermazenContifico.js apply   --run=AAAA-MM-DD
node scripts/refreshDermazenContifico.js payroll --run=AAAA-MM-DD   # barrido completo, solo informa
# Si aparecen roles nuevos:
node scripts/refreshDermazenContifico.js payroll --run=AAAA-MM-DD --solo-empleados --commit
node scripts/refreshDermazenContifico.js payroll-apply --run=AAAA-MM-DD --commit
node scripts/refreshDermazenContifico.js files   --run=AAAA-MM-DD
node scripts/downloadDermazenContificoFiles.js
node scripts/importDermazenContifico.js attach-xml --commit
node scripts/auditDermazenContifico.js
```

Cada corrida guarda su respaldo y sus reportes en
`server/storage/dermazen-contifico/<run>/`. Los productos importados se pisan con
los datos de Contífico: antes de aplicar hay que comprobar que nadie haya
vendido, comprado o ajustado inventario de Dermazen en este sistema.

Respecto a la primera carga, la actualización además:

- cierra las cuentas por pagar o cobrar que Contífico ya da por pagadas o anuladas;
- anula, sin borrarlos, los asientos que ya no existen en Contífico;
- se detiene si desaparece del origen un documento, cobro o movimiento.

En la vista previa, las retenciones de compras nuevas salen como «Compra sin
proyección nativa»: se resuelven al aplicar, cuando la compra ya existe.

### Actualización del 28/12/2026

- 35 facturas de venta, 30 documentos de compra, 59 cobros/pagos, 10 movimientos
  bancarios, 2 de inventario, 29 retenciones, 234 asientos y 2 roles de pago (diciembre, pendientes) nuevos.
- 10 compras pasaron a pagadas y 1 se anuló en origen (publicidad de Meta por
  $5.556,70, reemplazada por una liquidación de $5.390,00); su asiento quedó anulado.
- La auditoría posterior terminó sin diferencias: 1.073 ventas, 261 compras, 3.300
  asientos y 52 saldos pendientes por $14.203,46.
- Sigue pendiente el XML de la factura 001-001-000000805.
