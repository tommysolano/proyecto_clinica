/**
 * ROLES DE ESPECIALIDAD (podología, odontología, cosmetología) y sus fichas en el
 * seguimiento.
 *
 * Dos cosas que se rompen en silencio si nadie las vigila:
 *  1. Un rol nuevo que no esté en la expansión "doctor-like" da 403 en todas las
 *     rutas que declaran requireRole('doctor') — o peor, ve datos que no le tocan.
 *  2. El saneador del seguimiento descarta lo que no esté en el catálogo. Si una
 *     `key` del cliente no coincide con la del servidor, el dato se guarda vacío
 *     sin ningún error visible.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const H = require('./_integrationHelpers');

const ClinicalRecord = require('../models/ClinicalRecord');
const Patient = require('../models/Patient');
const clinicalRecords = require('../controllers/clinicalRecordController');
const { can } = require('../utils/permissions');
const { DOCTOR_LIKE_ROLES, DOCTOR_SPECIALTY_ROLES, VALID_ROLES, isDoctorRole } = require('../constants/roles');
const {
  PODOLOGIA_HALLAZGOS_KEYS,
  ODONTOGRAMA_PIEZAS,
  COSMETOLOGIA_LESIONES_KEYS,
} = require('../constants/specialtyCatalogs');
const { specialtyFollowUpHtml } = require('../utils/specialtyFollowUpPrint');

const NUEVOS = ['podologia', 'odontologia', 'cosmetologia'];

test.before(async () => { await H.startDb(); });
test.after(async () => { await H.stopDb(); });
test.beforeEach(async () => { await H.resetDb(); });

const run = (h, req) => H.runController(h, req);
const ok = (r) => { assert.ok(r.statusCode < 400, JSON.stringify(r.payload)); return r.payload; };

/** Paciente + ficha clínica ya creada (addFollowUp no crea la ficha). */
async function seedPaciente(clinicId, userId) {
  const patient = await Patient.create({
    clinic: clinicId, firstName: 'Ana', lastName: 'Pérez', cedula: '0102030405',
  });
  await ClinicalRecord.create({ clinic: clinicId, patient: patient._id, createdBy: userId });
  return patient;
}

/** Cuerpo mínimo aceptado por addFollowUp: solo el motivo de consulta. */
const baseBody = (extra = {}) => ({
  descripcion: 'Consulta',
  ...extra,
});

const postFollowUp = async (clinicId, userId, patientId, role, body) =>
  run(clinicalRecords.addFollowUp,
    H.mockReq(clinicId, userId, body, { role, params: { patientId: String(patientId) } }));

// ═════════════════ Roles ═════════════════

test('E1) los tres roles nuevos son doctores para todo el backend', () => {
  for (const rol of NUEVOS) {
    assert.ok(VALID_ROLES.includes(rol), `${rol} debe poder asignarse a un usuario`);
    assert.ok(DOCTOR_LIKE_ROLES.includes(rol), `${rol} debe contar como doctor`);
    assert.ok(DOCTOR_SPECIALTY_ROLES.includes(rol), `${rol} debe expandir requireRole('doctor')`);
    assert.equal(isDoctorRole(rol), true);
    // Heredan las capacidades del rol 'doctor' (que hoy no tiene ninguna fina):
    // lo importante es que NO caigan en el saco de "rol desconocido" con nada.
    assert.equal(can(rol, 'inventory.costs'), can('doctor', 'inventory.costs'), `${rol} = doctor en costos`);
    assert.equal(can(rol, 'sales.export'), can('doctor', 'sales.export'), `${rol} = doctor en exportar`);
  }
  assert.equal(isDoctorRole('cajero'), false);
  assert.equal(isDoctorRole('rol_inventado'), false);
});

test('E2) requireRole("doctor") acepta las especialidades y sigue rechazando al resto', () => {
  const { requireRole } = require('../middleware/auth');
  const intenta = (role) => {
    let paso = false;
    let status = 0;
    requireRole('doctor')(
      { role, user: {} },
      { status: (c) => { status = c; return { json: () => {} }; } },
      () => { paso = true; },
    );
    return { paso, status };
  };
  for (const rol of [...NUEVOS, 'doctor', 'ginecologia', 'optica']) {
    assert.equal(intenta(rol).paso, true, `${rol} debería pasar requireRole('doctor')`);
  }
  assert.deepEqual(intenta('cajero'), { paso: false, status: 403 });
  assert.deepEqual(intenta('marketing'), { paso: false, status: 403 });
});

// ═════════════════ Ficha podológica ═════════════════

test('E3) el seguimiento de podología guarda su ficha completa', async () => {
  const { clinicId, userId } = await H.seedClinic();
  const patient = await seedPaciente(clinicId, userId);

  const payload = ok(await postFollowUp(clinicId, userId, patient._id, 'podologia', baseBody({
    podologia: {
      hallazgosGenerales: {
        piel: 'seca', unas: 'engrosadas', hidratacion: 'baja',
        temperatura: 'normal', coloracion: 'pálida', edema: true, otros: 'ninguno',
      },
      vascularNeurologica: {
        pulsoPedio: 'presente', pulsoTibialPosterior: 'ausente', llenadoCapilar: '3 seg',
        sensibilidadMonofilamento: 'disminuida', reflejos: 'presentes',
      },
      evaluacion: { piel: 'xerótica', unas: 'micosis', pulsos: 'ok', sensibilidad: 'baja', calzado: 'estrecho', marcha: 'antálgica' },
      hallazgos: [
        { key: 'onicomicosis', marked: true },
        { key: 'helomaDuro', marked: true },
      ],
      hallazgosDetalle: 'Heloma en 1er dedo del pie derecho',
    },
  })));

  const fu = payload.followUps.at(-1);
  assert.equal(fu.podologia.hallazgosGenerales.piel, 'seca');
  assert.equal(fu.podologia.hallazgosGenerales.edema, true);
  assert.equal(fu.podologia.vascularNeurologica.pulsoTibialPosterior, 'ausente');
  assert.equal(fu.podologia.vascularNeurologica.sensibilidadMonofilamento, 'disminuida');
  assert.equal(fu.podologia.evaluacion.marcha, 'antálgica');
  assert.deepEqual(fu.podologia.hallazgos.map((h) => h.key), ['onicomicosis', 'helomaDuro']);
  assert.equal(fu.podologia.hallazgosDetalle, 'Heloma en 1er dedo del pie derecho');
});

test('E4) podología descarta opciones y casillas que no están en el catálogo', async () => {
  const { clinicId, userId } = await H.seedClinic();
  const patient = await seedPaciente(clinicId, userId);

  const payload = ok(await postFollowUp(clinicId, userId, patient._id, 'podologia', baseBody({
    podologia: {
      vascularNeurologica: { pulsoPedio: 'quizas', reflejos: 'ausentes' },
      hallazgos: [
        { key: 'onicomicosis', marked: true },
        { key: 'inventado_por_el_cliente', marked: true },
      ],
    },
  })));

  const p = payload.followUps.at(-1).podologia;
  assert.equal(p.vascularNeurologica.pulsoPedio, '', 'una opción fuera del catálogo se guarda vacía, no rompe');
  assert.equal(p.vascularNeurologica.reflejos, 'ausentes');
  assert.deepEqual(p.hallazgos.map((h) => h.key), ['onicomicosis']);
  assert.ok(PODOLOGIA_HALLAZGOS_KEYS.includes('onicomicosis'));
});

// ═════════════════ Odontograma ═════════════════

test('podología conserva exploración bilateral, estudios y lesiones al crear y corregir', async () => {
  const { clinicId, userId } = await H.seedClinic();
  const patient = await seedPaciente(clinicId, userId);
  const podologia = {
    exploracion: [{ key: 'hallux_0', derecho: true, izquierdo: false, detalle: 'Dolor <leve>' }, { key: 'inventado', derecho: true }],
    complementarios: [{ key: 'estudio_0', resultado: 'Normal' }, { key: 'inventado', resultado: 'No guardar' }],
    lesiones: [{ pie: 'derecho', vista: 'planta', x: 30, y: 60, descripcion: 'Heloma' }, { pie: 'derecho', vista: 'planta', x: 120, y: 0 }],
    tratamientoEvolucion: 'Control en dos semanas',
  };
  const data = ok(await postFollowUp(clinicId, userId, patient._id, 'podologia', baseBody({ podologia })));
  const fu = data.followUps.at(-1);
  assert.equal(fu.podologia.exploracion.length, 1);
  assert.equal(fu.podologia.exploracion[0].izquierdo, false);
  assert.equal(fu.podologia.complementarios.length, 1);
  assert.equal(fu.podologia.lesiones.length, 1);
  assert.equal(fu.podologia.lesiones[0].x, 30);
  const html = specialtyFollowUpHtml(fu);
  assert.match(html, /Hallux valgus/);
  assert.match(html, /Dolor &lt;leve&gt;/);
  assert.match(html, /Heloma/);
  const corrected = ok(await run(clinicalRecords.updateFollowUp, H.mockReq(clinicId, userId,
    baseBody({ podologia: { ...podologia, tratamientoEvolucion: 'Mejoría' } }),
    { role: 'podologia', params: { patientId: String(patient._id), followUpId: String(fu._id) } })));
  assert.equal(corrected.followUps.at(-1).podologia.tratamientoEvolucion, 'Mejoría');
});

test('solo el superadministrador puede escoger la especialidad de un seguimiento', async () => {
  const { clinicId, userId } = await H.seedClinic();
  const patient = await seedPaciente(clinicId, userId);
  for (const isSuperAdmin of [false, true]) {
    const req = H.mockReq(clinicId, userId, baseBody({ especialidadVista: 'podologia' }),
      { role: 'admin', params: { patientId: String(patient._id) } });
    req.user.isSuperAdmin = isSuperAdmin;
    const data = ok(await run(clinicalRecords.addFollowUp, req));
    assert.equal(data.followUps.at(-1).createdByRole, isSuperAdmin ? 'podologia' : 'admin');
  }
});

test('los antecedentes personales amplían MSP sin repetir cardiopatía o hipertensión', () => {
  const { ANTECEDENTES_PERSONALES_CATEGORIAS: catalog } = require('../constants/mspCatalogs');
  assert.equal(new Set(catalog.map(r => r.key)).size, catalog.length);
  for (const key of ['cardiopatia', 'hipertension', 'diabetes', 'hemofilia', 'pieDiabetico']) {
    assert.equal(catalog.filter(r => r.key === key).length, 1);
  }
});

test('E5) el odontograma guarda solo las piezas marcadas y en orden del esquema', async () => {
  const { clinicId, userId } = await H.seedClinic();
  const patient = await seedPaciente(clinicId, userId);

  const payload = ok(await postFollowUp(clinicId, userId, patient._id, 'odontologia', baseBody({
    odontologia: {
      odontograma: [
        // Llega desordenado (orden de clic) y con basura mezclada.
        { diente: '36', estado: 'caries', caras: { oclusal: true }, nota: 'profunda' },
        { diente: '11', estado: 'obturado', caras: {} },
        { diente: '99', estado: 'caries' },                    // pieza inexistente
        { diente: '21', estado: 'estado_inventado' },          // estado fuera del catálogo
        { diente: '22' },                                      // sin nada: no aporta
      ],
      observaciones: 'Revisar en 6 meses',
    },
  })));

  const o = payload.followUps.at(-1).odontologia;
  assert.deepEqual(o.odontograma.map((d) => d.diente), ['11', '36'], 'ordenadas por el esquema FDI');
  assert.equal(o.odontograma[0].estado, 'obturado');
  // Formato ANTIGUO (`caras` booleanas): un `true` hereda el estado de la pieza,
  // así lo ya registrado se sigue leyendo tras pasar las caras a estado propio.
  assert.equal(o.odontograma[1].caras.oclusal, 'caries');
  assert.equal(o.odontograma[1].nota, 'profunda');
  assert.equal(o.observaciones, 'Revisar en 6 meses');
  assert.ok(!ODONTOGRAMA_PIEZAS.includes('99'), 'la 99 no existe en FDI');
});

test('E5b) cada cara guarda SU estado: caries en una y obturado en otra del mismo diente', async () => {
  const { clinicId, userId } = await H.seedClinic();
  const patient = await seedPaciente(clinicId, userId);

  const payload = ok(await postFollowUp(clinicId, userId, patient._id, 'odontologia', baseBody({
    odontologia: {
      odontograma: [
        {
          diente: '46',
          estado: 'endodoncia',
          caras: {
            oclusal: 'caries',
            mesial: 'obturado',
            distal: 'extraccionIndicada', // símbolo de PIEZA: no vale para una cara
            vestibular: 'no_existe',
          },
          recesion: '2',
          movilidad: '9',                 // fuera de 1-3
        },
      ],
    },
  })));

  const d = payload.followUps.at(-1).odontologia.odontograma[0];
  assert.equal(d.caras.oclusal, 'caries');
  assert.equal(d.caras.mesial, 'obturado', 'dos caras distintas, dos estados distintos');
  assert.equal(d.caras.distal, '', 'un símbolo de pieza entera no se pinta en una cara');
  assert.equal(d.caras.vestibular, '');
  assert.equal(d.estado, 'endodoncia', 'el símbolo de la pieza sí se guarda');
  assert.equal(d.recesion, '2');
  assert.equal(d.movilidad, '', 'el grado solo admite 1, 2 ó 3');
});

test('E5d) una cara del formato viejo NUNCA inventa un diagnóstico', async () => {
  const { clinicId, userId } = await H.seedClinic();
  const patient = await seedPaciente(clinicId, userId);

  // Formato antiguo: caras booleanas. El estado de la pieza NO es de cara, así que
  // la cara no puede heredarlo. Antes se rellenaba con 'caries': eso escribía en la
  // historia clínica un diagnóstico que el odontólogo nunca puso.
  const payload = ok(await postFollowUp(clinicId, userId, patient._id, 'odontologia', baseBody({
    odontologia: {
      odontograma: [
        { diente: '38', estado: 'extraccionIndicada', caras: { vestibular: true } },
        { diente: '33', estado: 'ausente', caras: { mesial: true } },
        { diente: '37', estado: '', caras: { oclusal: true } },
        // Este sí puede heredar: 'obturado' es un estado de cara.
        { diente: '16', estado: 'obturado', caras: { distal: true } },
      ],
    },
  })));

  const byD = Object.fromEntries(payload.followUps.at(-1).odontologia.odontograma.map((d) => [d.diente, d]));
  assert.equal(byD['38'].caras.vestibular, '', 'un diente por extraer no tiene caries inventada');
  assert.equal(byD['38'].estado, 'extraccionIndicada', 'el símbolo de la pieza sí se conserva');
  assert.equal(byD['33'].caras.mesial, '', 'un diente AUSENTE no puede tener caries');
  // La 37 venía sin estado de pieza: no hay nada que heredar, la cara queda vacía
  // y la pieza entera deja de tener contenido, así que ni siquiera se guarda.
  assert.equal(byD['37'], undefined, 'una pieza que se queda sin nada no se guarda');
  assert.equal(byD['16'].caras.distal, 'obturado', 'lo que sí es estado de cara se hereda');
});

test('E5c) indicadores de salud bucal e índices CPO-ceo', async () => {
  const { clinicId, userId } = await H.seedClinic();
  const patient = await seedPaciente(clinicId, userId);

  const payload = ok(await postFollowUp(clinicId, userId, patient._id, 'odontologia', baseBody({
    odontologia: {
      higieneOral: [
        { fila: 'sup_ant', pieza: '11', placa: '2', calculo: '1', gingivitis: '1' },
        { fila: 'sup_der', pieza: '99', placa: '7', calculo: '3', gingivitis: '0' }, // pieza y placa inválidas
        { fila: 'fila_inventada', pieza: '16', placa: '1' },                          // sextante inexistente
        { fila: 'inf_der' },                                                          // vacía: no aporta
      ],
      enfermedadPeriodontal: 'moderada',
      maloclusion: 'angleII',
      fluorosis: 'inventada',
      cpo: { c: '3', p: '1', o: '4' },
      ceo: { c: '2', e: '0', o: '99999' },
    },
  })));

  const o = payload.followUps.at(-1).odontologia;
  assert.deepEqual(o.higieneOral.map((f) => f.fila), ['sup_der', 'sup_ant'], 'en el orden de la hoja');
  const supDer = o.higieneOral.find((f) => f.fila === 'sup_der');
  assert.equal(supDer.pieza, '', 'la 99 no es una de las tres piezas de ese sextante');
  assert.equal(supDer.placa, '', 'la placa solo llega a 3');
  assert.equal(supDer.calculo, '3');
  assert.equal(o.enfermedadPeriodontal, 'moderada');
  assert.equal(o.maloclusion, 'angleII');
  assert.equal(o.fluorosis, '', 'fuera de catálogo se descarta');
  assert.deepEqual({ ...o.cpo.toObject?.() || o.cpo }, { c: '3', p: '1', o: '4' });
  assert.equal(o.ceo.o, '', 'un conteo imposible de piezas no se guarda');
  assert.equal(o.ceo.e, '0', 'un cero SÍ es un dato: paciente sin piezas en ese índice');
});

test('E5e) un conteo mal tecleado no se guarda a medias', async () => {
  const { clinicId, userId } = await H.seedClinic();
  const patient = await seedPaciente(clinicId, userId);

  const payload = ok(await postFollowUp(clinicId, userId, patient._id, 'odontologia', baseBody({
    // '3.9' se guardaba como 3 y '5abc' como 5: el conteo quedaba distinto del que
    // se digitó, sin ningún aviso.
    odontologia: { cpo: { c: '3.9', p: '5abc', o: ' 4 ' }, ceo: { c: '-2', e: '', o: '07' } },
  })));

  const o = payload.followUps.at(-1).odontologia;
  assert.equal(o.cpo.c, '', 'un decimal no es un conteo de piezas');
  assert.equal(o.cpo.p, '', 'ni un número con letras pegadas');
  assert.equal(o.cpo.o, '4', 'los espacios sí se toleran');
  assert.equal(o.ceo.c, '', 'no hay conteos negativos');
  assert.equal(o.ceo.o, '7', 'se normaliza sin el cero de delante');
});

// ═════════════════ Ficha cosmetológica ═════════════════

test('E6) el seguimiento de cosmetología guarda sus seis secciones', async () => {
  const { clinicId, userId } = await H.seedClinic();
  const patient = await seedPaciente(clinicId, userId);

  const payload = ok(await postFollowUp(clinicId, userId, patient._id, 'cosmetologia', baseBody({
    cosmetologia: {
      datosEsteticos: { tratamientosEsteticos: 'peeling', autotratamientos: 'ninguno', cosmeticosUsoActual: 'FPS 50' },
      evaluacion: {
        fototipo: 'III', glogau: 'II', rosacea: 'I',
        biotipo: [{ key: 'mixta', marked: true }],
        arrugas: [{ key: 'patasGallo', marked: true }],
        acne: [{ key: 'tipoI', marked: true }],
        lesionesElementales: [{ key: 'melasma', marked: true }, { key: 'no_existe', marked: true }],
        hiperpigmentaciones: [
          { key: 'tercioMedio', marked: true, derecho: true, izquierdo: false },
          { key: 'ovaloFacial', marked: false, derecho: false, izquierdo: false }, // vacía: se descarta
        ],
        deshidratacionFacial: 'moderada',
        bioestimulacion: 'sí', nutricionDermica: 'ácido hialurónico',
        observaciones: 'Piel mixta con melasma centrofacial',
      },
      higiene: { frecuenciaLavado: 'interdiario', shampoo: 'neutro', acondicionador: 'sin siliconas', otros: '—' },
      cabello: {
        longitud: 'medio', forma: 'ondulado', calibre: 'fino', densidad: 'media',
        elasticidad: 'reducida', color: 'coloracion',
        tratamientos: { alisados: true, planchas: false, secadores: true },
      },
      cueroCabelludo: { tipo: 'graso', glandulaSebacea: 'hiperfuncionante', sensibilidad: 'sensible', movilidad: 'normal' },
      procedimiento: { procedimiento: 'Limpieza profunda', productos: 'Ácido mandélico', apoyoDomiciliario: 'FPS diario' },
    },
  })));

  const c = payload.followUps.at(-1).cosmetologia;
  assert.equal(c.datosEsteticos.cosmeticosUsoActual, 'FPS 50');
  assert.equal(c.evaluacion.fototipo, 'III');
  assert.equal(c.evaluacion.deshidratacionFacial, 'moderada');
  assert.deepEqual(c.evaluacion.biotipo.map((b) => b.key), ['mixta']);
  assert.deepEqual(c.evaluacion.lesionesElementales.map((l) => l.key), ['melasma'], 'la clave inventada se descarta');
  assert.ok(COSMETOLOGIA_LESIONES_KEYS.includes('melasma'));
  assert.deepEqual(c.evaluacion.hiperpigmentaciones.map((z) => z.key), ['tercioMedio']);
  assert.equal(c.evaluacion.hiperpigmentaciones[0].derecho, true);
  assert.equal(c.higiene.frecuenciaLavado, 'interdiario');
  assert.equal(c.cabello.forma, 'ondulado');
  assert.equal(c.cabello.tratamientos.alisados, true);
  assert.equal(c.cabello.tratamientos.planchas, false);
  assert.equal(c.cueroCabelludo.glandulaSebacea, 'hiperfuncionante');
  assert.equal(c.procedimiento.apoyoDomiciliario, 'FPS diario');
});

test('E6b) fibra capilar y afecciones del cuero cabelludo guardan su detalle por casilla', async () => {
  const { clinicId, userId } = await H.seedClinic();
  const patient = await seedPaciente(clinicId, userId);

  const payload = ok(await postFollowUp(clinicId, userId, patient._id, 'cosmetologia', baseBody({
    cosmetologia: {
      fibraCapilar: [
        { key: 'tricorrexisNudosa', marked: true, detail: 'zona occipital' },
        { key: 'no_existe', marked: true },
      ],
      afeccionesCuero: [
        { key: 'alopecia', marked: true, detail: 'androgénica' },
        { key: 'seborrea', marked: true },
      ],
    },
  })));

  const c = payload.followUps.at(-1).cosmetologia;
  assert.deepEqual(c.fibraCapilar.map((f) => f.key), ['tricorrexisNudosa']);
  assert.equal(c.fibraCapilar[0].detail, 'zona occipital');
  assert.deepEqual(c.afeccionesCuero.map((a) => a.key), ['alopecia', 'seborrea']);
  assert.equal(c.afeccionesCuero[0].detail, 'androgénica', 'el TIPO de alopecia va en el detalle');
});

test('E7) opciones fuera de catálogo en cosmetología no se guardan', async () => {
  const { clinicId, userId } = await H.seedClinic();
  const patient = await seedPaciente(clinicId, userId);

  const payload = ok(await postFollowUp(clinicId, userId, patient._id, 'cosmetologia', baseBody({
    cosmetologia: {
      evaluacion: { fototipo: 'IX', deshidratacionFacial: 'extrema' },
      cabello: { forma: 'rizado_total', longitud: 'corto' },
      cueroCabelludo: { tipo: 'radiactivo' },
    },
  })));

  const c = payload.followUps.at(-1).cosmetologia;
  assert.equal(c.evaluacion.fototipo, '');
  assert.equal(c.evaluacion.deshidratacionFacial, '');
  assert.equal(c.cabello.forma, '');
  assert.equal(c.cabello.longitud, 'corto', 'lo válido sí se guarda');
  assert.equal(c.cueroCabelludo.tipo, '');
});

// ═════════════════ Aislamiento entre especialidades ═════════════════

test('E8) un seguimiento sin ficha de especialidad no inventa datos', async () => {
  const { clinicId, userId } = await H.seedClinic();
  const patient = await seedPaciente(clinicId, userId);

  const payload = ok(await postFollowUp(clinicId, userId, patient._id, 'doctor', baseBody()));
  const fu = payload.followUps.at(-1);

  // Mongoose rellena los defaults del esquema, pero TODO debe quedar vacío: es lo
  // que miran los `hasData` del historial para no pintar cajas de más.
  assert.equal(fu.podologia?.hallazgosGenerales?.piel || '', '');
  assert.equal(fu.podologia?.hallazgosGenerales?.edema ?? null, null);
  assert.deepEqual(fu.podologia?.hallazgos || [], []);
  assert.deepEqual(fu.odontologia?.odontograma || [], []);
  assert.equal(fu.odontologia?.observaciones || '', '');
  assert.equal(fu.cosmetologia?.evaluacion?.fototipo || '', '');
  assert.deepEqual(fu.cosmetologia?.evaluacion?.biotipo || [], []);
});

// ═════════════════ Impresión (PDF del seguimiento) ═════════════════

test('E9) el PDF no cambia para quien no llenó ninguna ficha de especialidad', async () => {
  const { clinicId, userId } = await H.seedClinic();
  const patient = await seedPaciente(clinicId, userId);
  const payload = ok(await postFollowUp(clinicId, userId, patient._id, 'doctor', baseBody()));
  // Con los defaults de mongoose puestos, el bloque debe seguir siendo vacío:
  // así la receta de un doctor general sale byte a byte como antes.
  assert.equal(specialtyFollowUpHtml(payload.followUps.at(-1)), '');
  assert.equal(specialtyFollowUpHtml(null), '');
  assert.equal(specialtyFollowUpHtml({}), '');
});

test('E10) el PDF imprime cada ficha con sus datos y escapa el texto del usuario', async () => {
  const { clinicId, userId } = await H.seedClinic();
  const patient = await seedPaciente(clinicId, userId);

  const podo = ok(await postFollowUp(clinicId, userId, patient._id, 'podologia', baseBody({
    podologia: {
      hallazgosGenerales: { piel: 'seca', edema: false },
      vascularNeurologica: { pulsoPedio: 'presente' },
      hallazgos: [{ key: 'onicomicosis', marked: true }],
      hallazgosDetalle: 'Uña <1er> dedo',
    },
  })));
  const htmlPodo = specialtyFollowUpHtml(podo.followUps.at(-1));
  assert.match(htmlPodo, /Ficha podológica/);
  assert.match(htmlPodo, /Hallazgos generales/);
  assert.match(htmlPodo, /Edema:<\/b> No/, 'un "No" explícito sí se imprime');
  assert.match(htmlPodo, /Pulso pedio:<\/b> Presente/);
  assert.match(htmlPodo, /Onicomicosis/);
  assert.match(htmlPodo, /Uña &lt;1er&gt; dedo/, 'el texto del usuario va escapado');
  assert.ok(!htmlPodo.includes('<1er>'), 'nada de HTML crudo del usuario');
  assert.ok(!/Odontograma|cosmetológica/.test(htmlPodo), 'no arrastra otras especialidades');

  const odo = ok(await postFollowUp(clinicId, userId, patient._id, 'odontologia', baseBody({
    odontologia: { odontograma: [{ diente: '36', estado: 'caries', caras: { oclusal: true }, nota: 'profunda' }] },
  })));
  const htmlOdo = specialtyFollowUpHtml(odo.followUps.at(-1));
  assert.match(htmlOdo, /Odontograma \(FDI\)/);
  assert.match(htmlOdo, /<b>36<\/b>/);
  assert.match(htmlOdo, /Caries/);
  assert.match(htmlOdo, /Oclusal/);

  const cosme = ok(await postFollowUp(clinicId, userId, patient._id, 'cosmetologia', baseBody({
    cosmetologia: {
      evaluacion: { fototipo: 'III', hiperpigmentaciones: [{ key: 'tercioMedio', marked: true, derecho: true }] },
      cabello: { forma: 'ondulado' },
      afeccionesCuero: [{ key: 'alopecia', marked: true, detail: 'androgénica' }],
      procedimiento: { procedimiento: 'Limpieza profunda' },
    },
  })));
  const htmlCosme = specialtyFollowUpHtml(cosme.followUps.at(-1));
  assert.match(htmlCosme, /Ficha cosmetológica/);
  assert.match(htmlCosme, /Fototipo:<\/b> III/);
  assert.match(htmlCosme, /Tercio medio \(D\)/);
  assert.match(htmlCosme, /Forma:<\/b> Ondulado/, 'la opción se imprime con su etiqueta legible');
  assert.match(htmlCosme, /Alopecia \(indique tipo\): androgénica/);
  assert.match(htmlCosme, /Limpieza profunda/);
});

// ─────────────────────────────────────────────────────────────────────────────
//  Color elegible por marca y unificación de las dos pérdidas en «Ausencia»
// ─────────────────────────────────────────────────────────────────────────────
test('E5f) el color que elige el odontólogo se guarda junto a la marca', async () => {
  const { clinicId, userId } = await H.seedClinic();
  const patient = await seedPaciente(clinicId, userId);

  // El color dejó de deducirse del símbolo: la misma figura va en rojo si está
  // por hacer y en azul si ya se hizo, así que viaja pegado a la marca
  // ('caries:azul'). El saneador valida la CLAVE y conserva el color; antes
  // comparaba el texto entero contra la lista blanca y lo tiraba en silencio.
  const payload = ok(await postFollowUp(clinicId, userId, patient._id, 'odontologia', baseBody({
    odontologia: {
      odontograma: [
        { diente: '11', estado: 'corona:rojo', caras: {} },
        { diente: '36', estado: '', caras: { oclusal: 'caries:azul', mesial: 'obturado:rojo' } },
      ],
    },
  })));

  const byD = Object.fromEntries(payload.followUps.at(-1).odontologia.odontograma.map((d) => [d.diente, d]));
  assert.equal(byD['11'].estado, 'corona:rojo', 'el color de la pieza no se pierde');
  assert.equal(byD['36'].caras.oclusal, 'caries:azul', 'caries anotada como ya tratada');
  assert.equal(byD['36'].caras.mesial, 'obturado:rojo', 'obturado anotado como patología');
});

test('E5g) una marca sin color se guarda tal cual, sin inventarle sufijo', async () => {
  const { clinicId, userId } = await H.seedClinic();
  const patient = await seedPaciente(clinicId, userId);

  // Lo anotado antes de que el color fuera elegible no lleva sufijo y NO se le
  // pone uno al volver a guardar: se lee con el color de convenio y punto.
  const payload = ok(await postFollowUp(clinicId, userId, patient._id, 'odontologia', baseBody({
    odontologia: { odontograma: [{ diente: '11', estado: 'corona', caras: { oclusal: 'caries' } }] },
  })));

  const d = payload.followUps.at(-1).odontologia.odontograma[0];
  assert.equal(d.estado, 'corona');
  assert.equal(d.caras.oclusal, 'caries');
});

test('E5h) un color inventado se descarta pero la marca se conserva', async () => {
  const { clinicId, userId } = await H.seedClinic();
  const patient = await seedPaciente(clinicId, userId);

  const payload = ok(await postFollowUp(clinicId, userId, patient._id, 'odontologia', baseBody({
    odontologia: {
      odontograma: [
        { diente: '11', estado: 'corona:verde', caras: {} },       // color fuera de los dos
        { diente: '12', estado: 'inventado:azul', caras: {} },     // clave fuera del catálogo
      ],
    },
  })));

  const byD = Object.fromEntries(payload.followUps.at(-1).odontologia.odontograma.map((d) => [d.diente, d]));
  assert.equal(byD['11'].estado, 'corona', 'se cae al color de convenio, sin perder la marca');
  assert.equal(byD['12'], undefined, 'una clave inventada no entra, con color o sin él');
});

test('E5i) «Ausencia» sustituye a las dos pérdidas, y las viejas se siguen leyendo', async () => {
  const { clinicId, userId } = await H.seedClinic();
  const patient = await seedPaciente(clinicId, userId);

  // El odontólogo pidió UNA sola opción: 'ausente' (etiqueta «Ausencia»). Las
  // dos pérdidas quedan como legacy — fuera del selector — pero SIGUEN siendo
  // válidas al guardar, para que una ficha antigua no pierda lo anotado.
  const payload = ok(await postFollowUp(clinicId, userId, patient._id, 'odontologia', baseBody({
    odontologia: {
      odontograma: [
        { diente: '11', estado: 'ausente:rojo', caras: {} },
        { diente: '12', estado: 'perdidaCaries', caras: {} },
        { diente: '13', estado: 'perdidaOtra', caras: {} },
      ],
    },
  })));

  const byD = Object.fromEntries(payload.followUps.at(-1).odontologia.odontograma.map((d) => [d.diente, d]));
  assert.equal(byD['11'].estado, 'ausente:rojo');
  assert.equal(byD['12'].estado, 'perdidaCaries', 'lo ya registrado no se borra');
  assert.equal(byD['13'].estado, 'perdidaOtra');

  const { ODONTOGRAMA_ESTADOS, labelOdonto } = require('../constants/specialtyCatalogs');
  const vigentes = ODONTOGRAMA_ESTADOS.filter((e) => !e.legacy);
  assert.equal(vigentes.filter((e) => e.key === 'ausente').length, 1, '«Ausencia» se ofrece');
  assert.equal(vigentes.find((e) => e.key === 'ausente').label, 'Ausencia');
  assert.equal(vigentes.some((e) => e.key === 'perdidaCaries' || e.key === 'perdidaOtra'), false,
    'las dos pérdidas ya no se ofrecen');
  // Y en la hoja impresa cada marca dice lo que significa su color.
  assert.equal(labelOdonto('caries:azul'), 'Caries (realizado)');
  assert.equal(labelOdonto('caries'), 'Caries (patología)');
  assert.equal(labelOdonto('ausente:rojo'), 'Ausencia (patología)');
});

test('E5j) una marca de PIEZA no se puede pintar en una cara, ni con color', async () => {
  const { clinicId, userId } = await H.seedClinic();
  const patient = await seedPaciente(clinicId, userId);

  // 'ausente' es de pieza entera: en una cara no significa nada y se descarta,
  // igual que antes de que el color fuera elegible.
  const payload = ok(await postFollowUp(clinicId, userId, patient._id, 'odontologia', baseBody({
    odontologia: {
      odontograma: [{ diente: '11', estado: '', caras: { oclusal: 'ausente:azul', mesial: 'caries:azul' } }],
    },
  })));

  const d = payload.followUps.at(-1).odontologia.odontograma[0];
  assert.equal(d.caras.oclusal, '', 'una marca de pieza no entra en una cara');
  assert.equal(d.caras.mesial, 'caries:azul');
});

// ═════════════════ Ficha ginecológica / obstétrica ═════════════════

test('E11) ginecología guarda FUM, embarazo y peso preconcepcional', async () => {
  const { clinicId, userId } = await H.seedClinic();
  const patient = await seedPaciente(clinicId, userId);

  const payload = ok(await postFollowUp(clinicId, userId, patient._id, 'ginecologia', baseBody({
    vitalSigns: { weight: 62.5, height: 160 },
    ginecologia: {
      fum: '2026-07-01',
      embarazoActual: true,
      pesoPreconcepcional: '58.4',   // llega como texto desde el input
      gpac: { gestas: 2, partos: 1, abortos: 0, cesareas: 1 },
    },
  })));

  const g = payload.followUps.at(-1).ginecologia;
  assert.equal(g.embarazoActual, true);
  assert.equal(g.pesoPreconcepcional, 58.4, 'el texto del input se guarda como número');
  assert.equal(new Date(g.fum).toISOString().slice(0, 10), '2026-07-01');
  assert.equal(g.gpac.gestas, 2);
});

test('E12) un peso preconcepcional en blanco o mal escrito queda en null, no en 0', async () => {
  const { clinicId, userId } = await H.seedClinic();
  const patient = await seedPaciente(clinicId, userId);

  // 0 kg o NaN darían un IMC absurdo en la curva; tienen que quedar SIN dato.
  for (const valor of ['', null, 'sesenta', undefined, -12]) {
    const payload = ok(await postFollowUp(clinicId, userId, patient._id, 'ginecologia', baseBody({
      ginecologia: { fum: '2026-07-01', embarazoActual: true, pesoPreconcepcional: valor },
    })));
    const g = payload.followUps.at(-1).ginecologia;
    assert.equal(g.pesoPreconcepcional, null, `«${valor}» no debería guardarse`);
  }
});

test('E13) la evolución se guarda en cualquier especialidad, no solo en gineco', async () => {
  const { clinicId, userId } = await H.seedClinic();
  const patient = await seedPaciente(clinicId, userId);

  for (const rol of ['doctor', 'ginecologia', 'odontologia', 'podologia', 'cosmetologia']) {
    const payload = ok(await postFollowUp(clinicId, userId, patient._id, rol, baseBody({
      planTratamiento: 'Reposo',
      evolucion: `  Mejora la movilidad (${rol})  `,
    })));
    const fu = payload.followUps.at(-1);
    assert.equal(fu.evolucion, `Mejora la movilidad (${rol})`, 'se guarda recortada');
    assert.equal(fu.planTratamiento, 'Reposo', 'y sin pisar el plan de tratamiento');
  }
});

test('E14) un seguimiento sin evolución la deja vacía, no undefined', async () => {
  const { clinicId, userId } = await H.seedClinic();
  const patient = await seedPaciente(clinicId, userId);

  const payload = ok(await postFollowUp(clinicId, userId, patient._id, 'doctor', baseBody()));
  assert.equal(payload.followUps.at(-1).evolucion, '');
});

test('E15) la forma del cabello usa lacio/ondulado/rizado y lo viejo se sigue leyendo', async () => {
  const {
    COSMETOLOGIA_CABELLO,
    COSMETOLOGIA_OPTION_LABELS,
  } = require('../constants/specialtyCatalogs');
  const formas = COSMETOLOGIA_CABELLO.find((c) => c.key === 'forma').options;
  assert.deepEqual(formas, ['lacio', 'ondulado', 'rizado']);

  // Las claves técnicas ya no se ofrecen…
  const { clinicId, userId } = await H.seedClinic();
  const patient = await seedPaciente(clinicId, userId);
  const payload = ok(await postFollowUp(clinicId, userId, patient._id, 'cosmetologia', baseBody({
    cosmetologia: { cabello: { forma: 'cinotrico' } },
  })));
  assert.equal(payload.followUps.at(-1).cosmetologia.cabello.forma, '',
    'una opción retirada del catálogo no entra en una ficha nueva');

  // …pero una ficha vieja que ya la tiene guardada se sigue leyendo con nombre.
  assert.equal(COSMETOLOGIA_OPTION_LABELS.cinotrico, 'Cinótrico');
  assert.equal(COSMETOLOGIA_OPTION_LABELS.lisotrico, 'Lisótrico');
  assert.equal(COSMETOLOGIA_OPTION_LABELS.ulotrico, 'Ulótrico');
  assert.equal(COSMETOLOGIA_OPTION_LABELS.ondulado, 'Ondulado');
});
