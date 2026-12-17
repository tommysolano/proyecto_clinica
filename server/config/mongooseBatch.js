/**
 * LOTES GRANDES AL LEER LISTAS.
 *
 * Si no se dice otra cosa, la base entrega los resultados por lotes (primero 101 filas
 * y luego de 1.000 en 1.000), y CADA lote es otro viaje de ida y vuelta. Medido el
 * 16-dic-2026 contra producción: leer 14.921 pacientes eran 16 viajes y 2,6-3,7 s; en
 * un solo lote, 0,7 s. MongoDB corta cada lote a 16 MB de todos modos, así que un número
 * alto no dispara la memoria.
 *
 * Es un complemento global de mongoose: tiene que cargarse ANTES que los modelos (lo
 * hace config/db.js, lo primero que requiere index.js). Quien pida su propio `batchSize`
 * —un cursor que va poco a poco— conserva el suyo.
 */
const mongoose = require('mongoose');

const LOTE = 20000;

function lotesGrandes(schema) {
  schema.pre('find', function () {
    if (!this.getOptions().batchSize) this.batchSize(LOTE);
  });
  schema.pre('aggregate', function () {
    if (!this.options.batchSize && !this.options.cursor) this.option({ batchSize: LOTE });
  });
}

mongoose.plugin(lotesGrandes);

module.exports = { LOTE };
