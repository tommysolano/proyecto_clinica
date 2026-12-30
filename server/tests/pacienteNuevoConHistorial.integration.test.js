/**
 * «PACIENTE NUEVO» NO ES «PACIENTE RECIÉN TECLEADO».
 *
 * La marca `isFirstVisit` se congela en la cita y de ella cuelgan cosas que se
 * pagan: las comisiones de captación (`patientScope: 'new'`), los reportes de
 * pacientes nuevos y el badge de la agenda.
 *
 * Hasta sep-2026 la pregunta era «¿tiene citas anteriores?», y eso dejaba fuera
 * justo a los que llevaban años viniendo: los que se atendían EN PAPEL. Sus
 * fichas físicas se escanearon y su historia se subió, pero como nunca habían
 * pasado por la agenda, la primera cita que se les agendaba los estrenaba como
 * pacientes nuevos —y pagaba una captación que no existió—.
 *
 * Lo que estos tests vigilan (ver utils/firstVisit.js):
 *  1. El paciente de verdad nuevo SIGUE marcándose como nuevo.
 *  2. El que ya tiene consultas en su historia, no.
 *  3. El que vino del archivo físico (`scanImport`), tampoco, aunque su ficha
 *     todavía no se haya convertido en seguimiento.
 *  4. El que ya tiene una venta a su nombre (los que llegaron de Contífico),
 *     tampoco.
 *  5. Una cita en OTRA sucursal cuenta: nuevo se es para la clínica, no para
 *     la sede.
 *  6. Faltar o cancelar no quita lo de nuevo: lo es hasta que asiste a una cita.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const H = require('./_integrationHelpers');

const Appointment = require('../models/Appointment');
const Patient = require('../models/Patient');
const ClinicalRecord = require('../models/ClinicalRecord');
const Sale = require('../models/Sale');
const appt = require('../controllers/appointmentController');

test.before(async () => { await H.startDb(); });
test.after(async () => { await H.stopDb(); });
test.beforeEach(async () => { await H.resetDb(); });

async function seed(datosPaciente = {}) {
  const { clinicId, userId } = await H.seedClinic();
  const patient = await Patient.create({
    clinic: clinicId, firstName: 'Ana', lastName: 'Pérez', cedula: '0102030405',
    ...datosPaciente,
  });
  return { clinicId, userId, patient };
}

/**
 * Agenda una cita como mostrador y devuelve la cita guardada.
 *
 * La HORA es un parámetro porque al mismo paciente no se le puede agendar dos
 * veces en el mismo hueco (ver `utils/citaRepetida.js`), y aquí se agenda dos
 * veces seguidas para comprobar otra cosa: cuál de las dos es su primera visita.
 */
async function agendar(clinicId, userId, patientId, startTime = '10:00') {
  const manana = new Date();
  manana.setDate(manana.getDate() + 1);
  // El servicio es obligatorio desde sep-2026: los tests lo llevan por defecto.
  const svc = await require('../models/AppointmentServiceItem').create({
    clinic: clinicId, name: 'Control', slug: `control-${Date.now()}-${Math.floor(Math.random() * 1e9)}`,
  });
  const r = await H.runController(
    appt.createAppointment,
    H.mockReq(clinicId, userId, {
      patient: String(patientId),
      date: manana.toISOString().slice(0, 10),
      startTime,
      reason: 'Control',
      serviceItem: svc._id,
    }, { role: 'cajero' }),
  );
  assert.equal(r.statusCode, 201, JSON.stringify(r.payload));
  return Appointment.findById(r.payload._id || r.payload.appointment?._id).lean();
}

test('el paciente que llega por primera vez SÍ es nuevo', async () => {
  const { clinicId, userId, patient } = await seed();
  const cita = await agendar(clinicId, userId, patient._id);
  assert.equal(cita.isFirstVisit, true, 'sin ningún rastro previo, es nuevo');
});

test('el que ya tiene consultas en su historia no es nuevo', async () => {
  const { clinicId, userId, patient } = await seed();
  // La historia subida por Excel o convertida desde una ficha escaneada.
  await ClinicalRecord.create({
    clinic: clinicId, patient: patient._id, createdBy: userId,
    followUps: [{ fecha: new Date('2024-05-10'), motivoConsulta: 'Control', createdBy: userId }],
  });

  const cita = await agendar(clinicId, userId, patient._id);
  assert.equal(cita.isFirstVisit, false, 'lleva años viniendo, solo que en papel');
});

test('el que vino del archivo físico no es nuevo aunque no tenga seguimientos', async () => {
  const { clinicId, userId, patient } = await seed({
    scanImport: { importadoAt: new Date('2026-09-03') },
  });

  const cita = await agendar(clinicId, userId, patient._id);
  assert.equal(cita.isFirstVisit, false, 'su ficha estaba en el archivador');
});

test('el que ya tiene una venta a su nombre no es nuevo', async () => {
  const { clinicId, userId, patient } = await seed();
  const producto = await H.makeProduct(clinicId, { name: 'Consulta', salePrice: 20 });
  await Sale.create({
    clinic: clinicId, patient: patient._id, createdBy: userId,
    items: [{ product: producto._id, name: 'Consulta', quantity: 1, unitPrice: 20, subtotal: 20 }],
    subtotal: 20, taxAmount: 0, total: 20,
  });

  const cita = await agendar(clinicId, userId, patient._id);
  assert.equal(cita.isFirstVisit, false, 'ya compró aquí antes');
});

test('una cita en otra sucursal también cuenta: nuevo se es para la clínica', async () => {
  const { clinicId, userId, patient } = await seed();
  const otraSede = new H.mongoose.Types.ObjectId();
  await Appointment.create({
    clinic: otraSede, patient: patient._id, date: H.docDate(), startTime: '09:00',
    status: 'completada',
  });

  const cita = await agendar(clinicId, userId, patient._id);
  assert.equal(cita.isFirstVisit, false, 'ya lo atendieron en la otra sede');
});

/** Cambia el estado por la misma puerta que el mostrador: el documento y su `save`. */
const estado = async (cita, status) => {
  const doc = await Appointment.findById(cita._id);
  doc.status = status;
  await doc.save();
};
const marcas = async (...citas) => Promise.all(citas.map(async (c) => (await Appointment.findById(c._id)).isFirstVisit));

test('si faltó o canceló, la siguiente cita SIGUE siendo de paciente nuevo hasta que asista', async () => {
  const { clinicId, userId, patient } = await seed();
  const falto = await agendar(clinicId, userId, patient._id, '09:00');
  await estado(falto, 'no_asistio');
  const cancelo = await agendar(clinicId, userId, patient._id, '10:00');
  assert.equal(cancelo.isFirstVisit, true, 'faltó: no se le ha hecho nada todavía');
  await estado(cancelo, 'cancelada');

  const tercera = await agendar(clinicId, userId, patient._id, '11:00');
  const cuarta = await agendar(clinicId, userId, patient._id, '12:00');
  assert.deepEqual(await marcas(tercera, cuarta), [true, true], 'sigue sin asistir a ninguna');

  await estado(tercera, 'asistida');
  assert.deepEqual(await marcas(falto, cancelo, tercera, cuarta), [true, true, true, false], 'su primera visita fue la tercera');
  assert.equal((await agendar(clinicId, userId, patient._id, '13:00')).isFirstVisit, false, 'ya asistió');

  // Se marcó asistida por error: vuelve a ser nuevo en lo que tiene pendiente.
  await estado(tercera, 'pendiente');
  assert.deepEqual(await marcas(tercera, cuarta), [true, true]);
  // También por `findOneAndUpdate` (así lo reclama enfermería).
  await Appointment.findOneAndUpdate({ _id: cuarta._id }, { $set: { status: 'asistida' } }, { new: true });
  assert.equal((await agendar(clinicId, userId, patient._id, '14:00')).isFirstVisit, false);
});

test('el abono de una cita a la que faltó no lo vuelve recurrente; una compra anterior sí', async () => {
  const { clinicId, userId, patient } = await seed();
  const producto = await H.makeProduct(clinicId, { name: 'Consulta', salePrice: 20 });
  const vender = (extra) => Sale.create({
    clinic: clinicId, patient: patient._id, createdBy: userId,
    items: [{ product: producto._id, name: 'Consulta', quantity: 1, unitPrice: 20, subtotal: 20 }],
    subtotal: 20, taxAmount: 0, total: 20, ...extra,
  });
  const falto = await agendar(clinicId, userId, patient._id, '09:00');
  await vender({ appointment: falto._id });
  await estado(falto, 'no_asistio');
  assert.equal((await agendar(clinicId, userId, patient._id, '10:00')).isFirstVisit, true);

  const antigua = await vender();
  await Sale.collection.updateOne({ _id: antigua._id }, { $set: { createdAt: new Date('2025-03-01') } });
  assert.equal((await agendar(clinicId, userId, patient._id, '11:00')).isFirstVisit, false, 'era cliente desde 2025');
});

test('si alguien corrigió que no era nuevo, no se le vuelve a marcar', async () => {
  const { clinicId, userId, patient } = await seed();
  const falto = await agendar(clinicId, userId, patient._id, '09:00');
  await estado(falto, 'no_asistio');
  const segunda = await agendar(clinicId, userId, patient._id, '10:00');
  const r = await H.runController(
    appt.clearFirstVisit,
    H.mockReq(clinicId, userId, {}, { role: 'admin', params: { id: String(segunda._id) } }),
  );
  assert.equal(r.statusCode, 200, JSON.stringify(r.payload));
  const tercera = await agendar(clinicId, userId, patient._id, '11:00');
  await estado(tercera, 'asistida');
  assert.deepEqual(await marcas(falto, segunda, tercera), [false, false, false]);
});

test('el script pone al día las citas de antes de la regla, y solo con --commit', async () => {
  const { clinicId, userId, patient } = await seed();
  const falto = await agendar(clinicId, userId, patient._id, '09:00');
  const vino = await agendar(clinicId, userId, patient._id, '10:00');
  const luego = await agendar(clinicId, userId, patient._id, '11:00');
  // Como quedaban antes: la marca solo en la primera, a la que faltó.
  const poner = (c, datos) => Appointment.collection.updateOne({ _id: c._id }, { $set: datos });
  await poner(falto, { status: 'no_asistio', isFirstVisit: true });
  await poner(vino, { status: 'completada', isFirstVisit: false });
  await poner(luego, { status: 'pendiente', isFirstVisit: false });

  const { recalcular } = require('../scripts/recalcularPacienteNuevo');
  assert.equal((await recalcular({ log: () => {} })).ponerAtendidas, 1);
  assert.deepEqual(await marcas(falto, vino, luego), [true, false, false], 'sin --commit no toca nada');
  await recalcular({ commit: true, log: () => {} });
  assert.deepEqual(await marcas(falto, vino, luego), [true, true, false]);
  assert.equal((await recalcular({ commit: true, log: () => {} })).pacientes, 0, 'repetirlo no cambia nada');
});

test('solo administración y marketing pueden quitar una marca errónea de paciente nuevo', async () => {
  const { clinicId, userId, patient } = await seed();
  const crearCitaNueva = async (hora) => Appointment.create({
    clinic: clinicId,
    // Una persona por cita: la corrección vale para todas las del paciente.
    patient: hora === '09:00' ? patient._id : (await Patient.create({ clinic: clinicId, firstName: 'Ana', lastName: hora }))._id,
    date: H.docDate(1),
    startTime: hora,
    status: 'completada',
    createdBy: userId,
    isFirstVisit: true,
  });

  const restringida = await crearCitaNueva('09:00');
  const sinPermiso = await H.runController(
    appt.clearFirstVisit,
    H.mockReq(clinicId, userId, {}, { role: 'cajero', params: { id: String(restringida._id) } }),
  );
  assert.equal(sinPermiso.statusCode, 403);
  assert.equal((await Appointment.findById(restringida._id)).isFirstVisit, true);

  const admin = await crearCitaNueva('10:00');
  const comoAdmin = await H.runController(
    appt.clearFirstVisit,
    H.mockReq(clinicId, userId, {}, { role: 'admin', params: { id: String(admin._id) } }),
  );
  assert.equal(comoAdmin.statusCode, 200, JSON.stringify(comoAdmin.payload));
  assert.equal(comoAdmin.payload.isFirstVisit, false);

  const marketing = await crearCitaNueva('11:00');
  const comoMarketing = await H.runController(
    appt.clearFirstVisit,
    H.mockReq(clinicId, userId, {}, { role: 'marketing', params: { id: String(marketing._id) } }),
  );
  assert.equal(comoMarketing.statusCode, 200, JSON.stringify(comoMarketing.payload));
  assert.equal(comoMarketing.payload.isFirstVisit, false);

  const guardada = await Appointment.findById(marketing._id);
  assert.equal(String(guardada.firstVisitCorrectedBy), String(userId));
  assert.ok(guardada.firstVisitCorrectedAt instanceof Date, 'queda auditada la corrección');
});
