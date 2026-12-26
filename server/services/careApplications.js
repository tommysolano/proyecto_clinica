const Product = require('../models/Product');
const Prepaid = require('../models/PrepaidService');
const Sale = require('../models/Sale');
const CareApplication = require('../models/CareApplication');
const ClinicalRecord = require('../models/ClinicalRecord');
const { snapshot } = require('../utils/applicationConfig');
const { sucursalesDelSaldo } = require('../utils/saldoAFavor');
const { runInTransaction, createEntry, reverseEntry } = require('../utils/accounting');
const { clasificarUsos } = require('../utils/sesionesPrepagadas');
const items = require('../utils/itemsDelPaciente');
const { isValidObjectId } = require('mongoose');
const id = (v) => String(v?._id || v || '');
const fail = (message, status = 400) => { throw Object.assign(new Error(message), { status }); };

async function context(req, session = null) {
  if ([req.params.patientId, req.params.followUpId, req.params.itemId].some((v) => !isValidObjectId(v))) fail('La referencia de la ficha o receta no es válida.');
  const clinics = await sucursalesDelSaldo(req.clinicId);
  // La ficha es única y compartida entre empresas: se busca solo por paciente. `clinics`
  // (las sucursales de la empresa activa) sigue acotando inventario, ventas y sesiones.
  const record = await ClinicalRecord.findOne({ patient: req.params.patientId }).session(session);
  if (!record) fail('Ficha no encontrada en esta empresa.', 404);
  const followUp = record.followUps.id(req.params.followUpId);
  const item = followUp?.recetaItems?.id(req.params.itemId);
  if (!item?.isSerum) fail('La aplicación no corresponde a un suero de esta ficha.', 404);
  return { clinics, record, followUp, item };
}

async function options(req) {
  const ctx = await context(req);
  const [products, packages, sales, holdings, warehouses, appointments] = await Promise.all([
    Product.find({ clinic: { $in: ctx.clinics } })
      .select('code name active disabled category unlimited isComposite composition packageSessions supplyProfile applicationConfig includedComponents linkedItems serviceItems inventoryCategory stock').lean(),
    Prepaid.find({ clinic: { $in: ctx.clinics }, patient: req.params.patientId, status: 'activo' }).lean(),
    Sale.find({ clinic: { $in: ctx.clinics }, $or: [{ patient: req.params.patientId }, { 'items.patient': req.params.patientId }], status: { $ne: 'anulada' } })
      .select('patient saleNumber items.patient items.appointment items.product items.productName items.quantity items.applicationPolicy items.linkedItems').sort({ createdAt: -1 }).limit(100).lean(),
    require('../models/PatientItem').find({ clinic: { $in: ctx.clinics }, patient: req.params.patientId,
      status: 'activo', remaining: { $gt: 0 } }).select('product mode remaining').lean(),
    require('../models/Warehouse').find({ clinic: { $in: ctx.clinics }, active: { $ne: false } }).select('name code').lean(),
    require('../models/Appointment').find({ clinic: { $in: ctx.clinics }, patient: req.params.patientId,
      status: { $in: ['pendiente', 'confirmada', 'asistida', 'completada'] } })
      .select('date startTime status isCanje isCortesia applicationWarehouse applicationWarehouseName autoSerumFollowUp turns.serumFollowUp turns.extraSerums.serumFollowUp')
      .populate('applicationWarehouse', 'name code active').sort({ date: -1 }).limit(50).lean(),
  ]);
  const classes = await clasificarUsos(packages);
  const services = products.filter((p) => p.applicationConfig?.mode === 'application' && p.active !== false && !p.disabled).map((p) => ({
    _id: p._id, name: p.name, policy: snapshot(p),
  }));
  const prepaid = packages.map((p) => ({
    _id: p._id, product: p.product, name: p.productName, saleNumber: p.saleNumber,
    remaining: Math.max(0, p.quantity - classes.get(id(p)).usadas.length),
    legacySale: p.applicationPolicy?.mode !== 'application' ? p.sale : null,
    policy: p.applicationPolicy?.mode === 'application' ? p.applicationPolicy : snapshot(products.find((s) => id(s) === id(p.product))),
    recordOnly: p.applicationPolicy?.mode !== 'application' && !services.some((s) => id(s) === id(p.product)),
  })).filter((p) => p.remaining > 0 || p.legacySale);
  const legacySales = sales.flatMap((s) => (s.items || []).map((line, index) => ({
    sale: s._id, line: index, saleNumber: s.saleNumber, service: line.product, name: line.productName,
    beneficiary: require('./saleAppointmentLinks').patientOf(s, line), policy: line.applicationPolicy, materials: (line.linkedItems || []).filter((l) => Number(l.stockMoved) > 0)
      .map((l) => ({ product: l.product, name: l.productName, quantity: l.stockMoved })),
  })).filter((line) => line.beneficiary === id(req.params.patientId) && line.policy?.mode !== 'application' && products.some((s) => id(s) === id(line.service) && s.category === 'servicio' && !s.packageSessions?.length))
    .map((line) => ({ ...line, recordOnly: !services.some((s) => id(s) === id(line.service)),
      applicationPolicy: services.find((s) => id(s) === id(line.service))?.policy || snapshot(products.find((s) => id(s) === id(line.service))) })));
  const lots = await require('../models/InventoryLayer').find({ warehouse: { $in: warehouses.map((w) => w._id) },
    qtyRemaining: { $gt: 0 }, lot: { $ne: '' } }).select('product warehouse lot expiryDate qtyRemaining').lean();
  return { services, prepaid, legacySales, warehouses, holdings, appointments: appointments.map((a) => ({ ...a,
    matchesRecipe: [a.autoSerumFollowUp, ...(a.turns || []).flatMap((t) => [t.serumFollowUp, ...(t.extraSerums || []).map((s) => s.serumFollowUp)])].some((f) => id(f) === id(ctx.followUp)),
    turns: undefined,
  })), lots,
    products: products.filter((p) => p.category === 'insumo' && !p.unlimited).map((p) => ({
      _id: p._id, code: p.code, name: p.name, stock: p.stock, supplyProfile: p.supplyProfile,
      inventoryCategory: p.inventoryCategory,
      isComposite: p.isComposite, holdingProduct: items.unidadGuardable(p).product, holdingFactor: items.unidadGuardable(p).factor,
    })) };
}

async function costEntry(req, app, costRows, session) {
  const lines = [];
  const Chart = require('../models/ChartOfAccount');
  for (const { product, cost } of costRows) {
    if (!(cost > 0)) continue;
    const category = await require('../models/InventoryCategory').findById(product.inventoryCategory).session(session);
    const expense = category && await Chart.findById(category.expenseAccount).session(session);
    const asset = category && await Chart.findById(category.assetAccount).session(session);
    if (!expense || !asset) fail(`Configura las cuentas de costo e inventario de ${product.name}.`);
    const copy = require('../utils/accountMap').copiarAlPlan;
    lines.push({ account: (await copy(expense, app.clinic, session))._id, debit: cost, credit: 0, description: `Aplicación: ${product.name}` });
    lines.push({ account: (await copy(asset, app.clinic, session))._id, debit: 0, credit: cost, description: `Consumo: ${product.name}` });
  }
  if (!lines.length) return null;
  const warehouse = await require('../models/Warehouse').findById(app.warehouse).select('costCenter').session(session);
  return createEntry({ clinicId: app.clinic, date: new Date(), description: `Materiales utilizados en ${app.serviceName}`,
    source: 'AJUSTE', sourceModel: 'CareApplication', sourceRef: app._id, sourceAction: 'CONSUME',
    lines, costCenter: warehouse?.costCenter || null, userId: req.user._id, session });
}

// Una venta de un servicio que conserva el comportamiento anterior ya contabilizó
// sus materiales al cobrar. Registrar la aplicación no debe emitir otra salida.
async function confirmLegacy(req, dose, ctx, prepaid, service, session) {
  const { record, followUp, item, clinics } = ctx;
  if (!req.body.legacySale || !String(req.body.legacyReason || '').trim()) fail('Selecciona la venta anterior y explica la revisión de sus consumos.');
  const sale = await Sale.findOne({ _id: req.body.legacySale, clinic: { $in: clinics }, status: { $ne: 'anulada' },
    ...(prepaid ? {} : { $or: [{ patient: record.patient }, { 'items.patient': record.patient }] }) }).session(session);
  const index = req.body.legacyLine == null && prepaid ? sale?.items.findIndex((l) => id(l.product) === id(service) || id(l.product) === id(prepaid.program)) : Number(req.body.legacyLine);
  const line = sale?.items[index];
  if (!line || (!prepaid && require('./saleAppointmentLinks').patientOf(sale, line) !== id(record.patient)) || line.applicationPolicy?.mode === 'application' || prepaid?.applicationPolicy?.mode === 'application'
    || (prepaid && id(prepaid.sale) !== id(sale)) || (id(line.product) !== id(service) && !(prepaid && id(line.product) === id(prepaid.program)))) fail('Este registro anterior no corresponde a una venta del servicio con consumo al cobrar.');
  if (!prepaid && await Prepaid.exists({ sale: sale._id, product: service._id, status: 'activo' }).session(session)) fail('Selecciona el saldo de sesiones de esta venta.');
  const count = await CareApplication.countDocuments({ legacySale: sale._id, legacyLine: index, status: 'confirmed' }).session(session);
  if (!prepaid && count >= line.quantity) fail('Las aplicaciones de esta venta ya se registraron.', 409);
  const appointment = req.body.appointment || null;
  if (appointment && !await require('../models/Appointment').exists({ _id: appointment, patient: record.patient, clinic: { $in: clinics } }).session(session)) fail('La cita no corresponde al paciente.');
  const app = new CareApplication({ clinic: req.clinicId, patient: record.patient, record: record._id, followUp: followUp._id, item: item._id,
    service: service._id, serviceName: service.name, policy: line.applicationPolicy || { mode: 'sale' },
    sale: sale._id, legacySale: sale._id, legacyLine: index, legacyReview: String(req.body.legacyReason).trim(),
    prepaid: prepaid?._id || null, appointment, operationId: req.body.operationId, by: req.user._id, byName: dose.byName,
    note: dose.note, dose: { via: dose.via, baseVolumeMl: dose.baseVolumeMl, components: dose.components },
    warnings: ['Registro de una venta con consumo al cobrar: no se emitió una nueva salida de inventario.'] });
  if (req.body.wasteOnly) fail('Para registrar materiales desperdiciados usa un servicio configurado por aplicación o un ajuste de merma.');
  if (prepaid) {
    const c = (await clasificarUsos([prepaid], session)).get(id(prepaid));
    const counted = appointment && c.usadas.some((u) => !u.application && id(u.appointment) === id(appointment));
    const reserved = c.apartadas.filter((u) => id(u.appointment) !== id(appointment)).length;
    if (prepaid.quantity - c.usadas.length - reserved < 1 && !counted) fail('La sesión ya se utilizó o está asignada a otra cita.', 409);
    prepaid.applicationUses.push({ application: app._id, appointment, at: new Date(), by: req.user._id });
    prepaid.rev += 1; await prepaid.save({ session });
  }
  await Sale.updateOne({ _id: sale._id }, { $inc: { applicationRevision: 1 } }, { session });
  await app.save({ session }); dose.careApplication = app._id; dose.operationId = req.body.operationId;
  dose.stockMoves = []; item.administrations.push(dose); record.updatedBy = req.user._id; await record.save({ session });
  return app;
}

async function confirm(req, requestedDose, { automatic = false, session: existingSession = null, previousPrepaid = null } = {}) {
  if (automatic && !req.body.operationId) req = { ...req, body: { ...req.body, operationId: require('crypto').randomUUID() } };
  if (!req.body.operationId || String(req.body.operationId).length > 100) fail('Falta el identificador de esta aplicación. Actualiza la pantalla.');
  if (['prepaid', 'applicationService', 'legacySale', 'appointment', 'warehouse'].some((key) => req.body[key] && !isValidObjectId(req.body[key]))) fail('Revisa el servicio, la sesión, la cita y la bodega seleccionados.');
  const originalRequest = req;
  return runInTransaction(async (session) => {
    let req = { ...originalRequest, body: { ...originalRequest.body } };
    const dose = { ...requestedDose, components: (requestedDose.components || []).map((c) => ({ ...c })), stockMoves: [] };
    const ctx = await context(req, session);
    const { clinics, record, followUp, item } = ctx;
    const existing = await CareApplication.findOne({ record: record._id, item: item._id, operationId: req.body.operationId }).session(session);
    if (existing) return existing;
    if (automatic) {
      const resolved = await require('./automaticCareApplication')(req, ctx, dose, session, { prepaid: previousPrepaid });
      if (!resolved) return null;
      req = { ...req, body: { ...req.body, ...resolved } };
    }
    if ((item.serumComponents || []).length !== dose.components.length || item.serumComponents.some((c, i) =>
      c.code !== dose.components[i]?.code || Number(c.quantity) !== Number(dose.components[i]?.quantityPrescribed))) fail('La composición recetada cambió. Actualiza la ficha antes de confirmar la aplicación.', 409);
    if ((item.administrations || []).length >= Number(item.quantity)) fail('Ya se aplicaron todas las dosis recetadas.', 409);
    const prepaid = req.body.prepaid ? await Prepaid.findOne({ _id: req.body.prepaid, patient: record.patient,
      clinic: { $in: clinics }, status: 'activo' }).session(session) : null;
    if (req.body.prepaid && !prepaid) fail('La sesión no pertenece al paciente o ya no está disponible.', 409);
    const service = await Product.findOne({ _id: prepaid?.product || req.body.applicationService,
      clinic: { $in: clinics } }).session(session);
    if (!service) fail('Selecciona el servicio de esta aplicación.');
    if (service.category !== 'servicio') fail('Selecciona el servicio individual de la aplicación; sus insumos se confirman por separado.');
    if (req.body.recordOnly) {
      if (service.applicationConfig?.mode === 'application' || prepaid?.applicationPolicy?.mode === 'application') fail('Este servicio requiere confirmar sus materiales por aplicación.');
      return confirmLegacy(req, dose, ctx, prepaid, service, session);
    }
    if (!prepaid && !req.body.legacySale && (service.active === false || service.disabled)) fail('Este servicio ya no está disponible para nuevas atenciones sin compra previa.');
    const policy = prepaid?.applicationPolicy?.mode === 'application' ? prepaid.applicationPolicy : snapshot(service);
    if (prepaid && prepaid.applicationPolicy?.mode !== 'application' && !req.body.legacySale) fail('Esta sesión es anterior al nuevo control. Selecciona su venta y explica la revisión histórica.');
    if (policy.mode !== 'application') fail('Este servicio no está configurado para consumir materiales al aplicar.');
    let appointment = null; let noChargeAuthorization = null;
    if (req.body.appointment) {
      appointment = await require('../models/Appointment').findOne({ _id: req.body.appointment, patient: record.patient, clinic: { $in: clinics } }).session(session);
      if (!appointment) fail('La cita no corresponde al paciente.');
      if (policy.requireAssignedWarehouse) {
        const associated = await require('../models/Appointment').find({ patient: record.patient, clinic: { $in: clinics },
          status: { $in: ['pendiente', 'confirmada', 'asistida', 'completada'] },
          $or: [{ autoSerumFollowUp: followUp._id }, { 'turns.serumFollowUp': followUp._id }, { 'turns.extraSerums.serumFollowUp': followUp._id }],
        }).select('_id').session(session).lean();
        if (associated.length && !associated.some((a) => id(a) === id(appointment))) fail('Selecciona la atención a la que caja asignó esta receta.');
      }
      // Serializa la aplicación con la cancelación o reasignación de la bodega.
      await require('../models/Appointment').updateOne({ _id: appointment._id }, { $inc: { applicationRevision: 1 } }, { session });
      const refs = [appointment.serviceItem, ...(appointment.additionalServices || []).map((s) => s.serviceItem)].filter(Boolean);
      const matches = await require('../models/AppointmentServiceItem').find({ _id: { $in: refs }, product: service._id, clinic: { $in: clinics } }).select('_id').session(session);
      const exempt = matches.find((m) => appointment.isCortesia || appointment.isCanje || appointment.noChargeServices.some((s) => id(s.serviceItem) === id(m)));
      if (exempt) noChargeAuthorization = { appointment: appointment._id, serviceItem: exempt._id,
        kind: appointment.isCanje ? 'canje' : appointment.isCortesia ? 'cortesia' : appointment.noChargeServices.find((s) => id(s.serviceItem) === id(exempt)).kind };
    }
    if (noChargeAuthorization && prepaid) fail('Esta cita autoriza el servicio sin cobro. Selecciona el servicio sin usar una sesión prepagada.');
    if (!prepaid && !req.body.legacySale && !noChargeAuthorization && !policy.allowUnpaid) fail('Selecciona una sesión prepagada o una cita que autorice este servicio sin cobro.');
    if (policy.requireAssignedWarehouse && !appointment) fail('Selecciona la atención asignada por caja para utilizar su bodega.');
    if (policy.requireAssignedWarehouse && !appointment.applicationWarehouse) fail('Esta atención no tiene una bodega de caja asignada. Pide a caja que vuelva a asignar la atención.');
    if (policy.requireAssignedWarehouse && (!appointment.applicationWarehouseAssignedBy || !(appointment.turns || []).some((t) =>
      t.kind === 'enfermeria' && id(t.assignedBy) === id(appointment.applicationWarehouseAssignedBy)))) {
      fail('La bodega de esta atención no corresponde a quien asignó enfermería. Pide a caja que vuelva a asignar la atención desde su punto de emisión.');
    }
    if (appointment && ['cancelada', 'no_asistio'].includes(appointment.status)) fail('La cita ya no está disponible para una aplicación.');
    // Con una atención asignada manda la bodega guardada por el servidor, incluso
    // si el cliente intenta enviar otra o la compra fue realizada en otra sede.
    const warehouseId = appointment?.applicationWarehouse || req.body.warehouse || policy.defaultWarehouse;
    if (!isValidObjectId(warehouseId)) fail('Selecciona una bodega activa de la empresa.');
    const warehouse = await require('../models/Warehouse').findOne({ _id: warehouseId,
      clinic: { $in: clinics }, active: { $ne: false } }).session(session);
    if (!warehouse) fail('Selecciona una bodega activa de la empresa.');
    const app = new CareApplication({ clinic: warehouse.clinic, patient: record.patient, record: record._id,
      followUp: followUp._id, item: item._id, operationId: req.body.operationId,
      service: service._id, serviceName: service.name, policy, warehouse: warehouse._id,
      prepaid: prepaid?._id || null, sale: prepaid?.sale || null, appointment: req.body.appointment || null,
      serviceNoCharge: !!noChargeAuthorization, noChargeAuthorization,
      by: req.user._id, byName: req.user.name || dose.byName, note: req.body.note || '',
      status: req.body.wasteOnly ? 'waste' : 'confirmed' });
    let legacy;
    if (req.body.legacySale) {
      if (!String(req.body.legacyReason || '').trim()) fail('Explica la revisión de la venta y de los materiales históricos antes de confirmar.');
      legacy = await Sale.findOne({ _id: req.body.legacySale, ...(prepaid ? {} : { $or: [{ patient: record.patient }, { 'items.patient': record.patient }] }), clinic: { $in: clinics }, status: { $ne: 'anulada' } }).session(session);
      const index = req.body.legacyLine == null && prepaid ? legacy?.items.findIndex((l) => id(l.product) === id(service) || id(l.product) === id(prepaid.program)) : Number(req.body.legacyLine);
      const line = legacy?.items[index];
      if (!line || (!prepaid && require('./saleAppointmentLinks').patientOf(legacy, line) !== id(record.patient)) || (id(line.product) !== id(service) && !(prepaid && id(prepaid.sale) === id(legacy) && id(line.product) === id(prepaid.program))) || line.applicationPolicy?.mode === 'application'
        || (prepaid && id(prepaid.sale) !== id(legacy))) fail('La venta histórica no corresponde a este servicio.');
      const used = await CareApplication.countDocuments({ legacySale: legacy._id, legacyLine: index, status: 'confirmed' }).session(session);
      if (!prepaid && used >= line.quantity) fail('Todas las sesiones de esta venta histórica ya fueron registradas.', 409);
      if (!prepaid && await Prepaid.exists({ sale: legacy._id, product: service._id, status: 'activo' }).session(session)) fail('Selecciona el saldo de sesiones de esta venta, para conservar su disponibilidad.');
      await Sale.updateOne({ _id: legacy._id }, { $inc: { applicationRevision: 1 } }, { session });
      app.legacySale = legacy._id; app.legacyLine = index; app.sale = legacy._id;
      app.legacyReview = String(req.body.legacyReason).trim();
    }
    const requests = Array.isArray(req.body.materials) ? req.body.materials : [];
    if (requests.length > 100) fail('La aplicación tiene demasiados materiales.');
    if (requests.some((r) => !r || !isValidObjectId(r.product))) fail('Vincula cada material con un producto válido del inventario.');
    const docs = await Product.find({ _id: { $in: [...requests.map((r) => r.product), ...requests.filter((r) => automatic && r.coveredBy).map((r) => r.coveredBy), ...(policy.suggestedComponents || []).map((m) => m.product)] }, clinic: { $in: clinics },
      category: 'insumo', unlimited: { $ne: true } }).session(session);
    const productMap = new Map(docs.map((p) => [id(p), p]));
    if (!dose.components.length && policy.suggestedComponents?.length) {
      dose.components = policy.suggestedComponents.map((m, index) => {
        const product = productMap.get(id(m.product));
        if (!product) fail('Un componente habitual ya no existe. Revisa la configuración del servicio.');
        const r = requests.find((row) => row.kind === 'component' && Number(row.index) === index);
        const applied = Number(r?.quantityApplied ?? m.quantity);
        if (!Number.isFinite(applied) || applied < 0 || applied > m.quantity) fail('La cantidad aplicada debe estar dentro de la composición habitual del servicio.');
        if (applied < m.quantity && !String(r?.reason || '').trim()) fail(`Explica la omisión de ${product.name}.`);
        return { code: product.code, name: product.name, quantityPrescribed: m.quantity, quantityApplied: applied,
          omitReason: r?.reason || '', via: dose.via === 'directa' ? 'directa' : 'suero' };
      });
    }
    const componentRows = new Map();
    for (const r of requests) if (r.kind === 'component') {
      if (componentRows.has(Number(r.index))) fail('Una línea de receta aparece dos veces.');
      componentRows.set(Number(r.index), r);
    }
    const unlinkedComponents = new Set(automatic ? (req.body.unlinkedComponents || []).map((c) => Number(c.index)) : []);
    for (const [index, c] of dose.components.entries()) {
      if (!(c.quantityApplied > 0) || req.body.wasteOnly) continue;
      const r = componentRows.get(index); const product = r && productMap.get(id(r.product));
      if (!r && unlinkedComponents.has(index)) {
        Object.assign(c, { product: null, quantityConsumed: 0, source: 'unlinked' });
        app.warnings.push(`Se registró «${c.name}» en el seguimiento sin movimiento de inventario, al no tener un insumo físico identificado.`);
        continue;
      }
      if (!product) fail(`Vincula «${c.name}» con un producto del inventario. No se omitirá su consumo silenciosamente.`);
      // Cambio hecho por enfermería en «Administrar» (validado en serumSubstitutes): vale tal cual.
      const cambioValidado = c.substitute?.product && id(c.substitute.product) === id(product);
      if (c.code && c.code !== product.code && !cambioValidado && !(policy.allowSubstitution && String(r.reason || '').trim())) fail(`La sustitución de «${c.name}» requiere autorización en la configuración y un motivo.`);
    }
    let componentTotal = 0;
    const groups = new Map(); const costRows = []; const distinct = new Set();
    for (const r of requests) {
      const product = productMap.get(id(r.product)); if (!product) fail('Un material no pertenece al inventario de esta empresa.');
      if (!['component', 'material', 'base'].includes(r.kind)) fail('Clasifica cada material de la aplicación.');
      if (r.kind !== 'component') {
        const key = r.kind === 'base' ? 'base' : `${r.kind}:${id(product)}`;
        if (distinct.has(key)) fail('Un material o solución base aparece dos veces.');
        distinct.add(key);
      }
      const used = Number(r.quantityConsumed);
      if (!Number.isFinite(used) || used < 0 || (product.supplyProfile?.wholeUnits !== false && !Number.isSafeInteger(used))) fail(`Indica los envases o unidades consumidos de ${product.name}.`);
      if (Math.abs(used - Math.round(used * 10000) / 10000) > 0.00000001) fail('Las cantidades de inventario admiten hasta cuatro decimales.');
      const source = r.source || 'clinic';
      if (!['clinic', 'patient_pending', 'patient_brought', 'billed'].includes(source)) fail('Procedencia de material inválida.');
      const covered = source === 'clinic' ? 0 : Number(r.coveredQuantity ?? used);
      // Solo el resolvedor del servidor puede combinar procedencias en una línea.
      const allocations = automatic ? r.allocations : null;
      const billedQuantity = allocations ? allocations.billed : source === 'billed' ? covered : 0;
      const broughtQuantity = allocations ? allocations.patient_brought : source === 'patient_brought' ? covered : 0;
      const pendingQuantity = allocations ? allocations.patient_pending : source === 'patient_pending' ? covered : 0;
      if (!Number.isFinite(covered) || covered < 0 || covered > used || (!product.isComposite && product.supplyProfile?.wholeUnits !== false && !Number.isSafeInteger(covered))
        || Math.abs(covered - Math.round(covered * 10000) / 10000) > 0.00000001) fail('Revisa la cantidad del paciente o ya descontada: debe estar dentro del consumo confirmado.');
      const rule = policy.materials.find((m) => id(m.product) === id(product));
      if (r.kind === 'material' && !rule) fail(`«${product.name}» no está configurado como material de este servicio.`);
      if (r.kind === 'material' && ((rule.when === 'infusion' && dose.via === 'directa') || (rule.when === 'direct' && dose.via !== 'directa'))) fail('Un material no corresponde a esta vía de aplicación.');
      if (!used) { if (!req.body.wasteOnly && rule?.requirement === 'required' && !String(r.reason || '').trim()) fail(`Indica por qué no se utilizó ${product.name}.`); continue; }
      if (r.kind === 'base') {
        if (dose.via === 'directa' || !policy.baseProducts.includes(id(product))) fail('Selecciona una solución base permitida para esta aplicación.');
        if (!req.body.wasteOnly && product.supplyProfile?.contentUnit?.toLowerCase() === 'ml') {
          if (!(Number(dose.baseVolumeMl) > 0)) fail('Indica el volumen realmente administrado de la solución base.');
          if (Number(dose.baseVolumeMl) > used * Number(product.supplyProfile.contentsPerUnit)) fail('El volumen administrado supera el contenido de los envases consumidos.');
        }
      }
      let applied = req.body.wasteOnly ? 0 : used;
      let inclusionException = null;
      if (!req.body.wasteOnly && r.kind === 'base' && product.supplyProfile?.contentUnit?.toLowerCase() === 'ml') applied = Number(dose.baseVolumeMl) / Number(product.supplyProfile.contentsPerUnit);
      if (r.kind === 'component') {
        const c = dose.components[Number(r.index)];
        if (!c) fail('Un componente no corresponde a la receta.');
        applied = req.body.wasteOnly ? 0 : Number(c.quantityApplied);
        if (used < applied) fail(`El consumo de ${product.name} no puede ser menor que la cantidad aplicada.`);
        if (!applied && !String(r.reason || '').trim()) fail('Registra el motivo de los materiales preparados o desperdiciados.');
        const allowed = !policy.includedComponents.enabled || policy.includedComponents.categories.includes(id(product.inventoryCategory));
        const before = componentTotal;
        const included = used - covered;
        if (allowed) componentTotal += included;
        if (included > 0 && (!allowed || (policy.includedComponents.enabled && componentTotal > policy.includedComponents.maxQuantity))) {
          const extra = allowed ? Math.min(included, Math.max(0, componentTotal - Math.max(before, policy.includedComponents.maxQuantity))) : included;
          // Lo incluido en el precio no limita la receta asignada a enfermería.
          // Se conserva la diferencia para revisión de caja, sin inventar un
          // cobro cuando el servicio no tiene configurados adicionales.
          if (!automatic && policy.extraPolicy !== 'pending_charge') fail('La composición supera lo incluido en este servicio.');
          if (automatic) inclusionException = { quantity: extra,
            reason: allowed ? 'supera_cantidad_incluida' : 'categoria_no_incluida' };
          if (policy.extraPolicy === 'pending_charge') app.pendingCharges.push({ product: product._id, productName: product.name,
            quantity: extra, reason: r.reason || 'Componente adicional' });
        }
      }
      if (rule?.requirement === 'alternative') groups.set(rule.group, (groups.get(rule.group) || 0) + 1);
      if (rule && used !== Number(rule.quantity) && !String(r.reason || '').trim()) fail(`Explica la variación de cantidad de ${product.name}.`);
      let holdings = []; let movement = null; let cost = 0; const trace = []; const inventoryParts = [];
      for (const [mode, quantity] of [['en_clinica', pendingQuantity], ['llevado', broughtQuantity]]) {
        if (!(quantity > 0)) continue;
        // Ampolla cambiada: lo que se gasta es el saldo pagado de la RECETADA (`coveredBy`).
        const cubre = (automatic && r.coveredBy && productMap.get(id(r.coveredBy))) || product;
        const holdingUnit = items.unidadGuardable(cubre);
        const result = await items.consumir({ patient: record.patient, product: holdingUnit.product, productName: cubre.name,
          quantity: quantity * holdingUnit.factor, mode, clinics,
          strict: mode === 'en_clinica', clinic: req.clinicId, application: app._id,
          userId: req.user._id, userName: app.byName, detail: `Utilizado en ${service.name}`, session });
        holdings.push(...result.usados);
      }
      if (billedQuantity > 0) {
        if (!legacy) fail('Selecciona la venta histórica que ya descontó este material.');
        const line = legacy.items[app.legacyLine];
        const purchased = line.linkedItems.filter((l) => id(l.product) === id(product)).reduce((n, l) => n + Number(l.stockMoved || 0), 0);
        const previous = await CareApplication.find({ legacySale: legacy._id, legacyLine: app.legacyLine,
          $or: [{ status: { $ne: 'voided' } }, { 'correction.returnUnused': { $ne: true } }] }).session(session).lean();
        const billedUnits = (m) => m.allocations?.billed ?? (m.source === 'billed' ? m.coveredQuantity ?? m.quantityConsumed : 0);
        const spent = previous.flatMap((a) => a.materials).filter((m) => id(m.product) === id(product)).reduce((n, m) => n + billedUnits(m), 0)
          + app.materials.filter((m) => id(m.product) === id(product)).reduce((n, m) => n + billedUnits(m), 0);
        if (spent + billedQuantity > purchased + 0.00001) fail('La venta histórica no respalda esa cantidad ya descontada.');
      }
      const clinicQuantity = used - billedQuantity - broughtQuantity;
      if (clinicQuantity > 0) {
        const composition = require('../utils/composicion');
        if (product.isComposite && !composition.tieneComposicion(product)) fail('Este compuesto no tiene composición física fija. Selecciona sus materiales reales o configura su composición.');
        const parts = await items.salidasAlAplicar(product, clinicQuantity, session, { includeLinked: false });
        if (!parts.length || (composition.tieneComposicion(product) && parts.length !== composition.lineasDe(product).length)
          || parts.some((p) => !clinics.some((c) => id(c) === id(p.product.clinic)))) fail('Revisa los componentes físicos de este producto: faltan insumos de la empresa.');
        for (const part of parts) {
          if (r.lot && !await require('../models/InventoryLayer').exists({ product: part.product._id, warehouse: warehouse._id,
            lot: r.lot, qtyRemaining: { $gt: 0 } }).session(session)) fail('El lote seleccionado no tiene existencias en esta bodega.');
          const quantity = part.product.supplyProfile?.kind && part.product.supplyProfile.wholeUnits ? Math.ceil(part.quantity) : part.quantity;
          const out = await items.salidaDeInventario({ clinicId: warehouse.clinic, product: part.product, warehouse: warehouse._id,
          quantity, lot: r.lot || undefined, costCenter: warehouse.costCenter, sourceModel: 'CareApplication', sourceRef: app._id,
          reason: `${req.body.wasteOnly ? 'Preparación / merma' : 'Aplicación'} de ${service.name}`, userId: req.user._id, session });
          if (out.aviso) app.warnings.push(out.aviso);
          inventoryParts.push({ product: part.product._id, productName: part.product.name, quantityConsumed: quantity,
            quantityRequired: part.quantity, waste: quantity - part.quantity, cost: out.cost, movement: out.movement });
          cost += out.cost;
          trace.push(...out.trace.map((t) => ({ ...t, product: part.product._id, productName: part.product.name })));
          costRows.push({ product: part.product, cost: out.cost });
        }
        if (inventoryParts.length === 1) movement = inventoryParts[0].movement;
        const todayEC = new Intl.DateTimeFormat('sv-SE', { timeZone: 'America/Guayaquil' }).format(new Date());
        if (trace.some((t) => t.expiryDate && new Date(t.expiryDate).toISOString().slice(0, 10) < todayEC)) {
          if (policy.expiryPolicy === 'block') fail(`El consumo de ${product.name} incluye un lote vencido. Revisa el lote utilizado.`);
          app.warnings.push(`Se registró consumo real de un lote vencido de ${product.name}. Requiere revisión.`);
        }
      }
      app.materials.push({ product: product._id, productCode: product.code, productName: product.name,
        ...(inclusionException ? { inclusionException } : {}),
        profile: product.supplyProfile, quantityApplied: applied, quantityConsumed: used, waste: Math.max(0, used - applied),
        source, coveredQuantity: covered, allocations: allocations || undefined, clinicQuantity, kind: r.kind, reason: r.reason || '', holdings, movement, cost, trace, inventoryParts });
      if (r.kind === 'component') Object.assign(dose.components[Number(r.index)], { product: product._id, quantityConsumed: used, source });
    }
    for (const rule of req.body.wasteOnly ? [] : policy.materials) {
      if ((rule.when === 'infusion' && dose.via === 'directa') || (rule.when === 'direct' && dose.via !== 'directa')) continue;
      if (rule.requirement === 'required' && !requests.some((r) => id(r.product) === id(rule.product) && r.kind === 'material')) fail('Falta confirmar un material obligatorio.');
      if (rule.requirement === 'alternative' && groups.get(rule.group) !== 1) fail(`Escoge una alternativa del grupo ${rule.group}.`);
    }
    const unresolvedBase = automatic && !req.body.wasteOnly && dose.via !== 'directa'
      && (policy.requireBase || policy.baseProducts.length > 0) && !app.materials.some((m) => m.kind === 'base');
    if (unresolvedBase) app.warnings.push('Aplicación registrada. El cloruro no se descontó porque no se identificó una presentación única para el volumen indicado.');
    if (!automatic && !req.body.wasteOnly && policy.requireBase && dose.via !== 'directa' && !app.materials.some((m) => m.kind === 'base')) fail('Selecciona el cloruro o solución base utilizado.');
    if (!app.materials.length && !unresolvedBase && !unlinkedComponents.size) fail('Registra los materiales utilizados o preparados.');
    if (req.body.wasteOnly && !String(req.body.note || '').trim()) fail('Registra el motivo de la preparación sin aplicación.');
    if (prepaid && !req.body.wasteOnly) {
      const c = (await clasificarUsos([prepaid], session)).get(id(prepaid));
      const alreadyCountedAppointment = app.appointment && c.usadas.some((u) => id(u.appointment) === id(app.appointment) && !u.application);
      if (prepaid.quantity - c.usadas.length < 1 && !alreadyCountedAppointment) fail('Esta sesión ya fue utilizada.', 409);
      const reservedElsewhere = c.apartadas.filter((u) => id(u.appointment) !== id(app.appointment));
      if (prepaid.quantity - c.usadas.length - reservedElsewhere.length < 1 && !alreadyCountedAppointment) fail('Las sesiones disponibles están asignadas a otras citas.', 409);
      prepaid.applicationUses.push({ application: app._id, appointment: app.appointment, at: new Date(), by: req.user._id });
      prepaid.rev += 1; await prepaid.save({ session });
    }
    app.dose = { via: dose.via, baseVolumeMl: req.body.wasteOnly ? null : dose.baseVolumeMl,
      ...(unresolvedBase ? { baseInventoryStatus: 'unresolved' } : {}),
      components: dose.components.map((c) => req.body.wasteOnly ? { ...c, quantityApplied: 0, omitReason: req.body.note } : c) };
    if (!req.body.wasteOnly) await require('../utils/applicationTreatment').complete(app, prepaid?.treatment || appointment?.treatmentRef, clinics, session);
    const journal = await costEntry(req, app, costRows, session); app.journalEntry = journal?._id || null;
    if (journal) await require('../models/InventoryMovement').updateMany({ _id: { $in: app.materials.flatMap((m) => m.inventoryParts.map((p) => p.movement)) } }, { $set: { journalEntry: journal._id } }, { session });
    await app.save({ session });
    if (!req.body.wasteOnly) {
      dose.careApplication = app._id; dose.operationId = req.body.operationId;
      dose.stockMoves = app.materials.flatMap((m) => m.inventoryParts.map((p) => ({ product: p.product, quantity: p.quantityConsumed })));
      item.administrations.push(dose);
    }
    record.updatedBy = req.user._id; await record.save({ session });
    return app;
  }, { session: existingSession });
}

async function correct(req, appId) {
  const reason = String(req.body.reason || '').trim(); if (!reason) fail('Escribe el motivo de la corrección.');
  if (req.body.returnUnused && !req.user?.isSuperAdmin && !['admin', 'administrador'].includes(req.role)) fail('Solo administración confirma la devolución física de materiales.', 403);
  return runInTransaction(async (session) => {
    const { clinics, record, item } = await context(req, session);
    const app = await CareApplication.findOne({ _id: appId, record: record._id, item: item._id, clinic: { $in: clinics } }).session(session);
    if (!app || app.status === 'voided') fail('Esta aplicación ya fue corregida.', 409);
    if (!req.user?.isSuperAdmin && !['admin', 'administrador'].includes(req.role) && id(app.by) !== id(req.user._id)) fail('Solo quien la registró o administración puede corregirla.', 403);
    if (req.body.returnUnused && (app.policy?.mode === 'sale' || app.materials.some((m) => m.source === 'billed'))) fail('La devolución de materiales descontados en una venta anterior requiere un ajuste de inventario sobre ese documento; esta corrección no puede devolverlos.', 409);
    return voidApplication({ req, app, record, item, reason, returnStock: req.body.returnUnused === true,
      movementReason: `Devolución física confirmada: ${reason}`, session });
  });
}

/** Anula una aplicación dentro de la transacción de quien llama: sesión, pendientes, tratamiento y (si se pide) inventario. */
async function voidApplication({ req, app, record, item, reason, returnStock, movementReason, session }) {
  if (app.sale && !app.legacySale && !app.prepaid) fail('Revisa primero el documento de cobro asociado.', 409);
  if (app.pendingCharges.some((p) => p.sale)) fail('Anula primero el cobro de los materiales adicionales antes de corregir esta aplicación.', 409);
  for (const row of app.materials) {
    for (const h of row.holdings || []) {
      const holding = await require('../models/PatientItem').findById(h.holding).session(session);
      if (!holding) fail('No se encontró el pendiente utilizado.', 409);
      holding.remaining += h.quantity;
      for (const use of holding.uses) if (id(use.application) === id(app)) use.voidedAt = new Date();
      await holding.save({ session });
    }
    for (const part of returnStock ? (row.inventoryParts?.length ? row.inventoryParts : row.movement ? [row] : []) : []) {
      const Movement = require('../models/InventoryMovement'); const out = await Movement.findById(part.movement).session(session);
      await require('../utils/kardex').reverseIssue({ consumption: out.layerConsumption.map((c) => ({ layerId: c.layer, qty: c.qty })) }, session);
      await Movement.create([{ clinic: out.clinic, product: out.product, warehouse: out.warehouse, type: 'entrada',
        quantity: out.quantity, totalCost: part.cost, unitCost: out.quantity ? part.cost / out.quantity : 0,
        movementDate: new Date(), reason: movementReason, sourceModel: 'CareApplication', sourceRef: app._id,
        createdBy: req.user._id }], { session });
    }
  }
  if (returnStock && app.journalEntry) {
    const reversal = await reverseEntry({ clinicId: app.clinic, entryId: app.journalEntry,
      userId: req.user._id, reason, date: new Date(), session });
    await require('../models/InventoryMovement').updateMany({ sourceModel: 'CareApplication', sourceRef: app._id, type: 'entrada' },
      { $set: { journalEntry: reversal._id } }, { session });
  }
  if (app.prepaid) {
    const p = await Prepaid.findById(app.prepaid).session(session);
    for (const use of p.applicationUses) if (id(use.application) === id(app)) use.voidedAt = new Date();
    p.markModified('applicationUses'); p.rev += 1; await p.save({ session });
  }
  item.administrations = item.administrations.filter((a) => id(a.careApplication) !== id(app));
  await require('../utils/applicationTreatment').undo(app, session);
  await record.save({ session });
  app.status = 'voided'; app.correction = { reason, returnUnused: returnStock, by: req.user._id,
    byName: req.user.name || '', at: new Date() };
  await app.save({ session }); return app;
}

/**
 * CORREGIR LO QUE SE REGISTRÓ (16-12-2026, pedido de enfermería).
 *
 * Se aplicó el suero, pero se anotó mal (el cloruro, una ampolla, la vía). No es
 * deshacer y volver a registrar: en UNA transacción se anula el registro equivocado
 * y entra el correcto, así la historia nunca se queda sin el suero y el inventario
 * termina con lo que de verdad se usó. Por eso aquí el material SÍ vuelve sin que
 * administración lo confirme: no es una devolución física, el mismo material sale
 * otra vez en el registro nuevo.
 *
 * Se conserva quién la puso y a qué hora; la corrección queda aparte, con lo que
 * decía antes. Si ya se cerró el turno, también se corrige el parte de enfermería.
 */
async function rectify(req, buildDose) {
  const operationId = String(req.body.operationId || '');
  if (!operationId || operationId.length > 100) fail('Falta el identificador de esta corrección. Actualiza la pantalla.');
  const reason = String(req.body.reason || '').trim();
  return runInTransaction(async (session) => {
    const { clinics, record, item } = await context(req, session);
    // Doble clic o reintento: la corrección ya entró.
    const done = await CareApplication.findOne({ record: record._id, item: item._id, operationId }).session(session);
    if (done) return done;
    const previous = item.administrations[item.administrations.length - 1];
    if (!previous?.careApplication) fail('No hay una aplicación que se pueda corregir.', 409);
    if (id(previous.careApplication) !== id(req.params.applicationId)) fail('Esta aplicación ya cambió. Vuelve a mirarla antes de corregirla.', 409);
    const app = await CareApplication.findOne({ _id: previous.careApplication, record: record._id, item: item._id,
      clinic: { $in: clinics } }).session(session);
    if (!app || app.status !== 'confirmed') fail('Esta aplicación ya fue corregida.', 409);
    const admin = req.user?.isSuperAdmin || ['admin', 'administrador'].includes(req.role);
    if (!admin && id(previous.by) !== id(req.user._id)) fail('Solo quien la registró o administración puede corregirla.', 403);
    if (app.policy?.mode === 'sale') fail('Esta aplicación corresponde a una venta anterior. Pide a administración que la revise.', 409);

    const partes = require('../utils/nurseApplications');
    const before = partes.copiaDeLaDosis(item, previous);
    const dose = { ...await buildDose(item), _id: previous._id, operationId, at: previous.at, by: previous.by, byName: previous.byName,
      corrections: [...(previous.toObject().corrections || []), { at: new Date(), by: req.user._id, byName: req.user.name || '',
        reason, before: `${partes.resumenAplicacion(before)}${before.via !== 'directa' && !before.baseVolumeMl ? ', sin cloruro anotado' : ''}` }] };
    await voidApplication({ req, app, record, item, reason: reason || 'Corrección del registro de enfermería', returnStock: true,
      movementReason: `Corrección del registro: ${app.serviceName}`, session });

    const request = { ...req, body: { operationId, appointment: app.appointment ? id(app.appointment) : undefined, note: dose.note } };
    const replacement = await confirm(request, dose, { automatic: true, session, previousPrepaid: app.prepaid });
    if (!replacement) fail('El servicio de esta aplicación ya no está disponible. Pide a administración que la revise.', 409);
    // Quien la puso sigue siendo quien la puso, aunque la corrija administración.
    replacement.by = app.by; replacement.byName = app.byName; replacement.replaces = app._id;
    await replacement.save({ session });
    app.correction = { ...app.correction, replacedBy: replacement._id }; await app.save({ session });

    const fresh = await ClinicalRecord.findById(record._id).session(session);
    const freshItem = fresh.followUps.id(req.params.followUpId).recetaItems.id(item._id);
    const saved = freshItem.administrations.find((a) => id(a.careApplication) === id(replacement));
    if (partes.corregirCopiaEnPartes(fresh, before, partes.copiaDeLaDosis(freshItem, saved))) await fresh.save({ session });
    return replacement;
  });
}

async function history(req) {
  const { record, item } = await context(req);
  const apps = await CareApplication.find({ record: record._id, item: item._id }).populate('warehouse', 'code name').sort({ createdAt: -1 }).lean();
  return apps.map(({ journalEntry, ...app }) => ({ ...app,
    materials: app.materials.map(({ cost, ...material }) => ({ ...material,
      inventoryParts: (material.inventoryParts || []).map(({ cost: partCost, ...part }) => part) })) }));
}

module.exports = { options, confirm, correct, rectify, context, history };
