#!/usr/bin/env node
'use strict';

/**
 * Pone al día Dermazen con su Contífico después de la carga inicial
 * (importDermazenContifico.js). Fases, en este orden:
 *
 *   backup   copia lo que la actualización puede escribir
 *   extract  descarga Contífico al archivo ContificoRecord (no toca lo operativo)
 *   preview  dice qué cambiaría, sin escribir
 *   apply    anula los asientos que ya no están en origen y proyecta ventas, compras, cobros, bancos, inventario, mayor y cartera
 *   files    añade los documentos nuevos a la lista de XML/PDF por descargar
 *   payroll        consulta los roles; con --commit los archiva (--solo-empleados: solo quien ya tiene rol)
 *   payroll-apply  proyecta los roles archivados; solo escribe con --commit
 *
 * Los respaldos y reportes quedan en storage/dermazen-contifico/<--run>/.
 */

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const zlib = require('node:zlib');
const mongoose = require('mongoose');
const ContificoRecord = require('../models/ContificoRecord');
const ContificoMigrationRun = require('../models/ContificoMigrationRun');
const { targetClinic } = require('./importDermazenContifico');
const { closeSettledSubledger, importRetentions, voidMissingJournals } = require('../services/contificoDermazenExtras');

const { EJSON } = mongoose.mongo.BSON;
const root = path.join(__dirname, '../storage/dermazen-contifico');
const FAR = new Date(Date.UTC(2100, 11, 31, 12));

const WRITABLE = ['chartofaccounts', 'costcenters', 'inventorycategories', 'warehouses', 'bankaccounts', 'suppliers',
  'products', 'sales', 'invoices', 'purchaseinvoices', 'inventorymovements', 'inventorylayers', 'banktransactions',
  'journalentries', 'accountbalances', 'fiscalperiods', 'receivables', 'payables', 'payments', 'creditdebitnotes',
  'retentionvouchers', 'employees', 'payrolls', 'invoicingconfigs', 'patients', 'contificorecords'];

/** Ejecuta tareas independientes de a `limit` a la vez. */
async function pool(tasks, limit) {
  let cursor = 0;
  await Promise.all(Array.from({ length: Math.min(limit, tasks.length) }, async () => {
    while (cursor < tasks.length) await tasks[cursor++]();
  }));
}

async function backup(clinic, dir) {
  const db = mongoose.connection.db, counts = {};
  await pool(WRITABLE.map((name) => async () => {
    const rows = await db.collection(name).find({ clinic: clinic._id }).batchSize(5000).toArray();
    counts[name] = rows.length;
    await fs.writeFile(path.join(dir, `backup-${name}.ejson.gz`), zlib.gzipSync(EJSON.stringify(rows, { relaxed: false })), { flag: 'wx', mode: 0o600 });
  }), 6);
  const company = await db.collection('companies').findOne({ _id: clinic.company });
  await fs.writeFile(path.join(dir, 'backup-clinic.ejson.gz'), zlib.gzipSync(EJSON.stringify({ createdAt: new Date(), clinic, company }, { relaxed: false })), { flag: 'wx', mode: 0o600 });
  // Releer lo escrito: un respaldo que no se puede abrir no es un respaldo.
  for (const name of WRITABLE) {
    const rows = EJSON.parse(zlib.gunzipSync(await fs.readFile(path.join(dir, `backup-${name}.ejson.gz`))).toString());
    assert.equal(rows.length, counts[name], `Respaldo ilegible: ${name}`);
  }
  return counts;
}

async function extract(clinic) {
  const { ContificoApi } = require('../services/contificoApi');
  const { Extractor } = require('./migrateContifico');
  const api = new ContificoApi({ apiKey: process.env.CONTIFICO_API_KEY });
  const x = new Extractor({ api, clinic, commit: true, from: new Date(Date.UTC(1900, 0, 1, 12)), through: FAR, cutoff: new Date(), pageSize: 100 });
  // Las etapas corren a la vez y Mongoose no admite dos save() simultáneos del
  // mismo documento: cada etapa fija su estado y la corrida se guarda al final.
  x.saveStage = async function (stage) {
    stage.status = stage.missing ? 'INCOMPLETE' : 'COMPLETED';
    this.log(`fin ${stage.name}: unique=${stage.unique} new=${stage.created} updated=${stage.updated} unchanged=${stage.unchanged} esperados=${stage.expected ?? '-'} faltantes=${stage.missing || 0}`);
  };
  await x.begin();
  try {
    await pool([
      () => x.v2('documents', 'document', '/api/v2/documento/'),
      async () => { // Sin filtros de fecha: el listado entrega todos los asientos.
        const stage = x.stage('journal_entries'), stats = {};
        for await (const page of api.pages('/api/v2/contabilidad/asiento/', {}, 100, stats)) await x.archive('journal_entry', page.rows, stage);
        x.track(stage, stats); await x.saveStage(stage);
      },
      () => x.v2('persons', 'person', '/api/v2/persona/'),
      () => x.transactions(),
      async () => { await x.v2('products', 'product', '/api/v2/producto/', { cache: true }); await x.stocks(); },
      () => x.v1('bank_movements', 'bank_movement', '/api/v1/banco/movimiento/'),
      () => x.v2('inventory_movements', 'inventory_movement', '/api/v2/movimiento-inventario/'),
      () => x.v1('chart_of_accounts', 'chart_account', '/api/v1/contabilidad/cuenta-contable/'),
      () => x.v1('cost_centers', 'cost_center', '/api/v1/contabilidad/centro-costo/'),
      () => x.v1('categories', 'category', '/api/v1/categoria/'),
      () => x.v2('warehouses', 'warehouse', '/api/v2/bodega/'),
      () => x.v2('units', 'unit', '/api/v2/unidad/'),
      () => x.v2('bank_accounts', 'bank_account', '/api/v2/banco/cuenta/'),
    ], 4);
    const incomplete = x.stages.filter((stage) => stage.status !== 'COMPLETED');
    x.run.stages = x.stages.map(({ _seen, ...stage }) => stage); x.run.issues = x.issues;
    // Una extracción incompleta nunca debe servir de instantánea: retiraría registros vivos.
    x.run.status = incomplete.length ? 'FAILED' : 'COMPLETED'; x.run.completedAt = new Date(); await x.run.save();
    assert.equal(incomplete.length, 0, `Extracción incompleta: ${incomplete.map((stage) => stage.name).join(', ')}`);
  } catch (error) {
    if (x.run.status !== 'FAILED') { x.run.status = 'FAILED'; x.run.completedAt = new Date(); x.run.issues = [{ message: error.message }]; await x.run.save(); }
    throw error;
  }
  return { run: String(x.run._id), stages: x.run.stages, metrics: api.metrics };
}

async function project(clinic, commit) {
  const { Projector } = require('./migrateContificoProject');
  const { SupplementalProjector } = require('./projectContificoSupplemental');
  const snapshot = await ContificoMigrationRun.findOne({ clinic: clinic._id, phase: 'EXTRACT', status: 'COMPLETED',
    'stages.name': 'documents' }).sort({ completedAt: -1 }).lean(); // la corrida de nómina no es una instantánea contable
  // Un documento, cobro o movimiento que desaparece del origen se revisa a mano:
  // retirarlo solo es legítimo si se sabe por qué falta.
  const missing = await ContificoRecord.find({ clinic: clinic._id, migrationRun: { $ne: snapshot._id },
    entity: { $in: ['document', 'transaction', 'bank_movement', 'inventory_movement'] } }).select('entity externalId').lean();
  assert.equal(missing.length, 0, `Registros ausentes del origen por revisar: ${JSON.stringify(missing.slice(0, 20))}`);
  // Antes de proyectar: el mayor resumido se reconstruye con los asientos vigentes.
  const voided = await voidMissingJournals({ clinic, snapshot, commit });
  const projector = new Projector({ clinic, commit, sourceSnapshotId: snapshot._id, cutoff: FAR, preserveExistingPatients: true });
  const main = await projector.execute();
  // El corte fecha las capas de inventario: debe ser hoy, no el año 2100.
  const supplemental = new SupplementalProjector({ clinic, commit, cutoff: new Date(),
    only: new Set(['transactions', 'warehouse_stock', 'credit_debit_notes']) });
  const [extra, retentions] = await Promise.all([supplemental.execute(), importRetentions({ clinic, commit })]);
  const settled = await closeSettledSubledger({ clinic, commit });
  return { commit, voided, settled, main, supplemental: extra, retentions };
}

/** Lista de XML/PDF que lee downloadDermazenContificoFiles.js: solo los que faltan. */
async function files(clinic) {
  const { decodeCompressedJson } = require('../utils/compressedJson');
  const file = path.join(root, 'document-files-manifest.json');
  const previous = JSON.parse(await fs.readFile(file, 'utf8')), known = new Set(previous.map((row) => row.id));
  const records = await ContificoRecord.find({ clinic: clinic._id, entity: 'document', externalId: { $nin: [...known] } }).select('externalId payloadCompressed').lean();
  const added = records.map((record) => { const row = decodeCompressedJson(record.payloadCompressed); return { id: record.externalId, xml: row.url_xml || null, pdf: row.url_ride || null }; })
    .filter((row) => row.xml || row.pdf);
  await fs.writeFile(file, JSON.stringify([...previous, ...added]));
  return { previous: previous.length, added: added.length };
}

async function payroll(clinic, commit) {
  const { ContificoApi } = require('../services/contificoApi');
  const { Extractor } = require('./migrateContifico');
  const oldest = await mongoose.connection.db.collection('contificorecords').find({ clinic: clinic._id,
    entity: { $in: ['journal_entry', 'document', 'bank_movement'] }, 'search.date': { $type: 'date' } }).sort({ 'search.date': 1 }).limit(1).next();
  assert.ok(oldest, 'Falta el historial de documentos');
  const x = new Extractor({ api: new ContificoApi({ apiKey: process.env.CONTIFICO_API_KEY, minIntervalMs: 1250 }), clinic, commit,
    from: oldest.search.date, through: new Date(), cutoff: new Date(), pageSize: 100, only: new Set(['payroll_roles']), payrollConcurrency: 1 });
  // El barrido completo (sin --commit) dice quién tiene rol; archivar solo exige a los empleados.
  if (process.argv.includes('--solo-empleados')) {
    const all = x.payrollIdentifications.bind(x);
    x.payrollIdentifications = async (persons) => new Map([...await all(persons)].filter(([, origin]) => ['es_empleado', 'rol previo', 'empleado_local'].includes(origin)));
  }
  return x.execute();
}

async function payrollApply(clinic, commit) {
  const { SupplementalProjector } = require('./projectContificoSupplemental');
  return new SupplementalProjector({ clinic, commit, cutoff: new Date(), only: new Set(['payroll']) }).execute();
}

async function main() {
  require('dotenv').config({ path: path.join(__dirname, '../.env'), quiet: true });
  require('dotenv').config({ path: path.join(root, 'credentials.env'), override: true, quiet: true });
  const phase = process.argv[2], commit = process.argv.includes('--commit');
  const run = process.argv.find((arg) => arg.startsWith('--run='))?.slice(6);
  assert.match(String(run), /^\d{4}-\d{2}-\d{2}[a-z]?$/, 'Indicar --run=AAAA-MM-DD');
  const dir = path.join(root, run); await fs.mkdir(dir, { recursive: true });
  await mongoose.connect(process.env.MONGODB_URI, { autoIndex: false, serverSelectionTimeoutMS: 60000, socketTimeoutMS: 90000, maxPoolSize: 8, family: 4 });
  const clinic = await targetClinic();
  if (phase !== 'backup') await fs.access(path.join(dir, 'backup-clinic.ejson.gz')).catch(() => { throw new Error('Falta el respaldo de esta corrida'); });
  const phases = { backup: () => backup(clinic, dir), extract: () => extract(clinic), preview: () => project(clinic, false),
    apply: () => project(clinic, true), files: () => files(clinic), payroll: () => payroll(clinic, commit),
    'payroll-apply': () => payrollApply(clinic, commit) };
  assert.ok(phases[phase], `Fase requerida: ${Object.keys(phases).join(', ')}`);
  const started = Date.now(), result = await phases[phase]();
  await fs.writeFile(path.join(dir, `${phase}-${Date.now()}.json`), JSON.stringify(result, null, 2));
  console.log(JSON.stringify(result, null, 1).slice(0, 6000)); console.log(`${phase}: ${Math.round((Date.now() - started) / 1000)} s`);
}

if (require.main === module) main().catch((error) => { console.error(error.stack || error.message); process.exitCode = 1; })
  .finally(() => mongoose.disconnect());
module.exports = { pool, WRITABLE };
