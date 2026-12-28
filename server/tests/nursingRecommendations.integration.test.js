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
  assert.deepEqual(r.payload.summary, { nurses: 2, sales: 2, quantity: 3, total: 90 });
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
  assert.deepEqual(r.payload.summary, { nurses: 1, sales: 1, quantity: 4, total: 140 });
  assert.deepEqual(r.payload.nurses[0].services.map((x) => [x.name, x.quantity, x.total]),
    [['BIO SCANER COMPUTARIZADO', 2, 60], ['DETOX PLUS', 1, 40], ['PLAN VITAL (BIORESONANCIA)', 1, 40]]);
  const servicio = await Service.create({ name: 'Detox Plus', slug: 'detox', clinic: s.clinicId, product: detox._id });
  const solo = await H.runController(ctrl.nursingRecommendations, s.req({ service: String(servicio._id) }));
  assert.deepEqual(solo.payload.summary, { nurses: 1, sales: 1, quantity: 1, total: 40 });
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
    assert.match(html, /Servicios recomendados/);
    assert.match(html, /01\/01\/2026 — 31\/01\/2026/, 'el período no se corre un día');
    assert.match(html, /V-ANA/);
    assert.doesNotMatch(html, /V-OTRO/);
    assert.match(html, /Total ganado:<\/td><td class="val">\$0\.00/, 'recomendar no suma comisión por sí solo');
    // Más de un año: el PDF de comisiones no tenía tope y no lo gana.
    await ctrl.doctorReportPdf(s.req({ area: 'enfermeria', doctor: String(s.nurse._id), start: '2025-01-01', end: '2026-12-31' }), res);
    assert.match(html, /V-ANA/);
    await ctrl.doctorReportPdf(s.req({ doctor: String(s.doctor._id) }), res);
    assert.doesNotMatch(html, /Servicios recomendados/);
  } finally { puppeteer.launch = original; }
});
