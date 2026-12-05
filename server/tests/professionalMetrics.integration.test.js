const test = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const ExcelJS = require('exceljs');
const H = require('./_integrationHelpers');
const ctrl = require('../controllers/professionalMetricsController');
const reports = require('../controllers/reportController');
const Clinic = require('../models/Clinic');
const User = require('../models/User');
const Patient = require('../models/Patient');
const Appointment = require('../models/Appointment');
const ClinicalRecord = require('../models/ClinicalRecord');
const Sale = require('../models/Sale');
const Rule = require('../models/CommissionRule');
const Posting = require('../models/CommissionPosting');
const { invalidateCompanyCache } = require('../utils/companies');

test.before(async () => { await H.startDb(); });
test.after(async () => { await H.stopDb(); invalidateCompanyCache(); });
test.beforeEach(async () => { await H.resetDb(); invalidateCompanyCache(); });
const oid = () => new mongoose.Types.ObjectId();
const when = (date) => new Date(`${date}T12:00:00-05:00`);
const range = { startDate: '2026-01-01', endDate: '2026-01-31' };

async function seed() {
  const { clinicId, userId } = await H.seedClinic();
  const branch = oid();
  const other = oid();
  const company = oid();
  await Clinic.create([
    { _id: clinicId, name: 'Central', company }, { _id: branch, name: 'Laboratorio', company }, { _id: other, name: 'Ajena', company: oid() },
  ]);
  invalidateCompanyCache();
  const doctor = await User.create({ name: 'Doctora', email: 'doc@t.com', password: 'secreto123', clinics: [{ clinic: clinicId, role: 'doctor' }, { clinic: branch, role: 'doctor' }] });
  const nurse = await User.create({ name: 'Enfermera', email: 'nurse@t.com', password: 'secreto123', clinics: [{ clinic: clinicId, role: 'enfermero' }] });
  const patient = await Patient.create({ clinic: other, firstName: 'Ana', lastName: 'Pérez' });
  const product = await H.makeProduct(clinicId, { name: 'Medicina', category: 'insumo', salePrice: 20 });
  const extra = await H.makeProduct(clinicId, { name: 'Otro producto', category: 'insumo', salePrice: 60 });
  const record = await ClinicalRecord.create({ clinic: other, patient: patient._id, followUps: [
    { fecha: when('2026-01-10'), createdBy: doctor._id, recetaItems: [{ product: product._id, name: 'Medicina', quantity: 3 }] },
    { fecha: when('2026-01-11'), createdBy: doctor._id, recetaItems: [{ product: product._id, name: 'Medicina', quantity: 1 }] },
    { fecha: when('2026-01-12'), createdBy: doctor._id, receta: 'Receta antigua en texto' },
  ] });
  for (const fu of record.followUps) await Appointment.create({ clinic: clinicId, patient: patient._id, doctor: doctor._id, date: fu.fecha, startTime: '10:00', status: 'completada', turns: [{ kind: 'doctor', user: doctor._id, status: 'completado', followUp: fu._id }] });
  const req = (query = {}, role = 'admin') => H.mockReq(clinicId, userId, {}, { role, query: { ...range, ...query } });
  const sale = async (overrides = {}) => Sale.create({
    clinic: clinicId, patient: patient._id, saleNumber: `V-${oid()}`, status: 'completada', paid: true,
    createdAt: when('2026-01-15'), createdBy: nurse._id, cashier: doctor._id, recommendedBy: nurse._id,
    items: [{ product: product._id, productName: 'Medicina', quantity: 2, unitPrice: 20, subtotal: 40, lineTotal: 40 }, { product: extra._id, productName: 'Otro producto', quantity: 1, unitPrice: 60, subtotal: 60, lineTotal: 60 }],
    subtotal: 100, taxAmount: 0, total: 100, ...overrides,
  });
  return { clinicId, branch, other, doctor, nurse, patient, product, extra, record, req, sale };
}

test('recetas por emisión: historial completo, compra posterior, parcial, crédito y anulaciones', async () => {
  const s = await seed();
  await s.sale({ createdAt: when('2026-02-10'), paid: false, balance: 20, receta: { followUp: s.record.followUps[0]._id, doctor: s.doctor._id, fecha: s.record.followUps[0].fecha } });
  await s.sale({ status: 'anulada', receta: { followUp: s.record.followUps[1]._id, doctor: s.doctor._id } });
  const r = await H.runController(ctrl.activity, s.req({ doctor: String(s.doctor._id) }));
  assert.equal(r.statusCode, 200, JSON.stringify(r.payload));
  assert.equal(r.payload.summary.recipes, 3, 'cuenta también recetas antiguas y texto libre');
  assert.equal(r.payload.summary.soldRecipes, 1);
  assert.equal(r.payload.summary.paidRecipes, 0);
  assert.equal(r.payload.summary.pendingRecipes, 2);
  const recipe = r.payload.recipes.items.find((r) => r.id === String(s.record.followUps[0]._id));
  assert.equal(recipe.professional, 'Doctora');
  assert.equal(recipe.status, 'Con saldo pendiente');
  assert.equal(recipe.coverage, 'Parcial / modificada');
  assert.deepEqual(recipe.clinics, ['Central'], 'la sucursal donde se abrió la ficha no es la de la receta');
  assert.equal(recipe.sales[0].balance, 20);
  assert.equal(r.payload.summary.recommendations, 0, 'la recomendación pertenece a la enfermera, no a la doctora');
});

test('recomendaciones de enfermería: reglas por producto, cálculo compartido y contabilización', async () => {
  const s = await seed();
  const sale = await s.sale();
  await s.sale({ status: 'anulada' });
  await Rule.create({ clinic: s.clinicId, name: 'Solo medicina', targetType: 'user', user: s.nurse._id, triggers: ['sale', 'recommendation'], service: s.product._id, amountType: 'fixed', amount: 3 });
  await Posting.create({ clinic: s.clinicId, start: when('2026-01-01'), end: when('2026-01-31'), byUser: [{ userId: s.nurse._id }] });
  const r = await H.runController(ctrl.activity, s.req({ area: 'enfermeria', doctor: String(s.nurse._id) }));
  assert.equal(r.statusCode, 200, JSON.stringify(r.payload));
  assert.equal(r.payload.summary.recommendations, 1);
  assert.equal(r.payload.summary.recommendedSales, 100);
  assert.equal(r.payload.summary.recommendationCommission, 6, 'solo el producto de la regla; no duplica la condición venta');
  assert.equal(r.payload.recommendations.items[0].professional, 'Enfermera');
  assert.equal(r.payload.recommendations.items[0].cashier, 'Doctora');
  assert.equal(r.payload.commissions.items[0].posting, 'Período contabilizado');
  assert.equal(r.payload.commissions.items[0].saleId, String(sale._id));
  assert.equal(r.payload.commissions.items[0].ruleName, 'Solo medicina');
});

test('sin regla se ve la recomendación; marketing no recibe importes de comisión', async () => {
  const s = await seed();
  await s.sale();
  const admin = (await H.runController(ctrl.activity, s.req({ area: 'enfermeria' }))).payload;
  assert.equal(admin.recommendations.items[0].hasRule, false);
  assert.equal(admin.recommendations.items[0].commission, 0);
  const marketing = (await H.runController(ctrl.activity, s.req({ area: 'enfermeria' }, 'marketing'))).payload;
  assert.equal(marketing.canSeeCommissions, false);
  assert.equal(marketing.recommendations.items[0].commission, null);
  assert.equal(marketing.summary.recommendationCommission, null);
  assert.deepEqual(marketing.commissions.items, []);
});

test('el reporte respeta la reserva de consultas de terapeuta en JSON y mantiene los totales', async () => {
  const s = await seed();
  await ClinicalRecord.updateOne({ _id: s.record._id }, { $set: { 'followUps.0.createdByRole': 'terapeuta', 'followUps.0.receta': 'Contenido reservado' } });
  const r = (await H.runController(ctrl.activity, s.req({}, 'marketing'))).payload;
  assert.equal(r.summary.recipes, 3);
  const hidden = r.recipes.items.find((r) => r.id === String(s.record.followUps[0]._id));
  assert.equal(hidden.redacted, true);
  assert.equal(hidden.legacyText, '');
  assert.deepEqual(hidden.items, []);
  const admin = (await H.runController(ctrl.activity, s.req())).payload;
  assert.equal(admin.recipes.items.find((r) => r.id === hidden.id).legacyText, 'Contenido reservado');
});

test('sucursal, permisos, profesionales inactivos y recetas sin sucursal identificable', async () => {
  const s = await seed();
  await User.updateOne({ _id: s.nurse._id }, { $set: { active: false } });
  const opts = await H.runController(ctrl.options, s.req({ area: 'enfermeria' }));
  assert.equal(opts.payload[0].active, false, 'permite consultar la actividad histórica');
  const clinics = await H.runController(ctrl.clinics, s.req());
  assert.deepEqual(clinics.payload.map((c) => c.name).sort(), ['Central', 'Laboratorio']);
  assert.equal((await H.runController(ctrl.activity, s.req({ clinic: String(s.other) }))).statusCode, 403);
  assert.equal((await H.runController(ctrl.activity, s.req({ doctor: 'no-es-id' }))).statusCode, 400);
  assert.equal((await H.runController(ctrl.activity, s.req({ endDate: '2026-02-30' }))).statusCode, 400);
  await s.sale({ clinic: s.branch });
  const central = (await H.runController(ctrl.activity, s.req({ area: 'enfermeria', clinic: String(s.clinicId) }))).payload;
  assert.equal(central.recommendations.total, 0);
  await ClinicalRecord.updateOne({ _id: s.record._id }, { $push: { followUps: { fecha: when('2026-01-25'), createdBy: s.doctor._id, receta: 'Sin cita' } } });
  const result = (await H.runController(ctrl.activity, s.req())).payload;
  assert.equal(result.summary.recipes, 3);
  assert.equal(result.unscopedRecipes, 1);
});

test('receta vendida en otra sede: no aparece como pendiente ni expone la venta fuera del filtro', async () => {
  const s = await seed();
  await s.sale({ clinic: s.branch, receta: { followUp: s.record.followUps[0]._id, doctor: s.doctor._id } });
  const r = (await H.runController(ctrl.activity, s.req({ clinic: String(s.clinicId) }))).payload;
  const recipe = r.recipes.items.find((r) => r.id === String(s.record.followUps[0]._id));
  assert.equal(recipe.status, 'Pagada');
  assert.equal(recipe.hiddenSales, 1);
  assert.deepEqual(recipe.sales, []);
  assert.equal(r.summary.soldRecipes, 1);
});

test('paginación conserva totales y Excel exporta todas las recomendaciones y reglas', async () => {
  const s = await seed();
  const first = await s.sale();
  const rows = Array.from({ length: 54 }, (_, i) => ({ ...first.toObject(), _id: oid(), saleNumber: `EXTRA-${i}` }));
  await Sale.collection.insertMany(rows);
  const r = (await H.runController(ctrl.activity, s.req({ area: 'enfermeria', page: '2' }))).payload;
  assert.equal(r.recommendations.total, 55);
  assert.equal(r.recommendations.items.length, 5);
  assert.equal(r.summary.recommendedSales, 5500);
  const { res, state: excel } = H.mockRes();
  const finished = new Promise((resolve, reject) => { res.on('finish', resolve); res.on('error', reject); });
  await ctrl.excel(s.req({ area: 'enfermeria', page: '2' }), res);
  await finished;
  assert.equal(excel.statusCode, 200);
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(excel.payload);
  const sheet = wb.getWorksheet('Recomendaciones');
  assert.ok(sheet);
  assert.equal(sheet.getRows(1, sheet.rowCount).filter((row) => row.values.includes('EXTRA-53')).length, 1);
  assert.ok(wb.getWorksheet('Comisiones recomendación'));
});

test('atenciones de enfermería: solo servicios de enfermería y profesionales que completaron su turno', async () => {
  const s = await seed();
  const medicalService = oid();
  const nursingService = oid();
  await Appointment.create({ clinic: s.clinicId, patient: s.patient._id, date: when('2026-01-18'), startTime: '09:00', status: 'completada', doctor: s.doctor._id,
    serviceItem: medicalService, serviceName: 'Consulta', additionalServices: [{ serviceItem: nursingService, name: 'Terapia' }], agreedValue: 100,
    serviceAttendants: [{ serviceItem: medicalService, kind: 'doctor', doctors: [s.doctor._id] }, { serviceItem: nursingService, kind: 'enfermeria' }],
    turns: [{ kind: 'doctor', user: s.doctor._id, status: 'completado' }, { kind: 'enfermeria', user: s.nurse._id, status: 'completado' }, { kind: 'enfermeria', user: oid(), status: 'omitido' }],
  });
  const r = await H.runController(reports.doctorServices, s.req({ area: 'enfermeria', doctor: String(s.nurse._id) }));
  assert.equal(r.statusCode, 200, JSON.stringify(r.payload));
  assert.equal(r.payload.doctores.length, 1);
  assert.equal(r.payload.doctores[0].doctor, 'Enfermera');
  assert.equal(r.payload.doctores[0].servicios, 1);
  assert.equal(r.payload.doctores[0].porServicio[0].servicio, 'Terapia');
  assert.equal(r.payload.totales.citas, 1);
});

test('dos enfermeros en una visita: cada uno cuenta su servicio y el total filtrado corresponde a su trabajo', () => {
  const { construirMetricas } = require('../utils/metricasDoctores');
  const a = { _id: oid(), name: 'Ana' };
  const b = { _id: oid(), name: 'Berta' };
  const sa = oid();
  const sb = oid();
  const apt = { _id: oid(), date: when('2026-01-10'), serviceItem: sa, serviceName: 'Terapia A', additionalServices: [{ serviceItem: sb, name: 'Terapia B' }],
    serviceAttendants: [{ serviceItem: sa, kind: 'enfermeria' }, { serviceItem: sb, kind: 'enfermeria' }],
    turns: [{ kind: 'enfermeria', user: a, status: 'completado', serviceItem: sa }, { kind: 'enfermeria', user: b, status: 'completado', serviceItem: sb }],
    _atendido: { porServicio: { [sa]: 30, [sb]: 70 }, servicios: 100 },
  };
  const result = construirMetricas([apt], { area: 'enfermeria', doctor: String(a._id) });
  assert.deepEqual(result.totales, { citas: 1, servicios: 1, valor: 30 });
  assert.deepEqual(result.doctores[0].porServicio.map((s) => s.servicio), ['Terapia A']);
  assert.equal(result.doctores[0].detalle[0].sinDetalle, false);
});
