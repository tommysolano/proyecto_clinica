/**
 * VARIAS RECETAS EN UN COBRO (dic-2026, pedido de cajeros):
 *  1. Se cobran dos recetas a la vez, de doctores distintos: la venta guarda las dos y ninguna
 *     vuelve a salir como pendiente (anulada, vuelven las dos).
 *  2. Cada línea de receta queda a nombre del doctor que la escribió, aunque la pantalla mande
 *     otro (el cajero no cambia quién recetó). El mismo producto en las dos recetas va en dos
 *     líneas, una por doctor. Lo agregado a mano va a quien escoja el cajero.
 *  3. La comisión por recomendación paga a cada doctor por SUS líneas.
 *  4. Sin recetas, «Recomendado por» sigue siendo uno para toda la venta.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const H = require('./_integrationHelpers');

const Patient = require('../models/Patient');
const User = require('../models/User');
const Sale = require('../models/Sale');
const ClinicalRecord = require('../models/ClinicalRecord');
const CommissionRule = require('../models/CommissionRule');
const sales = require('../controllers/saleController');
const { recetasPendientes } = require('../services/pendientesDelPaciente');
const { computeRecommendationCommissions } = require('../controllers/commissionController');

test.before(async () => { await H.startDb(); });
test.after(async () => { await H.stopDb(); });
test.beforeEach(async () => { await H.resetDb(); });

async function seed() {
  const { clinicId, userId } = await H.seedClinic();
  const patient = await Patient.create({ clinic: clinicId, firstName: 'Ana', lastName: 'Pérez', cedula: '0102030405' });
  const drA = await User.create({ name: 'Dra. Andrade', email: 'a@t.com', password: 'secreto123', clinics: [{ clinic: clinicId, role: 'doctor' }] });
  const drB = await User.create({ name: 'Dr. Bravo', email: 'b@t.com', password: 'secreto123', clinics: [{ clinic: clinicId, role: 'doctor' }] });
  const enfermera = await User.create({ name: 'Enf. Cruz', email: 'c@t.com', password: 'secreto123', clinics: [{ clinic: clinicId, role: 'enfermero' }] });
  const vitC = await H.makeProduct(clinicId, { name: 'Vitamina C', category: 'insumo', salePrice: 10, stock: 50, taxCategory: 'IVA_0', taxRate: 0 });
  const ibu = await H.makeProduct(clinicId, { name: 'Ibuprofeno', category: 'insumo', salePrice: 5, stock: 50, taxCategory: 'IVA_0', taxRate: 0 });
  const zinc = await H.makeProduct(clinicId, { name: 'Zinc', category: 'insumo', salePrice: 8, stock: 50, taxCategory: 'IVA_0', taxRate: 0 });
  const crema = await H.makeProduct(clinicId, { name: 'Crema', category: 'insumo', salePrice: 20, stock: 50, taxCategory: 'IVA_0', taxRate: 0 });
  const record = await ClinicalRecord.create({
    clinic: clinicId, patient: patient._id, createdBy: userId,
    followUps: [
      { fecha: new Date(Date.now() - 2 * 86400000), createdBy: drA._id, motivoConsulta: 'Gripe',
        recetaItems: [{ product: vitC._id, name: 'Vitamina C', quantity: 1 }, { product: ibu._id, name: 'Ibuprofeno', quantity: 2 }] },
      { fecha: new Date(Date.now() - 86400000), createdBy: drB._id, motivoConsulta: 'Defensas',
        recetaItems: [{ product: vitC._id, name: 'Vitamina C', quantity: 3 }, { product: zinc._id, name: 'Zinc', quantity: 1 }] },
    ],
  });
  const [fuA, fuB] = record.followUps;
  return { clinicId, userId, patient, drA, drB, enfermera, vitC, ibu, zinc, crema, fuA, fuB };
}

const vender = (clinicId, userId, body) => H.runController(sales.createSale, H.mockReq(clinicId, userId, {
  date: H.docDate(), clientName: 'Ana Pérez', clientCedula: '0102030405', ...body,
}, { role: 'admin' }));

/** El cobro tal como lo manda la pantalla con las dos recetas cargadas y una línea a mano. */
async function cobroDeDosRecetas(s, { trampa = false } = {}) {
  const linea = (p, quantity, fu, recommendedBy) => ({ product: String(p._id), quantity, unitPrice: p.salePrice, recetaFollowUp: fu ? String(fu._id) : undefined, recommendedBy });
  return vender(s.clinicId, s.userId, {
    patient: String(s.patient._id),
    recetaFollowUps: [String(s.fuA._id), String(s.fuB._id)],
    recommendedBy: null,
    items: [
      // `trampa`: la pantalla manda a la enfermera en una línea de receta; no debe valer.
      linea(s.vitC, 1, s.fuA, String(trampa ? s.enfermera._id : s.drA._id)),
      linea(s.ibu, 2, s.fuA, String(s.drA._id)),
      linea(s.vitC, 3, s.fuB, String(s.drB._id)),
      linea(s.zinc, 1, s.fuB, String(s.drB._id)),
      // Agregada a mano y asignada por el cajero al Dr. Bravo.
      linea(s.crema, 1, null, String(s.drB._id)),
    ],
  });
}

test('dos recetas de doctores distintos en un cobro: las dos quedan cobradas, cada línea con su doctor', async () => {
  const s = await seed();
  assert.equal((await recetasPendientes(s.patient._id)).length, 2);

  const v = await cobroDeDosRecetas(s, { trampa: true });
  assert.equal(v.statusCode, 201, JSON.stringify(v.payload));
  const venta = await Sale.findById(v.payload._id).lean();

  assert.deepEqual(venta.recetas.map((r) => String(r.followUp)), [String(s.fuA._id), String(s.fuB._id)]);
  assert.deepEqual(venta.recetas.map((r) => String(r.doctor)), [String(s.drA._id), String(s.drB._id)]);
  assert.equal(String(venta.receta.followUp), String(s.fuA._id), 'la primera sigue en `receta` para lo de antes');

  const porLinea = venta.items.map((i) => [i.productName, i.quantity, String(i.recommendedBy)]);
  assert.deepEqual(porLinea, [
    ['Vitamina C', 1, String(s.drA._id)], // la pantalla mandó a la enfermera: manda la receta
    ['Ibuprofeno', 2, String(s.drA._id)],
    ['Vitamina C', 3, String(s.drB._id)], // mismo producto, otra receta: su propia línea
    ['Zinc', 1, String(s.drB._id)],
    ['Crema', 1, String(s.drB._id)], // a mano: lo que escogió el cajero
  ]);
  assert.equal(String(venta.items[4].recetaFollowUp), 'null', 'lo agregado a mano no es de ninguna receta');
  assert.equal(String(venta.recommendedBy), String(s.drA._id), 'la venta queda con el primero');

  assert.equal((await recetasPendientes(s.patient._id)).length, 0, 'ninguna de las dos se ofrece otra vez');
  await Sale.updateOne({ _id: venta._id }, { $set: { status: 'anulada' } });
  assert.equal((await recetasPendientes(s.patient._id)).length, 2, 'anulada, vuelven las dos');
});

test('comisión por recomendación: cada doctor cobra por sus líneas', async () => {
  const s = await seed();
  await CommissionRule.create({
    clinic: s.clinicId, name: 'Recomienda 10 %', targetType: 'role', role: 'doctor',
    triggers: ['recommendation'], trigger: 'recommendation', amountType: 'percent', percent: 10,
  });
  const v = await cobroDeDosRecetas(s);
  assert.equal(v.statusCode, 201, JSON.stringify(v.payload));

  const desde = new Date(Date.now() - 86400000);
  const hasta = new Date(Date.now() + 86400000);
  const { detail } = await computeRecommendationCommissions(s.clinicId, desde, hasta);
  const porDoctor = {};
  for (const d of detail.filter((x) => x.source === 'recomendación')) porDoctor[d.userName] = +((porDoctor[d.userName] || 0) + d.amount).toFixed(2);
  // Andrade: Vit C 10 + Ibuprofeno 10 = 20 → 2. Bravo: Vit C 30 + Zinc 8 + Crema 20 = 58 → 5,80.
  assert.deepEqual(porDoctor, { 'Dra. Andrade': 2, 'Dr. Bravo': 5.8 });
});

test('una receta de un solo doctor: todo el cobro queda a su nombre; sin recetas, como siempre', async () => {
  const s = await seed();
  const v = await vender(s.clinicId, s.userId, {
    patient: String(s.patient._id), recetaFollowUps: [String(s.fuA._id)],
    items: [
      { product: String(s.vitC._id), quantity: 1, unitPrice: 10, recetaFollowUp: String(s.fuA._id), recommendedBy: String(s.drA._id) },
      { product: String(s.crema._id), quantity: 1, unitPrice: 20, recommendedBy: String(s.drA._id) },
    ],
  });
  assert.equal(v.statusCode, 201, JSON.stringify(v.payload));
  const venta = await Sale.findById(v.payload._id).lean();
  assert.equal(String(venta.recommendedBy), String(s.drA._id));
  assert.equal(venta.recommendedByNoAplica, false);
  assert.deepEqual(venta.items.map((i) => String(i.recommendedBy)), [String(s.drA._id), String(s.drA._id)]);
  assert.deepEqual((await recetasPendientes(s.patient._id)).map((r) => String(r.followUp)), [String(s.fuB._id)], 'solo queda la del otro doctor');

  // Sin recetas: «Recomendado por» uno para toda la venta, las líneas sin dato (como antes).
  const sin = await vender(s.clinicId, s.userId, {
    patient: String(s.patient._id), recommendedBy: 'NO_APLICA',
    items: [{ product: String(s.zinc._id), quantity: 1, unitPrice: 8 }],
  });
  assert.equal(sin.statusCode, 201, JSON.stringify(sin.payload));
  const vSin = await Sale.findById(sin.payload._id).lean();
  assert.equal(vSin.recommendedByNoAplica, true);
  assert.equal(vSin.items[0].recommendedBy, null);
  assert.equal(vSin.recetas, undefined);
});

test('una receta de otro paciente en una línea se rechaza', async () => {
  const s = await seed();
  const otro = await Patient.create({ clinic: s.clinicId, firstName: 'Luis', lastName: 'Mora', cedula: '0912345678' });
  const v = await vender(s.clinicId, s.userId, {
    patient: String(otro._id), clientName: 'Luis Mora', clientCedula: '0912345678',
    items: [{ product: String(s.vitC._id), quantity: 1, unitPrice: 10, recetaFollowUp: String(s.fuA._id) }],
  });
  assert.equal(v.statusCode, 400);
});
