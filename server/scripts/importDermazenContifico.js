#!/usr/bin/env node
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const zlib = require('node:zlib');
const mongoose = require('mongoose');
const { EJSON } = mongoose.mongo.BSON;
const directory = path.join(__dirname, '../storage/dermazen-contifico');
const CLINIC_ID = '6ab186986a9bfa2425249f0d';

async function targetClinic() {
  const clinic = await mongoose.connection.db.collection('clinics').findOne({ _id: new mongoose.Types.ObjectId(CLINIC_ID) });
  assert.ok(clinic && clinic.active !== false && clinic.name === 'Dermazen', 'Sucursal Dermazen incorrecta');
  const company = await mongoose.connection.db.collection('companies').findOne({ _id: clinic.company });
  assert.ok(company && company.name === 'Dermazen' && company.active !== false && !company.isDefault,
    'El destino debe ser exclusivamente la empresa Dermazen');
  return clinic;
}

async function backup(clinic) {
  const filename = path.join(directory, 'before-import.ejson.gz');
  try { await fs.access(filename); throw new Error('El respaldo inicial ya existe; no se sobrescribe'); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  const snapshot = { createdAt: new Date(), clinic, collections: {} };
  const db = mongoose.connection.db;
  const collections = await db.listCollections({}, { nameOnly: true }).toArray();
  for (const { name } of collections) {
    const rows = await db.collection(name).find({ clinic: clinic._id }).toArray();
    if (rows.length) snapshot.collections[name] = rows;
  }
  snapshot.company = await db.collection('companies').findOne({ _id: clinic.company });
  await fs.writeFile(filename, zlib.gzipSync(EJSON.stringify(snapshot, { relaxed: false })), { flag: 'wx', mode: 0o600 });
  console.log(JSON.stringify({ backup: filename, collections: Object.fromEntries(Object.entries(snapshot.collections).map(([name, rows]) => [name, rows.length])) }));
}

async function extract(clinic, only) {
  const { ContificoApi } = require('../services/contificoApi');
  const { Extractor, parseDate, fmt } = require('./migrateContifico');
  const api = new ContificoApi({ apiKey: process.env.CONTIFICO_API_KEY, minIntervalMs: only === 'payroll_roles' ? 1250 : 0 });
  const allStages = ['chart_of_accounts', 'cost_centers', 'categories', 'warehouses', 'units', 'variants', 'brands',
    'bank_accounts', 'company_parameters', 'persons', 'products', 'product_stock', 'documents', 'transactions',
    'bank_movements', 'inventory_movements', 'journal_entries'];
  const extractor = new Extractor({ api, clinic, commit: true, from: parseDate('01/01/1900'),
    through: parseDate('31/12/2100'), cutoff: new Date(), pageSize: 100,
    only: new Set(only ? only.split(',') : allStages) });
  if (extractor.only.has('payroll_roles')) {
    const oldest = await mongoose.connection.db.collection('contificorecords').find({ clinic: clinic._id,
      entity: { $in: ['journal_entry', 'document', 'bank_movement'] }, 'search.date': { $type: 'date' } })
      .sort({ 'search.date': 1 }).limit(1).next();
    assert.ok(oldest, 'Extraer primero los documentos y asientos para conocer el inicio histórico');
    extractor.from = oldest.search.date;
    extractor.through = new Date();
    extractor.payrollConcurrency = 1;
    console.log(`Nómina: consultando desde ${fmt(extractor.from)} hasta ${fmt(extractor.through)}`);
  }
  // Sin filtros, el listado entrega todos los asientos. Contífico restringe
  // los filtros de fecha a un solo mes y rechaza rangos históricos amplios.
  extractor.journals = async function () {
    const stage = this.stage('journal_entries');
    const stats = {};
    for await (const page of api.pages('/api/v2/contabilidad/asiento/', {}, 100, stats)) {
      await this.archive('journal_entry', page.rows, stage);
      this.log(`journal_entries ${stage.unique}/${page.count}`);
    }
    this.track(stage, stats);
    await this.saveStage(stage);
  };
  const result = await extractor.execute();
  await fs.writeFile(path.join(directory, `extract-${Date.now()}.json`), JSON.stringify(result, null, 2));
  assert.ok(result.stages.every((stage) => stage.status === 'COMPLETED'), 'Extracción incompleta: revisar reporte');
  console.log(JSON.stringify(result, null, 2));
}

async function project(clinic, commit, only) {
  const { Projector } = require('./migrateContificoProject');
  const cutoff = require('./migrateContifico').parseDate('31/12/2100');
  const projector = new Projector({ clinic, commit, cutoff, preserveExistingPatients: true });
  let result;
  if (only === 'resume-financial') {
    await projector.begin();
    await projector.accounts(); await projector.costCenters(); await projector.banks();
    for (const record of await projector.records('person')) for (const link of record.projection?.links || []) {
      const map = { Patient: projector.maps.patients, Supplier: projector.maps.suppliers }[link.model];
      if (map && link.ref) map.set(record.externalId, link.ref);
    }
    await projector.bankMovements(); await projector.journals(); await projector.subledger();
    if (projector.run) { projector.run.status = projector.issues.length ? 'COMPLETED_WITH_WARNINGS' : 'COMPLETED';
      projector.run.completedAt = new Date(); projector.run.issues = projector.issues; await projector.run.save(); }
    result = { stages: projector.stages, issues: projector.issues };
  } else result = await projector.execute();
  await fs.writeFile(path.join(directory, `project-${commit ? 'commit' : 'preview'}-${Date.now()}.json`), JSON.stringify(result, null, 2));
  console.log(JSON.stringify(result, null, 2));
}

async function extractExtras(clinic) {
  const { ContificoApi } = require('../services/contificoApi');
  const { Extractor, externalId } = require('./migrateContifico');
  const extractor = new Extractor({ api: new ContificoApi({ apiKey: process.env.CONTIFICO_API_KEY, minIntervalMs: 1250 }),
    clinic, commit: true, cutoff: new Date(), pageSize: 100 });
  await extractor.begin();
  const originalArchive = extractor.archive.bind(extractor);
  extractor.archive = (entity, rows, stage) => originalArchive(entity, rows, stage,
    entity === 'company_parameter' ? (_entity, row) => String(row.nombre) : externalId);
  await extractor.v2('company_parameter_values', 'company_parameter', '/api/v2/empresa/parametros');
  await extractor.v1('shipping_guides', 'shipping_guide', '/api/v1/inventario/guia/');
  extractor.run.status = 'COMPLETED'; extractor.run.completedAt = new Date(); await extractor.run.save();
  const result = { stages: extractor.stages.map(({ _seen, ...stage }) => stage) };
  await fs.writeFile(path.join(directory, 'extra-extract.json'), JSON.stringify(result, null, 2));
  console.log(JSON.stringify(result, null, 2));
}

async function verify(clinic) {
  const snapshot = EJSON.parse(zlib.gunzipSync(await fs.readFile(path.join(directory, 'before-import.ejson.gz'))).toString());
  const appointments = await mongoose.connection.db.collection('appointments').find({ clinic: clinic._id }).sort({ _id: 1 }).batchSize(20000).toArray();
  const before = (snapshot.collections.appointments || []).sort((a, b) => String(a._id).localeCompare(String(b._id)));
  assert.deepEqual(appointments, before, 'La agenda debe permanecer idéntica');
  let fiscal = null;
  try { fiscal = JSON.parse(await fs.readFile(path.join(directory, 'xml-attachment-report.json'), 'utf8')); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  const fiscalFields = fiscal?.fiscalMetadataApplied ? fiscal.clinicFields : {};
  assert.ok(Object.keys(fiscalFields).every((key) => ['ruc', 'razonSocial'].includes(key)));
  assert.deepEqual(clinic, { ...snapshot.clinic, ...fiscalFields }, 'Solo pueden cambiar los datos fiscales documentados del emisor');
  const sharedBefore = EJSON.parse(zlib.gunzipSync(await fs.readFile(path.join(directory, 'shared-patients-before.ejson.gz'))).toString());
  const sharedAfter = await mongoose.connection.db.collection('patients').find({ _id: { $in: sharedBefore.map((p) => p._id) } }).sort({ _id: 1 }).batchSize(20000).toArray();
  assert.deepEqual(sharedAfter, sharedBefore, 'Las fichas compartidas existentes deben permanecer idénticas');
  const summary = await mongoose.connection.db.collection('contificorecords').aggregate([
    { $match: { clinic: clinic._id } },
    { $group: { _id: { entity: '$entity', status: '$projection.status' }, count: { $sum: 1 } } },
    { $sort: { '_id.entity': 1, '_id.status': 1 } },
  ]).toArray();
  const result = { company: 'Dermazen', appointmentsUnchanged: appointments.length, existingSharedPatientsUnchanged: sharedAfter.length, summary };
  await fs.writeFile(path.join(directory, 'verification.json'), JSON.stringify(result, null, 2));
  console.log(JSON.stringify(result, null, 2));
}

async function main() {
  require('dotenv').config({ path: path.join(__dirname, '../.env'), quiet: true });
  // Esta clave solo se carga en este proceso; no sustituye la de otra empresa.
  require('dotenv').config({ path: path.join(directory, 'credentials.env'), override: true, quiet: true });
  await fs.mkdir(directory, { recursive: true });
  await mongoose.connect(process.env.MONGODB_URI, { autoIndex: false, serverSelectionTimeoutMS: 60000,
    connectTimeoutMS: 30000, socketTimeoutMS: 90000, maxPoolSize: 3, family: 4 });
  const clinic = await targetClinic();
  const phase = process.argv[2];
  const only = process.argv.find((arg) => arg.startsWith('--only='))?.slice(7);
  if (phase === 'backup') await backup(clinic);
  else if (phase === 'extract') await extract(clinic, only);
  else if (phase === 'extract-extras') await extractExtras(clinic);
  else if (phase === 'project') await project(clinic, process.argv.includes('--commit'), only);
  else if (phase === 'supplemental') {
    const { SupplementalProjector } = require('./projectContificoSupplemental');
    const result = await new SupplementalProjector({ clinic, commit: process.argv.includes('--commit'),
      cutoff: require('./migrateContifico').parseDate('31/12/2100'), only: new Set(only ? only.split(',') : []) }).execute();
    await fs.writeFile(path.join(directory, `supplemental-${Date.now()}.json`), JSON.stringify(result, null, 2));
    console.log(JSON.stringify(result, null, 2));
  }
  else if (phase === 'verify') await verify(clinic);
  else if (phase === 'retentions') {
    const result = await require('../services/contificoDermazenExtras').importRetentions({ clinic, commit: process.argv.includes('--commit') });
    await fs.writeFile(path.join(directory, 'retentions-report.json'), JSON.stringify(result, null, 2));
    console.log(JSON.stringify(result, null, 2));
    if (result.errors.length) process.exitCode = 1;
  }
  else if (phase === 'exclude-local') {
    const snapshot = EJSON.parse(zlib.gunzipSync(await fs.readFile(path.join(directory, 'before-import.ejson.gz'))).toString());
    const result = await require('../services/contificoDermazenExtras').excludeLocalFinancial({ clinic, snapshot, commit: process.argv.includes('--commit') });
    await fs.writeFile(path.join(directory, 'excluded-local-report.json'), JSON.stringify(result, null, 2));
    console.log(JSON.stringify(result, null, 2));
  }
  else if (phase === 'attach-xml') {
    const result = await require('../services/contificoDermazenExtras').attachSourceXml({ clinic, directory, commit: process.argv.includes('--commit') });
    await fs.writeFile(path.join(directory, 'xml-attachment-report.json'), JSON.stringify(result, null, 2));
    console.log(JSON.stringify(result, null, 2));
    if (result.errors.length) process.exitCode = 1;
  }
  else if (phase === 'catalog') {
    const snapshot = EJSON.parse(zlib.gunzipSync(await fs.readFile(path.join(directory, 'before-import.ejson.gz'))).toString());
    const result = await require('../services/contificoDermazenExtras').reconcileLocalCatalog({ clinic, snapshot, commit: process.argv.includes('--commit') });
    await fs.writeFile(path.join(directory, 'local-catalog-report.json'), JSON.stringify(result, null, 2));
    console.log(JSON.stringify(result, null, 2));
  }
  else throw new Error('Fase requerida: backup, extract, project, supplemental, verify');
}

async function runWithRetry() {
  for (let attempt = 1; attempt <= 3; attempt++) {
    try { return await main(); }
    catch (error) {
      if (attempt === 3 || !/Network|PoolCleared|ServerSelection|timed out|secureConnect/i.test(`${error.name} ${error.message}`)) throw error;
      console.log(`Conexión MongoDB interrumpida; reanudando la fase idempotente (${attempt}/3)`);
      await mongoose.disconnect(); await new Promise((resolve) => setTimeout(resolve, 5000));
    }
  }
}
if (require.main === module) runWithRetry().catch((error) => { console.error(error.stack || error.message); process.exitCode = 1; })
  .finally(() => mongoose.disconnect());
module.exports = { targetClinic, CLINIC_ID };
