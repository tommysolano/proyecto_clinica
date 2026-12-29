const test = require('node:test');
const assert = require('node:assert/strict');
const zlib = require('node:zlib');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const H = require('./_integrationHelpers');
const Patient = require('../models/Patient');
const Company = require('../models/Company');
const Clinic = require('../models/Clinic');
const Record = require('../models/ContificoRecord');
const { Projector } = require('../scripts/migrateContificoProject');
const { targetClinic, CLINIC_ID } = require('../scripts/importDermazenContifico');
const { retentionFields, excludeLocalFinancial, attachSourceXml, reconcileLocalCatalog, closeSettledSubledger, voidMissingJournals } = require('../services/contificoDermazenExtras');
const { ObjectId } = H.mongoose.Types;
test.before(H.startDb);
test.after(H.stopDb);
test.beforeEach(H.resetDb);

test('retenciones mantienen autorización, fecha e importes de origen sin inventar documentos', () => {
  const purchase = { _id: new ObjectId(), clinic: new ObjectId(), supplier: new ObjectId(), serie: '001-001-123', total: 115, subtotal: 100 };
  const record = { payload: { tipo_documento: 'FAC', retencion_autorizado_sri: true, retenciones: [
    { numero_comprobante: '001-002-000000001', autorizacion: '22122026' + '1'.repeat(41), fecha_emision: '22/12/2026', tipo: 'IV', codigo_sri: '3', base: '15.00', porcentaje: '100', valor: '15.00' },
  ] } };
  const fields = retentionFields(record, purchase, { razonSocial: 'Proveedor', ruc: '0999999999001' });
  assert.equal(fields.totalRetenido, 15);
  assert.equal(fields.claveAcceso, '22122026' + '1'.repeat(41));
  assert.equal(fields.periodoFiscal, '12/2026');
  assert.equal(fields.estado, 'AUTORIZADO');
  assert.equal(fields.retentions[0].sriTaxCode, '2');
  record.payload.retenciones[0].autorizacion = '';
  assert.throws(() => retentionFields(record, purchase, {}), /autorización/);
  record.externalId = 'legacy-1'; record.payload.retenciones[0].autorizacion = '9'.repeat(49);
  const legacy = retentionFields(record, purchase, {});
  assert.equal(legacy.claveAcceso, 'CONTIFICO-RET-legacy-1');
  assert.equal(legacy.numeroAutorizacion, '9'.repeat(49));
  assert.equal(legacy.estado, 'REGISTRADA');
});

test('la exclusión financiera archiva los originales y deja intactos citas y otras empresas', async () => {
  const db = H.mongoose.connection.db;
  await db.collection('dermazenexcludedrecords').deleteMany({});
  const clinic = { _id: new ObjectId(), company: new ObjectId() };
  const sale = { _id: new ObjectId(), clinic: clinic._id, total: 10 };
  const foreign = { _id: new ObjectId(), clinic: new ObjectId(), total: 20 };
  const appointment = { _id: new ObjectId(), clinic: clinic._id, status: 'pendiente' };
  await db.collection('sales').insertMany([sale, foreign]);
  await db.collection('appointments').insertOne(appointment);
  const snapshot = { clinic, collections: { sales: [sale] } };
  const preview = await excludeLocalFinancial({ clinic, snapshot });
  assert.equal(preview.counts.sales, 1);
  assert.deepEqual(await db.collection('sales').findOne({ _id: sale._id }), sale);
  await excludeLocalFinancial({ clinic, snapshot, commit: true });
  assert.equal(await db.collection('sales').countDocuments({ _id: sale._id }), 0);
  assert.deepEqual((await db.collection('dermazenexcludedrecords').findOne({ originalId: sale._id })).document, sale);
  assert.deepEqual(await db.collection('sales').findOne({ _id: foreign._id }), foreign);
  assert.deepEqual(await db.collection('appointments').findOne({ _id: appointment._id }), appointment);
  assert.equal((await excludeLocalFinancial({ clinic, snapshot, commit: true })).counts.sales, 0);
});

test('XML original se enlaza por factura y solo actualiza los datos fiscales de Dermazen', async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'dermazen-xml-'));
  try {
    await fs.mkdir(path.join(directory, 'documents'));
    const db = H.mongoose.connection.db;
    const company = await Company.create({ name: 'Dermazen' });
    const clinic = await Clinic.create({ name: 'Dermazen', company: company._id });
    const foreignCompany = await Company.create({ name: 'Otra' });
    const sale = { _id: new ObjectId(), clinic: clinic._id, idempotencyKey: 'contifico:source-one' };
    const invoice = { clinic: clinic._id, sale: sale._id, secuencial: '1', estab: '001', ptoEmi: '002', total: 10 };
    await db.collection('sales').insertOne(sale); await db.collection('invoices').insertOne(invoice);
    const xml = '<factura><infoTributaria><ruc>0993409902001</ruc><razonSocial>SHILUV DERMAZEN S.A.S.</razonSocial><nombreComercial>Dermazen</nombreComercial><estab>001</estab><ptoEmi>002</ptoEmi><secuencial>000000001</secuencial></infoTributaria><infoFactura><importeTotal>10.00</importeTotal></infoFactura></factura>';
    await fs.writeFile(path.join(directory, 'documents/source-one.xml'), xml);
    const result = await attachSourceXml({ clinic, directory, commit: true });
    assert.equal(result.attached, 1); assert.deepEqual(result.errors, []);
    assert.equal((await db.collection('invoices').findOne({ sale: sale._id })).xmlAutorizado, xml);
    assert.equal((await Company.findById(company._id)).ruc, '0993409902001');
    assert.equal((await Company.findById(foreignCompany._id)).ruc, undefined);
    assert.equal((await Clinic.findById(clinic._id)).name, 'Dermazen');
    await fs.writeFile(path.join(directory, 'documents/source-one.xml'), xml.replace('0993409902001', '0999999999001'));
    assert.equal((await attachSourceXml({ clinic, directory })).errors.length, 1);
  } finally { await fs.rm(directory, { recursive: true, force: true }); }
});

test('catálogo conserva IDs históricos y elimina solo stock local ausente del origen', async () => {
  const db = H.mongoose.connection.db;
  const clinic = { _id: new ObjectId(), company: new ObjectId() };
  const imported = { _id: new ObjectId(), clinic: clinic._id, code: 'S1', active: true, stock: 4 };
  const local = { _id: new ObjectId(), clinic: clinic._id, code: 'P1', active: true, stock: 2 };
  const foreign = { _id: new ObjectId(), clinic: new ObjectId(), code: 'P1', active: true, stock: 9 };
  await db.collection('products').insertMany([imported, local, foreign]);
  await Record.create({ clinic: clinic._id, entity: 'product', externalId: 'source-1', checksum: 'fixture',
    payloadCompressed: zlib.gzipSync('{}'), projection: { status: 'PROJECTED', links: [{ model: 'Product', ref: imported._id }] } });
  const result = await reconcileLocalCatalog({ clinic, snapshot: { collections: { products: [imported, local] } }, commit: true });
  assert.equal(result.inactiveProducts, 1);
  assert.deepEqual(await db.collection('products').findOne({ _id: imported._id }), imported);
  assert.deepEqual(await db.collection('products').findOne({ _id: foreign._id }), foreign);
  const preserved = await db.collection('products').findOne({ _id: local._id });
  assert.equal(preserved.active, false); assert.equal(preserved.stock, 0);
  assert.deepEqual((await db.collection('dermazenexcludedrecords').findOne({ clinic: clinic._id, originalId: local._id })).document, local);
});

test('rechaza sucursal Dermazen que pertenece a otra empresa', async () => {
  const other = await Company.create({ name: 'Otra empresa' });
  await Clinic.create({ _id: new ObjectId(CLINIC_ID), name: 'Dermazen', company: other._id });
  await assert.rejects(targetClinic(), /exclusivamente/);
});

test('personas de Contífico enlazan fichas compartidas sin sobrescribir nombres, datos ni timestamps', async () => {
  const company = await Company.create({ name: 'Dermazen' });
  const clinic = await Clinic.create({ _id: new ObjectId(CLINIC_ID), name: 'Dermazen', company: company._id });
  const otherClinic = await Clinic.create({ name: 'Otra' });
  const existing = await Patient.create({ clinic: otherClinic._id, cedula: '0999999991', firstName: 'EXISTENTE', lastName: 'PACIENTE', phone: '12345' });
  const before = await Patient.findById(existing._id).lean();
  for (const [id, cedula] of [['source-existing', '0999999991'], ['source-new', '0999999992']]) {
    const payload = { id, cedula, razon_social: 'OTRO NOMBRE', es_cliente: true, telefonos: '98765' };
    await Record.create({ clinic: clinic._id, entity: 'person', externalId: id,
      checksum: id, payloadCompressed: zlib.gzipSync(JSON.stringify(payload)) });
  }
  const projector = new Projector({ clinic, commit: true, cutoff: new Date(), preserveExistingPatients: true });
  await projector.persons();
  assert.deepEqual(await Patient.findById(existing._id).lean(), before);
  assert.equal(String(projector.maps.patients.get('source-existing')), String(existing._id));
  const created = await Patient.findOne({ cedula: '0999999992' }).lean();
  assert.equal(String(created.clinic), String(clinic._id));
  assert.equal(await Patient.countDocuments(), 2);
  assert.equal((await targetClinic()).name, 'Dermazen');
});

test('una nueva carga cierra solo la cartera que Contífico ya da por pagada o anulada', async () => {
  const Payable = require('../models/Payable');
  const clinic = { _id: new ObjectId() }, foreign = { _id: new ObjectId() };
  const seed = async (owner, id, payload, extra = {}) => {
    const record = await Record.create({ clinic: owner._id, entity: 'document', externalId: id, checksum: id,
      payloadCompressed: zlib.gzipSync(JSON.stringify(payload)) });
    return Payable.create({ clinic: owner._id, party: { model: 'Supplier', name: 'P' }, sourceModel: 'ContificoRecord', sourceRef: record._id,
      docType: 'FACTURA', number: id, issueDate: new Date(), total: 100, applied: 0, balance: 100, status: 'ABIERTO', ...extra });
  };
  const paid = await seed(clinic, 'pagada', { total: '100.00', saldo: '0.00' });
  const voided = await seed(clinic, 'anulada', { total: '100.00', saldo: '100.00', anulado: true });
  const open = await seed(clinic, 'abierta', { total: '100.00', saldo: '40.00' });
  const unknown = await seed(clinic, 'sin-saldo', { total: '100.00', saldo: null });
  const other = await seed(foreign, 'ajena', { total: '100.00', saldo: '0.00' });
  assert.equal((await closeSettledSubledger({ clinic })).payables.closed.length, 2);
  assert.equal((await Payable.findById(paid._id)).status, 'ABIERTO', 'La vista previa no escribe');
  await closeSettledSubledger({ clinic, commit: true });
  const state = async (row) => { const r = await Payable.findById(row._id).lean(); return [r.status, r.balance, r.applied]; };
  assert.deepEqual(await state(paid), ['PAGADO', 0, 100]);
  assert.deepEqual(await state(voided), ['ANULADO', 0, 0]);
  for (const row of [open, unknown, other]) assert.deepEqual(await state(row), ['ABIERTO', 100, 0]);
});

test('el asiento que ya no está en Contífico se anula sin borrarse y exige una extracción completa', async () => {
  const JournalEntry = require('../models/JournalEntry');
  const clinic = { _id: new ObjectId() }, current = new ObjectId(), account = new ObjectId();
  const lines = [{ account, accountCode: '1', accountName: 'A', debit: 5, credit: 0 }, { account, accountCode: '2', accountName: 'B', debit: 0, credit: 5 }];
  const seed = async (id, migrationRun) => {
    const record = await Record.create({ clinic: clinic._id, entity: 'journal_entry', externalId: id, checksum: id, migrationRun, payloadCompressed: zlib.gzipSync('{}') });
    return JournalEntry.create({ clinic: clinic._id, number: `CTF-${id}`, date: new Date(), description: id, source: 'MIGRACION',
      sourceModel: 'ContificoRecord', sourceRef: record._id, lines, totalDebit: 5, totalCredit: 5, status: 'CONTABILIZADO' });
  };
  const gone = await seed('ausente', new ObjectId()), alive = await seed('vigente', current);
  const snapshot = { _id: current, status: 'COMPLETED', stages: [{ name: 'journal_entries', status: 'COMPLETED' }] };
  await assert.rejects(voidMissingJournals({ clinic, snapshot: { ...snapshot, stages: [{ name: 'journal_entries', status: 'INCOMPLETE' }] }, commit: true }), /completa/);
  assert.equal((await voidMissingJournals({ clinic, snapshot })).voided.length, 1);
  assert.equal((await JournalEntry.findById(gone._id)).status, 'CONTABILIZADO');
  await voidMissingJournals({ clinic, snapshot, commit: true });
  assert.equal((await JournalEntry.findById(gone._id)).status, 'ANULADO');
  assert.equal((await JournalEntry.findById(alive._id)).status, 'CONTABILIZADO');
});
