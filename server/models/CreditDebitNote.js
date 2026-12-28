const mongoose = require('mongoose');

/**
 * Nota de crédito / débito emitida (relacionada a una factura de venta o compra).
 */
const creditDebitNoteSchema = new mongoose.Schema(
  {
    clinic: { type: mongoose.Schema.Types.ObjectId, ref: 'Clinic', required: true, index: true },
    kind: { type: String, enum: ['NC', 'ND'], required: true }, // NC=crédito, ND=débito
    // Nota de crédito hecha desde la factura: da de baja lo vendido o solo corrige su precio.
    tipo: { type: String, enum: ['DEVOLUCION', 'PRECIO'], default: 'DEVOLUCION' },
    direction: { type: String, enum: ['EMITIDA', 'RECIBIDA'], required: true },
    // Documento que modifica
    // Las notas históricas de Contífico pueden no traer el comprobante afectado.
    // Se conservan igualmente para que los reportes fiscales no pierdan el documento;
    // las notas creadas desde la UI siguen validando la referencia en el controlador.
    refModel: { type: String, enum: ['Invoice', 'PurchaseInvoice'], default: null },
    refDoc: { type: mongoose.Schema.Types.ObjectId, refPath: 'refModel', default: null },
    serieAfecta: String, // serie del documento original
    fechaEmisionAfecta: Date,
    // Propios
    estab: String,
    ptoEmi: String,
    // Punto de emisión (caja) de quien la emitió electrónicamente; null = serie de la config.
    puntoEmision: { type: mongoose.Schema.Types.ObjectId, ref: 'PuntoEmision', default: null },
    secuencial: String,
    serie: String,
    claveAcceso: { type: String, index: true },
    fechaEmision: { type: Date, required: true },
    autorizacion: String,
    motivo: { type: String, default: '' },
    items: { type: Array, default: [] },
    subtotal: { type: Number, default: 0 },
    iva: { type: Number, default: 0 },
    total: { type: Number, default: 0 },
    // Tarifa aplicada (15, 12, 0…). Permite que las declaraciones SRI resten la nota de
    // crédito de la base de SU MISMA tarifa sin tener que inferirla del signo del IVA.
    ivaRate: { type: Number, default: null },
    // Desglose por tarifa de la nota (snapshot). Fuente preferida por el Formulario 104
    // para clasificar la resta; si viene en cero, el 104 infiere la tarifa desde el IVA.
    taxBreakdown: {
      base0: { type: Number, default: 0 },
      baseGravada: { type: Number, default: 0 },
      baseExento: { type: Number, default: 0 },
      baseNoObjeto: { type: Number, default: 0 },
      iva: { type: Number, default: 0 },
    },
    estado: {
      type: String,
      enum: ['EN_COLA', 'RECIBIDA', 'EN_PROCESO', 'AUTORIZADO', 'NO_AUTORIZADO', 'DEVUELTA', 'ERROR', 'ANULADA', 'REGISTRADA'],
      default: 'REGISTRADA',
    },
    xmlFirmado: String,
    xmlAutorizado: String,
    /**
     * NOTA DE CRÉDITO ELECTRÓNICA HECHA DESDE LA FACTURA (dic-2026, services/creditNotes y
     * services/creditNoteEmission).
     * `items` guarda cada línea acreditada con su `lineIndex` en la venta: de ahí sale
     * cuánto queda por acreditar de la factura.
     */
    sale: { type: mongoose.Schema.Types.ObjectId, ref: 'Sale', default: null },
    patient: { type: mongoose.Schema.Types.ObjectId, ref: 'Patient', default: null },
    costCenter: { type: mongoose.Schema.Types.ObjectId, ref: 'CostCenter', default: null },
    ambiente: { type: String, default: null },
    dirEstablecimiento: { type: String, default: '' },
    // Comprador (copiado de la factura, para el XML, el PDF y el correo).
    tipoIdentificacionComprador: String,
    razonSocialComprador: String,
    identificacionComprador: String,
    direccionComprador: String,
    emailComprador: String,
    telefonoComprador: String,
    // Respuesta del SRI: los mismos campos de la factura (utils/invoiceRetry los maneja igual).
    numeroAutorizacion: { type: String, default: null },
    fechaAutorizacion: { type: Date, default: null },
    mensajesSri: { type: Array, default: [] },
    errorUltimo: { type: String, default: null },
    reintentos: { type: Number, default: 0 },
    proximoReintento: { type: Date, default: null },
    intentos: { type: Array, default: [] },
    emailDelivery: {
      status: { type: String, enum: ['NO_CONFIGURADO', 'SIN_CORREO', 'PENDIENTE', 'ENVIANDO', 'ENVIADO', 'ERROR'], default: 'NO_CONFIGURADO' },
      recipient: { type: String, default: '' },
      attempts: { type: Number, default: 0 },
      nextAttempt: { type: Date, default: null },
      lockedUntil: { type: Date, default: null },
      sentAt: { type: Date, default: null },
      error: { type: String, default: '' },
    },
    // Lo que movió, para poder deshacerlo exactamente al anularla.
    appliedToBalance: { type: Number, default: null }, // bajó la deuda del documento
    receivables: { type: Array, default: [] },         // [{ sourceModel, sourceRef, amount }]
    creditedToPatient: { type: Number, default: 0 },   // quedó como saldo a favor
    deferred: { type: Array, default: [] },            // [{ ref, amount }] ingreso diferido
    stockReturns: { type: Array, default: [] },        // [{ lineIndex, product, quantity, warehouse, cost, consumption: [{ layer, qty, unitCost }] }]
    sessionsRemoved: { type: Array, default: [] },     // [{ lineIndex, ref, quantity }]
    holdingsRemoved: { type: Array, default: [] },     // [{ ref, quantity }]
    costJournalEntry: { type: mongoose.Schema.Types.ObjectId, ref: 'JournalEntry', default: null },
    anuladaAt: { type: Date, default: null },
    anuladaBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
    motivoAnulacion: { type: String, default: null },
    journalEntry: { type: mongoose.Schema.Types.ObjectId, ref: 'JournalEntry', default: null },
    // Trazabilidad e idempotencia de una nota importada. Los asientos históricos
    // se importan desde /contabilidad/asiento y por eso no se recrean al proyectar
    // esta ficha documental.
    sourceModel: { type: String, default: null },
    sourceRef: { type: mongoose.Schema.Types.ObjectId, default: null },
    createdBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
  },
  { timestamps: true }
);

creditDebitNoteSchema.index(
  { clinic: 1, sourceModel: 1, sourceRef: 1 },
  { unique: true, partialFilterExpression: { sourceModel: { $type: 'string' }, sourceRef: { $type: 'objectId' } } }
);

creditDebitNoteSchema.index({ refDoc: 1 });
creditDebitNoteSchema.index({ estado: 1, 'emailDelivery.status': 1 });

// Los reportes (ATS) leen `autorizacion`; la respuesta del SRI llega en `numeroAutorizacion`.
creditDebitNoteSchema.pre('save', function copiarAutorizacion(next) {
  if (this.numeroAutorizacion) this.autorizacion = this.numeroAutorizacion;
  next();
});

module.exports = mongoose.model('CreditDebitNote', creditDebitNoteSchema);
