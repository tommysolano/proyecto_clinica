const { calculateSaleLine } = require('./tax');

const id = (v) => String(v?._id || v || '');
const round = (n) => +Number(n).toFixed(2);
const PRICE_FIELDS = ['salePrice', 'taxRate', 'taxCategory', 'priceIncludesVat'];

function priceVersion(product, validFrom) {
  return { validFrom, salePrice: product.salePrice, taxRate: product.taxRate,
    taxCategory: product.taxCategory, priceIncludesVat: product.priceIncludesVat !== false };
}

// A history entry starts at the instant of the edit, not at the time a report runs.
// For old products the last update is only a conservative lower bound of knowledge.
function priceHistoryPlugin(schema) {
  schema.add({ commissionPriceHistory: { type: [{
    validFrom: { type: Date, required: true }, salePrice: Number, taxRate: Number,
    taxCategory: String, priceIncludesVat: Boolean, source: String, verifiedAt: Date, _id: false,
  }], default: [] } });
  schema.pre('save', async function () {
    const now = new Date();
    if (this.isNew) {
      this.commissionPriceHistory = [priceVersion(this, this.createdAt || now)];
    } else if (PRICE_FIELDS.some((k) => this.isModified(k))) {
      const old = await this.constructor.findById(this._id).session(this.$session()).lean();
      this.commissionPriceHistory = [
        ...(old.commissionPriceHistory?.length ? old.commissionPriceHistory : [priceVersion(old, old.updatedAt || now)]),
        priceVersion(this, now),
      ];
    }
  });
  schema.pre('insertMany', function (next, docs) {
    const now = new Date();
    for (const doc of docs) doc.commissionPriceHistory = [priceVersion(doc, doc.createdAt || now)];
    next();
  });
  // Inventory spreadsheet imports use bulkWrite, which does not run updateOne hooks.
  schema.pre('bulkWrite', async function (next, operations, options) {
    const changes = operations.filter((op) => op.updateOne && PRICE_FIELDS.some((k) =>
      Object.hasOwn(op.updateOne.update?.$set || op.updateOne.update || {}, k)));
    if (!changes.length) return;
    const oldProducts = await this.find({ $or: changes.map((op) => op.updateOne.filter) })
      .session(options?.session || null).lean();
    const now = new Date();
    for (const op of changes) {
      const { filter, update } = op.updateOne;
      const old = oldProducts.find((p) => filter._id ? id(p._id) === id(filter._id)
        : p.code === filter.code && id(p.clinic) === id(filter.clinic));
      const values = update.$set || update;
      if (!old || !PRICE_FIELDS.some((k) => Object.hasOwn(values, k) && old[k] !== values[k])) continue;
      update.$push ||= {};
      update.$push.commissionPriceHistory = { $each: [
        ...(!old.commissionPriceHistory?.length ? [priceVersion(old, old.updatedAt || now)] : []),
        priceVersion({ ...old, ...values }, now),
      ] };
    }
  });
  for (const operation of ['findOneAndUpdate', 'updateOne']) {
    schema.pre(operation, async function () {
      const update = this.getUpdate() || {};
      const values = { ...update, ...(update.$set || {}) };
      if (!PRICE_FIELDS.some((k) => Object.hasOwn(values, k))) return;
      const old = await this.model.findOne(this.getQuery()).session(this.getOptions().session || null).lean();
      if (!old || !PRICE_FIELDS.some((k) => Object.hasOwn(values, k) && values[k] !== old[k])) return;
      const now = new Date();
      // Reject callers replacing the audit trail. Append within the product update.
      delete update.commissionPriceHistory;
      if (update.$set) delete update.$set.commissionPriceHistory;
      update.$push ||= {};
      update.$push.commissionPriceHistory = { $each: [
        ...(!old.commissionPriceHistory?.length ? [priceVersion(old, old.updatedAt || now)] : []),
        priceVersion({ ...old, ...values }, now),
      ] };
      this.setUpdate(update);
    });
  }
}

function serviceInstant(appt, doctorId) {
  const turn = (appt.turns || []).find((t) => id(t.user) === id(doctorId) && t.status !== 'omitido' && (t.startedAt || t.completedAt));
  if (turn) return new Date(turn.startedAt || turn.completedAt);
  const day = new Date(appt.date).toISOString().slice(0, 10);
  return new Date(`${day}T${String(appt.startTime || '12:00').slice(0, 5)}:00-05:00`);
}

function inventoryBase(product, instant, withoutVat = false) {
  if (!product) return { base: null, reason: 'Servicio sin vínculo con inventario' };
  const history = product.commissionPriceHistory?.length ? product.commissionPriceHistory
    : [priceVersion(product, product.updatedAt || product.createdAt || new Date())];
  const version = [...history].reverse().filter((p) => +new Date(p.validFrom) <= +new Date(instant))
    .sort((a, b) => +new Date(b.validFrom) - +new Date(a.validFrom))[0];
  if (!version || version.salePrice == null || !Number.isFinite(Number(version.salePrice))) {
    return { base: null, reason: 'Precio de inventario histórico no verificado' };
  }
  const rate = calculateSaleLine({ product: version, quantity: 1 }).taxRate;
  const price = Number(version.salePrice);
  // The base is the inventory price as stored. Strip VAT only when it is included.
  const base = withoutVat && version.priceIncludesVat !== false && rate > 0 ? price / (1 + rate / 100) : price;
  return { base: round(base), price, taxRate: rate, priceIncludesVat: version.priceIncludesVat !== false,
    priceValidFrom: version.validFrom, reason: '' };
}

// Explicit service assignments take priority. Historical visits without them
// belong to their sole doctor. With several doctors, each doctor's configured
// service list determines their services. Nursing never enters this fallback.
function servicesForDoctor(appt, doctorId, services, { nursing = false, catalog, hasServiceRule } = {}) {
  const assignments = appt.serviceAttendants || [];
  const ownTurns = (appt.turns || []).filter((t) => t.kind === 'doctor' && id(t.user) === id(doctorId));
  if (!nursing && ownTurns.length && !ownTurns.some((t) => t.status === 'completado' || (t.status !== 'omitido' && t.startedAt))) return [];
  if (assignments.length) return services.filter((s) => assignments.some((a) => id(a.serviceItem) === s.id
    && (nursing ? a.kind === 'enfermeria' : a.kind === 'doctor' && (a.doctors || []).some((d) => id(d) === id(doctorId)))));
  if (nursing) return services;
  const doctors = new Set([appt.doctor, ...(appt.turns || []).filter((t) => t.kind === 'doctor' && t.status !== 'omitido').map((t) => t.user)].map(id).filter(Boolean));
  if (doctors.size === 1 && doctors.has(id(doctorId))) {
    return services.filter((s) => !catalog?.nursingById?.get(s.id));
  }
  if (doctors.has(id(doctorId)) && hasServiceRule) {
    return services.filter((s) => !catalog?.nursingById?.get(s.id) && hasServiceRule(s));
  }
  return [];
}

function legacyServiceAllowed(appt, rule) {
  if (!rule?.legacyAbsentDoctor || appt.serviceAttendants?.length) return true;
  const participants = [appt.doctor, ...(appt.turns || [])
    .filter((t) => t.kind === 'doctor' && t.status !== 'omitido').map((t) => t.user)];
  return !participants.some((doctor) => id(doctor) === id(rule.legacyAbsentDoctor));
}

module.exports = { priceHistoryPlugin, inventoryBase, serviceInstant, servicesForDoctor, legacyServiceAllowed };
