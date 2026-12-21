const mongoose = require('mongoose');
const needsFiscalData = function () { return !['PENDIENTE_EMISION', 'ANULADA'].includes(this.estado); };
const needsAccessKey = function () { return needsFiscalData.call(this) && this.estado !== 'IMPORTADA'; };

const sriMessageSchema = new mongoose.Schema(
  {
    identificador: String,
    mensaje: String,
    informacionAdicional: String,
    tipo: String,
  },
  { _id: false }
);

// Bitácora de cada intento de envío/consulta al SRI (para auditar caídas y
// reintentos: cuándo se intentó, en qué paso y con qué resultado).
const sriIntentoSchema = new mongoose.Schema(
  {
    at: { type: Date, default: Date.now },
    tipo: String, // RECEPCION | AUTORIZACION
    estado: String, // RECIBIDA | EN_PROCESO | AUTORIZADO | DEVUELTA | SRI_NO_DISPONIBLE | ERROR ...
    mensaje: String,
  },
  { _id: false }
);

// Detalle por tarifa de IVA dentro del desglose tributario de la factura.
const invoiceTaxRateSchema = new mongoose.Schema(
  {
    // Código SRI de porcentaje: 0=0%, 2=12%, 3=14%, 4=15%, 6=no objeto, 7=exento.
    codigoPorcentaje: String,
    rate: { type: Number, default: 0 },
    base: { type: Number, default: 0 },
    iva: { type: Number, default: 0 },
  },
  { _id: false }
);

// Snapshot tributario de la VENTA por tarifa de IVA, congelado al emitir la factura
// para que los reportes SRI (F104/ATS) separen ventas 0% y 15% sin depender de la
// venta origen (que podría cambiar). `computed:true` marca que es un snapshot real
// (no un fallback derivado de totales). Ver utils/invoiceTaxBreakdown.js.
const invoiceTaxBreakdownSchema = new mongoose.Schema(
  {
    base0: { type: Number, default: 0 }, // base tarifa 0%
    baseGravada: { type: Number, default: 0 }, // base con IVA (>0%, típ. 15%)
    baseExento: { type: Number, default: 0 },
    baseNoObjeto: { type: Number, default: 0 },
    iva: { type: Number, default: 0 }, // IVA generado sobre la base gravada
    rates: { type: [invoiceTaxRateSchema], default: undefined },
    computed: { type: Boolean, default: true },
  },
  { _id: false }
);

const invoiceSchema = new mongoose.Schema(
  {
    clinic: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Clinic',
      required: true,
      index: true,
    },
    sale: { type: mongoose.Schema.Types.ObjectId, ref: 'Sale' },
    // Centro de costo de la venta. Lo rellena la sincronización con Contífico
    // (services/contificoCostCenters) para filtrar por sucursal.
    costCenter: { type: mongoose.Schema.Types.ObjectId, ref: 'CostCenter', default: null, index: true },
    // Documento
    tipoDocumento: { type: String, enum: ['factura'], default: 'factura' },
    // La factura local nace con la venta. Los datos fiscales se completan al
    // preparar la emisión; nunca se inventan claves ni números provisionales.
    claveAcceso: { type: String, required: needsAccessKey, unique: true, sparse: true, index: true },
    secuencial: { type: String, required: needsFiscalData },
    estab: { type: String, required: needsFiscalData },
    ptoEmi: { type: String, required: needsFiscalData },
    emitiendoHasta: { type: Date, default: null },
    /**
     * REFACTURACIÓN (dic-2026): una factura NO_AUTORIZADO no se reenvía; su venta se vuelve
     * a facturar con fecha de hoy y número nuevo de la misma caja. La rechazada queda como
     * constancia con `reemplazadaPor` y la nueva sabe a cuál reemplaza (`reemplazaA`).
     */
    reemplazadaPor: { type: mongoose.Schema.Types.ObjectId, ref: 'Invoice', default: null },
    reemplazaA: { type: mongoose.Schema.Types.ObjectId, ref: 'Invoice', default: null },
    // Reclamo mientras se vuelve a facturar: evita dos facturas nuevas por un doble clic.
    refacturandoHasta: { type: Date, default: null },
    // Punto de emisión (caja) desde el que se emitió; null = serie única de la config.
    puntoEmision: { type: mongoose.Schema.Types.ObjectId, ref: 'PuntoEmision', default: null, index: true },
    // Dirección del establecimiento con la que se firmó (la del punto o la de la config): el RIDE la reimprime.
    dirEstablecimiento: { type: String, default: '' },
    ambiente: { type: String, enum: ['1', '2'], required: needsAccessKey },
    fechaEmision: { type: String, required: needsFiscalData }, // DD/MM/YYYY
    // Estados
    // EN_COLA: pendiente de envío al SRI
    // RECIBIDA: SRI la recibió pero aún no autoriza
    // EN_PROCESO: el SRI la está procesando
    // AUTORIZADO: válida fiscalmente
    // NO_AUTORIZADO: rechazada por el SRI
    // DEVUELTA: devuelta en recepción
    // ERROR: error técnico
    // ANULADA: marcada como anulada por el contribuyente (proceso SRI portal)
    estado: {
      type: String,
      enum: [
        'PENDIENTE_EMISION',
        'IMPORTADA',
        'EN_COLA',
        'RECIBIDA',
        'EN_PROCESO',
        'AUTORIZADO',
        'NO_AUTORIZADO',
        'DEVUELTA',
        'ERROR',
        'ANULADA',
      ],
      default: 'EN_COLA',
    },
    numeroAutorizacion: { type: String, default: null },
    fechaAutorizacion: { type: Date, default: null },
    // XML
    xmlFirmado: { type: String, default: null },
    xmlAutorizado: { type: String, default: null },
    // Comprador
    tipoIdentificacionComprador: { type: String },
    razonSocialComprador: { type: String },
    identificacionComprador: { type: String },
    direccionComprador: { type: String },
    emailComprador: { type: String },
    emailDelivery: {
      status: { type: String, enum: ['NO_CONFIGURADO', 'SIN_CORREO', 'PENDIENTE', 'ENVIANDO', 'ENVIADO', 'ERROR'], default: 'NO_CONFIGURADO' },
      recipient: { type: String, default: '' },
      attempts: { type: Number, default: 0 },
      nextAttempt: { type: Date, default: null },
      lockedUntil: { type: Date, default: null },
      sentAt: { type: Date, default: null },
      error: { type: String, default: '' },
      historicalBatch: { type: String, default: '' },
    },
    telefonoComprador: { type: String },
    // Totales
    subtotal: { type: Number, default: 0 },
    iva: { type: Number, default: 0 },
    total: { type: Number, default: 0 },
    totalSinImpuestos: { type: Number, default: 0 },
    totalDescuento: { type: Number, default: 0 },
    totalImpuesto: { type: Number, default: 0 },
    importeTotal: { type: Number, default: 0 },
    // Desglose por tarifa de IVA (snapshot al emitir). Ausente en facturas antiguas:
    // los reportes lo derivan por fallback desde totalSinImpuestos/totalImpuesto.
    taxBreakdown: { type: invoiceTaxBreakdownSchema, default: undefined },
    balance: { type: Number, default: 0 },
    paid: { type: Boolean, default: false },
    formaPago: { type: String },
    items: { type: Array, default: [] },
    // Reintentos / mensajes
    reintentos: { type: Number, default: 0 },
    proximoReintento: { type: Date, default: null },
    mensajesSri: { type: [sriMessageSchema], default: [] },
    errorUltimo: { type: String, default: null },
    // Bitácora de intentos (últimos ~30) para auditoría de caídas del SRI.
    intentos: { type: [sriIntentoSchema], default: [] },
    // Anulación
    anuladaAt: { type: Date, default: null },
    anuladaBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
    motivoAnulacion: { type: String, default: null },
    // Sube con cada nota de crédito: dos notas a la vez sobre la misma factura chocan aquí.
    creditNoteRevision: { type: Number, default: 0 },
    xmlAnulacion: { type: String, default: null },
    createdBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
  },
  { timestamps: true }
);

invoiceSchema.virtual('numeroFactura').get(function () {
  return this.secuencial ? `${this.estab}-${this.ptoEmi}-${this.secuencial}` : 'Pendiente de emisión';
});

invoiceSchema.index({ estado: 1, 'emailDelivery.status': 1, 'emailDelivery.nextAttempt': 1 });

// La factura de una venta (y las de un listado de ventas) se busca por `sale`.
invoiceSchema.index({ sale: 1 });

invoiceSchema.set('toJSON', { virtuals: true });
invoiceSchema.set('toObject', { virtuals: true });

module.exports = mongoose.model('Invoice', invoiceSchema);
