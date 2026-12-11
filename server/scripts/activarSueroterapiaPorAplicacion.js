// Vista previa por defecto. --apply activa únicamente STSU01; no migra ventas históricas.
const mongoose = require('mongoose');
const Product = require('../models/Product');
const Agenda = require('../models/AppointmentServiceItem');
const { snapshot, validate } = require('../utils/applicationConfig');

async function migrate({ apply = false } = {}) {
  const services = await Product.find({ code: 'STSU01', category: 'servicio', active: true, disabled: { $ne: true } });
  const report = [];
  for (const service of services) {
    if (service.applicationConfig?.mode === 'application' && service.applicationConfig.requireAssignedWarehouse) {
      report.push({ code: service.code, status: 'ya configurado' }); continue;
    }
    const baseCodes = { P00025: 100, P00026: 250, P00042: 500, P00043: 1000 };
    const bases = await Product.find({ clinic: service.clinic, code: { $in: Object.keys(baseCodes) },
      category: 'insumo', active: { $ne: false }, disabled: { $ne: true }, unlimited: { $ne: true }, isComposite: { $ne: true } });
    if (!bases.length) throw new Error('Configura las presentaciones físicas del cloruro antes de activar sueroterapia.');
    const policy = snapshot(service);
    const body = { applicationConfig: { ...policy, mode: 'application', requireAssignedWarehouse: true,
      requireBase: true, baseProducts: bases.map((b) => String(b._id)) } };
    await validate(service.clinic, body, service);
    report.push({ code: service.code, clinic: String(service.clinic), previous: service.applicationConfig || { mode: 'sale' },
      next: body.applicationConfig, bases: bases.map((b) => ({ code: b.code, ml: baseCodes[b.code] })), applied: apply });
    if (!apply) continue;
    const session = await mongoose.startSession();
    try {
      await session.withTransaction(async () => {
        await Product.updateOne({ _id: service._id }, { $set: { applicationConfig: body.applicationConfig } }, { session });
        for (const base of bases) await Product.updateOne({ _id: base._id }, { $set: { supplyProfile: {
          kind: 'base', wholeUnits: true, contentsPerUnit: baseCodes[base.code], contentUnit: 'ml',
        } } }, { session });
        await Agenda.updateMany({ product: service._id }, { $set: { nursingService: true } }, { session });
      });
    } finally { await session.endSession(); }
  }
  return report;
}

if (require.main === module) {
  require('dotenv').config({ quiet: true });
  (async () => {
    try {
      await mongoose.connect(process.env.MONGODB_URI, { serverSelectionTimeoutMS: 10000 });
      console.log(JSON.stringify(await migrate({ apply: process.argv.includes('--apply') }), null, 2));
    } catch (error) { console.error(error.message); process.exitCode = 1; }
    finally { await mongoose.disconnect(); }
  })();
}
module.exports = { migrate };
