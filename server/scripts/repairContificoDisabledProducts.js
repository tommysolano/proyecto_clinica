#!/usr/bin/env node
'use strict';

// Solo repara los productos enlazados al archivo original con estado I.
// Uso: node scripts/repairContificoDisabledProducts.js --clinic=<id> [--commit]
require('dotenv').config();
const fs = require('node:fs/promises');
const path = require('node:path');
const mongoose = require('mongoose');
const Product = require('../models/Product');
const Record = require('../models/ContificoRecord');
const Clinic = require('../models/Clinic');
const { decodeCompressedJson } = require('../utils/compressedJson');
const { clinicasDelCatalogo, ensureCompanyCache } = require('../utils/catalogoEmpresa');
const { contificoProductStatus } = require('../utils/contificoProductStatus');

function planRepairs(records, products) {
  const sources = new Map();
  for (const record of records) {
    const row = record.payload || decodeCompressedJson(record.payloadCompressed);
    for (const link of record.projection?.links || []) {
      if (link.model !== 'Product') continue;
      const id = String(link.ref);
      if (!sources.has(id)) sources.set(id, []);
      sources.get(id).push({ externalId: record.externalId, code: String(row.codigo || ''),
        status: String(row.estado || '').trim().toUpperCase() });
    }
  }
  return products.filter((product) => {
    const linked = sources.get(String(product._id)) || [];
    return product.active === false && linked.length > 0
      && linked.every((row) => row.status === 'I' && row.code === product.code);
  });
}

async function repair({ clinicId, commit = false }) {
  if (!mongoose.isValidObjectId(clinicId) || !await Clinic.exists({ _id: clinicId })) throw new Error('Debe indicar una clínica válida');
  await ensureCompanyCache();
  const clinics = clinicasDelCatalogo(clinicId);
  const [records, products] = await Promise.all([
    Record.find({ clinic: { $in: clinics }, entity: 'product', 'projection.links.model': 'Product' })
      .select('externalId payloadCompressed projection').lean(),
    Product.find({ clinic: { $in: clinics }, active: false }).select('code name clinic active disabled stock updatedAt').lean(),
  ]);
  const candidates = planRepairs(records, products);
  let backup = null;
  let modified = 0;
  if (commit && candidates.length) {
    const dir = path.resolve(__dirname, '../storage/backups');
    await fs.mkdir(dir, { recursive: true });
    backup = path.join(dir, `contifico-disabled-products-${Date.now()}.json`);
    await fs.writeFile(backup, JSON.stringify({ clinicId, at: new Date(), products: candidates }, null, 2), { flag: 'wx' });
    const result = await Product.bulkWrite(candidates.map((product) => ({ updateOne: {
      filter: { _id: product._id, clinic: product.clinic, active: false,
        ...(product.updatedAt ? { updatedAt: product.updatedAt } : {}) },
      update: { $set: contificoProductStatus({ estado: 'I' }) },
    } })), { ordered: true });
    modified = result.modifiedCount;
    if (modified !== candidates.length) throw new Error(`Solo se corrigieron ${modified}/${candidates.length}; hubo cambios concurrentes. Respaldo: ${backup}`);
  }
  return { mode: commit ? 'COMMIT' : 'DRY_RUN', candidates: candidates.length, modified, backup,
    products: candidates.map((p) => ({ code: p.code, name: p.name, stock: p.stock })) };
}

async function main() {
  const clinicId = process.argv.find((arg) => arg.startsWith('--clinic='))?.slice('--clinic='.length);
  if (!clinicId) throw new Error('Uso: --clinic=<id> [--commit]');
  await mongoose.connect(process.env.MONGODB_URI);
  console.log(JSON.stringify(await repair({ clinicId, commit: process.argv.includes('--commit') }), null, 2));
}

if (require.main === module) main().catch((error) => { console.error(error.message); process.exitCode = 1; })
  .finally(() => mongoose.disconnect());
module.exports = { planRepairs, repair };
