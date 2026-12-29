'use strict';
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const fs = require('node:fs/promises');
const path = require('node:path');
const { DOMParser } = require('@xmldom/xmldom');
const Record = require('../models/ContificoRecord');
const Purchase = require('../models/PurchaseInvoice');
const Supplier = require('../models/Supplier');
const Retention = require('../models/RetentionVoucher');
const { decodeCompressedJson } = require('../utils/compressedJson');
const { parseDate } = require('../scripts/migrateContifico');

function retentionFields(record, purchase, supplier) {
  const row = record.payload;
  const lines = row.retenciones || [];
  assert.ok(lines.length, 'Comprobante sin retenciones');
  const numbers = new Set(lines.map((r) => String(r.numero_comprobante || '')));
  const authorizations = new Set(lines.map((r) => String(r.autorizacion || '')));
  assert.equal(numbers.size, 1, 'Varios comprobantes de retención para una compra');
  assert.equal(authorizations.size, 1, 'Varias autorizaciones de retención para una compra');
  const serie = [...numbers][0], authorization = [...authorizations][0];
  assert.match(serie, /^\d{3}-\d{3}-\d+$/, 'Número de retención inválido');
  assert.match(authorization, /^\d{49}$/, 'Retención sin autorización SRI verificable');
  const date = parseDate(lines[0].fecha_emision);
  assert.ok(date, 'Retención sin fecha de emisión');
  // Los históricos incluyen cadenas de 49 cifras llenas de nueves que se
  // reutilizan en distintos comprobantes. Se conservan como autorización de
  // origen, pero no son una identidad SRI válida para el índice único local.
  const keyDay = Number(authorization.slice(0, 2)), keyMonth = Number(authorization.slice(2, 4)), keyYear = Number(authorization.slice(4, 8));
  const keyDate = new Date(Date.UTC(keyYear, keyMonth - 1, keyDay));
  const realKeyFormat = keyYear >= 1998 && keyYear <= 2100 && keyDate.getUTCFullYear() === keyYear
    && keyDate.getUTCMonth() === keyMonth - 1 && keyDate.getUTCDate() === keyDay;
  if (!realKeyFormat) assert.ok(record.externalId, 'Retención histórica sin identidad de origen');
  const retentions = lines.map((r) => {
    const type = String(r.tipo).toUpperCase() === 'IV' ? 'IVA' : 'RENTA';
    for (const field of ['base', 'porcentaje', 'valor']) assert.ok(Number.isFinite(Number(r[field])), `Retención sin ${field} numérico`);
    return { type, sriTaxCode: type === 'IVA' ? '2' : '1', code: String(r.codigo_sri || ''),
      description: 'Importada de Contífico', baseAmount: Number(r.base), percentage: Number(r.porcentaje), amount: Number(r.valor) };
  });
  const [estab, ptoEmi, secuencial] = serie.split('-');
  return { clinic: purchase.clinic, purchaseInvoice: purchase._id, supplier: purchase.supplier,
    supplierName: supplier.razonSocial, supplierId: supplier.ruc,
    supplierIdType: String(supplier.ruc || '').length === 13 ? '01' : '02',
    estab, ptoEmi, secuencial, serie, claveAcceso: realKeyFormat ? authorization : `CONTIFICO-RET-${record.externalId}`, ambiente: '2', fechaEmision: date,
    periodoFiscal: `${String(date.getUTCMonth() + 1).padStart(2, '0')}/${date.getUTCFullYear()}`,
    purchaseDocType: row.tipo_documento === 'LQC' ? '03' : '01', purchaseSerie: purchase.serie,
    purchaseAuthorization: purchase.autorizacion || '', purchaseIssueDate: purchase.fechaEmision,
    purchaseTotal: purchase.total, purchaseTaxBase: purchase.subtotal, retentions,
    totalRetenido: Math.round(retentions.reduce((sum, r) => sum + r.amount, 0) * 100) / 100,
    estado: row.anulado ? 'ANULADA' : (row.retencion_autorizado_sri && realKeyFormat ? 'AUTORIZADO' : 'REGISTRADA'),
    numeroAutorizacion: authorization, isPreliminary: false,
    warnings: realKeyFormat ? [] : ['Autorización histórica de Contífico sin formato de clave SRI; original conservado.'],
  };
}

async function importRetentions({ clinic, commit = false }) {
  const [records, purchases, suppliers] = await Promise.all([
    Record.find({ clinic: clinic._id, entity: 'document' }).lean(),
    Purchase.find({ clinic: clinic._id, sourceModel: 'ContificoRecord' }).lean(),
    Supplier.find({ clinic: clinic._id }).lean(),
  ]);
  const purchaseBySource = new Map(purchases.map((p) => [String(p.sourceRef), p]));
  const supplierById = new Map(suppliers.map((s) => [String(s._id), s]));
  const candidates = [], errors = [];
  for (const record of records) {
    record.payload = decodeCompressedJson(record.payloadCompressed);
    if (!record.payload.retenciones?.length) continue;
    try {
      const purchase = purchaseBySource.get(String(record._id));
      assert.ok(purchase, 'Compra sin proyección nativa');
      const supplier = supplierById.get(String(purchase.supplier));
      assert.ok(supplier, 'Proveedor fuera de Dermazen');
      candidates.push({ record, fields: retentionFields(record, purchase, supplier) });
    } catch (error) { errors.push({ sourceId: record.externalId, message: error.message }); }
  }
  const operations = candidates.map(({ fields }) => ({ updateOne: {
    filter: { clinic: clinic._id, purchaseInvoice: fields.purchaseInvoice }, update: { $set: fields }, upsert: true,
  } }));
  if (commit && operations.length) {
    await Retention.bulkWrite(operations, { ordered: false });
    const native = await Retention.find({ clinic: clinic._id }).select('_id purchaseInvoice').lean();
    const byPurchase = new Map(native.map((r) => [String(r.purchaseInvoice), r._id]));
    await Record.bulkWrite(candidates.map(({ record, fields }) => ({ updateOne: { filter: { clinic: clinic._id, _id: record._id },
      update: { $addToSet: { 'projection.links': { model: 'RetentionVoucher', ref: byPurchase.get(String(fields.purchaseInvoice)), action: 'UPSERT' } } },
    } })), { ordered: false });
  }
  return { entity: 'retentions', source: candidates.length + errors.length, projected: commit ? candidates.length : 0, candidates: candidates.length, errors };
}
/** Exclusión autorizada: el original conserva íntegramente su estado fiscal en
 * una colección de archivo de Dermazen, fuera de los modelos de reportes.
 * No anula documentos en el SRI ni borra la información respaldada. */
async function excludeLocalFinancial({ clinic, snapshot, commit = false }) {
  assert.equal(String(snapshot.clinic._id), String(clinic._id));
  const sales = snapshot.collections.sales || [];
  const journals = snapshot.collections.journalentries || [];
  const saleIds = new Set(sales.map((s) => String(s._id)));
  const journalIds = new Set(journals.map((j) => String(j._id)));
  const groups = {
    sales,
    invoices: (snapshot.collections.invoices || []).filter((i) => saleIds.has(String(i.sale))),
    journalentries: journals,
    payments: (snapshot.collections.payments || []).filter((p) => journalIds.has(String(p.journalEntry))),
    inventorymovements: (snapshot.collections.inventorymovements || []).filter((m) => m.sourceModel === 'Sale' && saleIds.has(String(m.sourceRef))),
  };
  const db = mongoose.connection.db;
  if (commit) {
    // Preparar la colección antes de la transacción, compatible con Atlas.
    await db.collection('dermazenexcludedrecords').createIndex({ clinic: 1, originalCollection: 1, originalId: 1 }, { unique: true });
  }
  const session = await mongoose.startSession();
  const counts = {};
  try {
    await session.withTransaction(async () => {
      for (const [collection, rows] of Object.entries(groups)) {
        counts[collection] = 0;
        for (const row of rows) {
          assert.equal(String(row.clinic), String(clinic._id), 'Registro fuera de Dermazen');
          assert.notEqual(row.sourceModel, 'ContificoRecord', 'No excluir proyecciones de Contífico');
          const original = await db.collection(collection).findOne({ clinic: clinic._id, _id: row._id }, { session });
          if (!original) {
            const archived = await db.collection('dermazenexcludedrecords').findOne({ clinic: clinic._id, originalCollection: collection, originalId: row._id }, { session });
            assert.ok(archived, 'Falta el original y su archivo');
            continue;
          }
          assert.deepEqual(original, row, 'Registro local editado después del respaldo; revisar antes de excluir');
          if (commit) {
            await db.collection('dermazenexcludedrecords').updateOne({ clinic: clinic._id, originalCollection: collection, originalId: row._id }, { $setOnInsert: {
              company: clinic.company, document: original, excludedAt: new Date(), reason: 'Espejo Contífico Dermazen: exclusión de operaciones locales autorizada por el usuario',
            } }, { upsert: true, session });
            const removed = await db.collection(collection).deleteOne({ clinic: clinic._id, _id: row._id }, { session });
            assert.equal(removed.deletedCount, 1);
          }
          counts[collection]++;
        }
      }
    });
  } finally { await session.endSession(); }
  return { commit, archivedWithinCompany: 'Dermazen', counts };
}
async function attachSourceXml({ clinic, directory, commit = false }) {
  const db = mongoose.connection.db;
  const [sales, invoices] = await Promise.all([
    db.collection('sales').find({ clinic: clinic._id }).toArray(),
    db.collection('invoices').find({ clinic: clinic._id }).toArray(),
  ]);
  const bySale = new Map(sales.map((s) => [String(s._id), s]));
  const operations = [], errors = []; let issuer = null, issuerDate = -1;
  for (const invoice of invoices) {
    const sale = bySale.get(String(invoice.sale));
    const sourceId = String(sale?.idempotencyKey || '').replace(/^contifico:/, '');
    if (!String(sale?.idempotencyKey).startsWith('contifico:')) continue;
    try {
      const xml = await fs.readFile(path.join(directory, 'documents', `${sourceId.replace(/[^a-zA-Z0-9_-]/g, '_')}.xml`), 'utf8');
      const document = new DOMParser().parseFromString(xml, 'text/xml');
      const wrapped = document.getElementsByTagName('comprobante')[0];
      const inner = wrapped ? new DOMParser().parseFromString(wrapped.textContent, 'text/xml') : document;
      assert.equal(inner.documentElement.nodeName, 'factura', 'XML no corresponde a factura');
      const text = (tag) => inner.getElementsByTagName(tag)[0]?.textContent || '';
      assert.equal(text('ruc'), '0993409902001', 'Emisor XML fuera de la cuenta Dermazen');
      assert.equal(Number(text('secuencial')), Number(invoice.secuencial), 'Número XML distinto de la factura');
      assert.equal(text('estab'), invoice.estab); assert.equal(text('ptoEmi'), invoice.ptoEmi);
      assert.ok(text('importeTotal') !== '' && Number.isFinite(Number(text('importeTotal'))), 'XML sin importe total numérico');
      assert.equal(centsValue(text('importeTotal')), centsValue(invoice.total), 'Total XML distinto del dato API');
      if (/^\d{49}$/.test(invoice.claveAcceso || '')) assert.equal(text('claveAcceso'), invoice.claveAcceso, 'Clave XML distinta de la factura API');
      const fields = { xmlAutorizado: xml };
      const authorizationDate = document.getElementsByTagName('fechaAutorizacion')[0]?.textContent;
      const parsed = authorizationDate && new Date(authorizationDate);
      if (parsed && !Number.isNaN(parsed.getTime())) fields.fechaAutorizacion = parsed;
      operations.push({ updateOne: { filter: { clinic: clinic._id, _id: invoice._id }, update: { $set: fields } } });
      const documentDate = parseDate(invoice.fechaEmision)?.getTime() || 0;
      if (!issuer || documentDate >= issuerDate) {
        issuer = { ruc: text('ruc'), razonSocial: text('razonSocial'), nombreComercial: text('nombreComercial') };
        issuerDate = documentDate;
      }
    } catch (error) { errors.push({ sourceId, message: error.message }); }
  }
  const clinicFields = issuer ? { ruc: issuer.ruc, razonSocial: issuer.razonSocial } : {};
  if (commit) {
    for (let offset = 0; offset < operations.length; offset += 100) await db.collection('invoices').bulkWrite(operations.slice(offset, offset + 100), { ordered: false });
    await db.collection('products').updateOne({ clinic: clinic._id, code: 'CTF-ITEM-MANUAL' }, { $set: { active: false } });
    if (issuer) {
      await db.collection('companies').updateOne({ _id: clinic.company, name: 'Dermazen' }, { $set: issuer });
      await db.collection('clinics').updateOne({ _id: clinic._id, company: clinic.company }, { $set: clinicFields });
      // Solo datos identificativos. No habilita emisión ni configura certificados.
      await db.collection('invoicingconfigs').updateOne({ clinic: clinic._id }, { $set: issuer,
        $setOnInsert: { clinic: clinic._id, isActive: false } }, { upsert: true });
    }
  }
  return { source: invoices.length, attached: commit ? operations.length : 0, candidates: operations.length, errors,
    fiscalMetadataApplied: Boolean(commit && issuer), clinicFields, issuer };
}
const centsValue = (value) => Math.round(Number(value) * 100);
async function reconcileLocalCatalog({ clinic, snapshot, commit = false }) {
  const db = mongoose.connection.db;
  const source = await db.collection('contificorecords').find({ clinic: clinic._id,
    entity: { $in: ['product', 'person', 'cost_center', 'chart_account'] } }).project({ projection: 1 }).toArray();
  const linked = new Set(source.flatMap((r) => (r.projection?.links || []).filter((l) => l.ref).map((l) => `${l.model}:${l.ref}`)));
  const result = { commit, inactiveProducts: 0, inactiveSuppliers: 0, inactiveCostCenters: 0, retainedTechnicalAccounts: 0 };
  for (const [collection, model, countKey] of [['products', 'Product', 'inactiveProducts'], ['suppliers', 'Supplier', 'inactiveSuppliers'], ['costcenters', 'CostCenter', 'inactiveCostCenters']]) {
    for (const row of snapshot.collections[collection] || []) {
      if (linked.has(`${model}:${row._id}`)) continue;
      assert.equal(String(row.clinic), String(clinic._id));
      result[countKey]++;
      if (commit) {
        await db.collection('dermazenexcludedrecords').updateOne({ clinic: clinic._id, originalCollection: collection, originalId: row._id },
          { $setOnInsert: { company: clinic.company, document: row, excludedAt: new Date(), disposition: 'INACTIVE_PRESERVED_FOR_HISTORY',
            reason: 'Catálogo local ausente de Contífico; se conserva el ID para referencias clínicas históricas' } }, { upsert: true });
        const fields = collection === 'products' ? { active: false, stock: 0, stockByClinic: [{ clinic: clinic._id, stock: 0 }] } : { active: false };
        await db.collection(collection).updateOne({ _id: row._id, clinic: clinic._id }, { $set: fields });
      }
    }
  }
  result.retainedTechnicalAccounts = (snapshot.collections.chartofaccounts || []).filter((a) => !linked.has(`ChartOfAccount:${a._id}`)).length;
  if (commit) await db.collection('products').updateOne({ clinic: clinic._id, code: 'CTF-ITEM-MANUAL' }, { $set: { active: false } });
  return result;
}
/**
 * Cierra la CxC/CxP que una carga anterior dejó abierta y que Contífico ya da por
 * pagada o anulada. La proyección completa solo escribe documentos CON saldo, así
 * que sin este paso una deuda saldada en origen seguiría abierta para siempre.
 */
async function closeSettledSubledger({ clinic, commit = false }) {
  const result = { commit };
  for (const [key, Model] of [['receivables', require('../models/Receivable')], ['payables', require('../models/Payable')]]) {
    const open = await Model.find({ clinic: clinic._id, sourceModel: 'ContificoRecord', status: { $in: ['ABIERTO', 'PARCIAL'] } }).lean();
    const records = await Record.find({ clinic: clinic._id, entity: 'document', _id: { $in: open.map((row) => row.sourceRef) } })
      .select('payloadCompressed').lean();
    const payloads = new Map(records.map((record) => [String(record._id), decodeCompressedJson(record.payloadCompressed)]));
    const operations = [], closed = [];
    for (const row of open) {
      const source = payloads.get(String(row.sourceRef));
      if (!source || source.saldo === null || source.saldo === '' || !Number.isFinite(Number(source.saldo))) continue;
      if (Number(source.saldo) > 0.005 && !source.anulado) continue;
      const total = Math.max(0, centsValue(source.total) / 100), status = source.anulado ? 'ANULADO' : 'PAGADO';
      closed.push({ number: row.number, previousBalance: row.balance, status });
      operations.push({ updateOne: { filter: { _id: row._id, clinic: clinic._id },
        update: { $set: { total, applied: source.anulado ? 0 : total, balance: 0, status } } } });
    }
    if (commit && operations.length) await Model.bulkWrite(operations, { ordered: false });
    result[key] = { open: open.length, closed };
  }
  return result;
}
/**
 * Asientos que ya no están en Contífico (p. ej. los de una compra anulada allí).
 * Se ANULAN, no se borran: salen de los saldos y reportes, pero queda el rastro.
 * Solo se admite una instantánea completa: con una parcial se anularían asientos vivos.
 */
async function voidMissingJournals({ clinic, snapshot, commit = false }) {
  const Journal = require('../models/JournalEntry');
  const stage = (snapshot?.stages || []).find((row) => row.name === 'journal_entries');
  assert.ok(snapshot?.status === 'COMPLETED' && stage?.status === 'COMPLETED', 'Falta una extracción completa de asientos');
  const stale = await Record.find({ clinic: clinic._id, entity: 'journal_entry', migrationRun: { $ne: snapshot._id } }).select('_id externalId').lean();
  const filter = { clinic: clinic._id, sourceModel: 'ContificoRecord', source: 'MIGRACION', status: 'CONTABILIZADO', sourceRef: { $in: stale.map((row) => row._id) } };
  const entries = await Journal.find(filter).select('number date description totalDebit').lean();
  if (commit && stale.length) {
    await Journal.updateMany(filter, { $set: { status: 'ANULADO', reversedAt: new Date() } });
    await Record.updateMany({ _id: { $in: stale.map((row) => row._id) }, clinic: clinic._id }, { $set: {
      'projection.status': 'REVIEW', 'projection.projectedAt': new Date(),
      'projection.warnings': [`Ausente de la instantánea Contífico ${snapshot._id}; asiento anulado.`] } });
  }
  return { commit, missing: stale.length, voided: entries };
}
module.exports = { retentionFields, importRetentions, excludeLocalFinancial, attachSourceXml, reconcileLocalCatalog, closeSettledSubledger, voidMissingJournals };
