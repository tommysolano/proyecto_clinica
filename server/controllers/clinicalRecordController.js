const ClinicalRecord = require('../models/ClinicalRecord');
const Patient = require('../models/Patient');
const Product = require('../models/Product');
const Treatment = require('../models/Treatment');
const {
  ANTECEDENTES_CATEGORIAS,
  ANTECEDENTES_PERSONALES_CATEGORIAS,
  HABITOS_CATEGORIAS,
  HABITOS_KEYS,
  REVISION_SISTEMAS,
  EXAMEN_REGIONAL,
  EXAMEN_SISTEMICO,
} = require('../constants/mspCatalogs');
const { SUERO_CLORURO_NOMBRE, SUERO_CLORURO_VOLUMENES } = require('../constants/sueroterapia');
// El saneo de la composición vive en utils/suero.js: lo comparten la receta, el
// suero de serie del servicio de agenda y el que se indica al agendar la cita.
const { saneaComposicionSuero } = require('../utils/suero');
const {
  CARDIOLOGIA_ANTECEDENTES_KEYS,
  CARDIOLOGIA_ESTUDIOS_KEYS,
  PODOLOGIA_HALLAZGOS_KEYS,
  PODOLOGIA_EXAMEN_GRUPOS, PODOLOGIA_COMPLEMENTARIOS,
  PODOLOGIA_PULSO_OPCIONES,
  PODOLOGIA_SENSIBILIDAD_OPCIONES,
  PODOLOGIA_REFLEJOS_OPCIONES,
  ODONTOGRAMA_PIEZAS,
  ODONTOGRAMA_ESTADOS_KEYS,
  COSMETOLOGIA_FOTOTIPOS,
  COSMETOLOGIA_GLOGAU,
  COSMETOLOGIA_ROSACEA,
  COSMETOLOGIA_BIOTIPOS_KEYS,
  COSMETOLOGIA_ARRUGAS_KEYS,
  COSMETOLOGIA_ACNE_KEYS,
  COSMETOLOGIA_LESIONES_KEYS,
  COSMETOLOGIA_HIPERPIGMENTACION,
  COSMETOLOGIA_DESHIDRATACION,
  COSMETOLOGIA_CABELLO,
  COSMETOLOGIA_CUERO_CABELLUDO,
  COSMETOLOGIA_FIBRA_CAPILAR_KEYS,
  COSMETOLOGIA_AFECCIONES_CUERO_KEYS,
  TERAPIA_ELEMENTOS_KEYS,
  TERAPIA_FODA_KEYS,
  TERAPIA_HABITOS_FILAS_KEYS,
  TERAPIA_HABITOS_NIVELES,
  TERAPIA_FLORES,
  TERAPIA_MASAJE_PRESIONES,
  ODONTOGRAMA_ESTADOS_CARA_KEYS,
  ODONTOGRAMA_GRADOS,
  ORGANOS_NEUROFOCAL_KEYS,
  ODONTO_NEUROFOCAL_FILAS_KEYS,
  marcaValida,
  HIGIENE_ORAL_FILAS,
  HIGIENE_ORAL_FILAS_KEYS,
  HIGIENE_ORAL_INDICES,
  ENFERMEDAD_PERIODONTAL_KEYS,
  MALOCLUSION_KEYS,
  FLUOROSIS_KEYS,
  recetaEtiquetas,
} = require('../constants/specialtyCatalogs');
const {
  SCORE_MAMA_NUMERICOS_KEYS,
  SCORE_MAMA_CONCIENCIA,
  SCORE_MAMA_PROTEINURIA,
  calcularScoreMama,
} = require('../constants/scoreMama');
const { specialtyFollowUpHtml } = require('../utils/specialtyFollowUpPrint');
const { firmarPdfConUsuario, bloqueFirmaHtml, FIRMA_CSS } = require('../utils/pdfSignature');
const { renderClinicalPdf } = require('../utils/renderClinicalPdf');
const { prepararVerificacion, registrarVerificacion } = require('../utils/signedDocumentVerification');
const { describeCie10 } = require('../utils/cie10Catalog');
const { emitToClinic, emitToUser, emitToRole } = require('../realtime');
const { canReq } = require('../utils/permissions');
const { atiendePacientes, NURSE_ROLE, isDoctorRole } = require('../constants/roles');

/**
 * ¿Este rol ESCRIBE en la ficha? (frente a los que solo la leen, como el call
 * center desde sep-2026). Es el espejo de las rutas: `allRoles` escribe,
 * `rolesQueLeen` solo mira. Ver routes/clinicalRecords.js.
 */
const puedeEscribirFicha = (req) =>
  !!req.user?.isSuperAdmin
  || ['admin', 'administrador'].includes(req.role)
  || req.role === 'cajero'
  || req.role === NURSE_ROLE
  || isDoctorRole(req.role);
const path = require('path');
const fs = require('fs');
const multer = require('multer');
const crypto = require('crypto');

// --- Almacenamiento en disco para adjuntos de seguimientos (PDFs) ---
const FOLLOWUPS_DIR = path.join(__dirname, '..', 'storage', 'followups');
try {
  fs.mkdirSync(FOLLOWUPS_DIR, { recursive: true });
} catch (_) {}

const followupStorage = multer.diskStorage({
  destination: (req, file, cb) => {
    const dir = path.join(FOLLOWUPS_DIR, String(req.clinicId || 'default'));
    try { fs.mkdirSync(dir, { recursive: true }); } catch (_) {}
    cb(null, dir);
  },
  filename: (req, file, cb) => {
    const ts = Date.now();
    const rand = crypto.randomBytes(6).toString('hex');
    const ext = path.extname(file.originalname || '') || '.pdf';
    cb(null, `${ts}-${rand}${ext}`);
  },
});

/**
 * DÓNDE ESTÁ EL ARCHIVO DE UN ADJUNTO.
 *
 * Los adjuntos se guardan en `storage/followups/<sucursal>/`, y hasta ahora la
 * sucursal se daba por sabida: era la activa de quien lo pedía, porque la ficha
 * era de esa sede y no había otra posibilidad. Con la historia clínica
 * compartida entre sucursales eso deja de ser cierto — la ecografía subida en
 * Central se abre desde Extensión— y el resultado era un «El archivo no existe
 * en disco» con el archivo perfectamente ahí.
 *
 * Los nuevos guardan su `clinic` y van directos. Los VIEJOS no lo dicen, así que
 * se buscan: el nombre lleva marca de tiempo y seis bytes al azar, o sea que es
 * único en toda la instalación y encontrarlo en otra carpeta no es una
 * coincidencia, es el mismo archivo.
 */
const rutaDelAdjunto = (att, clinicIdActiva) => {
  const nombre = path.basename(String(att?.filename || ''));
  if (!nombre) return null;

  const candidatas = [att?.clinic, clinicIdActiva].filter(Boolean).map(String);
  for (const c of candidatas) {
    const p = path.join(FOLLOWUPS_DIR, c, nombre);
    if (fs.existsSync(p)) return p;
  }
  try {
    for (const dir of fs.readdirSync(FOLLOWUPS_DIR)) {
      if (candidatas.includes(dir)) continue;
      const p = path.join(FOLLOWUPS_DIR, dir, nombre);
      if (fs.existsSync(p)) return p;
    }
  } catch (_) {}
  return null;
};

// Se aceptan PDFs e imágenes (ecografías, resultados de laboratorio, fotos, etc.).
const OK_ATTACHMENT_TYPES = [
  'application/pdf',
  'image/jpeg',
  'image/png',
  'image/webp',
  'image/gif',
  'image/heic',
  'image/heif',
];

exports.uploadAttachmentMiddleware = multer({
  storage: followupStorage,
  // SIN TOPE DE TAMAÑO (a petición de la clínica): los documentos que suben —
  // ecografías en alta resolución, exámenes completos escaneados— pasaban de
  // 20 MB y el 413 llegaba sin explicación. El techo real lo pone nginx
  // (`client_max_body_size`) y el disco; multer no vuelve a cortar.
  fileFilter: (req, file, cb) => {
    if (OK_ATTACHMENT_TYPES.includes(file.mimetype)) cb(null, true);
    else cb(new Error('Solo se aceptan archivos PDF o imágenes'));
  },
}).single('file');

/**
 * La cabecera de la hoja MSP guarda su PROPIA copia de la cédula, la dirección y
 * el celular del paciente. Son los mismos datos de contacto que se censuran en
 * la ficha del paciente (ver CONTACT_FIELDS en patientController): esconderlos
 * allí y dejarlos aquí sería no esconderlos.
 *
 * Y POR CAMPO, con las mismas excepciones que allá — es lo que faltaba
 * (sep-2026). A quien atiende se le abrió la CÉDULA en la ficha del paciente
 * porque es lo que distingue a dos homónimos antes de escribir en una historia
 * clínica, pero aquí seguía siendo del administrador: el médico veía el número
 * en la cabecera de la pantalla y el campo «Cédula» de su propia hoja MSP le
 * salía en blanco. Dos respuestas distintas al mismo dato, en la misma página.
 *
 * La correspondencia campo → capacidad es la de `canSeeContactField`: si allí se
 * mueve una, aquí hay que moverla también.
 */
const RECORD_CONTACT_FIELDS = ['cedula', 'direccion', 'celular'];

const RECORD_CONTACT_CAP = {
  cedula: 'patients.cedula',
  direccion: 'patients.address',
  // La cabecera lo llama «celular»; la capacidad, `phone`. Es el mismo número.
  celular: 'patients.phone',
};

/** ¿Puede esta petición ver ESTE campo de la cabecera? */
const puedeVerDatoDeCabecera = (req, campo) =>
  canReq(req, 'patients.contactData') || canReq(req, RECORD_CONTACT_CAP[campo]);

const hideContactData = (record, req) => {
  if (!record || canReq(req, 'patients.contactData')) return record;
  const obj = record.toObject ? record.toObject() : { ...record };
  RECORD_CONTACT_FIELDS.forEach((f) => {
    if (!puedeVerDatoDeCabecera(req, f)) obj[f] = undefined;
  });
  return obj;
};

/**
 * ENFERMERÍA VE LA HISTORIA CLÍNICA ENTERA.
 *
 * Hasta ahora el servidor le recortaba la ficha: de cada seguimiento solo la
 * receta, y sin antecedentes, alergias ni hábitos. La idea era que su trabajo no
 * necesitaba la historia. No era cierto: quien canaliza una vía y mete tres
 * ampollas es justo quien tiene que saber a qué es alérgico el paciente, qué
 * toma ya, qué diagnóstico hay detrás y cómo salieron los signos vitales. El
 * recorte no protegía nada —es la misma clínica y el mismo paciente— y en cambio
 * escondía lo único que puede evitar una reacción.
 *
 * Lo que enfermería sigue SIN poder es REDACTAR la consulta: eso es de quien
 * atiende, y lo defienden las rutas (ver routes/clinicalRecords.js), no un
 * recorte de la respuesta.
 *
 * Los datos de CONTACTO (cédula, dirección, celular) son otra cosa y siguen
 * siendo solo del administrador: los quita `hideContactData`, que no tiene nada
 * que ver con lo clínico.
 *
 * LA EXCEPCIÓN: EL TERAPEUTA (sep-2026). Lo de arriba sigue valiendo para todo
 * el mundo menos para una consulta, la del terapeuta, que la clínica decidió que
 * es privada. No es una vuelta atrás del criterio: aquello se quitó porque el
 * recorte no protegía a nadie y sí escondía lo que evita una reacción; esto se
 * pone porque la información en sí es reservada. Ver `hideTherapyNotes`.
 */

/** El rol cuya consulta es privada. */
const THERAPIST_ROLE = 'terapeuta';
const rolSeguimiento = (req) => req.user?.isSuperAdmin && ['doctor','optica','ginecologia','podologia','odontologia','odontologia_neurofocal','cosmetologia','cardiologia','terapeuta'].includes(req.body?.especialidadVista) ? req.body.especialidadVista : (req.role || '');

/**
 * ¿Esta petición actúa con la GORRA DE TERAPEUTA?
 *
 * Lo hace el terapeuta de oficio, y también el doctor marcado
 * «también terapeuta» (User.alsoTherapist) cuando la pantalla le preguntó con
 * cuál gorra atender y él contestó «terapeuta» (`comoTerapeuta` en el cuerpo,
 * ver el modal de la agenda). Es lo que decide con qué sombrero se sella lo
 * guardado —y con él, quién lo ve después—.
 */
const actuaComoTerapeuta = (req) =>
  rolSeguimiento(req) === THERAPIST_ROLE
  || (!!req?.user?.alsoTherapist && req?.body?.comoTerapeuta === true);

/**
 * ¿Puede esta petición leer las notas del terapeuta?
 *
 * MIRA `req.role` A PELO, y no `canReq`, a propósito: `can()` aplana TODA
 * especialidad médica a la clave 'doctor' (ver utils/permissions.js), así que
 * por esa vía odontología y terapeuta darían exactamente lo mismo y el recorte
 * no recortaría nada.
 *
 * El doctor «también terapeuta» entra aquí SIEMPRE, con cualquiera de sus dos
 * gorras: lo que escribió como terapeuta es SUYO y no se le redacta por haber
 * entrado en modo doctor (sep-2026).
 */
const canReadTherapy = (req) =>
  !!req?.user?.isSuperAdmin || ['admin', 'administrador'].includes(req?.role) || req?.role === THERAPIST_ROLE
  || !!req?.user?.alsoTherapist;

/**
 * QUITA de la ficha lo que escribió el terapeuta.
 *
 * A quien no le corresponde no se le manda un seguimiento a medias: se le manda
 * un TOCÓN —fecha, autor y la frase «Atendido por terapeuta»— para que la
 * historia siga contando que ese día hubo una atención, que es un dato clínico
 * legítimo, sin decir nada de lo que se habló.
 *
 * Y se le quita también `fichaTerapia` entera, que es la otra mitad del secreto.
 *
 * LA EXCEPCIÓN (sep-2026): LA RECETA SÍ SALE cuando la puerta la pide
 * (`{ conReceta: true }`). Es la puerta de la agenda (`by-appointment`): con esa
 * receta cobra y dispensa mostrador, y ENFERMERÍA sabe qué aplicar — el caso que
 * la pidió a gritos: el suero que recetó el terapeuta nacía con su cita para
 * enfermería, y la enfermera reclamaba una cita «sin nada que aplicar» porque el
 * suero vivía dentro del seguimiento privado y llegaba como tocón. Lo que se
 * expone ahí es EXACTAMENTE lo que la hoja de receta imprime —los ítems con sus
 * ampollas y las recomendaciones— y NADA de la consulta: el motivo, el
 * diagnóstico y lo hablado en sesión siguen siendo privados. Las demás puertas
 * (la ficha del paciente, los PDF) no pasan por aquí con receta.
 *
 * Se aplica en la SALIDA, no en la consulta a Mongo: hay siete `res.json` que
 * devuelven la ficha y tres PDF que la leen por su cuenta. Un solo punto de paso
 * es lo único que se puede auditar de un vistazo.
 */
const TEXTO_TOCON = 'Atendido por terapeuta';

const hideTherapyNotes = (record, req, { conReceta = false } = {}) => {
  if (!record || canReadTherapy(req)) return record;
  const obj = record.toObject ? record.toObject() : { ...record };
  obj.fichaTerapia = undefined;
  // Las terapias complementarias son de la misma familia: solo terapeuta y
  // administración las ven.
  obj.terapiasComplementarias = undefined;
  obj.followUps = (obj.followUps || []).map((fu) => {
    if (fu?.createdByRole !== THERAPIST_ROLE) {
      // La FOTO de terapias complementarias que lleva un seguimiento es de la
      // misma familia, aunque la entrada la haya escrito administración: a
      // quien no le corresponde tampoco se le manda.
      return { ...fu, terapiasComplementarias: undefined };
    }
    return {
      _id: fu._id,
      fecha: fu.fecha,
      kind: fu.kind,
      createdBy: fu.createdBy,
      createdByRole: fu.createdByRole,
      createdAt: fu.createdAt,
      // Bandera para que la pantalla lo pinte como lo que es —una atención
      // reservada— y no como una consulta a la que le faltan los campos.
      redacted: true,
      descripcion: TEXTO_TOCON,
      motivoConsulta: TEXTO_TOCON,
      attachments: [],
      diagnosticos: [],
      aplicaciones: [],
      // La RECETA, cuando la puerta que llama la pide: sin ella, como siempre.
      ...(conReceta
        ? {
            recetaItems: fu.recetaItems,
            recomendacionesNoFarmacologicas: fu.recomendacionesNoFarmacologicas,
          }
        : { recetaItems: [] }),
    };
  });
  return obj;
};

/** ¿Este seguimiento es del terapeuta? Para las rutas de PDF, que van por id. */
const esDelTerapeuta = (fu) => fu?.createdByRole === THERAPIST_ROLE;

/**
 * REDACTADO PARA ENFERMERÍA (sep-2026, a petición de la clínica).
 *
 * En los seguimientos, enfermería veía los nombres de los doctores que
 * atendieron al paciente — y no le toca: su trabajo es el suero que va a
 * poner, la hidroterapia marcada por mostrador y los comentarios que
 * recepción dejó escritos. Nada más.
 *
 * Con la redacción activa, cada seguimiento llega recortado a eso:
 *  · las líneas `isSerum` de la receta (con su cuenta de dosis y sus
 *    administraciones, que es donde enfermería anota lo que pone);
 *  · lo que enfermería ya aplicó (`aplicaciones`);
 *  · `observaciones`, que es donde escribieron mostrador/administración;
 *  · su PROPIO parte (kind 'enfermería'), que sale tal cual.
 *
 * Los NOMBRES se van: `createdBy` a null en las consultas médicas, para que la
 * tarjeta diga «Profesional» y no «Dr. Fulano». Es un recorte de SALIDA, igual
 * que `hideTherapyNotes`: lo que no se manda no se puede filtrar.
 */
const esLecturaDeEnfermero = (req) => req?.role === 'enfermero' && !req?.user?.isSuperAdmin;

const redactarParaEnfermero = (record, req) => {
  if (!record || !esLecturaDeEnfermero(req)) return record;
  const obj = record.toObject ? record.toObject() : { ...record };
  obj.followUps = (obj.followUps || []).map((fu) => {
    // El TOCÓN del terapeuta ya es exactamente lo que hay que ver: no se toca.
    if (fu.redacted) return fu;
    const esSuParte = fu.kind === 'enfermeria' || fu.createdByRole === 'enfermero';
    return {
      _id: fu._id,
      fecha: fu.fecha,
      createdAt: fu.createdAt,
      kind: fu.kind,
      createdByRole: fu.createdByRole,
      // El nombre SOLO en el parte de enfermería; en las consultas médicas,
      // ni el del doctor ni su especialidad.
      createdBy: esSuParte ? fu.createdBy : null,
      editedAt: esSuParte ? fu.editedAt : undefined,
      updatedBy: esSuParte ? fu.updatedBy : undefined,
      motivoConsulta: esSuParte ? (fu.motivoConsulta || fu.descripcion || '') : '',
      descripcion: esSuParte ? (fu.descripcion || '') : '',
      recetaItems: (fu.recetaItems || []).filter((it) => it.isSerum),
      aplicaciones: fu.aplicaciones || [],
      observaciones: fu.observaciones || '',
      // Bandera para que la pantalla sepa que es una vista recortada a propósito.
      soloEnfermeria: true,
    };
  });
  return obj;
};

/**
 * FECHA DE UN SEGUIMIENTO PARA IMPRIMIRLA (dd/mm/aaaa).
 *
 * El día se lee en UTC, no en hora local. `addFollowUp` guarda `new Date(fecha)`
 * y un 'YYYY-MM-DD' se convierte en medianoche UTC: leído en Ecuador (UTC-5) eso
 * es el DÍA ANTERIOR a las 19:00, así que una consulta del 5 de enero salía
 * impresa como 4 de enero en la hoja del MSP. Es el mismo criterio que ya usa
 * `appointmentDateTime` para las citas: las dos formas históricas de guardado
 * (medianoche UTC y 12:00 local) caen en el día correcto leídas en UTC.
 */
const fechaDocumento = (d) => {
  if (!d) return '';
  const x = new Date(d);
  if (Number.isNaN(x.getTime())) return '';
  /**
   * Hay DOS formas de fecha guardadas y se leen distinto:
   *
   *  - Medianoche UTC exacta: vino de un 'YYYY-MM-DD' del formulario (el doctor
   *    eligió el día). Se lee en UTC, porque en Ecuador (UTC-5) esa medianoche
   *    es el día ANTERIOR a las 19:00 y la consulta salía fechada un día antes.
   *  - Cualquier otro instante: es un sello de tiempo real (`new Date()` al
   *    guardar sin fecha). Se lee en hora local, porque lo que vale es la hora
   *    de Ecuador: a las 21:46 del 27 ya es día 28 en UTC.
   */
  const esFechaSola =
    x.getUTCHours() === 0 && x.getUTCMinutes() === 0 &&
    x.getUTCSeconds() === 0 && x.getUTCMilliseconds() === 0;
  const dia = esFechaSola ? x.getUTCDate() : x.getDate();
  const mes = (esFechaSola ? x.getUTCMonth() : x.getMonth()) + 1;
  const anio = esFechaSola ? x.getUTCFullYear() : x.getFullYear();
  return `${String(dia).padStart(2, '0')}/${String(mes).padStart(2, '0')}/${anio}`;
};


/**
 * La preparación del suero en una línea: la base y lo que lleva dentro.
 *
 * Es lo que enfermería lee justo antes de pinchar, así que va en el mismo orden
 * en que lo escribió el médico y las cantidades se ponen SIEMPRE, también cuando
 * es una sola: "APIMEL ×1" no se puede confundir; "APIMEL" a secas sí.
 */
const describeSuero = (it) => {
  if (!it?.isSerum) return '';
  const partes = [];
  const vol = it.serumBase?.volumeMl;
  const nombreBase = it.serumBase?.name || SUERO_CLORURO_NOMBRE;
  const componentes = (it.serumComponents || []).filter((c) => c?.name);
  /**
   * EL VOLUMEN ES OPCIONAL, LA BASE NO DESAPARECE POR ELLO.
   *
   * El médico no siempre fija el tamaño de la bolsa —lo decide enfermería con lo
   * que haya en la sala— y antes, sin volumen, el cloruro se caía entero de la
   * receta impresa y del parte: quedaba una lista de ampollas sin decir en qué
   * van diluidas. Sin volumen se nombra la base a secas.
   */
  if (vol) partes.push(`${nombreBase} ${vol} ml`);
  else if (componentes.length) partes.push(nombreBase);
  componentes.forEach((c) => partes.push(`${c.name} ×${c.quantity || 1}`));
  return partes.join(' · ');
};

/**
 * Cruza LO RECETADO con LO QUE ENFERMERÍA DICE QUE PUSO.
 *
 * El paciente puede negarse a una ampolla en el momento: el médico recetó tres y
 * él solo quiere dos. Se recorre siempre la receta —no lo que manda el cliente—
 * para que una ampolla omitida quede registrada como omitida, con su motivo, en
 * vez de desaparecer del parte. Si no viene nada (cliente antiguo, o un suero sin
 * composición) se asume que se puso todo lo recetado, que es lo que pasaba antes.
 *
 * Nunca se acepta poner MÁS de lo recetado: para eso hace falta otra receta, que
 * es la misma línea que ya defiende el tope de dosis.
 */
const cruzaComponentesAplicados = (serumComponents, enviados) => {
  const recetados = Array.isArray(serumComponents) ? serumComponents : [];
  const lista = Array.isArray(enviados) ? enviados : null;
  // Se busca por código; sin código (algo escrito a mano) por nombre.
  const clave = (c) => String(c?.code || '').trim().toUpperCase() || String(c?.name || '').trim().toUpperCase();
  /**
   * Una COLA por clave, no un mapa: si la preparación repite la misma ampolla
   * («APIMEL ×1» y «APIMEL ×2» son dos líneas legítimas) y la lista que llega no
   * viene completa, un mapa haría que las dos filas leyeran la misma casilla y
   * se descontara de más. Cada casilla se consume una sola vez.
   */
  const porClave = new Map();
  (lista || []).forEach((c) => {
    const k = clave(c);
    if (!k) return;
    if (!porClave.has(k)) porClave.set(k, []);
    porClave.get(k).push(c);
  });
  const tomarPorClave = (k) => (porClave.get(k) || []).shift() || null;
  /**
   * Cuando llega la lista COMPLETA se empareja por POSICIÓN, no por código: el
   * cliente la construye a partir de la receta y en el mismo orden. Emparejar
   * solo por código se equivoca cuando la misma ampolla aparece dos veces en la
   * preparación (recetar "APIMEL ×1" y "APIMEL ×2" es legítimo): las dos filas
   * leerían la misma casilla y se descontaría de menos o de más.
   */
  const porPosicion = lista && lista.length === recetados.length;

  return recetados.map((r, i) => {
    const recetada = Number(r.quantity) || 0;
    const enviado = lista ? (porPosicion ? lista[i] : tomarPorClave(clave(r))) : null;
    // Sin lista → se pone todo. Con lista pero sin esta ampolla → no se pone
    // (enfermería la desmarcó), que es justo el caso que había que poder contar.
    let puesta = lista ? Number(enviado?.quantityApplied) : recetada;
    if (!Number.isFinite(puesta) || puesta < 0) puesta = 0;
    puesta = Math.min(puesta, recetada);
    return {
      code: r.code || '',
      name: r.name || '',
      grupo: r.grupo || '',
      quantityPrescribed: recetada,
      quantityApplied: puesta,
      omitReason: puesta < recetada ? String(enviado?.omitReason || '').trim() : '',
      // Inyectada aparte o dentro de la bolsa. Sin dato, en el suero (lo de siempre).
      via: enviado?.via === 'directa' ? 'directa' : 'suero',
    };
  });
};

/**
 * Cómo se aplicó la dosis entera, a partir de lo que se puso de verdad: si todo
 * lo aplicado fue inyectado aparte es 'directa', si hubo de los dos 'mixta'.
 * Lo omitido no cuenta: una ampolla que no entró no dice nada de la vía.
 */
const viaDeLaDosis = (componentes) => {
  const puestas = (componentes || []).filter((c) => Number(c.quantityApplied) > 0);
  if (!puestas.length) return 'suero';
  const directas = puestas.filter((c) => c.via === 'directa').length;
  if (!directas) return 'suero';
  return directas === puestas.length ? 'directa' : 'mixta';
};

/**
 * Devuelve al inventario lo que descontó una dosis que se deshace.
 *
 * Va por `stockMoves` —lo que esa dosis movió de verdad— y no por la receta: si
 * entretanto cambió algo, recalcularlo devolvería a la percha algo que nunca
 * salió de ella.
 */
const devolverComponentesSuero = async ({ clinicId, userId, movimientos, itemName, recordId }) => {
  const InventoryMovement = require('../models/InventoryMovement');
  for (const m of movimientos || []) {
    if (!m?.product || !(m.quantity > 0)) continue;
    try {
      // Por _id, sin filtrar por sucursal: el catálogo es de toda la
      // organización (ver buscaProductoPorCodigo) y es EXACTAMENTE el producto
      // del que salió el stock.
      const prod = await Product.findById(m.product);
      if (!prod || prod.unlimited) continue;
      await require('../utils/kardex').receiveStock({ clinicId, product: prod._id, quantity: m.quantity,
        unitCost: prod.averageCost || prod.purchasePrice || 0, sourceModel: 'ClinicalRecord', sourceRef: recordId || null });
      await InventoryMovement.create({
        clinic: clinicId,
        product: prod._id,
        type: 'entrada',
        quantity: m.quantity,
        balanceAfter: (await require('../utils/kardex').currentStock({ clinicId, product: prod._id })).qty,
        movementDate: new Date(),
        reason: `Reverso de aplicación · suero ${itemName}`.trim(),
        sourceModel: 'ClinicalRecord',
        sourceRef: recordId || null,
        createdBy: userId,
      });
    } catch (e) {
      console.warn('No se pudo devolver al inventario un componente del suero:', e.message);
    }
  }
};

/**
 * Obtiene la ficha clínica de un paciente. Si no existe la crea con datos
 * básicos copiados del paciente.
 */
exports.getOrCreateByPatient = async (req, res) => {
  try {
    const { patientId } = req.params;
    const patient = await Patient.findById(patientId);
    if (!patient) return res.status(404).json({ message: 'Paciente no encontrado' });

    let record = await ClinicalRecord.findOne({
      patient: patientId,
    })
      .populate('followUps.createdBy', 'name')
      // Quién corrigió el seguimiento después de guardarlo, para poder decirlo
      // en la tarjeta («modificado por X»). Sin esto la edición sería invisible.
      .populate('followUps.updatedBy', 'name')
      .populate('createdBy', 'name')
      .populate('updatedBy', 'name');

    if (!record) {
      // Edad calculada
      let edad;
      if (patient.birthDate) {
        const diff = Date.now() - new Date(patient.birthDate).getTime();
        edad = Math.floor(diff / (1000 * 60 * 60 * 24 * 365.25));
      }
      const enBlanco = {
        clinic: req.clinicId,
        patient: patient._id,
        fecha: new Date(),
        nombre: `${patient.firstName} ${patient.lastName}`.trim(),
        direccion: patient.address || '',
        edad: edad ?? 0,
        cedula: patient.cedula,
        celular: patient.phone || '',
        followUps: [],
        createdBy: req.user._id,
      };
      /**
       * EL CALL CENTER SOLO MIRA: no abre historias clínicas.
       *
       * Lee la ficha para contestar al paciente que llama («¿qué me recetaron?»,
       * «¿cuándo fue mi última consulta?»), y consultar a alguien que nunca ha
       * venido no puede dejarle una historia en blanco creada a su nombre. Se le
       * devuelve la ficha vacía sin guardarla: en pantalla se ve igual, y la
       * historia nace cuando la abre quien la escribe.
       */
      if (!puedeEscribirFicha(req)) {
        return res.json(hideContactData(hideTherapyNotes(enBlanco, req), req));
      }
      record = await ClinicalRecord.create(enBlanco);
    }

    res.json(
      hideContactData(
        redactarParaEnfermero(
          hideTherapyNotes(record, req, { conReceta: req.query?.conReceta === 'true' }),
          req
        ),
        req
      )
    );
  } catch (error) {
    res
      .status(500)
      .json({ message: 'Error al obtener ficha clínica', error: error.message });
  }
};

exports.updateByPatient = async (req, res) => {
  try {
    const { patientId } = req.params;
    const patient = await Patient.findById(patientId);
    if (!patient) return res.status(404).json({ message: 'Paciente no encontrado' });

    const allowed = [
      'fecha',
      'nombre',
      'direccion',
      'edad',
      'cedula',
      'celular',
      // Antecedentes patológicos MSP (C personales / D familiares) + datos relevantes.
      'patologicosPersonales',
      'patologicosFamiliares',
      'datosRelevantes',
      'datosRelevantesFamiliares',
      // Antecedentes que la hoja MSP amontona en un renglón y que aquí son tres
      // preguntas distintas, más los hábitos.
      'antecedentesQuirurgicos',
      'antecedentesMedicamentos',
      'alergias',
      'habitosDetalle',
    ];
    const update = { updatedBy: req.user._id };
    for (const k of allowed) {
      if (req.body[k] !== undefined) update[k] = req.body[k];
    }
    // Los hábitos SÍ se sanean (los antecedentes MSP vienen de siempre sin
    // sanear): solo claves del catálogo y solo las que dicen algo, para que no
    // entren casillas inventadas ni nueve filas vacías por ficha.
    if (req.body.habitos !== undefined) {
      update.habitos = (Array.isArray(req.body.habitos) ? req.body.habitos : [])
        .filter((c) => c && HABITOS_KEYS.includes(c.key))
        .map((c) => ({ key: String(c.key), marked: !!c.marked, detail: String(c.detail || '').trim() }))
        .filter((c) => c.marked || c.detail);
    }
    // Quien no ve cédula/dirección/celular tampoco los guarda: su formulario los
    // recibe vacíos y un guardado cualquiera los borraría de la hoja MSP. Va
    // campo a campo, igual que el censor de la lectura: el médico ve la cédula
    // (y por tanto la conserva al guardar) pero no la dirección.
    RECORD_CONTACT_FIELDS.forEach((f) => {
      if (!puedeVerDatoDeCabecera(req, f)) delete update[f];
    });

    /**
     * LA FICHA DEL TERAPEUTA, que va aparte.
     *
     * Solo la escribe él. La regla es la misma que con los datos de contacto:
     * quien no la VE tampoco la GUARDA, porque su formulario la recibe recortada
     * (`hideTherapyNotes`) y un guardado cualquiera la dejaría en blanco.
     */
    if (req.body.fichaTerapia !== undefined && canReadTherapy(req)) {
      const ficha = sanitizeFichaTerapia(req.body.fichaTerapia);
      if (ficha !== undefined) {
        update.fichaTerapia = { ...ficha, updatedBy: req.user._id, updatedAt: new Date() };
      }
    }

    /**
     * LAS TERAPIAS COMPLEMENTARIAS, igual que la ficha del terapeuta: solo las
     * escribe él (o administración), y quien no las ve tampoco las guarda.
     */
    if (req.body.terapiasComplementarias !== undefined && canReadTherapy(req)) {
      const tcs = sanitizeTerapiasComplementarias(req.body.terapiasComplementarias);
      if (tcs !== undefined) {
        update.terapiasComplementarias = { ...tcs, updatedBy: req.user._id, updatedAt: new Date() };
      }
    }

    /**
     * LA ENTRADA DEL HISTORIAL (sep-2026).
     *
     * Guardar terapias complementarias YA NO solo sobrescribe el plan de la
     * ficha: como un seguimiento, empuja una ENTRADA NUEVA al historial con
     * fecha, autor y la foto de lo que se guardó esa sesión. Así el historial
     * acumula sesiones en vez de solo mostrar la última versión del plan.
     */
    const updateDoc = {
      $set: update,
      // `clinic` va en el $setOnInsert porque ya no está en el filtro y el
      // esquema lo exige: es DÓNDE SE ABRIÓ la ficha, y solo se escribe si esta
      // llamada es la que la crea.
      $setOnInsert: { createdBy: req.user._id, clinic: req.clinicId },
    };
    if (update.terapiasComplementarias !== undefined) {
      // La firma de «quién guardó el plan» es de la ficha, no de la foto.
      const { updatedBy: _quien, updatedAt: _cuando, ...tcsFoto } = update.terapiasComplementarias;
      updateDoc.$push = {
        followUps: {
          fecha: new Date(),
          descripcion: 'Terapias complementarias',
          motivoConsulta: 'Terapias complementarias',
          terapiasComplementarias: tcsFoto,
          createdBy: req.user._id,
          // Con qué sombrero se escribió: el censor de lectura (`hideTherapyNotes`)
          // se apoya en esto para reservar la entrada. Un doctor «también
          // terapeuta» que guarda desde el modal como terapeuta firma igual.
          createdByRole: actuaComoTerapeuta(req) ? THERAPIST_ROLE : rolSeguimiento(req),
        },
      };
    }

    const record = await ClinicalRecord.findOneAndUpdate(
      { patient: patientId },
      updateDoc,
      { new: true, upsert: true, runValidators: true }
    );

    /**
     * LA CITA SE CIERRA AQUÍ TAMBIÉN (sep-2026, a petición del terapeuta).
     *
     * «Guardar terapias complementarias» es el paso final de SU consulta: si la
     * pestaña se abrió desde una cita (`appointmentId`), el guardado cierra EL
     * TURNO de quien guardó —enlazado a la entrada del historial que acaba de
     * empujarse— con la MISMA lógica y los mismos avisos que un seguimiento
     * (ver `avanzarTurnoDeCita`). Antes la cita se quedaba abierta en la agenda
     * aunque el trabajo ya estaba guardado, y mostrador tenía que cerrarla a mano.
     *
     * Si algo falla, el guardado NO se deshace: el cierre de la cita no puede
     * tumbar la escritura de la ficha.
     */
    let siguienteTurno = null;
    if (update.terapiasComplementarias !== undefined && req.body.appointmentId) {
      try {
        const entradaNueva = (record.followUps || []).slice(-1)[0];
        siguienteTurno = (await avanzarTurnoDeCita({
          req,
          appointmentId: req.body.appointmentId,
          patientId,
          followUpId: entradaNueva?._id,
        }))?.siguienteTurno || null;
      } catch (cerrito) {
        console.error('[updateByPatient] no se pudo cerrar la cita:', cerrito?.message || cerrito);
      }
    }

    // `nextTurn` deja que la pantalla diga "pasa a X" en vez de dar la cita por
    // terminada cuando no lo está (igual que `addFollowUp`).
    const visible = hideContactData(hideTherapyNotes(record, req), req);
    res.json(
      siguienteTurno
        ? { ...(visible.toObject ? visible.toObject() : visible), nextTurn: siguienteTurno }
        : visible
    );
  } catch (error) {
    res
      .status(500)
      .json({ message: 'Error al actualizar ficha clínica', error: error.message });
  }
};

/**
 * SANEADORES de las secciones del seguimiento.
 *
 * Viven fuera de `addFollowUp` porque GUARDAR y EDITAR un seguimiento tienen que
 * limpiar los datos exactamente igual. Cuando estaban dentro del controlador, la
 * unica forma de reutilizarlos era copiarlos — y una copia de 340 lineas se queda
 * desactualizada el dia que alguien anade un campo a una especialidad.
 *
 * Son funciones PURAS: no leen `req` ni la base. Lo que no este en el catalogo no
 * se guarda.
 */
// --- Saneadores de las secciones MSP (solo se guardan claves con contenido) ---
const sanitizeChecks = (arr) =>
  (Array.isArray(arr) ? arr : [])
    .filter((c) => c && c.key)
    .map((c) => ({ key: String(c.key), marked: !!c.marked, detail: String(c.detail || '').trim() }));
const sanitizeExamen = (ex) => {
  if (!ex || typeof ex !== 'object') return undefined;
  return {
    regional: sanitizeChecks(ex.regional),
    sistemico: sanitizeChecks(ex.sistemico),
    hallazgos: String(ex.hallazgos || '').trim(),
  };
};
const sanitizeDiagnosticos = (arr) =>
  (Array.isArray(arr) ? arr : [])
    .filter((d) => d && (String(d.descripcion || '').trim() || String(d.cie || '').trim()))
    .slice(0, 6)
    .map((d) => {
      const cie = String(d.cie || '').trim().toUpperCase();
      return {
        descripcion: String(d.descripcion || '').trim(),
        cie,
        // Si el cliente no mandó el nombre del código, se toma del catálogo.
        cieDescripcion: String(d.cieDescripcion || '').trim() || describeCie10(cie),
        presuntivo: !!d.presuntivo,
        definitivo: !!d.definitivo,
      };
    });

// Saneador de los datos ginecológicos: solo persiste lo que llega con contenido.
const sanitizeGineco = (g) => {
  if (!g || typeof g !== 'object') return undefined;
  const numOrNull = (v) => (v === '' || v == null || isNaN(Number(v)) ? null : Number(v));
  const met = g.metodosAnticonceptivos || {};
  const pap = g.pap || {};
  const toma = pap.toma || {};
  const cp = g.controlPrenatal || {};
  const gpac = g.gpac || {};
  // El esquema exige min:0; un negativo por API tumbaría TODO el seguimiento
  // con un error de validación, así que aquí se descarta y punto.
  const pesoPre = numOrNull(g.pesoPreconcepcional);
  return {
    fum: g.fum ? new Date(g.fum) : null,
    gpac: {
      gestas: numOrNull(gpac.gestas),
      partos: numOrNull(gpac.partos),
      abortos: numOrNull(gpac.abortos),
      cesareas: numOrNull(gpac.cesareas),
    },
    embarazoActual: typeof g.embarazoActual === 'boolean' ? g.embarazoActual : null,
    pesoPreconcepcional: pesoPre != null && pesoPre >= 0 ? pesoPre : null,
    metodosAnticonceptivos: {
      hormonal: !!met.hormonal,
      barrera: !!met.barrera,
      diu: !!met.diu,
      otro: !!met.otro,
      otroDetalle: String(met.otroDetalle || '').trim(),
    },
    pap: {
      tipo: ['previo', 'primera_vez'].includes(pap.tipo) ? pap.tipo : '',
      toma: {
        exocervical: !!toma.exocervical,
        endocervical: !!toma.endocervical,
        otros: !!toma.otros,
        otrosDetalle: String(toma.otrosDetalle || '').trim(),
      },
    },
    controlPrenatal: {
      signosVitalesScore: g.embarazoActual === true ? String(cp.signosVitalesScore || '').trim() : '',
      scoreMama: g.embarazoActual === true ? sanitizeScoreMama(cp.scoreMama) : null,
      bebePosicion: String(cp.bebePosicion || '').trim(),
      actividadCardiaca: String(cp.actividadCardiaca || '').trim(),
    },
  };
};

/**
 * SCORE MAMÁ. Los puntajes y el total se RECALCULAN aquí a partir de los
 * valores medidos: lo que mande el navegador se ignora. Es un puntaje que
 * decide si se activa la clave obstétrica — no puede depender de que el
 * cliente esté actualizado ni de que nadie toque la petición.
 */
const sanitizeScoreMama = (sm) => {
  if (!sm || typeof sm !== 'object') return undefined;
  const numOrNull = (v) => (v === '' || v == null || isNaN(Number(v)) ? null : Number(v));
  const medidos = {};
  for (const key of SCORE_MAMA_NUMERICOS_KEYS) medidos[key] = numOrNull(sm[key]);
  medidos.conciencia = SCORE_MAMA_CONCIENCIA.some((o) => o.key === sm.conciencia) ? sm.conciencia : '';
  medidos.proteinuria = SCORE_MAMA_PROTEINURIA.some((o) => o.key === sm.proteinuria) ? sm.proteinuria : '';
  const { puntajes, total } = calcularScoreMama(medidos);
  return { ...medidos, puntajes, total };
};

// --- Saneadores de las fichas por especialidad ---
// Regla común: el catálogo manda. Solo se guardan claves que existan en
// server/constants/specialtyCatalogs.js y opciones dentro de su lista; lo que
// no cuadra se descarta en silencio en vez de romper la validación de mongoose.
const txt = (v) => String(v ?? '').trim();
const pick = (v, options) => (options.includes(v) ? v : '');
// null si no es un número de verdad ('' , 'abc', NaN, Infinity). El que llama
// decide si eso descarta el dato entero o solo ese campo.
const num = (v) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};
const checksIn = (arr, allowedKeys) =>
  sanitizeChecks(arr).filter((c) => allowedKeys.includes(c.key));

const sanitizePodologia = (p) => {
  if (!p || typeof p !== 'object') return undefined;
  const hg = p.hallazgosGenerales || {};
  const vn = p.vascularNeurologica || {};
  const ev = p.evaluacion || {};
  return {
    exploracion: (Array.isArray(p.exploracion) ? p.exploracion : [])
      .filter(r => r && PODOLOGIA_EXAMEN_GRUPOS.some(g => g.options.some(o => o.key === r.key)))
      .map(r => ({ key: r.key, derecho: r.derecho === true, izquierdo: r.izquierdo === true, detalle: txt(r.detalle) })),
    complementarios: (Array.isArray(p.complementarios) ? p.complementarios : [])
      .filter(r => r && PODOLOGIA_COMPLEMENTARIOS.some(o => o.key === r.key))
      .map(r => ({ key: r.key, resultado: txt(r.resultado) })),
    lesiones: (Array.isArray(p.lesiones) ? p.lesiones : [])
      .filter(r => r && ['derecho', 'izquierdo'].includes(r.pie) && ['dorso', 'planta'].includes(r.vista)
        && typeof r.x === 'number' && typeof r.y === 'number' && Number.isFinite(r.x) && Number.isFinite(r.y)
        && r.x >= 0 && r.x <= 100 && r.y >= 0 && r.y <= 100)
      .map(r => ({ pie: r.pie, vista: r.vista, x: r.x, y: r.y, descripcion: txt(r.descripcion) })),
    tratamientoEvolucion: txt(p.tratamientoEvolucion),
    hallazgosGenerales: {
      piel: txt(hg.piel),
      unas: txt(hg.unas),
      hidratacion: txt(hg.hidratacion),
      temperatura: txt(hg.temperatura),
      coloracion: txt(hg.coloracion),
      edema: typeof hg.edema === 'boolean' ? hg.edema : null,
      otros: txt(hg.otros),
    },
    vascularNeurologica: {
      pulsoPedio: pick(vn.pulsoPedio, PODOLOGIA_PULSO_OPCIONES),
      pulsoTibialPosterior: pick(vn.pulsoTibialPosterior, PODOLOGIA_PULSO_OPCIONES),
      llenadoCapilar: txt(vn.llenadoCapilar),
      sensibilidadMonofilamento: pick(vn.sensibilidadMonofilamento, PODOLOGIA_SENSIBILIDAD_OPCIONES),
      reflejos: pick(vn.reflejos, PODOLOGIA_REFLEJOS_OPCIONES),
    },
    evaluacion: {
      piel: txt(ev.piel),
      unas: txt(ev.unas),
      pulsos: txt(ev.pulsos),
      sensibilidad: txt(ev.sensibilidad),
      calzado: txt(ev.calzado),
      marcha: txt(ev.marcha),
    },
    hallazgos: checksIn(p.hallazgos, PODOLOGIA_HALLAZGOS_KEYS),
    hallazgosDetalle: txt(p.hallazgosDetalle),
  };
};

/**
 * Ficha cardiológica. Los antecedentes son de TRES estados (sí / no / sin
 * consignar): solo se guarda el que trae un booleano de verdad, para no
 * convertir "no preguntado" en "el paciente dice que no".
 */
const sanitizeCardiologia = (c) => {
  if (!c || typeof c !== 'object') return undefined;
  const numOrNull = (v) => (v === '' || v == null || isNaN(Number(v)) ? null : Number(v));
  const ecg = c.electrocardiograma || {};
  const est = c.estudios || {};
  const plan = c.plan || {};
  const estudios = {};
  for (const key of CARDIOLOGIA_ESTUDIOS_KEYS) estudios[key] = txt(est[key]);
  return {
    antecedentes: (Array.isArray(c.antecedentes) ? c.antecedentes : [])
      .filter((a) => a && CARDIOLOGIA_ANTECEDENTES_KEYS.includes(a.key) && typeof a.value === 'boolean')
      .map((a) => ({ key: a.key, value: a.value })),
    antecedentesOtros: txt(c.antecedentesOtros),
    alergias: txt(c.alergias),
    medicacionActual: txt(c.medicacionActual),
    electrocardiograma: {
      ritmo: txt(ecg.ritmo),
      fc: numOrNull(ecg.fc),
      hallazgos: txt(ecg.hallazgos),
    },
    estudios,
    plan: {
      estudiosSolicitados: txt(plan.estudiosSolicitados),
      proximoControl: txt(plan.proximoControl),
    },
  };
};

/**
 * La consulta del TERAPEUTA: los cinco elementos, los cuatro cuadrantes y el
 * plan. Como el resto, devuelve `undefined` si no viene — así editar un
 * seguimiento sin mandar la sección no la borra.
 */
const sanitizeTerapia = (t) => {
  if (!t || typeof t !== 'object') return undefined;
  const foda = t.foda || {};
  const cuadrantes = {};
  for (const key of TERAPIA_FODA_KEYS) cuadrantes[key] = txt(foda[key]);
  return {
    // Solo los elementos del catálogo, y solo los que tienen algo escrito: un
    // elemento en blanco no es un hallazgo, es un hueco.
    elementos: (Array.isArray(t.elementos) ? t.elementos : [])
      .filter((e) => e && TERAPIA_ELEMENTOS_KEYS.includes(e.key) && txt(e.texto))
      .map((e) => ({ key: e.key, texto: txt(e.texto) })),
    // Las flechas que dibujó él sobre el esquema. Coordenadas del lienzo
    // (141 × 100): se aceptan con holgura porque un trazo puede salirse un
    // poco del borde, pero no cualquier número — esto se vuelve a pintar.
    flechas: (Array.isArray(t.flechas) ? t.flechas : [])
      .map((f) => ({
        x1: num(f?.x1), y1: num(f?.y1), x2: num(f?.x2), y2: num(f?.y2),
        tipo: f?.tipo === 'apoyo' ? 'apoyo' : 'control',
      }))
      .filter((f) => [f.x1, f.y1, f.x2, f.y2].every((n) => n !== null && n >= -50 && n <= 200))
      .slice(0, 60),
    foda: cuadrantes,
    plan: txt(t.plan),
  };
};

/**
 * LAS TERAPIAS COMPLEMENTARIAS, a nivel de FICHA del paciente (su propia
 * pestaña, no dentro de un seguimiento): es un plan que se mantiene y evoluciona
 * entre sesiones.
 *
 *  · Biomagnetismo: cuatro textos.
 *  · Terapia floral: el Mapa Floral valida su fila contra el CATÁLOGO — una
 *    fila entra si su nombre corresponde a una flor de Bach (sin tildes ni
 *    mayúsculas) o si trae un número del sistema (1–39). El nombre que se
 *    guarda es el OFICIAL del catálogo, no el que tecleó: «sausaje» no entra
 *    y «SAUCE» se guarda «Willow – Sauce». Máximo 39 filas (una por flor).
 *  · Masaje terapéutico: la hoja de sesión, con la presión dentro de las tres
 *    que pide la hoja (suave / moderada / profunda).
 *
 * Devuelve `undefined` si no viene: un guardado de la ficha que no toque esta
 * pestaña no la borra.
 */
const sanitizeTerapiasComplementarias = (t) => {
  if (!t || typeof t !== 'object') return undefined;
  const florPlana = (s) => String(s || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    // El nombre que manda la pantalla lleva el guion largo del catálogo
    // («Willow – Sauce»): se normaliza a guion corto para casar siempre.
    .replace(/[\u2013\u2014]/g, '-')
    .replace(/\s+/g, ' ')
    .trim();
  const floresPorNombre = new Map(
    TERAPIA_FLORES.flatMap((f) => [
      [florPlana(f.en), f],
      [florPlana(f.es), f],
      // El nombre completo tal como lo escribe la tabla (ver MapaFloralTabla).
      [florPlana(`${f.en} - ${f.es}`), f],
    ])
  );
  const floresPorNumero = new Map(TERAPIA_FLORES.map((f) => [String(f.n), f]));
  const mapaFloral = (Array.isArray(t.terapiaFloral?.mapaFloral) ? t.terapiaFloral.mapaFloral : [])
    .map((fila) => {
      const numeroTxt = txt(fila?.numero);
      const nombreTxt = txt(fila?.nombre);
      // El NÚMERO manda si resuelve: es el identificador del sistema de Bach.
      const flor = floresPorNumero.get(numeroTxt.replace(/[^\d]/g, '')) || floresPorNombre.get(florPlana(nombreTxt));
      if (!flor) return null;
      return { numero: String(flor.n), nombre: `${flor.en} – ${flor.es}` };
    })
    .filter(Boolean)
    .slice(0, 39);
  const tf = t.terapiaFloral || {};
  const bm = t.biomagnetismo || {};
  const mj = t.masajeTerapeutico || {};
  return {
    biomagnetismo: {
      objetivo: txt(bm.objetivo),
      protocoloSeleccionado: txt(bm.protocoloSeleccionado),
      sesionesEstimadas: txt(bm.sesionesEstimadas),
      protocoloParSeleccionado: txt(bm.protocoloParSeleccionado),
    },
    terapiaFloral: {
      mapaFloral,
      objetivoFormula: txt(tf.objetivoFormula),
      afirmacionTerapeutica: txt(tf.afirmacionTerapeutica),
      tareasTerapia: txt(tf.tareasTerapia),
    },
    masajeTerapeutico: {
      zonaTrabajada: txt(mj.zonaTrabajada),
      tensionInicial: txt(mj.tensionInicial),
      tecnicaUtilizada: txt(mj.tecnicaUtilizada),
      presion: pick(String(mj.presion ?? '').toLowerCase(), TERAPIA_MASAJE_PRESIONES),
      aceiteUtilizado: txt(mj.aceiteUtilizado),
      aromaterapia: txt(mj.aromaterapia),
      floresApoyo: txt(mj.floresApoyo),
      tiempo: txt(mj.tiempo),
      respuestaInmediata: txt(mj.respuestaInmediata),
      tensionFinal: txt(mj.tensionFinal),
      observaciones: txt(mj.observaciones),
      recomendaciones: txt(mj.recomendaciones),
      proximaSesion: txt(mj.proximaSesion),
    },
  };
};

/**
 * La FICHA del terapeuta (no el seguimiento). Misma forma que los antecedentes
 * de la hoja MSP, más la tabla de hábitos por nivel.
 */
const sanitizeFichaTerapia = (f) => {
  if (!f || typeof f !== 'object') return undefined;
  return {
    patologicosPersonales: sanitizeChecks(f.patologicosPersonales),
    patologicosFamiliares: sanitizeChecks(f.patologicosFamiliares),
    datosRelevantes: txt(f.datosRelevantes),
    datosRelevantesFamiliares: txt(f.datosRelevantesFamiliares),
    antecedentesQuirurgicos: txt(f.antecedentesQuirurgicos),
    antecedentesMedicamentos: txt(f.antecedentesMedicamentos),
    alergias: txt(f.alergias),
    habitos: (Array.isArray(f.habitos) ? f.habitos : [])
      .filter((h) => h && TERAPIA_HABITOS_FILAS_KEYS.includes(String(h.fila)))
      .map((h) => ({
        fila: String(h.fila),
        // El nivel es UNO de los tres, o ninguno. Cualquier otra cosa se cae.
        nivel: pick(String(h.nivel ?? ''), TERAPIA_HABITOS_NIVELES),
        diario: txt(h.diario),
      }))
      // Una fila sin nivel y sin nota no aporta nada: no se guarda.
      .filter((h) => h.nivel || h.diario),
    habitosDetalle: txt(f.habitosDetalle),
  };
};

/**
 * Estado de UNA cara. Solo valen los estados de ámbito 'cara' (pintar
 * "extracción indicada" en la cara mesial no significaría nada).
 *
 * Acepta además el formato ANTIGUO, en el que las caras eran booleanas y el
 * estado vivía solo en la pieza: un `true` heredaba el estado del diente. Así
 * un odontograma guardado antes del rediseño se sigue leyendo igual.
 */
const caraEstado = (v, estadoPieza) => {
  if (v === true || v === 'true') {
    // Una cara marcada en el formato viejo solo puede heredar el estado de su
    // pieza si ese estado es de cara. Si no lo es (extracción indicada,
    // ausente, corona…), NO se inventa nada: esto es una historia clínica y
    // rellenarla con "caries" sería escribir un diagnóstico que nadie puso.
    // La cara queda sin estado; el símbolo de la pieza se conserva aparte.
    return ODONTOGRAMA_ESTADOS_CARA_KEYS.includes(estadoPieza) ? estadoPieza : '';
  }
  if (v === false || v === 'false') return '';
  // `marcaValida` y no un `includes` a secas: la marca puede traer pegado el
  // color que eligió el odontólogo ('caries:azul'), y ese texto no figura en
  // la lista blanca de claves. Sin esto el servidor tiraba la marca EN
  // SILENCIO y el odontólogo creía que la había guardado.
  return marcaValida(v, ODONTOGRAMA_ESTADOS_CARA_KEYS);
};

const sanitizeOdontologia = (o) => {
  if (!o || typeof o !== 'object') return undefined;
  const dientes = (Array.isArray(o.odontograma) ? o.odontograma : [])
    .filter((d) => d && ODONTOGRAMA_PIEZAS.includes(String(d.diente)))
    .map((d) => {
      const caras = d.caras || {};
      const estado = marcaValida(d.estado, ODONTOGRAMA_ESTADOS_KEYS);
      return {
        diente: String(d.diente),
        estado,
        caras: {
          vestibular: caraEstado(caras.vestibular, estado),
          lingual: caraEstado(caras.lingual, estado),
          mesial: caraEstado(caras.mesial, estado),
          distal: caraEstado(caras.distal, estado),
          oclusal: caraEstado(caras.oclusal, estado),
        },
        recesion: pick(d.recesion, ODONTOGRAMA_GRADOS),
        movilidad: pick(d.movilidad, ODONTOGRAMA_GRADOS),
        nota: txt(d.nota),
      };
    })
    // Una pieza sin nada marcado no aporta nada: no se guarda.
    .filter((d) => d.estado || d.nota || d.recesion || d.movilidad || Object.values(d.caras).some(Boolean));
  // Una misma pieza no puede ir dos veces: gana la última marca recibida.
  const porDiente = new Map(dientes.map((d) => [d.diente, d]));

  // Sección 7: una fila por sextante, y la pieza tiene que ser una de las tres
  // que la hoja ofrece para ese sextante.
  const higiene = (Array.isArray(o.higieneOral) ? o.higieneOral : [])
    .map((f) => {
      const def = HIGIENE_ORAL_FILAS.find((x) => x.key === String(f?.fila));
      if (!def) return null;
      return {
        fila: def.key,
        pieza: pick(f.pieza, def.piezas),
        placa: pick(f.placa, HIGIENE_ORAL_INDICES[0].valores),
        calculo: pick(f.calculo, HIGIENE_ORAL_INDICES[1].valores),
        gingivitis: pick(f.gingivitis, HIGIENE_ORAL_INDICES[2].valores),
      };
    })
    .filter((f) => f && (f.pieza || f.placa || f.calculo || f.gingivitis));
  const porFila = new Map(higiene.map((f) => [f.fila, f]));

  // Los índices CPO/ceo son conteos de piezas: enteros de 0 a 52. Se valida
  // con expresión regular y no con parseInt, que aceptaba '3.9' como 3 y
  // '5abc' como 5: un conteo mal tecleado se guardaba distinto y en silencio.
  const conteo = (v) => {
    const s = String(v ?? '').trim();
    if (!/^\d{1,2}$/.test(s)) return '';
    const n = Number(s);
    return n <= ODONTOGRAMA_PIEZAS.length ? String(n) : '';
  };
  const cpo = o.cpo || {};
  const ceo = o.ceo || {};

  return {
    odontograma: ODONTOGRAMA_PIEZAS.filter((p) => porDiente.has(p)).map((p) => porDiente.get(p)),
    higieneOral: HIGIENE_ORAL_FILAS_KEYS.filter((k) => porFila.has(k)).map((k) => porFila.get(k)),
    enfermedadPeriodontal: pick(o.enfermedadPeriodontal, ENFERMEDAD_PERIODONTAL_KEYS),
    maloclusion: pick(o.maloclusion, MALOCLUSION_KEYS),
    fluorosis: pick(o.fluorosis, FLUOROSIS_KEYS),
    cpo: { c: conteo(cpo.c), p: conteo(cpo.p), o: conteo(cpo.o) },
    ceo: { c: conteo(ceo.c), e: conteo(ceo.e), o: conteo(ceo.o) },
    observaciones: txt(o.observaciones),
  };
};

const sanitizeCosmetologia = (c) => {
  if (!c || typeof c !== 'object') return undefined;
  const de = c.datosEsteticos || {};
  const ev = c.evaluacion || {};
  const hi = c.higiene || {};
  const ca = c.cabello || {};
  const tr = ca.tratamientos || {};
  const cc = c.cueroCabelludo || {};
  const pr = c.procedimiento || {};
  const hiperKeys = COSMETOLOGIA_HIPERPIGMENTACION.map((z) => z.key);
  const optionsOf = (catalog, key) => catalog.find((f) => f.key === key)?.options || [];
  return {
    datosEsteticos: {
      tratamientosEsteticos: txt(de.tratamientosEsteticos),
      autotratamientos: txt(de.autotratamientos),
      cosmeticosUsoActual: txt(de.cosmeticosUsoActual),
    },
    evaluacion: {
      fototipo: pick(ev.fototipo, COSMETOLOGIA_FOTOTIPOS),
      glogau: pick(ev.glogau, COSMETOLOGIA_GLOGAU),
      rosacea: pick(ev.rosacea, COSMETOLOGIA_ROSACEA),
      biotipo: checksIn(ev.biotipo, COSMETOLOGIA_BIOTIPOS_KEYS),
      arrugas: checksIn(ev.arrugas, COSMETOLOGIA_ARRUGAS_KEYS),
      acne: checksIn(ev.acne, COSMETOLOGIA_ACNE_KEYS),
      lesionesElementales: checksIn(ev.lesionesElementales, COSMETOLOGIA_LESIONES_KEYS),
      hiperpigmentaciones: (Array.isArray(ev.hiperpigmentaciones) ? ev.hiperpigmentaciones : [])
        .filter((z) => z && hiperKeys.includes(z.key))
        .map((z) => ({
          key: String(z.key),
          marked: !!z.marked,
          derecho: !!z.derecho,
          izquierdo: !!z.izquierdo,
        }))
        .filter((z) => z.marked || z.derecho || z.izquierdo),
      deshidratacionFacial: pick(ev.deshidratacionFacial, COSMETOLOGIA_DESHIDRATACION),
      bioestimulacion: txt(ev.bioestimulacion),
      nutricionDermica: txt(ev.nutricionDermica),
      observaciones: txt(ev.observaciones),
    },
    higiene: {
      frecuenciaLavado: txt(hi.frecuenciaLavado),
      shampoo: txt(hi.shampoo),
      acondicionador: txt(hi.acondicionador),
      otros: txt(hi.otros),
    },
    cabello: {
      longitud: pick(ca.longitud, optionsOf(COSMETOLOGIA_CABELLO, 'longitud')),
      forma: pick(ca.forma, optionsOf(COSMETOLOGIA_CABELLO, 'forma')),
      calibre: pick(ca.calibre, optionsOf(COSMETOLOGIA_CABELLO, 'calibre')),
      densidad: pick(ca.densidad, optionsOf(COSMETOLOGIA_CABELLO, 'densidad')),
      elasticidad: pick(ca.elasticidad, optionsOf(COSMETOLOGIA_CABELLO, 'elasticidad')),
      color: pick(ca.color, optionsOf(COSMETOLOGIA_CABELLO, 'color')),
      tratamientos: {
        alisados: !!tr.alisados,
        planchas: !!tr.planchas,
        secadores: !!tr.secadores,
      },
    },
    cueroCabelludo: {
      tipo: pick(cc.tipo, optionsOf(COSMETOLOGIA_CUERO_CABELLUDO, 'tipo')),
      glandulaSebacea: pick(cc.glandulaSebacea, optionsOf(COSMETOLOGIA_CUERO_CABELLUDO, 'glandulaSebacea')),
      sensibilidad: pick(cc.sensibilidad, optionsOf(COSMETOLOGIA_CUERO_CABELLUDO, 'sensibilidad')),
      movilidad: pick(cc.movilidad, optionsOf(COSMETOLOGIA_CUERO_CABELLUDO, 'movilidad')),
    },
    fibraCapilar: checksIn(c.fibraCapilar, COSMETOLOGIA_FIBRA_CAPILAR_KEYS),
    afeccionesCuero: checksIn(c.afeccionesCuero, COSMETOLOGIA_AFECCIONES_CUERO_KEYS),
    procedimiento: {
      procedimiento: txt(pr.procedimiento),
      productos: txt(pr.productos),
      apoyoDomiciliario: txt(pr.apoyoDomiciliario),
    },
  };
};

/**
 * La ficha de ODONTOLOGÍA NEUROFOCAL (rol 'odontologia_neurofocal').
 *
 * Es distinta a la de odontología: el examen físico va ÓRGANO POR ÓRGANO y el
 * odontograma FILA POR FILA (los cuadros de la fila son de muestra y el texto
 * de al lado es la indicación). Como en el resto de saneadores, una fila sin
 * texto no es un hallazgo, es un hueco, y lo que no esté en el catálogo no se
 * guarda. Devuelve `undefined` si no viene la sección.
 */
const sanitizeOdontologiaNeurofocal = (o) => {
  if (!o || typeof o !== 'object') return undefined;
  return {
    organos: (Array.isArray(o.organos) ? o.organos : [])
      .filter((x) => x && ORGANOS_NEUROFOCAL_KEYS.includes(x.organo) && txt(x.texto))
      .map((x) => ({ organo: String(x.organo), texto: txt(x.texto) })),
    hallazgos: txt(o.hallazgos),
    dientes: (Array.isArray(o.dientes) ? o.dientes : [])
      .filter((x) => x && ODONTO_NEUROFOCAL_FILAS_KEYS.includes(x.fila) && txt(x.texto))
      .map((x) => ({ fila: String(x.fila), texto: txt(x.texto) })),
    observaciones: txt(o.observaciones),
  };
};

/**
 * AVANCE DE TURNO AL GUARDAR, compartido (sep-2026).
 *
 * Vivía solo en `addFollowUp`; ahora lo llaman también las terapias
 * complementarias (`updateByPatient`), que cierran la cita IGUAL que un
 * seguimiento — con la MISMA regla: se cierra EL TURNO de quien guardó, y solo
 * el último turno deja la cita completada. Una copia de 80 líneas en dos
 * controladores se queda desactualizada el día que alguien toque una de las
 * dos, así que la lógica vive aquí y los dos la llaman.
 *
 * Devuelve `siguienteTurno` ({ kind, user }) para que la pantalla diga
 * «pasa a X» en vez de dar la cita por terminada cuando no lo está, o `null`
 * si la cita no existe (en esa sucursal) o ya no está abierta.
 */
const avanzarTurnoDeCita = async ({ req, appointmentId, patientId, followUpId }) => {
  const Appointment = require('../models/Appointment');
  const { completarTurno } = require('../utils/appointmentTurns');
  const { atiendePacientes } = require('../constants/roles');
  const { sucursalesVisibles } = require('../utils/clinicScope');
  /**
   * ALCANCE DE LA BÚSQUEDA: las sucursales que este usuario ALCANZA, no solo la
   * activa del token. Era `clinic: req.clinicId` a secas, y con eso una cita
   * de OTRA sede del alcance se quedaba sin encontrar: el guardado del
   * seguimiento salía bien, pero el turno NUNCA se cerraba — la cita seguía
   * viva en la agenda de quien la atendió y nunca le llegaba a quien venía
   * detrás (con el suero dentro). Es la misma regla de `filtroSucursalCita`
   * (appointmentController) y de la agenda: leer y escribir responden igual.
   */
  const visibles = sucursalesVisibles(req);
  const alcanceCita = visibles === null
    ? {}
    : { clinic: { $in: [req.clinicId, ...visibles] } };
  const apt = await Appointment.findOne({
    _id: appointmentId,
    ...alcanceCita,
  });
  if (!apt || !['asistida', 'pendiente', 'confirmada', 'completada'].includes(apt.status)) return null;

  /**
   * QUIÉN PUEDE CERRAR UN TURNO AL GUARDAR: quien atiende pacientes.
   *
   * Mostrador y administración pueden escribir seguimientos (documentan por
   * otro), pero NO están atendiendo a nadie: si con su guardado se cerrara el
   * turno vigente —el de la enfermera que viene detrás, o el del doctor que
   * sigue en consulta— la cita quedaría completada (o con la pelota en manos
   * del cajero) sin que el paciente pasara por quien le tocaba. Su
   * seguimiento se guarda igual; el turno no se toca.
   */
  if (!atiendePacientes(req.role)) return null;

  const { cerrado, siguiente, terminado } = completarTurno(apt, {
    userId: req.user._id,
    followUpId,
  });
  /**
   * EL TURNO PASA A ENFERMERÍA CON EL SUERO SIN DECIDIR → SE RETIENE (sep-2026).
   *
   * Antes la cita salía sola a la bandeja de los enfermeros, llevándose el
   * suero que hubiera recetado el doctor — y ese no siempre es el que toca
   * aplicar en ese momento. Ahora se pregunta: si el paso de enfermería no
   * tiene un suero escogido y en la ficha queda alguno pendiente, la cita se
   * retiene ('por_asignar'): no sale a la bandeja de nadie, y en la agenda
   * general cuelga el indicativo «Falta asignar suero» para que mostrador
   * decida en «Asignar atención».
   */
  let retenidaPorSuero = false;
  if (
    cerrado?.kind === 'doctor'
    && siguiente?.kind === 'enfermeria'
    && apt.status !== 'completada'
  ) {
    try {
      const { leFaltaElSueroDeEnfermeria } = require('../utils/sueroDeCita');
      retenidaPorSuero = await leFaltaElSueroDeEnfermeria(apt);
      if (retenidaPorSuero) apt.serumStatus = 'por_asignar';
    } catch (e) {
      console.warn('No se pudo evaluar la retención del suero:', e.message);
    }
  }
  // Sin turnos (cita anterior al cambio, o asignada a la antigua) se comporta
  // como siempre: un seguimiento la cierra.
  if (terminado || !apt.turns?.length) {
    if (apt.status !== 'completada') {
      apt.status = 'completada';
      apt.consultationEndedAt = new Date();
    }
  }
  await apt.save();
  // Si la cita quedó COMPLETADA, ya no espera a nadie: sus avisos de campana
  // se apagan aquí también (el reclamo es solo un camino).
  if (apt.status === 'completada') {
    await require('../utils/appointmentNotice').apagarAvisosDeCita(apt._id);
  }
  /**
   * QUIEN YA ATENDIÓ DEJA DE SONAR, AUNQUE LA CITA SIGA VIVA (sep-2026).
   *
   * Con la cola —doctor y luego enfermería, o dos doctores— la cita NO queda
   * completada al cerrar el primer turno, y el barrido de arriba no corre: el
   * aviso «Cita asignada» del que ya atendió seguía en Mongo (solo lo escondía
   * el filtro de lectura). Su turno terminó, su seguimiento está escrito: a él
   * la cita ya no le debe nada y su aviso se borra DE VERDAD, sin esperar a que
   * la cita entera termine — o a que nunca termine.
   */
  if (cerrado) {
    await require('../utils/appointmentNotice').apagarAvisoDeCitaPara(apt._id, req.user._id);
  }
  /**
   * TODO LO QUE DEPENDE DE LA SUCURSAL va con `apt.clinic`, no con la activa
   * del token (ver filtroSucursalCita): los sockets, los avisos y las campanas
   * de una cita de otra sede iban a la sede equivocada — y el aviso no llegaba
   * NUNCA al profesional de la sede donde sí está el paciente.
   */
  emitToClinic(apt.clinic, 'appointment:updated', apt);

  /**
   * El aviso del relevo lleva EL NOMBRE DEL PACIENTE por delante y va a sus
   * seguimientos (ver utils/appointmentNotice): «el doctor terminó su parte»
   * a secas dejaba a enfermería sin saber a por quién ir, y mandarla a la
   * agenda la obligaba a buscar la cita otra vez.
   */
  let siguienteTurno = null;
  const { pacienteDeCita, servicioDeCita, cuerpoDeAviso, urlDeAtencion, urlDeAgenda, laCitaMereceAviso } =
    require('../utils/appointmentNotice');
  const paciente = siguiente ? await pacienteDeCita(apt) : '';

  if (siguiente?.user) {
    // Con el nombre resuelto: la pantalla dice "pasa al Dr. X" en vez de un id,
    // y quien acaba de atender sabe a quién le deja el paciente.
    const User = require('../models/User');
    const quien = await User.findById(siguiente.user).select('name').lean().catch(() => null);
    siguienteTurno = {
      kind: siguiente.kind,
      user: { _id: siguiente.user, name: quien?.name || '' },
      // La cita quedó retenida a la espera del suero: la pantalla lo dice, en
      // vez de anunciar un relevo que todavía no se produjo.
      esperaSuero: retenidaPorSuero,
    };
    if (retenidaPorSuero) {
      // RETENIDA: a enfermería no se le avisa de nada (el turno es suyo pero la
      // cita no sale en su bandeja hasta que mostrador asigne el suero). Lo que
      // le sigue al doctor es la agenda general, que ya ve el indicativo por el
      // `appointment:updated` de arriba.
      siguienteTurno.user = null;
      siguienteTurno.kind = 'enfermeria';
    } else {
      // Al siguiente le llega la cita ahora: aviso en su pantalla y en su móvil.
      emitToUser(siguiente.user, 'appointment:assigned', apt);
      const { notificarUsuarios } = require('../utils/pushNotifications');
      const { apagarAvisoDeCitaPara } = require('../utils/appointmentNotice');
      // El aviso de la cita es UNO: el «te toca atender» reemplaza al que ya
      // tenía de la asignación original (ver notificarAsignacion).
      await apagarAvisoDeCitaPara(apt._id, siguiente.user);
      await notificarUsuarios([siguiente.user], {
        clinicId: apt.clinic,
        type: 'appointment_assigned',
        title: 'Te toca atender',
        body: cuerpoDeAviso({
          paciente,
          servicio: servicioDeCita(apt, siguiente),
          hora: apt.startTime,
          motivo: 'El profesional anterior terminó su parte.',
        }),
        // Enfermería va a la agenda, con la cita abierta (ver urlDeAgenda).
        url: siguiente.kind === 'enfermeria' ? urlDeAgenda(apt._id) : urlDeAtencion(patientId, apt._id),
        // El sello de la cita: apaga el aviso en cuanto quien lo recibe atiende
        // (ver filtroDeAvisosVivos en notificationController).
        meta: { appointment: apt._id },
      }).catch(() => {});
    }
  } else if (siguiente && !retenidaPorSuero) {
    // Turno de enfermería sin dueño: sale a la bandeja de todos, y les llega al
    // móvil igual que si recepción se la hubiera mandado directa — hasta ahora
    // solo se enteraban con la pestaña abierta. Retenida por el suero, nada de
    // esto: la cita ni sale en su bandeja ni suena (ver arriba).
    siguienteTurno = { kind: 'enfermeria', user: null };
    emitToRole(apt.clinic, 'enfermero', 'appointment:assigned', apt);
    // Cita de días pasados: el trabajo ya está en la bandeja de la agenda;
    // avisar otra vez por el móvil solo llena la campana.
    if (laCitaMereceAviso(apt)) {
      const { notificarRol } = require('../utils/pushNotifications');
      await notificarRol(apt.clinic, 'enfermero', {
        type: 'appointment_nursing',
        title: 'Cita para enfermería',
        body: cuerpoDeAviso({
          paciente,
          servicio: servicioDeCita(apt, siguiente),
          hora: apt.startTime,
          motivo: 'El doctor terminó su parte.',
        }),
        url: urlDeAgenda(apt._id),
        // La cita va en el aviso: al reclamarla, nurseClaim lo apaga.
        meta: { appointment: apt._id },
      }).catch(() => {});
    }
  }
  /**
   * El resultado también dice: la SUCURSAL de la cita (los avisos y la tarea
   * del suero van a ELLA, no a la activa del token) y si queda un turno de
   * enfermería pendiente —con ella en la cola, la cita misma le lleva el
   * suero a la enfermera y no hace falta tarea aparte—.
   */
  return {
    siguienteTurno,
    citaClinica: apt.clinic,
  };
};

/**
 * DEJA EL SUERO EN LA COLA DE ENFERMERÍA: la cita "Suero por aplicar".
 *
 * Es la MISMA pieza que usaba la receta del mostrador (sin cita), extraída
 * porque ahora también la necesita QUIEN ATIENDE: un doctor —p.ej. el
 * odontólogo neurofocal— que termina su consulta y receta un suero dejaba la
 * aplicación huérfana: el suero quedaba escrito en la ficha pero la cita se
 * cerraba y a la enfermera no le llegaba NADA — ni cita ni aviso ni suero.
 *
 * Si el paciente YA está esperando a enfermería (cita de hoy 'asistida' con
 * turno de enfermería vigente), no se agenda otra: se apunta a la que ya hay.
 *
 * @returns {{ _id, startTime, isFirstVisit, paraEnfermeria }} lo que la
 *          pantalla cuenta como `autoAppointment`.
 */
async function dejarSueroEnColaEnfermeria({ clinicId, patientId, sueros, user, role }) {
  const Appointment = require('../models/Appointment');
  const { crearCitaAtencionInmediata } = require('../utils/walkInAppointment');

  /**
   * ¿YA ESTÁ EN LA COLA DE ENFERMERÍA? Entonces no se agenda otra vez.
   *
   * El paciente puede tener ya una cita esperando a que le pongan algo —la
   * asignó recepción, o le recetaron otro suero hace un rato—. Una segunda
   * fila para la misma persona a la misma hora no añade trabajo, añade dudas:
   * el enfermero no sabe si son dos aplicaciones o la misma repetida, y una de
   * las dos se queda sin cerrar en la agenda.
   */
  const hoy = new Date(); hoy.setHours(0, 0, 0, 0);
  const manana = new Date(hoy); manana.setDate(manana.getDate() + 1);
  const yaEnCola = await Appointment.findOne({
    // La CITA sí es de una sucursal (a diferencia de la ficha): la cola de
    // enfermería de Central no bloquea una aplicación en Extensión.
    clinic: clinicId,
    patient: patientId,
    status: 'asistida',
    currentTurnKind: 'enfermeria',
    date: { $gte: hoy, $lt: manana },
  }).lean();
  if (yaEnCola) {
    // Ya estaba esperando: se le dice a la pantalla que sí, que enfermería
    // lo tiene, apuntando a la cita que YA existe.
    return {
      _id: yaEnCola._id,
      startTime: yaEnCola.startTime,
      isFirstVisit: yaEnCola.isFirstVisit,
      paraEnfermeria: true,
    };
  }

  const apt = await crearCitaAtencionInmediata({
    Appointment,
    clinicId,
    patientId,
    user,
    role,
    estado: 'abierta',
    kind: 'enfermeria',
    sinDueno: true,
    seguimientosDeEstaAtencion: 1,
    reason: 'Aplicación de suero recetado en mostrador',
    // Qué hay que poner, en la propia fila de la agenda: el enfermero ve
    // el suero sin tener que abrir la ficha para saber a qué va.
    serviceName: sueros.map((s) => s.name).filter(Boolean).join(', ') || 'Suero',
  });
  emitToClinic(clinicId, 'appointment:created', apt);
  // Y les llega el aviso, con la pestaña cerrada incluida: es el mismo
  // camino que cuando el doctor termina y les pasa el paciente.
  emitToRole(clinicId, 'enfermero', 'appointment:assigned', apt);
  const { notificarRol } = require('../utils/pushNotifications');
  const { pacienteDeCita, servicioDeCita, cuerpoDeAviso, urlDeAgenda } = require('../utils/appointmentNotice');
  await notificarRol(clinicId, 'enfermero', {
    type: 'appointment_nursing',
    title: 'Suero por aplicar',
    // Con el nombre y el suero delante, el aviso ya dice a quién y qué:
    // seis «mostrador acaba de recetar un suero» seguidos en la campana
    // eran seis avisos indistinguibles.
    body: cuerpoDeAviso({
      paciente: await pacienteDeCita(apt),
      servicio: servicioDeCita(apt),
      hora: apt.startTime,
      motivo: 'El paciente está esperando.',
    }),
    // A la agenda, con la cita abierta (ver urlDeAgenda).
    url: urlDeAgenda(apt._id),
    // La cita va en el aviso: al reclamarla, nurseClaim lo apaga.
    meta: { appointment: apt._id },
  }).catch(() => {});
  // La pantalla lo dice con otras palabras: esta cita no registra algo
  // que ya pasó, deja algo PENDIENTE en la bandeja de enfermería.
  return {
    _id: apt._id,
    startTime: apt.startTime,
    isFirstVisit: apt.isFirstVisit,
    paraEnfermeria: true,
  };
}

exports.addFollowUp = async (req, res) => {
  try {
    const { patientId } = req.params;    const {
      fecha,
      descripcion,
      valor,
      metodoPago,
      recomendaciones,
      estudioSintomas,
      receta,            // texto libre legacy (opcional)
      recetaItems,       // array de insumos/medicamentos desde inventario
      derivacionItems,   // array de servicios/programas desde inventario
      observaciones,     // reemplaza el antiguo "tratamiento asociado"
      treatment,         // legacy: id de tratamiento manual (sigue soportado)
      vitalSigns,        // signos vitales (opcional)
      opticaRx,          // datos ópticos (rol optica): { od:{...}, oi:{...} }
      ginecologia,       // datos ginecológicos (rol ginecologia)
      podologia,         // datos podológicos (rol podologia)
      odontologia,       // odontograma FDI (rol odontologia)
      odontologiaNeurofocal, // examen por órganos + odontograma por filas (rol odontologia_neurofocal)
      cosmetologia,      // fichas estética facial/capilar (rol cosmetologia)
      cardiologia,       // ficha cardiológica (rol cardiologia)
      terapia,           // consulta del terapeuta (rol terapeuta) — PRIVADA
      // --- Campos del formulario MSP HCU-form.002 ---
      tipoConsulta,      // B: 'primera' | 'subsecuente'
      enfermedadActual,  // E: enfermedad o problema actual
      revisionSistemas,  // G: [{ key, marked, detail }]
      revisionSistemasHallazgos, // G: hallazgos descritos de la revisión
      examenFisico,      // H: { regional:[...], sistemico:[...], hallazgos }
      diagnosticos,      // I: [{ descripcion, cie, cieDescripcion, presuntivo, definitivo }]
      planTratamiento,   // J: texto del plan
      recomendacionesNoFarmacologicas, // dieta, ejercicio, reposo… (va bajo el plan)
      evolucion,         // evolución respecto de consultas anteriores
      indicaciones,      // lo que observa y recomienda quien hizo el estudio
      kind,              // '' consulta | 'estudio' (pestaña Archivos)
    } = req.body;

    /**
     * Tipo de entrada. 'enfermeria' NO se acepta por aquí: ese lo escribe el
     * servidor al cerrar el turno, y dejar que el cliente lo pida permitiría
     * falsificar quién puso un suero.
     */
    const kindFollowUp = kind === 'estudio' ? 'estudio' : '';


    /**
     * El motivo es obligatorio en una CONSULTA. Un estudio no es una consulta:
     * quien hace una ecografía sube la imagen y escribe la impresión
     * diagnóstica; no hay motivo que preguntar, y exigírselo obligaba a
     * escribir «ecografía» en un campo que ya dice ecografía.
     */
    if (!descripcion && !req.body.motivoConsulta && kindFollowUp !== 'estudio') {
      return res.status(400).json({ message: 'El motivo de consulta es requerido' });
    }

    // El motivo de consulta es el ÚNICO campo obligatorio de un seguimiento.
    // Antes también se exigía al menos un ítem en Receta o Derivaciones, y eso
    // impedía registrar consultas en las que no se receta ni se deriva nada
    // (un control, una revisión de resultados): obligaba a inventarse una línea.
    //
    // Las dos listas se unifican porque el modelo las guarda juntas en
    // `recetaItems`; lo que las distingue después es la marca `isService`.
    // `fromDerivacion` la conserva: sin producto de inventario del que deducir la
    // categoría, es lo único que dice que esa línea era una derivación — y de ella
    // dependen el historial, el PDF de la receta y la hoja MSP, que separan
    // «Receta» de «Derivaciones» por ese booleano.
    const itemsRaw = [
      ...(Array.isArray(recetaItems) ? recetaItems : []).map((it) => ({ ...it, fromDerivacion: false })),
      ...(Array.isArray(derivacionItems) ? derivacionItems : []).map((it) => ({ ...it, fromDerivacion: true })),
    ];

    // --- Hidratar recetaItems con snapshot de nombre/categoría y marcar servicios ---
    // Se descartan filas totalmente vacías. Un ítem manual (medicamento que la
    // clínica no vende) llega sin `product` pero con `name`, y es válido.
    // Una DERIVACIÓN escogida del catálogo de la agenda llega con `serviceItem`
    // (y sin producto de inventario): también es válida.
    const items = itemsRaw.filter((it) => it.product || it.serviceItem || (it.name && it.name.trim()));
    const productIds = items.map((it) => it.product).filter(Boolean);
    let productsById = {};
    if (productIds.length) {
      const prods = await Product.find({ _id: { $in: productIds }, clinic: require('../utils/catalogoEmpresa').filtroCatalogo(req.clinicId) });
      productsById = prods.reduce((acc, p) => {
        acc[String(p._id)] = p;
        return acc;
      }, {});
    }
    // El catálogo de servicios de la agenda, para derivaciones escogidas del
    // buscador (mismo catálogo con el que se agenda una cita).
    const serviceItemIds = items.map((it) => it.serviceItem).filter(Boolean);
    let agendaServicesById = {};
    if (serviceItemIds.length) {
      const svcItems = await require('../models/AppointmentServiceItem')
        .find({ _id: { $in: serviceItemIds } })
        .lean();
      agendaServicesById = svcItems.reduce((acc, s) => {
        acc[String(s._id)] = s;
        return acc;
      }, {});
    }
    const hydratedItems = items.map((it) => {
      const p = it.product ? productsById[String(it.product)] : null;
      const servicioAgenda = it.serviceItem ? agendaServicesById[String(it.serviceItem)] : null;
      // Con producto manda su categoría (comportamiento de siempre); con
      // servicio de la agenda o viniendo de la lista de derivaciones, es un
      // servicio. Ver el comentario de `fromDerivacion` arriba.
      const isService = p
        ? ['servicio', 'programa'].includes(p.category)
        : Boolean(it.fromDerivacion || servicioAgenda);
      // Suero: lo marca el doctor a mano en la receta. Solo tiene sentido en la
      // receta, no en las derivaciones — un servicio no se "administra" por
      // dosis, se agenda.
      const isSerum = !isService && Boolean(it.isSerum);
      // La composición solo se guarda si la línea ES un suero: desmarcar la
      // casilla tiene que dejar la línea limpia, no un medicamento arrastrando
      // media bolsa de cloruro invisible.
      const { serumBase, serumComponents } = isSerum
        ? saneaComposicionSuero(it)
        : { serumBase: { name: '', volumeMl: null }, serumComponents: [] };
      const isComposite = Boolean(p?.isComposite);
      // Componentes elegidos por el doctor para un item compuesto.
      let componentsUsed = [];
      if (isComposite && Array.isArray(it.componentsUsed)) {
        const allowed = new Set((p.components || []).map((c) => String(c.product)));
        componentsUsed = it.componentsUsed
          .filter((c) => c.product && allowed.has(String(c.product)) && Number(c.quantity) > 0)
          .map((c) => ({ product: c.product, name: c.name || '', quantity: Number(c.quantity) }));
      }
      return {
        product: it.product || undefined,
        // La referencia al servicio de la agenda SOLO en derivaciones: una
        // línea de receta no agenda citas.
        serviceItem: isService ? (it.serviceItem || null) : null,
        name: it.name || servicioAgenda?.name || p?.name || '',
        // Una derivación no lleva cantidad (oct-2026): siempre 1.
        quantity: isService ? 1 : Number(it.quantity || 1),
        dose: it.dose || '',
        frequency: it.frequency || '',
        duration: it.duration || '',
        instructions: it.instructions || '',
        isService: Boolean(isService),
        isSerum,
        serumBase,
        serumComponents,
        administrations: [],
        isComposite,
        componentsUsed,
      };
    });

    // Los sueros de esta receta. Un suero no se toma en casa: se lo pone alguien,
    // y de ahí sale la cita que se le deja preparada a enfermería (más abajo).
    const sueros = hydratedItems.filter((it) => it.isSerum);

    // Descontar del inventario los componentes de los items compuestos recetados.
    try {
      const InventoryMovement = require('../models/InventoryMovement');
      for (const it of hydratedItems) {
        if (!it.isComposite || !it.componentsUsed.length) continue;
        for (const comp of it.componentsUsed) {
          const compProduct = await Product.findOne({ _id: comp.product, clinic: require('../utils/catalogoEmpresa').filtroCatalogo(req.clinicId) });
          if (!compProduct || compProduct.unlimited) continue;
          const qty = comp.quantity * Number(it.quantity || 1);
          await require('../utils/accounting').runInTransaction(async (session) => {
            await require('../utils/itemsDelPaciente').salidaDeInventario({
              clinicId: req.clinicId, product: compProduct, quantity: qty,
              reason: `Componente de ${it.name} (receta)`, sourceModel: 'ClinicalRecord',
              userId: req.user._id, session,
            });
          });
        }
      }
    } catch (e) {
      console.warn('No se pudo descontar componentes del inventario:', e.message);
    }

    // --- Crear automáticamente un Tratamiento si la receta tiene items de tipo servicio/programa ---
    let autoTreatmentId = treatment || null;
    const serviceItems = hydratedItems.filter((it) => it.isService && it.product);
    if (!autoTreatmentId && serviceItems.length > 0) {
      try {
        const newT = await Treatment.create({
          clinic: req.clinicId,
          patient: patientId,
          name: `Tratamiento desde receta — ${new Date().toLocaleDateString('es-EC')}`,
          status: 'activo',
          items: serviceItems.map((it) => ({
            product: it.product,
            name: it.name,
            quantity: it.quantity,
            completed: 0,
            completionRefs: [],
          })),
          createdBy: req.user._id,
          lastActivityAt: new Date(),
        });
        autoTreatmentId = newT._id;
        emitToClinic(req.clinicId, 'treatment:created', newT);
      } catch (e) {
        console.warn('No se pudo crear tratamiento automático:', e.message);
      }
    }

    /**
     * ENFERMERÍA: lo que aplicó se copia a SU seguimiento.
     *
     * Las dosis se anotan dentro de la receta del doctor que las mandó, así que
     * el parte del enfermero salía sin una sola línea de lo que hizo. Se toma lo
     * que puso desde su último parte para este paciente: quien viene a diario a
     * su serie de sueros no debe ver hoy también los de ayer.
     */
    let aplicacionesEnfermeria = [];
    if (req.role === NURSE_ROLE) {
      const { aplicacionesDelTurno, desdeElUltimoParteDe } = require('../utils/nurseApplications');
      const previo = await ClinicalRecord.findOne({ patient: patientId }).lean();
      let desde = desdeElUltimoParteDe(previo, req.user._id);
      /**
       * Con cita, manda el INICIO DEL TURNO si es más tarde. Es un corte más
       * fino: un enfermero que atendió a este paciente la semana pasada y no ha
       * vuelto a escribir un parte tendría, si no, una ventana de días abierta,
       * y arrastraría al parte de hoy dosis que ya contó entonces.
       */
      if (req.body.appointmentId) {
        try {
          const Appointment = require('../models/Appointment');
          const apt = await Appointment.findOne({
            _id: req.body.appointmentId, clinic: req.clinicId,
          }).select('turns nurseClaimedAt consultationStartedAt').lean();
          const miTurno = (apt?.turns || []).find(
            (t) => t.kind === 'enfermeria' && t.status === 'pendiente'
              && String(t.user || '') === String(req.user._id)
          );
          const inicio = miTurno?.startedAt || apt?.nurseClaimedAt || apt?.consultationStartedAt || null;
          if (inicio && (!desde || new Date(inicio) > new Date(desde))) desde = inicio;
        } catch (e) {
          console.warn('No se pudo acotar la ventana de aplicaciones por el turno:', e.message);
        }
      }
      aplicacionesEnfermeria = aplicacionesDelTurno(previo, req.user._id, desde);
    }

    const record = await ClinicalRecord.findOneAndUpdate(
      { patient: patientId },
      {
        $push: {
          followUps: {
            aplicaciones: aplicacionesEnfermeria,
            fecha: fecha ? new Date(fecha) : new Date(),
            descripcion: descripcion || req.body.motivoConsulta || '',
            motivoConsulta: req.body.motivoConsulta || descripcion || '',
            recomendaciones: recomendaciones || estudioSintomas || '',
            estudioSintomas: estudioSintomas || recomendaciones || '',
            receta: receta || '',
            recetaItems: hydratedItems,
            observaciones: observaciones || '',
            vitalSigns: vitalSigns && typeof vitalSigns === 'object' ? {
              hora: vitalSigns.hora || '',
              temperature: vitalSigns.temperature ?? null,
              bloodPressure: vitalSigns.bloodPressure || '',
              heartRate: vitalSigns.heartRate ?? null,
              respiratoryRate: vitalSigns.respiratoryRate ?? null,
              oxygenSaturation: vitalSigns.oxygenSaturation ?? null,
              weight: vitalSigns.weight ?? null,
              height: vitalSigns.height ?? null,
              abdominalPerimeter: vitalSigns.abdominalPerimeter ?? null,
              capillaryHemoglobin: vitalSigns.capillaryHemoglobin ?? null,
              glucose: vitalSigns.glucose ?? null,
            } : undefined,
            // Secciones MSP (B, E, G, H, I, J).
            tipoConsulta: ['primera', 'subsecuente'].includes(tipoConsulta) ? tipoConsulta : '',
            enfermedadActual: String(enfermedadActual || '').trim(),
            revisionSistemas: sanitizeChecks(revisionSistemas),
            revisionSistemasHallazgos: String(revisionSistemasHallazgos || '').trim(),
            examenFisico: sanitizeExamen(examenFisico),
            diagnosticos: sanitizeDiagnosticos(diagnosticos),
            planTratamiento: String(planTratamiento || '').trim(),
            recomendacionesNoFarmacologicas: String(recomendacionesNoFarmacologicas || '').trim(),
            evolucion: String(evolucion || '').trim(),
            indicaciones: String(indicaciones || '').trim(),
            treatment: autoTreatmentId,
            autoTreatmentCreated: autoTreatmentId && !treatment ? autoTreatmentId : undefined,
            opticaRx: opticaRx && typeof opticaRx === 'object' ? opticaRx : undefined,
            ginecologia: sanitizeGineco(ginecologia),
            podologia: sanitizePodologia(podologia),
            odontologia: sanitizeOdontologia(odontologia),
            odontologiaNeurofocal: sanitizeOdontologiaNeurofocal(odontologiaNeurofocal),
            cosmetologia: sanitizeCosmetologia(cosmetologia),
            cardiologia: sanitizeCardiologia(cardiologia),
            terapia: sanitizeTerapia(terapia),
            valor: valor || 0,
            metodoPago: metodoPago || 'efectivo',
            kind: kindFollowUp,
            createdBy: req.user._id,
            // Con qué sombrero se escribió. Se sella aquí porque el rol de una
            // persona cambia (y es distinto en cada sucursal): deducirlo al leer
            // reetiquetaría consultas viejas. El doctor «también terapeuta» que
            // atendió con la gorra de terapeuta firma como terapeuta — y con eso
            // su consulta se vuelve reservada para los demás (ver hideTherapyNotes).
            createdByRole: actuaComoTerapeuta(req) ? THERAPIST_ROLE : rolSeguimiento(req),
          },
        },
        $setOnInsert: { createdBy: req.user._id },
      },
      { new: true, upsert: false }
    );

    if (!record) {
      return res
        .status(404)
        .json({ message: 'Primero debe crear la ficha clínica del paciente' });
    }

    // La receta YA NO se copia a Observaciones (oct-2026, a petición de la
    // clínica): ahí solo quedan las COMPRAS — la de la receta registrada en la
    // agenda y las ventas. Ver utils/observacionesAutomaticas.

    /**
     * AVANCE DE TURNO. Una cita puede pasar por varios profesionales: guardar el
     * seguimiento ya NO la cierra sin más, cierra EL TURNO de quien lo escribió.
     * Si detrás hay otro, la cita pasa a sus manos y sigue abierta; solo el
     * último la da por completada.
     */
    let siguienteTurno = null;
    // La cita que se registró sola, si la consulta llegó sin ninguna. La
    // pantalla la usa para decirlo: si no, quien atiende no sabe que quedó
    // registrada y acaba creándola otra vez a mano.
    let citaAutomatica = null;
    // Datos de la cita de partida, para la tarea del suero (abajo).
    let citaClinica = null;
    if (req.body.appointmentId) {
      try {
        const nuevoFu = (record.followUps || []).slice(-1)[0];
        const avance = await avanzarTurnoDeCita({
          req,
          appointmentId: req.body.appointmentId,
          patientId,
          followUpId: nuevoFu?._id,
        });
        siguienteTurno = avance?.siguienteTurno || null;
        citaClinica = avance?.citaClinica || null;
      } catch (e) {
        console.warn('No se pudo avanzar el turno de la cita:', e.message);
      }
    } else if (atiendePacientes(req.role)) {
      /**
       * SEGUIMIENTO SIN CITA: se registra la cita SOLA, al guardar.
       *
       * En óptica el cliente entra por la puerta sin haber llamado a nadie. En
       * enfermería es todavía más común: el paciente ya dejó pagada su serie de
       * sueros y pasa directo con el enfermero, sin que nadie le agende nada.
       * Lo mismo pasa con cualquier especialidad cuando alguien llega de imprevisto.
       * Hasta ahora la consulta se escribía igual —el seguimiento se guardaba
       * sin más— pero la cita nunca existía, y con ella se perdía TODO lo que
       * cuelga de la cita: la atención no salía en la agenda del día, ni en los
       * reportes, ni devengaba comisión, ni contaba para «paciente nuevo», ni
       * había de dónde cobrarla. Una consulta real que el sistema no vio.
       *
       * Se crea CERRADA porque el trabajo ya está hecho: el seguimiento que
       * acaba de guardarse ES la atención. Dejarla abierta pondría una cita
       * fantasma en la agenda de quien acaba de terminar.
       *
       * Solo para roles que ATIENDEN. Un admin o un cajero también pueden
       * escribir un seguimiento, pero ahí están documentando por otro: crearles
       * una cita les metería pacientes en sus dashboards y comisiones.
       *
       * Y en su propio try: si esto falla, el seguimiento ya está guardado y no
       * se puede perder por no haber podido registrar la cita.
       */
      try {
        const Appointment = require('../models/Appointment');
        const { crearCitaAtencionInmediata } = require('../utils/walkInAppointment');
        const nuevoFu = (record.followUps || []).slice(-1)[0];
        const apt = await crearCitaAtencionInmediata({
          Appointment,
          clinicId: req.clinicId,
          patientId,
          user: req.user,
          role: req.role,
          estado: 'cerrada',
          followUpId: nuevoFu?._id,
          // La consulta que se acaba de escribir es de ESTA atención: no puede
          // contar como historia previa para decidir si el paciente es nuevo.
          seguimientosDeEstaAtencion: 1,
          // El enfermero abre un turno de ENFERMERÍA, no de doctor: si no,
          // quedaría como el médico de la cita y cobraría comisión de médico.
          kind: req.role === NURSE_ROLE ? 'enfermeria' : 'doctor',
          /**
           * EL MOTIVO NO SALE A LA AGENDA SI ES DEL TERAPEUTA.
           *
           * La cita que se registra sola lleva el motivo como nombre del
           * servicio, y la agenda la ve toda la clínica. Con el terapeuta eso
           * era una fuga por la puerta de al lado: el seguimiento quedaba
           * recortado, pero su motivo se publicaba en la lista de citas del día.
           */
          serviceName: actuaComoTerapeuta(req)
            ? 'Terapia'
            : String(descripcion || req.body.motivoConsulta || '').trim(),
        });
        citaAutomatica = { _id: apt._id, startTime: apt.startTime, isFirstVisit: apt.isFirstVisit };
        emitToClinic(req.clinicId, 'appointment:created', apt);
      } catch (e) {
        console.warn('No se pudo registrar la cita de la atención sin cita:', e.message);
      }
    } else if (sueros.length) {
      /**
       * MOSTRADOR RECETA UN SUERO → LA CITA LE SALE SOLA A ENFERMERÍA.
       *
       * El caso es de todos los días: el paciente paga en caja, el cajero le
       * escribe el suero en su ficha y el paciente pasa a que se lo pongan. Pero
       * en la agenda de enfermería no aparecía nadie: el enfermero tenía que
       * saberse el nombre, buscar al paciente en la lista de pacientes y entrar
       * a su ficha a mano. Con dos o tres a la vez, eso es exactamente el sitio
       * donde se pierde una aplicación o se le pone a quien no era.
       *
       * NO se le abre turno a quien la escribe. Mostrador no atiende: un turno
       * suyo le metería el paciente en los dashboards de atención y, peor, en
       * las comisiones de médico (`apt.doctor` es el espejo del turno de
       * doctor). Por eso la cita queda a su nombre solo como quien la agendó.
       *
       * En su propio try, como la de arriba: el seguimiento ya está guardado y
       * no se puede perder porque falle el registro de la cita.
       */
      try {
        citaAutomatica = await dejarSueroEnColaEnfermeria({
          clinicId: req.clinicId,
          patientId,
          sueros,
          user: req.user,
          role: req.role,
        });
      } catch (e) {
        console.warn('No se pudo registrar la cita del suero recetado:', e.message);
      }
    }

    /**
     * EL SUERO QUE RECETÓ QUIEN ATIENDE (sep-2026).
     *
     * Un doctor que termina su consulta y receta un suero dejaba la aplicación
     * huérfana: con cita, la cita se cerraba (o pasaba a otro doctor) y el
     * suero quedaba escrito en la ficha SIN que a la enfermera le llegara nada
     * — ni cita ni aviso. Era el caso del odontólogo neurofocal, tres veces
     * reportado: «la cita nunca le llega al enfermero, por ende tampoco el
     * suero».
     *
     * SI LO RECETA QUIEN ATIENDE, NO SE CREA LA CITA (sep-2026, a petición de la
     * clínica). El doctor atiende desde una cita asignada, guarda el seguimiento
     * con la receta — y el sistema no debe inventarle una cita de enfermería:
     * las citas las agendan call center, cajeros, administración y odontología,
     * y una cita en la agenda de enfermería sin nadie detrás solo confunde
     * (reportado: «tenemos una cita para atender pero no aparece ningún
     * suero»). El suero queda PENDIENTE en la receta de la ficha, y ahí lo
     * recoge quien reparte la atención: en «Asignar atención» la lista de
     * «Suero de la ficha» lo ofrece con sus ampollas (`conReceta`), y enfermería
     * lo ve igual al abrir la cita. Solo cuando RECETA MOSTRADOR —cajero,
     * administración, call center, marketing— nace la tarea: es quien la deja
     * preparada para que el paciente pase a que se la pongan.
     *
     * Si la cita de partida ya tiene un turno de enfermería pendiente NO se
     * crea tarea aparte ni se anuncia nada: la cita misma le va a llegar con
     * el suero en la receta (con la cola doctor → enfermería es exactamente lo
     * que pasa). En los demás casos —cita cerrada, o la cola sigue con
     * doctores y el suero no lo aplicará nadie— la aplicación agenda su
     * propia cita, el mismo camino del mostrador.
     */
    if (sueros.length && !citaAutomatica?.paraEnfermeria && !isDoctorRole(req.role)) {
      try {
        let hayEnfermeriaPendiente = false;
        if (req.body.appointmentId) {
          const Appointment = require('../models/Appointment');
          const { sucursalesVisibles } = require('../utils/clinicScope');
          const visibles = sucursalesVisibles(req);
          const alcancePartida = visibles === null
            ? {}
            : { clinic: { $in: [req.clinicId, ...visibles] } };
          const partida = await Appointment.findOne({
            _id: req.body.appointmentId,
            ...alcancePartida,
          }).select('turns').lean();
          hayEnfermeriaPendiente = !!(partida?.turns || []).some(
            (t) => t.kind === 'enfermeria' && t.status === 'pendiente'
          );
        }
        if (!hayEnfermeriaPendiente) {
          // La tarea nace en la SUCURSAL DE LA CITA (la enfermera que la aplica
          // es la de esa sede), no en la activa de quien recetó.
          citaAutomatica = await dejarSueroEnColaEnfermeria({
            clinicId: citaClinica || req.clinicId,
            patientId,
            sueros,
            user: req.user,
            role: req.role,
          });
        }
      } catch (e) {
        console.warn('No se pudo dejar el suero para enfermería:', e.message);
      }
    }

    emitToClinic(req.clinicId, 'clinicalRecord:updated', { patient: patientId });
    // `nextTurn` deja que la pantalla diga "pasa al Dr. X" en vez de dar la cita
    // por terminada cuando no lo está. `autoAppointment` avisa de la cita que se
    // registró sola cuando la consulta llegó sin ninguna.
    const extra = {};
    if (siguienteTurno) extra.nextTurn = siguienteTurno;
    if (citaAutomatica) extra.autoAppointment = citaAutomatica;
    // Mismo recorte que en el resto de las respuestas de la ficha: los datos de
    // contacto del paciente son solo del administrador (ver `hideContactData`).
    const visible = hideContactData(hideTherapyNotes(record, req), req);
    res.status(201).json(
      Object.keys(extra).length
        ? { ...(visible.toObject ? visible.toObject() : visible), ...extra }
        : visible
    );
  } catch (error) {
    res.status(500).json({ message: 'Error al agregar seguimiento', error: error.message });
  }
};

/**
 * EDITAR UN SEGUIMIENTO YA GUARDADO.
 *
 * ─── POR QUÉ EXISTE ────────────────────────────────────────────────────────────
 * Al guardar, la cita pasa a «completada» y el doctor se quedaba fuera: si había
 * escrito algo por error, o se acordaba de un dato después, no había forma de
 * corregirlo. La única salida era pedirle al administrador que borrara el
 * seguimiento entero y volver a escribirlo.
 *
 * ─── QUÉ NO HACE (y es lo importante) ──────────────────────────────────────────
 * Editar NO es volver a guardar. Este endpoint se salta a propósito los tres
 * efectos secundarios de `addFollowUp`, porque repetirlos sería duplicar hechos
 * del mundo real:
 *   · NO avanza el turno ni vuelve a cerrar la cita — ya está cerrada;
 *   · NO crea otro Tratamiento a partir de las derivaciones;
 *   · NO vuelve a descontar el inventario de golpe: solo mueve la DIFERENCIA
 *     entre lo que decía la receta y lo que dice ahora.
 * Y conserva dos cosas pase lo que pase:
 *   · `createdBy` — de él sale la firma electrónica de la receta. Quien corrige
 *     no se convierte en quien atendió;
 *   · `recetaItems[].administrations` — los sueros que enfermería YA puso. Un
 *     update ingenuo los borraría, y con ellos la prueba de lo que entró por la
 *     vena de un paciente.
 *
 * Quién puede: el AUTOR (corrige lo suyo) y el administrador. Queda constancia
 * en `updatedBy` / `editedAt`, igual que en las observaciones del paciente.
 */
exports.updateFollowUp = async (req, res) => {
  try {
    const { patientId, followUpId } = req.params;

    const record = await ClinicalRecord.findOne({ patient: patientId });
    if (!record) return res.status(404).json({ message: 'Ficha no encontrada' });

    const fu = record.followUps.id(followUpId);
    if (!fu) return res.status(404).json({ message: 'Seguimiento no encontrado' });

    // Autor o administrador. El super-admin entra por `isSuperAdmin`, como en el
    // resto del sistema.
    const esAutor = String(fu.createdBy || '') === String(req.user._id);
    const esAdmin = ['admin', 'administrador'].includes(req.role) || req.user?.isSuperAdmin;
    if (!esAutor && !esAdmin) {
      return res.status(403).json({
        message: 'Solo quien escribió el seguimiento (o un administrador) puede editarlo',
      });
    }

    const {
      fecha,
      descripcion,
      recomendaciones,
      estudioSintomas,
      receta,
      recetaItems,
      derivacionItems,
      observaciones,
      vitalSigns,
      opticaRx,
      ginecologia,
      podologia,
      odontologia,
      odontologiaNeurofocal,
      cosmetologia,
      cardiologia,
      terapia,
      tipoConsulta,
      enfermedadActual,
      revisionSistemas,
      revisionSistemasHallazgos,
      examenFisico,
      diagnosticos,
      planTratamiento,
      recomendacionesNoFarmacologicas,
      evolucion,
      indicaciones,
    } = req.body;

    // Mismo trato que al crear: un estudio no lleva motivo de consulta.
    if (!descripcion && !req.body.motivoConsulta && fu.kind !== 'estudio') {
      return res.status(400).json({ message: 'El motivo de consulta es requerido' });
    }

    // ── Receta y derivaciones ──
    // Se rehidratan igual que al crear, pero cada línea que YA existía recupera
    // sus administraciones por `_id`. Ese es el punto en el que un update mal
    // hecho borra los sueros aplicados.
    const previosPorId = new Map(
      (fu.recetaItems || []).map((it) => [String(it._id), it])
    );
    const itemsRaw = [
      ...(Array.isArray(recetaItems) ? recetaItems : []).map((it) => ({ ...it, fromDerivacion: false })),
      ...(Array.isArray(derivacionItems) ? derivacionItems : []).map((it) => ({ ...it, fromDerivacion: true })),
    ];
    const items = itemsRaw.filter((it) => it.product || it.serviceItem || (it.name && it.name.trim()));
    const productIds = items.map((it) => it.product).filter(Boolean);
    let productsById = {};
    if (productIds.length) {
      const prods = await Product.find({ _id: { $in: productIds }, clinic: require('../utils/catalogoEmpresa').filtroCatalogo(req.clinicId) });
      productsById = prods.reduce((acc, p) => { acc[String(p._id)] = p; return acc; }, {});
    }
    // Catálogo de servicios de la agenda, para derivaciones escogidas del buscador.
    const serviceItemIds = items.map((it) => it.serviceItem).filter(Boolean);
    let agendaServicesById = {};
    if (serviceItemIds.length) {
      const svcItems = await require('../models/AppointmentServiceItem')
        .find({ _id: { $in: serviceItemIds } })
        .lean();
      agendaServicesById = svcItems.reduce((acc, s) => {
        acc[String(s._id)] = s;
        return acc;
      }, {});
    }
    const hydratedItems = items.map((it) => {
      const previo = it._id ? previosPorId.get(String(it._id)) : null;
      const p = it.product ? productsById[String(it.product)] : null;
      const servicioAgenda = it.serviceItem ? agendaServicesById[String(it.serviceItem)] : null;
      const isService = p
        ? ['servicio', 'programa'].includes(p.category)
        : Boolean(it.fromDerivacion || servicioAgenda);
      const isSerum = !isService && Boolean(it.isSerum);
      const { serumBase, serumComponents } = isSerum
        ? saneaComposicionSuero(it)
        : { serumBase: { name: '', volumeMl: null }, serumComponents: [] };
      const isComposite = Boolean(p?.isComposite);
      let componentsUsed = [];
      if (isComposite && Array.isArray(it.componentsUsed)) {
        const allowed = new Set((p.components || []).map((c) => String(c.product)));
        componentsUsed = it.componentsUsed
          .filter((c) => c.product && allowed.has(String(c.product)) && Number(c.quantity) > 0)
          .map((c) => ({ product: c.product, name: c.name || '', quantity: Number(c.quantity) }));
      }
      return {
        // El `_id` se conserva para que las administraciones sigan colgando de
        // su línea y para que el enlace del suero no se rompa al editar.
        ...(previo ? { _id: previo._id } : {}),
        product: it.product || undefined,
        serviceItem: isService ? (it.serviceItem || null) : null,
        name: it.name || servicioAgenda?.name || p?.name || '',
        // Una derivación no lleva cantidad (oct-2026): siempre 1.
        quantity: isService ? 1 : Number(it.quantity || 1),
        dose: it.dose || '',
        frequency: it.frequency || '',
        duration: it.duration || '',
        instructions: it.instructions || '',
        isService: Boolean(isService),
        isSerum,
        serumBase,
        serumComponents,
        // LO YA PUESTO NO SE TOCA. Se copia del original tal cual.
        administrations: previo ? (previo.administrations || []) : [],
        // Ni las constancias de «no se pudo aplicar».
        noAplicaciones: previo ? (previo.noAplicaciones || []) : [],
        isComposite,
        componentsUsed,
      };
    });

    /**
     * Inventario de los ítems COMPUESTOS: solo la diferencia.
     *
     * Al crear se descuenta todo lo recetado. Al editar, volver a descontarlo
     * dejaría la percha mintiendo el doble. Se compara producto por producto lo
     * que decía la receta con lo que dice ahora y se mueve únicamente el delta:
     * si se quitó una línea, el stock VUELVE.
     */
    const traceable = await require('../models/CareApplication').find({ record: record._id, followUp: fu._id }).select('item').lean();
    if (traceable.some((a) => !hydratedItems.some((it) => String(it._id) === String(a.item) && it.isSerum
      && Number(it.quantity) >= (it.administrations || []).length))) {
      return res.status(409).json({ message: 'Conserva las líneas y dosis con aplicaciones trazables. Registra las correcciones desde la trazabilidad de la aplicación.' });
    }
    const totalesComponentes = (lista) => {
      const m = new Map();
      for (const it of lista || []) {
        if (!it.isComposite || !(it.componentsUsed || []).length) continue;
        for (const c of it.componentsUsed) {
          const k = String(c.product);
          m.set(k, (m.get(k) || 0) + Number(c.quantity || 0) * Number(it.quantity || 1));
        }
      }
      return m;
    };
    try {
      const InventoryMovement = require('../models/InventoryMovement');
      const antes = totalesComponentes(fu.recetaItems);
      const ahora = totalesComponentes(hydratedItems);
      const productos = new Set([...antes.keys(), ...ahora.keys()]);
      for (const pid of productos) {
        const delta = (ahora.get(pid) || 0) - (antes.get(pid) || 0);
        if (!delta) continue;
        // eslint-disable-next-line no-await-in-loop
        const prod = await Product.findOne({ _id: pid, clinic: require('../utils/catalogoEmpresa').filtroCatalogo(req.clinicId) });
        if (!prod || prod.unlimited) continue;
        await require('../utils/accounting').runInTransaction(async (session) => {
          if (delta > 0) {
            await require('../utils/itemsDelPaciente').salidaDeInventario({
              clinicId: req.clinicId, product: prod, quantity: delta,
              reason: 'Corrección de receta (seguimiento editado)', sourceModel: 'ClinicalRecord',
              sourceRef: record._id, userId: req.user._id, session,
            });
          } else {
            const kardex = require('../utils/kardex');
            await kardex.receiveStock({ clinicId: req.clinicId, product: pid, quantity: -delta,
              unitCost: prod.averageCost || prod.purchasePrice || 0, sourceModel: 'ClinicalRecord', sourceRef: record._id }, session);
            const cur = await kardex.currentStock({ clinicId: req.clinicId, product: pid }, session);
            await InventoryMovement.create([{ clinic: req.clinicId, product: pid, type: 'entrada', quantity: -delta,
              balanceAfter: cur.qty, movementDate: new Date(), sourceModel: 'ClinicalRecord', sourceRef: record._id,
              reason: 'Corrección de receta (seguimiento editado)', createdBy: req.user._id }], { session });
          }
        });
      }
    } catch (e) {
      console.warn('No se pudo ajustar el inventario al editar el seguimiento:', e.message);
    }

    // ── Los campos ──
    // `undefined` significa "no lo mandes"; el cliente envía el formulario
    // entero, así que lo que no venga se limpia igual que al crear.
    if (fecha) fu.fecha = new Date(fecha);
    fu.descripcion = descripcion || req.body.motivoConsulta || '';
    fu.motivoConsulta = req.body.motivoConsulta || descripcion || '';
    fu.recetaItems = hydratedItems;
    fu.observaciones = observaciones || '';
    /**
     * CAMPOS LEGADO: solo se tocan si VIENEN.
     *
     * `receta` (texto libre), `recomendaciones` y `estudioSintomas` son de
     * versiones anteriores del formulario y el de hoy ni siquiera los pinta.
     * Escribirlos siempre —aunque el cliente no los mande— vaciaba en cada
     * corrección lo que un doctor escribió hace dos años, sin que nadie lo viera.
     */
    if ('recomendaciones' in req.body || 'estudioSintomas' in req.body) {
      fu.recomendaciones = recomendaciones || estudioSintomas || '';
      fu.estudioSintomas = estudioSintomas || recomendaciones || '';
    }
    if ('receta' in req.body) fu.receta = receta || '';
    if (vitalSigns && typeof vitalSigns === 'object') {
      fu.vitalSigns = {
        // La hora de la toma es la de CUANDO SE TOMÓ. Corregir el texto de una
        // consulta de la semana pasada no puede reetiquetar sus signos vitales
        // con la hora de hoy: el cliente vuelve a sellarla en cada guardado y
        // aquí se conserva la que ya había.
        hora: fu.vitalSigns?.hora || vitalSigns.hora || '',
        temperature: vitalSigns.temperature ?? null,
        bloodPressure: vitalSigns.bloodPressure || '',
        heartRate: vitalSigns.heartRate ?? null,
        respiratoryRate: vitalSigns.respiratoryRate ?? null,
        oxygenSaturation: vitalSigns.oxygenSaturation ?? null,
        weight: vitalSigns.weight ?? null,
        height: vitalSigns.height ?? null,
        abdominalPerimeter: vitalSigns.abdominalPerimeter ?? null,
        capillaryHemoglobin: vitalSigns.capillaryHemoglobin ?? null,
        glucose: vitalSigns.glucose ?? null,
      };
    }
    fu.tipoConsulta = ['primera', 'subsecuente'].includes(tipoConsulta) ? tipoConsulta : '';
    fu.enfermedadActual = String(enfermedadActual || '').trim();
    fu.revisionSistemas = sanitizeChecks(revisionSistemas);
    fu.revisionSistemasHallazgos = String(revisionSistemasHallazgos || '').trim();
    fu.examenFisico = sanitizeExamen(examenFisico);
    fu.diagnosticos = sanitizeDiagnosticos(diagnosticos);
    fu.planTratamiento = String(planTratamiento || '').trim();
    fu.recomendacionesNoFarmacologicas = String(recomendacionesNoFarmacologicas || '').trim();
    fu.evolucion = String(evolucion || '').trim();
    fu.indicaciones = String(indicaciones || '').trim();
    if (opticaRx && typeof opticaRx === 'object') fu.opticaRx = opticaRx;

    // Las fichas de especialidad solo se pisan si vienen. Un administrador
    // corrigiendo el motivo de una consulta de odontología no manda el
    // odontograma, y borrárselo por omisión sería perder la consulta entera.
    const gineco = sanitizeGineco(ginecologia);
    if (gineco !== undefined) fu.ginecologia = gineco;
    const podo = sanitizePodologia(podologia);
    if (podo !== undefined) fu.podologia = podo;
    const odonto = sanitizeOdontologia(odontologia);
    if (odonto !== undefined) fu.odontologia = odonto;
    const odontoNeuro = sanitizeOdontologiaNeurofocal(odontologiaNeurofocal);
    if (odontoNeuro !== undefined) fu.odontologiaNeurofocal = odontoNeuro;
    const cosme = sanitizeCosmetologia(cosmetologia);
    if (cosme !== undefined) fu.cosmetologia = cosme;
    const cardio = sanitizeCardiologia(cardiologia);
    if (cardio !== undefined) fu.cardiologia = cardio;
    const tera = sanitizeTerapia(terapia);
    if (tera !== undefined) fu.terapia = tera;

    // La firma de quien atendió no cambia; sí queda quién corrigió y cuándo.
    fu.updatedBy = req.user._id;
    fu.editedAt = new Date();

    record.updatedBy = req.user._id;
    await record.save();

    emitToClinic(req.clinicId, 'clinicalRecord:updated', { patient: patientId });
    const poblado = await ClinicalRecord.findById(record._id)
      .populate('followUps.createdBy', 'name')
      .populate('followUps.updatedBy', 'name');
    // Por `hideContactData` como todo lo que devuelve una ficha: la cédula, la
    // dirección y el celular del paciente son solo del administrador, y no vale
    // esconderlos en la pantalla si el servidor los manda igual.
    res.json(hideContactData(hideTherapyNotes(poblado || record, req), req));
  } catch (error) {
    res.status(500).json({ message: 'Error al editar el seguimiento', error: error.message });
  }
};

/**
 * ADMINISTRAR UNA DOSIS de un ítem marcado como suero.
 *
 * El doctor receta "7 sueros" y enfermería los va poniendo en días distintos.
 * Cada aplicación se anota aquí, con quién y cuándo, y de ahí sale el "3 de 7,
 * faltan 4" que se ve en la receta. Antes esa cuenta se llevaba de memoria o en
 * un papel, que es como se ponía uno de más o se dejaba de poner el último.
 *
 * NO se puede pasar de lo recetado: si el paciente necesita más, hace falta otra
 * receta del médico. Esa es justamente la línea que un contador libre borraría.
 */
exports.administerSerum = async (req, res) => {
  try {
    const { patientId, followUpId, itemId } = req.params;

    const allowedClinics = await require('../utils/saldoAFavor').sucursalesDelSaldo(req.clinicId);
    const record = await ClinicalRecord.findOne({ patient: patientId, clinic: { $in: allowedClinics } });
    if (!record) return res.status(404).json({ message: 'Ficha no encontrada' });

    const fu = record.followUps.id(followUpId);
    if (!fu) return res.status(404).json({ message: 'Seguimiento no encontrado' });

    const item = (fu.recetaItems || []).id(itemId);
    if (!item) return res.status(404).json({ message: 'Ítem de receta no encontrado' });
    if (!item.isSerum) {
      return res.status(400).json({ message: 'Este ítem no está marcado como suero' });
    }

    const recetados = Math.max(0, Number(item.quantity) || 0);
    if (req.body.operationId && item.administrations.some((a) => !a.careApplication && a.operationId === req.body.operationId)) {
      return res.json(hideContactData(hideTherapyNotes(record, req), req));
    }
    if (req.body.operationId && await require('../models/CareApplication').exists({ record: record._id, item: item._id,
      operationId: req.body.operationId })) {
      const application = await require('../models/CareApplication').findOne({ record: record._id, item: item._id, operationId: req.body.operationId });
      return res.json({ ...hideContactData(hideTherapyNotes(record, req), req), application: {
        _id: application._id, warnings: application.warnings, pendingCharges: application.pendingCharges, status: application.status,
      } });
    }
    const puestos = (item.administrations || []).length;
    if (recetados && puestos >= recetados) {
      return res.status(409).json({
        message: `Ya se administraron los ${recetados} que recetó el doctor. Hace falta una receta nueva.`,
        code: 'SERUM_COMPLETE',
      });
    }

    // El nombre se busca si la sesión no lo trae: este snapshot es lo único que
    // quedará el día que esa persona salga de la clínica, y una aplicación sin
    // responsable es un registro clínico a medias.
    let nombre = req.user.name || '';
    if (!nombre) {
      const User = require('../models/User');
      nombre = (await User.findById(req.user._id).select('name').lean().catch(() => null))?.name || '';
    }

    // Qué se pone en ESTA dosis. Enfermería puede desmarcar una ampolla que el
    // paciente rechaza: se aplica el resto, queda constancia de la omitida y del
    // inventario sale solo lo aplicado.
    const componentes = cruzaComponentesAplicados(item.serumComponents, req.body?.components);
    /**
     * INYECTADO DIRECTAMENTE (oct-2026). Hay pacientes a los que las ampollas no
     * se les ponen en suero: se las inyectan directamente. `via: 'directa'` en
     * la dosis las marca todas así y entonces NO hubo bolsa — el volumen de
     * cloruro queda vacío para que el parte no diga que entraron 500 ml que
     * nunca se abrieron. Del inventario sale lo mismo: las ampollas puestas.
     */
    const todoDirecto = req.body?.via === 'directa';
    if (todoDirecto) componentes.forEach((c) => { c.via = 'directa'; });
    const via = todoDirecto ? 'directa' : viaDeLaDosis(componentes);
    const volumenPedido = Number(req.body?.baseVolumeMl);
    const baseVolumeMl = via === 'directa' || req.body.baseVolumeMl === null || req.body.baseVolumeMl === ''
      ? null
      : ((req.body.applicationService || req.body.prepaid) ? Number.isFinite(volumenPedido) && volumenPedido > 0 : SUERO_CLORURO_VOLUMENES.includes(volumenPedido))
        ? volumenPedido
        : item.serumBase?.volumeMl ?? null;

    /**
     * RECLAMO ATÓMICO DE LA DOSIS.
     *
     * El tope («no más de lo recetado») no puede vivir en un `if` sobre un
     * documento leído hace un instante: con un doble clic —o dos enfermeros a la
     * vez— las dos peticiones ven `puestos = 0 < recetados = 1`, las dos
     * empujan su dosis y el paciente acaba con dos sueros de una receta de uno,
     * con doble descuento de inventario.
     *
     * `$size` en el arrayFilter es un compare-and-set: solo entra quien ve el
     * array EXACTAMENTE como lo leyó. La segunda petición no modifica nada.
     */
    const mongoose = require('mongoose');
    const dosisId = new mongoose.Types.ObjectId();
    const dosis = {
      _id: dosisId,
      operationId: req.body.operationId || '',
      at: new Date(),
      by: req.user._id,
      byName: nombre,
      note: String(req.body?.note || '').trim(),
      baseVolumeMl,
      components: componentes,
      via,
      // El inventario se mueve DESPUÉS de que la dosis esté guardada; aquí no se
      // sabe todavía qué salió.
      stockMoves: [],
    };

    {
      const automatic = !req.body.applicationService && !req.body.prepaid;
      const application = await require('../services/careApplications').confirm(req, dosis, { automatic });
      if (application) {
        const fresh = await ClinicalRecord.findById(record._id);
        emitToClinic(req.clinicId, 'clinicalRecord:updated', { patient: patientId });
        return res.json({ ...hideContactData(hideTherapyNotes(fresh, req), req), application: {
          _id: application._id, warnings: application.warnings, pendingCharges: application.pendingCharges, status: application.status,
        } });
      }
    }

    const tras = await ClinicalRecord.findOneAndUpdate(
      { _id: record._id },
      { $push: { 'followUps.$[fu].recetaItems.$[it].administrations': dosis } },
      {
        new: true,
        arrayFilters: [
          { 'fu._id': fu._id },
          { 'it._id': item._id, 'it.administrations': { $size: puestos } },
        ],
      },
    );
    /**
     * Se comprueba en el DOCUMENTO, no en `modifiedCount`.
     *
     * Cuando el arrayFilter no casa, Mongo no escribe nada pero igual informa
     * `modifiedCount: 1` (el documento sí casó). Fiarse de ese número daba por
     * buena la segunda dosis de una carrera. Como el `_id` de la dosis lo
     * generamos aquí y es único, encontrarlo dentro es la prueba de que entró
     * ESTA y no la del vecino.
     */
    const entro = (tras?.followUps?.id(fu._id)?.recetaItems?.id(item._id)?.administrations || [])
      .some((a) => String(a._id) === String(dosisId));
    if (!entro) {
      return res.status(409).json({
        message: 'Alguien registró esta aplicación al mismo tiempo. Vuelve a mirar la receta antes de repetirla.',
        code: 'SERUM_RACE',
      });
    }

    /**
     * APLICAR YA NO MUEVE INVENTARIO (20-10-2026, decisión de la clínica): las
     * ampollas salen del inventario AL COBRAR, como ítems vinculados del servicio
     * (ver utils/itemsDelPaciente). Si además se descontaran aquí saldrían dos
     * veces. La dosis queda con `stockMoves` vacío; deshacer una dosis antigua
     * sigue devolviendo lo que aquella movió.
     */

    const fresco = await ClinicalRecord.findById(record._id);
    emitToClinic(req.clinicId, 'clinicalRecord:updated', { patient: patientId });
    res.json(hideContactData(hideTherapyNotes(fresco, req), req));
  } catch (error) {
    res.status(error.status || 500).json({ message: error.status ? error.message : 'Error al registrar la administración', error: error.status ? undefined : error.message });
  }
};

/**
 * Deshace la ÚLTIMA aplicación registrada de un suero.
 *
 * Existe porque un clic de más en un registro clínico no puede ser irreversible:
 * sin esto, la única salida sería dejar constancia de una dosis que nunca se
 * puso. La borra quien la registró, o un administrador.
 */
exports.undoSerumAdministration = async (req, res) => {
  try {
    const { patientId, followUpId, itemId } = req.params;

    const record = await ClinicalRecord.findOne({ patient: patientId });
    if (!record) return res.status(404).json({ message: 'Ficha no encontrada' });

    const fu = record.followUps.id(followUpId);
    if (!fu) return res.status(404).json({ message: 'Seguimiento no encontrado' });
    const item = (fu.recetaItems || []).id(itemId);
    if (!item) return res.status(404).json({ message: 'Ítem de receta no encontrado' });

    const ultima = (item.administrations || [])[item.administrations.length - 1];
    if (!ultima) return res.status(400).json({ message: 'No hay ninguna administración que deshacer' });
    if (ultima.careApplication) return res.status(409).json({ message: 'Esta aplicación tiene consumos trazables. Usa «Corregir aplicación» e indica el motivo; el inventario no se devuelve automáticamente.' });

    const esAdmin = req.user.isSuperAdmin || ['admin', 'administrador'].includes(req.role);
    if (!esAdmin && String(ultima.by) !== String(req.user._id)) {
      return res.status(403).json({ message: 'Solo quien la registró (o un administrador) puede deshacerla' });
    }

    /**
     * PRIMERO SE QUITA LA DOSIS, Y SOLO SI SE QUITÓ SE DEVUELVE EL STOCK.
     *
     * El `$pull` por `_id` es el candado: de dos peticiones simultáneas —o de
     * dos clics en «Deshacer la última», que no espera respuesta— solo UNA
     * encuentra la dosis y la borra; la otra no modifica nada y se corta aquí.
     * Al revés (devolver y luego borrar) las dos devolvían el mismo stockMoves y
     * la percha acababa con ampollas que nunca salieron.
     */
    const antes = await ClinicalRecord.findOneAndUpdate(
      { _id: record._id },
      { $pull: { 'followUps.$[fu].recetaItems.$[it].administrations': { _id: ultima._id } } },
      // `new: false` a propósito: interesa la foto de ANTES. `findOneAndUpdate`
      // es atómico, así que de dos peticiones a la vez solo la primera ve la
      // dosis todavía puesta; la segunda recibe el documento ya sin ella. Esa
      // diferencia es el candado. (`modifiedCount` no sirve: informa 1 aunque no
      // se haya quitado nada.)
      { new: false, arrayFilters: [{ 'fu._id': fu._id }, { 'it._id': item._id }] },
    );
    const laQuitéYo = (antes?.followUps?.id(fu._id)?.recetaItems?.id(item._id)?.administrations || [])
      .some((a) => String(a._id) === String(ultima._id));
    if (!laQuitéYo) {
      return res.status(409).json({
        message: 'Esa aplicación ya se había deshecho.',
        code: 'SERUM_UNDO_RACE',
      });
    }

    await devolverComponentesSuero({
      clinicId: req.clinicId,
      userId: req.user._id,
      movimientos: ultima.stockMoves,
      itemName: item.name,
      recordId: record._id,
    });

    // Se relee: `record` es la foto de ANTES del $pull y devolverla dejaría la
    // pantalla enseñando la dosis que se acaba de borrar.
    const fresco = await ClinicalRecord.findById(record._id);

    emitToClinic(req.clinicId, 'clinicalRecord:updated', { patient: patientId });
    res.json(hideContactData(hideTherapyNotes(fresco, req), req));
  } catch (error) {
    res.status(500).json({ message: 'Error al deshacer la administración', error: error.message });
  }
};

/**
 * EL SUERO NO SE PUDO PONER (oct-2026).
 *
 * El paciente vino a su suero pero no se le pudo aplicar: no se le encontró
 * vena, tenía la presión baja, se sintió mal, no quiso… Enfermería deja
 * constancia con el motivo. NO es una dosis: no entra en `administrations`, así
 * que el «3 de 7» no avanza, lo recetado sigue pendiente para otro día y del
 * inventario no sale nada.
 */
exports.registerSerumNotApplied = async (req, res) => {
  try {
    const { patientId, followUpId, itemId } = req.params;
    const reason = String(req.body?.reason || '').trim();
    if (!reason) return res.status(400).json({ message: 'Indica por qué no se pudo aplicar' });

    const record = await ClinicalRecord.findOne({ patient: patientId });
    if (!record) return res.status(404).json({ message: 'Ficha no encontrada' });
    const fu = record.followUps.id(followUpId);
    if (!fu) return res.status(404).json({ message: 'Seguimiento no encontrado' });
    const item = (fu.recetaItems || []).id(itemId);
    if (!item) return res.status(404).json({ message: 'Ítem de receta no encontrado' });
    if (!item.isSerum) return res.status(400).json({ message: 'Este ítem no está marcado como suero' });

    const recetados = Math.max(0, Number(item.quantity) || 0);
    if (recetados && (item.administrations || []).length >= recetados) {
      return res.status(409).json({ message: 'Este suero ya está completo: no queda nada por aplicar.' });
    }

    let nombre = req.user.name || '';
    if (!nombre) {
      const User = require('../models/User');
      nombre = (await User.findById(req.user._id).select('name').lean().catch(() => null))?.name || '';
    }

    // `$push` directo: no hay tope que defender ni inventario que mover, y así no
    // se pisa una dosis que otro enfermero registre a la vez sobre la misma línea.
    await ClinicalRecord.updateOne(
      { _id: record._id },
      {
        $push: {
          'followUps.$[fu].recetaItems.$[it].noAplicaciones': {
            at: new Date(),
            by: req.user._id,
            byName: nombre,
            reason,
            note: String(req.body?.note || '').trim(),
          },
        },
      },
      { arrayFilters: [{ 'fu._id': fu._id }, { 'it._id': item._id }] },
    );

    const fresco = await ClinicalRecord.findById(record._id);
    emitToClinic(req.clinicId, 'clinicalRecord:updated', { patient: patientId });
    res.json(hideContactData(hideTherapyNotes(fresco, req), req));
  } catch (error) {
    res.status(500).json({ message: 'Error al registrar que no se aplicó', error: error.message });
  }
};

/** Borra una constancia de «no se pudo aplicar» (quien la registró, o un administrador). */
exports.undoSerumNotApplied = async (req, res) => {
  try {
    const { patientId, followUpId, itemId, noId } = req.params;
    const record = await ClinicalRecord.findOne({ patient: patientId });
    if (!record) return res.status(404).json({ message: 'Ficha no encontrada' });
    const fu = record.followUps.id(followUpId);
    if (!fu) return res.status(404).json({ message: 'Seguimiento no encontrado' });
    const item = (fu.recetaItems || []).id(itemId);
    if (!item) return res.status(404).json({ message: 'Ítem de receta no encontrado' });
    const entrada = (item.noAplicaciones || []).id(noId);
    if (!entrada) return res.status(404).json({ message: 'Esa constancia ya no existe' });

    const esAdmin = req.user.isSuperAdmin || ['admin', 'administrador'].includes(req.role);
    if (!esAdmin && String(entrada.by) !== String(req.user._id)) {
      return res.status(403).json({ message: 'Solo quien la registró (o un administrador) puede quitarla' });
    }

    await ClinicalRecord.updateOne(
      { _id: record._id },
      { $pull: { 'followUps.$[fu].recetaItems.$[it].noAplicaciones': { _id: entrada._id } } },
      { arrayFilters: [{ 'fu._id': fu._id }, { 'it._id': item._id }] },
    );

    const fresco = await ClinicalRecord.findById(record._id);
    emitToClinic(req.clinicId, 'clinicalRecord:updated', { patient: patientId });
    res.json(hideContactData(hideTherapyNotes(fresco, req), req));
  } catch (error) {
    res.status(500).json({ message: 'Error al quitar la constancia', error: error.message });
  }
};

exports.deleteFollowUp = async (req, res) => {
  try {
    const { patientId, followUpId } = req.params;

    const clinics = await require('../utils/saldoAFavor').sucursalesDelSaldo(req.clinicId);
    const record = await require('../utils/accounting').runInTransaction(async (session) => {
      const current = await ClinicalRecord.findOne({ patient: patientId, clinic: { $in: clinics } }).session(session);
      if (!current) return null;
      if (await require('../models/CareApplication').exists({ record: current._id, followUp: followUpId }).session(session)) {
        throw Object.assign(new Error('Este seguimiento tiene aplicaciones trazables. Conserva el historial y registra una corrección con motivo.'), { status: 409 });
      }
      current.followUps = current.followUps.filter((fu) => String(fu._id) !== String(followUpId));
      await current.save({ session }); return current;
    });

    if (!record) return res.status(404).json({ message: 'Ficha no encontrada' });
    emitToClinic(req.clinicId, 'clinicalRecord:updated', { patient: patientId });
    // Por los mismos filtros que el resto, aunque esta ruta sea solo del admin:
    // era el único `res.json` de ficha sin envoltorio, y lo que se copia de un
    // sitio suelto acaba copiándose a otro donde sí importa.
    res.json(hideContactData(hideTherapyNotes(record, req), req));
  } catch (error) {
    res.status(error.status || 500).json({ message: error.status ? error.message : 'Error al eliminar seguimiento' });
  }
};

/**
 * Sube un adjunto PDF a un seguimiento específico.
 * Espera multipart/form-data con campo "file" (single).
 */
exports.uploadFollowUpAttachment = async (req, res) => {
  try {
    const { patientId, followUpId } = req.params;
    if (!req.file) return res.status(400).json({ message: 'No se recibió archivo' });

    const record = await ClinicalRecord.findOne({
      patient: patientId,
    });
    if (!record) {
      try { fs.unlinkSync(req.file.path); } catch (_) {}
      return res.status(404).json({ message: 'Ficha clínica no encontrada' });
    }
    const fu = record.followUps.id(followUpId);
    if (!fu) {
      try { fs.unlinkSync(req.file.path); } catch (_) {}
      return res.status(404).json({ message: 'Seguimiento no encontrado' });
    }
    // Los adjuntos son la otra puerta al contenido de un seguimiento: la ruta
    // los abre a admin/cajero/doctor, y `doctor` expande a TODAS las
    // especialidades. Cerrar el PDF y dejar abierto el archivo no cierra nada.
    if (esDelTerapeuta(fu) && !canReadTherapy(req)) {
      try { fs.unlinkSync(req.file.path); } catch (_) {}
      return res.status(403).json({ message: 'Esta consulta es privada del terapeuta' });
    }

    const attachment = {
      filename: req.file.filename,
      originalName: req.file.originalname,
      mimeType: req.file.mimetype,
      size: req.file.size,
      uploadedAt: new Date(),
      uploadedBy: req.user._id,
      // En qué carpeta acaba de dejarlo multer (ver `rutaDelAdjunto`).
      clinic: req.clinicId,
    };
    fu.attachments.push(attachment);
    await record.save();

    const saved = fu.attachments[fu.attachments.length - 1];
    res.status(201).json({ message: 'Archivo subido', attachment: saved });
  } catch (error) {
    if (req.file) {
      try { fs.unlinkSync(req.file.path); } catch (_) {}
    }
    res.status(500).json({ message: 'Error al subir archivo', error: error.message });
  }
};

/**
 * Descarga un adjunto PDF de un seguimiento.
 */
exports.downloadFollowUpAttachment = async (req, res) => {
  try {
    const { patientId, followUpId, attachmentId } = req.params;
    const record = await ClinicalRecord.findOne({
      patient: patientId,
    });
    if (!record) return res.status(404).json({ message: 'Ficha no encontrada' });
    const fu = record.followUps.id(followUpId);
    if (!fu) return res.status(404).json({ message: 'Seguimiento no encontrado' });
    // Mismo motivo que en la subida: el archivo es el contenido.
    if (esDelTerapeuta(fu) && !canReadTherapy(req)) {
      return res.status(403).json({ message: 'Esta consulta es privada del terapeuta' });
    }
    const att = fu.attachments.id(attachmentId);
    if (!att) return res.status(404).json({ message: 'Archivo no encontrado' });

    const filePath = rutaDelAdjunto(att, req.clinicId);
    if (!filePath) {
      return res.status(404).json({ message: 'Archivo no existe en disco' });
    }
    res.setHeader('Content-Type', att.mimeType || 'application/pdf');
    res.setHeader(
      'Content-Disposition',
      `inline; filename="${encodeURIComponent(att.originalName)}"`
    );
    fs.createReadStream(filePath).pipe(res);
  } catch (error) {
    res.status(500).json({ message: 'Error al descargar archivo', error: error.message });
  }
};

/**
 * Elimina un adjunto PDF de un seguimiento.
 */
exports.deleteFollowUpAttachment = async (req, res) => {
  try {
    const { patientId, followUpId, attachmentId } = req.params;
    const record = await ClinicalRecord.findOne({
      patient: patientId,
    });
    if (!record) return res.status(404).json({ message: 'Ficha no encontrada' });
    const fu = record.followUps.id(followUpId);
    if (!fu) return res.status(404).json({ message: 'Seguimiento no encontrado' });
    // Mismo motivo que en la subida: el archivo es el contenido.
    if (esDelTerapeuta(fu) && !canReadTherapy(req)) {
      return res.status(403).json({ message: 'Esta consulta es privada del terapeuta' });
    }
    const att = fu.attachments.id(attachmentId);
    if (!att) return res.status(404).json({ message: 'Archivo no encontrado' });

    // Un profesional puede retirar únicamente el archivo que él mismo subió.
    // El administrador conserva la capacidad de corregir cualquier adjunto.
    // Los adjuntos antiguos sin `uploadedBy` quedan solo para administración:
    // no es seguro adivinar su autor a partir del autor del seguimiento.
    const isAdmin = !!req.user?.isSuperAdmin || ['admin', 'administrador'].includes(req.role);
    const isUploader = att.uploadedBy && String(att.uploadedBy) === String(req.user?._id);
    if (!isAdmin && !isUploader) {
      return res.status(403).json({ message: 'Solo puedes eliminar los archivos que tú subiste' });
    }

    const filePath = rutaDelAdjunto(att, req.clinicId);
    if (filePath) { try { fs.unlinkSync(filePath); } catch (_) {} }
    att.deleteOne();
    await record.save();
    res.json({ message: 'Archivo eliminado' });
  } catch (error) {
    res.status(500).json({ message: 'Error al eliminar archivo', error: error.message });
  }
};

/**
 * LO QUE SE ESCRIBIÓ EN ESTA CITA CONCRETA.
 *
 * Desde la agenda, ver la receta de una visita terminada obligaba a abrir la
 * ficha del paciente y buscar el seguimiento por fecha entre todos los suyos.
 * Con dos consultas el mismo día —o con la enfermera y el doctor escribiendo
 * cada uno lo suyo— eso es adivinar, y adivinar una receta no vale.
 *
 * EL VÍNCULO YA EXISTÍA y no se estaba usando: cada turno guarda el `_id` del
 * seguimiento que escribió (`turns[].followUp`, lo sella `completarTurno`). Eso
 * es exacto, incluye a todos los que atendieron y no depende de fechas.
 *
 * EL RESPALDO, para lo que no lo tiene. En producción una de cada tres citas
 * atendidas no lleva ese sello: son las que se cerraron con el botón de
 * finalizar sin escribir nada, y las anteriores a los turnos. Ahí se busca por
 * el DÍA y por QUIÉN ATENDIÓ esta cita — las dos condiciones, no solo la fecha:
 * con dos doctores atendiendo al mismo paciente el mismo día, la fecha sola
 * mezclaría las dos consultas. Va marcado como `aproximado` para que la pantalla
 * pueda decir que eso es lo de ese día, no necesariamente lo de esta cita.
 */
exports.getFollowUpsByAppointment = async (req, res) => {
  try {
    const Appointment = require('../models/Appointment');
    const { isSameLocalDay } = require('../utils/appointmentDate');

    const apt = await Appointment.findOne({ _id: req.params.appointmentId })
      .select('clinic patient date startTime status turns doctor attendedByNurse serviceName autoSerumFollowUp')
      .lean();
    if (!apt) return res.status(404).json({ message: 'Cita no encontrada' });

    const record = await ClinicalRecord.findOne({ patient: apt.patient })
      .populate('followUps.createdBy', 'name specialty')
      .lean();
    if (!record) return res.json({ appointment: apt, followUps: [], aproximado: false });

    // El recorte del terapeuta se aplica ANTES de elegir: su consulta es privada
    // también por esta puerta — PERO LA RECETA SÍ SALE (sep-2026): con ella
    // cobra y dispensa mostrador, y ENFERMERÍA ve el suero que le toca aplicar.
    // El caso concreto: el suero que recetó el terapeuta nacía con su cita para
    // enfermería, pero el suero vivía dentro del seguimiento privado y la
    // enfermera reclamaba una cita «sin nada que aplicar». Lo demás de su sesión
    // sigue llegando como tocón.
    const todos = hideTherapyNotes(record, req, { conReceta: true }).followUps || [];

    /**
     * ENFERMERÍA SOLO VE LO QUE LE ASIGNÓ MOSTRADOR (sep-2026, a petición de la
     * clínica). Al entrar a atender le salía también la consulta del doctor de
     * esa misma cita —su seguimiento está sellado en el turno del doctor— con el
     * suero que él recetó, y ese no siempre es el que toca: lo que se aplica lo
     * decide mostrador en «Asignar atención» (el suero del paso, que puede ser
     * el recetado por el doctor o uno creado ahí; la hidroterapia y las
     * indicaciones van en la barra de atención). Así que para enfermería solo
     * cuentan los sellos de ENFERMERÍA: el suero de cada paso, el de serie del
     * servicio y sus propios partes. El turno del doctor no.
     */
    const lecturaDeEnfermero = esLecturaDeEnfermero(req);
    const turnosQueCuentan = (apt.turns || []).filter(
      (t) => !lecturaDeEnfermero || t.kind === 'enfermeria'
    );
    const sellados = new Set([
      ...turnosQueCuentan.map((t) => t.followUp),
      // El suero del paso y sus sueros adicionales (oct-2026).
      ...turnosQueCuentan.flatMap(require('../utils/appointmentTurns').seguimientosDeSueroDelTurno),
      apt.autoSerumFollowUp,
    ].filter(Boolean).map(String));
    let followUps = todos.filter((f) => sellados.has(String(f._id)));
    let aproximado = false;

    /**
     * Enfermería también cae al respaldo, pero con la regla MÁS ESTRICTA: solo
     * seguimientos del MISMO día y escritos por alguien de ESTA cita (su turno,
     * el doctor o el espejo `attendedByNurse`). El caso que la motivó: kike
     * reclamó una cita que quedó SIN turnos ni suero —la receta se sembró en la
     * OTRA cita duplicada del mismo día— y su pestaña de seguimientos se mostraba
     * en blanco, sin nada que lo explicara. Con el respaldo, al menos ve lo que
     * se le recetó ese día; lo de otras citas sigue sin colarse porque el filtro
     * de autor lo impide.
     */
    if (!followUps.length) {
      const idDe = (v) => String(v?._id || v || '');
      const atendieron = new Set(
        [...(apt.turns || []).map((t) => t.user), apt.doctor, apt.attendedByNurse]
          .filter(Boolean)
          .map(idDe)
      );
      // Para enfermería, un suero PENDIENTE de aplicar escrito ese día también
      // cuenta: es justo lo que tiene que poner, venga la cita que venga (el
      // caso Danny: la receta se sembró en la otra cita duplicada del día y la
      // suya no tenía ni turnos ni sello — ver el test de regresión).
      const sueroPendiente = (f) => (f.recetaItems || []).some(
        (i) => i.isSerum && !(i.administrations || []).length
      );
      const esEnfermero = req.role === 'enfermero';
      followUps = todos.filter((f) => {
        if (!isSameLocalDay(f.fecha, apt.date)) return false;
        // Tampoco por el respaldo le llega a enfermería la consulta del médico:
        // del día solo cuenta lo que escribió mostrador (el suero que mandó) y
        // su propio parte (ver arriba, «solo lo que le asignó mostrador»).
        if (lecturaDeEnfermero && isDoctorRole(f.createdByRole)) return false;
        // Sin nadie identificado (cita vieja sin turnos ni espejo) manda el día:
        // es lo único que hay, y es mejor que no enseñar nada.
        if (atendieron.size === 0 || atendieron.has(idDe(f.createdBy))) return true;
        return esEnfermero && sueroPendiente(f);
      });
      aproximado = followUps.length > 0;
    }

    /**
     * ENFERMERÍA VE SU RECORTADO (sep-2026): suero, hidroterapia pendiente,
     * comentarios de mostrador y su propio parte — sin nombres de doctores.
     * Va al FINAL, después de la selección: el filtro de suero pendiente del
     * respaldo lee `recetaItems` y `createdBy`, que aquí aún están enteros.
     */
    if (esLecturaDeEnfermero(req)) {
      followUps = redactarParaEnfermero({ followUps }, req).followUps;
      // Las dosis anteriores conservan su composición histórica. Cuando caja
      // separó las pendientes, mostrar solo la preparación que queda por aplicar.
      followUps = followUps.map((fu) => {
        const pending = (fu.recetaItems || []).filter((it) => it.isSerum
          && (it.administrations || []).length < Number(it.quantity));
        return pending.length ? { ...fu, recetaItems: pending } : fu;
      });
    }

    res.json({
      appointment: {
        _id: apt._id, date: apt.date, startTime: apt.startTime,
        status: apt.status, serviceName: apt.serviceName, patient: apt.patient,
      },
      followUps,
      aproximado,
    });
  } catch (error) {
    res.status(500).json({ message: 'Error al obtener la consulta de la cita', error: error.message });
  }
};

/**
 * Genera un PDF imprimible del seguimiento (receta, estudio/síntomas, observaciones,
 * tratamiento asociado) listo para entregar al paciente.
 */
exports.printFollowUp = async (req, res) => {
  try {
    const { patientId, followUpId } = req.params;
    const record = await ClinicalRecord.findOne({
      patient: patientId,
      // `prescriptionSignature`: qué quiere el profesional que salga al pie de
      // SU receta (su nombre, un alias o nada). Sin traerlo, la preferencia se
      // leería siempre como «lo de siempre» y el ajuste no haría nada.
    }).populate('followUps.createdBy', 'name specialty email signatureCert prescriptionSignature');
    if (!record) return res.status(404).json({ message: 'Ficha no encontrada' });

    const fu = record.followUps.id(followUpId);
    if (!fu) return res.status(404).json({ message: 'Seguimiento no encontrado' });

    /**
     * LA CONSULTA DEL TERAPEUTA NO SALE EN PDF PARA NADIE MAS.
     *
     * Esta era la fuga de verdad: el recorte de la API no sirve de nada si
     * cualquiera con el id del seguimiento se lo baja en PDF. Y la guardia de la
     * ruta no basta, porque requireRole('doctor') expande a TODAS las
     * especialidades: odontologia, optica, cajero y enfermero entran aqui.
     */
    if (esDelTerapeuta(fu) && !canReadTherapy(req)) {
      return res.status(403).json({ message: 'Esta consulta es privada del terapeuta' });
    }

    const patient = await Patient.findById(patientId);
    const Clinic = require('../models/Clinic');
    const clinic = await Clinic.findById(req.clinicId);
    // Quien firma es EL AUTOR de la consulta, no quien pulsa imprimir: la receta
    // es del médico que atendió, aunque el PDF lo saque recepción.
    const autor = fu.createdBy || null;
    const verificacion = await prepararVerificacion(autor);
    // Y por lo mismo, los rótulos salen del rol CON EL QUE SE ESCRIBIÓ: la hoja
    // del terapeuta dice «Suplemento / Natural / Homeopático» y «Coaching de
    // cambio de hábitos» la imprima quien la imprima.
    const rotulos = recetaEtiquetas(esDelTerapeuta(fu));

    // Fecha en dd/mm/aaaa. Ver `fechaDocumento`: el día se lee en UTC porque
    // guardado como medianoche UTC, en Ecuador sería el día anterior.
    const fmtDate = fechaDocumento(fu.fecha);
    // Los signos vitales NO se imprimen aquí: ver el comentario del cuerpo del
    // documento. Van en la hoja MSP, que es la de la consulta.
    // Receta óptica
    const rxOd = fu.opticaRx?.od || {};
    const rxOi = fu.opticaRx?.oi || {};
    const hasOptica = ['sph','cyl','ax','add','dnp','alt'].some((c) => (rxOd[c] || rxOi[c]));
    const opticaHtml = hasOptica ? `
      <div class="label" style="margin-top:8px">Receta óptica (RX)</div>
      <table>
        <thead><tr><th>RX</th><th>SPH</th><th>CYL</th><th>AX</th><th>ADD</th><th>DNP</th><th>ALT</th></tr></thead>
        <tbody>
          <tr><td style="padding:6px 8px;border:1px solid #e2e8f0"><b>OD</b></td>
            ${['sph','cyl','ax','add','dnp','alt'].map((c) => `<td style="padding:6px 8px;border:1px solid #e2e8f0">${rxOd[c] || '—'}</td>`).join('')}
          </tr>
          <tr><td style="padding:6px 8px;border:1px solid #e2e8f0"><b>OI</b></td>
            ${['sph','cyl','ax','add','dnp','alt'].map((c) => `<td style="padding:6px 8px;border:1px solid #e2e8f0">${rxOi[c] || '—'}</td>`).join('')}
          </tr>
        </tbody>
      </table>` : '';
    // Los ítems se guardan juntos en recetaItems; se separan por `isService`
    // (servicios/programas = Derivaciones, el resto = Receta de insumos).
    //
    // `celda` ESCAPA el texto. Desde que la receta se escribe a mano (antes los
    // nombres venían del catálogo de productos), el médico puede teclear
    // "Ibuprofeno <400 mg>" o "Suero A&D": sin escapar, el navegador se comería
    // ese trozo al imprimir y el medicamento saldría cambiado en la hoja que se
    // lleva el paciente.
    const escHtml = (s) =>
      String(s == null ? '' : s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
    const celda = (v, extra = '') =>
      `<td style="padding:6px 8px;border:1px solid #e2e8f0${extra}">${escHtml(v) || '—'}</td>`;
    // Un suero lleva una fila extra con la preparación (cloruro + ampollas y
    // moléculas). Va DEBAJO y a todo el ancho porque es una lista, no una celda:
    // metida en la columna de indicaciones salía en una tira ilegible, y es
    // exactamente lo que enfermería tiene que leer antes de pinchar.
    const recetaRows = (fu.recetaItems || [])
      .filter((it) => !it.isService)
      .map((it) => {
        const preparacion = describeSuero(it);
        return `
        <tr>
          ${celda(it.name)}
          ${celda(it.quantity || 1, ';text-align:center')}
          ${celda(it.dose)}
          ${celda(it.frequency)}
          ${celda(it.duration)}
          ${celda(it.instructions)}
        </tr>${
          preparacion
            ? `
        <tr>
          <td colspan="6" style="padding:6px 8px;border:1px solid #e2e8f0;background:#f0f9ff">
            <b>Preparación del suero:</b> ${escHtml(preparacion)}
          </td>
        </tr>`
            : ''
        }`;
      })
      .join('');
    const derivacionRows = (fu.recetaItems || [])
      .filter((it) => it.isService)
      .map(
        (it) => `
        <tr>
          ${celda(it.name)}
          ${celda(it.instructions)}
        </tr>`
      )
      .join('');

    const html = `<!DOCTYPE html><html><head><meta charset="utf-8"/>
<style>
  body{font-family:Arial,sans-serif;color:#1e293b;padding:30px;}
  h1{color:#047857;margin:0 0 4px 0;}
  .header{border-bottom:2px solid #10b981;padding-bottom:12px;margin-bottom:18px;}
  .box{background:#f0fdf4;border-radius:8px;padding:10px 12px;margin-bottom:12px;}
  .label{font-size:11px;color:#047857;text-transform:uppercase;font-weight:600;margin-bottom:3px;}
  table{width:100%;border-collapse:collapse;font-size:12px;}
  th{background:#ecfdf5;text-align:left;padding:6px 8px;border:1px solid #e2e8f0;}
  .grid{display:grid;grid-template-columns:1fr 1fr;gap:10px;margin-bottom:12px;}
  .footer{margin-top:30px;font-size:11px;color:#64748b;border-top:1px dashed #cbd5e1;padding-top:8px;}
  .sign{margin-top:60px;text-align:center;font-size:11px;}
  ${FIRMA_CSS}
</style></head><body>
  <div class="header">
    <h1>${clinic?.nombreComercial || clinic?.name || 'Clínica'}</h1>
    <div style="font-size:12px;color:#64748b">${clinic?.direccion || ''} · ${clinic?.telefono || ''}</div>
    <div style="margin-top:6px;font-size:13px;font-weight:600">Receta médica / Indicaciones</div>
  </div>

  <div class="grid">
    <div class="box"><div class="label">Paciente</div><div>${patient?.firstName || ''} ${patient?.lastName || ''}</div></div>
    <div class="box"><div class="label">Cédula</div><div>${patient?.cedula || '—'}</div></div>
    <div class="box"><div class="label">Edad</div><div>${record.edad || '—'}</div></div>
    <div class="box"><div class="label">Fecha</div><div>${fmtDate}</div></div>
  </div>

  <!--
    ESTA HOJA ES LA RECETA, NO LA CONSULTA.
    Es el papel que se lleva el paciente: lo que tiene que tomar, lo que tiene
    que hacer y a dónde tiene que ir. Antes salían además los signos vitales, el
    motivo de consulta, el estudio/síntomas, las observaciones y la ficha de la
    especialidad — la anamnesis entera en la mano del paciente y de quien la
    lea por el camino. Todo eso es historia clínica y ya se imprime donde le
    corresponde: la hoja MSP HCU-form.002 (una consulta) y la HCU-form.005
    (el historial).
  -->

  ${recetaRows ? `<div class="label" style="margin-top:8px">Receta</div>
    <table><thead><tr>
      <th>${escHtml(rotulos.item)}</th>
      <th style="text-align:center">Cant.</th>
      <th>Dosis</th>
      <th>Frecuencia</th>
      <th>Duración</th>
      <th>Indicaciones</th>
    </tr></thead><tbody>${recetaRows}</tbody></table>` : ''}

  ${derivacionRows ? `<div class="label" style="margin-top:8px">Derivaciones</div>
    <table><thead><tr>
      <th>Servicio / Programa</th>
      <th>Indicaciones</th>
    </tr></thead><tbody>${derivacionRows}</tbody></table>` : ''}

  ${fu.receta ? `<div class="box" style="margin-top:10px"><div class="label">Receta (notas adicionales)</div><div style="white-space:pre-wrap">${fu.receta}</div></div>` : ''}

  ${fu.recomendacionesNoFarmacologicas ? `<div class="box"><div class="label">${escHtml(rotulos.consejos)}</div><div style="white-space:pre-wrap">${escHtml(fu.recomendacionesNoFarmacologicas)}</div></div>` : ''}

  <!-- La RX óptica sí: para el óptico, la graduación ES la receta. -->
  ${opticaHtml}

  <!--
    AL PIE VA LO QUE EL PROFESIONAL HAYA ELEGIDO: su nombre, un alias («Shiluv»)
    o nada. Es una preferencia suya, de Configuración de cuenta, y SOLO vale
    aquí: la hoja MSP lleva su nombre completo por ley. Ver identidadEnReceta en
    utils/pdfSignature.
  -->
  <div class="sign">
    ${bloqueFirmaHtml(autor, { esc: escHtml, paraReceta: true, qr: verificacion?.qr })}
  </div>

  <div class="footer">Documento generado el ${new Date().toLocaleString('es-EC')}</div>
</body></html>`;

    const pdf = await renderClinicalPdf(html, {
      format: 'A4',
      margin: { top: '15mm', bottom: '15mm', left: '12mm', right: '12mm' },
    });

    /**
     * FIRMA ELECTRÓNICA de la receta, con el certificado del médico que atendió.
     *
     * Si no tiene certificado (o está vencido) la receta sale igual, sin firmar:
     * dejar al paciente sin su receta porque a alguien le falte configurar algo
     * sería peor que entregarla sin firma. El recuadro visible ya dice cuál de
     * las dos cosas es, así que nadie se confunde.
     */
    const { pdf: pdfFinal, firmado } = await firmarPdfConUsuario(pdf, autor, {
      reason: 'Receta médica / Indicaciones',
      location: clinic?.nombreComercial || clinic?.name || '',
    });
    if (verificacion) {
      if (!firmado) throw new Error('No se pudo firmar el documento; no se generó el QR de verificación.');
      await registrarVerificacion(verificacion, pdfFinal, 'receta');
    }

    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('X-Firma-Electronica', firmado ? 'si' : 'no');
    res.setHeader('Content-Disposition', `inline; filename="receta_${followUpId}.pdf"`);
    res.end(pdfFinal);
  } catch (error) {
    console.error('Error generando PDF de seguimiento:', error);
    res.status(500).json({ message: 'Error al generar PDF', error: error.message });
  }
};

/**
 * Genera la hoja oficial MSP HCU-form.002 / 2021 (Consulta Externa) de una
 * consulta: ensambla la Ficha (A datos, C/D antecedentes) con el seguimiento
 * (B motivo, E enfermedad actual, F constantes, G revisión, H examen físico,
 * I diagnósticos, J plan, K profesional).
 */
exports.printMspForm = async (req, res) => {
  try {
    const { patientId, followUpId } = req.params;
    const record = await ClinicalRecord.findOne({
      patient: patientId,
    }).populate('followUps.createdBy', 'name specialty email cedula signatureCert');
    if (!record) return res.status(404).json({ message: 'Ficha no encontrada' });
    const fu = record.followUps.id(followUpId);
    if (!fu) return res.status(404).json({ message: 'Seguimiento no encontrado' });

    /**
     * LA CONSULTA DEL TERAPEUTA NO SALE EN PDF PARA NADIE MAS.
     *
     * Esta era la fuga de verdad: el recorte de la API no sirve de nada si
     * cualquiera con el id del seguimiento se lo baja en PDF. Y la guardia de la
     * ruta no basta, porque requireRole('doctor') expande a TODAS las
     * especialidades: odontologia, optica, cajero y enfermero entran aqui.
     */
    if (esDelTerapeuta(fu) && !canReadTherapy(req)) {
      return res.status(403).json({ message: 'Esta consulta es privada del terapeuta' });
    }

    const patient = await Patient.findById(patientId);
    const Clinic = require('../models/Clinic');
    const clinic = await Clinic.findById(req.clinicId);

    const esc = (s) =>
      String(s == null ? '' : s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
    const val = (s) => (s == null || s === '' ? '&nbsp;' : esc(s));
    const fmtDate = fechaDocumento;

    // Nombres/apellidos: el modelo guarda firstName/lastName combinados.
    const nombres = (patient?.firstName || '').split(/\s+/);
    const apellidos = (patient?.lastName || '').split(/\s+/);
    const edad = record.edad ?? patient?.computedAge ?? patient?.age ?? '';
    const sexo = patient?.gender ? patient.gender.charAt(0).toUpperCase() : '';

    const mapChecks = (arr) => Object.fromEntries((arr || []).map((c) => [c.key, c]));
    // Rejilla de casillas MSP (numeradas), 5 por fila; debajo, detalles de las marcadas.
    const renderChecks = (catalog, arr) => {
      const m = mapChecks(arr);
      const cells = catalog.map((cat, i) => {
        const c = m[cat.key];
        const on = c && c.marked;
        return `<td class="chk${on ? ' on' : ''}"><span class="cn">${i + 1}.</span> ${esc(cat.label)} <span class="mk">${on ? '✕' : ''}</span></td>`;
      });
      let rows = '';
      const perRow = 5;
      for (let i = 0; i < cells.length; i += perRow) {
        let row = cells.slice(i, i + perRow).join('');
        // Completa la última fila para mantener el ancho uniforme.
        const missing = perRow - (cells.length - i < perRow ? cells.length - i : perRow);
        if (missing > 0 && i + perRow >= cells.length) row += '<td class="chk empty"></td>'.repeat(missing);
        rows += `<tr>${row}</tr>`;
      }
      const details = catalog
        .map((cat) => {
          const c = m[cat.key];
          return c && (c.marked || c.detail) ? `<div><b>${esc(cat.label)}:</b> ${esc(c.detail || '—')}</div>` : '';
        })
        .join('');
      return `<table class="checks">${rows}</table>${details ? `<div class="det">${details}</div>` : ''}`;
    };

    const vs = fu.vitalSigns || {};
    const imc = vs.weight && vs.height ? (Number(vs.weight) / Math.pow(Number(vs.height) / 100, 2)).toFixed(2) : '';

    // Receta / derivaciones (parte del plan de tratamiento).
    const recetaItems = (fu.recetaItems || []).filter((it) => !it.isService);
    const derivItems = (fu.recetaItems || []).filter((it) => it.isService);
    // El terapeuta no llena esta hoja (la suya no es la MSP), pero si alguien la
    // imprime desde su consulta, la columna tiene que decir lo que él receta.
    const rotulos = recetaEtiquetas(esDelTerapeuta(fu));
    const recetaHtml = recetaItems.length
      ? `<div class="sub">Receta</div><table class="grid"><tr><th>${esc(rotulos.item)}</th><th>Cant.</th><th>Dosis</th><th>Frecuencia</th><th>Duración</th><th>Indicaciones</th></tr>${recetaItems
          .map((it) => {
            const fila = `<tr><td>${val(it.name)}</td><td class="c">${it.quantity || 1}</td><td>${val(it.dose)}</td><td>${val(it.frequency)}</td><td>${val(it.duration)}</td><td>${val(it.instructions)}</td></tr>`;
            // La preparación del suero va en su propia fila a todo el ancho: es
            // una lista de ampollas, no cabe en una celda.
            const prep = describeSuero(it);
            return prep
              ? `${fila}<tr><td colspan="6"><b>Preparación del suero:</b> ${esc(prep)}</td></tr>`
              : fila;
          })
          .join('')}</table>`
      : '';
    const derivHtml = derivItems.length
      ? `<div class="sub">Derivaciones</div><table class="grid"><tr><th>Servicio / Programa</th><th>Indicaciones</th></tr>${derivItems
          .map((it) => `<tr><td>${val(it.name)}</td><td>${val(it.instructions)}</td></tr>`)
          .join('')}</table>`
      : '';

    // I. Diagnósticos (rellena a 6 filas como la hoja oficial).
    const dx = fu.diagnosticos || [];
    let dxRows = '';
    for (let i = 0; i < Math.max(6, dx.length); i++) {
      const d = dx[i] || {};
      dxRows += `<tr><td class="c">${i + 1}.</td><td>${val(d.descripcion || d.cieDescripcion)}</td><td class="c">${val(d.cie)}</td><td class="c">${d.presuntivo ? '✕' : '&nbsp;'}</td><td class="c">${d.definitivo ? '✕' : '&nbsp;'}</td></tr>`;
    }

    const doc = fu.createdBy || {};
    const verificacion = await prepararVerificacion(doc);

    const html = `<!DOCTYPE html><html><head><meta charset="utf-8"/>
<style>
  * { box-sizing: border-box; }
  body { font-family: Arial, Helvetica, sans-serif; color:#111; font-size:10px; margin:0; }
  .bar { background:#d9d9ef; font-weight:bold; font-size:12px; padding:4px 6px; border:1px solid #444; margin-top:8px; }
  .bar .note { float:right; font-size:7.5px; font-weight:normal; color:#333; max-width:45%; text-align:right; }
  table { width:100%; border-collapse:collapse; }
  .info td { border:1px solid #888; padding:3px 5px; vertical-align:top; }
  .info .lbl { background:#d7ecd7; font-weight:bold; font-size:8px; white-space:nowrap; }
  .box { border:1px solid #888; border-top:none; padding:5px 6px; min-height:26px; white-space:pre-wrap; }
  .checks { margin-top:2px; }
  .checks td { border:1px solid #999; padding:3px 4px; font-size:8px; width:20%; vertical-align:top; height:22px; }
  .checks td.on { background:#d7ecd7; font-weight:bold; }
  .checks td.empty { background:#f4f4f4; }
  .checks .cn { color:#555; font-weight:bold; }
  .checks .mk { float:right; color:#046a04; font-weight:bold; }
  .det { border:1px solid #888; border-top:none; padding:4px 6px; font-size:8px; line-height:1.5; }
  .grid th, .grid td { border:1px solid #999; padding:3px 5px; font-size:8.5px; text-align:left; }
  .grid th { background:#ececf7; }
  .grid td.c, .grid th.c { text-align:center; }
  .vit th, .vit td { border:1px solid #999; padding:3px 2px; font-size:7.5px; text-align:center; }
  .vit th { background:#d7ecd7; }
  .sub { font-weight:bold; font-size:9px; margin:6px 0 2px; }
  .page2 { page-break-before: always; }
  .sign td { border:1px solid #888; padding:4px 6px; font-size:8px; height:40px; vertical-align:top; }
  .sign .lbl { background:#d7ecd7; font-weight:bold; text-align:center; }
  .title { text-align:right; font-weight:bold; font-size:12px; margin-top:6px; }
  .foot { font-size:7px; color:#666; margin-top:4px; }
  ${FIRMA_CSS}
</style></head><body>

  <!-- A. DATOS DEL ESTABLECIMIENTO Y USUARIO / PACIENTE -->
  <div class="bar">A. DATOS DEL ESTABLECIMIENTO Y USUARIO / PACIENTE</div>
  <table class="info">
    <tr>
      <td class="lbl">Institución del sistema</td><td>&nbsp;</td>
      <td class="lbl">Establecimiento de salud</td><td>${val(clinic?.nombreComercial || clinic?.name)}</td>
      <td class="lbl">N.º historia clínica única</td><td>${val(patient?.cedula)}</td>
    </tr>
    <tr>
      <td class="lbl">Primer apellido</td><td>${val(apellidos[0])}</td>
      <td class="lbl">Segundo apellido</td><td>${val(apellidos.slice(1).join(' '))}</td>
      <td class="lbl">Sexo</td><td>${val(sexo)}</td>
    </tr>
    <tr>
      <td class="lbl">Primer nombre</td><td>${val(nombres[0])}</td>
      <td class="lbl">Segundo nombre</td><td>${val(nombres.slice(1).join(' '))}</td>
      <td class="lbl">Edad (años)</td><td>${val(edad)}</td>
    </tr>
  </table>

  <!-- B. MOTIVO DE CONSULTA -->
  <div class="bar">B. MOTIVO DE CONSULTA <span class="note">${fu.tipoConsulta === 'primera' ? 'PRIMERA [✕]' : 'PRIMERA [ ]'} &nbsp; ${fu.tipoConsulta === 'subsecuente' ? 'SUBSECUENTE [✕]' : 'SUBSECUENTE [ ]'}</span></div>
  <div class="box">${val(fu.descripcion || fu.motivoConsulta)}</div>

  <!-- C. ANTECEDENTES PATOLÓGICOS PERSONALES -->
  <div class="bar">C. ANTECEDENTES PATOLÓGICOS PERSONALES <span class="note">Datos clínico-quirúrgicos, obstétricos, alérgicos relevantes</span></div>
  ${renderChecks(ANTECEDENTES_PERSONALES_CATEGORIAS, record.patologicosPersonales)}
  ${record.datosRelevantes ? `<div class="det"><b>Relevantes:</b> ${esc(record.datosRelevantes)}</div>` : ''}
  ${
    // Quirúrgicos, medicación habitual y alergias. La hoja oficial los mete en el
    // renglón de "relevantes" de arriba; aquí van desglosados porque es como se
    // capturan y porque la alergia es lo primero que hay que ver antes de recetar.
    [
      ['Quirúrgicos', record.antecedentesQuirurgicos],
      ['Medicación habitual', record.antecedentesMedicamentos],
      ['Alergias', record.alergias],
    ]
      .filter(([, v]) => String(v || '').trim())
      .map(([k, v]) => `<div class="det"><b>${k}:</b> ${esc(v)}</div>`)
      .join('')
  }

  <!-- HÁBITOS -->
  ${
    (record.habitos || []).length || String(record.habitosDetalle || '').trim()
      ? `<div class="bar">HÁBITOS <span class="note">Tabaco · alcohol · drogas · alimentación · actividad física</span></div>
  ${renderChecks(HABITOS_CATEGORIAS, record.habitos)}
  ${record.habitosDetalle ? `<div class="det"><b>Detalle:</b> ${esc(record.habitosDetalle)}</div>` : ''}`
      : ''
  }

  <!-- D. ANTECEDENTES PATOLÓGICOS FAMILIARES -->
  <div class="bar">D. ANTECEDENTES PATOLÓGICOS FAMILIARES</div>
  ${renderChecks(ANTECEDENTES_CATEGORIAS, record.patologicosFamiliares)}
  ${record.datosRelevantesFamiliares ? `<div class="det"><b>Relevantes:</b> ${esc(record.datosRelevantesFamiliares)}</div>` : ''}

  <!-- E. ENFERMEDAD O PROBLEMA ACTUAL -->
  <div class="bar">E. ENFERMEDAD O PROBLEMA ACTUAL <span class="note">Cronología · localización · características · intensidad · frecuencia · factores agravantes</span></div>
  <div class="box">${val(fu.enfermedadActual)}${fu.estudioSintomas ? `\n\nEstudio o síntomas: ${esc(fu.estudioSintomas)}` : ''}</div>

  <!-- F. CONSTANTES VITALES Y ANTROPOMETRÍA -->
  <div class="bar">F. CONSTANTES VITALES Y ANTROPOMETRÍA</div>
  <table class="vit">
    <tr><th>Fecha</th><th>Hora</th><th>Temp (°C)</th><th>P. Arterial</th><th>Pulso/min</th><th>F. Resp/min</th><th>Peso (Kg)</th><th>Talla (cm)</th><th>IMC</th><th>P. Abdom.</th><th>Hb cap.</th><th>Glucosa</th><th>SatO₂ %</th></tr>
    <tr><td>${fmtDate(fu.fecha)}</td><td>${val(vs.hora)}</td><td>${val(vs.temperature)}</td><td>${val(vs.bloodPressure)}</td><td>${val(vs.heartRate)}</td><td>${val(vs.respiratoryRate)}</td><td>${val(vs.weight)}</td><td>${val(vs.height)}</td><td>${val(imc)}</td><td>${val(vs.abdominalPerimeter)}</td><td>${val(vs.capillaryHemoglobin)}</td><td>${val(vs.glucose)}</td><td>${val(vs.oxygenSaturation)}</td></tr>
  </table>

  <!-- G. REVISIÓN ACTUAL DE ÓRGANOS Y SISTEMAS -->
  <div class="bar">G. REVISIÓN ACTUAL DE ÓRGANOS Y SISTEMAS <span class="note">Marcar cuando presente patología y describa</span></div>
  ${renderChecks(REVISION_SISTEMAS, fu.revisionSistemas)}
  ${fu.revisionSistemasHallazgos ? `<div class="det"><b>Hallazgos:</b> ${esc(fu.revisionSistemasHallazgos)}</div>` : ''}

  <!-- PÁGINA 2 -->
  <div class="page2"></div>

  <!-- H. EXAMEN FÍSICO -->
  <div class="bar">H. EXAMEN FÍSICO — REGIONAL <span class="note">Marcar cuando presente patología y describa</span></div>
  ${renderChecks(EXAMEN_REGIONAL, fu.examenFisico?.regional)}
  <div class="bar">H. EXAMEN FÍSICO — SISTÉMICO</div>
  ${renderChecks(EXAMEN_SISTEMICO, fu.examenFisico?.sistemico)}
  ${fu.examenFisico?.hallazgos ? `<div class="det"><b>Hallazgos:</b> ${esc(fu.examenFisico.hallazgos)}</div>` : ''}

  <!-- I. DIAGNÓSTICO -->
  <div class="bar">I. DIAGNÓSTICO <span class="note">PRE = presuntivo · DEF = definitivo</span></div>
  <table class="grid"><tr><th class="c">#</th><th>Descripción</th><th class="c">CIE</th><th class="c">PRE</th><th class="c">DEF</th></tr>${dxRows}</table>

  <!-- J. PLAN DE TRATAMIENTO -->
  <div class="bar">J. PLAN DE TRATAMIENTO <span class="note">Diagnóstico, terapéutico y educacional</span></div>
  <div class="box">${val(fu.planTratamiento)}</div>
  ${fu.recomendacionesNoFarmacologicas ? `<div class="bar">RECOMENDACIONES NO FARMACOLÓGICAS <span class="note">Dieta · ejercicio · reposo · hábitos</span></div><div class="box">${esc(fu.recomendacionesNoFarmacologicas)}</div>` : ''}
  ${fu.evolucion ? `<div class="bar">EVOLUCIÓN <span class="note">Cómo evoluciona respecto de controles anteriores</span></div><div class="box">${esc(fu.evolucion)}</div>` : ''}
  ${fu.indicaciones ? `<div class="bar">INDICACIONES <span class="note">Observaciones y recomendaciones del estudio</span></div><div class="box">${esc(fu.indicaciones)}</div>` : ''}
  ${recetaHtml}
  ${derivHtml}

  <!-- K. DATOS DEL PROFESIONAL RESPONSABLE -->
  <div class="bar">K. DATOS DEL PROFESIONAL RESPONSABLE</div>
  <table class="sign">
    <tr>
      <td class="lbl">Fecha</td><td class="lbl">Nombre y apellidos</td><td class="lbl">N.º documento</td><td class="lbl">Firma / Sello</td>
    </tr>
    <tr>
      <td>${fmtDate(fu.fecha)}</td>
      <td>${val(doc.name)}${doc.specialty ? `<br/><span style="font-size:7px;color:#555">${esc(doc.specialty)}</span>` : ''}</td>
      <td>${val(doc.cedula)}</td>
      <td>${bloqueFirmaHtml(doc, { esc, qr: verificacion?.qr })}</td>
    </tr>
  </table>

  <div class="title">CONSULTA EXTERNA — HCU-form.002 / 2021</div>
  <div class="foot">Generado el ${new Date().toLocaleString('es-EC')}</div>
</body></html>`;

    const pdf = await renderClinicalPdf(html, {
      format: 'A4',
      margin: { top: '10mm', bottom: '10mm', left: '8mm', right: '8mm' },
      printBackground: true,
    });

    // La hoja 002 es UNA consulta con UN profesional responsable (bloque K), así
    // que se firma con su certificado igual que la receta. La 005 NO se firma:
    // recorre consultas de varios médicos y una sola firma diría que todas son
    // de la misma persona.
    const { pdf: pdfFinal, firmado } = await firmarPdfConUsuario(pdf, fu.createdBy, {
      reason: 'Consulta externa · HCU-form.002',
      location: clinic?.nombreComercial || clinic?.name || '',
    });
    if (verificacion) {
      if (!firmado) throw new Error('No se pudo firmar el documento; no se generó el QR de verificación.');
      await registrarVerificacion(verificacion, pdfFinal, 'hcu002');
    }

    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('X-Firma-Electronica', firmado ? 'si' : 'no');
    res.setHeader('Content-Disposition', `inline; filename="HCU002_${followUpId}.pdf"`);
    res.end(pdfFinal);
  } catch (error) {
    console.error('Error generando HCU-form.002:', error);
    res.status(500).json({ message: 'Error al generar el formulario MSP', error: error.message });
  }
};

/**
 * Genera la hoja oficial MSP HCU-form.005 / 2008 — EVOLUCIÓN Y PRESCRIPCIONES.
 *
 * Es la HISTORIA del paciente, no una consulta: «conservar un registro
 * secuencial del progreso clínico, variaciones del tratamiento y prescripciones»
 * (instructivo del MSP). Por eso va TODA la ficha en orden cronológico
 * ascendente, y no un seguimiento suelto como la HCU-form.002.
 *
 * El formulario tiene dos bloques y una columna de enfermería:
 *   1 EVOLUCIÓN      · fecha, hora y notas. Firma al pie de cada nota.
 *   2 PRESCRIPCIONES · farmacoterapia e indicaciones para enfermería y otro
 *                      personal. Firma al pie del grupo de prescripciones.
 *     ADMINISTRACIÓN · la administración verificada de cada prescripción, con la
 *                      firma de enfermería. La hoja oficial dice literalmente
 *                      «ESCRIBIR CON ROJO», y por eso esa columna va en rojo: es
 *                      lo que la distingue de un vistazo de lo que mandó el
 *                      médico. Sale de las aplicaciones de suero que registra
 *                      enfermería, con su hora y su nombre.
 */
exports.printHcu005 = async (req, res) => {
  try {
    const { patientId } = req.params;
    const record = await ClinicalRecord.findOne({ patient: patientId })
      .populate('followUps.createdBy', 'name specialty cedula');
    if (!record) return res.status(404).json({ message: 'Ficha no encontrada' });

    const patient = await Patient.findById(patientId);
    const Clinic = require('../models/Clinic');
    // El «Establecimiento» de la HCU-005 es la EMPRESA, no la sucursal (dic-2026).
    const clinic = await Clinic.findById(req.clinicId).populate('company', 'name nombreComercial').lean();
    const establecimiento = clinic?.company?.nombreComercial || clinic?.company?.name || clinic?.nombreComercial || clinic?.name;

    const esc = (s) =>
      String(s == null ? '' : s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
    const val = (s) => (s == null || s === '' ? '&nbsp;' : esc(s));
    const fechaDe = fechaDocumento;
    const horaDe = (d) => {
      if (!d) return '';
      const x = new Date(d);
      return `${String(x.getHours()).padStart(2, '0')}:${String(x.getMinutes()).padStart(2, '0')}`;
    };
    // Solo las casillas marcadas: la 005 es un relato, no la rejilla de la 002.
    const marcadas = (catalogo, arr) => {
      const m = new Map((arr || []).map((c) => [c.key, c]));
      return catalogo.filter((cat) => m.get(cat.key)?.marked).map((cat) => cat.label);
    };

    const nombres = (patient?.firstName || '').trim();
    const apellidos = (patient?.lastName || '').trim();
    const edad = record.edad ?? patient?.computedAge ?? patient?.age ?? '';
    const sexo = patient?.gender ? patient.gender.charAt(0).toUpperCase() : '';

    // Orden CRONOLÓGICO ASCENDENTE: la hoja es un registro secuencial y se lee
    // de la primera consulta a la última, al revés que el historial en pantalla.
    /**
     * La hoja 005 es la historia ENTERA, asi que aqui no se rechaza: se QUITAN
     * las consultas del terapeuta a quien no le corresponde verlas. La hoja
     * sigue saliendo completa para el terapeuta y la administracion.
     *
     * Se quitan del todo en vez de dejar el tocon porque esto es un documento
     * legal que se imprime y se archiva: una fila que solo diga "atendido por
     * terapeuta" no aporta nada al relato y si invita a preguntar por ella.
     */
    const puedeVerTerapia = canReadTherapy(req);
    const seguimientos = [...(record.followUps || [])]
      .filter((fu) => puedeVerTerapia || !esDelTerapeuta(fu))
      .sort((a, b) => new Date(a.fecha) - new Date(b.fecha));

    const filas = seguimientos.map((fu) => {
      // ── 1. NOTAS DE EVOLUCIÓN ──
      const notas = [];
      if (fu.kind === 'enfermeria') notas.push('<b>[Enfermería]</b>');
      if (fu.descripcion || fu.motivoConsulta) {
        notas.push(`<b>Motivo:</b> ${esc(fu.descripcion || fu.motivoConsulta)}`);
      }
      if (fu.enfermedadActual) notas.push(`<b>Enfermedad actual:</b> ${esc(fu.enfermedadActual)}`);
      /**
       * QUÉ APLICÓ ENFERMERÍA. En la hoja oficial esto es media nota de
       * evolución: sin ello el parte decía «aplicación de enfermería» y nada
       * más, y la historia clínica no puede omitir lo que entró por la vena.
       */
      if ((fu.aplicaciones || []).length) {
        const { resumenAplicacion, fueAplicada } = require('../utils/nurseApplications');
        const puestas = fu.aplicaciones.filter(fueAplicada);
        if (puestas.length) {
          notas.push(
            `<b>Se aplicó:</b> ${esc(puestas.map(resumenAplicacion).filter(Boolean).join(' · '))}`
          );
        }
        const noPuesto = puestas.flatMap((a) =>
          (a.components || [])
            .filter((c) => Number(c.quantityApplied) < Number(c.quantityPrescribed))
            .map((c) => `${c.name}${c.omitReason ? ` (${c.omitReason})` : ''}`)
        );
        if (noPuesto.length) notas.push(`<b>No se aplicó:</b> ${esc(noPuesto.join(' · '))}`);
        // El suero entero que no se pudo poner (sin vena, presión baja…).
        const fallidas = fu.aplicaciones.filter((a) => !fueAplicada(a));
        if (fallidas.length) {
          notas.push(`<b>No se pudo aplicar:</b> ${esc(fallidas.map(resumenAplicacion).join(' · '))}`);
        }
      }

      const vs = fu.vitalSigns || {};
      const signos = [
        vs.bloodPressure && `TA ${vs.bloodPressure}`,
        vs.heartRate && `FC ${vs.heartRate}`,
        vs.respiratoryRate && `FR ${vs.respiratoryRate}`,
        vs.temperature != null && `T ${vs.temperature}`,
        vs.oxygenSaturation && `SatO2 ${vs.oxygenSaturation}%`,
        vs.weight && `Peso ${vs.weight} kg`,
        vs.height && `Talla ${vs.height} cm`,
        vs.glucose && `Glu ${vs.glucose}`,
      ].filter(Boolean);
      if (signos.length) notas.push(`<b>Signos vitales:</b> ${esc(signos.join(' · '))}`);

      const rev = marcadas(REVISION_SISTEMAS, fu.revisionSistemas);
      if (rev.length) notas.push(`<b>Revisión por sistemas:</b> ${esc(rev.join(', '))}`);
      if (fu.revisionSistemasHallazgos) notas.push(esc(fu.revisionSistemasHallazgos));

      const reg = marcadas(EXAMEN_REGIONAL, fu.examenFisico?.regional);
      const sis = marcadas(EXAMEN_SISTEMICO, fu.examenFisico?.sistemico);
      if (reg.length || sis.length) {
        notas.push(`<b>Examen físico:</b> ${esc([...reg, ...sis].join(', '))}`);
      }
      if (fu.examenFisico?.hallazgos) notas.push(esc(fu.examenFisico.hallazgos));

      const dx = (fu.diagnosticos || []).filter((d) => d.descripcion || d.cie);
      if (dx.length) {
        notas.push(
          `<b>Diagnóstico:</b> ${dx
            .map((d) => `${esc(d.descripcion || d.cieDescripcion)}${d.cie ? ` (${esc(d.cie)})` : ''}${d.definitivo ? ' DEF' : d.presuntivo ? ' PRE' : ''}`)
            .join('; ')}`,
        );
      }
      if (fu.evolucion) notas.push(`<b>Evolución:</b> ${esc(fu.evolucion)}`);
      // Lo que dijo quien hizo el estudio: en la HCU-005 va con el resto del
      // progreso, no escondido dentro del PDF de la ecografía.
      if (fu.indicaciones) notas.push(`<b>Indicaciones:</b> ${esc(fu.indicaciones)}`);
      // La ficha de la especialidad (gineco, podología, odontología…) es parte
      // del progreso clínico y aquí sí va: esta hoja ES la historia.
      const especialidad = specialtyFollowUpHtml(fu);

      // ── 2. PRESCRIPCIONES ──
      const receta = (fu.recetaItems || []).filter((it) => !it.isService);
      const deriv = (fu.recetaItems || []).filter((it) => it.isService);
      const presc = [];
      receta.forEach((it) => {
        const linea = [
          `<b>${esc(it.name)}</b>`,
          it.quantity ? `x${it.quantity}` : '',
          it.dose ? `· ${esc(it.dose)}` : '',
          it.frequency ? `· ${esc(it.frequency)}` : '',
          it.duration ? `· ${esc(it.duration)}` : '',
        ].filter(Boolean).join(' ');
        const prep = describeSuero(it);
        presc.push(
          linea +
            (prep ? `<div class="prep">Preparación: ${esc(prep)}</div>` : '') +
            (it.instructions ? `<div class="ind">${esc(it.instructions)}</div>` : ''),
        );
      });
      if (fu.planTratamiento) presc.push(`<b>Plan:</b> ${esc(fu.planTratamiento)}`);
      if (fu.recomendacionesNoFarmacologicas) {
        presc.push(`<b>No farmacológicas:</b> ${esc(fu.recomendacionesNoFarmacologicas)}`);
      }
      if (deriv.length) {
        presc.push(
          `<b>Derivaciones:</b> ${deriv
            .map((it) => `${esc(it.name)}${it.instructions ? ` (${esc(it.instructions)})` : ''}`)
            .join('; ')}`,
        );
      }
      if (fu.receta) presc.push(esc(fu.receta));

      // ── ADMINISTRACIÓN (enfermería, en rojo) ──
      // Se junta con su hora para ordenar dosis y «no se pudo» en el orden real.
      const adminConHora = [];
      receta.filter((it) => it.isSerum).forEach((it) => {
        (it.administrations || []).forEach((ad) => {
          const omitidas = (ad.components || []).filter((c) => c.quantityApplied < c.quantityPrescribed);
          const puestas = (ad.components || []).filter((c) => c.quantityApplied > 0);
          const aparte = (c) => (ad.via === 'mixta' && c.via === 'directa' ? ' (directa)' : '');
          adminConHora.push({ at: ad.at, html:
            '<div class="adm">' +
              `<b>${fechaDe(ad.at)} ${horaDe(ad.at)}</b> — ${esc(it.name)}` +
              (ad.baseVolumeMl ? ` · ${esc(it.serumBase?.name || SUERO_CLORURO_NOMBRE)} ${ad.baseVolumeMl} ml` : '') +
              (ad.via === 'directa' ? ' · inyectado directamente, sin suero' : '') +
              (puestas.length
                ? `<div>${puestas.map((c) => `${esc(c.name)} x${c.quantityApplied}${aparte(c)}`).join(' · ')}</div>`
                : '') +
              (omitidas.length
                ? `<div class="omit">No se aplicó: ${omitidas.map((c) => `${esc(c.name)}${c.omitReason ? ` (${esc(c.omitReason)})` : ''}`).join(' · ')}</div>`
                : '') +
              (ad.note ? `<div>${esc(ad.note)}</div>` : '') +
              `<div class="firma">${esc(ad.byName || '')}</div>` +
            '</div>',
          });
        });
        (it.noAplicaciones || []).forEach((no) => {
          adminConHora.push({ at: no.at, html:
            '<div class="adm">' +
              `<b>${fechaDe(no.at)} ${horaDe(no.at)}</b> — ${esc(it.name)}` +
              `<div class="omit">No se pudo aplicar${no.reason ? `: ${esc(no.reason)}` : ''}</div>` +
              (no.note ? `<div>${esc(no.note)}</div>` : '') +
              `<div class="firma">${esc(no.byName || '')}</div>` +
            '</div>',
          });
        });
      });
      const admin = adminConHora
        .sort((a, b) => new Date(a.at || 0) - new Date(b.at || 0))
        .map((a) => a.html);

      const doc = fu.createdBy || {};
      // La firma al pie de CADA nota y de CADA grupo de prescripciones es una
      // exigencia literal del instructivo, no un adorno.
      const firma = `<div class="firma">${esc(doc.name || '')}${doc.specialty ? ` · ${esc(doc.specialty)}` : ''}${doc.cedula ? ` · CI ${esc(doc.cedula)}` : ''}</div>`;

      return `<tr>
        <td class="c fec">${val(fechaDe(fu.fecha))}</td>
        <td class="c hor">${val(vs.hora)}</td>
        <td class="nota">${notas.join('<br/>') || '&nbsp;'}${especialidad}${firma}</td>
        <td class="presc">${presc.length ? presc.join('<hr class="sep"/>') + firma : '&nbsp;'}</td>
        <td class="admin">${admin.join('') || '&nbsp;'}</td>
      </tr>`;
    });

    const html = `<!DOCTYPE html><html><head><meta charset="utf-8"/>
<style>
  * { box-sizing: border-box; }
  body { font-family: Arial, Helvetica, sans-serif; color:#111; font-size:9px; margin:0; }
  .bar { background:#d9d9ef; font-weight:bold; font-size:11px; padding:4px 6px; border:1px solid #444; }
  table { width:100%; border-collapse:collapse; }
  .info td { border:1px solid #888; padding:3px 5px; vertical-align:top; font-size:8.5px; }
  .info .lbl { background:#d7ecd7; font-weight:bold; font-size:8px; white-space:nowrap; }
  .hoja th { background:#ececf7; border:1px solid #999; padding:4px 5px; font-size:8px; text-align:center; }
  .hoja td { border:1px solid #999; padding:4px 5px; vertical-align:top; font-size:8.5px; line-height:1.45; }
  .hoja td.c { text-align:center; white-space:nowrap; }
  .hoja .fec { width:62px; } .hoja .hor { width:36px; }
  .hoja .nota { width:38%; } .hoja .presc { width:30%; } .hoja .admin { width:22%; }
  /* El instructivo pide que la administración de enfermería vaya EN ROJO. */
  .hoja .admin { color:#b00000; }
  .adm { border-bottom:1px dotted #e0a0a0; padding-bottom:3px; margin-bottom:3px; }
  .adm .omit { font-style:italic; }
  .firma { margin-top:5px; padding-top:3px; border-top:1px dotted #888; font-size:7.5px; color:#333; }
  .admin .firma { color:#b00000; border-top-color:#e0a0a0; }
  .prep { background:#f0f9ff; padding:2px 4px; margin-top:2px; }
  .ind { color:#333; margin-top:2px; }
  .sep { border:none; border-top:1px dashed #bbb; margin:4px 0; }
  .title { text-align:right; font-weight:bold; font-size:10px; margin-top:6px; }
  .foot { font-size:7px; color:#666; margin-top:3px; }
  thead { display: table-header-group; }
  tr { page-break-inside: avoid; }
</style></head><body>

  <div class="bar">EVOLUCIÓN Y PRESCRIPCIONES</div>
  <table class="info">
    <tr>
      <td class="lbl">Establecimiento</td><td>${val(establecimiento)}</td>
      <td class="lbl">N.º historia clínica</td><td>${val(patient?.cedula)}</td>
      <td class="lbl">Sexo (M-F)</td><td>${val(sexo)}</td>
      <td class="lbl">Edad</td><td>${val(edad)}</td>
    </tr>
    <tr>
      <td class="lbl">Apellidos</td><td colspan="3">${val(apellidos)}</td>
      <td class="lbl">Nombres</td><td colspan="3">${val(nombres)}</td>
    </tr>
  </table>

  <table class="hoja">
    <thead>
      <tr>
        <th colspan="3">1 · EVOLUCIÓN</th>
        <th>2 · PRESCRIPCIONES</th>
        <th>ADMINISTRACIÓN DE FÁRMACOS Y OTROS</th>
      </tr>
      <tr>
        <th class="fec">Fecha</th>
        <th class="hor">Hora</th>
        <th>Notas de evolución <span style="font-weight:normal">(firma al pie de cada nota)</span></th>
        <th>Farmacoterapia e indicaciones para enfermería y otro personal</th>
        <th>Enfermería · hora y firma</th>
      </tr>
    </thead>
    <tbody>
      ${filas.join('') || '<tr><td colspan="5" style="text-align:center;padding:20px">Sin consultas registradas.</td></tr>'}
    </tbody>
  </table>

  <div class="title">SNS-MSP / HCU-form.005 / 2008</div>
  <div class="foot">Generado el ${new Date().toLocaleString('es-EC')} · ${seguimientos.length} atencion${seguimientos.length === 1 ? '' : 'es'}</div>
</body></html>`;

    const pdf = await renderClinicalPdf(html, {
      format: 'A4',
      landscape: true,
      margin: { top: '10mm', bottom: '14mm', left: '8mm', right: '8mm' },
      printBackground: true,
      displayHeaderFooter: true,
      headerTemplate: '<div></div>',
      // «N.º HOJA» del formulario oficial: puppeteer es quien sabe cuántas salen.
      footerTemplate:
        '<div style="width:100%;font-size:8px;color:#444;padding:0 10mm;text-align:right">' +
        'N.º hoja <span class="pageNumber"></span> de <span class="totalPages"></span></div>',
    });

    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `inline; filename="HCU005_${patientId}.pdf"`);
    res.end(pdf);
  } catch (error) {
    console.error('Error generando HCU-form.005:', error);
    res.status(500).json({ message: 'Error al generar la historia clínica', error: error.message });
  }
};
