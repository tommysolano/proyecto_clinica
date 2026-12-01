const mongoose = require('mongoose');

/**
 * ENVÍO DEL ROL DE PAGOS AL EMPLEADO POR CORREO (nov-2026).
 *
 * Un documento por (rol, empleado): es la cola del envío, con el mismo esquema de
 * reintentos que el correo de facturas (services/invoiceEmail). Al cerrar el rol se
 * encola a todos; «Reenviar» vuelve a ponerlo PENDIENTE. Reabrir o anular el rol CANCELA
 * lo que aún no salió, para no mandar un rol que ya no vale.
 */
const payslipEmailSchema = new mongoose.Schema(
  {
    clinic: { type: mongoose.Schema.Types.ObjectId, ref: 'Clinic', required: true, index: true },
    payroll: { type: mongoose.Schema.Types.ObjectId, ref: 'Payroll', required: true },
    employee: { type: mongoose.Schema.Types.ObjectId, ref: 'Employee', required: true },
    // Correo al que se envió (o se intentó) la última vez.
    recipient: { type: String, default: '' },
    status: { type: String, enum: ['PENDIENTE', 'ENVIANDO', 'ENVIADO', 'ERROR', 'CANCELADO'], default: 'PENDIENTE', index: true },
    attempts: { type: Number, default: 0 },
    nextAttempt: { type: Date, default: null },
    lockedUntil: { type: Date, default: null },
    sentAt: { type: Date, default: null },
    error: { type: String, default: '' },
    requestedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
  },
  { timestamps: true }
);

payslipEmailSchema.index({ payroll: 1, employee: 1 }, { unique: true });

module.exports = mongoose.model('PayslipEmail', payslipEmailSchema);
