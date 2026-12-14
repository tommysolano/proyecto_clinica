/**
 * CAMBIO DE AMPOLLA AL ADMINISTRAR (14-12-2026). Enfermería puede reemplazar una ampolla
 * recetada por otra de la MISMA categoría de inventario, sin motivo. El registro guarda las
 * dos (lo recetado y lo puesto) y el parte dice «X (en lugar de Y)». Ver services/serumSubstitutes.js.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const H = require('./_integrationHelpers');

const Appointment = require('../models/Appointment');
const Patient = require('../models/Patient');
const User = require('../models/User');
const ClinicalRecord = require('../models/ClinicalRecord');
const InventoryCategory = require('../models/InventoryCategory');
const appt = require('../controllers/appointmentController');
const ctrl = require('../controllers/clinicalRecordController');

test.before(H.startDb);
test.after(H.stopDb);
test.beforeEach(H.resetDb);

async function seed() {
  const { clinicId, userId } = await H.seedClinic();
  const patient = await Patient.create({ clinic: clinicId, firstName: 'Ana', lastName: 'Pérez', cedula: '0102030405' });
  await ClinicalRecord.create({ clinic: clinicId, patient: patient._id, createdBy: userId });
  const crear = (name, role) => User.create({ name, email: `${name.toLowerCase()}@t.com`, password: 'secreto123', clinics: [{ clinic: clinicId, role }] });
  const doctor = await crear('DraSalas', 'doctor');
  const enfermera = await crear('Karla', 'enfermero');
  const cita = await Appointment.create({ clinic: clinicId, patient: patient._id, date: H.docDate(), startTime: '10:00', status: 'pendiente' });
  const vitC = await H.makeProduct(clinicId, { code: 'VITC', name: 'VITAMINA C' });
  const vitC2 = await H.makeProduct(clinicId, { code: 'VITC2', name: 'ACIDO ASCORBICO' });
  const otraCat = await InventoryCategory.create({ clinic: clinicId, code: 'INV-OTRA', name: 'Otra', kind: 'INVENTARIO' });
  const guante = await H.makeProduct(clinicId, { code: 'GUA', name: 'GUANTE', inventoryCategory: otraCat._id });
  const complejoB = await H.makeProduct(clinicId, { code: 'CB', name: 'COMPLEJO B' });

  const r = await H.runController(ctrl.addFollowUp, H.mockReq(clinicId, doctor._id, {
    descripcion: 'Deshidratación',
    recetaItems: [{
      name: 'Sueroterapia', quantity: 2, isSerum: true, serumBase: { name: 'Cloruro', volumeMl: 500 },
      serumComponents: [
        { code: 'VITC', name: 'VITAMINA C', grupo: 'ampolla', quantity: 2 },
        { code: 'CB', name: 'COMPLEJO B', grupo: 'ampolla', quantity: 1 },
      ],
    }],
  }, { role: 'doctor', params: { patientId: String(patient._id) } }));
  assert.ok(r.statusCode < 400, JSON.stringify(r.payload));
  const rec = await ClinicalRecord.findOne({ patient: patient._id }).lean();
  const fu = rec.followUps[rec.followUps.length - 1];
  const ids = { followUpId: String(fu._id), itemId: String(fu.recetaItems.find((i) => i.isSerum)._id) };

  await H.runController(appt.assignDoctor, H.mockReq(clinicId, userId, {
    steps: [{ kind: 'enfermeria', user: String(enfermera._id), serviceName: 'Sueroterapia' }],
  }, { params: { id: String(cita._id) } }));
  await H.runController(appt.nurseClaim, H.mockReq(clinicId, enfermera._id, {}, { role: 'enfermero', params: { id: String(cita._id) } }));

  const administrar = (components) => H.runController(ctrl.administerSerum, H.mockReq(clinicId, enfermera._id, { components }, {
    role: 'enfermero', params: { patientId: String(patient._id), ...ids },
  }));
  const opciones = () => require('../services/serumSubstitutes').opciones(H.mockReq(clinicId, enfermera._id, {}, {
    role: 'enfermero', params: { patientId: String(patient._id), ...ids },
  }));
  return { clinicId, patient, enfermera, cita, vitC, vitC2, guante, complejoB, administrar, opciones, ids };
}

const dosis = async (patientId, ids) => {
  const rec = await ClinicalRecord.findOne({ patient: patientId }).lean();
  const item = rec.followUps.find((f) => String(f._id) === ids.followUpId).recetaItems.find((i) => String(i._id) === ids.itemId);
  return item.administrations || [];
};

test('ofrece solo ampollas de la misma categoría y deja escrito lo recetado y lo puesto', async () => {
  const s = await seed();
  const op = await s.opciones();
  const vitOp = op.find((c) => c.code === 'VITC');
  const nombres = vitOp.opciones.map((o) => o.code);
  assert.ok(nombres.includes('VITC2'), 'la de la misma categoría');
  assert.ok(!nombres.includes('GUA'), 'no la de otra categoría');
  assert.ok(!nombres.includes('VITC'), 'no la misma recetada');

  const r = await s.administrar([
    { code: 'VITC', name: 'VITAMINA C', quantityApplied: 2, substituteProduct: String(s.vitC2._id) },
    { code: 'CB', name: 'COMPLEJO B', quantityApplied: 1 },
  ]);
  assert.ok(r.statusCode < 400, JSON.stringify(r.payload));
  const [d] = await dosis(s.patient._id, s.ids);
  const vit = d.components.find((c) => c.code === 'VITC');
  assert.equal(vit.name, 'VITAMINA C', 'lo recetado se conserva');
  assert.equal(String(vit.substitute.product), String(s.vitC2._id), 'y lo puesto queda al lado');
  assert.equal(vit.substitute.name, 'ACIDO ASCORBICO');
  assert.equal(d.components.find((c) => c.code === 'CB').substitute, undefined, 'la que no se cambió no lleva reemplazo');

  const { resumenAplicacion } = require('../utils/nurseApplications');
  assert.match(resumenAplicacion({ ...d, itemName: 'Sueroterapia' }), /ACIDO ASCORBICO.*en lugar de VITAMINA C/);
});

test('una ampolla de otra categoría se rechaza y no registra la dosis', async () => {
  const s = await seed();
  const r = await s.administrar([
    { code: 'VITC', name: 'VITAMINA C', quantityApplied: 2, substituteProduct: String(s.guante._id) },
    { code: 'CB', name: 'COMPLEJO B', quantityApplied: 1 },
  ]);
  assert.equal(r.statusCode, 400);
  assert.match(r.payload.message, /misma categoría/);
  assert.equal((await dosis(s.patient._id, s.ids)).length, 0);
});
