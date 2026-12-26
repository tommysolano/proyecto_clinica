const test = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const H = require('./_integrationHelpers');
const Product = require('../models/Product');
const Patient = require('../models/Patient');
const ClinicalRecord = require('../models/ClinicalRecord');
const Prepaid = require('../models/PrepaidService');
const PatientItem = require('../models/PatientItem');
const CareApplication = require('../models/CareApplication');
const Movement = require('../models/InventoryMovement');
const kardex = require('../utils/kardex');
const care = require('../services/careApplications');
const clinical = require('../controllers/clinicalRecordController');
const sales = require('../controllers/saleController');
const billing = require('../services/applicationBilling');
const { snapshot, validate } = require('../utils/applicationConfig');

test('los componentes incluidos quedan precancelados al facturar y solo salen al confirmar la aplicación', async () => {
  const s = await setup({ paid: false });
  s.service.includedComponents = { enabled: true, maxQuantity: 3, categories: [s.component.inventoryCategory] };
  await s.service.save();
  const sale = ok(await s.sell([{ product: s.service._id, quantity: 2, prepaid: true,
    linkedItems: [{ product: s.component._id, quantity: 2, source: 'inventario' }] }]));
  const prepaid = await Prepaid.findOne({ sale: sale._id });
  assert.equal(await s.stock(), 10);
  assert.equal(await Movement.countDocuments({ sourceModel: 'Sale', sourceRef: sale._id }), 0);
  let holding = await PatientItem.findOne({ sale: sale._id, product: s.component._id });
  assert.equal(holding.remaining, 2);
  const b = s.body({ prepaid: String(prepaid._id) });
  b.materials[0].source = 'patient_pending';
  ok(await s.confirm(b)); ok(await s.confirm(b));
  holding = await PatientItem.findById(holding._id);
  assert.equal(holding.remaining, 1); assert.equal(holding.uses.length, 1);
  assert.equal(await s.stock(), 9);
  const result = (await require('../utils/sesionesPrepagadas').clasificarUsos([await Prepaid.findById(prepaid._id)])).get(String(prepaid._id));
  assert.equal(result.usadas.length, 1);
});

/**
 * VENTA ANTERIOR AL 14-12-2026: los materiales de TODAS las sesiones prepagadas salían al
 * cobrar. Desde entonces las sesiones futuras los dejan reservados al paciente
 * (utils/materialesDeSesion). Para seguir probando los datos históricos, se deja la venta
 * como la habría dejado el código de antes.
 */
async function comoVentaAntigua(s, sale, qty = 2) {
  const Sale = require('../models/Sale');
  await PatientItem.deleteMany({ sale: sale._id, prepaid: { $ne: null } });
  await kardex.issueStock({ clinicId: s.clinicId, product: s.component._id, warehouse: s.warehouse._id, quantity: qty,
    allowNegative: true, sourceModel: 'Sale', sourceRef: sale._id });
  await Sale.updateOne({ _id: sale._id }, { $push: { 'items.0.linkedItems': { product: s.component._id, productCode: s.component.code,
    productName: s.component.name, quantity: qty, source: 'inventario', stockMoved: qty, warehouse: s.warehouse._id } } });
}

async function automaticSetup(options) {
  const s = await setup(options);
  s.service.code = 'STSU01';
  s.service.applicationConfig = { ...s.service.applicationConfig, requireAssignedWarehouse: true };
  await s.service.save();
  const svc = await require('../models/AppointmentServiceItem').create({ clinic: s.clinicId,
    name: 'Sueroterapia', slug: 'suero', product: s.service._id });
  const apt = await require('../models/Appointment').create({ clinic: s.clinicId, patient: s.patient._id,
    date: H.docDate(), startTime: '09:00', status: 'asistida', createdBy: s.userId, serviceItem: svc._id,
    applicationWarehouse: s.warehouse._id, applicationWarehouseAssignedBy: s.userId,
    turns: [{ kind: 'enfermeria', user: s.userId, assignedBy: s.userId, serumFollowUp: s.params.followUpId }] });
  const apply = (patch = {}) => ({ operationId: new mongoose.Types.ObjectId().toString(),
    appointment: String(apt._id), baseVolumeMl: 500, ...patch });
  return { ...s, apt, apply };
}

test('corregir una aplicación omitida simula sin cambios y luego descuenta una vez conservando la fecha y el parte', async () => {
  const s = await automaticSetup({ paid: false, quantity: 1 });
  const User = require('../models/User');
  const admin = await User.create({ name: 'Administrador', email: 'admin@repair.test', password: 'secreto123',
    clinics: [{ clinic: s.clinicId, role: 'admin' }] });
  await User.create({ _id: s.userId, name: 'Enfermera', email: 'nurse@repair.test', password: 'secreto123',
    clinics: [{ clinic: s.clinicId, role: 'enfermero' }] });
  const originalDate = H.docDate(-7);
  s.record.followUps[0].createdBy = admin._id;
  s.record.followUps.push({ kind: 'enfermeria', createdBy: s.userId, fecha: originalDate,
    motivoConsulta: 'Aplicación de enfermería', observaciones: 'Servicio aplicado por enfermería.' });
  const part = s.record.followUps.at(-1);
  await s.record.save();
  s.apt.status = 'completada'; s.apt.date = originalDate;
  s.apt.turns[0].status = 'completado'; s.apt.turns[0].startedAt = originalDate;
  s.apt.turns[0].completedAt = originalDate; s.apt.turns[0].followUp = part._id;
  await s.apt.save();
  ok(await s.sell([{ product: s.component._id, quantity: 2, delivery: 'en_clinica' }]));
  const holding = await PatientItem.findOne({ product: s.component._id });
  const args = { appointmentId: String(s.apt._id), patientId: s.params.patientId,
    itemId: s.params.itemId, recordedBy: String(admin._id) };
  const { repair } = require('../scripts/repairMissedSerumApplication');
  const simulation = await repair(args);
  assert.equal(simulation.applied, false);
  assert.equal(await s.stock(), 10);
  assert.equal((await PatientItem.findById(holding._id)).remaining, 2);
  assert.equal(await CareApplication.countDocuments(), 0);
  const first = await repair(args, { apply: true });
  const repeated = await repair(args, { apply: true });
  assert.equal(repeated.alreadyRepaired, true);
  assert.equal(String(repeated.application), String(first.application));
  assert.equal(await s.stock(), 9);
  assert.equal((await PatientItem.findById(holding._id)).remaining, 1);
  assert.equal(await CareApplication.countDocuments(), 1);
  const rec = await ClinicalRecord.findById(s.record._id);
  const dose = rec.followUps[0].recetaItems[0].administrations[0];
  assert.equal(dose.at.toISOString(), originalDate.toISOString());
  assert.equal(String(dose.by), String(s.userId));
  assert.equal(rec.followUps.id(part._id).aplicaciones.length, 1);
  assert.equal(String(rec.followUps.id(part._id).updatedBy), String(admin._id));
  assert.equal((await require('../models/Appointment').findById(s.apt._id)).status, 'completada');
});

test('confirmación habitual resuelve bodega, materiales y saldo a favor sin selectores y sin duplicados', async () => {
  const s = await automaticSetup();
  ok(await s.sell([{ product: s.component._id, quantity: 3, delivery: 'en_clinica' }]));
  const holding = await PatientItem.findOne({ product: s.component._id });
  const request = s.apply();
  const result = ok(await s.confirm(request)); ok(await s.confirm(request));
  const app = await CareApplication.findById(result.application._id);
  assert.equal(String(app.warehouse), String(s.warehouse._id));
  assert.equal(String(app.prepaid), String(s.prepaid._id));
  assert.equal((await PatientItem.findById(holding._id)).remaining, 2);
  assert.equal(await s.stock(), 9); assert.equal(await s.stock(s.base), 9);
  assert.equal(await s.stock(s.equipment), 9);
  assert.equal(await CareApplication.countDocuments(), 1);
  assert.equal((await Prepaid.findById(s.prepaid._id)).applicationUses.length, 1);
});

for (const outsideCategory of [false, true]) {
  test(`la receta asignada se aplica aunque ${outsideCategory ? 'la categoría no esté incluida' : 'supere el cupo comercial'}, sin cobros nuevos ni descuentos duplicados`, async () => {
    const s = await automaticSetup({ paid: false });
    s.service.includedComponents = { enabled: true, maxQuantity: 2,
      categories: outsideCategory ? [] : [s.component.inventoryCategory] };
    await s.service.save();
    s.record.followUps[0].recetaItems[0].serumComponents[0].quantity = 4; await s.record.save();
    ok(await s.sell([{ product: s.component._id, quantity: 1, delivery: 'en_clinica' }]));
    const holding = await PatientItem.findOne({ product: s.component._id });
    const request = s.apply({ baseVolumeMl: null });
    const first = ok(await s.confirm(request)); ok(await s.confirm(request));
    const app = await CareApplication.findById(first.application._id);
    assert.equal(await s.stock(), 6);
    assert.equal((await PatientItem.findById(holding._id)).remaining, 0);
    const component = app.materials.find((m) => m.kind === 'component');
    assert.equal(component.quantityConsumed, 4);
    assert.equal(component.inclusionException.quantity, outsideCategory ? 3 : 1);
    assert.equal(component.inclusionException.reason, outsideCategory ? 'categoria_no_incluida' : 'supera_cantidad_incluida');
    assert.equal(app.pendingCharges.length, 0);
    assert.equal(app.policy.extraPolicy, 'forbid', 'se conserva la política original');
    assert.equal(await CareApplication.countDocuments(), 1);
    const record = await ClinicalRecord.findById(s.record._id);
    assert.equal(record.followUps[0].recetaItems[0].administrations.length, 1);
  });
}

test('desbloquear el cupo comercial conserva el tope de ampollas recetadas', async () => {
  const s = await automaticSetup();
  const components = [{ code: s.component.code, name: s.component.name, quantityPrescribed: 1, quantityApplied: 2 }];
  const result = ok(await s.confirm(s.apply({ components })));
  const app = await CareApplication.findById(result.application._id);
  assert.equal(app.dose.components[0].quantityApplied, 1);
  assert.equal(await s.stock(), 9); assert.equal(await CareApplication.countDocuments(), 1);
});

test('la confirmación manual conserva la restricción comercial para servicios sin adicionales configurados', async () => {
  const s = await setup({ paid: false });
  s.service.includedComponents = { enabled: true, maxQuantity: 0, categories: [] }; await s.service.save();
  const failed = await s.confirm(s.body());
  assert.equal(failed.statusCode, 400);
  assert.match(failed.payload.message, /composición supera/);
  assert.equal(await s.stock(), 10); assert.equal(await CareApplication.countDocuments(), 0);
});

test('inyección habitual no descuenta cloruro ni equipo exclusivo de infusión, ni utiliza prepagos ajenos', async () => {
  const s = await automaticSetup({ paid: false });
  const unrelated = await H.makeProduct(s.clinicId, { name: 'Bioscanner', category: 'servicio', unlimited: true });
  const sale = ok(await s.sell([{ product: unrelated._id, quantity: 2, prepaid: true }]));
  const prepaid = await Prepaid.findOne({ sale: sale._id });
  ok(await s.confirm(s.apply({ via: 'directa' })));
  assert.equal(await s.stock(), 9); assert.equal(await s.stock(s.base), 10);
  assert.equal(await s.stock(s.equipment), 10);
  assert.equal((await Prepaid.findById(prepaid._id)).applicationUses.length, 0);
});

test('ampolla omitida no consume saldo a favor y una falla de configuración no registra la aplicación', async () => {
  const s = await automaticSetup();
  ok(await s.sell([{ product: s.component._id, quantity: 2, delivery: 'en_clinica' }]));
  const holding = await PatientItem.findOne({ product: s.component._id });
  const components = [{ code: s.component.code, name: s.component.name, quantityPrescribed: 1, quantityApplied: 0, omitReason: 'No indicada hoy' }];
  ok(await s.confirm(s.apply({ components })));
  assert.equal(await s.stock(), 10); assert.equal((await PatientItem.findById(holding._id)).remaining, 2);
  s.prepaid.applicationPolicy = { ...s.prepaid.applicationPolicy, requireAssignedWarehouse: true }; await s.prepaid.save();
  await require('../models/Appointment').updateOne({ _id: s.apt._id }, { $set: { applicationWarehouse: null } });
  const failed = await s.confirm(s.apply());
  assert.equal(failed.statusCode, 400);
  assert.equal(await CareApplication.countDocuments(), 1);
  assert.equal((await Prepaid.findById(s.prepaid._id)).applicationUses.length, 1);
});

for (const name of ['PLASMA RICO EN PLAQUETAS 2 ARTICULACIONES', 'OZONOTERAPIA']) {
  test(`${name} sin insumo físico queda aplicado y disponible para el seguimiento sin inventar consumos`, async () => {
    const s = await automaticSetup();
    s.record.followUps[0].createdBy = new mongoose.Types.ObjectId();
    s.record.followUps[0].recetaItems[0].serumComponents = [{ code: '', name, quantity: 1 }];
    await s.record.save();
    const request = s.apply({ via: 'directa' });
    const result = ok(await s.confirm(request)); ok(await s.confirm(request));
    const app = await CareApplication.findById(result.application._id);
    assert.equal(app.materials.length, 0); assert.equal(app.journalEntry, null);
    assert.equal(app.dose.components[0].name, name);
    assert.equal(app.dose.components[0].quantityApplied, 1);
    assert.equal(app.dose.components[0].source, 'unlinked');
    assert.equal(await s.stock(), 10); assert.equal(await s.stock(s.base), 10);
    assert.equal(await CareApplication.countDocuments(), 1);
    const fresh = await ClinicalRecord.findById(s.record._id);
    const administrations = fresh.followUps[0].recetaItems[0].administrations;
    assert.equal(administrations.length, 1);
    assert.equal(administrations[0].components[0].name, name);
    assert.equal(administrations[0].components[0].quantityApplied, 1);
    assert.equal(administrations[0].components[0].source, 'unlinked');
    assert.equal(administrations[0].stockMoves.length, 0);
    const summary = require('../utils/nurseApplications').aplicacionesDelTurno(fresh, s.userId);
    assert.equal(summary[0].components[0].name, name);
    assert.equal(summary[0].estado, 'aplicado');
    ok(await H.runController(require('../controllers/appointmentController').nurseComplete,
      H.mockReq(s.clinicId, s.userId, {}, { role: 'enfermero', params: { id: String(s.apt._id) } })));
    const completed = await ClinicalRecord.findById(s.record._id);
    const followUp = completed.followUps.find((f) => f.kind === 'enfermeria');
    assert.ok(followUp, 'se genera el seguimiento de enfermería al terminar');
    assert.ok(followUp.observaciones.includes(name));
    assert.equal(followUp.aplicaciones[0].components[0].name, name);
    assert.equal(followUp.aplicaciones[0].estado, 'aplicado');
    const view = ok(await H.runController(clinical.getFollowUpsByAppointment,
      H.mockReq(s.clinicId, s.userId, {}, { role: 'enfermero', params: { appointmentId: String(s.apt._id) } })));
    assert.ok(view.followUps.some((f) => String(f._id) === String(followUp._id)), 'el seguimiento se puede ver desde la cita');
  });
}

test('una preparación con procedimiento sin vínculo descuenta únicamente las ampollas identificadas y sus pendientes', async () => {
  const s = await automaticSetup();
  s.record.followUps[0].recetaItems[0].serumComponents.push({ code: 'PROC-SIN-INSUMO', name: 'OZONOTERAPIA', quantity: 1 });
  await s.record.save();
  ok(await s.sell([{ product: s.component._id, quantity: 2, delivery: 'en_clinica' }]));
  const holding = await PatientItem.findOne({ product: s.component._id });
  const request = s.apply(); ok(await s.confirm(request)); ok(await s.confirm(request));
  assert.equal(await s.stock(), 9); assert.equal(await s.stock(s.base), 9);
  assert.equal((await PatientItem.findById(holding._id)).remaining, 1);
  const app = await CareApplication.findOne();
  assert.equal(app.dose.components.length, 2);
  assert.equal(app.dose.components[1].source, 'unlinked');
  assert.equal(app.materials.filter((m) => m.kind === 'component').length, 1);
});

test('el navegador no puede declarar una ampolla identificada como sin vínculo para evitar su descuento', async () => {
  const s = await automaticSetup();
  ok(await s.confirm(s.apply({ unlinkedComponents: [{ index: 0, code: s.component.code }] })));
  assert.equal(await s.stock(), 9);
  const app = await CareApplication.findOne();
  assert.notEqual(app.dose.components[0].source, 'unlinked');
});

for (const volume of [null, 250, 1000]) {
  test(`cloruro ${volume ?? 'sin consignar'} permite aplicar sin una presentación configurada y conserva los demás descuentos`, async () => {
    const s = await automaticSetup();
    ok(await s.sell([{ product: s.component._id, quantity: 3, delivery: 'en_clinica' }]));
    const holding = await PatientItem.findOne({ product: s.component._id });
    const request = s.apply({ baseVolumeMl: volume });
    const first = ok(await s.confirm(request)); ok(await s.confirm(request));
    const app = await CareApplication.findById(first.application._id);
    assert.equal(app.dose.baseVolumeMl, volume);
    assert.equal(app.dose.baseInventoryStatus, 'unresolved');
    assert.match(app.warnings.join(' '), /cloruro no se descontó/);
    assert.ok(!app.materials.some((m) => m.kind === 'base'));
    assert.equal(await s.stock(s.base), 10, 'no se sustituye por la bolsa de 500 ml');
    assert.equal(await s.stock(), 9); assert.equal(await s.stock(s.equipment), 9);
    assert.equal((await PatientItem.findById(holding._id)).remaining, 2);
    assert.equal((await Prepaid.findById(s.prepaid._id)).applicationUses.length, 1);
    assert.equal(await CareApplication.countDocuments(), 1);
  });
}

test('dos presentaciones de cloruro del mismo volumen no bloquean ni generan una salida arbitraria', async () => {
  const s = await automaticSetup();
  const duplicate = await H.makeProduct(s.clinicId, { name: 'Otra base 500 ml',
    supplyProfile: { kind: 'base', wholeUnits: true, contentsPerUnit: 500, contentUnit: 'ml' } });
  s.service.applicationConfig = { ...s.service.applicationConfig,
    baseProducts: [String(s.base._id), String(duplicate._id)] }; await s.service.save();
  s.prepaid.applicationPolicy = snapshot(s.service); await s.prepaid.save();
  ok(await s.confirm(s.apply()));
  assert.equal(await s.stock(s.base), 10); assert.equal(await s.stock(), 9);
  assert.equal((await CareApplication.findOne()).dose.baseInventoryStatus, 'unresolved');
});

test('la confirmación habitual rechaza una atención de otro paciente antes de mover inventario', async () => {
  const s = await automaticSetup();
  const other = await Patient.create({ clinic: s.clinicId, firstName: 'Otro', lastName: 'Paciente' });
  await require('../models/Appointment').updateOne({ _id: s.apt._id }, { $set: { patient: other._id } });
  assert.equal((await s.confirm(s.apply())).statusCode, 409);
  assert.equal(await s.stock(), 10); assert.equal(await CareApplication.countDocuments(), 0);
});

test('confirmación automática consume la venta antigua sin volver a descontar las ampollas ya facturadas', async () => {
  const s = await automaticSetup({ paid: false });
  await Product.updateOne({ _id: s.service._id }, { $set: { 'applicationConfig.mode': 'sale' } });
  const sale = ok(await s.sell([{ product: s.service._id, quantity: 2, prepaid: true }]));
  const prepaid = await Prepaid.findOne({ sale: sale._id });
  assert.equal(await s.stock(), 10, 'hoy las sesiones futuras ya no descuentan al cobrar');
  await comoVentaAntigua(s, sale);
  assert.equal(await s.stock(), 8);
  await Product.updateOne({ _id: s.service._id }, { $set: { 'applicationConfig.mode': 'application' } });
  ok(await s.confirm(s.apply()));
  assert.equal(await s.stock(), 8);
  const app = await CareApplication.findOne();
  assert.equal(String(app.prepaid), String(prepaid._id));
  assert.equal(String(app.legacySale), String(sale._id));
  assert.equal(app.materials[0].allocations.billed, 1);
  assert.equal((await Prepaid.findById(prepaid._id)).applicationUses.length, 1);
});

test('consumo automático combina producto traído, pendiente a favor y clínica sin duplicar ninguna salida', async () => {
  const s = await automaticSetup({ paid: false });
  s.service.includedComponents = { enabled: true, maxQuantity: 3, categories: [s.component.inventoryCategory] };
  await s.service.save();
  s.record.followUps[0].recetaItems[0].serumComponents[0].quantity = 3; await s.record.save();
  ok(await s.sell([{ product: s.component._id, quantity: 1, delivery: 'llevado' }]));
  ok(await s.sell([{ product: s.component._id, quantity: 1, delivery: 'en_clinica' }]));
  ok(await s.sell([{ product: s.service._id, quantity: 2, prepaid: true,
    linkedItems: [{ product: s.component._id, quantity: 1, source: 'trajo' }] }]));
  assert.equal(await s.stock(), 9);
  const request = s.apply();
  ok(await s.confirm(request)); ok(await s.confirm(request));
  assert.equal(await s.stock(), 7, 'solo salen físicamente dos unidades: una pendiente y una de la clínica');
  const holding = await PatientItem.findOne({ product: s.component._id, mode: 'en_clinica' });
  assert.equal(holding.remaining, 0);
  const carried = await PatientItem.findOne({ product: s.component._id, mode: 'llevado' });
  assert.equal(carried.remaining, 0);
  const app = await CareApplication.findOne();
  assert.equal(app.materials[0].allocations.patient_brought, 1);
  assert.equal(app.materials[0].allocations.patient_pending, 1);
  assert.equal(app.materials[0].clinicQuantity, 2);
});

test('dos confirmaciones automáticas concurrentes de la última dosis consumen solo una vez', async () => {
  const s = await automaticSetup({ quantity: 1 });
  const results = await Promise.all([s.confirm(s.apply()), s.confirm(s.apply())]);
  assert.equal(results.filter((r) => r.statusCode < 400).length, 1);
  assert.equal(await s.stock(), 9); assert.equal(await CareApplication.countDocuments(), 1);
});

test('la configuración habitual de componentes se resuelve sin ampliar el formulario de enfermería', async () => {
  const s = await automaticSetup();
  s.record.followUps[0].recetaItems[0].serumComponents = []; await s.record.save();
  ok(await s.confirm(s.apply()));
  const app = await CareApplication.findOne();
  assert.equal(app.dose.components[0].code, s.component.code);
  assert.equal(await s.stock(), 9);
});

test('la bodega de caja queda guardada al asignar y prevalece sobre la enviada por enfermería', async () => {
  const s = await setup();
  // La ampolla fue comprada y quedó a favor en la sucursal de venta.
  const purchase = ok(await s.sell([{ product: s.component._id, quantity: 1, delivery: 'en_clinica' }]));
  s.prepaid.applicationPolicy = { ...s.prepaid.applicationPolicy, requireAssignedWarehouse: true };
  await s.prepaid.save();
  const Warehouse = require('../models/Warehouse');
  const Appointment = require('../models/Appointment');
  const Company = require('../models/Company');
  const Clinic = require('../models/Clinic');
  const company = await Company.create({ name: 'Empresa de prueba' });
  await Clinic.create({ _id: s.clinicId, name: 'Venta', company: company._id });
  const branch = await Clinic.create({ name: 'Aplicación', company: company._id });
  require('../utils/companies').invalidateCompanyCache();
  const warehouse = await Warehouse.create({ clinic: branch._id, code: 'APLICA', name: 'Bodega donde se aplica' });
  for (const p of [s.component, s.base, s.equipment]) await kardex.receiveStock({ clinicId: branch._id,
    product: p._id, warehouse: warehouse._id, quantity: 5, unitCost: 2 });
  const point = await require('../models/PuntoEmision').create({ clinic: s.clinicId, usuario: s.userId,
    establecimiento: '001', codigo: '001', bodega: warehouse._id });
  const creator = new mongoose.Types.ObjectId();
  const creatorPoint = await require('../models/PuntoEmision').create({ clinic: s.clinicId, usuario: creator,
    establecimiento: '001', codigo: '002', bodega: s.warehouse._id });
  const apt = await Appointment.create({ clinic: s.clinicId, patient: s.patient._id,
    date: H.docDate(), startTime: '09:00', endTime: '10:00', createdBy: creator,
    applicationWarehouse: s.warehouse._id, applicationPoint: creatorPoint._id, applicationWarehouseAssignedBy: creator });
  const assigned = await H.runController(require('../controllers/appointmentController').assignDoctor,
    H.mockReq(s.clinicId, s.userId, { applicationWarehouse: s.warehouse._id,
      steps: [{ kind: 'enfermeria', serviceName: 'Aplicación', serumFollowUp: s.params.followUpId }] },
    { role: 'cajero', params: { id: String(apt._id) } }));
  ok(assigned);
  const saved = await Appointment.findById(apt._id);
  assert.equal(String(saved.applicationWarehouse), String(warehouse._id));
  assert.equal(String(saved.applicationPoint), String(point._id));
  assert.equal(String(saved.applicationWarehouseAssignedBy), String(s.userId));
  const opts = await care.options(s.req());
  assert.equal(opts.appointments.find((a) => String(a._id) === String(apt._id)).applicationWarehouse.name, warehouse.name);
  // Cambiar después la configuración de la caja tampoco cambia la atención ya asignada.
  await require('../models/PuntoEmision').updateOne({ _id: point._id }, { $set: { bodega: s.warehouse._id } });
  const wrong = await Appointment.create({ clinic: s.clinicId, patient: s.patient._id,
    date: H.docDate(), startTime: '10:00', endTime: '11:00', createdBy: s.userId, applicationWarehouse: s.warehouse._id });
  assert.equal((await s.confirm(s.body({ appointment: String(wrong._id) }))).statusCode, 400);
  const unassigned = await H.runController(require('../controllers/appointmentController').assignDoctor,
    H.mockReq(s.clinicId, new mongoose.Types.ObjectId(), { applicationWarehouse: s.warehouse._id,
      steps: [{ kind: 'enfermeria', serviceName: 'Aplicación', serumFollowUp: s.params.followUpId }] },
    { role: 'cajero', params: { id: String(wrong._id) } }));
  assert.equal(unassigned.statusCode, 400);
  const withoutMaterials = await H.runController(require('../controllers/appointmentController').assignDoctor,
    H.mockReq(s.clinicId, new mongoose.Types.ObjectId(), {
      steps: [{ kind: 'enfermeria', nurseInstructions: 'Tomar signos' }] },
    { role: 'cajero', params: { id: String(wrong._id) } }));
  ok(withoutMaterials);
  assert.equal((await Appointment.findById(wrong._id)).applicationWarehouse, null);
  const b = s.body({ appointment: String(apt._id), warehouse: String(s.warehouse._id) });
  b.materials[0].source = 'patient_pending';
  ok(await s.confirm(b));
  assert.equal((await PatientItem.findOne({ sale: purchase._id, product: s.component._id })).remaining, 0);
  assert.equal((await kardex.currentStock({ clinicId: s.clinicId, product: s.component._id, warehouse: s.warehouse._id })).qty, 10);
  assert.equal((await kardex.currentStock({ clinicId: branch._id, product: s.component._id, warehouse: warehouse._id })).qty, 4);
  const app = await CareApplication.findOne();
  assert.equal(String(app.warehouse), String(warehouse._id));
  assert.equal(String(app.clinic), String(branch._id));
  assert.ok((await H.assertLedgerBalanced(branch._id)).balanced);
});

test('anular componentes precancelados no devuelve stock y no permite anular después de usarlos', async () => {
  const s = await setup({ paid: false });
  s.service.includedComponents = { enabled: true, maxQuantity: 3, categories: [s.component.inventoryCategory] }; await s.service.save();
  const sale = ok(await s.sell([{ product: s.service._id, quantity: 1,
    linkedItems: [{ product: s.component._id, quantity: 1, source: 'inventario' }] }]));
  ok(await H.runController(sales.cancelSale, H.mockReq(s.clinicId, s.userId, {}, { params: { id: String(sale._id) } })));
  assert.equal(await s.stock(), 10);
  assert.equal((await PatientItem.findOne({ sale: sale._id })).remaining, 0);
  assert.equal(await Movement.countDocuments({ sourceModel: 'Sale', sourceRef: sale._id }), 0);
  const second = ok(await s.sell([{ product: s.service._id, quantity: 1,
    linkedItems: [{ product: s.component._id, quantity: 1, source: 'inventario' }] }]));
  const prepaid = await Prepaid.findOne({ sale: second._id });
  const b = s.body({ prepaid: String(prepaid._id) }); b.materials[0].source = 'patient_pending';
  ok(await s.confirm(b));
  const blocked = await H.runController(sales.cancelSale, H.mockReq(s.clinicId, s.userId, {}, { params: { id: String(second._id) } }));
  assert.equal(blocked.statusCode, 409); assert.equal(await s.stock(), 9);
});

test('la sueroterapia con bodega de caja obligatoria rechaza omitir la atención o enviar solo una bodega manual', async () => {
  const s = await setup({ paid: false });
  s.service.code = 'STSU01';
  s.service.applicationConfig = { ...s.service.applicationConfig, requireAssignedWarehouse: true };
  await s.service.save();
  assert.equal((await s.confirm(s.body())).statusCode, 400);
  assert.equal((await s.confirm({})).statusCode, 400);
  const apt = await require('../models/Appointment').create({ clinic: s.clinicId, patient: s.patient._id,
    date: H.docDate(), startTime: '09:00', endTime: '10:00', createdBy: s.userId });
  assert.equal((await s.confirm(s.body({ appointment: String(apt._id) }))).statusCode, 400);
  // Una bodega guardada por el mero creador tampoco es una asignación válida.
  await require('../models/Appointment').updateOne({ _id: apt._id }, { $set: {
    applicationWarehouse: s.warehouse._id, applicationWarehouseAssignedBy: s.userId,
  } });
  assert.equal((await s.confirm(s.body({ appointment: String(apt._id) }))).statusCode, 400);
  assert.equal(await s.stock(), 10); assert.equal(await CareApplication.countDocuments(), 0);
});

test('asistir no gasta una sesión por aplicación; cancelar libera la reservada sin tocar materiales', async () => {
  const s = await setup();
  const Appointment = require('../models/Appointment');
  const apt = await Appointment.create({ clinic: s.clinicId, patient: s.patient._id,
    date: H.docDate(), startTime: '09:00', endTime: '10:00', status: 'asistida', createdBy: s.userId });
  s.prepaid.uses.push({ appointment: apt._id, clinic: s.clinicId }); await s.prepaid.save();
  const classify = async () => (await require('../utils/sesionesPrepagadas').clasificarUsos([await Prepaid.findById(s.prepaid._id)])).get(String(s.prepaid._id));
  let c = await classify(); assert.equal(c.usadas.length, 0); assert.equal(c.apartadas.length, 1);
  await Appointment.updateOne({ _id: apt._id }, { $set: { status: 'cancelada' } });
  c = await classify(); assert.equal(c.usadas.length, 0); assert.equal(c.apartadas.length, 0);
  assert.equal(await s.stock(), 10);
});

test('activar sueroterapia cambia solo la configuración futura y conserva la política de las compras anteriores', async () => {
  const s = await setup({ paid: false });
  s.service.code = 'STSU01'; s.service.applicationConfig = { mode: 'sale' }; await s.service.save();
  s.base.code = 'P00042'; await s.base.save();
  const sale = ok(await s.sell([{ product: s.service._id, quantity: 2, prepaid: true }]));
  const before = await Prepaid.findOne({ sale: sale._id });
  assert.equal(before.applicationPolicy.mode, 'sale');
  const { migrate } = require('../scripts/activarSueroterapiaPorAplicacion');
  await migrate({ apply: true });
  const service = await Product.findById(s.service._id);
  assert.equal(service.applicationConfig.mode, 'application');
  assert.equal(service.applicationConfig.requireAssignedWarehouse, true);
  assert.equal((await Product.findById(s.base._id)).supplyProfile.contentsPerUnit, 500);
  assert.equal((await Prepaid.findById(before._id)).applicationPolicy.mode, 'sale');
  assert.equal((await migrate({ apply: true }))[0].status, 'ya configurado');
});

test.before(H.startDb); test.after(H.stopDb); test.beforeEach(H.resetDb);
const ok = (r) => { assert.ok(r.statusCode < 400, JSON.stringify(r.payload)); return r.payload; };
async function setup({ paid = true, quantity = 3 } = {}) {
  const { clinicId, userId } = await H.seedClinic();
  const warehouse = await H.defaultWarehouse(clinicId);
  const patient = await Patient.create({ clinic: clinicId, firstName: 'Ana', lastName: 'Prueba' });
  const component = await H.makeProduct(clinicId, { code: 'AMP-TEST', name: 'Ampolla prueba', purchasePrice: 2,
    supplyProfile: { kind: 'component', wholeUnits: true, contentsPerUnit: 2, contentUnit: 'ml' } });
  const base = await H.makeProduct(clinicId, { name: 'Base 500 ml', purchasePrice: 3,
    supplyProfile: { kind: 'base', wholeUnits: true, contentsPerUnit: 500, contentUnit: 'ml' } });
  const equipment = await H.makeProduct(clinicId, { name: 'Equipo de prueba', purchasePrice: 1 });
  for (const p of [component, base, equipment]) await kardex.receiveStock({ clinicId, product: p._id,
    warehouse: warehouse._id, quantity: 10, unitCost: p.purchasePrice });
  const service = await H.makeProduct(clinicId, { name: 'Servicio configurable', category: 'servicio', unlimited: true,
    applicationConfig: { mode: 'application', allowUnpaid: true, requireBase: true, baseProducts: [String(base._id)],
      defaultWarehouse: String(warehouse._id), materials: [{ product: String(equipment._id), quantity: 1, requirement: 'required', when: 'infusion' }] },
    linkedItems: [{ product: component._id, quantity: 1, preselect: true }] });
  const record = await ClinicalRecord.create({ clinic: clinicId, patient: patient._id, createdBy: userId,
    followUps: [{ createdBy: userId, descripcion: 'Seguimiento', recetaItems: [{ name: 'Aplicación', isSerum: true,
      quantity, serumBase: { name: 'Base', volumeMl: 500 }, serumComponents: [{ code: component.code, name: component.name, quantity: 1 }] }] }] });
  const params = { patientId: String(patient._id), followUpId: String(record.followUps[0]._id), itemId: String(record.followUps[0].recetaItems[0]._id) };
  const req = (body = {}, role = 'enfermero') => H.mockReq(clinicId, userId, body, { role, params });
  const sell = (items, extra = {}) => H.runController(sales.createSale, H.mockReq(clinicId, userId, {
    patient: patient._id, paymentMethod: 'efectivo', warehouse: warehouse._id, items, ...extra,
  }));
  let sale; let prepaid;
  if (paid) { sale = ok(await sell([{ product: service._id, quantity }])); prepaid = await Prepaid.findOne({ sale: sale._id }); assert.ok(prepaid); }
  const body = (patch = {}) => ({ applicationService: String(service._id), prepaid: prepaid ? String(prepaid._id) : undefined,
    warehouse: String(warehouse._id), operationId: new mongoose.Types.ObjectId().toString(), baseVolumeMl: 500,
    materials: [{ kind: 'component', index: 0, product: String(component._id), quantityConsumed: 1 },
      { kind: 'material', product: String(equipment._id), quantityConsumed: 1 }, { kind: 'base', product: String(base._id), quantityConsumed: 1 }], ...patch });
  const confirm = (b = body()) => H.runController(clinical.administerSerum, req(b));
  const stock = async (p = component) => (await Product.findById(p._id)).stock;
  return { clinicId, userId, patient, record, params, req, sell, body, confirm, stock, service, prepaid, sale, component, base, equipment, warehouse };
}

test('cobrar crea sesiones sin descontar materiales; aplicar consume componente, base y equipo una sola vez', async () => {
  const s = await setup(); assert.equal(await s.stock(), 10);
  assert.equal(s.prepaid.quantity, 3); assert.equal(s.prepaid.applicationPolicy.mode, 'application');
  assert.equal(await Movement.countDocuments({ sourceModel: 'Sale', type: 'salida' }), 0);
  const b = s.body(); const r = ok(await s.confirm(b)); ok(await s.confirm(b));
  assert.equal(r.application.status, 'confirmed'); assert.equal(await s.stock(), 9);
  assert.equal(await s.stock(s.base), 9); assert.equal(await s.stock(s.equipment), 9);
  assert.equal(await CareApplication.countDocuments(), 1);
  assert.equal((await Prepaid.findById(s.prepaid._id)).applicationUses.length, 1);
  const record = await ClinicalRecord.findById(s.record._id);
  assert.equal(record.followUps[0].recetaItems[0].administrations.length, 1);
  assert.equal(String(record.followUps[0].recetaItems[0].administrations[0].components[0].product), String(s.component._id));
  assert.ok((await H.assertLedgerBalanced(s.clinicId)).balanced);
});

test('una cita asistida no consume las sesiones configuradas por aplicación', async () => {
  const s = await setup(); const Appointment = require('../models/Appointment');
  const appointment = await Appointment.create({ clinic: s.clinicId, patient: s.patient._id,
    date: H.docDate(), startTime: '09:00', endTime: '10:00', status: 'asistida', createdBy: s.userId });
  s.prepaid.uses.push({ appointment: appointment._id, clinic: s.clinicId }); await s.prepaid.save();
  const result = (await require('../utils/sesionesPrepagadas').clasificarUsos([s.prepaid])).get(String(s.prepaid._id));
  assert.equal(result.usadas.length, 0); assert.equal(await s.stock(), 10);
});

test('un producto no vinculado, bodega ajena o envases insuficientes rechazan toda la operación', async () => {
  const s = await setup();
  for (const patch of [{ materials: s.body().materials.slice(1) }, { warehouse: String(new mongoose.Types.ObjectId()) }, { baseVolumeMl: 1000 }]) {
    const r = await s.confirm(s.body(patch)); assert.equal(r.statusCode, 400, JSON.stringify(r.payload));
    assert.equal(await s.stock(), 10); assert.equal(await CareApplication.countDocuments(), 0);
  }
});

test('precancelado consume el pendiente y el stock al aplicar; traído por paciente no toca stock', async () => {
  const s = await setup(); ok(await s.sell([{ product: s.component._id, quantity: 2, delivery: 'en_clinica' }]));
  assert.equal(await s.stock(), 10);
  const first = s.body(); first.materials[0].source = 'patient_pending'; ok(await s.confirm(first));
  assert.equal(await s.stock(), 9); assert.equal((await PatientItem.findOne({ product: s.component._id })).remaining, 1);
  const second = s.body(); second.materials[0].source = 'patient_brought'; ok(await s.confirm(second));
  assert.equal(await s.stock(), 9);
});

test('media ampolla aplicada registra un envase consumido y el desperdicio sin cambiar la receta', async () => {
  const s = await setup(); const b = s.body({ components: [{ code: s.component.code, quantityApplied: 0.5, omitReason: 'Cantidad real' }] });
  ok(await s.confirm(b)); const app = await CareApplication.findOne();
  assert.equal(app.materials[0].quantityApplied, 0.5); assert.equal(app.materials[0].waste, 0.5); assert.equal(await s.stock(), 9);
});

test('corregir conserva consumos como merma; solo devolución física explícita devuelve stock y revierte el costo', async () => {
  const s = await setup(); let result = ok(await s.confirm());
  await care.correct(s.req({ reason: 'Se registró por error' }), result.application._id);
  assert.equal(await s.stock(), 9);
  assert.equal((await require('../utils/sesionesPrepagadas').clasificarUsos([await Prepaid.findById(s.prepaid._id)])).get(String(s.prepaid._id)).usadas.length, 0);
  result = ok(await s.confirm());
  await assert.rejects(care.correct(s.req({ reason: 'Error', returnUnused: true }), result.application._id), { status: 403 });
  await care.correct(s.req({ reason: 'Material intacto recuperado', returnUnused: true }, 'admin'), result.application._id);
  assert.equal(await s.stock(), 9); assert.ok((await H.assertLedgerBalanced(s.clinicId)).balanced);
});

test('preparación sin aplicar consume materiales con motivo, pero deja la sesión pendiente', async () => {
  const s = await setup(); const b = s.body({ wasteOnly: true, note: 'Preparado y no utilizado' }); b.materials[0].reason = 'Preparado';
  const result = ok(await s.confirm(b)); assert.equal(result.application.status, 'waste');
  assert.equal((await CareApplication.findById(result.application._id)).dose.components[0].quantityApplied, 0);
  assert.equal(await s.stock(), 9); assert.equal((await Prepaid.findById(s.prepaid._id)).applicationUses.length, 0);
  assert.equal((await ClinicalRecord.findById(s.record._id)).followUps[0].recetaItems[0].administrations.length, 0);
});

test('dos confirmaciones simultáneas no pueden gastar la última dosis dos veces', async () => {
  const s = await setup({ quantity: 1 }); const results = await Promise.all([s.confirm(), s.confirm()]);
  assert.equal(results.filter((r) => r.statusCode < 400).length, 1, JSON.stringify(results));
  assert.equal(await s.stock(), 9); assert.equal(await CareApplication.countDocuments(), 1);
});

test('la configuración comprada se conserva aunque cambie el catálogo y la venta usada no se anula silenciosamente', async () => {
  const s = await setup(); await Product.updateOne({ _id: s.service._id }, { $set: { 'applicationConfig.materials': [] } });
  const b = s.body(); b.materials = b.materials.filter((r) => r.kind !== 'material');
  assert.equal((await s.confirm(b)).statusCode, 400);
  ok(await s.confirm());
  const result = await H.runController(sales.cancelSale, H.mockReq(s.clinicId, s.userId, {}, { params: { id: String(s.sale._id) } }));
  assert.equal(result.statusCode, 409); assert.equal(await s.stock(), 9);
});

test('atender sin cobrar y cobrar después asocia el uso real; no deja otra sesión libre', async () => {
  const s = await setup({ paid: false }); const app = ok(await s.confirm()).application;
  const pending = ok(await H.runController(billing.list, H.mockReq(s.clinicId, s.userId, {}, { params: { id: String(s.patient._id) } })));
  assert.equal(pending.total, 1); assert.equal(pending.rows[0].servicePending, true);
  ok(await s.sell([{ product: s.service._id, quantity: 1, applicationIds: [app._id] }]));
  const p = await Prepaid.findOne(); assert.equal(p.applicationUses.length, 1); assert.equal(p.quantity, 1);
  assert.equal(await s.stock(), 9);
  assert.equal((await s.sell([{ product: s.service._id, quantity: 1, applicationIds: [app._id] }])).statusCode, 409);
});

test('material adicional se cobra sin segunda salida, se libera al anular y rechaza volverlo a cobrar', async () => {
  const s = await setup({ paid: false });
  s.service.includedComponents = { enabled: true, maxQuantity: 0, categories: [] };
  s.service.applicationConfig = { ...s.service.applicationConfig, extraPolicy: 'pending_charge' }; await s.service.save();
  const app = ok(await s.confirm()).application; assert.equal(app.pendingCharges.length, 1);
  const items = [{ product: s.component._id, quantity: 1, applicationMaterialIds: [{ application: app._id, index: 0 }] }];
  const sale = ok(await s.sell(items)); assert.equal(await s.stock(), 9);
  assert.equal((await s.sell(items)).statusCode, 409);
  assert.equal(await Movement.countDocuments({ sourceModel: 'Sale', sourceRef: sale._id }), 0);
  ok(await H.runController(sales.cancelSale, H.mockReq(s.clinicId, s.userId, {}, { params: { id: String(sale._id) } })));
  assert.equal(await s.stock(), 9); ok(await s.sell(items)); assert.equal(await s.stock(), 9);
});

test('la configuración rechaza materiales ajenos y las alternativas exigen elegir una sola', async () => {
  const s = await setup({ paid: false });
  await assert.rejects(validate(s.clinicId, { category: 'servicio', applicationConfig: { mode: 'application', materials: [{ product: String(new mongoose.Types.ObjectId()), quantity: 1 }] } }), { status: 400 });
  s.service.applicationConfig = { ...s.service.applicationConfig, materials: [{ product: String(s.equipment._id), quantity: 1, requirement: 'alternative', group: 'Equipo', when: 'always' }] }; await s.service.save();
  const b = s.body(); b.materials = b.materials.filter((r) => r.kind !== 'material');
  assert.equal((await s.confirm(b)).statusCode, 400); assert.equal(await s.stock(), 10);
  ok(await s.confirm()); assert.equal(snapshot(s.service).mode, 'application');
});

test('una venta anterior ya descontada se revisa explícitamente, consume el saldo antiguo y no descuenta otra vez', async () => {
  const s = await setup({ paid: false });
  await Product.updateOne({ _id: s.service._id }, { $set: { 'applicationConfig.mode': 'sale' } });
  const sale = ok(await s.sell([{ product: s.service._id, quantity: 2, prepaid: true }]));
  await comoVentaAntigua(s, sale);
  const p = await Prepaid.findOne({ sale: sale._id }); assert.equal(await s.stock(), 8);
  await Product.updateOne({ _id: s.service._id }, { $set: { 'applicationConfig.mode': 'application' } });
  const body = s.body({ prepaid: String(p._id), legacySale: String(sale._id), legacyLine: 0, legacyReason: 'Se verificó el saldo y la salida de dos ampollas' });
  body.materials[0].source = 'billed'; ok(await s.confirm(body));
  assert.equal(await s.stock(), 8);
  const classified = (await require('../utils/sesionesPrepagadas').clasificarUsos([await Prepaid.findById(p._id)])).get(String(p._id));
  assert.equal(classified.usadas.length, 1);
  const noEvidence = s.body({ legacySale: String(sale._id), legacyLine: 0 });
  assert.equal((await s.confirm(noEvidence)).statusCode, 400);
  assert.equal(await s.stock(), 8);
});

test('una preparación parcial puede registrar solo la ampolla desperdiciada, sin exigir abrir el cloruro ni usar el equipo', async () => {
  const s = await setup(); const b = s.body({ wasteOnly: true, note: 'Se abrió la ampolla; se canceló antes de preparar la bolsa' });
  b.materials = [{ ...b.materials[0], reason: 'Ampolla abierta' }];
  ok(await s.confirm(b)); assert.equal(await s.stock(), 9); assert.equal(await s.stock(s.base), 10);
  assert.equal((await Prepaid.findById(s.prepaid._id)).applicationUses.length, 0);
});

test('el componente habitual configurado se propone y se traza cuando la receta no detalla ampollas', async () => {
  const s = await setup();
  s.record.followUps[0].recetaItems[0].serumComponents = []; await s.record.save();
  const b = s.body(); b.materials[0].quantityApplied = 0.5; b.materials[0].reason = 'Cantidad real del componente habitual';
  ok(await s.confirm(b)); const app = await CareApplication.findOne();
  assert.equal(app.dose.components[0].quantityApplied, 0.5); assert.equal(app.materials[0].waste, 0.5);
});

test('los lotes y sus vencimientos se conservan; la regla configurable puede impedir consumir un lote vencido', async () => {
  const s = await setup({ paid: false });
  await require('../models/InventoryLayer').updateMany({ product: s.component._id }, { $set: { lot: 'LOTE-A', expiryDate: H.docDate(-1) } });
  s.service.applicationConfig = { ...s.service.applicationConfig, expiryPolicy: 'block' }; await s.service.save();
  let b = s.body(); b.materials[0].lot = 'LOTE-A';
  assert.equal((await s.confirm(b)).statusCode, 400); assert.equal(await s.stock(), 10);
  s.service.applicationConfig = { ...s.service.applicationConfig, expiryPolicy: 'warn' }; await s.service.save();
  b = s.body(); b.materials[0].lot = 'LOTE-A';
  const app = ok(await s.confirm(b)).application; assert.ok(app.warnings.some((w) => /vencido/.test(w)));
  assert.equal((await CareApplication.findById(app._id)).materials[0].trace[0].lot, 'LOTE-A');
});

test('las aplicaciones quedan protegidas al editar o borrar el seguimiento y no exponen costos en su historial', async () => {
  const s = await setup(); ok(await s.confirm());
  const deleted = await H.runController(clinical.deleteFollowUp, s.req()); assert.equal(deleted.statusCode, 409);
  const edited = await H.runController(clinical.updateFollowUp, s.req({ descripcion: 'Quitar receta', recetaItems: [] }, 'admin'));
  assert.equal(edited.statusCode, 409, JSON.stringify(edited.payload));
  const history = await care.history(s.req()); assert.equal(history.length, 1);
  assert.equal(history[0].materials[0].cost, undefined); assert.equal(history[0].journalEntry, undefined);
  assert.equal(await s.stock(), 9);
});

// La FICHA es compartida entre empresas (historia única por paciente: la enfermera de
// una empresa pone el suero recetado aunque la ficha se haya abierto en la otra). Lo que
// NO se comparte son los materiales, las sesiones prepagadas y los cobros: eso es lo que
// se vigila aquí. Hasta el 26-12-2026 este test exigía un 404 de ficha, y ese filtro
// bloqueaba a Shiluv con pacientes cuya ficha se abrió en Dermazen.
test('no se puede confirmar ni consultar materiales de otra empresa aunque se conozcan sus identificadores', async () => {
  const s = await setup(); const other = await H.seedClinic();
  const foreign = H.mockReq(other.clinicId, other.userId, s.body(), { params: s.params, role: 'enfermero' });
  assert.ok((await H.runController(clinical.administerSerum, foreign)).statusCode >= 400, 'no usa la sesión ni los materiales ajenos');
  assert.equal(await CareApplication.countDocuments(), 0);
  const opts = await care.options(foreign);
  const ajenos = new Set([s.component, s.base, s.equipment, s.service].map((p) => String(p._id)));
  assert.ok(!(opts.products || []).some((p) => ajenos.has(String(p._id))), 'no ve el catálogo de la otra empresa');
  assert.equal((opts.prepaid || []).length, 0, 'ni sus sesiones prepagadas');
  assert.equal(await s.stock(), 10); assert.equal(await s.stock(s.base), 10); assert.equal(await s.stock(s.equipment), 10);
  const pending = ok(await H.runController(billing.list, H.mockReq(other.clinicId, other.userId)));
  assert.equal(pending.total, 0);
});

test('el doble envío simultáneo de la misma operación confirma una sola salida', async () => {
  const s = await setup(); const b = s.body(); const results = await Promise.all([s.confirm(b), s.confirm(b)]);
  results.forEach(ok); assert.equal(await CareApplication.countDocuments(), 1); assert.equal(await s.stock(), 9);
});

test('el paquete conserva el consumo por aplicación de sus servicios individuales sin gastar materiales al cobrar', async () => {
  const s = await setup({ paid: false });
  const pack = await H.makeProduct(s.clinicId, { name: 'Dos sesiones', category: 'servicio', unlimited: true,
    packageSessions: [{ product: s.service._id, quantity: 2 }] });
  ok(await s.sell([{ product: pack._id, quantity: 1 }]));
  const p = await Prepaid.findOne(); assert.equal(String(p.product), String(s.service._id));
  assert.equal(p.applicationPolicy.mode, 'application'); assert.equal(p.quantity, 2); assert.equal(await s.stock(), 10);
  ok(await s.confirm(s.body({ prepaid: String(p._id) }))); assert.equal(await s.stock(), 9);
});

test('una atención pendiente de cobro conserva su referencia aunque el servicio cambie luego al comportamiento anterior', async () => {
  const s = await setup({ paid: false }); const app = ok(await s.confirm()).application;
  await Product.updateOne({ _id: s.service._id }, { $set: { 'applicationConfig.mode': 'sale' } });
  ok(await s.sell([{ product: s.service._id, quantity: 1, applicationIds: [app._id] }]));
  assert.equal(await s.stock(), 9);
  assert.equal((await Prepaid.findOne()).applicationUses.length, 1);
});

test('ya no existe el atajo Aplicar: entregar sin bodega en el punto se rechaza y no mueve inventario', async () => {
  const s = await setup(); ok(await s.sell([{ product: s.component._id, quantity: 2, delivery: 'en_clinica' }]));
  const h = await PatientItem.findOne(); const controller = require('../controllers/patientController').applyPatientItem;
  const req = H.mockReq(s.clinicId, s.userId, { quantity: 1, warehouse: s.warehouse._id }, { role: 'cajero', params: { id: String(s.patient._id), itemId: String(h._id) } });
  req.path = '/aplicar'; // aunque llegara por la ruta vieja, solo se entrega
  const r = await H.runController(controller, req);
  assert.equal(r.statusCode, 400, 'sin punto con bodega no se elige bodega a mano'); assert.equal(await s.stock(), 10);
  assert.equal((await PatientItem.findById(h._id)).remaining, 2);
  const rutas = require('../routes/patients').stack.map((l) => l.route?.path).filter(Boolean);
  assert.ok(!rutas.some((p) => /aplicar$/.test(p)), 'la ruta /aplicar se quitó');
});

test('un componente puede combinar una unidad precancelada y otra de la clínica sin cobrar ni usar dos veces el pendiente', async () => {
  const s = await setup({ paid: false });
  s.record.followUps[0].recetaItems[0].serumComponents[0].quantity = 2; await s.record.save();
  s.service.includedComponents = { enabled: true, maxQuantity: 1, categories: [s.component.inventoryCategory] }; await s.service.save();
  ok(await s.sell([{ product: s.component._id, quantity: 1, delivery: 'en_clinica' }]));
  const b = s.body(); Object.assign(b.materials[0], { source: 'patient_pending', coveredQuantity: 1, quantityConsumed: 2 });
  const app = ok(await s.confirm(b)).application;
  assert.equal(app.pendingCharges.length, 0); assert.equal(await s.stock(), 8);
  assert.equal((await PatientItem.findOne()).remaining, 0);
  const m = (await CareApplication.findById(app._id)).materials[0]; assert.equal(m.coveredQuantity, 1); assert.equal(m.clinicQuantity, 2);
});

test('una unidad traída y otra de la clínica solo descuentan una; devolver físicamente restaura únicamente esa unidad', async () => {
  const s = await setup(); s.record.followUps[0].recetaItems[0].serumComponents[0].quantity = 2; await s.record.save();
  const b = s.body(); Object.assign(b.materials[0], { source: 'patient_brought', coveredQuantity: 1, quantityConsumed: 2 });
  const app = ok(await s.confirm(b)).application; assert.equal(await s.stock(), 9);
  await care.correct(s.req({ reason: 'Se registró por error; material intacto', returnUnused: true }, 'admin'), app._id);
  assert.equal(await s.stock(), 10);
  assert.equal((await Movement.findOne({ sourceRef: app._id, product: s.component._id, type: 'entrada' })).quantity, 1);
});

test('250 ml administrados de una bolsa de 500 descuentan un envase y dejan trazada la fracción desperdiciada', async () => {
  const s = await setup(); const app = ok(await s.confirm(s.body({ baseVolumeMl: 250 }))).application;
  const base = (await CareApplication.findById(app._id)).materials.find((m) => m.kind === 'base');
  assert.equal(base.quantityConsumed, 1); assert.equal(base.quantityApplied, 0.5); assert.equal(base.waste, 0.5);
  assert.equal(await s.stock(s.base), 9);
});

test('un componente fraccionado consume la presentación física configurada y conserva sus capas al devolverlo', async () => {
  const s = await setup();
  const bottle = await H.makeProduct(s.clinicId, { name: 'Frasco de 50 ml', supplyProfile: { kind: 'component', wholeUnits: false, contentsPerUnit: 50, contentUnit: 'ml' } });
  await kardex.receiveStock({ clinicId: s.clinicId, product: bottle._id, warehouse: s.warehouse._id, quantity: 5, unitCost: 10 });
  s.component.isComposite = true; s.component.composition = [{ product: bottle._id, quantity: 0.2 }]; await s.component.save();
  const app = ok(await s.confirm()).application;
  assert.equal(await s.stock(bottle), 4.8); assert.equal(await s.stock(), 10, 'el producto virtual conserva su resumen; no se crean salidas propias');
  const actual = await CareApplication.findById(app._id); assert.equal(String(actual.materials[0].inventoryParts[0].product), String(bottle._id));
  assert.equal(actual.materials[0].inventoryParts[0].quantityConsumed, 0.2);
  assert.equal((await care.history(s.req()))[0].materials[0].inventoryParts[0].cost, undefined);
  await care.correct(s.req({ reason: 'Registro equivocado; cantidad físicamente intacta', returnUnused: true }, 'admin'), app._id);
  assert.equal(await s.stock(bottle), 5);
});

test('un compuesto de dos ampollas usa el precancelado normalizado a ampollas sin duplicar la salida', async () => {
  const s = await setup(); const presentation = await H.makeProduct(s.clinicId, { code: 'PRES-TEST', name: 'Presentación de dos ampollas', isComposite: true,
    composition: [{ product: s.component._id, quantity: 2 }] });
  s.record.followUps[0].recetaItems[0].serumComponents[0].code = presentation.code;
  s.record.followUps[0].recetaItems[0].serumComponents[0].name = presentation.name; await s.record.save();
  ok(await s.sell([{ product: presentation._id, quantity: 1, delivery: 'en_clinica' }]));
  const holding = await PatientItem.findOne(); assert.equal(holding.quantity, 2);
  const b = s.body(); Object.assign(b.materials[0], { product: String(presentation._id), source: 'patient_pending' });
  ok(await s.confirm(b)); assert.equal(await s.stock(), 8); assert.equal((await PatientItem.findById(holding._id)).remaining, 0);
});

test('una cortesía autorizada para el servicio de la cita consume materiales sin generar otro cobro ni gastar prepagados', async () => {
  const s = await setup({ paid: false });
  s.service.applicationConfig = { ...s.service.applicationConfig, allowUnpaid: false }; await s.service.save();
  const serviceItem = await require('../models/AppointmentServiceItem').create({ clinic: s.clinicId, name: 'Servicio de agenda', slug: 'servicio-agenda', product: s.service._id });
  const appointment = await require('../models/Appointment').create({ clinic: s.clinicId, patient: s.patient._id,
    date: H.docDate(), startTime: '09:00', endTime: '10:00', status: 'confirmada', serviceItem: serviceItem._id, isCortesia: true, createdBy: s.userId });
  const result = ok(await s.confirm(s.body({ appointment: String(appointment._id) })));
  assert.equal((await CareApplication.findById(result.application._id)).serviceNoCharge, true);
  assert.equal(await s.stock(), 9); assert.equal(await Prepaid.countDocuments(), 0);
  const queue = ok(await H.runController(billing.list, H.mockReq(s.clinicId, s.userId)));
  assert.equal(queue.total, 0);
  assert.equal((await s.sell([{ product: s.service._id, quantity: 1, applicationIds: [result.application._id] }])).statusCode, 409);
});

test('la ficha del producto guarda la configuración desde la API y rechaza referencias ajenas sin alterar el stock', async () => {
  const s = await setup({ paid: false }); const productController = require('../controllers/productController');
  const request = (body) => H.mockReq(s.clinicId, s.userId, body, { params: { id: String(s.service._id) } });
  ok(await H.runController(productController.updateProduct, request({ applicationConfig: { ...s.service.applicationConfig,
    allowUnpaid: false, expiryPolicy: 'block' } })));
  const saved = await Product.findById(s.service._id); assert.equal(saved.applicationConfig.allowUnpaid, false);
  assert.equal(saved.applicationConfig.expiryPolicy, 'block'); assert.equal(saved.linkedItems.length, 1);
  const bad = await H.runController(productController.updateProduct, request({ applicationConfig: { mode: 'application',
    materials: [{ product: String(new mongoose.Types.ObjectId()), quantity: 1 }] } }));
  assert.equal(bad.statusCode, 400); assert.equal(await s.stock(), 10);
  const catalog = ok(await H.runController(productController.getSueroComponentes, H.mockReq(s.clinicId, s.userId)));
  assert.ok(catalog.some((p) => p.code === s.component.code), 'la clasificación del usuario ofrece el producto sin depender del nombre de su categoría');
});

test('un componente fuera de categoría se cobra aparte sin quitar cupo a los tres componentes incluidos', async () => {
  const s = await setup({ paid: false }); const outside = await H.makeProduct(s.clinicId, { code: 'EXTRA', name: 'Componente adicional', inventoryCategory: null });
  await kardex.receiveStock({ clinicId: s.clinicId, product: outside._id, warehouse: s.warehouse._id, quantity: 1, unitCost: 0 });
  s.record.followUps[0].recetaItems[0].serumComponents[0].quantity = 3;
  s.record.followUps[0].recetaItems[0].serumComponents.unshift({ code: outside.code, name: outside.name, quantity: 1 }); await s.record.save();
  s.service.includedComponents = { enabled: true, maxQuantity: 3, categories: [s.component.inventoryCategory] };
  s.service.applicationConfig = { ...s.service.applicationConfig, extraPolicy: 'pending_charge' }; await s.service.save();
  const b = s.body(); b.materials[0].index = 1; b.materials[0].quantityConsumed = 3;
  b.materials.unshift({ kind: 'component', index: 0, product: String(outside._id), quantityConsumed: 1 });
  const app = ok(await s.confirm(b)).application; assert.equal(app.pendingCharges.length, 1);
  assert.equal(String(app.pendingCharges[0].product), String(outside._id)); assert.equal(app.pendingCharges[0].quantity, 1);
});

test('activar otro servicio por aplicación no impide registrar un servicio que conserva consumo al cobrar', async () => {
  const s = await setup({ paid: false });
  const legacy = await H.makeProduct(s.clinicId, { name: 'Otro servicio con consumo al cobrar', category: 'servicio', unlimited: true,
    linkedItems: [{ product: s.component._id, quantity: 1 }] });
  const sale = ok(await s.sell([{ product: legacy._id, quantity: 2, prepaid: true }]));
  await comoVentaAntigua(s, sale); assert.equal(await s.stock(), 8);
  const p = await Prepaid.findOne({ sale: sale._id });
  const options = await care.options(s.req()); assert.equal(options.prepaid.find((o) => String(o._id) === String(p._id)).recordOnly, true);
  const b = s.body({ applicationService: String(legacy._id), prepaid: String(p._id), legacySale: String(sale._id), recordOnly: true,
    legacyReason: 'Se verificaron la venta y las dos ampollas ya descontadas', materials: [] });
  ok(await s.confirm(b)); assert.equal(await s.stock(), 8);
  assert.equal((await Prepaid.findById(p._id)).applicationUses.length, 1);
  assert.equal(await Movement.countDocuments({ sourceModel: 'CareApplication' }), 0);
  const bypass = s.body({ recordOnly: true, legacySale: String(sale._id), legacyReason: 'Intento' });
  assert.equal((await s.confirm(bypass)).statusCode, 400);
});

test('un tratamiento asociado avanza al confirmar la aplicación y retrocede con su corrección, no al cobrarla', async () => {
  const s = await setup({ paid: false }); const Treatment = require('../models/Treatment');
  const plan = await Treatment.create({ clinic: s.clinicId, patient: s.patient._id, name: 'Plan de aplicación',
    items: [{ product: s.service._id, quantity: 1, completed: 0 }], createdBy: s.userId });
  const sale = ok(await s.sell([{ product: s.service._id, quantity: 1, treatment: plan._id }]));
  assert.equal((await Treatment.findById(plan._id)).items[0].completed, 0);
  const p = await Prepaid.findOne({ sale: sale._id }); assert.equal(String(p.treatment), String(plan._id));
  const app = ok(await s.confirm(s.body({ prepaid: String(p._id) }))).application;
  assert.equal((await Treatment.findById(plan._id)).status, 'completado');
  await care.correct(s.req({ reason: 'Se registró equivocadamente' }), app._id);
  const saved = await Treatment.findById(plan._id); assert.equal(saved.items[0].completed, 0); assert.equal(saved.status, 'activo');
});

test('no se venden medias sesiones ni fracciones de presentaciones configuradas por envase completo', async () => {
  const s = await setup({ paid: false });
  assert.equal((await s.sell([{ product: s.service._id, quantity: 1.5 }])).statusCode, 400);
  assert.equal((await s.sell([{ product: s.base._id, quantity: 0.5, delivery: 'llevado' }])).statusCode, 400);
  assert.equal(await Prepaid.countDocuments(), 0); assert.equal(await s.stock(s.base), 10);
});

test('los pendientes de cobro encuentran el nombre completo de un paciente compartido creado en otra empresa', async () => {
  const s = await setup({ paid: false });
  await Patient.updateOne({ _id: s.patient._id }, { $set: { clinic: new mongoose.Types.ObjectId() } });
  ok(await s.confirm());
  const queue = ok(await H.runController(billing.list, H.mockReq(s.clinicId, s.userId, {}, { query: { search: 'Ana Prueba' } })));
  assert.equal(queue.total, 1);
});
