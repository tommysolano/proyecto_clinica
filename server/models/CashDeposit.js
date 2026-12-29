const mongoose = require('mongoose');

/**
 * DEPÓSITO DE EFECTIVO EN EL BANCO.
 *
 * Lo que se lleva a ventanilla: el efectivo cobrado en el mostrador (ventas y cobros) que se
 * deposita en una cuenta con una papeleta. El módulo existe porque el contador necesita ver
 * QUÉ documentos entraron en cada depósito: sin eso, un depósito de $1.240 es un número suelto
 * que no se puede cuadrar contra la caja del día.
 *
 * Solo entra dinero EN EFECTIVO: lo cobrado por transferencia o tarjeta ya está en el banco (o
 * en tarjetas por liquidar) y depositarlo otra vez lo contaría dos veces.
 */
const cashDepositItemSchema = new mongoose.Schema(
  {
    // Qué documento aportó el efectivo: una venta del mostrador o un cobro de cartera.
    docModel: { type: String, enum: ['Sale', 'Payment', 'JournalEntry'], required: true },
    docRef: { type: mongoose.Schema.Types.ObjectId, required: true, refPath: 'items.docModel' },
    sourceSale: { type: mongoose.Schema.Types.ObjectId, ref: 'Sale', default: null },
    number: { type: String, default: '' },
    docDate: { type: Date, default: null },
    party: { type: String, default: '' },
    // Importe EN EFECTIVO de ese documento (en una venta mixta no es su total).
    amount: { type: Number, required: true, min: 0 },
    // De qué sucursal es el documento y de qué CAJA salió el efectivo (dic-2026). El nombre se
    // guarda: la caja puede renombrarse o cambiar de persona y el depósito no debe cambiar.
    clinic: { type: mongoose.Schema.Types.ObjectId, ref: 'Clinic', default: null },
    caja: { type: mongoose.Schema.Types.ObjectId, ref: 'PuntoEmision', default: null },
    cajaNombre: { type: String, default: '' },
  },
  { _id: false }
);

const cashDepositSchema = new mongoose.Schema(
  {
    clinic: { type: mongoose.Schema.Types.ObjectId, ref: 'Clinic', required: true, index: true },
    number: { type: String, required: true },
    // Fecha de corte del depósito: hasta qué día se recogió el efectivo que se lleva al banco.
    date: { type: Date, required: true, index: true },
    bankAccount: { type: mongoose.Schema.Types.ObjectId, ref: 'BankAccount', required: true, index: true },
    // Número de papeleta que entrega el banco. Es el amarre con el estado de cuenta.
    voucherNumber: { type: String, required: true, trim: true },
    description: { type: String, default: '' },
    items: { type: [cashDepositItemSchema], default: [] },
    manualAmount: { type: Number, default: 0 },
    manualReason: { type: String, default: '' },
    total: { type: Number, required: true, default: 0 },
    journalEntry: { type: mongoose.Schema.Types.ObjectId, ref: 'JournalEntry', default: null },
    /**
     * DEPÓSITO DE VARIAS CAJAS (dic-2026). Es una sola papeleta y un solo movimiento de banco,
     * pero el efectivo puede salir de cajas de distintas sucursales y cada sucursal lleva su
     * libro: hay un asiento por sucursal, con lo que aportó. `clinic` es la sucursal desde
     * la que se registró; `clinics`, las que aportaron efectivo.
     */
    clinics: { type: [{ type: mongoose.Schema.Types.ObjectId, ref: 'Clinic' }], default: [], index: true },
    journalEntries: {
      type: [{
        _id: false,
        clinic: { type: mongoose.Schema.Types.ObjectId, ref: 'Clinic' },
        entry: { type: mongoose.Schema.Types.ObjectId, ref: 'JournalEntry' },
        amount: { type: Number, default: 0 },
      }],
      default: [],
    },
    bankTransaction: { type: mongoose.Schema.Types.ObjectId, ref: 'BankTransaction', default: null },
    status: { type: String, enum: ['REGISTRADO', 'ANULADO'], default: 'REGISTRADO' },
    voidReason: { type: String, default: '' },
    // Idempotencia: un doble clic en «Confirmar depósito» no puede depositar dos veces.
    idempotencyKey: { type: String, trim: true, default: null },
    idempotencyFingerprint: { type: String, default: null },
    createdBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
  },
  { timestamps: true }
);

cashDepositSchema.index({ clinic: 1, number: 1 }, { unique: true });
cashDepositSchema.index(
  { clinic: 1, idempotencyKey: 1 },
  { unique: true, partialFilterExpression: { idempotencyKey: { $type: 'string' } } }
);

module.exports = mongoose.model('CashDeposit', cashDepositSchema);
