const mongoose = require('mongoose');

/**
 * Capa de inventario (kardex valorado). Cada entrada de stock (compra, ajuste,
 * saldo inicial) crea una capa con su costo, lote y vencimiento. Las salidas
 * consumen capas por orden de llegada (FIFO), de modo que el costo de venta es
 * exacto y reversible, y el inventario queda valorado por capa.
 */
const inventoryLayerSchema = new mongoose.Schema(
  {
    clinic: { type: mongoose.Schema.Types.ObjectId, ref: 'Clinic', required: true, index: true },
    product: { type: mongoose.Schema.Types.ObjectId, ref: 'Product', required: true, index: true },
    warehouse: { type: mongoose.Schema.Types.ObjectId, ref: 'Warehouse', default: null },
    // Centro de costo con el que ENTRÓ el stock (el que se usó en el documento, no el de la
    // bodega: pueden diferir si se confirmó la diferencia). Viaja con la capa para que el costo
    // de venta que la consume pueda decir de qué centro salió.
    costCenter: { type: mongoose.Schema.Types.ObjectId, ref: 'CostCenter', default: null },
    lot: { type: String, default: '' },
    expiryDate: { type: Date, default: null },
    // Una capa importada puede representar un déficit histórico de la bodega.
    // Se marca agotada y nunca participa como disponibilidad FIFO, pero conservar
    // el signo permite que el saldo auditado coincida con Contífico.
    qtyInitial: { type: Number, required: true },
    qtyRemaining: { type: Number, required: true },
    unitCost: { type: Number, required: true, min: 0 },
    date: { type: Date, required: true, index: true }, // orden FIFO
    sourceModel: { type: String, default: null }, // PurchaseInvoice | Sale | Adjustment | Opening
    sourceRef: { type: mongoose.Schema.Types.ObjectId, default: null },
    exhausted: { type: Boolean, default: false, index: true },
    createdBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
  },
  { timestamps: true }
);

// Selección eficiente de capas disponibles en orden FIFO.
inventoryLayerSchema.index({ clinic: 1, product: 1, warehouse: 1, exhausted: 1, date: 1 });

// La sucursal de una capa con bodega es la de su bodega (14-12-2026, utils/sucursalDeBodega).
require('../utils/sucursalDeBodega').aplicarRegla(inventoryLayerSchema);

module.exports = mongoose.model('InventoryLayer', inventoryLayerSchema);
