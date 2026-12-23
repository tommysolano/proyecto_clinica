const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const H = require('./_integrationHelpers');
const { moveDermazenCompany } = require('../scripts/moveDermazenCompany');
const { ObjectId } = H.mongoose.Types;
let backupDir;
test.before(async () => {
  await H.startDb();
  backupDir = await fs.mkdtemp(path.join(os.tmpdir(), 'dermazen-test-'));
});
test.after(async () => {
  await H.stopDb();
  await fs.rm(backupDir, { recursive: true, force: true });
});
test.beforeEach(async () => {
  await H.resetDb();
  // El script utiliza colecciones nativas, incluso las no registradas por modelos.
  for (const name of ['clinics', 'companies', 'users', 'appointments']) {
    await H.mongoose.connection.db.collection(name).deleteMany({});
  }
});

async function seed() {
  const db = H.mongoose.connection.db;
  const company = new ObjectId();
  const clinic = new ObjectId();
  const otherClinic = new ObjectId();
  await db.collection('companies').insertOne({ _id: company, name: 'Original', isDefault: true });
  await db.collection('clinics').insertMany([
    { _id: clinic, name: 'Dermazen', active: true, company, appointmentSlotMinutes: 20 },
    { _id: otherClinic, name: 'Central', company },
  ]);
  await db.collection('users').insertMany([
    { clinics: [{ clinic, role: 'enfermero' }], companies: [company] },
    { clinics: [{ clinic: otherClinic, role: 'doctor' }], companies: [company], worksInAllClinics: true },
    { clinics: [{ clinic: otherClinic, role: 'doctor' }], companies: [company] },
  ]);
  await db.collection('appointments').insertMany([
    { clinic, status: 'completada', date: new Date('2020-01-01'), followUp: new ObjectId(), updatedAt: new Date('2020-01-02') },
    { clinic, status: 'pendiente', date: new Date('2099-01-01'), serviceItem: new ObjectId(), startTime: '09:20', turns: [{ user: new ObjectId(), status: 'pendiente' }] },
    { clinic, status: 'asistida', date: new Date('2020-01-01') },
    { clinic: otherClinic, status: 'pendiente' },
  ]);
  return { db, clinic, company };
}

test('simulación sin escrituras; traslado conserva todos los campos de todas las citas y la sucursal', async () => {
  const { db, clinic } = await seed();
  const before = await db.collection('appointments').find({}).sort({ _id: 1 }).toArray();
  const usersBefore = await db.collection('users').find({}).sort({ _id: 1 }).toArray();
  const clinicBefore = await db.collection('clinics').findOne({ _id: clinic });
  const preview = await moveDermazenCompany();
  assert.equal(preview.appointments, 3);
  assert.equal(preview.staff, 2);
  assert.equal(await db.collection('companies').countDocuments(), 1);
  assert.deepEqual(await db.collection('users').find({}).sort({ _id: 1 }).toArray(), usersBefore);
  assert.deepEqual(await db.collection('clinics').findOne({ _id: clinic }), clinicBefore);

  const result = await moveDermazenCompany({ commit: true, backupDir });
  assert.equal(result.appointmentsUnchanged, true);
  assert.deepEqual(await db.collection('appointments').find({}).sort({ _id: 1 }).toArray(), before);
  assert.deepEqual(await db.collection('clinics').findOne({ _id: clinic }), { ...clinicBefore, company: new ObjectId(result.company) });
  assert.equal(await db.collection('clinics').countDocuments(), 2);
  const usersAfter = await db.collection('users').find({}).sort({ _id: 1 }).toArray();
  for (let i = 0; i < usersBefore.length; i++) {
    assert.deepEqual(usersAfter[i].clinics, usersBefore[i].clinics);
    assert.equal(usersAfter[i].companies.length, i < 2 ? 2 : 1);
  }
  const backup = H.mongoose.mongo.BSON.EJSON.parse(await fs.readFile(result.backupFile, 'utf8'));
  assert.deepEqual(backup.clinic, clinicBefore);
  assert.equal(backup.appointments.length, 3);
  const repeat = await moveDermazenCompany({ commit: true, backupDir });
  assert.equal(repeat.alreadyAssigned, true);
  assert.equal(await db.collection('companies').countDocuments(), 2);
  assert.deepEqual(await db.collection('appointments').find({}).sort({ _id: 1 }).toArray(), before);
});

test('no escribe si el respaldo falla o la sucursal es ambigua', async () => {
  const { db, clinic, company } = await seed();
  const invalidDir = path.join(backupDir, 'archivo');
  await fs.writeFile(invalidDir, 'no es un directorio');
  await assert.rejects(moveDermazenCompany({ commit: true, backupDir: invalidDir }));
  assert.equal(await db.collection('companies').countDocuments(), 1);
  assert.equal(String((await db.collection('clinics').findOne({ _id: clinic })).company), String(company));
  await db.collection('clinics').insertOne({ name: 'DERMAZEN', active: true });
  await assert.rejects(moveDermazenCompany({ commit: true, backupDir }), /exactamente una/);
  assert.equal(await db.collection('companies').countDocuments(), 1);
});
