/**
 * EL SUERO SE ESCRIBE SOLO AL AGENDAR.
 *
 * Enfermería no lee la cita: lee la ficha. Lo que puede dar por aplicado —y lo
 * que descuenta la ampolla del inventario— es una línea de receta con `isSerum`,
 * y hasta ahora esa línea la tenía que teclear alguien, paciente por paciente.
 * Con «Detox Plus», que es siempre la misma bolsa, eso era copiar y pegar
 * veintitrés veces al mes; el día que se olvida, la aplicación no queda
 * registrada y la ampolla sigue contando en la percha.
 *
 * Dos puertas, la misma salida:
 *  1. el SERVICIO trae su suero de serie (`AppointmentServiceItem.autoSerum`);
 *  2. quien agenda lo indica a mano al mandar la cita a un enfermero.
 *
 * Y de paso se vigila lo otro que trajo el mismo cambio: que se pueda ELEGIR
 * QUIÉN ATIENDE ya al agendar, sin que eso dé la cita por atendida.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const H = require('./_integrationHelpers');

const Appointment = require('../models/Appointment');
const AppointmentServiceItem = require('../models/AppointmentServiceItem');
const Clinic = require('../models/Clinic');
const ClinicalRecord = require('../models/ClinicalRecord');
const Patient = require('../models/Patient');
const User = require('../models/User');
const appt = require('../controllers/appointmentController');
const serviceItems = require('../controllers/appointmentServiceItemController');

test.before(async () => { await H.startDb(); });
test.after(async () => { await H.stopDb(); });
test.beforeEach(async () => { await H.resetDb(); });

const ok = (r) => { assert.ok(r.statusCode < 400, JSON.stringify(r.payload)); return r.payload; };

// El código real de la ampolla del catálogo de sueroterapia. Se usa el de
// verdad a propósito: lo que importa es que la plantilla se guarde CON código,
// porque sin él la ampolla no se encuentra en el inventario al aplicarla.
const DETOX = { code: 'NOVDE01', name: 'SUEROTERAPIA DETOX PLUS' };

test('crear una cita no hereda la bodega del creador; solo asignar enfermería fija la bodega de caja', async () => {
  const { clinicId, userId, patient, enfermera } = await seed();
  const warehouse = await H.defaultWarehouse(clinicId);
  const point = await require('../models/PuntoEmision').create({ clinic: clinicId, usuario: userId,
    establecimiento: '001', codigo: '001', bodega: warehouse._id });
  const ordinary = ok(await agendar(clinicId, userId, { patient: patient._id, date: manana(), startTime: '11:00',
    applicationWarehouse: warehouse._id, applicationPoint: point._id }));
  const saved = await Appointment.findById(ordinary._id);
  assert.equal(saved.applicationWarehouse, null);
  assert.equal(saved.applicationPoint, null);
  assert.equal(saved.applicationWarehouseAssignedBy, null);
  const assignedAtCreation = ok(await agendar(clinicId, userId, { patient: patient._id, date: manana(), startTime: '12:00',
    steps: [{ kind: 'enfermeria', user: enfermera._id, nurseInstructions: 'Control de signos' }] }));
  const assigned = await Appointment.findById(assignedAtCreation._id);
  assert.equal(String(assigned.applicationWarehouse), String(warehouse._id));
  assert.equal(String(assigned.applicationWarehouseAssignedBy), String(userId));
});

async function seed() {
  const { clinicId, userId } = await H.seedClinic();
  await Clinic.create({ _id: clinicId, name: 'Central' });
  const patient = await Patient.create({
    clinic: clinicId, firstName: 'Ana', lastName: 'Pérez', cedula: '0102030405',
  });
  const crear = (name, role) =>
    User.create({
      name, email: `${name.toLowerCase()}@t.com`, password: 'secreto123',
      clinics: [{ clinic: clinicId, role }],
    });
  const doctora = await crear('Doc', 'doctor');
  const enfermera = await crear('Enf', 'enfermero');
  return { clinicId, userId, patient, doctora, enfermera };
}

/** Mañana, para no chocar con «no se agenda en una hora que ya pasó». */
const manana = () => {
  const d = new Date();
  d.setDate(d.getDate() + 1);
  return d.toISOString().slice(0, 10);
};

const agendar = async (clinicId, userId, body, role = 'cajero') => {
  // El servicio es obligatorio desde sep-2026: los tests que no lo mandan
  // llevan uno por defecto (los que prueban otra cosa lo pisan en el body).
  if (body.serviceItem === undefined) {
    const svc = await AppointmentServiceItem.create({
      clinic: clinicId, name: 'Consulta', slug: `consulta-${Date.now()}-${Math.floor(Math.random() * 1e9)}`,
    });
    body.serviceItem = svc._id;
  }
  return H.runController(appt.createAppointment, H.mockReq(clinicId, userId, body, { role }));
};

const sueroDeLaFicha = async (patientId) => {
  const rec = await ClinicalRecord.findOne({ patient: patientId }).lean();
  const items = (rec?.followUps || []).flatMap((f) => (f.recetaItems || []).filter((i) => i.isSerum));
  return { rec, items };
};

test('T1) el servicio con suero de serie lo escribe solo en los seguimientos', async () => {
  const { clinicId, userId, patient } = await seed();
  const servicio = await AppointmentServiceItem.create({
    clinic: clinicId, name: 'Detox Plus', slug: 'detox plus',
    autoSerum: {
      enabled: true,
      base: { name: 'Cloruro', volumeMl: 250 },
      components: [{ ...DETOX, grupo: 'ampolla', quantity: 1 }],
    },
  });

  const cita = ok(await agendar(clinicId, userId, {
    patient: patient._id, date: manana(), startTime: '10:00', serviceItem: servicio._id,
  }));

  const { items } = await sueroDeLaFicha(patient._id);
  assert.equal(items.length, 1, 'una línea de suero, no más');
  assert.equal(items[0].name, 'Detox Plus', 'la línea se llama como el servicio');
  assert.equal(items[0].serumBase.volumeMl, 250);
  assert.deepEqual(
    items[0].serumComponents.map((c) => [c.code, c.name, c.quantity]),
    [[DETOX.code, DETOX.name, 1]],
    'la ampolla se guarda CON su código: sin él no se descuenta del inventario'
  );
  assert.deepEqual(cita.autoSerum?.items, ['Detox Plus'], 'la pantalla se entera de que ya está escrito');
});

test('T2) sin la marca activa, el servicio NO escribe nada', async () => {
  const { clinicId, userId, patient } = await seed();
  const servicio = await AppointmentServiceItem.create({
    clinic: clinicId, name: 'Consulta', slug: 'consulta',
    autoSerum: {
      enabled: false,
      base: { name: 'Cloruro', volumeMl: 250 },
      components: [{ ...DETOX, grupo: 'ampolla', quantity: 1 }],
    },
  });

  ok(await agendar(clinicId, userId, {
    patient: patient._id, date: manana(), startTime: '10:00', serviceItem: servicio._id,
  }));

  const { rec } = await sueroDeLaFicha(patient._id);
  assert.equal(rec, null, 'ni siquiera se abre la ficha por una cita normal');
});

test('T3) el suero escogido al mandar la cita a un enfermero', async () => {
  const { clinicId, userId, patient, enfermera } = await seed();

  ok(await agendar(clinicId, userId, {
    patient: patient._id, date: manana(), startTime: '11:00',
    steps: [{
      kind: 'enfermeria', user: enfermera._id,
      serum: { base: { volumeMl: 500 }, components: [{ name: 'APIMEL 2ML AMP', quantity: 2 }] },
    }],
  }));

  const { items } = await sueroDeLaFicha(patient._id);
  assert.equal(items.length, 1);
  assert.equal(items[0].serumBase.volumeMl, 500);
  assert.equal(items[0].serumComponents[0].quantity, 2);
  assert.ok(
    items[0].serumComponents[0].code,
    'escrito por su NOMBRE, se resuelve contra el catálogo y recupera el código'
  );
});

test('T4) el suero queda en el TURNO, y volver a guardar no lo escribe otra vez', async () => {
  const { clinicId, userId, patient, enfermera } = await seed();

  const cita = ok(await agendar(clinicId, userId, {
    patient: patient._id, date: manana(), startTime: '12:00',
    steps: [{
      kind: 'enfermeria', user: enfermera._id,
      serum: { base: { volumeMl: 250 }, components: [{ ...DETOX, quantity: 1 }] },
    }],
  }));

  const guardada = await Appointment.findById(cita._id).lean();
  const turno = guardada.turns[0];
  assert.equal(turno.serum.components[0].code, DETOX.code, 'el turno recuerda qué se indicó');
  assert.ok(turno.serumFollowUp, 'y dónde quedó escrito');
  assert.equal((await sueroDeLaFicha(patient._id)).items.length, 1);

  // La pantalla devuelve la marca: reordenar la cola o añadir un doctor no puede
  // añadir una segunda bolsa a la ficha.
  const asignar = (steps) =>
    H.runController(
      appt.assignDoctor,
      H.mockReq(clinicId, userId, { steps }, { role: 'cajero', params: { id: String(cita._id) } })
    );
  ok(await asignar([{
    kind: 'enfermeria', user: String(enfermera._id),
    serum: { base: { volumeMl: 250 }, components: [{ ...DETOX, quantity: 1 }] },
    serumFollowUp: String(turno.serumFollowUp),
  }]));
  assert.equal((await sueroDeLaFicha(patient._id)).items.length, 1, 'sigue habiendo una sola');
});

test('T5) elegir quién atiende al agendar deja el turno puesto, NO la cita atendida', async () => {
  const { clinicId, userId, patient, doctora } = await seed();

  const cita = ok(await agendar(clinicId, userId, {
    patient: patient._id, date: manana(), startTime: '09:00',
    steps: [{ kind: 'doctor', user: doctora._id }],
  }));

  const guardada = await Appointment.findById(cita._id).lean();
  assert.equal(guardada.turns.length, 1);
  assert.equal(String(guardada.turns[0].user), String(doctora._id));
  assert.equal(guardada.currentTurnKind, 'doctor');
  assert.equal(String(guardada.currentTurnUser), String(doctora._id));
  assert.equal(String(guardada.doctor), String(doctora._id), 'el espejo se sincroniza solo');
  assert.equal(guardada.status, 'pendiente', 'elegida NO es atendida: el paciente aún no ha venido');
});

test('T6) no se puede dejar elegido a personal de otra sucursal', async () => {
  const { clinicId, userId, patient } = await seed();
  const otra = await Clinic.create({ name: 'Extensión' });
  const ajeno = await User.create({
    name: 'Ajeno', email: 'ajeno@t.com', password: 'secreto123',
    clinics: [{ clinic: otra._id, role: 'doctor' }],
  });

  const r = await agendar(clinicId, userId, {
    patient: patient._id, date: manana(), startTime: '08:00',
    steps: [{ kind: 'doctor', user: ajeno._id }],
  });
  assert.equal(r.statusCode, 400);
  assert.match(r.payload.message, /no atiende en la sucursal/i);
  assert.equal(await Appointment.countDocuments({}), 0, 'y la cita no llega a crearse');
});

test('T7) los turnos no entran a pelo por el cuerpo de la petición', async () => {
  const { clinicId, userId, patient, doctora } = await seed();

  const cita = ok(await agendar(clinicId, userId, {
    patient: patient._id, date: manana(), startTime: '15:00',
    // Un cliente malicioso (o viejo) mandando la cola ya montada: se ignora, y
    // con ella el espejo `doctor` y `currentTurn*` que la acompañarían.
    turns: [{ kind: 'doctor', user: doctora._id, status: 'completado', order: 0 }],
    currentTurnKind: 'doctor',
  }));

  const guardada = await Appointment.findById(cita._id).lean();
  assert.equal((guardada.turns || []).length, 0);
  assert.equal(guardada.currentTurnKind ?? null, null);
});

test('T8) cambiar el servicio a uno con suero también lo escribe (y solo una vez)', async () => {
  const { clinicId, userId, patient } = await seed();
  const servicio = await AppointmentServiceItem.create({
    clinic: clinicId, name: 'Detox Plus', slug: 'detox plus',
    autoSerum: {
      enabled: true,
      base: { name: 'Cloruro', volumeMl: 250 },
      components: [{ ...DETOX, grupo: 'ampolla', quantity: 1 }],
    },
  });

  // Mostrador agenda sin servicio («viene mañana, ya veremos a qué»)…
  const cita = ok(await agendar(clinicId, userId, {
    patient: patient._id, date: manana(), startTime: '16:00',
  }));
  assert.equal((await sueroDeLaFicha(patient._id)).items.length, 0);

  const editar = (body) =>
    H.runController(
      appt.updateAppointment,
      H.mockReq(clinicId, userId, body, { role: 'cajero', params: { id: String(cita._id) } })
    );

  // …y lo corrige después.
  ok(await editar({ serviceItem: String(servicio._id) }));
  assert.equal((await sueroDeLaFicha(patient._id)).items.length, 1);

  // Reeditar otra cosa NO añade una segunda bolsa.
  ok(await editar({ serviceItem: String(servicio._id), startTime: '17:00' }));
  assert.equal((await sueroDeLaFicha(patient._id)).items.length, 1, 'sigue habiendo una sola');
});

test('T10) ASIGNAR ATENCIÓN: el suero escogido ahí se escribe en los seguimientos', async () => {
  const { clinicId, userId, patient, enfermera } = await seed();
  const cita = ok(await agendar(clinicId, userId, {
    patient: patient._id, date: manana(), startTime: '11:10',
  }));

  const r = ok(await H.runController(
    appt.assignDoctor,
    H.mockReq(
      clinicId, userId,
      {
        steps: [{
          kind: 'enfermeria', user: null, serviceName: 'Sueroterapia',
          serum: { base: { volumeMl: 250 }, components: [{ ...DETOX, quantity: 1 }] },
        }],
      },
      { role: 'cajero', params: { id: String(cita._id) } }
    )
  ));

  const { items } = await sueroDeLaFicha(patient._id);
  assert.equal(items.length, 1);
  assert.equal(items[0].name, 'Sueroterapia', 'la línea se llama como el paso');
  assert.equal(items[0].serumComponents[0].code, DETOX.code);
  assert.deepEqual(r.autoSerum?.items, ['Sueroterapia'], 'y la pantalla lo dice');
  assert.ok(String(enfermera._id), 'el turno abierto vale igual: el suero no es de nadie en concreto');
});

test('T11) el suero escrito así es ADMINISTRABLE, igual que uno recetado por el doctor', async () => {
  const { clinicId, userId, patient, enfermera } = await seed();
  // La ampolla existe en el inventario; aplicar ya NO la descuenta (sale al cobrar).
  const ampolla = await H.makeProduct(clinicId, { code: DETOX.code, name: DETOX.name, stock: 10 });

  const cita = ok(await agendar(clinicId, userId, {
    patient: patient._id, date: manana(), startTime: '11:20',
  }));
  ok(await H.runController(
    appt.assignDoctor,
    H.mockReq(
      clinicId, userId,
      { steps: [{ kind: 'enfermeria', user: String(enfermera._id), serviceName: 'Detox',
        serum: { base: { volumeMl: 250 }, components: [{ ...DETOX, quantity: 1 }] } }] },
      { role: 'cajero', params: { id: String(cita._id) } }
    )
  ));

  const rec = await ClinicalRecord.findOne({ patient: patient._id }).lean();
  const fu = rec.followUps[0];
  const item = fu.recetaItems[0];
  assert.ok(item._id, 'la línea tiene su propio _id: sin él no hay a qué apuntar el «Administrar»');

  // Y el enfermero la aplica por la MISMA ruta que un suero recetado.
  const records = require('../controllers/clinicalRecordController');
  ok(await H.runController(
    records.administerSerum,
    H.mockReq(clinicId, enfermera._id, { baseVolumeMl: 250 }, {
      role: 'enfermero',
      params: { patientId: String(patient._id), followUpId: String(fu._id), itemId: String(item._id) },
    })
  ));

  const despues = await ClinicalRecord.findOne({ patient: patient._id }).lean();
  const aplicaciones = despues.followUps[0].recetaItems[0].administrations;
  assert.equal(aplicaciones.length, 1, 'queda registrado que se aplicó');
  assert.equal(String(aplicaciones[0].by), String(enfermera._id));
  const Product = require('../models/Product');
  assert.equal((await Product.findById(ampolla._id)).stock, 10, 'aplicar no mueve el inventario: lo mueve el cobro');
});

test('T12) una cita YA agendada con servicio que trae suero lo recibe al asignar', async () => {
  const { clinicId, userId, patient } = await seed();
  // Se agenda ANTES de que el servicio tenga suero (o sea una cita vieja).
  const servicio = await AppointmentServiceItem.create({
    clinic: clinicId, name: 'Detox Plus', slug: 'detox plus',
  });
  const cita = ok(await agendar(clinicId, userId, {
    patient: patient._id, date: manana(), startTime: '13:00', serviceItem: servicio._id,
  }));
  assert.equal((await sueroDeLaFicha(patient._id)).items.length, 0);

  // Se configura el suero del servicio…
  await AppointmentServiceItem.updateOne({ _id: servicio._id }, {
    $set: {
      autoSerum: {
        enabled: true, base: { name: 'Cloruro', volumeMl: null },
        components: [{ ...DETOX, grupo: 'ampolla', quantity: 1 }],
      },
    },
  });

  const asignar = () =>
    H.runController(
      appt.assignDoctor,
      H.mockReq(clinicId, userId, { steps: [{ kind: 'enfermeria', user: null }] },
        { role: 'cajero', params: { id: String(cita._id) } })
    );

  ok(await asignar());
  assert.equal((await sueroDeLaFicha(patient._id)).items.length, 1, 'se recupera al asignar');
  ok(await asignar());
  assert.equal((await sueroDeLaFicha(patient._id)).items.length, 1, 'y no se repite');
});

/**
 * EL CASO REAL: mostrador agenda «ya veremos a qué», le pone el servicio después
 * y luego abre «Asignar atención» para poner a los dos enfermeros. Eran las TRES
 * puertas del suero seguidas, y la de en medio —corregir el servicio— escribía
 * la receta sin dejar la marca `autoSerumFollowUp`: la tercera no la encontraba
 * y volvía a escribir la MISMA bolsa. En la ficha aparecían dos, y eso se lee
 * como que al paciente le recetaron dos sueros.
 */
test('T15) corregir el servicio y DESPUÉS asignar la atención no escribe el suero dos veces', async () => {
  const { clinicId, userId, patient, enfermera } = await seed();
  const servicio = await AppointmentServiceItem.create({
    clinic: clinicId, name: 'Detox Plus', slug: 'detox plus',
    autoSerum: {
      enabled: true,
      base: { name: 'Cloruro', volumeMl: 250 },
      components: [{ ...DETOX, grupo: 'ampolla', quantity: 1 }],
    },
  });

  // 1) Se agenda sin servicio.
  const cita = ok(await agendar(clinicId, userId, {
    patient: patient._id, date: manana(), startTime: '09:30',
  }));
  assert.equal((await sueroDeLaFicha(patient._id)).items.length, 0);

  // 2) Mostrador le pone el servicio: aquí se escribe la bolsa.
  ok(await H.runController(
    appt.updateAppointment,
    H.mockReq(clinicId, userId, { serviceItem: String(servicio._id) },
      { role: 'cajero', params: { id: String(cita._id) } })
  ));
  assert.equal((await sueroDeLaFicha(patient._id)).items.length, 1);
  assert.ok(
    (await Appointment.findById(cita._id)).autoSerumFollowUp,
    'y queda anotado dónde, que es lo que impide que la siguiente puerta la repita'
  );

  // 3) Y ahora se asigna la atención con DOS enfermeros, como hizo el cajero.
  ok(await H.runController(
    appt.assignDoctor,
    H.mockReq(clinicId, userId, {
      steps: [
        { kind: 'enfermeria', user: String(enfermera._id) },
        { kind: 'enfermeria', user: null },
      ],
    }, { role: 'cajero', params: { id: String(cita._id) } })
  ));
  assert.equal(
    (await sueroDeLaFicha(patient._id)).items.length,
    1,
    'sigue habiendo UNA sola bolsa: dos serían dos sueros recetados que nadie mandó'
  );
});

/**
 * La marca sabe DE QUÉ SERVICIO salió la bolsa, y por eso distingue las dos
 * cosas que antes se confundían: volver a poner el mismo servicio (no se escribe
 * nada) y cambiarlo por otro (hay que escribir SU bolsa).
 */
test('T16) quitar el servicio y volver a ponerlo NO escribe una segunda bolsa', async () => {
  const { clinicId, userId, patient } = await seed();
  const conSuero = (name) => AppointmentServiceItem.create({
    clinic: clinicId, name, slug: name.toLowerCase(),
    autoSerum: {
      enabled: true,
      base: { name: 'Cloruro', volumeMl: 250 },
      components: [{ ...DETOX, grupo: 'ampolla', quantity: 1 }],
    },
  });
  const detox = await conSuero('Detox Plus');

  const cita = ok(await agendar(clinicId, userId, {
    patient: patient._id, date: manana(), startTime: '08:00', serviceItem: detox._id,
  }));
  assert.equal((await sueroDeLaFicha(patient._id)).items.length, 1);

  const editar = (body) =>
    H.runController(
      appt.updateAppointment,
      H.mockReq(clinicId, userId, body, { role: 'cajero', params: { id: String(cita._id) } })
    );

  // Mostrador se equivoca y lo quiere quitar… YA NO SE PUEDE (sep-2026): el
  // servicio es obligatorio y la edición lo rechaza.
  const r = await editar({ serviceItem: null });
  assert.equal(r.statusCode, 400, JSON.stringify(r.payload));
  assert.equal((await sueroDeLaFicha(patient._id)).items.length, 1);

  // …y lo vuelve a poner. Es el MISMO servicio: la bolsa ya está escrita.
  ok(await editar({ serviceItem: String(detox._id) }));
  assert.equal(
    (await sueroDeLaFicha(patient._id)).items.length,
    1,
    'sigue habiendo una: volver a poner el mismo servicio no es una indicación nueva'
  );

  // Pero cambiarlo a OTRO servicio con su propio suero sí escribe el suyo.
  const hepato = await conSuero('Hepatoprotector');
  ok(await editar({ serviceItem: String(hepato._id) }));
  const { items } = await sueroDeLaFicha(patient._id);
  assert.equal(items.length, 2, 'otro servicio es otra indicación');
  assert.deepEqual(items.map((i) => i.name).sort(), ['Detox Plus', 'Hepatoprotector']);
});

/**
 * EL CASO DE ANDRÉS RAMOS (7-sep-2026), tal como estaba en su ficha:
 *
 *   «Suero indicado al agendar (Detox Plus)»       → Detox Plus [DETOX PLUS ×1]
 *   «Suero indicado al asignar la atención»        → Detox Plus [BERBERIS ×1]
 *
 * Dos recetas con el MISMO nombre y ampollas distintas, porque el servicio ya
 * escribía su bolsa y mostrador escogió ampollas encima al repartir la atención.
 * No era la misma bolsa duplicada: era una bolsa partida en dos recetas. Ahora
 * lo que se escoge en el paso se SUMA a la del servicio.
 */
const BERBERIS = { code: 'BERB01', name: 'BERBERIS 2ML AMP', grupo: 'ampolla', quantity: 1 };

test('T17) las ampollas escogidas al asignar se SUMAN a la bolsa del servicio, no abren otra receta', async () => {
  const { clinicId, userId, patient, enfermera } = await seed();
  const detox = await AppointmentServiceItem.create({
    clinic: clinicId, name: 'Detox Plus', slug: 'detox plus',
    autoSerum: {
      enabled: true,
      base: { name: 'Cloruro', volumeMl: 250 },
      components: [{ ...DETOX, grupo: 'ampolla', quantity: 1 }],
    },
  });

  const cita = ok(await agendar(clinicId, userId, {
    patient: patient._id, date: manana(), startTime: '09:00', serviceItem: detox._id,
  }));
  const { items: alAgendar } = await sueroDeLaFicha(patient._id);
  assert.equal(alAgendar.length, 1, 'el servicio escribe la suya al agendar');

  // Mostrador reparte la atención entre DOS enfermeros y, en el primer paso,
  // añade una ampolla a la bolsa del servicio (la pantalla manda la marca).
  ok(await H.runController(
    appt.assignDoctor,
    H.mockReq(clinicId, userId, {
      steps: [
        {
          kind: 'enfermeria',
          user: String(enfermera._id),
          serum: {
            base: { name: 'Cloruro', volumeMl: 250 },
            components: [{ ...DETOX, grupo: 'ampolla', quantity: 1 }, { ...BERBERIS }],
          },
          serumMergeIntoService: true,
        },
        { kind: 'enfermeria', user: null },
      ],
    }, { role: 'cajero', params: { id: String(cita._id) } })
  ));

  const { items } = await sueroDeLaFicha(patient._id);
  assert.equal(items.length, 1, 'UNA sola receta: dos parecían dos sueros recetados');
  assert.deepEqual(
    items[0].serumComponents.map((c) => c.name).sort(),
    ['BERBERIS 2ML AMP', 'SUEROTERAPIA DETOX PLUS'],
    'y lleva las ampollas del servicio MÁS la que añadió mostrador'
  );

  // El turno apunta a esa misma receta: volver a guardar no la toca.
  const guardada = await Appointment.findById(cita._id).lean();
  const turno = guardada.turns.find((t) => t.kind === 'enfermeria' && t.serumFollowUp);
  assert.equal(String(turno.serumFollowUp), String(guardada.autoSerumFollowUp));
});

test('T18) un paso que arma su bolsa DESDE CERO sigue teniendo su receta aparte', async () => {
  const { clinicId, userId, patient, enfermera } = await seed();
  const detox = await AppointmentServiceItem.create({
    clinic: clinicId, name: 'Detox Plus', slug: 'detox plus',
    autoSerum: {
      enabled: true,
      base: { name: 'Cloruro', volumeMl: 250 },
      components: [{ ...DETOX, grupo: 'ampolla', quantity: 1 }],
    },
  });
  const cita = ok(await agendar(clinicId, userId, {
    patient: patient._id, date: manana(), startTime: '09:00', serviceItem: detox._id,
  }));

  // Sin la marca: es una segunda aplicación de verdad, no la misma bolsa.
  ok(await H.runController(
    appt.assignDoctor,
    H.mockReq(clinicId, userId, {
      steps: [{
        kind: 'enfermeria',
        user: String(enfermera._id),
        serviceName: 'Hidratación',
        serum: { base: { name: 'Cloruro', volumeMl: 500 }, components: [{ ...BERBERIS }] },
      }],
    }, { role: 'cajero', params: { id: String(cita._id) } })
  ));

  const { items } = await sueroDeLaFicha(patient._id);
  assert.equal(items.length, 2, 'dos bolsas distintas son dos indicaciones');
  assert.deepEqual(items.map((i) => i.name).sort(), ['Detox Plus', 'Hidratación']);
});

test('T19) si la bolsa del servicio YA se aplicó, lo añadido se escribe aparte (no se reescribe la historia)', async () => {
  const { clinicId, userId, patient, enfermera } = await seed();
  const detox = await AppointmentServiceItem.create({
    clinic: clinicId, name: 'Detox Plus', slug: 'detox plus',
    autoSerum: {
      enabled: true,
      base: { name: 'Cloruro', volumeMl: 250 },
      components: [{ ...DETOX, grupo: 'ampolla', quantity: 1 }],
    },
  });
  const cita = ok(await agendar(clinicId, userId, {
    patient: patient._id, date: manana(), startTime: '09:00', serviceItem: detox._id,
  }));

  // Enfermería ya la puso: eso movió inventario y es lo que de verdad pasó.
  const rec = await ClinicalRecord.findOne({ patient: patient._id });
  rec.followUps.id((await Appointment.findById(cita._id)).autoSerumFollowUp)
    .recetaItems[0].administrations.push({ at: new Date(), byName: 'Enf', baseVolumeMl: 250 });
  await rec.save();

  ok(await H.runController(
    appt.assignDoctor,
    H.mockReq(clinicId, userId, {
      steps: [{
        kind: 'enfermeria',
        user: String(enfermera._id),
        serum: {
          base: { name: 'Cloruro', volumeMl: 250 },
          components: [{ ...DETOX, grupo: 'ampolla', quantity: 1 }, { ...BERBERIS }],
        },
        serumMergeIntoService: true,
      }],
    }, { role: 'cajero', params: { id: String(cita._id) } })
  ));

  const { items } = await sueroDeLaFicha(patient._id);
  assert.equal(items.length, 2, 'lo escogido no se pierde: se escribe aparte');
  const aplicada = items.find((i) => (i.administrations || []).length);
  assert.deepEqual(
    aplicada.serumComponents.map((c) => c.name),
    ['SUEROTERAPIA DETOX PLUS'],
    'y la que ya se aplicó queda EXACTAMENTE como estaba'
  );
});

test('T9) el suero de serie se configura desde el catálogo, y sin ampollas se apaga', async () => {
  const { clinicId, userId } = await seed();
  const servicio = await AppointmentServiceItem.create({
    clinic: clinicId, name: 'Detox Plus', slug: 'detox plus',
  });

  const guardar = (autoSerum) =>
    H.runController(
      serviceItems.update,
      H.mockReq(clinicId, userId, { autoSerum }, { role: 'admin', params: { id: String(servicio._id) } })
    );

  // Se escribe la ampolla por su nombre: tiene que salir con su código.
  const conSuero = ok(await guardar({
    enabled: true,
    base: { name: 'Cloruro', volumeMl: 250 },
    components: [{ name: DETOX.name, quantity: 1 }],
  }));
  assert.equal(conSuero.autoSerum.enabled, true);
  assert.equal(conSuero.autoSerum.components[0].code, DETOX.code);

  // Vaciarlo lo apaga: un suero sin nada dentro llenaría la ficha de líneas en
  // blanco cada vez que se agenda el servicio.
  const vacio = ok(await guardar({ enabled: true, base: { volumeMl: 250 }, components: [] }));
  assert.equal(vacio.autoSerum.enabled, false);
});

/**
 * T13) EL SERVICIO SE CORRIGE AL RECIBIR AL PACIENTE.
 *
 * Reclamo real (7-sep-2026): al asignar al doctor o al enfermero no había forma
 * de tocar el servicio de la cita — había que salir, abrir el detalle y entrar
 * por «Cambiar servicio y valor»— y media agenda se cierra por teléfono con un
 * «viene mañana, ya veremos a qué». Ahora se cambia en el mismo modal, y si el
 * servicio nuevo trae suero de serie, se escribe en la ficha ahí mismo.
 */
test('T13) al asignar la atención se puede corregir el servicio (y su suero se escribe)', async () => {
  const { clinicId, userId, patient, enfermera } = await seed();
  const detox = await AppointmentServiceItem.create({
    clinic: clinicId, name: 'Detox Plus', slug: 'detox plus',
    autoSerum: {
      enabled: true,
      base: { name: 'Cloruro', volumeMl: 250 },
      components: [{ ...DETOX, grupo: 'ampolla', quantity: 1 }],
    },
  });

  // Se agenda SIN servicio («ya veremos a qué viene»).
  const cita = ok(await agendar(clinicId, userId, {
    patient: patient._id, date: manana(), startTime: '10:00',
  }));
  assert.equal(await ClinicalRecord.countDocuments({}), 0, 'todavía no hay nada escrito');

  // Y al recibirlo se dice a qué venía, en el mismo gesto de repartir la atención.
  const r = await H.runController(
    appt.assignDoctor,
    H.mockReq(clinicId, userId, {
      steps: [{ kind: 'enfermeria', user: String(enfermera._id) }],
      serviceItem: String(detox._id),
    }, { role: 'cajero', params: { id: String(cita._id) } }),
  );
  ok(r);

  const guardada = await Appointment.findById(cita._id).lean();
  assert.equal(String(guardada.serviceItem), String(detox._id));
  assert.equal(guardada.serviceName, 'Detox Plus', 'el snapshot se cambia con él');

  const { items } = await sueroDeLaFicha(patient._id);
  assert.equal(items.length, 1, 'el suero del servicio queda escrito en la ficha');
  assert.equal(items[0].name, 'Detox Plus');
});

test('T14) asignar sin mandar el servicio NO se lo borra a la cita', async () => {
  const { clinicId, userId, patient, doctora } = await seed();
  const consulta = await AppointmentServiceItem.create({
    clinic: clinicId, name: 'Consulta general', slug: 'consulta general',
  });
  const cita = ok(await agendar(clinicId, userId, {
    patient: patient._id, date: manana(), startTime: '09:00', serviceItem: consulta._id,
  }));

  // Una pantalla vieja manda la cola y nada más.
  ok(await H.runController(
    appt.assignDoctor,
    H.mockReq(clinicId, userId, { steps: [{ kind: 'doctor', user: String(doctora._id) }] },
      { role: 'cajero', params: { id: String(cita._id) } }),
  ));

  const guardada = await Appointment.findById(cita._id).lean();
  assert.equal(String(guardada.serviceItem), String(consulta._id), 'sigue teniendo su servicio');
  assert.equal(guardada.serviceName, 'Consulta general');
});

/**
 * DOS PASOS DE ENFERMERÍA, LOS DOS «SUMAR A LA BOLSA DEL SERVICIO».
 *
 * Fundir es REESCRIBIR la composición de una receta que ya existe. Con dos pasos
 * marcados así —un detox en dos tandas, cada una con sus ampollas— el segundo
 * borraba lo que había escrito el primero y esas ampollas desaparecían de la
 * ficha sin que nadie lo notara: peor que duplicar, porque no se ve.
 */
test('T20) solo el PRIMER paso funde con la bolsa del servicio; el segundo escribe la suya', async () => {
  const { clinicId, userId, patient, enfermera } = await seed();
  const detox = await AppointmentServiceItem.create({
    clinic: clinicId, name: 'Detox Plus', slug: 'detox plus',
    autoSerum: {
      enabled: true,
      base: { name: 'Cloruro', volumeMl: 250 },
      components: [{ ...DETOX, grupo: 'ampolla', quantity: 1 }],
    },
  });
  const cita = ok(await agendar(clinicId, userId, {
    patient: patient._id, date: manana(), startTime: '09:00', serviceItem: detox._id,
  }));

  const OTRA = { code: 'VITC01', name: 'VITAMINA C 5ML AMP', grupo: 'ampolla', quantity: 1 };
  ok(await H.runController(
    appt.assignDoctor,
    H.mockReq(clinicId, userId, {
      steps: [
        {
          kind: 'enfermeria',
          user: String(enfermera._id),
          serum: {
            base: { name: 'Cloruro', volumeMl: 250 },
            components: [{ ...DETOX, grupo: 'ampolla', quantity: 1 }, { ...BERBERIS }],
          },
          serumMergeIntoService: true,
        },
        {
          kind: 'enfermeria',
          user: null,
          serum: { base: { name: 'Cloruro', volumeMl: 250 }, components: [{ ...OTRA }] },
          serumMergeIntoService: true,
        },
      ],
    }, { role: 'cajero', params: { id: String(cita._id) } })
  ));

  const { items } = await sueroDeLaFicha(patient._id);
  assert.equal(items.length, 2, 'la del servicio (fundida) y la del segundo paso, aparte');

  const guardada = await Appointment.findById(cita._id).lean();
  const fundida = items.find((i) => i.serumComponents.some((c) => c.name === 'BERBERIS 2ML AMP'));
  assert.deepEqual(
    fundida.serumComponents.map((c) => c.name).sort(),
    ['BERBERIS 2ML AMP', 'SUEROTERAPIA DETOX PLUS'],
    'lo del primer paso sigue ahí: nadie se lo pisó'
  );
  assert.ok(
    items.some((i) => i.serumComponents.some((c) => c.name === 'VITAMINA C 5ML AMP')),
    'y lo del segundo paso tampoco se perdió'
  );

  // Cada paso apunta a SU receta, así que volver a guardar no escribe nada más.
  const pasos = guardada.turns.filter((t) => t.kind === 'enfermeria');
  assert.equal(pasos.length, 2);
  assert.ok(pasos.every((t) => t.serumFollowUp), 'los dos quedan sellados');
  assert.notEqual(String(pasos[0].serumFollowUp), String(pasos[1].serumFollowUp));
});

/* ─────────────────────────────────────────────────────────────────────────────
 * CORREGIR EL SUERO YA ESCRITO (sep-2026)
 *
 * Quien agenda escoge las ampollas y al guardar se escriben en la ficha. Si se
 * equivocó, la cita solo decía «suero ya escrito en los seguimientos» y ahí se
 * acababa: no había vuelta atrás desde la agenda. Ahora se puede CAMBIAR (se
 * reescribe aquella receta, no se abre otra) y QUITAR (se va de la ficha). Lo
 * que ya se le puso al paciente no se toca: eso movió inventario.
 * ────────────────────────────────────────────────────────────────────────── */

/** Manda la cola de atención de una cita, como hace «Asignar atención». */
const asignar = (clinicId, userId, citaId, steps) =>
  H.runController(
    appt.assignDoctor,
    H.mockReq(clinicId, userId, { steps }, { role: 'cajero', params: { id: String(citaId) } })
  );

const VITC = { code: 'VITC01', name: 'VITAMINA C 5ML AMP', grupo: 'ampolla', quantity: 1 };

/** Una cita con un paso de enfermería y su suero ya escrito en la ficha. */
async function citaConSueroEscrito() {
  const s = await seed();
  const cita = ok(await agendar(s.clinicId, s.userId, {
    patient: s.patient._id, date: manana(), startTime: '09:00',
  }));
  ok(await asignar(s.clinicId, s.userId, cita._id, [{
    kind: 'enfermeria',
    user: String(s.enfermera._id),
    serum: { base: { name: 'Cloruro', volumeMl: 250 }, components: [{ ...BERBERIS }] },
  }]));
  const guardada = await Appointment.findById(cita._id).lean();
  const paso = guardada.turns.find((t) => t.kind === 'enfermeria');
  assert.ok(paso.serumFollowUp, 'quedó sellado');
  return { ...s, cita, followUpId: String(paso.serumFollowUp) };
}

test('T21) cambiar el suero REESCRIBE la receta que ya estaba, sin abrir otra', async () => {
  const { clinicId, userId, patient, enfermera, cita, followUpId } = await citaConSueroEscrito();

  ok(await asignar(clinicId, userId, cita._id, [{
    kind: 'enfermeria',
    user: String(enfermera._id),
    // La pantalla devuelve DÓNDE está escrito y avisa de que se corrigió.
    serumFollowUp: followUpId,
    serumTocado: true,
    serum: { base: { name: 'Cloruro', volumeMl: 500 }, components: [{ ...VITC }] },
  }]));

  const { items } = await sueroDeLaFicha(patient._id);
  assert.equal(items.length, 1, 'sigue habiendo UNA sola bolsa, no dos');
  assert.deepEqual(items[0].serumComponents.map((c) => c.name), ['VITAMINA C 5ML AMP']);
  assert.equal(items[0].serumBase.volumeMl, 500, 'y el volumen también se corrigió');

  const guardada = await Appointment.findById(cita._id).lean();
  const paso = guardada.turns.find((t) => t.kind === 'enfermeria');
  assert.equal(String(paso.serumFollowUp), followUpId, 'apunta a la MISMA receta');
});

test('corregir las dosis restantes conserva lo aplicado y enfermería recibe solo la composición pendiente', async () => {
  const s = await citaConSueroEscrito();
  const record = await ClinicalRecord.findOne({ patient: s.patient._id });
  const original = record.followUps.id(s.followUpId).recetaItems[0];
  original.quantity = 4;
  original.administrations.push({ at: new Date(), by: s.enfermera._id, byName: 'Enfermera' },
    { at: new Date(), by: s.enfermera._id, byName: 'Enfermera' });
  await record.save();
  ok(await asignar(s.clinicId, s.userId, s.cita._id, [{ kind: 'enfermeria', user: String(s.enfermera._id),
    serumFollowUp: s.followUpId, serumTocado: true,
    serum: { base: { name: 'Cloruro', volumeMl: 250 }, components: [{ ...VITC }] } }]));
  const { items } = await sueroDeLaFicha(s.patient._id);
  assert.equal(items.length, 2);
  assert.equal(items[0].quantity, 2); assert.equal(items[0].administrations.length, 2);
  assert.equal(items[1].quantity, 2); assert.equal(items[1].administrations.length, 0);
  assert.equal(items[0].serumComponents[0].name, BERBERIS.name);
  const view = ok(await H.runController(require('../controllers/clinicalRecordController').getFollowUpsByAppointment,
    H.mockReq(s.clinicId, s.enfermera._id, {}, { role: 'enfermero', params: { appointmentId: String(s.cita._id) } })));
  const visible = view.followUps.flatMap((fu) => fu.recetaItems || []);
  assert.equal(visible.length, 1);
  assert.equal(visible[0].serumComponents[0].name, VITC.name);
  assert.equal(String(visible[0]._id), String(items[1]._id));
});

test('T22) el suero YA APLICADO no se cambia, y se dice por qué', async () => {
  const { clinicId, userId, patient, enfermera, cita, followUpId } = await citaConSueroEscrito();

  // Enfermería lo pone: eso movió inventario y es lo que de verdad le entró.
  const rec = await ClinicalRecord.findOne({ patient: patient._id });
  const fu = rec.followUps.id(followUpId);
  fu.recetaItems[0].administrations.push({ at: new Date(), by: userId, byName: 'Enf' });
  await rec.save();

  const r = await asignar(clinicId, userId, cita._id, [{
    kind: 'enfermeria',
    user: String(enfermera._id),
    serumFollowUp: followUpId,
    serumTocado: true,
    serum: { base: { name: 'Cloruro', volumeMl: 250 }, components: [{ ...VITC }] },
  }]);
  ok(r);

  const { items } = await sueroDeLaFicha(patient._id);
  assert.equal(items.length, 1);
  assert.deepEqual(
    items[0].serumComponents.map((c) => c.name), ['BERBERIS 2ML AMP'],
    'lo aplicado se queda como estaba'
  );
  assert.ok(
    (r.payload.autoSerum?.avisos || []).some((a) => /ya se le aplicó/.test(a)),
    'y la pantalla lo dice en vez de callárselo'
  );
});

test('T23) quitar el suero lo borra de la ficha, con su seguimiento vacío', async () => {
  const { clinicId, userId, patient, enfermera, cita } = await citaConSueroEscrito();
  const antes = await ClinicalRecord.findOne({ patient: patient._id }).lean();
  assert.equal(antes.followUps.length, 1);

  ok(await asignar(clinicId, userId, cita._id, [{
    kind: 'enfermeria',
    user: String(enfermera._id),
    serum: null, // se quitó
  }]));

  const { items, rec } = await sueroDeLaFicha(patient._id);
  assert.equal(items.length, 0, 'la receta ya no está');
  assert.equal(rec.followUps.length, 0, 'y el seguimiento que solo la llevaba, tampoco');
});

test('T24) quitar el PASO entero también se lleva su suero de la ficha', async () => {
  const { clinicId, userId, patient, doctora, cita } = await citaConSueroEscrito();

  // La cola se rehace sin enfermería: solo la doctora.
  ok(await asignar(clinicId, userId, cita._id, [{ kind: 'doctor', user: String(doctora._id) }]));

  const { items } = await sueroDeLaFicha(patient._id);
  assert.equal(items.length, 0, 'no se queda huérfana en la historia del paciente');
});

test('T25) quitar el suero NO se lleva la bolsa que escribió el SERVICIO', async () => {
  const { clinicId, userId, patient, enfermera } = await seed();
  const detox = await AppointmentServiceItem.create({
    clinic: clinicId, name: 'Detox Plus', slug: 'detox plus',
    autoSerum: {
      enabled: true,
      base: { name: 'Cloruro', volumeMl: 250 },
      components: [{ ...DETOX, grupo: 'ampolla', quantity: 1 }],
    },
  });
  const cita = ok(await agendar(clinicId, userId, {
    patient: patient._id, date: manana(), startTime: '09:00', serviceItem: detox._id,
  }));
  // Mostrador le añade una ampolla: se funde con la bolsa del servicio.
  ok(await asignar(clinicId, userId, cita._id, [{
    kind: 'enfermeria',
    user: String(enfermera._id),
    serum: {
      base: { name: 'Cloruro', volumeMl: 250 },
      components: [{ ...DETOX, grupo: 'ampolla', quantity: 1 }, { ...BERBERIS }],
    },
    serumMergeIntoService: true,
  }]));
  assert.equal((await sueroDeLaFicha(patient._id)).items.length, 1);

  // Y ahora se quita el paso de enfermería entero.
  ok(await asignar(clinicId, userId, cita._id, []));

  const { items } = await sueroDeLaFicha(patient._id);
  assert.equal(items.length, 1, 'el suero del SERVICIO sigue ahí: no lo puso el paso');
});
