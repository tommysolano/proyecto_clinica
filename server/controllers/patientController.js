const Patient = require('../models/Patient');
const Appointment = require('../models/Appointment');
const { emitToClinic } = require('../realtime');
const { canReq } = require('../utils/permissions');
const { phoneSearchRegex } = require('../utils/phoneNormalize');
const { nameSearchFilter } = require('../utils/nameSearch');
const { mergePatients: mergePatientData } = require('../services/patientMergeService');
const { patientIdentificationFilter } = require('../utils/patientIdentity');

// NOTA: los DATOS de los pacientes se comparten entre todas las clínicas
// (cédula única global). El campo `clinic` queda como referencia de la clínica
// donde se registró inicialmente, pero las consultas no filtran por clínica.

/**
 * DATOS DE CONTACTO del paciente: cédula, dirección, teléfono, WhatsApp y correo.
 *
 * Administración tiene la capacidad global `patients.contactData`. Mostrador,
 * call center y marketing ven todos los campos mediante capacidades individuales.
 * Quien atiende ve el correo y la cédula para identificar al paciente y enviar
 * resultados. Las identificaciones, teléfonos y correos adicionales, y los valores
 * alternos de la ficha física, siguen el permiso del campo principal.
 *
 * Se censura en el SERVIDOR, no en React: ocultar una columna no es un permiso —
 * cualquiera abre la pestaña de red y lee el JSON. Lo que no se envía, no se filtra.
 *
 * Única excepción, y por obligación legal: quien FACTURA o COBRA (cajero,
 * contabilidad) necesita identificar al cliente en el comprobante del SRI y en la
 * cartera. Esos roles reciben los datos solo si la petición los pide expresamente
 * —`GET /patients?withContact=1`, capacidad `patients.billingData`—, que es lo que
 * hacen los selectores de cliente de Nueva venta, Cotizaciones y Pagos. La ficha del
 * paciente (`GET /patients/:id`) y el listado de Clientes aplican las capacidades
 * individuales sin necesitar ese parámetro.
 */
const CONTACT_FIELDS = [
  'cedula', 'identificationAliases', 'address', 'phone', 'whatsapp', 'email', 'otherPhones', 'otherEmails',
];

/** ¿Este usuario puede ver los datos de contacto del paciente? (solo admin). */
const canSeeContactData = (req) => canReq(req, 'patients.contactData');

/**
 * LA CÉDULA VA APARTE (pedido de mostrador, 3-sep-2026; y de consulta, sep-2026).
 *
 * Caja necesita el número de identificación del paciente que tiene delante: es
 * con lo que factura, con lo que distingue a dos homónimos y con lo que confirma
 * que quien llegó es el de la agenda. Pedírsela a un administrador cada vez no
 * era viable.
 *
 * QUIEN ATIENDE también, por el mismo motivo llevado a la consulta: la cédula es
 * lo que identifica al paciente en la receta, en el pedido de laboratorio y en
 * las hojas del MSP, y es lo que separa a dos homónimos ANTES de escribir en una
 * historia clínica —escribir en la ficha equivocada no se deshace—.
 *
 * Es una excepción de UN campo, no una puerta a los datos de contacto: dirección,
 * teléfono y WhatsApp siguen saliendo censurados para todo el que no sea admin
 * (o mostrador). Por eso el filtro es POR CAMPO y no un booleano para los cinco.
 */
const canSeeCedula = (req) => canSeeContactData(req) || canReq(req, 'patients.cedula');

/**
 * Y EL CORREO TAMBIÉN VA APARTE (pedido de consulta, sep-2026).
 *
 * Quien atiende —doctor y todas las especialidades— manda por correo un
 * resultado, una receta o las indicaciones de un examen. Pedírselo a
 * administración cada vez terminaba con el dato apuntado en un papel sobre el
 * escritorio, que es peor sitio que la ficha.
 *
 * Mostrador lo ve también, pero por otro motivo: es la dirección de correo a la
 * que se manda el RIDE de la factura (ver `canSeeAddress`).
 */
const canSeeEmail = (req) => canSeeContactData(req) || canReq(req, 'patients.email');

/**
 * Y LA DIRECCIÓN, PARA MOSTRADOR (pedido de caja, sep-2026).
 *
 * Junto con la cédula y el correo, completa los tres campos que van en el
 * comprobante electrónico del SRI. Caja ya los recibía al facturar —los
 * selectores de cliente los piden con `?withContact=1`, capacidad
 * `patients.billingData`—, así que el dato no es nuevo para ese rol: lo que
 * pasaba es que la ficha del paciente y el listado de Clientes se los censuraban
 * igualmente y había que abrir Nueva venta para leerlos.
 *
 * Teléfono y WhatsApp NO entran: no son datos del comprobante, son la vía de
 * contacto directa con el paciente. Ahí está la línea.
 */
const canSeeAddress = (req) => canSeeContactData(req) || canReq(req, 'patients.address');

/**
 * EL TELÉFONO Y EL WHATSAPP, PARA MOSTRADOR (pedido de recepción, sep-2026).
 *
 * Van juntos y no por separado a propósito: son el mismo número escrito en dos
 * campos, y dar uno sin el otro no protege nada, solo obliga a mirar dos veces.
 *
 * Recepción es quien llama: confirma la cita del día siguiente, avisa de que un
 * resultado ya está, localiza a quien no llegó. Pedirle cada número a un
 * administrador era el mismo rodeo que ya había con el correo.
 */
const canSeePhone = (req) => canSeeContactData(req) || canReq(req, 'patients.phone');

/** ¿Puede ver ESTE campo de contacto? */
const canSeeContactField = (req, field) => {
  // Las otras identificaciones (el RUC además de la cédula) van con la cédula.
  if (field === 'cedula' || field === 'identificationAliases') return canSeeCedula(req);
  // Los de más (los que deja una fusión) obedecen al mismo permiso que el principal.
  if (field === 'email' || field === 'otherEmails') return canSeeEmail(req);
  if (field === 'address') return canSeeAddress(req);
  if (field === 'phone' || field === 'whatsapp' || field === 'otherPhones') return canSeePhone(req);
  return canSeeContactData(req);
};

/** ¿La petición es un selector de facturación/cobro que sí puede traerlos? */
const wantsBillingContact = (req) =>
  ['1', 'true', 'yes'].includes(String(req.query?.withContact || '').toLowerCase()) &&
  canReq(req, 'patients.billingData');

/**
 * El campo del paciente al que corresponde cada valor alterno de la ficha física.
 * Sin esto, censurar `phone` y dejar `scanImport.alternos` sería una puerta de
 * atrás: ahí está el mismo teléfono, escrito por el paciente en el papel.
 */
const CAMPO_DE_ALTERNO = {
  cedula: 'cedula', celular: 'phone', correo: 'email', direccion: 'address',
};

const stripContactData = (patient, req) => {
  const obj = patient.toObject ? patient.toObject() : { ...patient };
  CONTACT_FIELDS.forEach((f) => {
    if (canSeeContactField(req, f)) return;
    obj[f] = undefined;
  });
  const alternos = obj.scanImport?.alternos;
  if (Array.isArray(alternos) && alternos.length) {
    obj.scanImport = {
      ...obj.scanImport,
      alternos: alternos.filter((a) => {
        const campo = CAMPO_DE_ALTERNO[a?.campo];
        return !campo || canSeeContactField(req, campo);
      }),
    };
  }
  return obj;
};

/** Devuelve el paciente tal cual si el rol puede ver el contacto; si no, censurado. */
const sanitizeForRole = (patient, req) => {
  if (!patient || canSeeContactData(req)) return patient;
  return stripContactData(patient, req);
};

/**
 * Busca posibles "referidores": pacientes y personal (usuarios) registrados.
 * Usado por el selector "¿Quién lo refirió?" al crear un paciente.
 */
exports.searchReferralCandidates = async (req, res) => {
  try {
    const User = require('./../models/User');
    const q = (req.query.q || '').trim();

    // El selector "¿Quién lo refirió?" es un buscador por nombre. El teléfono
    // sigue siendo del admin; por cédula busca (y la ve) quien puede verla — ver
    // CONTACT_FIELDS y canSeeCedula.
    const showContact = canSeeContactData(req);
    const showCedula = canSeeCedula(req);
    // Por palabras sueltas y sin tildes, igual que el listado (ver nameSearch).
    const buscar = (campos) => (q ? nameSearchFilter(q, campos) : null);

    const patientFilter = { active: true };
    const pacientePorNombre = buscar([
      'firstName',
      'lastName',
      ...(showCedula ? ['cedula', 'identificationAliases'] : []),
      ...(showContact ? ['phone'] : []),
    ]);
    if (pacientePorNombre) Object.assign(patientFilter, pacientePorNombre);
    const patients = await Patient.find(patientFilter)
      .select('firstName lastName cedula')
      .limit(15);

    const userFilter = { active: true, 'clinics.clinic': req.clinicId };
    const usuarioPorNombre = buscar(['name', ...(showContact ? ['cedula', 'email'] : [])]);
    if (usuarioPorNombre) Object.assign(userFilter, usuarioPorNombre);
    const users = await User.find(userFilter).select('name cedula').limit(15);

    const results = [
      ...patients.map((p) => ({
        id: p._id,
        type: 'patient',
        name: `${p.firstName} ${p.lastName}`.trim(),
        detail: showCedula ? p.cedula || '' : '',
      })),
      ...users.map((u) => ({
        id: u._id,
        type: 'user',
        name: u.name,
        detail: 'Personal',
      })),
    ];
    res.json(results);
  } catch (error) {
    res.status(500).json({ message: 'Error al buscar referidores', error: error.message });
  }
};


exports.getPatients = async (req, res) => {
  try {
    const { search, page = 1, limit = 20, isNew } = req.query;
    const query = { active: true };
    // Facturación/cobro: ver CONTACT_FIELDS arriba. Aunque no sea ninguno de los
    // dos casos se sigue pasando por el censor: es él quien deja pasar la cédula
    // a mostrador (canSeeCedula) sin soltar el resto.
    const showContact = canSeeContactData(req) || wantsBillingContact(req);

    if (search) {
      /**
       * POR PALABRAS SUELTAS y sin tildes (ver `utils/nameSearch.js`): el
       * paciente es «TOMMY NELSON SOLANO PEÑAFIEL» y en recepción se le busca
       * como «tommy solano». Con una sola expresión regular del texto tal cual
       * —que es como estaba— eso no devolvía nada: había que escribir el nombre
       * entero, en orden, con sus tildes y sin un espacio de más.
       *
       * El texto va escapado dentro del util: tal cual, un '(' o un '+'
       * —normales en un teléfono copiado y pegado— rompen la expresión y la
       * consulta revienta con un 500.
       */
      const porNombre = nameSearchFilter(search, [
        'firstName', 'lastName', 'cedula', 'identificationAliases',
      ]);
      /**
       * BUSCAR por cédula o teléfono lo puede hacer cualquiera que ya entre al
       * listado; VERLOS en la tabla sigue siendo solo del admin (más abajo, en
       * `stripContactData`).
       *
       * No es lo mismo: para buscar hay que traer el número ya sabido —de la
       * cédula en la mano del paciente, del chat, de la llamada—, y sin esto
       * recepción y óptica solo podían buscar por nombre, que es justo lo que
       * peor se escribe y peor se repite.
       *
       * El teléfono NO se parte en palabras: usa `phoneSearchRegex` sobre el
       * texto entero, que compara dígitos y casa en cualquier formato (guardado
       * como '+593 98 853 5561' y tecleado como '0988535561').
       */
      const telefono = phoneSearchRegex(search);
      query.$or = [
        ...(porNombre ? [porNombre] : []),
        ...(telefono ? [{ phone: telefono }, { whatsapp: telefono }, { otherPhones: telefono }] : []),
      ];
      // Un texto que no deja ni una palabra ni un teléfono (solo signos) no
      // puede acabar en un `$or: []`, que mongo rechaza.
      if (!query.$or.length) delete query.$or;
    }

    if (isNew === 'true' || isNew === '1') {
      // "Nuevo" = paciente que aún NO ha sido atendido (sin cita asistida/completada).
      // Coincide con el concepto de "primera visita" usado en el resto del sistema.
      const attendedIds = await Appointment.distinct('patient', {
        status: { $in: ['asistida', 'completada'] },
      });
      query._id = { $nin: attendedIds.filter(Boolean) };
    }

    const patients = await Patient.find(query)
      .sort({ createdAt: -1 })
      .skip((page - 1) * limit)
      .limit(parseInt(limit));

    const total = await Patient.countDocuments(query);

    res.json({
      patients: showContact ? patients : patients.map((p) => stripContactData(p, req)),
      total,
      pages: Math.ceil(total / limit),
      currentPage: parseInt(page),
    });
  } catch (error) {
    res.status(500).json({ message: 'Error al obtener pacientes' });
  }
};

exports.getPatient = async (req, res) => {
  try {
    const patient = await Patient.findById(req.params.id);
    if (!patient) return res.status(404).json({ message: 'Paciente no encontrado' });
    // Cobrar una cita desde la agenda (oct-2026) pide los datos de facturación de
    // SU paciente sin bajar la lista entera: misma regla que la lista
    // (`?withContact=1` + capacidad `patients.billingData`).
    // Solo lo que lleva un comprobante, no la ficha entera.
    if (wantsBillingContact(req)) {
      const { _id, firstName, lastName, cedula, email, phone, address } = patient.toObject();
      return res.json({ _id, firstName, lastName, cedula, email, phone, address });
    }
    res.json(sanitizeForRole(patient, req));
  } catch (error) {
    res.status(500).json({ message: 'Error al obtener paciente' });
  }
};

/**
 * Historial de compras y aplicaciones del paciente, para el seguimiento.
 * Devuelve las ventas (qué compró, cuándo, quién lo recomendó) y el avance de
 * tratamientos (comprado vs aplicado vs restante — p.ej. cuántos sueros lleva).
 */
exports.getPatientPurchases = async (req, res) => {
  try {
    const Sale = require('../models/Sale');
    const Treatment = require('../models/Treatment');
    const patientId = req.params.id;

    // De TODAS las sucursales y empresas (dic-2026): la información del paciente es de
    // todas; cada compra dice dónde se hizo.
    const [sales, treatments, etiqueta] = await Promise.all([
      Sale.find({ patient: patientId, status: { $ne: 'anulada' } })
        .populate('clinic', 'name')
        .populate('recommendedBy', 'name')
        .populate('items.recommendedBy', 'name')
        .sort({ createdAt: -1 })
        .limit(200),
      Treatment.find({ patient: patientId })
        .sort({ createdAt: -1 }),
      etiquetaDeEmpresa(req),
    ]);

    const purchases = sales.map((s) => ({
      _id: s._id,
      saleNumber: s.saleNumber,
      date: s.createdAt,
      total: s.total,
      clinic: s.clinic?.name || '',
      ...etiqueta(s.clinic?._id),
      paymentMethod: s.paymentMethod,
      // Varias recetas de doctores distintos (dic-2026): todos los que recomendaron.
      recommendedBy: require('../utils/recomendadoPor').nombresRecomendadores(s) || null,
      items: (s.items || []).map((i) => ({
        name: i.productName,
        quantity: i.quantity,
        category: i.category,
        subtotal: i.subtotal,
      })),
    }));

    const treatmentProgress = treatments.map((t) => ({
      _id: t._id,
      name: t.name,
      status: t.status,
      items: (t.items || []).map((it) => ({
        name: it.name || '',
        prescribed: it.quantity,
        applied: it.completed || 0,
        remaining: Math.max(0, (it.quantity || 0) - (it.completed || 0)),
      })),
    }));

    res.json({ purchases, treatments: treatmentProgress });
  } catch (error) {
    res.status(500).json({ message: 'Error al obtener compras del paciente', error: error.message });
  }
};

/**
 * Limpia el cuerpo antes de guardar: los formularios mandan '' en los campos
 * vacíos y Mongoose no puede convertir '' a ObjectId ni a número (reventaba con
 * un CastError que llegaba al usuario como "Error al crear paciente" a secas).
 */
const cleanPatientBody = (body) => {
  const out = { ...body };
  for (const k of ['referredById']) {
    if (out[k] === '' || out[k] === null) out[k] = undefined;
  }
  for (const k of ['age']) {
    if (out[k] === '' || out[k] === null) out[k] = undefined;
  }
  // El enum de género no acepta '': si viene vacío, mejor no enviar el campo.
  if (out.gender === '') delete out.gender;
  /**
   * VARIOS TELÉFONOS, CORREOS E IDENTIFICACIONES (sep-2026). El principal sigue
   * en `phone`/`email`/`cedula`; los de más llegan como listas. Se limpian: sin
   * vacíos, sin repetidos y sin repetir el principal.
   */
  const lista = (v, clave = (x) => x) => {
    const vistos = new Set();
    return (Array.isArray(v) ? v : String(v || '').split(/[,;\n]+/))
      .map((x) => String(x || '').trim())
      .filter((x) => {
        const k = clave(x);
        if (!k || vistos.has(k)) return false;
        vistos.add(k);
        return true;
      });
  };
  const digitos = (x) => String(x || '').replace(/\D/g, '').slice(-9);
  if ('otherPhones' in out) {
    const principales = new Set([out.phone, out.whatsapp].map(digitos).filter(Boolean));
    out.otherPhones = lista(out.otherPhones, digitos).filter((t) => !principales.has(digitos(t)));
  }
  if ('otherEmails' in out) {
    const principal = String(out.email || '').trim().toLowerCase();
    out.otherEmails = lista(out.otherEmails, (x) => x.toLowerCase())
      .map((x) => x.toLowerCase())
      .filter((x) => x !== principal);
  }
  if ('identificationAliases' in out) {
    const principal = String(out.cedula || '').trim();
    out.identificationAliases = lista(out.identificationAliases).filter((x) => x !== principal);
  }
  return out;
};

/**
 * ¿Alguna de estas identificaciones (la cédula y las otras) ya es de OTRO
 * paciente? Devuelve la que choca, o null. La cédula es única en la base y un
 * RUC o cédula de más tampoco puede identificar a dos personas.
 */
async function identificacionAjena(ids, excluirId = null) {
  const limpias = [...new Set((ids || []).map((x) => String(x || '').trim()).filter(Boolean))];
  for (const id of limpias) {
    // eslint-disable-next-line no-await-in-loop
    const otro = await Patient.findOne({
      ...(excluirId ? { _id: { $ne: excluirId } } : {}),
      ...patientIdentificationFilter(id),
    }).select('_id');
    if (otro) return id;
  }
  return null;
}

/** Traduce los errores de Mongoose a un mensaje que el usuario pueda accionar. */
const describeSaveError = (error) => {
  if (error?.name === 'ValidationError') {
    const detail = Object.values(error.errors || {})
      .map((e) => e.message)
      .join(' · ');
    return detail || error.message;
  }
  if (error?.name === 'CastError') {
    return `El campo "${error.path}" tiene un valor no válido: "${error.value}"`;
  }
  if (error?.code === 11000) {
    const field = Object.keys(error.keyPattern || {})[0] || 'dato';
    return `Ya existe un paciente con ese ${field === 'cedula' ? 'número de identificación' : field}`;
  }
  return error?.message || 'Error desconocido';
};

exports.createPatient = async (req, res) => {
  try {
    const cedula = (req.body.cedula || '').trim();
    const cuerpo = cleanPatientBody({ ...req.body, cedula });
    if (cedula) {
      const existing = await Patient.findOne(patientIdentificationFilter(cedula));
      if (existing) {
        return res.status(400).json({ message: 'Ya existe un paciente con esa cédula' });
      }
    }
    const ajena = await identificacionAjena(cuerpo.identificationAliases);
    if (ajena) {
      return res.status(400).json({ message: `Ya existe un paciente con la identificación ${ajena}` });
    }
    // ¿Es alguien que ya está registrado con el nombre escrito distinto (tildes)
    // o con el mismo celular? Se PREGUNTA, no se prohíbe: ver utils/patientDuplicates.
    if (!req.body.confirmDuplicate) {
      const { posiblesDuplicados } = require('../utils/patientDuplicates');
      const matches = await posiblesDuplicados({ ...cuerpo, cedula });
      if (matches.length) {
        return res.status(409).json({
          code: 'POSSIBLE_DUPLICATE',
          message: matches.length > 1
            ? `Ya hay ${matches.length} pacientes que parecen ser esta persona.`
            : `Ya hay un paciente que parece ser esta persona: ${matches[0].name}.`,
          matches,
        });
      }
    }

    const patient = await Patient.create({
      ...cuerpo,
      cedula,
      clinic: req.clinicId,
    });
    // Registrar a alguien SÍ es de recepción (le está dando sus datos en el
    // mostrador); volver a leerlos después ya no. La respuesta va censurada.
    emitToClinic(req.clinicId, 'patient:created', { id: patient._id });
    // Evento de dominio: dispara workflows con trigger 'patient_created'.
    {
      const { emitDomainEvent, DOMAIN_EVENTS } = require('../utils/events');
      emitDomainEvent(DOMAIN_EVENTS.PATIENT_CREATED, {
        clinicId: String(req.clinicId),
        patientId: String(patient._id),
        isFirstVisit: true,
      });
    }
    res.status(201).json(sanitizeForRole(patient, req));
  } catch (error) {
    const detail = describeSaveError(error);
    const isUserError = ['ValidationError', 'CastError'].includes(error?.name) || error?.code === 11000;
    res.status(isUserError ? 400 : 500).json({
      message: `No se pudo crear el paciente: ${detail}`,
      error: error.message,
    });
  }
};

exports.updatePatient = async (req, res) => {
  try {
    const update = cleanPatientBody(req.body);
    // Quien no VE un dato de contacto tampoco lo edita. No es solo permiso: su
    // formulario lo recibe vacío, así que sin este filtro un guardado cualquiera
    // borraría la cédula y el teléfono del paciente sin que nadie lo notara.
    //
    // Campo a campo, y no todo o nada: mostrador ve la cédula, así que también la
    // corrige (es quien descubre que está mal, al facturar); el teléfono y la
    // dirección los recibe vacíos y se descartan igual que antes.
    CONTACT_FIELDS.forEach((f) => {
      if (!canSeeContactField(req, f)) delete update[f];
    });
    if (String(update.cedula || '').trim()) {
      const collision = await Patient.findOne({
        _id: { $ne: req.params.id },
        ...patientIdentificationFilter(update.cedula),
      }).select('_id');
      if (collision) {
        return res.status(400).json({
          message: 'Ya existe un paciente con ese número de identificación',
        });
      }
    }
    if (Array.isArray(update.identificationAliases)) {
      const ajena = await identificacionAjena(update.identificationAliases, req.params.id);
      if (ajena) {
        return res.status(400).json({ message: `Ya existe un paciente con la identificación ${ajena}` });
      }
    }
    // Etiquetas previas: para disparar 'tag_added' solo por las realmente nuevas.
    const prev = Array.isArray(update.tags)
      ? await Patient.findById(req.params.id).select('tags')
      : null;
    const patient = await Patient.findByIdAndUpdate(req.params.id, update, {
      new: true,
      runValidators: true,
    });
    if (!patient) return res.status(404).json({ message: 'Paciente no encontrado' });
    if (prev) {
      const before = new Set((prev.tags || []).map(String));
      const added = (patient.tags || []).filter((t) => !before.has(String(t)));
      if (added.length) {
        const { emitDomainEvent, DOMAIN_EVENTS } = require('../utils/events');
        for (const tag of added) {
          emitDomainEvent(DOMAIN_EVENTS.TAG_ADDED, {
            clinicId: String(req.clinicId),
            patientId: String(patient._id),
            tag,
          });
        }
      }
    }
    emitToClinic(req.clinicId, 'patient:updated', { id: patient._id });
    res.json(sanitizeForRole(patient, req));
  } catch (error) {
    const detail = describeSaveError(error);
    const isUserError = ['ValidationError', 'CastError'].includes(error?.name) || error?.code === 11000;
    res.status(isUserError ? 400 : 500).json({
      message: `No se pudo actualizar el paciente: ${detail}`,
      error: error.message,
    });
  }
};

/**
 * ¿Hay algo en la base que apunte a este paciente? Recorre TODOS los modelos
 * registrados que tengan un campo `patient` (así un modelo nuevo entra solo)
 * más las referencias "polimórficas" de contabilidad y los referidos.
 */
async function pacienteTieneDatos(patientId) {
  const mongoose = require('mongoose');
  // Que TODOS los modelos estén registrados aunque esta ruta sea la primera en
  // tocarlos (PatientCredit, PatientItem… no se cargan en todos lados).
  const fs = require('fs');
  const path = require('path');
  const dir = path.join(__dirname, '..', 'models');
  for (const f of fs.readdirSync(dir)) {
    if (f.endsWith('.js')) {
      try { require(path.join(dir, f)); } catch (_) { /* archivo que no es modelo */ }
    }
  }
  for (const name of mongoose.modelNames()) {
    const Model = mongoose.model(name);
    if (Model.modelName === 'Patient' || !Model.schema.path('patient')) continue;
    // eslint-disable-next-line no-await-in-loop
    if (await Model.exists({ patient: patientId })) return name;
  }
  const especiales = [
    ['Payment', { partyModel: 'Patient', partyRef: patientId }],
    ['CashFlowManualItem', { partyModel: 'Patient', partyRef: patientId }],
    ['Receivable', { 'party.model': 'Patient', 'party.ref': patientId }],
    ['Payable', { 'party.model': 'Patient', 'party.ref': patientId }],
    ['Patient', { referredByType: 'patient', referredById: patientId }],
    ['CashFlowMapping', { matchType: 'CUSTOMER', matchValue: String(patientId) }],
  ];
  for (const [name, filtro] of especiales) {
    if (!mongoose.modelNames().includes(name)) continue;
    // eslint-disable-next-line no-await-in-loop
    if (await mongoose.model(name).exists(filtro)) return name;
  }
  return null;
}

/**
 * DELETE /patients/:id
 *
 * Antes solo ponía `active: false` y la cédula se quedaba ocupada: la ficha
 * desaparecía de los buscadores pero bloqueaba registrar esa cédula en otro
 * paciente («ya existe» sin que nadie lo encontrara). Ahora:
 *  - Sin nada vinculado → se BORRA de verdad.
 *  - Con citas/ventas/historia… → no se puede borrar sin romper esos
 *    registros, así que se desactiva y SE LIBERA la cédula (queda guardada en
 *    `deletedIdentification` para auditoría).
 */
exports.deletePatient = async (req, res) => {
  try {
    const patient = await Patient.findById(req.params.id);
    if (!patient) return res.status(404).json({ message: 'Paciente no encontrado' });

    const vinculo = await pacienteTieneDatos(patient._id);
    if (!vinculo) {
      await Patient.deleteOne({ _id: patient._id });
      return res.json({ message: 'Paciente eliminado', hardDeleted: true });
    }

    const ids = [patient.cedula, ...(patient.identificationAliases || [])]
      .map((x) => String(x || '').trim())
      .filter(Boolean);
    await Patient.updateOne(
      { _id: patient._id },
      {
        $set: {
          active: false,
          cedula: '',
          identificationAliases: [],
          deletedAt: new Date(),
          ...(ids.length ? { deletedIdentification: ids } : {}),
        },
      }
    );
    res.json({
      message: 'Paciente eliminado (tenía registros vinculados: queda archivado y su cédula liberada)',
      hardDeleted: false,
      linkedTo: vinculo,
    });
  } catch (error) {
    res.status(500).json({ message: 'Error al eliminar paciente' });
  }
};

/**
 * POST /patients/:id/merge
 * Conserva `:id` y absorbe el paciente indicado en `sourcePatientId`.
 * Solo administración llega a esta ruta: es una operación global e irreversible
 * desde la interfaz, aunque deja respaldo y trazabilidad en PatientMerge.
 */
exports.mergePatient = async (req, res) => {
  try {
    const result = await mergePatientData({
      targetPatientId: req.params.id,
      sourcePatientId: req.body?.sourcePatientId,
      clinicId: req.clinicId,
      userId: req.user._id,
    });
    emitToClinic(req.clinicId, 'patient:updated', { id: result.targetPatientId });
    emitToClinic(req.clinicId, 'patient:updated', { id: result.sourcePatientId });
    res.json({
      message: 'Pacientes fusionados correctamente',
      patientId: result.targetPatientId,
      moved: result.moved,
    });
  } catch (error) {
    res.status(error.status || 500).json({
      message: error.status ? error.message : 'No se pudieron fusionar los pacientes',
      error: error.message,
    });
  }
};

/**
 * Etiquetado masivo de pacientes (para segmentación).
 * POST /api/patients/bulk-tag  body: { patientIds:[], add:[], remove:[] }
 */
exports.bulkTag = async (req, res) => {
  try {
    const { patientIds, add = [], remove = [] } = req.body;
    if (!Array.isArray(patientIds) || patientIds.length === 0) {
      return res.status(400).json({ message: 'Selecciona al menos un paciente' });
    }
    const toAdd = (add || []).map((t) => String(t).trim()).filter(Boolean);
    const toRemove = (remove || []).map((t) => String(t).trim()).filter(Boolean);
    if (!toAdd.length && !toRemove.length) {
      return res.status(400).json({ message: 'Indica etiquetas a agregar o quitar' });
    }
    // Pacientes compartidos entre sucursales y empresas (dic-2026): no se filtra por la
    // sucursal donde se crearon, la etiqueta se pone a los elegidos.
    const baseFilter = { _id: { $in: patientIds } };
    let modified = 0;
    if (toAdd.length) {
      const r = await Patient.updateMany(baseFilter, { $addToSet: { tags: { $each: toAdd } } });
      modified = Math.max(modified, r.modifiedCount || 0);
      // Evento de dominio para el motor de workflows (trigger tag_added).
      const { emitDomainEvent, DOMAIN_EVENTS } = require('../utils/events');
      for (const pid of patientIds) {
        for (const tag of toAdd) {
          emitDomainEvent(DOMAIN_EVENTS.TAG_ADDED, {
            clinicId: String(req.clinicId),
            patientId: String(pid),
            tag,
          });
        }
      }
    }
    if (toRemove.length) {
      const r = await Patient.updateMany(baseFilter, { $pull: { tags: { $in: toRemove } } });
      modified = Math.max(modified, r.modifiedCount || 0);
    }
    res.json({ matched: patientIds.length, modified, add: toAdd, remove: toRemove });
  } catch (error) {
    res.status(500).json({ message: 'Error al etiquetar pacientes', error: error.message });
  }
};

/**
 * SALDO A FAVOR del paciente en la sucursal (oct-2026): cuánto le queda y de
 * dónde salió cada peso (ver models/PatientCredit). Lo usan el cobro —para
 * ofrecer pagar con él— y la ficha del paciente.
 */
exports.getSaldoAFavor = async (req, res) => {
  try {
    const PatientCredit = require('../models/PatientCredit');
    const { saldosDelPaciente, notasConSaldo, sucursalesDelSaldo } = require('../utils/saldoAFavor');
    // De toda la EMPRESA (nov-2026): el paciente paga de más en una sede y lo usa en otra.
    // `saldo` es lo que se puede COBRAR aquí: el de la empresa activa (cada empresa tiene su
    // RUC y su contabilidad, el anticipo de una no paga una venta de la otra).
    const sedes = await sucursalesDelSaldo(req.clinicId);
    // `?todas=1` (ficha del paciente, dic-2026): la información de facturación del paciente
    // es visible desde cualquier empresa, indicando en cuál está cada saldo.
    const todas = req.query.todas === '1' || req.query.todas === 'true';
    // `saldo` es lo que pagó de más; lo de las notas de crédito va aparte en `notasCredito`.
    const [{ saldo, notasCredito }, movimientos, etiqueta] = await Promise.all([
      saldosDelPaciente(req.clinicId, req.params.id)
        .then(async (s) => ({ saldo: s.libre, notasCredito: await notasConSaldo(s.notas) })),
      PatientCredit.find({ ...(todas ? {} : { clinic: { $in: sedes } }), patient: req.params.id })
        .populate('clinic', 'name')
        .populate('sale', 'saleNumber total')
        .populate('payment', 'number total')
        .populate('createdBy', 'name')
        .sort({ date: -1, createdAt: -1 })
        .limit(100)
        .lean(),
      etiquetaDeEmpresa(req),
    ]);
    if (!todas) return res.json({ saldo, notasCredito, movimientos });

    const porSucursal = await PatientCredit.aggregate([
      { $match: { patient: new (require('mongoose').Types.ObjectId)(String(req.params.id)) } },
      { $group: { _id: '$clinic', saldo: { $sum: '$amount' } } },
    ]);
    const empresas = new Map();
    for (const f of porSucursal) {
      const e = etiqueta(f._id);
      const key = e.companyId || 'sin-empresa';
      const fila = empresas.get(key) || { company: e.company, actual: !e.otraEmpresa, saldo: 0 };
      fila.saldo += Number(f.saldo) || 0;
      empresas.set(key, fila);
    }
    const porEmpresa = [...empresas.values()]
      .map((f) => ({ ...f, saldo: Math.round(f.saldo * 100) / 100 }))
      .filter((f) => f.saldo > 0.005)
      .sort((a, b) => Number(b.actual) - Number(a.actual) || b.saldo - a.saldo);
    res.json({
      saldo,
      notasCredito,
      porEmpresa,
      movimientos: movimientos.map((m) => ({ ...m, ...etiqueta(m.clinic?._id || m.clinic) })),
    });
  } catch (error) {
    res.status(500).json({ message: 'Error al obtener el saldo a favor', error: error.message });
  }
};

/**
 * EN QUÉ EMPRESA está algo (dic-2026). La información del paciente —clínica y de
 * facturación— se ve desde cualquier empresa, pero cada factura, saldo o paquete dice
 * dónde se emitió, porque solo se cobra o se usa allí. Devuelve una función
 * (idSucursal) → { companyId, company, otraEmpresa }.
 */
async function etiquetaDeEmpresa(req) {
  const companies = require('../utils/companies');
  await companies.ensureCompanyCache();
  const Company = require('../models/Company');
  const nombres = new Map((await Company.find({}).select('name').lean()).map((c) => [String(c._id), c.name]));
  const activa = String(companies.companyOfClinicSync(req.clinicId) || '');
  return (clinicId) => {
    const co = String(companies.companyOfClinicSync(clinicId?._id || clinicId) || '');
    return { companyId: co, company: nombres.get(co) || '', otraEmpresa: Boolean(co && activa && co !== activa) };
  };
}

/**
 * Sucursales de la EMPRESA activa que la persona alcanza (ids en texto), o `null` = sin
 * filtro. Las facturas y las sesiones prepagadas del paciente son de la empresa, no de
 * una sola sede: el paciente paga en una y se atiende en otra.
 */
async function sucursalesDeEmpresaVisibles(req) {
  const { sucursalesVisibles } = require('../utils/clinicScope');
  const { sucursalesDeLaEmpresa } = require('../utils/sesionesPrepagadas');
  const empresa = await sucursalesDeLaEmpresa(req.clinicId);
  const visibles = sucursalesVisibles(req);
  if (!empresa) return visibles ? visibles.map(String) : null;
  if (!visibles) return empresa;
  const alcance = new Set(visibles.map(String));
  return empresa.filter((id) => alcance.has(id));
}

/**
 * FACTURAS DEL PACIENTE (pestaña Facturas del perfil, oct-2026): sus ventas, cada una con
 * su factura electrónica si la tiene. Desde dic-2026 de TODAS las empresas: la información
 * de facturación del paciente es visible desde cualquiera, y cada venta dice en qué empresa
 * y sucursal se facturó (`company`, `clinic`, `otraEmpresa`).
 */
exports.getPatientInvoices = async (req, res) => {
  try {
    const Sale = require('../models/Sale');
    const coverage = require('../services/prepaidReceiptCoverage');
    const [prepaid, etiqueta, paciente] = await Promise.all([
      coverage.packagesForPatient(req.params.id, null),
      etiquetaDeEmpresa(req),
      Patient.findById(req.params.id).select('cedula').lean(),
    ]);
    // ¿La factura salió a nombre de OTRA persona? (dic-2026: la mamá que paga lo del hijo).
    // Consumidor final no cuenta, y un RUC de persona natural es la misma cédula + 001.
    const cedulaPaciente = String(paciente?.cedula || '').trim();
    const aNombreDeOtro = (v) => {
      const ced = String(v.clientCedula || '').trim();
      if (!ced || /^9{10,}$/.test(ced) || String(v.patient) !== String(req.params.id)) return false;
      return !cedulaPaciente || (ced !== cedulaPaciente && ced !== `${cedulaPaciente}001`);
    };
    const bySale = new Map();
    for (const p of prepaid) {
      const key = String(p.sale);
      if (!bySale.has(key)) bySale.set(key, []);
      bySale.get(key).push(coverage.sessionReference(p));
    }
    const ventas = await Sale.find({
      $or: [{ patient: req.params.id }, { 'items.patient': req.params.id }, { _id: { $in: [...bySale.keys()] } }],
    })
      .select('saleNumber createdAt total discountTotal status clinic items.productName items.quantity items.discount items.prepaid items.patient items.lineTotal items.unitPrice patient invoice clientName clientCedula payments advanceCreated balance paid paymentEvidenceStatus')
      .populate('clinic', 'name')
      .populate('invoice', 'estab ptoEmi secuencial estado importeTotal fechaEmision claveAcceso')
      .sort({ createdAt: -1 })
      .limit(300)
      .lean();
    res.json(ventas.map((v) => ({
      _id: v._id,
      saleNumber: v.saleNumber,
      date: v.createdAt,
      total: v.total,
      discountTotal: v.discountTotal || 0,
      status: v.status,
      clinic: v.clinic?.name || '',
      ...etiqueta(v.clinic?._id),
      clientName: v.clientName,
      clientCedula: v.clientCedula,
      aNombreDeOtro: aNombreDeOtro(v),
      sessionCoverage: bySale.get(String(v._id)) || [],
      coverageOnly: String(v.patient) !== String(req.params.id) && !(v.items || []).some((i) => String(i.patient) === String(req.params.id)),
      shared: (bySale.get(String(v._id)) || []).some((p) => p.cedidoPor) || (v.items || []).some((i) => i.patient && String(i.patient) !== String(v.patient)),
      beneficiaryOnly: String(v.patient) !== String(req.params.id),
      attributedTotal: +(v.items || []).filter((i) => String(i.patient || v.patient) === String(req.params.id))
        .reduce((n, i) => n + Number(i.lineTotal || 0), 0).toFixed(2),
      balance: Number(v.balance || 0),
      paymentStatus: coverage.receipt(v).paymentStatus,
      items: (v.items || []).filter((i) => String(v.patient) === String(req.params.id) || String(i.patient) === String(req.params.id)).map((i) => ({ name: i.productName, quantity: i.quantity, discount: i.discount || 0, prepaid: !!i.prepaid })),
      // Saldo a favor (nov-2026): lo que pagó de más (queda a su favor) y lo que pagó con su saldo.
      aFavor: Number(v.advanceCreated) || 0,
      pagado: +(v.payments || [])
        .filter((p) => p.method !== 'anticipo' && p.method !== 'credito')
        .reduce((s, p) => s + (Number(p.amount) || 0), 0).toFixed(2),
      conSaldo: +(v.payments || [])
        .filter((p) => p.method === 'anticipo' && !p.creditNote)
        .reduce((s, p) => s + (Number(p.amount) || 0), 0).toFixed(2),
      conNota: +(v.payments || [])
        .filter((p) => p.creditNote)
        .reduce((s, p) => s + (Number(p.amount) || 0), 0).toFixed(2),
      invoice: v.invoice
        ? {
            _id: v.invoice._id,
            numero: v.invoice.estab && v.invoice.ptoEmi && v.invoice.secuencial ? `${v.invoice.estab}-${v.invoice.ptoEmi}-${String(v.invoice.secuencial).padStart(9, '0')}` : 'Pendiente de emisión',
            estado: v.invoice.estado,
            fechaEmision: v.invoice.fechaEmision,
          }
        : null,
    })));
  } catch (error) {
    res.status(500).json({ message: 'Error al obtener las facturas del paciente', error: error.message });
  }
};

/** SESIONES PREPAGADAS del paciente (perfil): paquetes, usadas, quedan y en qué cita. */
exports.getPatientPrepaid = async (req, res) => {
  try {
    const { paquetesDelPaciente } = require('../utils/sesionesPrepagadas');
    // De todas las empresas (dic-2026), cada paquete con la suya: solo se usa o se cede
    // en la empresa que lo vendió (ver `etiquetaDeEmpresa`).
    const [paquetes, etiqueta] = await Promise.all([paquetesDelPaciente(req.params.id, null), etiquetaDeEmpresa(req)]);
    res.json(paquetes.map((p) => ({ ...p, ...etiqueta(p.clinicId) })));
  } catch (error) {
    res.status(500).json({ message: 'Error al obtener las sesiones prepagadas', error: error.message });
  }
};

/**
 * ÍTEMS DEL PACIENTE (oct-2026, ver models/PatientItem): lo que compró y dejó en
 * la clínica para aplicárselo, y lo que se llevó siendo ítem vinculado de un
 * servicio. Lo ven quien cobra y enfermería: es lo que evita cobrárselo otra vez.
 */
exports.getPatientItems = async (req, res) => {
  try {
    const { delPaciente } = require('../utils/itemsDelPaciente');
    const sucursales = await sucursalesDeEmpresaVisibles(req);
    res.json(await delPaciente(req.params.id, sucursales));
  } catch (error) {
    res.status(500).json({ message: 'Error al obtener los ítems del paciente', error: error.message });
  }
};

/**
 * CEDER A OTRO PACIENTE (nov-2026): lo que dejó guardado en la clínica o sesiones libres de un
 * paquete. Motivo obligatorio; queda anotado en los dos pacientes.
 */
exports.transferPatientItem = async (req, res) => {
  try {
    const Patient = require('../models/Patient');
    const { cederItem, delPaciente } = require('../utils/itemsDelPaciente');
    const destino = await Patient.findById(req.body?.toPatient).select('firstName lastName').lean();
    if (!destino) return res.status(404).json({ message: 'Elige al paciente que lo recibe' });
    const sucursales = await sucursalesDeEmpresaVisibles(req);
    await cederItem({
      itemId: req.params.itemId, fromPatient: req.params.id, toPatient: destino._id,
      toPatientName: [destino.firstName, destino.lastName].filter(Boolean).join(' '),
      quantity: req.body?.quantity, reason: req.body?.reason, userId: req.user._id, userName: req.user.name || '',
      clinics: sucursales,
    });
    res.json({ items: await delPaciente(req.params.id, sucursales) });
  } catch (error) {
    res.status(error.status || 500).json({ message: error.status ? error.message : 'Error al ceder el ítem', error: error.message });
  }
};

exports.transferPrepaid = async (req, res) => {
  try {
    const Patient = require('../models/Patient');
    const { cederSesiones, paquetesDelPaciente } = require('../utils/sesionesPrepagadas');
    const destino = await Patient.findById(req.body?.toPatient).select('_id').lean();
    if (!destino) return res.status(404).json({ message: 'Elige al paciente que recibe las sesiones' });
    const sucursales = await sucursalesDeEmpresaVisibles(req);
    await cederSesiones({
      packageId: req.params.packageId, fromPatient: req.params.id, toPatient: destino._id,
      quantity: req.body?.quantity, reason: req.body?.reason, userId: req.user._id, sucursales,
      transferKey: req.body?.transferKey,
    });
    // Ceder es solo en la empresa del paquete (`sucursales`); la lista vuelve completa, como GET.
    const [paquetes, etiqueta] = await Promise.all([paquetesDelPaciente(req.params.id, null), etiquetaDeEmpresa(req)]);
    res.json(paquetes.map((p) => ({ ...p, ...etiqueta(p.clinicId) })));
  } catch (error) {
    res.status(error.status || 500).json({ message: error.status ? error.message : 'Error al ceder las sesiones', error: error.message });
  }
};

/**
 * ENTREGAR lo que el paciente pagó y dejó en la clínica (lo retira): sin facturar otra vez,
 * sale del inventario AHORA de la bodega del punto de emisión de quien entrega.
 *
 * «Aplicar» a mano se QUITÓ (14-12-2026, decisión de la clínica): lo que se le aplica al
 * paciente se descuenta al confirmar la aplicación en enfermería (Administrar en la receta).
 */
exports.applyPatientItem = async (req, res) => {
  try {
    const PatientItem = require('../models/PatientItem');
    const Product = require('../models/Product');
    const { runInTransaction } = require('../utils/accounting');
    const itemsPaciente = require('../utils/itemsDelPaciente');
    const qty = Number(req.body?.quantity);
    if (!Number.isFinite(qty) || !(qty > 0)) return res.status(400).json({ message: 'Indica una cantidad válida' });
    const action = 'entregar';
    // La bodega la pone el servidor: la del punto de emisión de quien entrega (como al cobrar).
    let bodegaCaja = null;
    try {
      bodegaCaja = await require('../services/applicationWarehouse').cashierWarehouse(req);
    } catch { /* se avisa abajo */ }
    if (!bodegaCaja?.warehouse) return res.status(400).json({ message: 'Tu punto de emisión no tiene una bodega activa. Configúrala en Configuración SRI → Puntos de emisión para poder entregar.' });
    const operationId = String(req.body.operationId || require('crypto').randomUUID()).trim();
    if (operationId.length > 100) return res.status(400).json({ message: 'Identificador de operación inválido.' });
    const note = String(req.body?.note || '').trim();
    const sucursales = await sucursalesDeEmpresaVisibles(req);
    const avisos = [];
    await runInTransaction(async (session) => {
      avisos.length = 0;
      const h = await PatientItem.findOne({
        _id: req.params.itemId, patient: req.params.id, status: 'activo',
        ...(sucursales ? { clinic: { $in: sucursales } } : {}),
      }).session(session);
      if (!h) throw Object.assign(new Error('Ese ítem no está a nombre del paciente'), { status: 404 });
      if (h.prepaid) throw Object.assign(new Error(`Este material está reservado para las sesiones de ${h.forServiceName || 'un servicio'}: sale solo cuando el paciente acude.`), { status: 409 });
      const previous = (h.uses || []).find((u) => u.operationId === operationId);
      if (previous) {
        if (previous.quantity !== qty || previous.action !== action) {
          throw Object.assign(new Error('Este intento ya se registró con otros datos. Actualiza el pendiente.'), { status: 409 });
        }
        return;
      }
      if (action === 'entregar' && h.mode !== 'en_clinica') throw Object.assign(new Error('Este producto ya fue entregado.'), { status: 409 });
      if (qty > Number(h.remaining) + 1e-9) {
        throw Object.assign(new Error(`Solo le quedan ${h.remaining} de «${h.productName}»`), { status: 400 });
      }
      const enClinica = h.mode === 'en_clinica';
      let stockMoved = 0;
      let journalEntry = null;
      let warehouse = null;
      if (enClinica) {
        warehouse = await require('../models/Warehouse').findOne({ _id: bodegaCaja.warehouse._id, active: { $ne: false } }).session(session);
        if (!warehouse) throw Object.assign(new Error('La bodega de tu punto de emisión ya no está activa.'), { status: 400 });
        const product = await Product.findById(h.product).session(session);
        if (!product) throw Object.assign(new Error('El producto ya no existe. Revisa el pendiente antes de entregarlo.'), { status: 409 });
        if (product) {
          const costLines = [];
          // Sale el producto o, si es compuesto, sus componentes; más sus vinculados.
          for (const s of await itemsPaciente.salidasAlAplicar(product, qty, session, { includeLinked: action !== 'entregar' })) {
            const mov = await itemsPaciente.salidaDeInventario({
              clinicId: warehouse.clinic, product: s.product, quantity: s.quantity, warehouse: warehouse._id, costCenter: warehouse.costCenter,
              reason: `${action === 'entregar' ? 'Entregado' : 'Aplicado'} al paciente: ${h.productName} (comprado en ${h.saleNumber || 'una venta anterior'})`,
              reference: h.saleNumber || '', sourceModel: 'PatientItem', sourceRef: h._id,
              userId: req.user._id, session,
            });
            if (String(s.product._id) === String(product._id)) stockMoved = mov.stockMoved;
            else if (mov.stockMoved > 0 && !stockMoved) stockMoved = qty;
            if (mov.aviso) avisos.push(mov.aviso);
            if (mov.cost > 0) {
              const cat = await require('../models/InventoryCategory').findById(s.product.inventoryCategory).session(session);
              if (!cat?.expenseAccount || !cat?.assetAccount) throw Object.assign(new Error(`Configura las cuentas de inventario y costo de ${s.product.name}.`), { status: 400 });
              const { copiarAlPlan } = require('../utils/accountMap');
              const Chart = require('../models/ChartOfAccount');
              const expense = await copiarAlPlan(await Chart.findById(cat.expenseAccount).session(session), req.clinicId, session);
              const asset = await copiarAlPlan(await Chart.findById(cat.assetAccount).session(session), req.clinicId, session);
              costLines.push({ account: expense._id, debit: mov.cost, credit: 0, description: `${action === 'entregar' ? 'Entrega' : 'Aplicación'} ${s.product.name}` });
              costLines.push({ account: asset._id, debit: 0, credit: mov.cost, description: `Salida ${s.product.name}` });
            }
          }
          if (costLines.length) journalEntry = await require('../utils/accounting').createEntry({ clinicId: req.clinicId,
            date: new Date(), description: `${action === 'entregar' ? 'Entrega' : 'Aplicación'} de productos del paciente`,
            source: 'AJUSTE', sourceModel: 'PatientItem', sourceRef: h._id, sourceAction: operationId,
            lines: costLines.map((line) => ({ ...line, costCenter: warehouse.costCenter || null })),
            costCenter: warehouse.costCenter || null, userId: req.user._id, session });
        }
      }
      const hecho = await PatientItem.findOneAndUpdate(
        { _id: h._id, status: 'activo', remaining: { $gte: qty } },
        {
          $inc: { remaining: -qty },
          $push: {
            uses: {
              at: new Date(), quantity: qty, detail: note || (action === 'entregar' ? 'Entregado al paciente' : enClinica ? 'Aplicado' : 'Lo trajo y se aplicó'),
              clinic: req.clinicId, by: req.user._id, byName: req.user.name || '', stockMoved,
              action, operationId, warehouse: warehouse?._id || null, journalEntry: journalEntry?._id || null,
            },
          },
        },
        { new: true, session },
      );
      if (!hecho) throw Object.assign(new Error('Alguien lo usó al mismo tiempo. Vuelve a cargar la ficha.'), { status: 409 });
    });
    res.json({ items: await itemsPaciente.delPaciente(req.params.id, sucursales), warnings: avisos });
  } catch (error) {
    res.status(error.status || 500).json({ message: error.status ? error.message : 'Error al aplicar el ítem', error: error.message });
  }
};
