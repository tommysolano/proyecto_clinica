const Product = require('../models/Product');
const Appointment = require('../models/Appointment');
const Prepaid = require('../models/PrepaidService');
const Sale = require('../models/Sale');
const PatientItem = require('../models/PatientItem');
const CareApplication = require('../models/CareApplication');
const { snapshot } = require('../utils/applicationConfig');
const { clasificarUsos } = require('../utils/sesionesPrepagadas');
const { unidadGuardable } = require('../utils/itemsDelPaciente');
const id = (v) => String(v?._id || v || '');
const fail = (message) => { throw Object.assign(new Error(message), { status: 409 }); };
const references = (a) => [a.autoSerumFollowUp, ...(a.turns || []).flatMap((t) =>
  [t.serumFollowUp, ...(t.extraSerums || []).map((x) => x.serumFollowUp)])].filter(Boolean).map(id);

// Resolver dentro de la misma transacción que confirma: enfermería solo comunica
// la dosis real. Nunca se busca una sesión entre servicios ajenos a esta atención.
module.exports = async function resolve(req, ctx, dose, session, { prepaid: previousPrepaid = null } = {}) {
  const { record, followUp, clinics } = ctx;
  const scope = { patient: record.patient, clinic: { $in: clinics } };
  const associated = await Appointment.find({ ...scope,
    status: { $in: ['pendiente', 'confirmada', 'asistida', 'completada'] },
    $or: [{ autoSerumFollowUp: followUp._id }, { 'turns.serumFollowUp': followUp._id },
      { 'turns.extraSerums.serumFollowUp': followUp._id }],
  }).session(session);
  let appointment = null;
  if (req.body.appointment) {
    appointment = await Appointment.findOne({ ...scope, _id: req.body.appointment }).session(session);
    if (!appointment || ['cancelada', 'no_asistio'].includes(appointment.status)) fail('Esta atención ya no está disponible. Vuelve a abrirla desde la agenda.');
    if ((references(appointment).length && !references(appointment).includes(id(followUp)))
      || (associated.length && !associated.some((a) => id(a) === id(appointment)))) fail('El suero no corresponde a esta atención. Vuelve a abrirlo desde la agenda.');
  } else {
    const pending = associated.filter((a) => a.status !== 'completada');
    const candidates = pending.length ? pending : associated;
    if (candidates.length === 1) [appointment] = candidates;
    else if (candidates.length > 1) fail('Hay varias atenciones para esta receta. Abre el suero desde la atención correspondiente en la agenda.');
  }
  const matchingTurn = appointment?.turns.find((t) => t.kind === 'enfermeria'
    && [t.serumFollowUp, ...(t.extraSerums || []).map((x) => x.serumFollowUp)].some((f) => id(f) === id(followUp)));
  const refs = [matchingTurn?.serviceItem, appointment?.serviceItem,
    ...(appointment?.additionalServices || []).map((s) => s.serviceItem)].filter(Boolean);
  const agenda = await require('../models/AppointmentServiceItem').find({ _id: { $in: refs }, clinic: { $in: clinics } }).session(session);
  const orderedProducts = refs.map((ref) => agenda.find((a) => id(a) === id(ref))?.product).filter(Boolean);
  const services = await Product.find({ clinic: { $in: clinics }, category: 'servicio', active: { $ne: false }, disabled: { $ne: true },
    'applicationConfig.mode': 'application' }).session(session);
  const service = orderedProducts.map((pid) => services.find((s) => id(s) === id(pid))).find(Boolean)
    || services.find((s) => s.code === 'STSU01');
  // Catálogos anteriores conservan su contabilización al cobrar hasta su activación.
  if (!service) return null;
  const packages = await Prepaid.find({ ...scope, product: service._id, status: 'activo' }).sort({ createdAt: 1, _id: 1 }).session(session);
  const classes = await clasificarUsos(packages, session);
  const available = packages.filter((p) => {
    const c = classes.get(id(p));
    const counted = appointment && c.usadas.some((u) => !u.application && id(u.appointment) === id(appointment));
    const reservedElsewhere = c.apartadas.filter((u) => id(u.appointment) !== id(appointment)).length;
    return counted || p.quantity - c.usadas.length - reservedElsewhere > 0;
  });
  const exempt = appointment && (appointment.isCortesia || appointment.isCanje
    || (appointment.noChargeServices || []).some((s) => agenda.some((a) => id(a.product) === id(service) && id(a) === id(s.serviceItem))));
  const prepaid = exempt ? null : (previousPrepaid && available.find((p) => id(p) === id(previousPrepaid)))
    || available.find((p) => p.uses.some((u) => id(u.appointment) === id(appointment))) || available[0];
  const policy = prepaid?.applicationPolicy?.mode === 'application' ? prepaid.applicationPolicy : snapshot(service);
  const body = { operationId: req.body.operationId, appointment: appointment?._id,
    applicationService: service._id, prepaid: prepaid?._id, materials: [], unlinkedComponents: [] };
  let sale = null; let line = null;
  if (prepaid?.applicationPolicy?.mode !== 'application' && prepaid) {
    sale = await Sale.findOne({ _id: prepaid.sale, clinic: { $in: clinics }, status: { $ne: 'anulada' } }).session(session);
    const index = sale?.items.findIndex((l) => id(l.product) === id(service) || id(l.product) === id(prepaid.program));
    if (!(index >= 0)) fail('Caja debe revisar la venta vinculada a esta sesión anterior.');
    line = sale.items[index];
    Object.assign(body, { legacySale: sale._id, legacyLine: index,
      legacyReason: 'Vinculación automática con la sesión de esta atención y sus movimientos originales.' });
  } else if (appointment) {
    // Procedencia declarada por caja, nunca inferida de un producto llevado a casa.
    sale = await Sale.findOne({ clinic: { $in: clinics }, status: { $ne: 'anulada' }, $or: [
      { appointment: appointment._id, patient: record.patient, items: { $elemMatch: { product: service._id, appointment: null } } },
      { items: { $elemMatch: { product: service._id, appointment: appointment._id, patient: record.patient } } },
    ] }).sort({ createdAt: -1 }).session(session);
    line = sale?.items.find((l) => id(l.product) === id(service) && require('./saleAppointmentLinks').appointmentOf(sale, l) === id(appointment));
    if (line && line.applicationPolicy?.mode !== 'application') {
      body.legacySale = sale._id; body.legacyLine = sale.items.indexOf(line);
      body.legacyReason = 'Vinculación automática con la venta de esta atención y sus movimientos originales.';
    }
  }
  if (prepaid?.applicationPolicy?.mode === 'application') {
    sale = await Sale.findOne({ _id: prepaid.sale, clinic: { $in: clinics }, status: { $ne: 'anulada' } }).session(session);
    line = sale?.items.find((l) => id(l.product) === id(service));
  }
  const products = await Product.find({ clinic: { $in: clinics }, category: 'insumo', unlimited: { $ne: true } }).session(session);
  const holdings = await PatientItem.find({ ...scope, status: 'activo', mode: 'en_clinica', remaining: { $gt: 0 }, prepaid: null }).session(session);
  const remaining = new Map();
  for (const h of holdings) remaining.set(id(h.product), (remaining.get(id(h.product)) || 0) + Number(h.remaining));
  const previous = sale ? await CareApplication.find({
    ...(body.legacySale ? { legacySale: body.legacySale, legacyLine: body.legacyLine } : { sale: sale._id, service: service._id }),
    $or: [{ status: { $ne: 'voided' } }, { 'correction.returnUnused': { $ne: true } }] }).session(session).lean() : [];
  const billedUsed = new Map();
  const broughtUsed = new Map();
  for (const a of previous) for (const m of a.materials || []) {
    const billed = m.allocations?.billed ?? (m.source === 'billed' ? m.coveredQuantity ?? m.quantityConsumed : 0);
    const brought = m.allocations?.patient_brought ?? (m.source === 'patient_brought' ? m.coveredQuantity ?? m.quantityConsumed : 0);
    billedUsed.set(id(m.product), (billedUsed.get(id(m.product)) || 0) + Number(billed));
    broughtUsed.set(id(m.product), (broughtUsed.get(id(m.product)) || 0) + Number(brought));
  }
  // `cubre`: el producto cuyo saldo (pagado, del paciente) cubre este consumo. Con una ampolla
  // CAMBIADA es la recetada: lo que el paciente pagó de ella paga la que se puso en su lugar.
  function add(product, quantity, extra, cubre = product) {
    const unit = unidadGuardable(cubre);
    const linked = (line?.linkedItems || []).filter((l) => id(l.product) === id(cubre));
    const billed = body.legacySale ? Math.min(quantity, Math.max(0, linked.reduce((n, l) => n + Number(l.stockMoved || 0), 0)
      - (billedUsed.get(id(cubre)) || 0))) : 0;
    const brought = line?.applicationPolicy?.mode === 'application' ? Math.min(quantity - billed,
      Math.max(0, linked.filter((l) => l.source === 'trajo').reduce((n, l) => n + Number(l.quantity), 0) - (broughtUsed.get(id(cubre)) || 0))) : 0;
    const pending = Math.min(quantity - billed - brought, (remaining.get(id(unit.product)) || 0) / unit.factor);
    const source = billed > 0 ? 'billed' : brought > 0 ? 'patient_brought' : pending > 0 ? 'patient_pending' : 'clinic';
    remaining.set(id(unit.product), (remaining.get(id(unit.product)) || 0) - pending * unit.factor);
    billedUsed.set(id(cubre), (billedUsed.get(id(cubre)) || 0) + billed);
    broughtUsed.set(id(cubre), (broughtUsed.get(id(cubre)) || 0) + brought);
    body.materials.push({ product: product._id, quantityConsumed: quantity, source, coveredQuantity: billed + brought + pending,
      allocations: { billed, patient_brought: brought, patient_pending: pending },
      ...(id(cubre) !== id(product) ? { coveredBy: cubre._id } : {}), ...extra });
  }
  const components = dose.components.length ? dose.components : policy.suggestedComponents.map((m) => {
    const p = products.find((product) => id(product) === id(m.product));
    return { code: p?.code, name: p?.name || 'Componente habitual', quantityApplied: m.quantity };
  });
  components.forEach((c, index) => {
    if (!(c.quantityApplied > 0)) return;
    const matches = products.filter((p) => c.code && p.code === c.code);
    const recetado = matches.find((p) => id(p.clinic) === id(service.clinic)) || (matches.length === 1 ? matches[0] : null);
    // Cambiada por otra: sale la que se puso; lo pagado de la recetada la cubre.
    const puesto = c.substitute?.product ? products.find((p) => id(p) === id(c.substitute.product)) : null;
    if (c.substitute?.product && !puesto) fail(`La ampolla que reemplaza a «${c.name}» ya no está disponible en el inventario.`);
    const product = puesto || recetado;
    if (!product) {
      // Procedimientos u otros componentes sin equivalencia física conservan
      // el registro clínico. No adivinar productos ni emitir salidas ficticias.
      body.unlinkedComponents.push({ index, code: c.code || '', name: c.name,
        quantityApplied: c.quantityApplied });
      return;
    }
    add(product, product.supplyProfile?.wholeUnits !== false ? Math.ceil(c.quantityApplied) : c.quantityApplied,
      { kind: 'component', index, quantityApplied: c.quantityApplied }, puesto && recetado ? recetado : product);
  });
  const groups = new Set();
  for (const rule of policy.materials) {
    if (rule.requirement === 'optional' || (rule.when === 'infusion' && dose.via === 'directa') || (rule.when === 'direct' && dose.via !== 'directa')) continue;
    if (rule.requirement === 'alternative') {
      const alternatives = policy.materials.filter((m) => m.requirement === 'alternative' && m.group === rule.group
        && (m.when !== 'infusion' || dose.via !== 'directa') && (m.when !== 'direct' || dose.via === 'directa'));
      if (alternatives.length !== 1) fail(`Administración debe configurar el material habitual de ${rule.group}.`);
      if (groups.has(rule.group)) continue; groups.add(rule.group);
    }
    const product = products.find((p) => id(p) === id(rule.product));
    if (!product) fail('Administración debe revisar los materiales configurados para esta aplicación.');
    add(product, rule.quantity, { kind: 'material' });
  }
  if (dose.via !== 'directa' && (policy.requireBase || policy.baseProducts.length)) {
    const bases = products.filter((p) => policy.baseProducts.includes(id(p))
      && Number(p.supplyProfile?.contentsPerUnit) === Number(dose.baseVolumeMl));
    // Temporalmente el cloruro no bloquea la aplicación: si no hay una
    // presentación inequívoca, no inventar una salida de otra presentación.
    if (Number(dose.baseVolumeMl) > 0 && bases.length === 1) add(bases[0], 1, { kind: 'base' });
  }
  return body;
};
