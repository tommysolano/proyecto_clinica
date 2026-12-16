const mongoose = require('mongoose');
const schema = new mongoose.Schema({
  clinic: { type: mongoose.Schema.Types.ObjectId, ref: 'Clinic', required: true, index: true },
  patient: { type: mongoose.Schema.Types.ObjectId, ref: 'Patient', required: true, index: true },
  record: { type: mongoose.Schema.Types.ObjectId, ref: 'ClinicalRecord', required: true },
  followUp: { type: mongoose.Schema.Types.ObjectId, required: true },
  item: { type: mongoose.Schema.Types.ObjectId, required: true },
  operationId: { type: String, required: true },
  service: { type: mongoose.Schema.Types.ObjectId, ref: 'Product', required: true },
  serviceName: String,
  policy: mongoose.Schema.Types.Mixed,
  prepaid: { type: mongoose.Schema.Types.ObjectId, ref: 'PrepaidService', default: null },
  sale: { type: mongoose.Schema.Types.ObjectId, ref: 'Sale', default: null },
  serviceNoCharge: { type: Boolean, default: false },
  noChargeAuthorization: mongoose.Schema.Types.Mixed,
  legacySale: { type: mongoose.Schema.Types.ObjectId, ref: 'Sale', default: null },
  legacyLine: { type: Number, default: null },
  legacyReview: String,
  dose: mongoose.Schema.Types.Mixed,
  appointment: { type: mongoose.Schema.Types.ObjectId, ref: 'Appointment', default: null },
  warehouse: { type: mongoose.Schema.Types.ObjectId, ref: 'Warehouse', default: null },
  status: { type: String, enum: ['confirmed', 'voided', 'waste'], default: 'confirmed' },
  by: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
  byName: String,
  note: String,
  materials: { type: [mongoose.Schema.Types.Mixed], default: [] },
  warnings: { type: [String], default: [] },
  pendingCharges: { type: [mongoose.Schema.Types.Mixed], default: [] },
  journalEntry: { type: mongoose.Schema.Types.ObjectId, ref: 'JournalEntry', default: null },
  correction: { type: mongoose.Schema.Types.Mixed, default: null },
  // Registro corregido por enfermería: la aplicación anulada a la que esta reemplaza.
  replaces: { type: mongoose.Schema.Types.ObjectId, ref: 'CareApplication', default: null },
  treatmentProgress: { type: mongoose.Schema.Types.Mixed, default: null },
}, { timestamps: true });
schema.index({ record: 1, item: 1, operationId: 1 }, { unique: true });
schema.index({ clinic: 1, patient: 1, status: 1, createdAt: -1 });
schema.index({ legacySale: 1, legacyLine: 1 });
schema.index({ sale: 1, status: 1 });
module.exports = mongoose.model('CareApplication', schema);
