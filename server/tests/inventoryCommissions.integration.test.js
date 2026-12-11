const test = require('node:test');
const assert = require('node:assert/strict');
const H = require('./_integrationHelpers');
const Clinic = require('../models/Clinic');
const User = require('../models/User');
const Patient = require('../models/Patient');
const Product = require('../models/Product');
const Service = require('../models/AppointmentServiceItem');
const Appointment = require('../models/Appointment');
const Rule = require('../models/CommissionRule');
const Referral = require('../models/Referral');
const ctrl = require('../controllers/commissionController');
const { inventoryBase, servicesForDoctor, legacyServiceAllowed } = require('../utils/commissionInventory');

test.before(H.startDb); test.after(H.stopDb); test.beforeEach(H.resetDb);
const id = (v) => String(v._id || v);
const ok = (r) => { assert.ok(r.statusCode < 400, JSON.stringify(r.payload)); return r.payload; };
async function setup() {
  const clinic = await Clinic.create({ name: 'Inventory commissions' });
  const mk = (name) => User.create({ name, email: `${name}@test.com`, password: '123456', clinics: [{ clinic: clinic._id, role: 'doctor' }] });
  const [a, b] = await Promise.all([mk('Doctor A'), mk('Doctor B')]);
  const patient = await Patient.create({ clinic: clinic._id, firstName: 'Test', lastName: 'Patient' });
  const product = await Product.create({ clinic: clinic._id, code: 'S1', name: 'Shared pack', category: 'servicio', salePrice: 115,
    taxRate: 15, taxCategory: 'IVA_15', priceIncludesVat: true, createdAt: new Date('2026-01-01') });
  const service = await Service.create({ clinic: clinic._id, product: product._id, name: product.name, slug: 'shared pack' });
  const nursing = await Service.create({ clinic: clinic._id, name: 'Serum', slug: 'serum', nursingService: true });
  const rule = (doctor, scope, extra = {}) => Rule.create({ clinic: clinic._id, name: 'Rate', targetType: 'user', user: doctor._id,
    doctorServiceDoctor: doctor._id, managedFromDoctorCommissions: true, doctorCommissionScope: scope,
    appointmentService: scope === 'patient' ? null : service._id, amountType: 'fixed', amount: 7, ...extra });
  const appointment = (extra = {}) => Appointment.create({ clinic: clinic._id, patient: patient._id, doctor: a._id,
    date: new Date('2026-06-10T17:00:00Z'), startTime: '09:00', status: 'completada', agreedValue: 999,
    serviceItem: service._id, serviceName: service.name,
    additionalServices: [{ serviceItem: nursing._id, name: nursing.name }],
    serviceAttendants: [{ serviceItem: service._id, name: service.name, kind: 'doctor', doctors: [a._id, b._id] },
      { serviceItem: nursing._id, name: nursing.name, kind: 'enfermeria' }],
    turns: [{ kind: 'doctor', user: a._id, status: 'completado' }, { kind: 'doctor', user: b._id, status: 'completado' }], ...extra });
  const params = { clinic: 'all', start: '2026-06-01', end: '2026-06-30', doctor: `${a._id},${b._id}` };
  return { clinic, a, b, patient, product, service, nursing, rule, appointment, params };
}

test('commission service search excludes inventory items and filters before the result limit even with stale agenda links', async () => {
  const s = await setup();
  const sync = require('../utils/serviciosInventario');
  const originalSync = sync.sincronizarServiciosInventario;
  // A warm synchronization cache must not make old inventory links selectable.
  sync.sincronizarServiciosInventario = async () => null;
  try {
    const fixtures = [
      ...Array.from({ length: 55 }, (_, i) => ({ name: `AAA item ${i}`, category: 'insumo' })),
      { name: 'AAA programa', category: 'programa' },
      { name: 'AAA inactive', category: 'servicio', active: false },
      { name: 'AAA disabled', category: 'servicio', disabled: true },
      { name: 'ZZZ bookable service', category: 'servicio', disabled: true, bookableWhenDisabled: true },
    ];
    for (const [i, fixture] of fixtures.entries()) {
      const product = await Product.create({ clinic: s.clinic._id, code: `SEARCH-${i}`, salePrice: 10, ...fixture });
      await Service.create({ clinic: s.clinic._id, product: product._id, name: fixture.name, slug: Service.slugify(fixture.name) });
    }
    const search = async (q = '') => ok(await H.runController(ctrl.commissionServices,
      H.mockReq(s.clinic._id, s.a._id, {}, { query: { q } })));
    const results = await search();
    assert.deepEqual(results.map((v) => v.name), [s.service.name, 'ZZZ bookable service']);
    assert.deepEqual((await search('shared pack')).map((v) => v.serviceId), [id(s.service)]);
    assert.deepEqual(await search('AAA item'), []);
  } finally {
    sync.sincronizarServiciosInventario = originalSync;
  }
});

test('shared pack: each doctor earns their own fixed/percentage/patient rate; nursing and invoice value do not enter the base', async () => {
  const s = await setup();
  await s.rule(s.a, 'service', { amountType: 'percent', percent: 20, percentWithoutVat: true });
  await s.rule(s.b, 'patient', { amount: 3 });
  await s.appointment();
  let calc = await ctrl._calcularComisionesDoctores(s.clinic._id, s.params);
  assert.deepEqual(calc.lineas.map((l) => l.amount).sort((a,b) => a-b), [3, 20]);
  assert.equal(calc.lineas.find((l) => l.kind === 'servicio').base, 100);
  assert.ok(calc.lineas.every((l) => !l.serviceName.includes('Serum')));
  await s.rule(s.b, 'service', { amount: 8 });
  calc = await ctrl._calcularComisionesDoctores(s.clinic._id, s.params);
  assert.deepEqual(calc.lineas.map((l) => l.amount).sort((a,b) => a-b), [8, 20], 'service replaces patient base for that doctor only');
});

test('36 historical procedures across service variants agree in summary, calculation, PDF and payout', async () => {
  const s = await setup();
  const other = await Service.create({ clinic: s.clinic._id, product: s.product._id, name: 'Colposcopy', slug: 'colposcopy' });
  await s.rule(s.a, 'service', { amountType: 'percent', percent: 20, percentWithoutVat: true });
  await s.rule(s.a, 'service', { appointmentService: other._id, amountType: 'percent', percent: 20, percentWithoutVat: true });
  await s.rule(s.a, 'service', { appointmentService: s.nursing._id, amount: 999 });
  for (let i = 0; i < 36; i++) {
    const service = i < 32 ? s.service : other;
    await s.appointment({ serviceItem: service._id, serviceName: service.name,
      turns: [{ kind: 'doctor', user: s.a._id, status: 'completado' }],
      serviceAttendants: i < 6 ? [
        { serviceItem: service._id, kind: 'doctor', doctors: [s.a._id] },
        { serviceItem: s.nursing._id, kind: 'enfermeria' },
      ] : [],
    });
  }
  const params = { ...s.params, doctor: id(s.a) };
  const calc = await ctrl._calcularComisionesDoctores(s.clinic._id, params);
  assert.equal(calc.lineas.length, 36);
  assert.ok(calc.lineas.every((l) => l.amount === 20 && l.base === 100 && !l.pendingBase));
  const summary = ok(await H.runController(ctrl.doctorSummary,
    H.mockReq(s.clinic._id, s.a._id, {}, { query: params })));
  const doctor = summary.doctors.find((d) => d.doctorId === id(s.a));
  assert.equal(doctor.total, 36);
  assert.equal(doctor.services.find((v) => v.serviceId === id(s.service)).count, 32);
  assert.equal(doctor.services.find((v) => v.serviceId === id(other)).count, 4);
  assert.equal(doctor.services.find((v) => v.serviceId === id(s.nursing)).count, 0);
  assert.equal(doctor.commissionTotal, 720);
  const puppeteer = require('puppeteer');
  const launch = puppeteer.launch;
  let html = '';
  puppeteer.launch = async () => ({ newPage: async () => ({
    setContent: async (value) => { html = value; }, pdf: async () => Buffer.from('pdf'),
  }), close: async () => {} });
  try {
    await ctrl.doctorReportPdf(H.mockReq(s.clinic._id, s.a._id, {}, { query: params }), {
      setHeader() {}, end() {}, status(n) { return { json(v) { throw Error(`${n}: ${JSON.stringify(v)}`); } }; },
    });
    assert.match(html, /Shared pack/);
    assert.match(html, /Colposcopy/);
    assert.match(html, /\$720\.00/);
    assert.doesNotMatch(html, /Serum/);
  } finally { puppeteer.launch = launch; }
  const payout = ok(await H.runController(ctrl.createPayouts, H.mockReq(s.clinic._id, s.a._id,
    { start: params.start, end: params.end, doctors: [id(s.a)], clinic: 'all' })));
  assert.equal(payout.created[0].amount, 720);
});

test('historical fallback preserves explicit assignments and never guesses between multiple doctors', () => {
  const services = [{ id: 'main' }, { id: 'additional' }, { id: 'nursing' }];
  const catalog = { nursingById: new Map([['nursing', true]]) };
  const appt = { doctor: 'A', turns: [{ kind: 'doctor', user: 'A', status: 'completado' }] };
  assert.deepEqual(servicesForDoctor(appt, 'A', services, { catalog }), services.slice(0, 2));
  assert.deepEqual(servicesForDoctor({ ...appt, turns: [] }, 'A', services, { catalog }), services.slice(0, 2));
  assert.deepEqual(servicesForDoctor(appt, 'B', services, { catalog }), []);
  const assigned = { ...appt, serviceAttendants: [{ serviceItem: 'additional', kind: 'doctor', doctors: ['A'] }] };
  assert.deepEqual(servicesForDoctor(assigned, 'A', services, { catalog }), [services[1]], 'partial explicit assignments do not infer the other services');
  const multi = { ...appt, turns: [...appt.turns, { kind: 'doctor', user: 'B', status: 'completado' }] };
  assert.deepEqual(servicesForDoctor(multi, 'A', services, { catalog }), []);
  assert.deepEqual(servicesForDoctor(multi, 'B', services, { catalog }), []);
  assert.deepEqual(servicesForDoctor({ ...appt, turns: [{ kind: 'doctor', user: 'A', status: 'omitido' }] }, 'A', services, { catalog }), []);
});

test('historical multi-doctor visits pay each doctor only their configured services; explicit assignments still win', async () => {
  const s = await setup();
  const other = await Service.create({ clinic: s.clinic._id, product: s.product._id, name: 'Other procedure', slug: 'other procedure' });
  await s.rule(s.a, 'service', { amount: 4 });
  await s.rule(s.b, 'service', { appointmentService: other._id, amount: 6 });
  await s.rule(s.a, 'service', { appointmentService: s.nursing._id, amount: 999 });
  const legacy = await s.appointment({ serviceAttendants: [], additionalServices: [
    { serviceItem: other._id, name: other.name }, { serviceItem: s.nursing._id, name: s.nursing.name },
  ] });
  let calc = await ctrl._calcularComisionesDoctores(s.clinic._id, s.params);
  assert.deepEqual(calc.lineas.map((l) => [l.doctorId, l.serviceName, l.amount]).sort(), [
    [id(s.a), s.service.name, 4], [id(s.b), other.name, 6],
  ].sort());
  const summary = ok(await H.runController(ctrl.doctorSummary, H.mockReq(s.clinic._id, s.a._id, {}, { query: s.params })));
  for (const did of [id(s.a), id(s.b)]) {
    assert.equal(summary.doctors.find((d) => d.doctorId === did).services.filter((v) => v.count > 0).length, 1);
  }
  await s.rule(s.b, 'service', { amount: 3 });
  calc = await ctrl._calcularComisionesDoctores(s.clinic._id, s.params);
  assert.equal(calc.lineas.filter((l) => l.apptId === id(legacy)).length, 3, 'a shared configured service pays both doctors independently');
  const explicit = await s.appointment({ serviceAttendants: [{ serviceItem: s.service._id, kind: 'doctor', doctors: [s.a._id] }] });
  calc = await ctrl._calcularComisionesDoctores(s.clinic._id, s.params);
  assert.deepEqual(calc.lineas.filter((l) => l.apptId === id(explicit)).map((l) => l.doctorId), [id(s.a)]);
});

test('summary uses the effective rule for historical catalog aliases and keeps equal-name service ids separate', async () => {
  const s = await setup();
  const companyA = new H.mongoose.Types.ObjectId();
  const companyB = new H.mongoose.Types.ObjectId();
  await Service.updateOne({ _id: s.service._id }, { company: companyA });
  const duplicate = await Service.create({ clinic: s.clinic._id, company: companyB,
    product: s.product._id, name: s.service.name.toUpperCase(), slug: s.service.slug });
  await s.rule(s.a, 'service', { amount: 4 });
  await s.appointment({ serviceAttendants: [], turns: [{ kind: 'doctor', user: s.a._id, status: 'completado' }] });
  await s.appointment({ serviceItem: duplicate._id, serviceName: duplicate.name,
    serviceAttendants: [], turns: [{ kind: 'doctor', user: s.a._id, status: 'completado' }] });
  let summary = ok(await H.runController(ctrl.doctorSummary, H.mockReq(s.clinic._id, s.a._id, {}, { query: s.params })));
  let doctor = summary.doctors.find((d) => d.doctorId === id(s.a));
  assert.equal(doctor.services.find((v) => v.serviceId === id(s.service)).count, 2, 'name fallback matches the same effective rule as the calculator');
  assert.equal(doctor.commissionTotal, 8);
  await s.rule(s.a, 'service', { appointmentService: duplicate._id, amount: 9 });
  summary = ok(await H.runController(ctrl.doctorSummary, H.mockReq(s.clinic._id, s.a._id, {}, { query: s.params })));
  doctor = summary.doctors.find((d) => d.doctorId === id(s.a));
  assert.equal(doctor.services.find((v) => v.serviceId === id(s.service)).count, 1);
  assert.equal(doctor.services.find((v) => v.serviceId === id(duplicate)).count, 1);
  assert.equal(doctor.services.find((v) => v.serviceId === id(s.service)).commission.earned, 4);
  assert.equal(doctor.services.find((v) => v.serviceId === id(duplicate)).commission.earned, 9);
});

test('performed services with missing historical prices retain their counts and report pending calculation separately', async () => {
  const s = await setup();
  await s.rule(s.a, 'service', { amountType: 'percent', percent: 10 });
  await Product.updateOne({ _id: s.product._id }, { commissionPriceHistory: [], updatedAt: new Date('2026-07-01') }, { timestamps: false });
  for (let i = 0; i < 7; i++) await s.appointment();
  const summary = ok(await H.runController(ctrl.doctorSummary, H.mockReq(s.clinic._id, s.a._id, {}, { query: s.params })));
  const service = summary.doctors.find((d) => d.doctorId === id(s.a)).services.find((v) => v.serviceId === id(s.service));
  assert.equal(service.count, 7);
  assert.equal(service.commission.value, 10);
  assert.equal(service.commission.pendingCount, 7);
  assert.equal(service.commission.earned, 0, 'missing prices are not invented');
});

test('configured service rates can be paid while an ignored old percentage base remains stored', async () => {
  const s = await setup();
  await s.rule(s.a, 'patient', { amountType: 'percent', percent: 10 });
  await s.rule(s.a, 'service', { amount: 7 });
  await s.appointment();
  const calc = await ctrl._calcularComisionesDoctores(s.clinic._id, s.params);
  assert.equal(calc.lineas.length, 1);
  assert.equal(calc.lineas[0].kind, 'servicio');
  assert.equal(calc.lineas[0].amount, 7);
  const payout = ok(await H.runController(ctrl.createPayouts, H.mockReq(s.clinic._id, s.a._id,
    { start: s.params.start, end: s.params.end, doctors: [id(s.a)], clinic: 'all' })));
  assert.equal(payout.created[0].amount, 7);
});

test('confirmed legacy inventory prices preserve their provenance when later inventory prices change', async () => {
  const s = await setup();
  const verifiedAt = new Date('2026-06-20T12:00:00Z');
  await Product.updateOne({ _id: s.product._id }, { commissionPriceHistory: [{
    validFrom: new Date('2026-06-01T05:00:00Z'), salePrice: 115, taxRate: 15,
    taxCategory: 'IVA_15', priceIncludesVat: true,
    source: 'user_confirmed_current_price_for_legacy_period', verifiedAt,
  }] });
  const product = await Product.findById(s.product._id);
  product.salePrice = 172.5;
  await product.save();
  const saved = await Product.findById(s.product._id).lean();
  assert.equal(saved.commissionPriceHistory[0].source, 'user_confirmed_current_price_for_legacy_period');
  assert.equal(+saved.commissionPriceHistory[0].verifiedAt, +verifiedAt);
  assert.equal(inventoryBase(saved, new Date('2026-06-10'), true).base, 100);
  assert.equal(inventoryBase(saved, new Date(Date.now() + 1000), true).base, 150);
});

test('history preserves the price at service time after a 50% inventory increase and respects both VAT conventions', async () => {
  const s = await setup();
  await Product.findOneAndUpdate({ _id: s.product._id }, { salePrice: 172.5 });
  const p = await Product.findById(s.product._id).lean();
  assert.equal(inventoryBase(p, new Date('2026-06-10'), true).base, 100);
  assert.equal(inventoryBase(p, new Date(Date.now() + 1000), true).base, 150);
  const net = { commissionPriceHistory: [{ validFrom: new Date('2026-01-01'), salePrice: 100, taxRate: 15, taxCategory: 'IVA_15', priceIncludesVat: false }] };
  assert.equal(inventoryBase(net, new Date('2026-06-10'), true).base, 100, 'VAT must not be subtracted twice');
  assert.equal(inventoryBase(net, new Date('2026-06-10'), false).base, 100);
  assert.equal(inventoryBase(p, new Date('2025-01-01')).base, null, 'unknown historical prices are not invented');
});

test('only assigned services earn commissions; canje, courtesy and service-specific courtesy remain excluded', async () => {
  const s = await setup(); await s.rule(s.a, 'service');
  await s.appointment({ serviceAttendants: [{ serviceItem: s.service._id, kind: 'doctor', doctors: [s.b._id] }] });
  await s.appointment({ isCanje: true });
  await s.appointment({ isCortesia: true });
  await s.appointment({ noChargeServices: [{ serviceItem: s.service._id, kind: 'cortesia' }] });
  const calc = await ctrl._calcularComisionesDoctores(s.clinic._id, s.params);
  assert.equal(calc.lineas.length, 0);
});

test('summary lists configured services without activity and does not read clinical histories or reconcile billing', async () => {
  const s = await setup(); await s.rule(s.a, 'service');
  const history = require('../models/ClinicalRecord');
  const Sale = require('../models/Sale');
  const orig = history.aggregate, saleFind = Sale.find;
  history.aggregate = () => { throw Error('Unexpected clinical history lookup'); };
  Sale.find = () => { throw Error('Unexpected billing lookup'); };
  try {
    const result = ok(await H.runController(ctrl.doctorSummary, H.mockReq(s.clinic._id, s.a._id, {}, { query: { ...s.params, paged: '1', limit: '5' } })));
    const row = result.doctors.find((d) => d.doctorId === id(s.a));
    assert.equal(row.services.length, 1); assert.equal(row.services[0].count, 0);
    assert.equal(row.services[0].commission.value, 7);
  } finally { history.aggregate = orig; Sale.find = saleFind; }
});

test('referral commission belongs to the referring doctor and uses inventory price independently of the attending doctor', async () => {
  const s = await setup();
  await s.rule(s.a, 'referral', { amountType: 'percent', percent: 10, percentWithoutVat: true });
  const ref = await Referral.create({ clinic: s.clinic._id, patient: s.patient._id, fromDoctor: s.a._id, toDoctor: s.b._id });
  await s.appointment({ doctor: s.b._id, turns: [{ kind: 'doctor', user: s.b._id, status: 'completado' }], referral: ref._id,
    serviceAttendants: [{ serviceItem: s.service._id, kind: 'doctor', doctors: [s.b._id] }] });
  const calc = await ctrl._calcularComisionesDoctores(s.clinic._id, s.params);
  assert.equal(calc.lineas.length, 1); assert.equal(calc.lineas[0].doctorId, id(s.a));
  assert.equal(calc.lineas[0].kind, 'derivacion'); assert.equal(calc.lineas[0].amount, 10);
});

test('missing inventory linkage prevents payout; global patient percentages cannot be saved', async () => {
  const s = await setup(); await s.rule(s.a, 'service', { amountType: 'percent', percent: 20 });
  await Service.updateOne({ _id: s.service._id }, { product: null }); await s.appointment();
  const calc = await ctrl._calcularComisionesDoctores(s.clinic._id, s.params);
  assert.equal(calc.lineas[0].pendingBase, true); assert.equal(calc.lineas[0].amount, 0);
  const payout = await H.runController(ctrl.createPayouts, H.mockReq(s.clinic._id, s.a._id,
    { start: s.params.start, end: s.params.end, doctors: [id(s.a)], clinic: 'all' }));
  assert.equal(payout.statusCode, 409);
  const save = await H.runController(ctrl.saveDoctorPatientRule, H.mockReq(s.clinic._id, s.a._id,
    { doctor: id(s.a), amountType: 'percent', value: 10 }));
  assert.equal(save.statusCode, 400);
});

test('spreadsheet bulk updates and document edits preserve the inventory price timeline', async () => {
  const s = await setup();
  await Product.bulkWrite([{ updateOne: { filter: { _id: s.product._id }, update: { $set: { salePrice: 230 } } } }]);
  let p = await Product.findById(s.product._id);
  assert.equal(p.commissionPriceHistory.length, 2);
  assert.equal(inventoryBase(p, new Date('2026-06-10'), true).base, 100);
  p.salePrice = 345; await p.save();
  p = await Product.findById(s.product._id);
  assert.equal(p.commissionPriceHistory.length, 3);
  assert.equal(inventoryBase(p, new Date(Date.now() + 1000), true).base, 300);
  const [inserted] = await Product.insertMany([{ clinic: s.clinic._id, code: 'BULK', name: 'Imported', category: 'servicio', salePrice: 50 }]);
  assert.equal(inserted.commissionPriceHistory.length, 1);
});

test('configured historical services are included in payment and PDF without assignment warnings', async () => {
  const s = await setup(); await s.rule(s.a, 'service', { amountType: 'percent', percent: 20, percentWithoutVat: true });
  await s.appointment();
  await s.appointment({ isCanje: true });
  const puppeteer = require('puppeteer');
  const original = puppeteer.launch; let html = '';
  puppeteer.launch = async () => ({ newPage: async () => ({ setContent: async (v) => { html = v; }, pdf: async () => Buffer.from('pdf') }), close: async () => {} });
  try {
    const req = H.mockReq(s.clinic._id, s.a._id, {}, { query: { ...s.params, doctor: id(s.a) } });
    await ctrl.doctorReportPdf(req, { setHeader() {}, end() {}, status(n) { return { json(v) { throw Error(`${n}: ${JSON.stringify(v)}`); } }; } });
    assert.match(html, /Shared pack/); assert.match(html, /20%/); assert.match(html, /\$100\.00/);
    assert.doesNotMatch(html, /Serum|canje:|sin tarifa definida/);
  } finally { puppeteer.launch = original; }
  const unassigned = await s.appointment({ serviceAttendants: [] });
  const calc = await ctrl._calcularComisionesDoctores(s.clinic._id, s.params);
  assert.equal(calc.lineas.find((l) => l.apptId === id(unassigned))?.amount, 20, 'historical service belongs to the doctor who configured it');
  assert.ok(!calc.lineas.some((l) => l.pendingBase));
  const payout = ok(await H.runController(ctrl.createPayouts, H.mockReq(s.clinic._id, s.a._id,
    { start: s.params.start, end: s.params.end, doctors: [id(s.a)], clinic: 'all' })));
  assert.equal(payout.created[0].amount, 40, 'explicit and configured historical services remain payable');
});

test('paid commissions keep their saved base and amount after changes to prices or rates', async () => {
  const s = await setup(); const rule = await s.rule(s.a, 'service', { amountType: 'percent', percent: 20, percentWithoutVat: true });
  await s.appointment();
  const result = ok(await H.runController(ctrl.createPayouts, H.mockReq(s.clinic._id, s.a._id,
    { start: s.params.start, end: s.params.end, doctors: [id(s.a)], clinic: 'all' })));
  assert.equal(result.created[0].amount, 20);
  await Rule.updateOne({ _id: rule._id }, { percent: 40 });
  await Product.updateOne({ _id: s.product._id }, { salePrice: 230 });
  let calc = await ctrl._calcularComisionesDoctores(s.clinic._id, s.params);
  assert.equal(calc.lineas[0].amount, 20); assert.equal(calc.lineas[0].base, 100);
  assert.equal(calc.lineas[0].percent, 20); assert.equal(calc.lineas[0].pagada, true);
  await Rule.deleteOne({ _id: rule._id });
  calc = await ctrl._calcularComisionesDoctores(s.clinic._id, s.params);
  assert.equal(calc.lineas.length, 1); assert.equal(calc.lineas[0].amount, 20);
});

test('editing a legacy service rate without scope updates the existing rule instead of leaving an older competing rate', async () => {
  const s = await setup(); const rule = await s.rule(s.a, 'service');
  await Rule.collection.updateOne({ _id: rule._id }, { $unset: { doctorCommissionScope: '' } });
  const result = ok(await H.runController(ctrl.saveDoctorServiceRule, H.mockReq(s.clinic._id, s.a._id,
    { doctor: id(s.a), service: id(s.service), value: 9, amountType: 'fixed' })));
  assert.equal(result.rules[0].amount, 9);
  assert.equal(await Rule.countDocuments({ doctorServiceDoctor: s.a._id, appointmentService: s.service._id }), 1);
  assert.equal(id(result.rules[0]), id(rule));
});

test('absence condition limits six historical procedures to two, while explicit service assignments prevail', async () => {
  const s = await setup();
  await s.rule(s.a, 'service', { legacyAbsentDoctor: s.b._id });
  await s.rule(s.a, 'patient', { amount: 3 });
  const allowed = [];
  for (let i = 0; i < 6; i++) {
    const appt = await s.appointment({ serviceAttendants: [], turns: [
      { kind: 'doctor', user: s.a._id, status: 'completado' },
      ...(i < 4 ? [{ kind: 'doctor', user: s.b._id, status: 'completado' }] : []),
    ] });
    if (i >= 4) allowed.push(id(appt));
  }
  const params = { ...s.params, doctor: id(s.a) };
  let calc = await ctrl._calcularComisionesDoctores(s.clinic._id, params);
  assert.deepEqual(calc.lineas.map((l) => l.apptId).sort(), allowed.sort());
  assert.ok(calc.lineas.every((l) => l.kind === 'servicio' && l.amount === 7), 'excluded services never fall back to a patient commission');
  const summary = ok(await H.runController(ctrl.doctorSummary, H.mockReq(s.clinic._id, s.a._id, {}, { query: params })));
  const rate = summary.doctors[0].services.find((v) => v.serviceId === id(s.service));
  assert.equal(rate.count, 2);
  assert.equal(rate.commission.earned, 14);
  assert.equal(rate.commission.legacyAbsentDoctor, id(s.b));
  const puppeteer = require('puppeteer');
  const launch = puppeteer.launch;
  let html = '';
  puppeteer.launch = async () => ({ newPage: async () => ({
    setContent: async (value) => { html = value; }, pdf: async () => Buffer.from('pdf'),
  }), close: async () => {} });
  try {
    await ctrl.doctorReportPdf(H.mockReq(s.clinic._id, s.a._id, {}, { query: params }), {
      setHeader() {}, end() {}, status(n) { return { json(v) { throw Error(`${n}: ${JSON.stringify(v)}`); } }; },
    });
    assert.equal((html.match(/Shared pack/g) || []).length, 2, 'PDF contains exactly the two eligible service lines');
    assert.match(html, /\$14\.00/);
  } finally { puppeteer.launch = launch; }
  const explicit = await s.appointment();
  calc = await ctrl._calcularComisionesDoctores(s.clinic._id, params);
  assert.equal(calc.lineas.length, 3);
  assert.ok(calc.lineas.some((l) => l.apptId === id(explicit)), 'a service explicitly assigned to A pays even when B participates');
  const payout = ok(await H.runController(ctrl.createPayouts, H.mockReq(s.clinic._id, s.a._id,
    { start: params.start, end: params.end, doctors: [id(s.a)], clinic: 'all' })));
  assert.equal(payout.created[0].amount, 21);
});

test('absence condition checks the primary doctor and non-omitted doctor turns, including populated ids', () => {
  const rule = { legacyAbsentDoctor: { _id: 'B' } };
  assert.equal(legacyServiceAllowed({ doctor: { _id: 'B' } }, rule), false);
  assert.equal(legacyServiceAllowed({ doctor: 'A', turns: [{ kind: 'doctor', user: { _id: 'B' }, status: 'pendiente' }] }, rule), false);
  assert.equal(legacyServiceAllowed({ doctor: 'A', turns: [{ kind: 'doctor', user: 'B', status: 'omitido' }] }, rule), true);
  assert.equal(legacyServiceAllowed({ doctor: 'A', turns: [{ kind: 'enfermeria', user: 'B' }] }, rule), true);
  assert.equal(legacyServiceAllowed({ doctor: 'B', serviceAttendants: [{ serviceItem: 'pack', doctors: ['A'] }] }, rule), true);
  assert.equal(legacyServiceAllowed({ doctor: 'B' }, {}), true);
});

test('saving and clearing absence conditions validates the selected doctor', async () => {
  const s = await setup();
  const body = { doctor: id(s.a), service: id(s.service), value: 7, amountType: 'fixed', legacyAbsentDoctor: id(s.b) };
  const save = (patch = {}) => H.runController(ctrl.saveDoctorServiceRule, H.mockReq(s.clinic._id, s.a._id, { ...body, ...patch }));
  const result = ok(await save());
  assert.equal(id(result.rules[0].legacyAbsentDoctor), id(s.b));
  for (const value of [id(s.a), 'invalid', '000000000000000000000001']) assert.equal((await save({ legacyAbsentDoctor: value })).statusCode, 400);
  assert.equal(ok(await save({ legacyAbsentDoctor: null })).rules[0].legacyAbsentDoctor, null);
});

test('calendar service filters include additional services and historical snapshots for single and multiple selections', async () => {
  const s = await setup();
  const main = await Service.create({ clinic: s.clinic._id, name: 'Main procedure', slug: 'main procedure' });
  await s.appointment({ serviceItem: main._id, serviceName: main.name,
    additionalServices: [{ serviceItem: s.service._id, name: s.service.name }] });
  await s.appointment({ serviceItem: null, serviceName: s.service.name, additionalServices: [] });
  await s.appointment({ serviceItem: main._id, serviceName: main.name, additionalServices: [] });
  const apptCtrl = require('../controllers/appointmentController');
  for (const service of [id(s.service), `${id(s.service)},${id(s.nursing)}`]) {
    const result = ok(await H.runController(apptCtrl.getCalendarSummary, H.mockReq(s.clinic._id, s.a._id, {}, {
      query: { startDate: s.params.start, endDate: s.params.end, doctor: id(s.a), service },
    })));
    assert.equal(result.reduce((n, day) => n + day.total, 0), 2);
  }
});
