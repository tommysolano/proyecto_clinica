const mongoose = require('mongoose');

/**
 * PUNTO DE EMISIÓN / PUNTO DE VENTA (oct-2026).
 *
 * Cada caja de una sucursal es un punto de emisión del SRI (la serie `estab-ptoEmi` de la
 * factura) con su propia numeración, y pertenece a UN solo usuario (cajero o administrador):
 * lo que ese usuario factura, las notas de crédito que emite y su caja (apertura/cierre) salen
 * de su punto. Un usuario tiene como máximo un punto por sucursal y un punto un solo usuario.
 *
 * Mientras una sucursal no tenga ningún punto creado se sigue usando el par único
 * `establecimiento/puntoEmision` de InvoicingConfig (comportamiento anterior). En cuanto se crea
 * el primero, facturar y abrir caja exigen tener un punto asignado (services/puntoEmision).
 *
 * Los secuenciales guardan el PRÓXIMO número a usar y se reservan con `$inc` atómico: dos cajas
 * facturando a la vez nunca sacan el mismo número.
 */
const codigo3 = {
  validator: (v) => /^\d{3}$/.test(v),
  message: 'Debe tener 3 dígitos (p. ej. 001)',
};

const puntoEmisionSchema = new mongoose.Schema(
  {
    clinic: { type: mongoose.Schema.Types.ObjectId, ref: 'Clinic', required: true, index: true },
    establecimiento: { type: String, required: true, validate: codigo3 },
    codigo: { type: String, required: true, validate: codigo3 },
    nombre: { type: String, trim: true, maxlength: 120, default: '' },
    // Dirección del establecimiento que va en el XML/RIDE. Vacía = la de la configuración SRI.
    direccionEstablecimiento: { type: String, trim: true, maxlength: 300, default: '' },
    usuario: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
    secuencialFactura: { type: Number, default: 1, min: 1, max: 999999999 },
    secuencialNotaCredito: { type: Number, default: 1, min: 1, max: 999999999 },
    activo: { type: Boolean, default: true },
    /**
     * AMBIENTE DEL SRI de este punto (oct-2026): '1' pruebas, '2' producción. Se define aquí y
     * no en los datos del emisor: cada caja puede estar en pruebas o en producción.
     * Sin valor (puntos creados antes) = el ambiente de la configuración SRI: así ningún punto
     * que ya factura en producción pasa a pruebas por la migración. Ver serieDelEmisor.
     */
    ambiente: { type: String, enum: ['1', '2'], default: undefined },
    /**
     * BODEGA DEL PUNTO (nov-2026): la bodega que atiende esta caja (p. ej. la de Laboratorio).
     * Las ventas de esta caja usan automáticamente esta bodega. El usuario del punto
     * puede SOLICITAR traslados de ítems hacia ella; un administrador
     * decide desde qué bodega salen y lo ejecuta (models/TransferRequest). Varios puntos pueden
     * compartir bodega. Sin bodega se pueden cobrar servicios, pero no vender productos.
     */
    bodega: { type: mongoose.Schema.Types.ObjectId, ref: 'Warehouse', default: null },
  },
  { timestamps: true }
);

puntoEmisionSchema.index({ clinic: 1, establecimiento: 1, codigo: 1 }, { unique: true });
// Un usuario, un punto por sucursal.
puntoEmisionSchema.index(
  { clinic: 1, usuario: 1 },
  { unique: true, partialFilterExpression: { usuario: { $type: 'objectId' } } }
);

puntoEmisionSchema.virtual('serie').get(function () {
  return `${this.establecimiento}-${this.codigo}`;
});

puntoEmisionSchema.set('toJSON', { virtuals: true });
puntoEmisionSchema.set('toObject', { virtuals: true });

module.exports = mongoose.model('PuntoEmision', puntoEmisionSchema);
