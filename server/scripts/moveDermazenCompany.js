#!/usr/bin/env node
/**
 * Conserva la MISMA sucursal y toda su agenda, a diferencia de /clinics/:id/move.
 * También su historial operativo/contable pasa a pertenecer a la nueva empresa.
 * Desde server: node scripts/moveDermazenCompany.js [--commit]
 */
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const mongoose = require('mongoose');

async function moveDermazenCompany({ commit = false, backupDir = path.join(__dirname, '../storage/migrations') } = {}) {
  const db = mongoose.connection.db;
  const session = await mongoose.startSession();
  let result;
  try {
    await session.withTransaction(async () => {
      const options = { session };
      const clinics = db.collection('clinics');
      const companies = db.collection('companies');
      const users = db.collection('users');
      const appointments = db.collection('appointments');
      const matches = await clinics.find({ name: /^Dermazen$/i }, options).toArray();
      assert.equal(matches.length, 1, 'Debe existir exactamente una sucursal Dermazen');
      const clinic = matches[0];
      assert.notEqual(clinic.active, false, 'Dermazen debe estar activa');
      assert.ok(!clinic.movedTo, 'La sucursal ya tiene un traslado previo');
      const targets = await companies.find({ name: /^Dermazen$/i }, options).toArray();
      assert.ok(targets.length <= 1, 'Hay varias empresas Dermazen');
      const target = targets[0] || {
        _id: new mongoose.Types.ObjectId(), name: 'Dermazen', nombreComercial: 'Dermazen',
        razonSocial: '', isDefault: false, active: true, createdAt: new Date(), updatedAt: new Date(),
      };
      assert.notEqual(target.active, false, 'La empresa Dermazen está inactiva');
      assert.notEqual(target.isDefault, true, 'Dermazen no debe sustituir la empresa principal');

      // Incluye al personal rotativo que hoy puede atender aquí por su empresa.
      const allClinics = await clinics.find({}, options).project({ company: 1 }).toArray();
      const defaultCompany = await companies.findOne({ isDefault: true }, options);
      const companyFor = new Map(allClinics.map((c) => [String(c._id), String(c.company || defaultCompany?._id)]));
      const sourceCompany = companyFor.get(String(clinic._id));
      const candidates = await users.find({ $or: [
        { 'clinics.clinic': clinic._id }, { worksInAllClinics: true },
      ] }, options).project({ clinics: 1, companies: 1, worksInAllClinics: 1 }).toArray();
      const staff = candidates.filter((u) => {
        const assignments = u.clinics || [];
        return assignments.some((a) => String(a.clinic) === String(clinic._id))
          || (u.worksInAllClinics && assignments.length > 0 && (
            (u.companies || []).some((c) => String(c) === sourceCompany)
            || assignments.some((a) => companyFor.get(String(a.clinic)) === sourceCompany)
          ));
      });
      const before = await appointments.find({ clinic: clinic._id }, options).sort({ _id: 1 }).toArray();
      const byStatus = {};
      for (const appointment of before) byStatus[appointment.status || 'sin_estado'] = (byStatus[appointment.status || 'sin_estado'] || 0) + 1;
      result = {
        commit, clinic: String(clinic._id), previousCompany: sourceCompany,
        company: String(target._id), companyCreated: !targets.length,
        alreadyAssigned: String(clinic.company) === String(target._id),
        appointments: before.length, byStatus, staff: staff.length,
      };
      if (!commit) return;

      // Respaldo local privado: incluye los documentos completos de las citas para
      // comprobar su conservación. storage/ está excluido de git.
      await fs.mkdir(backupDir, { recursive: true });
      const backupFile = path.join(backupDir, `dermazen-${Date.now()}-${new mongoose.Types.ObjectId()}.json`);
      await fs.writeFile(backupFile, mongoose.mongo.BSON.EJSON.stringify({
        clinic, existingCompany: targets[0] || null, staff, appointments: before,
      }, { relaxed: false }), { flag: 'wx', mode: 0o600 });
      result.backupFile = backupFile;

      if (!targets.length) await companies.insertOne(target, options);
      if (!result.alreadyAssigned) {
        const updated = await clinics.updateOne({ _id: clinic._id, company: clinic.company ?? null },
          { $set: { company: target._id } }, options);
        assert.equal(updated.matchedCount, 1, 'La sucursal cambió durante el traslado');
      }
      if (staff.length) await users.updateMany({ _id: { $in: staff.map((u) => u._id) } },
        { $addToSet: { companies: target._id } }, options);

      const after = await appointments.find({ clinic: clinic._id }, options).sort({ _id: 1 }).toArray();
      assert.deepEqual(after, before, 'Las citas deben quedar idénticas, campo por campo');
      const clinicAfter = await clinics.findOne({ _id: clinic._id }, options);
      assert.deepEqual(clinicAfter, { ...clinic, company: target._id }, 'Solo debe cambiar Clinic.company');
      result.appointmentsUnchanged = true;
    }, { readConcern: { level: 'snapshot' }, writeConcern: { w: 'majority' } });
  } finally {
    await session.endSession();
  }
  if (commit) {
    require('../utils/companies').invalidateCompanyCache();
    require('../utils/userCache').invalidateAll();
  }
  return result;
}

if (require.main === module) {
  require('dotenv').config({ path: path.join(__dirname, '../.env'), quiet: true });
  (async () => {
    try {
      assert.ok(process.env.MONGODB_URI, 'Falta MONGODB_URI');
      await mongoose.connect(process.env.MONGODB_URI, { autoIndex: false, serverSelectionTimeoutMS: 10000 });
      console.log(JSON.stringify(await moveDermazenCompany({ commit: process.argv.includes('--commit') }), null, 2));
    } finally {
      await mongoose.disconnect();
    }
  })().catch((error) => { console.error(error.message); process.exitCode = 1; });
}

module.exports = { moveDermazenCompany };
