/**
 * PEDIDO DE MOSTRADOR / CAJA (nov-2026):
 *  1. Habilitado para facturar (canBill) sin punto de emisión: no abre caja ni cobra.
 *  2. Derivaciones del paciente al crear cita: salen las no agendadas; agendada, ya no.
 *  3. Recetas del paciente en el cobro: salen las no cobradas; cobrada, queda el doctor que
 *     recetó en la venta y ya no sale.
 *  4. «Recomendado por» con «No aplica» explícito.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const H = require('./_integrationHelpers');

const Patient = require('../models/Patient');
const User = require('../models/User');
const Sale = require('../models/Sale');
const Appointment = require('../models/Appointment');
const ClinicalRecord = require('../models/ClinicalRecord');
const AppointmentServiceItem = require('../models/AppointmentServiceItem');
const PuntoEmision = require('../models/PuntoEmision');
const sales = require('../controllers/saleController');
const caja = require('../controllers/cashClosingController');
const { derivacionesPendientes, recetasPendientes } = require('../services/pendientesDelPaciente');

test.before(async () => { await H.startDb(); });
test.after(async () => { await H.stopDb(); });
test.beforeEach(async () => { await H.resetDb(); });

async function seed() {
  const { clinicId, userId } = await H.seedClinic();
  const patient = await Patient.create({ clinic: clinicId, firstName: 'Ana', lastName: 'Pérez', cedula: '0102030405' });
  const doctor = await User.create({ name: 'Dr. House', email: 'house@t.com', password: 'secreto123', clinics: [{ clinic: clinicId, role: 'doctor' }] });
  const medicamento = await H.makeProduct(clinicId, { name: 'Ibuprofeno', category: 'insumo', salePrice: 5, stock: 50, taxCategory: 'IVA_0', taxRate: 0 });
  const eco = await AppointmentServiceItem.create({ clinic: clinicId, name: 'Ecografía', slug: 'ecografia', color: '#0ea5e9' });
  return { clinicId, userId, patient, doctor, medicamento, eco };
}

const vender = (clinicId, userId, body, user = {}) => {
  const req = H.mockReq(clinicId, userId, {
    date: H.docDate(), clientName: 'Ana Pérez', clientCedula: '0102030405', ...body,
  }, { role: 'admin' });
  Object.assign(req.user, user);
  return H.runController(sales.createSale, req);
};

test('habilitado para facturar sin punto: no cobra ni abre caja; con punto, sí abre', async () => {
  const { clinicId, userId, patient, medicamento } = await seed();
  const v = await vender(clinicId, userId, {
    patient: String(patient._id), items: [{ product: String(medicamento._id), quantity: 1, unitPrice: 5 }], recommendedBy: 'NO_APLICA',
  }, { canBill: true });
  assert.equal(v.statusCode, 400);
  assert.equal(v.payload.code, 'HABILITADO_SIN_PUNTO');
  assert.match(v.payload.message, /punto de emisión/i);

  const reqCaja = H.mockReq(clinicId, userId, { openingBalance: 0 }, { role: 'admin' });
  reqCaja.user.canBill = true;
  const abrir = await H.runController(caja.open, reqCaja);
  assert.equal(abrir.statusCode, 400);
  assert.equal(abrir.payload.code, 'HABILITADO_SIN_PUNTO');

  // Sin estar habilitado, se cobra como siempre (y «No aplica» queda registrado).
  const normal = await vender(clinicId, userId, {
    patient: String(patient._id), items: [{ product: String(medicamento._id), quantity: 1, unitPrice: 5 }], recommendedBy: 'NO_APLICA',
  });
  assert.equal(normal.statusCode, 201, JSON.stringify(normal.payload));
  const s = await Sale.findById(normal.payload._id).lean();
  assert.equal(s.recommendedBy, null);
  assert.equal(s.recommendedByNoAplica, true);

  // Con punto asignado, el habilitado sí abre su caja.
  await PuntoEmision.create({ clinic: clinicId, establecimiento: '001', codigo: '005', usuario: userId });
  const reqCaja2 = H.mockReq(clinicId, userId, { openingBalance: 0 }, { role: 'admin' });
  reqCaja2.user.canBill = true;
  const abrir2 = await H.runController(caja.open, reqCaja2);
  assert.equal(abrir2.statusCode, 201, JSON.stringify(abrir2.payload));
});

test('recetas del paciente: sale la no cobrada; al cobrarla queda el doctor y desaparece', async () => {
  const { clinicId, userId, patient, doctor, medicamento } = await seed();
  const record = await ClinicalRecord.create({
    clinic: clinicId, patient: patient._id, createdBy: userId,
    followUps: [{
      fecha: new Date(), createdBy: doctor._id, motivoConsulta: 'Dolor',
      recetaItems: [
        { product: medicamento._id, name: 'Ibuprofeno', quantity: 2 },
        { name: 'Suero vitaminado', isSerum: true, quantity: 1 },
      ],
    }],
  });
  const fu = record.followUps[0];
  let pend = await recetasPendientes(patient._id);
  assert.equal(pend.length, 1);
  assert.equal(pend[0].doctorName, 'Dr. House');
  assert.deepEqual(pend[0].items.map((i) => i.name), ['Ibuprofeno'], 'solo productos, no sueros');

  // Receta de otro paciente: no se acepta.
  const otro = await Patient.create({ clinic: clinicId, firstName: 'Luis', lastName: 'Mora', cedula: '0912345678' });
  const ajena = await vender(clinicId, userId, {
    patient: String(otro._id), clientName: 'Luis Mora', clientCedula: '0912345678',
    items: [{ product: String(medicamento._id), quantity: 2, unitPrice: 5 }], recetaFollowUp: String(fu._id),
  });
  assert.equal(ajena.statusCode, 400);

  const v = await vender(clinicId, userId, {
    patient: String(patient._id), items: [{ product: String(medicamento._id), quantity: 2, unitPrice: 5 }],
    recetaFollowUp: String(fu._id), recommendedBy: String(doctor._id),
  });
  assert.equal(v.statusCode, 201, JSON.stringify(v.payload));
  const venta = await Sale.findById(v.payload._id).lean();
  assert.equal(String(venta.receta.followUp), String(fu._id));
  assert.equal(String(venta.receta.doctor), String(doctor._id), 'queda el doctor que recetó');
  pend = await recetasPendientes(patient._id);
  assert.equal(pend.length, 0, 'cobrada, ya no se ofrece');

  // Anulada la venta, la receta vuelve a estar pendiente.
  await Sale.updateOne({ _id: venta._id }, { $set: { status: 'anulada' } });
  assert.equal((await recetasPendientes(patient._id)).length, 1);
});

test('derivaciones del paciente: sale la no agendada; agendada (enlazada o nueva), ya no', async () => {
  const { clinicId, userId, patient, doctor, eco } = await seed();
  const record = await ClinicalRecord.create({
    clinic: clinicId, patient: patient._id, createdBy: userId,
    followUps: [{
      fecha: new Date(Date.now() - 20 * 86400000), createdBy: doctor._id, motivoConsulta: 'Control',
      recetaItems: [{ name: 'Ecografía', isService: true, serviceItem: eco._id, instructions: 'Abdominal' }],
    }],
  });
  const fu = record.followUps[0];
  const origen = await Appointment.create({
    clinic: clinicId, patient: patient._id, date: new Date(Date.now() - 20 * 86400000), startTime: '10:00',
    status: 'completada', doctor: doctor._id, turns: [{ kind: 'doctor', user: doctor._id, followUp: fu._id }],
  });

  let pend = await derivacionesPendientes(patient._id);
  assert.equal(pend.length, 1);
  assert.equal(String(pend[0].derivationOf), String(origen._id));
  assert.equal(String(pend[0].serviceItem), String(eco._id));
  assert.equal(pend[0].doctorName, 'Dr. House');

  // Se agenda enlazada (lo que hace el selector al crear la cita): ya no sale.
  const nueva = await Appointment.create({
    clinic: clinicId, patient: patient._id, date: H.docDate(), startTime: '11:00', status: 'pendiente',
    serviceItem: eco._id, derivationSource: origen._id,
  });
  pend = await derivacionesPendientes(patient._id);
  assert.equal(pend.length, 0);

  // Cancelada esa cita, la derivación vuelve.
  await Appointment.updateOne({ _id: nueva._id }, { $set: { status: 'cancelada' } });
  assert.equal((await derivacionesPendientes(patient._id)).length, 1);
});
