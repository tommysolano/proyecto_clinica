/**
 * VARIAS EMPRESAS (oct-2026).
 *
 * Una empresa = una razón social con sus sucursales. Agenda, personal, ventas,
 * catálogo y contabilidad son de cada una; los pacientes y el CRM, de todas. Se
 * vigila que nada de una empresa se cuele en la otra por los sitios que antes
 * decían «toda la organización», y las dos operaciones nuevas: copiar el catálogo
 * y mover una sucursal (la operación se va, el historial se queda).
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const H = require('./_integrationHelpers');

const Company = require('../models/Company');
const Clinic = require('../models/Clinic');
const User = require('../models/User');
const Product = require('../models/Product');
const Appointment = require('../models/Appointment');
const AppointmentServiceItem = require('../models/AppointmentServiceItem');
const companies = require('../utils/companies');
const { sucursalesVisibles, sucursalesAlcanzables, alcanzaSucursal, validarSucursalDestino } = require('../utils/clinicScope');
const { sincronizarServiciosInventario } = require('../utils/serviciosInventario');
const serviceItems = require('../controllers/appointmentServiceItemController');
const companyCtrl = require('../controllers/companyController');
const clinicCtrl = require('../controllers/clinicController');

const { ObjectId } = H.mongoose.Types;

test.before(async () => { await H.startDb(); });
test.after(async () => { await H.stopDb(); });
test.beforeEach(async () => { await H.resetDb(); companies.invalidateCompanyCache(); });

const ok = (r) => { assert.ok(r.statusCode < 400, JSON.stringify(r.payload)); return r.payload; };
const ids = (list) => (list || []).map(String).sort();

async function seed() {
  const shiluv = await Company.create({ name: 'Shiluv', isDefault: true });
  const otra = await Company.create({ name: 'Otra' });
  const [a1, a2, b1] = await Clinic.create([
    { name: 'Central', company: shiluv._id },
    { name: 'Extension', company: shiluv._id },
    { name: 'Norte', company: otra._id },
  ]);
  const crear = (name, clinics, extras = {}) => User.create({
    name, email: `${name.toLowerCase()}@t.com`, password: 'secreto123', clinics, ...extras });
  const admin = await crear('Admin', [{ clinic: a1._id, role: 'admin' }]);
  const asesor = await crear('Asesor', [{ clinic: a1._id, role: 'call_center' }]);
  const rotativo = await crear('Rotativo', [{ clinic: a1._id, role: 'doctor' }], { worksInAllClinics: true });
  await companies.refreshCompanyCache();
  return { shiluv, otra, a1, a2, b1, admin, asesor, rotativo };
}

const req = (clinicId, user, role, extra = {}) => ({ clinicId: String(clinicId), user, role, query: {}, ...extra });

test('los reportes son de la empresa ACTIVA para todos; el CRM ve la agenda y actúa en todas', async () => {
  const { a1, a2, b1, admin, asesor } = await seed();
  assert.deepEqual(ids(sucursalesVisibles(req(a1._id, admin, 'admin'))), ids([a1._id, a2._id]));
  // Reportes, ventas y cobros: solo la empresa activa, también para call center y marketing…
  for (const role of ['call_center', 'marketing']) {
    assert.deepEqual(ids(sucursalesVisibles(req(a1._id, asesor, role))), ids([a1._id, a2._id]), `${role}: lista su empresa activa`);
    assert.deepEqual(ids(sucursalesVisibles(req(b1._id, asesor, role))), ids([b1._id]), `${role}: al cambiar de empresa, la otra`);
    // …pero su AGENDA y lo que pueden tocar es de todas.
    assert.equal(sucursalesAlcanzables(req(a1._id, asesor, role)), null, `${role}: actúa en todas`);
    assert.equal(alcanzaSucursal(req(a1._id, asesor, role), b1._id), true);
  }
  assert.deepEqual(ids(sucursalesAlcanzables(req(a1._id, admin, 'admin'))), ids([a1._id, a2._id]), 'administración: igual que lo que lista');
  assert.equal(alcanzaSucursal(req(a1._id, admin, 'admin'), b1._id), false);
  // El super-admin también trabaja en la empresa de su sucursal activa (cambia de empresa al cambiar de sucursal).
  assert.deepEqual(ids(sucursalesVisibles(req(a1._id, { isSuperAdmin: true }, 'admin'))), ids([a1._id, a2._id]));
});

test('«trabaja en todas las sucursales» = todas las de SUS empresas', async () => {
  const { otra, a2, b1, rotativo } = await seed();
  const doc = await User.findById(rotativo._id);
  assert.deepEqual(ids(doc.companies), ids([(await Company.findOne({ isDefault: true }))._id]), 'se completa al guardar');
  assert.equal(doc.getRoleForClinic(a2._id), 'doctor', 'otra sucursal de su empresa');
  assert.equal(doc.getRoleForClinic(b1._id), null, 'la otra empresa no');
  assert.equal(await User.countDocuments(User.enSucursal(b1._id, 'doctor')), 0);

  // Se le añade la otra empresa: ahora también atiende allí.
  doc.companies.push(otra._id);
  await doc.save();
  assert.equal(doc.getRoleForClinic(b1._id), 'doctor');
  assert.equal(await User.countDocuments(User.enSucursal(b1._id, 'doctor')), 1);
});

test('agendar en otra empresa: el CRM sí, administración de otra empresa no', async () => {
  const { a1, b1, admin, asesor } = await seed();
  const deAdmin = await validarSucursalDestino(req(a1._id, admin, 'admin'), String(b1._id));
  assert.equal(deAdmin.ok, false);
  assert.equal(deAdmin.status, 403);
  const delAsesor = await validarSucursalDestino(req(a1._id, asesor, 'call_center'), String(b1._id));
  assert.equal(delAsesor.ok, true);
});

test('cada empresa ofrece SUS servicios al agendar, aunque se llamen igual', async () => {
  const { a1, b1, asesor } = await seed();
  await Product.collection.insertMany([
    { clinic: a1._id, code: 'S1', name: 'Consulta', category: 'servicio', active: true, unlimited: true },
    { clinic: b1._id, code: 'S1', name: 'Consulta', category: 'servicio', active: true, unlimited: true },
    { clinic: b1._id, code: 'S2', name: 'Masaje', category: 'servicio', active: true, unlimited: true },
  ]);
  await sincronizarServiciosInventario({ force: true });
  assert.equal(await AppointmentServiceItem.countDocuments({ slug: 'consulta' }), 2, 'una Consulta por empresa');
  // El asesor está en Central y agenda en Norte (otra empresa): ve el catálogo de Norte.
  const r = ok(await H.runController(serviceItems.list, H.mockReq(String(a1._id), asesor._id, {},
    { role: 'call_center', query: { clinic: String(b1._id) } })));
  assert.deepEqual(r.map((i) => i.name).sort(), ['Consulta', 'Masaje']);
  const propio = ok(await H.runController(serviceItems.list, H.mockReq(String(a1._id), asesor._id, {}, { role: 'call_center' })));
  assert.deepEqual(propio.map((i) => i.name), ['Consulta']);
});

test('copiar el catálogo: independiente, sin stock y sin duplicar lo que ya hay', async () => {
  const { shiluv, otra, a1, b1 } = await seed();
  const ampolla = new ObjectId();
  await Product.collection.insertMany([
    { _id: ampolla, clinic: a1._id, code: 'A1', name: 'Ampolla', category: 'insumo', active: true, stock: 40, salePrice: 5,
      stockByClinic: [{ clinic: a1._id, stock: 40 }] },
    { clinic: a1._id, code: 'S1', name: 'Suero', category: 'servicio', active: true, unlimited: true, salePrice: 30,
      components: [{ product: ampolla, quantity: 2 }] },
    { clinic: b1._id, code: 'S1', name: 'Suero de Norte', category: 'servicio', active: true, unlimited: true, salePrice: 25 },
  ]);
  const superAdmin = { _id: new ObjectId(), isSuperAdmin: true };
  const r = ok(await H.runController(companyCtrl.copyCatalog, { ...H.mockReq(String(a1._id), superAdmin._id,
    { fromCompany: String(shiluv._id) }, { params: { id: String(otra._id) } }), user: superAdmin }));
  assert.deepEqual([r.copied, r.skipped], [1, 1], 'la Ampolla se copia; S1 ya existía en Norte');
  const copia = await Product.findOne({ clinic: b1._id, code: 'A1' }).lean();
  assert.equal(copia.stock, 0);
  assert.deepEqual(copia.stockByClinic, []);
  assert.equal(copia.salePrice, 5);
  assert.equal((await Product.findOne({ clinic: b1._id, code: 'S1' }).lean()).name, 'Suero de Norte', 'no se pisa');
  // Independientes: cambiar el precio en una no toca la otra.
  await Product.updateOne({ _id: copia._id }, { $set: { salePrice: 9 } });
  assert.equal((await Product.findById(ampolla).lean()).salePrice, 5);
});

test('mover una sucursal: la operación pasa a la otra empresa y el historial se queda', async () => {
  const { otra, a2, admin } = await seed();
  const enfermera = await User.create({ name: 'Enf', email: 'enf@t.com', password: 'secreto123',
    clinics: [{ clinic: a2._id, role: 'enfermero' }] });
  const patient = new ObjectId();
  const manana = new Date(Date.now() + 2 * 86400000);
  const ayer = new Date(Date.now() - 2 * 86400000);
  const [futura, pasada] = await Appointment.collection.insertMany([
    { clinic: a2._id, patient, date: manana, status: 'pendiente' },
    { clinic: a2._id, patient, date: ayer, status: 'completada' },
  ]).then((r) => Object.values(r.insertedIds));

  const superAdmin = await User.findById(admin._id);
  superAdmin.isSuperAdmin = true;
  const r = ok(await H.runController(clinicCtrl.moveClinic, { ...H.mockReq(String(a2._id), admin._id,
    { company: String(otra._id) }, { params: { id: String(a2._id) } }), user: superAdmin }));
  const nueva = r.clinic;
  assert.equal(String(nueva.company), String(otra._id));
  assert.equal(nueva.name, 'Extension');
  assert.deepEqual([r.moved.staff, r.moved.appointments], [1, 1]);

  const origen = await Clinic.findById(a2._id).lean();
  assert.equal(origen.active, false);
  assert.equal(String(origen.company), String((await Company.findOne({ isDefault: true }))._id), 'sigue en su empresa');
  assert.equal(String(origen.movedTo), String(nueva._id));
  assert.equal(String((await Appointment.findById(futura).lean()).clinic), String(nueva._id), 'la cita futura se va');
  assert.equal(String((await Appointment.findById(pasada).lean()).clinic), String(a2._id), 'la pasada se queda');
  const movida = await User.findById(enfermera._id).lean();
  assert.deepEqual(movida.clinics.map((c) => [String(c.clinic), c.role]), [[String(nueva._id), 'enfermero']]);
  assert.ok(ids(movida.companies).includes(String(otra._id)));
});

test('al arrancar: sin empresas se crea la principal y se le asigna todo', async () => {
  const [central] = await Clinic.create([{ name: 'Central', nombreComercial: 'Shiluv' }, { name: 'Lab' }]);
  await User.create({ name: 'Doc', email: 'doc@t.com', password: 'secreto123', clinics: [{ clinic: central._id, role: 'doctor' }] });
  await AppointmentServiceItem.collection.insertOne({ name: 'Consulta', slug: 'consulta', clinic: central._id, active: true });
  const r = await companies.ensureCompanies();
  const principal = await Company.findOne({ isDefault: true }).lean();
  assert.equal(principal.name, 'Shiluv');
  assert.equal(await Clinic.countDocuments({ company: principal._id }), 2);
  assert.deepEqual(ids((await User.findOne({ name: 'Doc' }).lean()).companies), [String(principal._id)]);
  assert.equal(String((await AppointmentServiceItem.findOne({}).lean()).company), String(principal._id));
  // Idempotente.
  await companies.ensureCompanies();
  assert.equal(await Company.countDocuments(), 1);
  assert.equal(r.company, String(principal._id));
});

test('agenda del call center (27-12-2026): lista TODAS las empresas, filtra por una y abre por id', async () => {
  const { shiluv, otra, a1, a2, b1, asesor } = await seed();
  const appointments = require('../controllers/appointmentController');
  const Patient = require('../models/Patient');
  require('../models/Referral'); require('../models/Treatment'); // los popula getAppointment
  const patient = await Patient.create({ clinic: a1._id, firstName: 'ANA', lastName: 'PAZ' });
  const hoy = new Date();
  const dia = `${hoy.getFullYear()}-${String(hoy.getMonth() + 1).padStart(2, '0')}-${String(hoy.getDate()).padStart(2, '0')}`;
  const [, , enNorte] = await Appointment.create([a1, a2, b1].map((clinic) => ({ clinic: clinic._id, patient: patient._id, date: hoy, startTime: '10:00' })));

  for (const role of ['call_center', 'marketing']) {
    const sedes = async (clinic, activa = a1) => ids(ok(await H.runController(appointments.getAppointments,
      H.mockReq(String(activa._id), asesor._id, {}, { role, query: { clinic, startDate: dia, endDate: dia } })))
      .map((c) => c.clinic._id));
    assert.deepEqual(await sedes('all'), ids([a1._id, a2._id, b1._id]), `${role}: todas las empresas`);
    assert.deepEqual(await sedes('all', b1), ids([a1._id, a2._id, b1._id]), `${role}: da igual la del menú`);
    assert.deepEqual(await sedes(`company:${shiluv._id}`), ids([a1._id, a2._id]), `${role}: solo Shiluv`);
    assert.deepEqual(await sedes(`company:${otra._id}`), ids([b1._id]), `${role}: solo la otra`);
    assert.deepEqual(await sedes(String(b1._id)), ids([b1._id]), `${role}: una sucursal de otra empresa`);
    assert.deepEqual(await sedes('company:nada'), [], `${role}: una empresa que no existe no abre nada`);
    // El calendario cuenta lo mismo que la lista.
    const mes = ok(await H.runController(appointments.getCalendarSummary, H.mockReq(String(a1._id), asesor._id, {},
      { role, query: { clinic: `company:${otra._id}`, startDate: dia, endDate: dia } })));
    assert.deepEqual(mes.map((d) => [d.total, Object.keys(d.sucursales)]), [[1, [String(b1._id)]]]);

    // La cita que agendó desde el chat en la otra empresa se sigue abriendo por su id.
    const una = await H.runController(appointments.getAppointment, H.mockReq(String(a1._id), asesor._id, {},
      { role, params: { id: String(enNorte._id) } }));
    assert.equal(una.statusCode < 400, true, `${role}: abre la cita de otra empresa ${una.statusCode} ${JSON.stringify(una.payload)}`);
  }
});

const paciente = async (clinic) => (await require('../models/Patient').create({ clinic: clinic._id, firstName: 'ANA', lastName: 'PAZ' }))._id;

test('agenda de administración: sigue siendo la de su empresa, también pidiendo otra', async () => {
  const { shiluv, otra, a1, a2, b1, admin } = await seed();
  const appointments = require('../controllers/appointmentController');
  const patient = await paciente(a1);
  await Appointment.create([a1, a2, b1].map((c) => ({ clinic: c._id, patient, date: new Date(), startTime: '10:00' })));
  const sedes = async (clinic) => ids(ok(await H.runController(appointments.getAppointments,
    H.mockReq(String(a1._id), admin._id, {}, { role: 'admin', query: { clinic } }))).map((c) => c.clinic._id));
  assert.deepEqual(await sedes('all'), ids([a1._id, a2._id]));
  assert.deepEqual(await sedes(`company:${shiluv._id}`), ids([a1._id, a2._id]));
  assert.deepEqual(await sedes(`company:${otra._id}`), []);
  assert.deepEqual(await sedes(String(b1._id)), ids([a1._id]), 'una sucursal ajena cae a la activa');
  // Analíticas de marketing: la empresa activa, aunque su agenda sea la de todas.
  const q = await appointments.buildAgendaQuery(req(a1._id, admin, 'marketing'), { clinic: 'all' });
  assert.deepEqual(ids(q.clinic.$in), ids([a1._id, a2._id]));
});

test('citas del chat: las de todas las empresas; administración ve las ajenas sin poder editarlas', async () => {
  const { a1, b1, admin, asesor } = await seed();
  const appointments = require('../controllers/appointmentController');
  const patient = await paciente(a1);
  const otraPersona = await paciente(a1);
  const conversation = new ObjectId();
  await Appointment.create([
    { clinic: a1._id, patient, date: new Date(), startTime: '10:00' },
    { clinic: b1._id, patient, date: new Date(), startTime: '11:00' },
    { clinic: b1._id, patient: otraPersona, conversation, date: new Date(), startTime: '12:00' }, // para otra persona
    { clinic: b1._id, patient: otraPersona, date: new Date(), startTime: '13:00' }, // de otro: no sale
  ]);
  const pedir = async (user, role) => ok(await H.runController(appointments.getAppointments, H.mockReq(String(a1._id), user._id, {},
    { role, query: { clinic: 'all', patient: String(patient), conversation: String(conversation) } })))
    .map((c) => [c.startTime, c.clinic.company.name, c.soloLectura]);
  for (const role of ['call_center', 'marketing']) {
    assert.deepEqual(await pedir(asesor, role), [['10:00', 'Shiluv', false], ['11:00', 'Otra', false], ['12:00', 'Otra', false]]);
  }
  assert.deepEqual(await pedir(admin, 'admin'), [['10:00', 'Shiluv', false], ['11:00', 'Otra', true], ['12:00', 'Otra', true]]);
  // Fuera de la bandeja no se abre nada: un cajero sigue en su empresa.
  assert.deepEqual((await pedir(admin, 'cajero')).map((c) => c[0]), ['10:00']);
});

test('bloqueos, servicios y doctores del filtro: de todas las empresas solo para el CRM', async () => {
  const { otra, a1, b1, admin, asesor } = await seed();
  const TimeBlock = require('../models/TimeBlock');
  const blocks = require('../controllers/timeBlockController');
  const users = require('../controllers/userController');
  const appointments = require('../controllers/appointmentController');
  await TimeBlock.create([a1, b1].map((c) => ({ clinic: c._id, startDate: new Date(), endDate: new Date(), allDay: true })));
  const llamar = async (fn, user, role, query) => ok(await H.runController(fn, H.mockReq(String(a1._id), user._id, {}, { role, query })));
  const bloq = async (user, role, clinic) => ids((await llamar(blocks.list, user, role, { clinic })).map((b) => b.clinic._id));
  assert.deepEqual(await bloq(asesor, 'marketing', 'all'), ids([a1._id, b1._id]));
  assert.deepEqual(await bloq(asesor, 'marketing', `company:${otra._id}`), ids([b1._id]));
  assert.deepEqual(await bloq(admin, 'admin', 'all'), ids([a1._id]));
  assert.deepEqual(await bloq(admin, 'admin', `company:${otra._id}`), []);

  await User.create({ name: 'DocNorte', email: 'dn@t.com', password: 'secreto123', clinics: [{ clinic: b1._id, role: 'doctor' }] });
  const docs = async (user, role) => (await llamar(users.getDoctors, user, role, { clinic: 'all' })).map((d) => d.name);
  assert.deepEqual(await docs(asesor, 'call_center'), ['DocNorte', 'Rotativo']);

  // «Consulta» existe en las dos empresas con ids distintos: filtrar por una trae las dos.
  await Product.collection.insertMany([a1, b1].map((c) => (
    { clinic: c._id, code: 'S1', name: 'Consulta', category: 'servicio', active: true, unlimited: true })));
  await sincronizarServiciosInventario({ force: true });
  const catalogo = await llamar(serviceItems.list, asesor, 'call_center', { clinic: 'all' });
  assert.equal(catalogo.length, 2);
  assert.equal((await llamar(serviceItems.list, admin, 'admin', { clinic: 'all' })).length, 1);
  await Appointment.create(catalogo.map((s, i) => ({ clinic: [a1, b1].find((c) => String(c.company) === String(s.company))._id,
    patient: new ObjectId(), date: new Date(), startTime: `1${i}:00`, additionalServices: [{ serviceItem: s._id, name: s.name }] })));
  const citas = (query) => llamar(appointments.getAppointments, asesor, 'call_center', { clinic: 'all', ...query });
  assert.equal((await citas({ service: String(catalogo[0]._id) })).length, 2);
  assert.equal((await citas({ excludeService: String(catalogo[0]._id) })).length, 0);
});

test('agenda del super admin (28-12-2026): como la de call center, sea cual sea su rol en la sede; los reportes no', async () => {
  const { otra, a1, a2, b1, admin } = await seed();
  const TimeBlock = require('../models/TimeBlock');
  const appointments = require('../controllers/appointmentController');
  const users = require('../controllers/userController');
  const blocks = require('../controllers/timeBlockController');
  const patient = await paciente(a1);
  const citas = await Appointment.create([a1, a2, b1].map((c) => ({ clinic: c._id, patient, date: new Date(), startTime: '10:00' })));
  await TimeBlock.create([a1, b1].map((c) => ({ clinic: c._id, startDate: new Date(), endDate: new Date(), allDay: true })));
  await User.create({ name: 'DocNorte', email: 'dn2@t.com', password: 'secreto123', clinics: [{ clinic: b1._id, role: 'doctor' }] });

  for (const role of ['admin', 'administrador']) {
    const pet = (query) => Object.assign(H.mockReq(String(a1._id), admin._id, {}, { role, query }),
      { user: { _id: admin._id, isSuperAdmin: true, clinics: [{ clinic: a1._id, role }] } });
    const sedes = async (clinic) => ids(ok(await H.runController(appointments.getAppointments, pet({ clinic }))).map((c) => c.clinic._id));
    assert.deepEqual(await sedes('all'), ids([a1._id, a2._id, b1._id]));
    assert.deepEqual(await sedes(`company:${otra._id}`), ids([b1._id]));
    assert.deepEqual(await sedes(String(b1._id)), ids([b1._id]));
    assert.deepEqual(ids(ok(await H.runController(blocks.list, pet({ clinic: 'all' }))).map((b) => b.clinic._id)), ids([a1._id, b1._id]));
    assert.deepEqual(ok(await H.runController(users.getDoctors, pet({ clinic: 'all' }))).map((d) => d.name), ['DocNorte', 'Rotativo']);
    // Reportes y analíticas: la empresa activa, como siempre.
    assert.deepEqual(ids(sucursalesVisibles(pet({}))), ids([a1._id, a2._id]));
    const q = await appointments.buildAgendaQuery(pet({}), { clinic: 'all' });
    assert.deepEqual(ids(q.clinic.$in), ids([a1._id, a2._id]));
  }

  // El Excel (solo super admin) no puede perder las citas de la otra empresa que sí se listan.
  const ExcelJS = require('exceljs');
  const partes = [];
  const salida = new (require('node:stream').Writable)({ write(chunk, _e, cb) { partes.push(chunk); cb(); } });
  Object.assign(salida, { setHeader() {}, status: (n) => ({ json: (b) => { throw new Error(`${n}: ${b.message} ${b.error || ''}`); } }), send: (b) => salida.end(b) });
  const fin = new Promise((r) => { salida.on('finish', r); });
  await appointments.exportAppointments(Object.assign(H.mockReq(String(a1._id), admin._id, { ids: citas.map((c) => String(c._id)) }),
    { user: { _id: admin._id, isSuperAdmin: true } }), salida);
  await fin;
  const libro = new ExcelJS.Workbook();
  await libro.xlsx.load(Buffer.concat(partes));
  const texto = JSON.stringify(libro.worksheets.map((w) => w.getSheetValues()));
  assert.match(texto, /Norte/);
  assert.match(texto, /Central/);
});
