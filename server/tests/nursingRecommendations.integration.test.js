const test = require('node:test');
const assert = require('node:assert/strict');
const H = require('./_integrationHelpers');
const ctrl = require('../controllers/commissionController');
const User = require('../models/User');
const Sale = require('../models/Sale');
const Clinic = require('../models/Clinic');
const Service = require('../models/AppointmentServiceItem');
const { invalidateCompanyCache } = require('../utils/companies');
const oid = () => new H.mongoose.Types.ObjectId();

test.before(async () => { await H.startDb(); });
test.after(async () => { await H.stopDb(); invalidateCompanyCache(); });
test.beforeEach(async () => { await H.resetDb(); invalidateCompanyCache(); });

async function seed() {
  const { clinicId, userId } = await H.seedClinic();
  const branch = oid();
  const company = oid();
  await Clinic.create([{ _id: clinicId, name: 'Central', company }, { _id: branch, name: 'Laboratorio', company }]);
  invalidateCompanyCache();
  const nurse = await User.create({ name: 'Enfermera inactiva', email: 'nurse@test.com', password: 'secreto123', active: false,
    clinics: [{ clinic: clinicId, role: 'enfermero' }, { clinic: branch, role: 'enfermero' }] });
  const other = await User.create({ name: 'Enfermero 2', email: 'other@test.com', password: 'secreto123', clinics: [{ clinic: clinicId, role: 'enfermero' }] });
  const doctor = await User.create({ name: 'Doctor', email: 'doc@test.com', password: 'secreto123', clinics: [{ clinic: clinicId, role: 'doctor' }] });
  const product = await H.makeProduct(clinicId, { name: 'BIO SCANER COMPUTARIZADO', category: 'servicio', unlimited: true });
  const item = { product: product._id, productName: product.name, quantity: 2, unitPrice: 30, subtotal: 60, lineTotal: 60 };
  const sale = (overrides = {}) => Sale.create({ clinic: clinicId, saleNumber: `V-${oid()}`, clientName: 'Cliente', recommendedBy: nurse._id,
    createdBy: doctor._id, status: 'completada', paid: true, createdAt: new Date('2026-01-15T17:00:00Z'),
    items: [item], subtotal: 60, taxAmount: 0, total: 60, ...overrides });
  const req = (query = {}) => Object.assign(H.mockReq(clinicId, userId, {}, { query: { start: '2026-01-01', end: '2026-01-31', clinic: 'all', ...query } }),
    { user: { _id: userId, isSuperAdmin: true } });
  return { clinicId, userId, branch, nurse, other, doctor, product, item, sale, req };
}

test('atribuye el servicio a Recomendado por sin citas; excluye productos, anulaciones y otros roles', async () => {
  const s = await seed();
  await s.sale({ items: [s.item, { ...s.item, product: oid(), productName: 'Medicina', quantity: 1, subtotal: 100, lineTotal: 100 }], total: 160 });
  await s.sale({ recommendedBy: s.other._id, items: [{ ...s.item, quantity: 1, lineTotal: 30, subtotal: 30 }], total: 30, paid: false, balance: 30 });
  await s.sale({ status: 'anulada' });
  await s.sale({ recommendedBy: s.doctor._id });
  await s.sale({ recommendedBy: null });
  const r = await H.runController(ctrl.nursingRecommendations, s.req());
  assert.equal(r.statusCode, 200, JSON.stringify(r.payload));
  assert.deepEqual(r.payload.summary, { nurses: 2, sales: 2, quantity: 3, total: 90, commission: 0 });
  assert.equal(r.payload.nurses[0].name, s.nurse.name, 'se conserva el personal inactivo con ventas históricas');
  assert.equal(r.payload.nurses[0].lines[0].total, 60, 'no cuenta toda la factura');
  assert.equal(r.payload.nurses[1].lines[0].payment, 'Saldo pendiente');
});

test('filtros de fecha Ecuador, sucursal, varios enfermeros y servicio; reconoce nombres históricos sin producto', async () => {
  const s = await seed();
  await s.sale({ createdAt: new Date('2026-02-01T04:59:59Z') });
  await s.sale({ createdAt: new Date('2026-02-01T05:00:00Z') });
  await s.sale({ clinic: s.branch, items: [{ ...s.item, product: oid(), productName: 'Bioresonancia' }] });
  const service = await Service.create({ name: 'BIO SCANER COMPUTARIZADO', slug: 'bioscaner', clinic: s.clinicId });
  const otherService = await Service.create({ name: 'Sueroterapia', slug: 'suero', clinic: s.clinicId });
  const r = await H.runController(ctrl.nursingRecommendations, s.req({ clinic: String(s.clinicId), doctor: [s.nurse._id, s.other._id].join(','), service: String(service._id) }));
  assert.equal(r.statusCode, 200, JSON.stringify(r.payload));
  assert.equal(r.payload.summary.sales, 1);
  const branch = await H.runController(ctrl.nursingRecommendations, s.req({ clinic: String(s.branch) }));
  assert.equal(branch.payload.summary.quantity, 2);
  const unrelated = await H.runController(ctrl.nursingRecommendations, s.req({ service: String(otherService._id) }));
  assert.equal(unrelated.payload.summary.sales, 0);
});

test('valida filtros y alcance de sucursal', async () => {
  const s = await seed();
  assert.equal((await H.runController(ctrl.nursingRecommendations, s.req({ doctor: 'invalido' }))).statusCode, 400);
  assert.equal((await H.runController(ctrl.nursingRecommendations, s.req({ service: 'invalido' }))).statusCode, 400);
  const inaccessible = s.req({ clinic: String(oid()) });
  inaccessible.user = { _id: s.userId, clinics: [{ clinic: s.clinicId, role: 'doctor' }] };
  inaccessible.role = 'doctor';
  assert.equal((await H.runController(ctrl.nursingRecommendations, inaccessible)).statusCode, 403);
});

test('salen todos los servicios y programas recomendados, no solo el bio scaner, y el filtro separa cada uno', async () => {
  const s = await seed();
  const detox = await H.makeProduct(s.clinicId, { name: 'DETOX PLUS', category: 'servicio', unlimited: true });
  const linea = (extra) => ({ ...s.item, quantity: 1, subtotal: 40, lineTotal: 40, ...extra });
  await s.sale({ items: [s.item, linea({ product: detox._id, productName: 'DETOX PLUS' }),
    linea({ product: oid(), productName: 'PLAN VITAL (BIORESONANCIA)', category: 'programa' }),
    linea({ product: oid(), productName: 'HEPHOR DETOX', category: 'insumo' }),
    linea({ product: detox._id, productName: 'DETOX PLUS', recommendedBy: s.doctor._id })] });
  const r = await H.runController(ctrl.nursingRecommendations, s.req());
  assert.deepEqual(r.payload.summary, { nurses: 1, sales: 1, quantity: 4, total: 140, commission: 0 });
  assert.deepEqual(r.payload.nurses[0].services.map((x) => [x.name, x.quantity, x.total]),
    [['BIO SCANER COMPUTARIZADO', 2, 60], ['DETOX PLUS', 1, 40], ['PLAN VITAL (BIORESONANCIA)', 1, 40]]);
  const servicio = await Service.create({ name: 'Detox Plus', slug: 'detox', clinic: s.clinicId, product: detox._id });
  const solo = await H.runController(ctrl.nursingRecommendations, s.req({ service: String(servicio._id) }));
  assert.deepEqual(solo.payload.summary, { nurses: 1, sales: 1, quantity: 1, total: 40, commission: 0 });
});

test('«Todas las sucursales» trae las de todas las empresas, como el resto de Comisiones', async () => {
  const s = await seed();
  const ajena = oid();
  await Clinic.create({ _id: ajena, name: 'Dermazen', company: oid() });
  invalidateCompanyCache();
  await User.updateOne({ _id: s.nurse._id }, { $push: { clinics: { clinic: ajena, role: 'enfermero' } } });
  await s.sale();
  await s.sale({ clinic: ajena });
  const cuenta = async (query) => (await H.runController(ctrl.nursingRecommendations, s.req(query))).payload.summary.sales;
  assert.equal(await cuenta(), 2);
  assert.equal(await cuenta({ clinic: String(ajena) }), 1);
});

test('los dos PDF llevan los servicios recomendados; el de comisiones, solo los de ese enfermero', async () => {
  const s = await seed();
  await s.sale({ saleNumber: 'V-ANA' });
  await s.sale({ saleNumber: 'V-OTRO', recommendedBy: s.other._id });
  const puppeteer = require('puppeteer');
  const original = puppeteer.launch;
  let html = '';
  puppeteer.launch = async () => ({
    newPage: async () => ({ setContent: async (v) => { html = v; }, pdf: async () => Buffer.from('pdf') }),
    close: async () => {},
  });
  const res = { setHeader() {}, end() {}, status: (n) => ({ json: (b) => { throw new Error(`${n}: ${b.message} ${b.error || ''}`); } }) };
  try {
    await ctrl.nursingRecommendationsPdf(s.req(), res);
    assert.match(html, /V-ANA/);
    assert.match(html, /V-OTRO/);
    html = '';
    await ctrl.doctorReportPdf(s.req({ area: 'enfermeria', doctor: String(s.nurse._id) }), res);
    assert.match(html, /Servicios vendidos \(recomendados\)/);
    assert.match(html, /Servicios vendidos: <b>2<\/b>/);
    assert.match(html, /Sin definir/, 'sin tarifa no inventa un valor');
    assert.doesNotMatch(html, /Valor facturado|Paciente<|Estados considerados|Pendiente por pagar/, 'solo lo vendido y su comisión');
    assert.match(html, /01\/01\/2026 — 31\/01\/2026/, 'el período no se corre un día');
    assert.match(html, /V-ANA/);
    assert.doesNotMatch(html, /V-OTRO/);
    // Más de un año: el PDF de comisiones no tenía tope y no lo gana.
    await ctrl.doctorReportPdf(s.req({ area: 'enfermeria', doctor: String(s.nurse._id), start: '2025-01-01', end: '2026-12-31' }), res);
    assert.match(html, /V-ANA/);
    await ctrl.doctorReportPdf(s.req({ doctor: String(s.doctor._id) }), res);
    assert.doesNotMatch(html, /Servicios vendidos/);
  } finally { puppeteer.launch = original; }
});

test('la tarifa por recomendar: se guarda, suma a lo ganado, se paga una vez y queda congelada', async () => {
  const s = await seed();
  const bio = await Service.create({ name: 'BIO SCANER COMPUTARIZADO', slug: 'bio', clinic: s.clinicId, product: s.product._id });
  const llamar = async (fn, { body = {}, query = {}, params = {} } = {}) => {
    const r = s.req(query);
    Object.assign(r, { body, params });
    const out = await H.runController(fn, r);
    assert.ok(out.statusCode < 400, JSON.stringify(out.payload));
    return out.payload;
  };
  const tarifa = (body) => llamar(ctrl.saveNurseRecommendationRule, { body: { doctor: String(s.nurse._id), service: String(bio._id), ...body } });
  const fila = async (query = {}) => (await llamar(ctrl.doctorSummary, { query: { area: 'enfermeria', doctor: String(s.nurse._id), ...query } })).doctors[0];

  await s.sale({ saleNumber: 'V-1' }); // 2 × $30
  await s.sale({ saleNumber: 'V-2', clinic: s.branch, items: [{ ...s.item, quantity: 1, subtotal: 100, taxAmount: 15, lineTotal: 115 }] });
  await s.sale({ saleNumber: 'V-3', recommendedBy: s.other._id });

  // Sin tarifa: sale lo vendido y se puede definir.
  assert.deepEqual((await fila()).recommendationServices, [{ name: 'BIO SCANER COMPUTARIZADO', quantity: 3, total: 175, serviceId: String(bio._id), commission: null }]);

  await tarifa({ amountType: 'fixed', value: 5 });
  let f = await fila();
  assert.equal(f.recommendationServices[0].commission.value, 5);
  assert.equal(f.commissionTotal, 15, 'valor fijo por cada unidad vendida, en todas las sedes');
  assert.equal(f.pendingTotal, 15);
  assert.equal(f.services.length, 0, 'no se mezcla con lo que gana por atender');
  const lista = await llamar(ctrl.nursingRecommendations);
  assert.equal(lista.summary.commission, 15);
  assert.equal(lista.nurses.find((n) => n.name === 'Enfermero 2').lines[0].commission, null, 'la tarifa es de cada enfermero');

  await tarifa({ amountType: 'percent', value: 10 });
  assert.equal((await fila()).commissionTotal, 17.5, '10 % de lo facturado');
  await tarifa({ amountType: 'percent', value: 10, percentWithoutVat: true });
  assert.equal((await fila()).commissionTotal, 16, '10 % sin el IVA');
  await tarifa({ amountType: 'fixed', value: 5 });

  // La contabilización y Métricas usan el mismo valor, una sola vez.
  const { detail } = await ctrl.computeRecommendationCommissions(s.clinicId, new Date('2026-01-01T05:00:00Z'), new Date('2026-02-01T04:59:59Z'));
  assert.deepEqual(detail.map((d) => [d.source, d.amount, d.invoiceNumber]), [['recomendación', 10, 'V-1']]);
  const reporte = await llamar(ctrl.report);
  assert.equal(reporte.total, 10);

  const pago = { start: '2026-01-01', end: '2026-01-31', clinic: 'all', area: 'enfermeria', doctors: [String(s.nurse._id)] };
  assert.equal((await llamar(ctrl.createPayouts, { body: pago })).created[0].amount, 15);
  f = await fila();
  assert.deepEqual([f.paidTotal, f.pendingTotal], [15, 0]);
  // Lo pagado no cambia aunque la tarifa cambie o se quite.
  await tarifa({ amountType: 'fixed', value: 50 });
  assert.deepEqual([(await fila()).commissionTotal, (await fila()).pendingTotal], [15, 0]);
  await tarifa({ active: false });
  f = await fila();
  assert.deepEqual([f.paidTotal, f.pendingTotal], [15, 0]);
  assert.equal((await llamar(ctrl.nursingRecommendations)).nurses[0].lines.every((l) => l.paid), true);

  const doctor = s.req();
  doctor.body = { doctor: String(s.doctor._id), service: String(bio._id), value: 5 };
  assert.equal((await H.runController(ctrl.saveNurseRecommendationRule, doctor)).statusCode, 400);
});
