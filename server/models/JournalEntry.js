const mongoose = require('mongoose');

const journalLineSchema = new mongoose.Schema(
  {
    account: { type: mongoose.Schema.Types.ObjectId, ref: 'ChartOfAccount', required: true },
    accountCode: String,
    accountName: String,
    costCenter: { type: mongoose.Schema.Types.ObjectId, ref: 'CostCenter', default: null },
    description: { type: String, default: '' },
    debit: { type: Number, default: 0, min: 0 },
    credit: { type: Number, default: 0, min: 0 },
  },
  { _id: false }
);

/**
 * Asiento contable con partida doble.
 * source: VENTA | COMPRA | COBRO | PAGO | NOMINA | DEPRECIACION | AJUSTE | APERTURA | CIERRE | MANUAL | BANCO | CAJA | NC | ND | CHEQUE | TARJETA | TRASLADO
 */
const journalEntrySchema = new mongoose.Schema(
  {
    clinic: { type: mongoose.Schema.Types.ObjectId, ref: 'Clinic', required: true, index: true },
    number: { type: String, required: true },
    date: { type: Date, required: true, index: true },
    period: { type: mongoose.Schema.Types.ObjectId, ref: 'FiscalPeriod' },
    description: { type: String, default: '' },
    source: {
      type: String,
      enum: [
        'VENTA', 'COMPRA', 'COBRO', 'PAGO', 'NOMINA',
        'DEPRECIACION', 'AJUSTE', 'APERTURA', 'CIERRE',
        'MANUAL', 'BANCO', 'CAJA', 'NC', 'ND', 'CHEQUE', 'TARJETA', 'TRASLADO', 'MIGRACION',
      ],
      default: 'MANUAL',
    },
    sourceRef: { type: mongoose.Schema.Types.ObjectId, default: null },
    sourceModel: { type: String, default: null },
    sourceAction: { type: String, default: null },
    cashDeposit: { type: mongoose.Schema.Types.ObjectId, ref: 'CashDeposit', default: null },
    // Dueño del cajón al que corresponde una corrección hecha por otro usuario.
    cashOwner: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
    lines: { type: [journalLineSchema], default: [] },
    totalDebit: { type: Number, default: 0 },
    totalCredit: { type: Number, default: 0 },
    status: { type: String, enum: ['BORRADOR', 'CONTABILIZADO', 'ANULADO'], default: 'CONTABILIZADO' },
    isReversed: { type: Boolean, default: false, index: true },
    reversedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'JournalEntry', default: null },
    reversedAt: { type: Date, default: null },
    reversalReason: { type: String, default: '' },
    reverses: { type: mongoose.Schema.Types.ObjectId, ref: 'JournalEntry', default: null },
    // Dimensiones analíticas (centros de costo) para rentabilidad por:
    //   sucursal = clinic · médico = doctor · especialidad/servicio = costCenter
    doctor: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null, index: true },
    costCenter: { type: mongoose.Schema.Types.ObjectId, ref: 'CostCenter', default: null, index: true },
    createdBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
  },
  { timestamps: true }
);

journalEntrySchema.index({ clinic: 1, number: 1 }, { unique: true });
journalEntrySchema.index(
  { clinic: 1, sourceModel: 1, sourceRef: 1, sourceAction: 1 },
  {
    unique: true,
    partialFilterExpression: {
      sourceModel: { $type: 'string' },
      sourceRef: { $type: 'objectId' },
      sourceAction: { $type: 'string' },
    },
  }
);
journalEntrySchema.index(
  { clinic: 1, reverses: 1 },
  { unique: true, partialFilterExpression: { reverses: { $type: 'objectId' } } }
);

// Libro diario por sucursal y fecha, y movimientos de una cuenta (mayor, bancos).
journalEntrySchema.index({ clinic: 1, date: 1 });
journalEntrySchema.index({ 'lines.account': 1, date: 1 });

journalEntrySchema.pre('validate', function (next) {
  this.totalDebit = (this.lines || []).reduce((s, l) => s + (l.debit || 0), 0);
  this.totalCredit = (this.lines || []).reduce((s, l) => s + (l.credit || 0), 0);
  next();
});

module.exports = mongoose.model('JournalEntry', journalEntrySchema);
