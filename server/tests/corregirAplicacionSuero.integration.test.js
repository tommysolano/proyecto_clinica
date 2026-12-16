/**
 * CORREGIR UNA APLICACIÓN DE SUERO (16-12-2026, pedido de enfermería). Se puso bien y se
 * anotó mal (el cloruro, una ampolla…): se corrige en un paso, sin deshacer ni volver a
 * registrar. El inventario termina con lo que se usó de verdad, se conserva quién la puso y
 * a qué hora, y queda escrito qué decía antes. Ver `rectify` en services/careApplications.js.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const H = require('./_integrationHelpers');
const Appointment = require('../models/Appointment');
const CareApplication = require('../models/CareApplication');
const ClinicalRecord = require('../models/ClinicalRecord');
const Patient = require('../models/Patient');
const Prepaid = require('../models/PrepaidService');
const PatientItem = require('../models/PatientItem');
const Product = require('../models/Product');
const User = require('../models/User');
const kardex = require('../utils/kardex');
const clinical = require('../controllers/clinicalRecordController');
const appt = require('../controllers/appointmentController');
const sales = require('../controllers/saleController');

test.before(H.startDb); test.after(H.stopDb); test.beforeEach(H.resetDb);
const ok = (r) => { assert.ok(r.statusCode < 400, JSON.stringify(r.payload)); return r.payload; };
const nuevoId = () => new mongoose.Types.ObjectId().toString();

async function setup({ quantity = 1, volumenRecetado = null } = {}) {
  const { clinicId, userId } = await H.seedClinic();
  const warehouse = await H.defaultWarehouse(clinicId);
  const patient = await Patient.create({ clinic: clinicId, firstName: 'Ana', lastName: 'Prueba' });
  const crear = (name) => User.create({ name, email: `${name.toLowerCase()}@t.com`, password: 'secreto123', clinics: [{ clinic: clinicId, role: 'enfermero' }] });
  const enfermera = await crear('Karla'); const otra = await crear('Rosa');
  const ampolla = await H.makeProduct(clinicId, { code: 'AMP', name: 'HEPATICA', purchasePrice: 2 });
  const reemplazo = await H.makeProduct(clinicId, { code: 'AMP2', name: 'R7', purchasePrice: 3 });
  const base = (ml) => H.makeProduct(clinicId, { name: `Cloruro ${ml}`, purchasePrice: 1,
    supplyProfile: { kind: 'base', wholeUnits: true, contentsPerUnit: ml, contentUnit: 'ml' } });
  const b250 = await base(250); const b500 = await base(500);
  for (const p of [ampolla, b250, b500]) await kardex.receiveStock({ clinicId, product: p._id,
    warehouse: warehouse._id, quantity: 10, unitCost: p.purchasePrice });
  const service = await H.makeProduct(clinicId, { code: 'STSU01', name: 'SUEROTERAPIAS', category: 'servicio', unlimited: true,
    applicationConfig: { mode: 'application', allowUnpaid: true, requireBase: true, requireAssignedWarehouse: true,
      baseProducts: [String(b250._id), String(b500._id)], materials: [] } });
  const record = await ClinicalRecord.create({ clinic: clinicId, patient: patient._id, createdBy: userId,
    followUps: [{ createdBy: userId, descripcion: 'Consulta', recetaItems: [{ name: 'Suero hepático', isSerum: true, quantity,
      serumBase: { name: 'Cloruro', volumeMl: volumenRecetado }, serumComponents: [{ code: 'AMP', name: 'HEPATICA', quantity: 2 }] }] }] });
  const fu = record.followUps[0];
  const svc = await require('../models/AppointmentServiceItem').create({ clinic: clinicId, name: 'Sueroterapia', slug: 'suero', product: service._id });
  const cita = await Appointment.create({ clinic: clinicId, patient: patient._id, date: H.docDate(), startTime: '09:00', status: 'asistida',
    createdBy: userId, serviceItem: svc._id, applicationWarehouse: warehouse._id, applicationWarehouseAssignedBy: userId,
    currentTurnKind: 'enfermeria', currentTurnUser: enfermera._id,
    turns: [{ kind: 'enfermeria', user: enfermera._id, assignedBy: userId, startedAt: new Date(Date.now() - 60000), serumFollowUp: fu._id }] });
  const params = { patientId: String(patient._id), followUpId: String(fu._id), itemId: String(fu.recetaItems[0]._id) };
  const req = (body, { user = enfermera, role = 'enfermero', extra = {} } = {}) => ({
    ...H.mockReq(clinicId, user._id, body, { role, params: { ...params, ...extra } }), user: { _id: user._id, name: user.name } });
  const puesto = (patch = {}) => ({ operationId: nuevoId(), appointment: String(cita._id), baseVolumeMl: null, ...patch });
  const administrar = (patch) => H.runController(clinical.administerSerum, req(puesto(patch)));
  const corregir = (app, patch = {}, quien) => H.runController(clinical.correctSerumAdministration,
    req(puesto(patch), { ...quien, extra: { applicationId: String(app) } }));
  const dosis = async () => (await ClinicalRecord.findById(record._id)).followUps.id(fu._id).recetaItems[0].administrations;
  const stock = async (p) => (await Product.findById(p._id)).stock;
  const terminar = () => H.runController(appt.nurseComplete, { ...req({}), params: { id: String(cita._id) } });
  const vender = (items) => H.runController(sales.createSale, H.mockReq(clinicId, userId, { patient: patient._id,
    paymentMethod: 'efectivo', warehouse: warehouse._id, items }));
  return { clinicId, userId, patient, enfermera, otra, ampolla, reemplazo, b250, b500, service, record, cita, params,
    req, puesto, administrar, corregir, dosis, stock, terminar, vender };
}

test('corregir el cloruro que faltó: sale la bolsa una vez y las ampollas NO salen dos veces', async () => {
  const s = await setup();
  const app = ok(await s.administrar()).application._id;
  assert.equal(await s.stock(s.ampolla), 8); assert.equal(await s.stock(s.b250), 10);
  const [antes] = await s.dosis();

  ok(await s.corregir(app, { baseVolumeMl: 250, reason: 'No puse el cloruro' }));
  assert.equal(await s.stock(s.ampolla), 8); assert.equal(await s.stock(s.b250), 9);
  const lista = await s.dosis();
  assert.equal(lista.length, 1); const [d] = lista;
  assert.equal(d.baseVolumeMl, 250);
  assert.equal(d.at.getTime(), antes.at.getTime(), 'la hora en que se puso no cambia');
  assert.equal(String(d.by), String(s.enfermera._id)); assert.equal(d.byName, 'Karla');
  assert.equal(d.corrections.length, 1);
  assert.equal(d.corrections[0].before, 'Suero hepático (HEPATICA ×2), sin cloruro anotado');
  assert.equal(d.corrections[0].reason, 'No puse el cloruro');
  const [vieja, nueva] = await Promise.all([CareApplication.findById(app), CareApplication.findById(d.careApplication)]);
  assert.equal(vieja.status, 'voided'); assert.equal(String(vieja.correction.replacedBy), String(nueva._id));
  assert.equal(nueva.status, 'confirmed'); assert.equal(String(nueva.replaces), String(vieja._id));
  assert.ok((await H.assertLedgerBalanced(s.clinicId)).balanced);

  // Y se puede volver a corregir: se conservan las dos.
  ok(await s.corregir(nueva._id, { baseVolumeMl: 500 }));
  assert.equal(await s.stock(s.b250), 10); assert.equal(await s.stock(s.b500), 9); assert.equal(await s.stock(s.ampolla), 8);
  assert.equal((await s.dosis())[0].corrections.length, 2);
  assert.ok((await H.assertLedgerBalanced(s.clinicId)).balanced);
});

test('corregir la ampolla: vuelve la equivocada y sale la que se puso, aunque no haya stock', async () => {
  const s = await setup();
  const app = ok(await s.administrar({ baseVolumeMl: 250 })).application._id;
  const r = ok(await s.corregir(app, { baseVolumeMl: 250, components: [
    { code: 'AMP', name: 'HEPATICA', quantityApplied: 2, substituteProduct: String(s.reemplazo._id) }] }));
  assert.equal(await s.stock(s.ampolla), 10); assert.equal(await s.stock(s.b250), 9); assert.equal(await s.stock(s.reemplazo), -2);
  // Faltante: al corregirla otra vez el déficit se cierra, no queda colgado.
  ok(await s.corregir(r.application._id, { baseVolumeMl: 250 }));
  assert.equal(await s.stock(s.ampolla), 8); assert.equal(await s.stock(s.reemplazo), 0);
  assert.ok((await H.assertLedgerBalanced(s.clinicId)).balanced);
});

test('con el turno ya cerrado también se corrige el parte de enfermería, sin tocar lo demás', async () => {
  const s = await setup();
  const app = ok(await s.administrar()).application._id;
  ok(await s.terminar());
  const parte = async () => (await ClinicalRecord.findById(s.record._id)).followUps.find((f) => f.kind === 'enfermeria');
  assert.equal((await parte()).observaciones, 'Se aplicó: Suero hepático (HEPATICA ×2).');
  assert.equal((await Appointment.findById(s.cita._id)).status, 'completada');

  ok(await s.corregir(app, { baseVolumeMl: 250 }));
  const p = await parte();
  assert.equal(p.observaciones, 'Se aplicó: Suero hepático (Cloruro 250 ml + HEPATICA ×2).');
  assert.equal(p.aplicaciones.length, 1); assert.equal(p.aplicaciones[0].baseVolumeMl, 250);
  const cita = await Appointment.findById(s.cita._id);
  assert.equal(cita.status, 'completada'); assert.equal(cita.turns[0].status, 'completado');
});

test('solo quien la registró o administración; si corrige administración, la puso quien la puso', async () => {
  const s = await setup();
  const app = ok(await s.administrar()).application._id;
  assert.equal((await s.corregir(app, { baseVolumeMl: 250 }, { user: s.otra })).statusCode, 403);
  assert.equal(await s.stock(s.b250), 10); assert.equal((await s.dosis()).length, 1);
  const r = ok(await s.corregir(app, { baseVolumeMl: 250 }, { user: s.otra, role: 'admin' }));
  const [d] = await s.dosis();
  assert.equal(d.byName, 'Karla'); assert.equal(d.corrections[0].byName, 'Rosa');
  ok(await s.corregir(r.application._id, { baseVolumeMl: 500 })); // Karla puede seguir corrigiéndola
});

test('doble clic y dos correcciones a la vez dejan una sola aplicación', async () => {
  const s = await setup();
  const app = ok(await s.administrar()).application._id;
  const operationId = nuevoId();
  const mismas = await Promise.all([s.corregir(app, { operationId, baseVolumeMl: 250 }), s.corregir(app, { operationId, baseVolumeMl: 250 })]);
  mismas.forEach(ok);
  assert.equal((await s.dosis()).length, 1); assert.equal(await s.stock(s.b250), 9); assert.equal(await s.stock(s.ampolla), 8);
  const actual = (await s.dosis())[0].careApplication;
  const distintas = await Promise.all([s.corregir(actual, { baseVolumeMl: 500 }), s.corregir(actual, { baseVolumeMl: 250 })]);
  assert.equal(distintas.filter((r) => r.statusCode < 400).length, 1);
  assert.equal(distintas.find((r) => r.statusCode >= 400).statusCode, 409);
  assert.equal((await s.dosis()).length, 1);
  assert.equal(await s.stock(s.b250) + await s.stock(s.b500), 19); assert.equal(await s.stock(s.ampolla), 8);
  assert.equal(await CareApplication.countDocuments({ status: 'confirmed' }), 1);
});

test('una corrección inválida no toca nada: ni la dosis, ni el inventario', async () => {
  const s = await setup();
  const app = ok(await s.administrar({ baseVolumeMl: 250 })).application._id;
  assert.equal((await s.corregir(app, { components: [
    { code: 'AMP', name: 'HEPATICA', quantityApplied: 2, substituteProduct: nuevoId() }] })).statusCode, 400);
  await Appointment.updateOne({ _id: s.cita._id }, { $set: { applicationWarehouse: null } });
  assert.ok((await s.corregir(app, { baseVolumeMl: 500 })).statusCode >= 400, 'falla a mitad: la anulación también se revierte');
  assert.equal((await s.dosis()).length, 1); assert.equal((await CareApplication.findById(app)).status, 'confirmed');
  assert.equal(await s.stock(s.ampolla), 8); assert.equal(await s.stock(s.b250), 9); assert.equal(await s.stock(s.b500), 10);
});

test('cobrada después de aplicarse: la corrección conserva su venta y su sesión, no queda por cobrar', async () => {
  const s = await setup({ quantity: 2 });
  ok(await s.vender([{ product: s.ampolla._id, quantity: 2, delivery: 'en_clinica' }]));
  const app = ok(await s.administrar()).application._id;
  assert.equal((await PatientItem.findOne({ product: s.ampolla._id })).remaining, 0);
  const venta = ok(await s.vender([{ product: s.service._id, quantity: 1, applicationIds: [String(app)] }]));
  const r = ok(await s.corregir(app, { baseVolumeMl: 250 }));
  const nueva = await CareApplication.findById(r.application._id);
  assert.equal(String(nueva.sale), String(venta._id)); assert.ok(nueva.prepaid);
  const sesion = await Prepaid.findById(nueva.prepaid);
  assert.deepEqual(sesion.applicationUses.filter((u) => !u.voidedAt).map((u) => String(u.application)), [String(nueva._id)]);
  assert.equal((await PatientItem.findOne({ product: s.ampolla._id })).remaining, 0);
  assert.equal(await s.stock(s.ampolla), 8); assert.equal(await s.stock(s.b250), 9);
});

test('con dos sueros en la receta, el que acaba de poner sigue a la vista para corregirlo', async () => {
  const s = await setup();
  await ClinicalRecord.updateOne({ _id: s.record._id }, { $push: { 'followUps.0.recetaItems': { name: 'Otro suero', isSerum: true, quantity: 1 } } });
  ok(await s.administrar());
  const ver = async (user) => ok(await H.runController(clinical.getFollowUpsByAppointment,
    { ...s.req({}, { user }), params: { appointmentId: String(s.cita._id) } })).followUps[0].recetaItems;
  assert.deepEqual((await ver(s.enfermera)).map((i) => i.name), ['Suero hepático', 'Otro suero']);
  assert.ok((await ver(s.enfermera))[0].administrations[0].careApplication);
  assert.deepEqual((await ver(s.otra)).map((i) => i.name), ['Otro suero']);
});
