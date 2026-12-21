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
const Invoice = require('../models/Invoice');
const invoice = (sale, overrides = {}) => Invoice.create({ clinic: sale.clinic, sale: sale._id, estab: '1', ptoEmi: '9', secuencial: '123', ambiente: '2', fechaEmision: '15/01/2026', claveAcceso: String(oid()), estado: 'AUTORIZADO', ...overrides });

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
  assert.equal(sheet.getRows(1, sheet.rowCount).filter((row) => row.values.includes('Sin factura emitida')).length, 55);
  assert.equal(sheet.getRows(1, sheet.rowCount).filter((row) => row.values.includes('EXTRA-53')).length, 0);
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
  assert.deepEqual(result.totales, { citas: 1, servicios: 1, valor: 30, sinValor: 0 });
  assert.deepEqual(result.doctores[0].porServicio.map((s) => s.servicio), ['Terapia A']);
  assert.equal(result.doctores[0].detalle[0].sinDetalle, false);
});

test('ranking distingue pacientes atendidos únicos, compradores y atendidos que compraron', async () => {
  const s = await seed();
  const nonBuyer = await Patient.create({ clinic: s.clinicId, firstName: 'Sin compra', lastName: 'Paciente' });
  const oldBuyer = await Patient.create({ clinic: s.clinicId, firstName: 'Atención anterior', lastName: 'Paciente' });
  const visit = (patient, overrides = {}) => Appointment.create({ clinic: s.clinicId, patient, doctor: s.doctor._id,
    date: when('2026-01-20'), startTime: '10:00', status: 'completada', ...overrides });
  await visit(nonBuyer._id);
  await visit(oldBuyer._id, { date: when('2025-12-20') });
  for (const status of ['pendiente', 'cancelada', 'no_asistio']) await visit(oid(), { status });
  await visit(oid(), { clinic: s.other });
  await visit(oid(), { status: 'confirmada', turns: [{ kind: 'doctor', user: s.doctor._id, status: 'pendiente' }] });
  await s.sale({ receta: { followUp: s.record.followUps[0]._id } });
  const record = await ClinicalRecord.create({ clinic: s.clinicId, patient: oldBuyer._id, followUps: [{
    fecha: when('2025-12-20'), createdBy: s.doctor._id, recetaItems: [{ product: s.product._id, name: 'Medicina', quantity: 2 }],
  }] });
  await s.sale({ patient: oldBuyer._id, receta: { followUp: record.followUps[0]._id } });
  let p = (await H.runController(ctrl.activity, s.req())).payload.productSales;
  const doctor = p.byDoctor.find((r) => r.id === String(s.doctor._id));
  assert.equal(doctor.attendedPatients, 2, 'tres visitas de la misma persona cuentan una vez; incluye paciente sin receta ni compra');
  assert.equal(doctor.patients, 2, 'incluye comprador atendido antes del período');
  assert.equal(doctor.attendedBuyers, 1);
  p = (await H.runController(ctrl.activity, s.req({ product: String(s.extra._id) }))).payload.productSales;
  assert.equal(p.byDoctor[0].attendedPatients, 2, 'filtrar producto conserva la base de pacientes atendidos');
  assert.equal(p.byDoctor[0].attendedBuyers, 0);
});

test('ranking incluye enfermería sin compras y solo turnos completados', async () => {
  const s = await seed();
  await Appointment.create({ clinic: s.clinicId, patient: s.patient._id, date: when('2026-01-20'), startTime: '10:00', status: 'confirmada', turns: [
    { kind: 'enfermeria', user: s.nurse._id, status: 'completado' },
    { kind: 'doctor', user: s.doctor._id, status: 'pendiente' },
  ] });
  const p = (await H.runController(ctrl.activity, s.req({ area: 'enfermeria' }))).payload.productSales;
  assert.equal(p.byDoctor.length, 1);
  assert.equal(p.byDoctor[0].attendedPatients, 1);
  assert.equal(p.byDoctor[0].attendedBuyers, 0);
  assert.equal(p.byDoctor[0].patients, 0);
});

test('orden de compras se aplica antes de paginar; filtros de día y semana', async () => {
  const s = await seed();
  const first = await s.sale({ createdAt: when('2026-01-05'), receta: { followUp: s.record.followUps[0]._id } });
  await Sale.collection.insertMany(Array.from({ length: 54 }, (_, i) => ({ ...first.toObject(), _id: oid(), saleNumber: `SORT-${i}`,
    date: when('2026-01-11'), items: [{ product: s.product._id, productName: 'Medicina', quantity: i + 3, subtotal: (i + 3) * 20, lineTotal: (i + 3) * 20 }], total: (i + 3) * 20,
  })));
  for (const field of ['quantity', 'total']) {
    const p = (await H.runController(ctrl.activity, s.req({ productSort: `${field}-desc`, page: '2' }))).payload.productSales;
    assert.equal(p.items.length, 5);
    assert.deepEqual(p.items.map((r) => r.quantity), [6, 5, 4, 3, 2]);
  }
  const oldest = (await H.runController(ctrl.activity, s.req({ productSort: 'date-asc' }))).payload.productSales;
  assert.equal(String(oldest.items[0].saleId), String(first._id));
  const daily = (await H.runController(ctrl.activity, s.req({ startDate: '2026-01-11', endDate: '2026-01-11' }))).payload.productSales;
  assert.equal(daily.total, 54);
  const weekly = (await H.runController(ctrl.activity, s.req({ startDate: '2026-01-05', endDate: '2026-01-11' }))).payload.productSales;
  assert.equal(weekly.total, 55);
});

test('suero recetado, vendido y aplicado: una dosis aplicada y la venta del doctor aparte; sin copia de enfermería', async () => {
  const s = await seed();
  s.record.followUps.push({ fecha: when('2025-12-20'), createdBy: s.doctor._id, recetaItems: [{
    product: s.extra._id, name: 'Suero', isSerum: true, quantity: 3,
    administrations: [{ at: when('2026-01-15'), by: s.nurse._id, byName: 'Enfermera' }],
    noAplicaciones: [{ at: when('2026-01-16'), by: s.nurse._id, reason: 'No se pudo canalizar' }],
  }] });
  const fu = s.record.followUps[s.record.followUps.length - 1];
  s.record.followUps.push({ fecha: when('2026-01-15'), createdBy: s.nurse._id, aplicaciones: [{ itemName: 'Suero', at: when('2026-01-15'), estado: 'aplicado', by: s.nurse._id }] });
  await s.record.save();
  await Appointment.create({ clinic: s.clinicId, patient: s.patient._id, date: when('2026-01-15'), startTime: '10:00',
    turns: [{ kind: 'enfermeria', user: s.nurse._id, serumFollowUp: fu._id, status: 'completado' }], status: 'completada' });
  await s.sale({ receta: { followUp: fu._id }, items: [{ product: s.extra._id, productName: 'Suero', quantity: 3, unitPrice: 60, subtotal: 180, lineTotal: 180 }], total: 180 });
  const p = (await H.runController(ctrl.activity, s.req())).payload.productSales;
  assert.equal(p.serums.count, 1, '3 recetados y vendidos, pero solo uno aplicado');
  // dic-2026: lo vendido de su receta es venta del doctor; las dosis se cuentan aparte.
  assert.equal(p.summary.quantity, 3, 'los 3 sueros vendidos son venta de quien los recetó');
  assert.equal(p.summary.total, 180);
  assert.equal(p.items[0].kind, 'Suero');
  assert.equal(p.items[0].professionalId, String(s.doctor._id));
  assert.equal(p.summary.unattributedUnits, 0);
  assert.equal(p.serums.items[0].professionalId, String(s.doctor._id));
  assert.equal(p.serums.items[0].appliedBy, 'Enfermera');
  assert.equal(p.byDoctor[0].serumApplications, 1);
  assert.equal(p.byDoctor[0].serumPatients, 1);
  assert.equal(p.serums.trend[0].serumApplications, 1);
  const pending = (await H.runController(ctrl.activity, s.req({ startDate: '2026-01-16', endDate: '2026-01-16' }))).payload.productSales;
  assert.equal(pending.serums.count, 0, 'intento fallido no cuenta');
  const nurse = (await H.runController(ctrl.activity, s.req({ area: 'enfermeria' }))).payload.productSales;
  assert.equal(nurse.serums.count, 0, 'la copia de enfermería no atribuye otra receta');
  const { res, state } = H.mockRes();
  const done = new Promise((resolve, reject) => { res.on('finish', resolve); res.on('error', reject); });
  await ctrl.excel(s.req(), res); await done;
  const wb = new ExcelJS.Workbook(); await wb.xlsx.load(state.payload);
  const sheet = wb.getWorksheet('Sueros aplicados');
  assert.equal(sheet.getRows(1, sheet.rowCount).filter((r) => r.values.includes('Suero') && r.values.includes('Doctora')).length, 1);
  assert.ok(wb.getWorksheet('Ranking productos por doctor').getRows(1, 15).some((r) => r.values.includes('Sueros aplicados')));
});

test('aplicaciones modernas: deduplica por aplicación y excluye anuladas, desperdicios, otras sucursales y fechas', async () => {
  const s = await seed();
  const CareApplication = require('../models/CareApplication');
  const itemId = oid();
  const followUpId = oid();
  const make = (overrides = {}) => CareApplication.create({ clinic: s.clinicId, patient: s.patient._id, record: s.record._id,
    followUp: followUpId, item: itemId, operationId: String(oid()), service: s.extra._id, by: s.nurse._id, ...overrides });
  const confirmed = await make();
  const voided = await make({ status: 'voided' });
  const waste = await make({ status: 'waste' });
  const hidden = await make({ clinic: s.other });
  const outside = await make();
  s.record.followUps.push({ _id: followUpId, fecha: when('2025-12-20'), createdBy: s.doctor._id, recetaItems: [{
    _id: itemId, name: 'Suero sin producto', isSerum: true, quantity: 9,
    administrations: [confirmed, confirmed, voided, waste, hidden, outside].map((a) => ({ at: when(a === outside ? '2026-02-01' : '2026-01-15'), by: s.nurse._id, careApplication: a._id })),
  }] });
  await s.record.save();
  const p = (await H.runController(ctrl.activity, s.req())).payload.productSales;
  assert.equal(p.serums.count, 1);
  assert.equal(p.serums.items[0].clinic, 'Central', 'usa sucursal de aplicación, no la de apertura de historia');
  assert.equal(p.serums.items[0].productId, String(s.extra._id));
  assert.equal(p.serums.unscoped, 0);
  const filtered = (await H.runController(ctrl.activity, s.req({ product: String(s.extra._id) }))).payload.productSales;
  assert.equal(filtered.serums.count, 1);
  const otherProduct = (await H.runController(ctrl.activity, s.req({ product: String(s.product._id) }))).payload.productSales;
  assert.equal(otherProduct.serums.count, 0);
});

test('suero antiguo sin sucursal inequívoca se informa sin adivinar; respeta reserva clínica', async () => {
  const s = await seed();
  s.record.followUps.push({ fecha: when('2026-01-10'), createdBy: s.doctor._id, recetaItems: [{ name: 'Suero', isSerum: true, quantity: 1,
    administrations: [{ at: when('2026-01-15'), by: s.nurse._id }],
  }] });
  await s.record.save();
  for (const clinic of [s.clinicId, s.branch]) await Appointment.create({ clinic, patient: s.patient._id, date: when('2026-01-15'), startTime: '10:00',
    turns: [{ kind: 'enfermeria', user: s.nurse._id, status: 'completado' }], status: 'completada' });
  const p = (await H.runController(ctrl.activity, s.req())).payload.productSales;
  assert.equal(p.serums.count, 0);
  assert.equal(p.serums.unscoped, 1);
  const fu = s.record.followUps[s.record.followUps.length - 1];
  await ClinicalRecord.updateOne({ _id: s.record._id }, { $set: { [`followUps.${s.record.followUps.length - 1}.createdByRole`]: 'terapeuta' } });
  await Appointment.updateOne({ clinic: s.clinicId, date: when('2026-01-15') }, { $set: { autoSerumFollowUp: fu._id } });
  const admin = (await H.runController(ctrl.activity, s.req())).payload.productSales;
  assert.equal(admin.serums.count, 1);
  const marketing = (await H.runController(ctrl.activity, s.req({}, 'marketing'))).payload.productSales;
  assert.equal(marketing.serums.count, 0);
  assert.equal(marketing.serums.unscoped, 0, 'no filtra información reservada por advertencias');
});

test('sueros: dosis distintas no se colapsan y los totales incluyen todas las páginas', async () => {
  const s = await seed();
  s.record.followUps.push({ fecha: when('2026-01-10'), createdBy: s.doctor._id, recetaItems: [{ name: 'Suero', isSerum: true, quantity: 55,
    administrations: Array.from({ length: 55 }, () => ({ at: when('2026-01-15'), by: s.nurse._id })),
  }] });
  await s.record.save();
  const fu = s.record.followUps[s.record.followUps.length - 1];
  await Appointment.create({ clinic: s.clinicId, patient: s.patient._id, date: when('2026-01-15'), startTime: '10:00', autoSerumFollowUp: fu._id, status: 'completada' });
  const p = (await H.runController(ctrl.activity, s.req({ page: '2' }))).payload.productSales;
  assert.equal(p.serums.items.length, 5);
  assert.equal(p.serums.count, 55);
  assert.equal(p.serums.patients, 1);
  assert.equal(p.byDoctor[0].serumApplications, 55);
  assert.equal(p.serums.trend[0].serumApplications, 55);
});

test('servicios realizados: responsables, servicios compartidos y adicionales sin duplicar ventas ni asignaciones', async () => {
  const s = await seed();
  const doctorB = await User.create({ name: 'Doctor B', email: 'services-b@t.com', password: 'secreto123', clinics: [{ clinic: s.clinicId, role: 'doctor' }] });
  const medical = oid(); const extra = oid(); const nursing = oid();
  const appointment = await Appointment.create({ clinic: s.clinicId, patient: s.patient._id, doctor: s.doctor._id,
    date: when('2026-01-20'), startTime: '10:00', status: 'completada', serviceItem: medical, serviceName: 'Consulta compartida',
    additionalServices: [{ serviceItem: medical, name: 'Consulta duplicada' }, { serviceItem: extra, name: 'Ecografía' }, { serviceItem: nursing, name: 'Enfermería' }],
    serviceAttendants: [{ serviceItem: medical, kind: 'doctor', doctors: [s.doctor._id, s.doctor._id, doctorB._id] },
      { serviceItem: extra, kind: 'doctor', doctors: [doctorB._id] }, { serviceItem: nursing, kind: 'enfermeria' }],
    turns: [{ kind: 'doctor', user: s.doctor._id, status: 'completado' }, { kind: 'doctor', user: doctorB._id, status: 'completado' },
      { kind: 'enfermeria', user: s.nurse._id, status: 'completado', serviceItem: nursing }],
  });
  await s.sale({ appointment: appointment._id, items: [{ product: s.extra._id, productName: 'Ecografía', category: 'servicio', quantity: 1, unitPrice: 60, subtotal: 60 }] });
  const excluded = { clinic: s.clinicId, patient: s.patient._id, doctor: s.doctor._id, date: when('2026-01-21'), startTime: '10:00',
    serviceItem: medical, serviceName: 'No realizado', turns: [{ kind: 'doctor', user: s.doctor._id, status: 'completado' }] };
  for (const status of ['cancelada', 'no_asistio']) await Appointment.create({ ...excluded, status });
  await Appointment.create({ ...excluded, status: 'completada', clinic: s.other });
  await Appointment.create({ ...excluded, status: 'completada', date: when('2026-02-01') });
  await Appointment.create({ ...excluded, status: 'confirmada', turns: [{ kind: 'doctor', user: s.doctor._id, status: 'pendiente' }] });
  const p = (await H.runController(ctrl.activity, s.req())).payload.productSales;
  assert.equal(p.services.count, 2, 'total general cuenta cada servicio una vez, sin enfermería ni venta');
  assert.equal(p.services.total, 3, 'servicio compartido figura para ambos médicos');
  assert.equal(p.services.patients, 1);
  assert.equal(p.services.trend[0].performedServices, 2);
  assert.equal(p.byDoctor.find((r) => r.id === String(s.doctor._id)).performedServices, 1);
  assert.equal(p.byDoctor.find((r) => r.id === String(doctorB._id)).performedServices, 2);
  assert.equal(p.services.items.find((r) => r.professionalId === String(s.doctor._id)).sharedWith[0], 'Doctor B');
  const filtered = (await H.runController(ctrl.activity, s.req({ doctor: String(s.doctor._id), product: String(s.product._id) }))).payload.productSales;
  assert.equal(filtered.services.count, 1, 'filtrar producto no elimina los servicios del profesional');
  assert.deepEqual(filtered.services.items[0].sharedWith, ['Doctor B'], 'conserva la indicación del servicio compartido al filtrar médico');
  const nurse = (await H.runController(ctrl.activity, s.req({ area: 'enfermeria' }))).payload.productSales;
  assert.equal(nurse.services.count, 1);
  assert.equal(nurse.services.items[0].service, 'Enfermería');
  const { res, state } = H.mockRes();
  const done = new Promise((resolve, reject) => { res.on('finish', resolve); res.on('error', reject); });
  await ctrl.excel(s.req(), res); await done;
  const wb = new ExcelJS.Workbook(); await wb.xlsx.load(state.payload);
  const sheet = wb.getWorksheet('Servicios realizados');
  assert.equal(sheet.getRows(1, sheet.rowCount).filter((r) => r.values.includes('Consulta compartida')).length, 2);
});

test('servicios: turnos completados en citas en curso, respaldo antiguo y totales fuera de la página', async () => {
  const s = await seed();
  const service = oid();
  const base = { clinic: s.clinicId, patient: s.patient._id, doctor: s.doctor._id, date: when('2026-01-20'), startTime: '10:00',
    serviceItem: service, serviceName: 'Consulta', status: 'completada' };
  await Appointment.create(Array.from({ length: 54 }, () => ({ ...base })));
  await Appointment.create({ ...base, status: 'confirmada', turns: [{ kind: 'doctor', user: s.doctor._id, status: 'completado' },
    { kind: 'enfermeria', user: s.nurse._id, status: 'pendiente' }] });
  await Appointment.create({ ...base, turns: [{ kind: 'doctor', user: s.doctor._id, status: 'omitido' }] });
  const p = (await H.runController(ctrl.activity, s.req({ page: '2' }))).payload.productSales;
  assert.equal(p.services.count, 55);
  assert.equal(p.services.items.length, 5);
  assert.equal(p.byDoctor[0].performedServices, 55);
  assert.equal(p.services.patients, 1);
  assert.equal(p.services.items.every((r) => r.legacy), true);
});

test('productos realmente comprados: autor de receta, unidades vendidas, descuento proporcional y número de factura', async () => {
  const s = await seed();
  const sale = await s.sale({ total: 90, receta: { followUp: s.record.followUps[0]._id, doctor: s.doctor._id } });
  await invoice(sale);
  await s.sale({ status: 'anulada', receta: { followUp: s.record.followUps[0]._id } });
  const r = (await H.runController(ctrl.activity, s.req())).payload;
  const p = r.productSales;
  assert.equal(p.summary.quantity, 2, 'no cuenta las 3 unidades recetadas ni el otro producto no recetado');
  assert.equal(p.summary.total, 36, 'solo la línea recetada, con descuento global proporcional');
  assert.equal(p.items[0].professionalId, String(s.doctor._id), 'no usa recomendado por ni cajero');
  assert.equal(p.items[0].source, 'Receta vinculada');
  assert.equal(p.items[0].invoiceNumber, '001-009-000000123', 'también encuentra facturas sin Sale.invoice');
  assert.equal(r.recipes.items.find((r) => r.hasSale).sales[0].number, '001-009-000000123');
  const nurse = (await H.runController(ctrl.activity, s.req({ area: 'enfermeria' }))).payload;
  assert.equal(nurse.productSales.summary.quantity, 0);
  assert.equal(nurse.recommendations.items[0].number, '001-009-000000123');
  await s.sale({ total: 0, receta: { followUp: s.record.followUps[0]._id } });
  const zero = (await H.runController(ctrl.activity, s.req())).payload.productSales;
  assert.equal(zero.summary.quantity, 4);
  assert.equal(zero.summary.total, 36, 'un total real de cero no se reemplaza por el precio de catálogo');
});

test('compras del período incluyen recetas anteriores; filtro por producto y ranking incluyen todas las páginas', async () => {
  const s = await seed();
  await ClinicalRecord.updateOne({ _id: s.record._id }, { $set: { 'followUps.0.fecha': when('2025-12-20') } });
  const first = await s.sale({ receta: { followUp: s.record.followUps[0]._id } });
  await Sale.collection.insertMany(Array.from({ length: 54 }, (_, i) => ({ ...first.toObject(), _id: oid(), saleNumber: `PRODUCT-${i}` })));
  await s.sale({ clinic: s.other, receta: { followUp: s.record.followUps[0]._id } });
  const response = await H.runController(ctrl.activity, s.req({ product: String(s.product._id), page: '2' }));
  assert.equal(response.statusCode, 200);
  const p = response.payload.productSales;
  assert.equal(p.total, 55);
  assert.equal(p.items.length, 5);
  assert.equal(p.summary.quantity, 110);
  assert.equal(p.byDoctor[0].total, 2200);
  assert.equal(p.trend[0].quantity, 110);
  assert.equal(p.items[0].invoiceNumber, null);
  const other = (await H.runController(ctrl.activity, s.req({ product: String(s.extra._id) }))).payload.productSales;
  assert.equal(other.summary.quantity, 0, 'un producto agregado a la factura no fue necesariamente recetado');
  assert.equal((await H.runController(ctrl.activity, s.req({ product: 'incorrecto' }))).statusCode, 400);
  const { res, state } = H.mockRes();
  const done = new Promise((resolve, reject) => { res.on('finish', resolve); res.on('error', reject); });
  await ctrl.excel(s.req({ product: String(s.product._id), page: '2' }), res);
  await done;
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(state.payload);
  const sheet = wb.getWorksheet('Productos de recetas');
  assert.equal(sheet.getRows(1, sheet.rowCount).filter((r) => r.values.includes('Sin factura emitida')).length, 55);
  assert.ok(wb.getWorksheet('Ranking productos por doctor'));
});

test('ventas antiguas: coincidencia única, prescriptores ambiguos fuera del filtro y límite de 60 días', async () => {
  const s = await seed();
  await s.sale();
  let p = (await H.runController(ctrl.activity, s.req())).payload.productSales;
  assert.equal(p.summary.quantity, 2);
  assert.match(p.items[0].source, /Coincidencia/);
  await ClinicalRecord.updateOne({ _id: s.record._id }, { $push: { followUps: { fecha: when('2026-01-14'), createdBy: s.nurse._id, recetaItems: [{ product: s.product._id, name: 'Medicina', quantity: 1 }] } } });
  p = (await H.runController(ctrl.activity, s.req({ doctor: String(s.doctor._id) }))).payload.productSales;
  assert.equal(p.summary.quantity, 0, 'filtrar doctora no oculta la ambigüedad con la enfermera');
  assert.equal(p.summary.ambiguousUnits, 2);
  await ClinicalRecord.updateOne({ _id: s.record._id }, { $set: { followUps: [{ fecha: when('2025-11-01'), createdBy: s.doctor._id, recetaItems: [{ product: s.product._id, name: 'Medicina', quantity: 1 }] }] } });
  p = (await H.runController(ctrl.activity, s.req())).payload.productSales;
  assert.equal(p.summary.quantity, 0, 'una receta demasiado antigua no se atribuye por proximidad');
});

test('productos: respeta ventas por fecha efectiva y la reserva de terapia', async () => {
  const s = await seed();
  await ClinicalRecord.updateOne({ _id: s.record._id }, { $set: { 'followUps.0.createdByRole': 'terapeuta' } });
  await s.sale({ createdAt: when('2026-02-02'), date: when('2026-01-31'), receta: { followUp: s.record.followUps[0]._id } });
  await s.sale({ date: when('2026-02-02'), receta: { followUp: s.record.followUps[0]._id } });
  const admin = (await H.runController(ctrl.activity, s.req())).payload.productSales;
  assert.equal(admin.summary.quantity, 2);
  const marketing = (await H.runController(ctrl.activity, s.req({}, 'marketing'))).payload.productSales;
  assert.equal(marketing.summary.quantity, 0);
  assert.deepEqual(marketing.products, []);
  assert.deepEqual(marketing.items, []);
  assert.equal(marketing.summary.reservedUnits, 2);
});

test('19 atenciones con cobros sin enlace: concilia otra sede de la empresa y distingue valores desconocidos', async () => {
  const s = await seed();
  await Appointment.deleteMany({});
  const product = await H.makeProduct(s.clinicId, { name: 'Consulta', category: 'servicio', salePrice: 25 });
  const svc = await require('../models/AppointmentServiceItem').create({ clinic: s.clinicId, name: 'Consulta', slug: 'consulta', product: product._id });
  const appointments = [];
  for (let i = 0; i < 19; i++) {
    const patient = await Patient.create({ clinic: s.clinicId, firstName: `Paciente ${i}` });
    const a = await Appointment.create({ clinic: s.clinicId, patient: patient._id, doctor: s.doctor._id, date: when('2026-01-10'), startTime: '10:00', status: 'completada', serviceItem: svc._id, serviceName: 'Consulta', advancePayment: i === 18 ? 'total' : '', advanceAmount: 0 });
    appointments.push(a);
    if (i === 18) continue;
    const sale = await s.sale({ patient: patient._id, clinic: i < 2 ? s.clinicId : s.branch, appointment: i < 2 ? a._id : null, createdAt: when('2026-01-11'), total: 25, items: [{ product: product._id, productName: 'Consulta', category: 'servicio', quantity: 1, unitPrice: 25, subtotal: 25, lineTotal: 25 }] });
    if (i === 2) await invoice(sale);
  }
  const res = await H.runController(reports.doctorServices, s.req({ doctor: String(s.doctor._id), clinic: String(s.clinicId) }));
  assert.equal(res.statusCode, 200, JSON.stringify(res.payload));
  assert.equal(res.payload.totales.citas, 19);
  assert.equal(res.payload.totales.valor, 450, 'suma 18 cobros identificados, no solo los 2 enlazados');
  assert.equal(res.payload.totales.sinValor, 1);
  const d = res.payload.doctores[0];
  assert.equal(d.sinValor, 1);
  assert.equal(d.detalle.find((r) => r.citaId === String(appointments[18]._id)).valor, null);
  assert.equal(d.detalle.find((r) => r.citaId === String(appointments[2]._id)).sales[0].invoiceNumber, '001-009-000000123');
  assert.equal(await Sale.countDocuments({ appointment: { $in: appointments.map((a) => a._id) } }), 2, 'no modifica enlaces ni datos de facturación');
});

test('conciliación no adivina entre citas de otros profesionales, empresas o paquetes prepagados', async () => {
  const s = await seed();
  await Appointment.deleteMany({});
  const product = await H.makeProduct(s.clinicId, { name: 'Consulta', category: 'servicio' });
  const svc = await require('../models/AppointmentServiceItem').create({ clinic: s.clinicId, name: 'Consulta', slug: 'consulta', product: product._id });
  const make = (extra = {}) => Appointment.create({ clinic: s.clinicId, patient: s.patient._id, doctor: s.doctor._id, date: when('2026-01-10'), startTime: '10:00', status: 'completada', serviceItem: svc._id, serviceName: 'Consulta', ...extra });
  const apt = await make();
  await make({ doctor: s.nurse._id });
  await s.sale({ createdAt: when('2026-01-11'), total: 25, items: [{ product: product._id, productName: 'Consulta', category: 'servicio', quantity: 1, unitPrice: 25, subtotal: 25, lineTotal: 25 }] });
  const annotate = require('../utils/valorAtendido').anotarValorAtendido;
  let list = [apt.toObject()];
  await annotate(list, { reconcileUnlinkedSales: true });
  assert.equal(list[0]._atendido.servicios, null, 'no ignora otras citas al filtrar un profesional');
  await Appointment.deleteMany({ _id: { $ne: apt._id } });
  await Sale.updateMany({}, { $set: { clinic: s.other } });
  list = [apt.toObject()];
  await annotate(list, { reconcileUnlinkedSales: true });
  assert.equal(list[0]._atendido.servicios, null, 'no cruza empresas');
  await Sale.updateMany({}, { $set: { clinic: s.clinicId } });
  const sale = await Sale.findOne();
  await require('../models/PrepaidService').create({ clinic: s.clinicId, patient: s.patient._id, product: product._id, sale: sale._id, quantity: 5 });
  list = [apt.toObject()];
  await annotate(list, { reconcileUnlinkedSales: true });
  assert.equal(list[0]._atendido.servicios, null, 'los paquetes conservan el valor por sesión usada');
});

test('todos los roles médicos: mismo valor en el listado general, por doctor y por sucursal', async () => {
  const s = await seed();
  await Appointment.deleteMany({});
  const product = await H.makeProduct(s.clinicId, { name: 'Consulta general', category: 'servicio' });
  const svc = await require('../models/AppointmentServiceItem').create({ clinic: s.clinicId, name: 'Consulta general', slug: 'consulta general', product: product._id });
  const doctors = [];
  for (const [i, role] of require('../constants/roles').DOCTOR_LIKE_ROLES.entries()) {
    const doctor = await User.create({ name: `Profesional ${role}`, email: `all-${role}@t.com`, password: 'secreto123', active: i !== 1, clinics: [{ clinic: s.clinicId, role }] });
    doctors.push(doctor);
    const patient = await Patient.create({ clinic: s.clinicId, firstName: `Paciente ${role}` });
    const a = await Appointment.create({ clinic: s.clinicId, patient: patient._id, doctor: doctor._id, date: when('2026-01-10'), startTime: '10:00', status: 'completada', serviceItem: svc._id, serviceName: svc.name });
    const amount = 20 + i;
    await s.sale({ clinic: i % 2 ? s.branch : s.clinicId, patient: patient._id, appointment: i % 3 ? null : a._id, createdAt: when('2026-01-11'), total: amount, items: [{ product: product._id, productName: svc.name, category: 'servicio', quantity: 1, unitPrice: amount, subtotal: amount, lineTotal: amount }] });
  }
  const general = (await H.runController(reports.doctorServices, s.req())).payload;
  assert.equal(general.doctores.length, doctors.length);
  assert.equal(general.totales.sinValor, 0);
  for (const [i, doctor] of doctors.entries()) {
    const row = general.doctores.find((d) => d.doctorId === String(doctor._id));
    assert.equal(row.valor, 20 + i, doctor.name);
    const one = (await H.runController(reports.doctorServices, s.req({ doctor: String(doctor._id) }))).payload;
    const branch = (await H.runController(reports.doctorServices, s.req({ doctor: String(doctor._id), clinic: String(s.clinicId) }))).payload;
    assert.deepEqual(one.doctores[0], row, `filtrar no altera ${doctor.name}`);
    assert.deepEqual(branch.doctores[0], row, `facturar en otra sede no altera ${doctor.name}`);
  }
});

test('el filtro de doctor o fecha no vuelve única una venta ambigua en los extremos del margen', async () => {
  const s = await seed();
  await Appointment.deleteMany({});
  const product = await H.makeProduct(s.clinicId, { name: 'Consulta', category: 'servicio' });
  const svc = await require('../models/AppointmentServiceItem').create({ clinic: s.clinicId, name: 'Consulta', slug: 'consulta', product: product._id });
  const make = (date, doctor, patient) => Appointment.create({ clinic: s.clinicId, patient, doctor, date: when(date), startTime: '10:00', status: 'completada', serviceItem: svc._id, serviceName: svc.name });
  await make('2026-01-10', s.doctor._id, s.patient._id);
  await make('2026-01-24', s.nurse._id, s.patient._id);
  const items = [{ product: product._id, productName: svc.name, category: 'servicio', quantity: 1, unitPrice: 25, subtotal: 25, lineTotal: 25 }];
  await s.sale({ createdAt: new Date('2026-01-17T23:30:00-05:00'), items, total: 25 });
  for (const query of [{}, { doctor: String(s.doctor._id) }, { startDate: '2026-01-10', endDate: '2026-01-10' }]) {
    const r = (await H.runController(reports.doctorServices, s.req(query))).payload;
    const d = r.doctores.find((d) => d.doctorId === String(s.doctor._id));
    assert.equal(d.valor, 0);
    assert.equal(d.sinValor, 1, 'ambigua incluso si la otra cita está fuera de las fechas consultadas');
  }
  const patient = await Patient.create({ clinic: s.clinicId, firstName: 'Otro paciente' });
  await make('2026-01-10', s.doctor._id, patient._id);
  await s.sale({ patient: patient._id, createdAt: new Date('2026-01-17T23:30:00-05:00'), items, total: 25 });
  const r = (await H.runController(reports.doctorServices, s.req({ startDate: '2026-01-10', endDate: '2026-01-10', doctor: String(s.doctor._id) }))).payload;
  assert.equal(r.doctores[0].valor, 25, 'el séptimo día se incluye completo');
  assert.equal(r.doctores[0].sinValor, 1);
});

test('varios doctores en la visita: distingue servicio cobrado, sin valor y cortesía por servicio', async () => {
  const s = await seed();
  await Appointment.deleteMany({});
  const doctorB = await User.create({ name: 'Segunda doctora', email: 'segunda@t.com', password: 'secreto123', clinics: [{ clinic: s.clinicId, role: 'ginecologia' }] });
  const products = await Promise.all(['Consulta A', 'Consulta B'].map((name) => H.makeProduct(s.clinicId, { name, category: 'servicio' })));
  const Service = require('../models/AppointmentServiceItem');
  const services = await Promise.all(products.map((p, i) => Service.create({ clinic: s.clinicId, name: p.name, slug: `consulta-${i}`, product: p._id })));
  const a = await Appointment.create({ clinic: s.clinicId, patient: s.patient._id, doctor: s.doctor._id, date: when('2026-01-10'), startTime: '10:00', status: 'completada', serviceItem: services[0]._id, serviceName: services[0].name,
    additionalServices: [{ serviceItem: services[1]._id, name: services[1].name }], serviceAttendants: services.map((v, i) => ({ serviceItem: v._id, kind: 'doctor', doctors: [i ? doctorB._id : s.doctor._id] })),
  });
  await s.sale({ appointment: a._id, total: 25, items: [{ product: products[0]._id, productName: products[0].name, category: 'servicio', quantity: 1, unitPrice: 25, subtotal: 25, lineTotal: 25 }] });
  let r = (await H.runController(reports.doctorServices, s.req())).payload;
  assert.equal(r.doctores.find((d) => d.doctorId === String(s.doctor._id)).valor, 25);
  const b = r.doctores.find((d) => d.doctorId === String(doctorB._id));
  assert.equal(b.sinValor, 1);
  assert.equal(b.detalle[0].valor, null, 'la factura de otro servicio no demuestra que este fue gratuito');
  await Appointment.updateOne({ _id: a._id }, { $set: { noChargeServices: [{ serviceItem: services[1]._id, kind: 'cortesia' }] } });
  r = (await H.runController(reports.doctorServices, s.req())).payload;
  const free = r.doctores.find((d) => d.doctorId === String(doctorB._id));
  assert.equal(free.valor, 0);
  assert.equal(free.sinValor, 0, 'la cortesía sí es un cero identificado');
  assert.equal(r.totales.valor, 25);
});

test('las compras de productos no se convierten en valor de consulta y conservan el valor acordado', async () => {
  const s = await seed();
  const a = await Appointment.findOne();
  await s.sale({ appointment: a._id });
  let r = (await H.runController(reports.doctorServices, s.req())).payload;
  let visit = r.doctores.find((d) => d.doctorId === String(s.doctor._id)).detalle.find((d) => d.citaId === String(a._id));
  assert.equal(visit.valor, null, 'una factura exclusivamente de productos no vale como consulta de $100 ni como consulta gratuita');
  const { res, state } = H.mockRes();
  const done = new Promise((resolve, reject) => { res.on('finish', resolve); res.on('error', reject); });
  await reports.doctorServicesExcel(s.req(), res);
  await done;
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(state.payload);
  const sheet = wb.getWorksheet('Por profesional');
  const row = sheet.getRows(1, sheet.rowCount).find((v) => v.getCell(1).value === s.doctor.name);
  assert.equal(row.getCell(5).value, null, 'el Excel tampoco transforma los valores desconocidos en $0');
  assert.equal(row.getCell(6).value, 3);
  await Appointment.updateOne({ _id: a._id }, { $set: { agreedValue: 30 } });
  r = (await H.runController(reports.doctorServices, s.req())).payload;
  visit = r.doctores.find((d) => d.doctorId === String(s.doctor._id)).detalle.find((d) => d.citaId === String(a._id));
  assert.equal(visit.valor, 30);
});

test('«Recomendado por» del cobro identifica al doctor cuando la receta no lo hace (dic-2026)', async () => {
  const s = await seed();
  const otro = await User.create({ name: 'Doctor Dos', email: 'doc2@t.com', password: 'secreto123', clinics: [{ clinic: s.clinicId, role: 'cardiologia' }] });
  // 1) Receta vinculada + producto que no está en ella, con la doctora en «Recomendado por».
  await s.sale({ recommendedBy: s.doctor._id, receta: { followUp: s.record.followUps[0]._id } });
  let p = (await H.runController(ctrl.activity, s.req())).payload.productSales;
  const extra = p.items.find((r) => r.product === 'Otro producto');
  assert.equal(p.summary.quantity, 3, 'la medicina por la receta y el otro producto por el recomendado');
  assert.equal(extra.professionalId, String(s.doctor._id));
  assert.equal(extra.recipeDate, null);
  assert.equal(extra.byRecommendation, true);
  assert.match(extra.source, /Recomendado por/);
  assert.equal(p.items.find((r) => r.product === 'Medicina').source, 'Receta vinculada');
  assert.equal(p.summary.recommendedUnits, 1);

  // 2) Sin receta elegida: el recomendado manda sobre la coincidencia de 60 días.
  await Sale.deleteMany({});
  await s.sale({ recommendedBy: otro._id });
  p = (await H.runController(ctrl.activity, s.req())).payload.productSales;
  assert.deepEqual(p.items.map((r) => [r.product, r.professional]).sort(), [['Medicina', 'Doctor Dos'], ['Otro producto', 'Doctor Dos']]);
  assert.equal(p.summary.unattributedUnits, 0);

  // 3) Una receta vinculada que SÍ tiene el producto prevalece sobre otro doctor recomendado.
  await Sale.deleteMany({});
  await s.sale({ recommendedBy: otro._id, receta: { followUp: s.record.followUps[0]._id } });
  p = (await H.runController(ctrl.activity, s.req())).payload.productSales;
  assert.equal(p.items.find((r) => r.product === 'Medicina').professional, 'Doctora');
  assert.equal(p.items.find((r) => r.product === 'Otro producto').professional, 'Doctor Dos');

  // 4) Por línea: la línea manda sobre la venta; «no aplica» en la línea no hereda el de la venta.
  await Sale.deleteMany({});
  await s.sale({ recommendedBy: s.doctor._id, receta: { followUp: s.record.followUps[0]._id }, items: [
    { product: s.product._id, productName: 'Medicina', quantity: 2, unitPrice: 20, subtotal: 40, lineTotal: 40 },
    { product: s.extra._id, productName: 'Otro producto', quantity: 1, unitPrice: 60, subtotal: 60, lineTotal: 60, recommendedBy: otro._id },
    { product: s.extra._id, productName: 'Otro producto', quantity: 4, unitPrice: 60, subtotal: 240, lineTotal: 240, recommendedByNoAplica: true },
  ], subtotal: 340, total: 340 });
  p = (await H.runController(ctrl.activity, s.req())).payload.productSales;
  assert.equal(p.items.find((r) => r.product === 'Otro producto').professional, 'Doctor Dos');
  assert.equal(p.summary.quantity, 3);
  assert.equal(p.summary.unattributedUnits, 4, 'la línea sin recomendado y fuera de la receta sigue sin atribuir');

  // 5) Enfermería en «Recomendado por» no es una prescripción (ni en doctores ni en enfermería).
  await Sale.deleteMany({});
  await s.sale({ recommendedBy: s.nurse._id, receta: { followUp: s.record.followUps[0]._id } });
  p = (await H.runController(ctrl.activity, s.req())).payload.productSales;
  assert.equal(p.summary.quantity, 2);
  assert.equal(p.summary.unattributedUnits, 1);
  const enf = (await H.runController(ctrl.activity, s.req({ area: 'enfermeria' }))).payload.productSales;
  assert.equal(enf.summary.quantity, 0);

  // 6) Filtrar por el doctor recomendado lo muestra solo a él; el Excel no inventa fecha de receta.
  await Sale.deleteMany({});
  await s.sale({ recommendedBy: otro._id });
  p = (await H.runController(ctrl.activity, s.req({ doctor: String(otro._id) }))).payload.productSales;
  assert.equal(p.summary.quantity, 3);
  assert.equal(p.byDoctor[0].name, 'Doctor Dos');
  const { res, state } = H.mockRes();
  const done = new Promise((resolve, reject) => { res.on('finish', resolve); res.on('error', reject); });
  await ctrl.excel(s.req(), res);
  await done;
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(state.payload);
  const sheet = wb.getWorksheet('Productos de recetas');
  assert.ok(sheet.getRows(1, sheet.rowCount).some((r) => r.values.includes('Sin receta vinculada')));
});

test('servicios y sueros vendidos con un doctor en «Recomendado por» entran en Productos, sueros y servicios', async () => {
  const s = await seed();
  const servicio = await H.makeProduct(s.clinicId, { name: 'Ecografía', category: 'servicio', salePrice: 40 });
  const programa = await H.makeProduct(s.clinicId, { name: 'Paquete 5 sesiones', category: 'programa', salePrice: 200 });
  const suero = await H.makeProduct(s.clinicId, { name: 'Suero vitamínico', category: 'insumo', salePrice: 80 });
  s.record.followUps.push({ fecha: when('2026-01-14'), createdBy: s.doctor._id, recetaItems: [{ product: suero._id, name: 'Suero vitamínico', isSerum: true, quantity: 1 }] });
  await s.record.save();
  const fuSuero = s.record.followUps[s.record.followUps.length - 1];
  const lineas = [
    { product: servicio._id, productName: 'Ecografía', category: 'servicio', quantity: 1, unitPrice: 40, subtotal: 40, lineTotal: 40 },
    { product: programa._id, productName: 'Paquete 5 sesiones', quantity: 1, unitPrice: 200, subtotal: 200, lineTotal: 200 },
    { product: suero._id, productName: 'Suero vitamínico', quantity: 1, unitPrice: 80, subtotal: 80, lineTotal: 80 },
  ];
  await s.sale({ recommendedBy: s.doctor._id, receta: { followUp: fuSuero._id }, items: lineas, subtotal: 320, total: 320 });
  let p = (await H.runController(ctrl.activity, s.req())).payload.productSales;
  assert.deepEqual(p.items.map((r) => [r.product, r.kind, r.professional, r.total]).sort(), [
    ['Ecografía', 'Servicio', 'Doctora', 40], ['Paquete 5 sesiones', 'Servicio', 'Doctora', 200], ['Suero vitamínico', 'Suero', 'Doctora', 80],
  ]);
  assert.equal(p.summary.total, 320);
  assert.equal(p.summary.recommendedUnits, 2, 'el suero ya sale de la receta vinculada');

  // Sin médico en «Recomendado por»: el suero de la receta sigue siendo de quien lo recetó;
  // los servicios que no están en la receta no tienen doctor.
  await Sale.deleteMany({});
  await s.sale({ recommendedBy: s.nurse._id, receta: { followUp: fuSuero._id }, items: lineas, subtotal: 320, total: 320 });
  p = (await H.runController(ctrl.activity, s.req())).payload.productSales;
  assert.deepEqual(p.items.map((r) => [r.product, r.kind, r.source]), [['Suero vitamínico', 'Suero', 'Receta vinculada']]);
  assert.equal(p.summary.unattributedUnits, 0, 'servicios y sueros no se presentan como compras sin prescriptor');

  // Cuadra con la pestaña Recomendaciones: lo mismo, la misma doctora y el mismo importe.
  await Sale.deleteMany({});
  await s.sale({ recommendedBy: s.doctor._id, items: lineas, subtotal: 320, total: 320 });
  const r = (await H.runController(ctrl.activity, s.req())).payload;
  assert.equal(r.productSales.summary.total, r.summary.recommendedSales);
});

test('ranking por profesional: todos los doctores activos, detalle ítem por ítem y PDF sin importes', async () => {
  const s = await seed();
  const servicio = await H.makeProduct(s.clinicId, { name: 'Ecografía', category: 'servicio', salePrice: 40 });
  await User.create({ name: 'Doctor Sin Ventas', email: 'sin@t.com', password: 'secreto123', clinics: [{ clinic: s.clinicId, role: 'doctor' }] });
  await User.create({ name: 'Doctor Inactivo', email: 'ina@t.com', password: 'secreto123', active: false, clinics: [{ clinic: s.clinicId, role: 'doctor' }] });
  await s.sale({ recommendedBy: s.doctor._id, items: [
    { product: s.product._id, productName: 'Medicina', quantity: 2, unitPrice: 20, subtotal: 40, lineTotal: 40 },
    { product: servicio._id, productName: 'Ecografía', category: 'servicio', quantity: 1, unitPrice: 40, subtotal: 40, lineTotal: 40 },
  ], subtotal: 80, total: 80 });
  await s.sale({ recommendedBy: s.doctor._id, items: [{ product: s.product._id, productName: 'Medicina', quantity: 3, unitPrice: 20, subtotal: 60, lineTotal: 60 }], subtotal: 60, total: 60 });
  await Appointment.updateMany({ patient: s.patient._id }, { $set: { serviceItem: servicio._id, serviceName: 'Consulta general' } });
  const r = (await H.runController(ctrl.activity, s.req({ vista: 'ranking' }))).payload;
  assert.equal(r.recipes, undefined, 'la vista de la página no calcula recetas ni recomendaciones');
  const nombres = r.productSales.byDoctor.map((d) => d.name);
  assert.ok(nombres.includes('Doctor Sin Ventas'), 'aparecen todos los doctores activos');
  assert.ok(!nombres.includes('Doctor Inactivo'));
  const doc = r.productSales.byDoctor.find((d) => d.name === 'Doctora');
  assert.deepEqual(doc.items.map((i) => [i.name, i.kind, i.quantity]), [['Medicina', 'Producto', 5], ['Ecografía', 'Servicio', 1]]);
  assert.equal(doc.invoices, 2);
  assert.deepEqual(doc.servicesDetail.map((i) => [i.name, i.quantity]), [['Consulta general', 3]], 'los servicios realizados de sus citas');

  let html = '';
  const ruta = require.resolve('puppeteer');
  const original = require.cache[ruta];
  require.cache[ruta] = { id: ruta, filename: ruta, loaded: true, exports: {
    launch: async () => ({ newPage: async () => ({ setContent: async (h) => { html = h; }, pdf: async () => Buffer.from('%PDF-falso') }), close: async () => {} }),
  } };
  try {
    const { res, state } = H.mockRes();
    res.end = (buf) => { state.payload = buf; return res; };
    await ctrl.doctorPdf(s.req({ doctor: String(s.doctor._id) }), res);
    assert.equal(state.headers['Content-Type'], 'application/pdf', JSON.stringify(state.payload));
    const texto = html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');
    assert.match(texto, /Profesional: Doctora/);
    // Solo productos (dic-2026): sin servicios vendidos, sin tipo, sin recuadro de resumen
    // y sin sueros aplicados ni servicios realizados.
    assert.match(texto, /Medicina 5/);
    assert.match(texto, /Total de unidades 5/);
    assert.doesNotMatch(texto, /Ecografía|Consulta general|Servicio|Suero|Pacientes atendidos|Ventas \(cobros\)/);
    assert.doesNotMatch(texto, /\$/, 'el PDF no muestra importes');
    const sinDoctor = await H.runController(ctrl.doctorPdf, s.req({}));
    assert.equal(sinDoctor.statusCode, 400);
  } finally {
    if (original) require.cache[ruta] = original; else delete require.cache[ruta];
  }
});
