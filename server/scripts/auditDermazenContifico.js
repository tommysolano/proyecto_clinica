#!/usr/bin/env node
'use strict';
const fs = require('node:fs/promises');
const path = require('node:path');
const mongoose = require('mongoose');
const { targetClinic } = require('./importDermazenContifico');
const { decodeCompressedJson } = require('../utils/compressedJson');
const { contificoProductStatus } = require('../utils/contificoProductStatus');
const { checksum, parseDate } = require('./migrateContifico');
const { entryDifference } = require('./auditContificoLedger');
const cents = (value) => Math.round(Number(value) * 100);
const dir = path.join(__dirname, '../storage/dermazen-contifico');

async function audit() {
  const clinic = await targetClinic();
  const db = mongoose.connection.db;
  const source = await db.collection('contificorecords').find({ clinic: clinic._id }).batchSize(20000).toArray();
  for (const record of source) record.payload = decodeCompressedJson(record.payloadCompressed);
  // Lo que ya no está en Contífico se conserva archivado, pero no es dato vigente.
  const absent = (r) => r.projection?.status === 'REVIEW' && (r.projection.warnings || []).some((w) => String(w).startsWith('Ausente de la instantánea'));
  const entities = (name) => source.filter((r) => r.entity === name && !absent(r));
  const summary = {}, differences = [];
  const diff = (entity, id, field, expected, actual) => differences.push({ entity, id, field, expected, actual });
  const equal = (entity, id, field, expected, actual) => {
    if (JSON.stringify(expected) !== JSON.stringify(actual)) diff(entity, id, field, expected, actual);
  };
  for (const r of source) if (checksum(r.payload) !== r.checksum) diff(r.entity, r.externalId, 'archiveChecksum', true, false);
  const collections = {};
  for (const name of ['sales', 'invoices', 'purchaseinvoices', 'journalentries', 'banktransactions', 'payments', 'products', 'chartofaccounts', 'costcenters', 'retentionvouchers', 'inventorylayers', 'payrolls', 'payables', 'receivables', 'accountbalances', 'inventorymovements']) {
    collections[name] = await db.collection(name).find({ clinic: clinic._id }, name === 'invoices' ? { projection: { xmlAutorizado: 0, xmlFirmado: 0 } } : {}).batchSize(20000).toArray();
  }
  const sourceAccounts = new Map(entities('chart_account').map((r) => [r.externalId, r.payload.codigo]));
  const nativeAccounts = new Map(collections.chartofaccounts.map((r) => [String(r._id), r]));
  const sourceCenters = new Map(entities('cost_center').map((r) => [r.externalId, String(r.payload.codigo)]));
  const nativeCenters = new Map(collections.costcenters.map((r) => [String(r._id), r]));
  const voidedJournals = collections.journalentries.filter((r) => r.status === 'ANULADO');
  collections.journalentries = collections.journalentries.filter((r) => r.status !== 'ANULADO');
  const journalByRef = new Map(collections.journalentries.map((r) => [String(r.sourceRef), r]));
  for (const record of entities('journal_entry')) {
    const local = journalByRef.get(String(record._id));
    if (!local) { diff('journal_entry', record.externalId, 'missing', true, false); continue; }
    const result = entryDifference(record.payload, local, sourceAccounts, nativeAccounts, sourceCenters, nativeCenters);
    if (result.date || result.lines) diff('journal_entry', record.externalId, 'dateOrLines', null, result);
    equal('journal_entry', record.externalId, 'description', String(record.payload.glosa || `Contifico ${record.externalId}`), local.description);
  }
  summary.journals = { source: entities('journal_entry').length, local: collections.journalentries.length, voided: voidedJournals.length };
  const sourceCodes = new Set(entities('chart_account').map((r) => String(r.payload.codigo)));
  const auxiliary = collections.chartofaccounts.filter((a) => !sourceCodes.has(a.code));
  const auxiliaryIds = new Set(auxiliary.map((a) => String(a._id)));
  summary.technicalAccounts = { retained: auxiliary.length,
    journalLines: collections.journalentries.reduce((sum, j) => sum + j.lines.filter((line) => auxiliaryIds.has(String(line.account))).length, 0) };
  const salesByKey = new Map(collections.sales.map((r) => [r.idempotencyKey, r]));
  const purchasesByRef = new Map(collections.purchaseinvoices.map((r) => [String(r.sourceRef), r]));
  const invoicesBySale = new Map(collections.invoices.map((r) => [String(r.sale), r]));
  const documentSummary = { sales: { source: 0, local: collections.sales.length, sourceCents: 0, localCents: 0 },
    purchases: { source: 0, local: collections.purchaseinvoices.length, sourceCents: 0, localCents: 0 } };
  for (const record of entities('document')) {
    const row = record.payload, isSale = row.tipo_registro === 'CLI';
    const local = isSale ? salesByKey.get(`contifico:${record.externalId}`) : purchasesByRef.get(String(record._id));
    const group = isSale ? documentSummary.sales : documentSummary.purchases;
    group.source++; group.sourceCents += cents(row.total);
    if (!local) { diff('document', record.externalId, 'missing', true, false); continue; }
    group.localCents += cents(local.total);
    for (const field of ['total', 'balance']) equal('document', record.externalId, field, cents(field === 'balance' ? row.saldo : row.total), cents(local[field]));
    equal('document', record.externalId, 'number', row.documento, isSale ? local.saleNumber : local.serie);
    equal('document', record.externalId, 'voided', Boolean(row.anulado), isSale ? local.status === 'anulada' : local.status === 'ANULADA');
    if (isSale) {
      const invoice = invoicesBySale.get(String(local._id));
      if (!invoice) diff('document', record.externalId, 'invoiceMissing', true, false);
      else equal('document', record.externalId, 'invoiceTotal', cents(row.total), cents(invoice.total));
    }
  }
  Object.assign(summary, documentSummary);
  // Cartera: cada saldo pendiente de origen, abierto aquí por el mismo importe, y nada más.
  const openRows = [...collections.payables, ...collections.receivables].filter((r) => r.sourceModel === 'ContificoRecord' && ['ABIERTO', 'PARCIAL'].includes(r.status));
  const openByRef = new Map(openRows.map((r) => [String(r.sourceRef), r]));
  const pending = entities('document').filter((r) => !r.payload.anulado && Number(r.payload.saldo) > 0.005);
  for (const record of pending) equal('subledger', record.externalId, 'balance', cents(record.payload.saldo), cents(openByRef.get(String(record._id))?.balance ?? NaN));
  const pendingRefs = new Set(pending.map((r) => String(r._id)));
  for (const row of openRows) if (!pendingRefs.has(String(row.sourceRef))) diff('subledger', row.number, 'staleOpen', 0, row.balance);
  summary.openSubledger = { source: pending.length, local: openRows.length, sourceCents: pending.reduce((s, r) => s + cents(r.payload.saldo), 0), localCents: openRows.reduce((s, r) => s + cents(r.balance), 0) };
  // Saldos resumidos del mayor frente a los asientos de Contífico, cuenta por cuenta.
  const ledger = new Map(), codeOf = (id) => nativeAccounts.get(String(id))?.code;
  for (const record of entities('journal_entry')) for (const d of record.payload.detalles || []) {
    const key = sourceAccounts.get(String(d.cuenta_id)); ledger.set(key, (ledger.get(key) || 0) + (d.tipo === 'D' ? 1 : -1) * cents(d.valor));
  }
  const localLedger = new Map();
  for (const b of collections.accountbalances) localLedger.set(codeOf(b.account), (localLedger.get(codeOf(b.account)) || 0) + cents(b.debit) - cents(b.credit));
  for (const code of new Set([...ledger.keys(), ...localLedger.keys()])) equal('account_balance', code, 'balance', ledger.get(code) || 0, localLedger.get(code) || 0);
  summary.accountBalances = { accounts: ledger.size };
  const movementRefs = new Set(collections.inventorymovements.map((r) => String(r.sourceRef)));
  for (const record of entities('inventory_movement')) if (!movementRefs.has(String(record._id))) diff('inventory_movement', record.externalId, 'missing', true, false);
  summary.inventoryMovements = { source: entities('inventory_movement').length };
  const paymentByKey = new Map(collections.payments.map((r) => [r.idempotencyKey, r]));
  for (const record of entities('transaction')) {
    const row = record.payload;
    if (!['C', 'P'].includes(row.tipo) || Number(row.total) <= 0 || !parseDate(row.fecha_emision)) continue;
    const local = paymentByKey.get(`contifico:transaction:${record.externalId}`);
    if (!local) { diff('transaction', record.externalId, 'missing', true, false); continue; }
    equal('transaction', record.externalId, 'total', cents(row.total), cents(local.total));
    equal('transaction', record.externalId, 'type', row.tipo === 'C' ? 'COBRO' : 'PAGO', local.type);
    equal('transaction', record.externalId, 'date', parseDate(row.fecha_emision).toISOString(), local.date.toISOString());
  }
  summary.transactions = { source: entities('transaction').length, local: collections.payments.filter((p) => String(p.idempotencyKey).startsWith('contifico:transaction:')).length };
  let payrollItems = 0;
  for (const record of entities('payroll_role')) {
    const row = record.payload, periodType = { P: 'QUINCENA_1', S: 'CIERRE_MES', M: 'MENSUAL' }[row.periodo_consultado];
    const payroll = collections.payrolls.find((p) => p.year === Number(row.anio) && p.month === Number(row.mes) && p.periodType === periodType);
    const item = payroll?.items?.find((i) => i.identificacion === String(row.cedula));
    if (!item) { diff('payroll_role', record.externalId, 'missing', true, false); continue; }
    payrollItems++;
    equal('payroll_role', record.externalId, 'net', cents(row.total_pago), cents(item.netoPagar));
    if (require('./projectContificoSupplemental').payrollPaymentPending(row.tipo_pago) && payroll.status === 'PAGADO') diff('payroll_role', record.externalId, 'pendingPayment', true, false);
  }
  summary.payroll = { sourceRoles: entities('payroll_role').length, matchedItems: payrollItems, periods: collections.payrolls.length };
  const productByCode = new Map(collections.products.map((p) => [p.code, p]));
  for (const record of entities('product')) {
    const row = record.payload, local = productByCode.get(row.codigo);
    if (!local) { diff('product', record.externalId, 'missing', true, false); continue; }
    equal('product', record.externalId, 'name', row.nombre, local.name);
    equal('product', record.externalId, 'stock', Number(row.cantidad_stock), local.stock);
    equal('product', record.externalId, 'status', contificoProductStatus(row), { active: local.active, disabled: Boolean(local.disabled) });
  }
  summary.products = { source: entities('product').length, matched: entities('product').filter((r) => productByCode.has(r.payload.codigo)).length };
  const retentionByPurchase = new Map(collections.retentionvouchers.map((r) => [String(r.purchaseInvoice), r]));
  let retentionCount = 0;
  for (const record of entities('document').filter((r) => r.payload.retenciones?.length)) {
    retentionCount++;
    const purchase = purchasesByRef.get(String(record._id)), local = purchase && retentionByPurchase.get(String(purchase._id));
    if (!local) { diff('retention', record.externalId, 'missing', true, false); continue; }
    equal('retention', record.externalId, 'total', record.payload.retenciones.reduce((sum, r) => sum + cents(r.valor), 0), cents(local.totalRetenido));
    equal('retention', record.externalId, 'originalAuthorization', record.payload.retenciones[0].autorizacion, local.numeroAutorizacion);
  }
  summary.retentions = { source: retentionCount, local: collections.retentionvouchers.length,
    legacyAuthorizations: collections.retentionvouchers.filter((r) => String(r.claveAcceso).startsWith('CONTIFICO-RET-')).length };
  const bankByRef = new Map(collections.banktransactions.map((r) => [String(r.sourceRef), r]));
  for (const record of entities('bank_movement')) {
    const local = bankByRef.get(String(record._id));
    if (!local) { diff('bank_movement', record.externalId, 'missing', true, false); continue; }
    equal('bank_movement', record.externalId, 'amount', record.payload.detalles.reduce((s, d) => s + cents(d.monto), 0), cents(local.amount));
  }
  summary.bankMovements = { source: entities('bank_movement').length, local: collections.banktransactions.length };
  const foreignLinks = [];
  const modelCollections = { Product: 'products', Supplier: 'suppliers', Sale: 'sales', Invoice: 'invoices', PurchaseInvoice: 'purchaseinvoices',
    JournalEntry: 'journalentries', CostCenter: 'costcenters', ChartOfAccount: 'chartofaccounts', Warehouse: 'warehouses', BankAccount: 'bankaccounts',
    RetentionVoucher: 'retentionvouchers', InventoryMovement: 'inventorymovements', BankTransaction: 'banktransactions' };
  for (const [model, collection] of Object.entries(modelCollections)) {
    const ids = source.flatMap((r) => (r.projection?.links || []).filter((l) => l.model === model && l.ref).map((l) => l.ref));
    if (!ids.length) continue;
    const foreign = await db.collection(collection).find({ _id: { $in: ids }, clinic: { $ne: clinic._id } }).project({ _id: 1 }).toArray();
    if (foreign.length) foreignLinks.push({ model, count: foreign.length });
  }
  const result = { status: differences.length || foreignLinks.length ? 'DIFFERENCES' : 'MATCHED_CHECKED_FIELDS',
    clinic: String(clinic._id), company: 'Dermazen', checkedAt: new Date().toISOString(), summary, foreignLinks, differences,
    limits: ['La comparación cubre los registros expuestos por la API; no certifica datos que Contífico no permite enumerar.',
      'El universo histórico completo de empleados requiere un exporte independiente para certificar nómina.'] };
  await fs.writeFile(path.join(dir, 'reconciliation.json'), JSON.stringify(result, null, 2));
  console.log(JSON.stringify({ ...result, differences: differences.slice(0, 20) }, null, 2));
  if (differences.length || foreignLinks.length) process.exitCode = 1;
}
if (require.main === module) {
  require('dotenv').config({ path: path.join(__dirname, '../.env'), quiet: true });
  (async () => {
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        await mongoose.connect(process.env.MONGODB_URI, { autoIndex: false, serverSelectionTimeoutMS: 60000, connectTimeoutMS: 30000, socketTimeoutMS: 90000, family: 4, maxPoolSize: 3 });
        return await audit();
      } catch (e) {
        if (attempt === 3 || !/Network|PoolCleared|ServerSelection|timed out|secureConnect/i.test(`${e.name} ${e.message}`)) throw e;
        console.log(`Reintentando auditoría tras interrupción de conexión (${attempt}/3)`);
        await mongoose.disconnect();
      }
    }
  })().catch((e) => { console.error(e.message); process.exitCode = 1; }).finally(() => mongoose.disconnect());
}
module.exports = { audit };
