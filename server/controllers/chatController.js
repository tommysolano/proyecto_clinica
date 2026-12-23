const mongoose = require('mongoose');
const Conversation = require('../models/Conversation');
require('../models/WhatsappAccount');
const Message = require('../models/Message');
const Patient = require('../models/Patient');
const { patientIdentificationFilter, findPatientByAnyPhone, colaTelefono } = require('../utils/patientIdentity');
const User = require('../models/User');
const Appointment = require('../models/Appointment');
const Product = require('../models/Product');
const Quotation = require('../models/Quotation');
const { emitToClinic, emitToUser, emitToCallCenter, emitChatAssignment } = require('../realtime');
const messaging = require('../utils/messaging');
const chatMedia = require('../utils/chatMedia');
// Etapas del embudo: fuente ÚNICA de lectura y escritura (array canónico +
// espejo legacy). Ver utils/opportunities.js.
const opportunities = require('../utils/opportunities');
const { verifyMetaSignature } = require('../utils/metaWebhook');
const { fetchMessengerProfileName, fetchInstagramProfile, instagramDisplayName } = require('../utils/messengerProfile');
const { phoneSearchRegex } = require('../utils/phoneNormalize');
const {
  workingMsBetween,
  isWorkingAt,
  ecDayKey,
  ecMinutesOfDay,
  clockMinutes,
  shiftForDay,
} = require('../utils/agentSchedule');
const { restrictionIsActive } = require('../utils/workflowChatRestriction');
const chatCounters = require('../utils/chatCounters');
const { esPrimeraVisita } = require('../utils/firstVisit');
const { resolverAgendadoPor } = require('../utils/appointmentBooker');
const { validarSucursalDestino } = require('../utils/clinicScope');
const { aplicarValorDeCita } = require('../utils/appointmentValue');

/**
 * SUBIDA MULTIPART DE ADJUNTOS DEL CRM.
 *
 * Hasta ahora el archivo viajaba como data URL base64 DENTRO del JSON: el
 * navegador inflaba los bytes un 33% (FileReader), express.json parseaba un
 * cuerpo de decenas de megas en memoria y la subida de un video tardaba el
 * doble de lo que manda la red. Con multipart los bytes van EN CRUDO — un
 * archivo de 20 MB viaja 20 MB — y no hay JSON gigante que parsear. El handler
 * recibe `req.file` y lo convierte al mismo data URL interno, así que TODO el
 * pipeline de normalización (audio→ogg, video→H.264, guardado en disco) queda
 * igual. El camino JSON (dataUrl en el cuerpo) sigue aceptándose: clientes
 * viejos, tests y los adjuntos que llegan ya comprimidos desde el navegador.
 */
exports.mediaUploadMiddleware = (req, res, next) => {
  const upload = require('multer')({
    storage: require('multer').memoryStorage(),
    limits: { fileSize: 110 * 1024 * 1024, files: 1 },
  }).single('file');
  upload(req, res, (err) => {
    if (!err) return next();
    const msg = err.code === 'LIMIT_FILE_SIZE'
      ? 'El archivo supera los 110 MB de subida'
      : (err.message || 'No se pudo recibir el archivo');
    return res.status(400).json({ message: msg });
  });
};

/** Data URL interno desde un archivo multipart, con cabecera SIEMPRE limpia. */
function dataUrlDeMultipart(file) {
  const mime = String(file.mimetype || '').split(';')[0].trim() || 'application/octet-stream';
  return {
    dataUrl: `data:${mime};base64,${file.buffer.toString('base64')}`,
    name: file.originalname || '',
  };
}

/**
 * Normaliza un número de teléfono a sólo dígitos (sin +, ni espacios).
 */
function normalizePhone(raw) {
  if (!raw) return null;
  const digits = String(raw).replace(/[^\d]/g, '');
  if (!digits) return null;
  return digits;
}

/**
 * Filtro de visibilidad para conversaciones según rol.
 * - admin / marketing: ven todas las conversaciones (supervisión).
 * - call_center: la asignacion normal (`assignedTo`) nunca limita visibilidad.
 *   Un candado de workflow solo es exclusivo durante el turno del responsable;
 *   fuera de ese turno lo ven los demas asesores y el responsable lo recupera al
 *   entrar en su siguiente franja.
 */
function buildVisibilityFilter(req) {
  const filter = { clinic: req.clinicId };
  if (req.role === 'call_center' && !req.user?.isSuperAdmin) {
    filter.$and = [{
      $or: [
        { workflowRestrictedTo: null },
        // En turno: solo el propietario del candado.
        {
          workflowRestrictedTo: req.user._id,
          workflowRestrictionActive: { $ne: false },
        },
        // Fuera de turno: todos MENOS el propietario, que lo recupera en su
        // proxima franja. Esto evita que un asesor fuera de horario conserve su
        // cola exclusiva mientras el resto intenta cubrirla.
        {
          workflowRestrictedTo: { $ne: req.user._id },
          workflowRestrictionActive: false,
        },
      ],
    }];
  }
  return filter;
}

/** La misma regla de `buildVisibilityFilter`, para filas ya leídas (ver utils/chatCounters). */
function puedeVerEnBandeja(req) {
  if (req.role !== 'call_center' || req.user?.isSuperAdmin) return () => true;
  return (conv) => canAccessConversation(req, conv);
}

/**
 * Fuente única del candado exclusivo creado por workflows. La asignación normal
 * sigue siendo informativa y todos los asesores pueden leer/responder el chat.
 */
function canAccessConversation(req, conv) {
  if (req.user?.isSuperAdmin) return true;
  if (['admin', 'administrador', 'marketing'].includes(req.role)) return true;
  if (req.role !== 'call_center') return false;
  if (!conv?.workflowRestrictedTo) return true;
  const isOwner = String(conv.workflowRestrictedTo?._id || conv.workflowRestrictedTo) === String(req.user?._id || '');
  // Exclusivo dentro del turno; compartido con los otros agentes fuera de el.
  return restrictionIsActive(conv) ? isOwner : !isOwner;
}

function canMutateConversation(req, conv) {
  return canAccessConversation(req, conv);
}

function canReplyConversation(req, conv) {
  return canAccessConversation(req, conv);
}

// Expuestos para pruebas unitarias del modelo de permisos del chat.
exports.canAccessConversation = canAccessConversation;
exports.canMutateConversation = canMutateConversation;
exports.canReplyConversation = canReplyConversation;

// Candado transversal de todas las rutas /chats/:id. Impide abrir por URL o API
// el chat reservado por un workflow a otro asesor.
exports.requireConversationAccess = async (req, res, next) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) {
      return res.status(404).json({ message: 'Conversación no encontrada' });
    }
    const conv = await Conversation.findOne({ _id: req.params.id, clinic: req.clinicId })
      .select('_id workflowRestrictedTo workflowRestrictionActive');
    if (!conv) return res.status(404).json({ message: 'Conversación no encontrada' });
    if (!canAccessConversation(req, conv)) {
      const isOwner = String(conv.workflowRestrictedTo || '') === String(req.user?._id || '');
      return res.status(403).json({
        message: isOwner && !restrictionIsActive(conv)
          ? 'Este chat queda en la bandeja compartida mientras estás fuera de tu horario'
          : 'Este chat está reservado para otro asesor mediante un workflow',
      });
    }
    req.chatConversation = conv;
    return next();
  } catch (err) {
    return res.status(500).json({ message: 'Error al validar acceso al chat', error: err.message });
  }
};

// Clasifica un tipo MIME en la categoría de media de WhatsApp. Todo lo que no sea
// imagen/video/audio (PDF, Word, Excel, ZIP…) se envía como DOCUMENTO adjunto.
function mediaKindOf(mimeType) {
  return chatMedia.mediaKindOf(mimeType);
}

// Motivos por los que un envío se OMITE (no llegó a intentarse con el proveedor).
// Compartido por todas las rutas de envío para dar el mismo mensaje al agente.
const SEND_SKIP_REASONS = {
  blocked: 'Este contacto está bloqueado.',
  opt_out: 'Este paciente solicitó no recibir mensajes.',
  no_whatsapp_consent: 'Este paciente no tiene consentimiento de WhatsApp.',
  out_of_window: 'La ventana de 24h está cerrada. Usa una plantilla aprobada.',
  invalid_recipient: 'Destinatario inválido.',
};
const SKIP_CHANNEL_NAMES = { whatsapp: 'un número de WhatsApp', messenger: 'Messenger', instagram: 'Instagram' };
// `provider_unavailable` lo devuelve messaging.send para CUALQUIER canal (sin
// gateway/token configurado): el texto se arma según el canal real del chat, no
// queda fijo en "WhatsApp" para un fallo de Messenger/Instagram.
function skipMessage(reason, channel = 'whatsapp') {
  if (reason === 'provider_unavailable') {
    return `No hay ${SKIP_CHANNEL_NAMES[channel] || channel} conectado para enviar. Revisa la conexión en Configuración del Call Center.`;
  }
  return SEND_SKIP_REASONS[reason] || 'El mensaje fue omitido.';
}

// =================== Conversaciones ===================

// Chats por página en la bandeja. Es lo que se pinta de entrada; el resto llega
// con "Cargar más". Ver el comentario de paginación en listConversations.
const DEFAULT_CHAT_PAGE = 15;

exports.listPatientConversations = async (req, res) => {
  try {
    if (!req.user?.isSuperAdmin && !['admin', 'administrador', 'call_center', 'marketing'].includes(req.role)) {
      return res.status(403).json({ message: 'No tienes permisos para consultar chats' });
    }
    const { patientId } = req.params;
    if (!mongoose.isValidObjectId(patientId)) return res.status(400).json({ message: 'Paciente inválido' });
    if (!await Patient.exists({ _id: patientId })) return res.status(404).json({ message: 'Paciente no encontrado' });
    // Misma bandeja y visibilidad que al abrir el chat; no inferir vínculos por teléfono.
    const items = await Conversation.find({ ...buildVisibilityFilter(req), patient: patientId })
      .select('channel phone contactName externalUsername assignedTo assignedToName status lastMessageAt whatsappAccount lastInboundAccount')
      .populate('assignedTo', 'name')
      .populate('whatsappAccount', 'label displayPhone connectedPhone')
      .populate('lastInboundAccount', 'label displayPhone connectedPhone')
      .sort({ lastMessageAt: -1, _id: -1 }).lean();
    res.json({ items });
  } catch (error) {
    res.status(500).json({ message: 'No se pudieron consultar los chats del paciente' });
  }
};

exports.listConversations = async (req, res) => {
  try {
    const { status, featured, opportunity, assigned, q, stage, agent, unread, excludeFeatured, account } = req.query;
    const filter = buildVisibilityFilter(req);
    const soloBandeja = !status && !featured && !opportunity && !q && !stage && !agent && !unread && !account
      && (!assigned || assigned === 'me');
    // PAGINACIÓN. Con 8.000 chats, la bandeja no pintaba NADA hasta que llegaban
    // los 300 de golpe (y con ellos su medio megabyte). Ahora entran de 15 en 15 y
    // el agente pide más si le hace falta; los contadores de las pestañas siguen
    // siendo el número REAL (ver unreadCounts), no lo que se ha llegado a cargar.
    const limit = Math.min(300, Math.max(1, Number(req.query.limit) || DEFAULT_CHAT_PAGE));
    const skip = Math.max(0, Number(req.query.skip) || 0);

    if (status) filter.status = status;
    if (featured === 'true') filter.isFeatured = true;
    // Los destacados viven en su propia pestaña: se excluyen del listado "Todos"
    // para que no anclen chats viejos sobre los de actividad reciente.
    if (excludeFeatured === 'true') filter.isFeatured = { $ne: true };
    // Oportunidad / etapa: se mira el ARRAY y el espejo legacy. Filtrando solo por
    // el espejo, un chat con varias oportunidades solo aparecía en la etapa de la
    // ÚLTIMA. Va en `$and` para no pelearse con el `$or` de la búsqueda libre.
    const and = [...(filter.$and || [])];
    delete filter.$and;
    if (opportunity === 'true') and.push(opportunities.hasOpportunityFilter());
    if (stage) and.push(opportunities.stageFilter(stage));
    if (assigned === 'me') filter.assignedTo = req.user._id;
    if (assigned === 'unassigned') filter.assignedTo = null;
    if (agent && mongoose.isValidObjectId(agent)) filter.assignedTo = agent;
    if (unread === 'true') filter.unreadCount = { $gt: 0 };
    // «¿QUÉ CHATS ENTRARON POR ESTE NÚMERO?». Con un número bloqueado por WhatsApp
    // (02-sep-2026) esta es la pregunta del día: cuáles son los contactos que hay
    // que rescatar. Se buscan por el número por el que ENTRÓ el último mensaje y
    // también por el enlazado, e incluyendo los ids ANTERIORES de ese mismo
    // teléfono (borrado y vuelto a conectar), que si no quedarían fuera.
    // Los números conectados no dependen del filtro: se piden YA, en paralelo con
    // todo lo demás (cada viaje a la base cuenta, y antes iban uno detrás de otro).
    const accountsPromise = loadSendingAccounts();
    if (account && mongoose.isValidObjectId(account)) {
      const ids = await accountIdFamily(account);
      and.push({ $or: [{ lastInboundAccount: { $in: ids } }, { whatsappAccount: { $in: ids } }] });
    }

    if (q) {
      const regex = new RegExp(q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
      // El teléfono se busca por DÍGITOS, en cualquier formato: el chat guarda
      // 593988535561 y el agente escribe 0988535561, 098 853 5561 o +593…, sin
      // tener que adivinar el formato (ver utils/phoneNormalize.phoneSearchRegex).
      const phoneRegex = phoneSearchRegex(q);
      and.push({
        $or: [
          { contactName: regex },
          { phone: phoneRegex || regex },
          { lastMessagePreview: regex },
        ],
      });
    }
    if (and.length) filter.$and = and;

    // LISTA LIGERA. Medido en el servidor de producción el 25-jul-2026: traer las
    // 300 conversaciones enteras tardaba 5.3 s, y proyectando solo lo necesario
    // 1.1 s — el mismo número de chats, 4.6x más rápido. La base está a 118 ms y
    // con ancho de banda limitado, así que lo que decide el tiempo es cuántos
    // BYTES viajan, no cuántos documentos.
    //
    // La proyección va por INCLUSIÓN (se enumera lo que SÍ viaja) y no por
    // exclusión. Con `-internalNotes` seguía viajando todo lo demás. Medido el
    // 30-jul-2026 sobre las 300 conversaciones reales de producción, lo que
    // pesaba el payload anterior:
    //
    //     opportunities   95,8 KB (25,8%)  ← la lista no lo usa
    //     opportunity     91,2 KB (24,5%)  ← la fila solo pinta `stage`
    //     attribution     29,0 KB ( 7,8%)  ← no se usa en NINGUNA parte del front
    //
    // O sea: la MITAD del payload eran las oportunidades DUPLICADAS (el array
    // canónico `opportunities` y su espejo legacy `opportunity`) para pintar una
    // etiqueta de etapa de dos palabras.
    //
    // Resultado real de esta proyección, medido contra la base de producción:
    //     495 KB → 217 KB  (56% menos)  ·  8 463 ms → 4 551 ms  (46% menos)
    //
    // Una lista por inclusión además no vuelve a engordar sola: si mañana se añade
    // un campo gordo al modelo, no se cuela aquí sin que alguien lo escriba a mano.
    //
    // Lo que NO viaja y de dónde sale:
    //   · `internalNotes` — notas largas del equipo; tienen su propio endpoint.
    //   · `opportunities[]` y el resto de `opportunity` — del detalle.
    //   · el paciente poblado (solo va su id, que es lo que la UI necesita para
    //     saber si el chat tiene paciente) — del detalle.
    // El detalle es GET /chats/:id (~350 ms), y solo se pide al abrir un chat.
    const listQuery = Conversation.find(filter)
      .select(
        // `externalUserId`: identifica los chats de «número oculto» (@lid), que NO
        // se desvían a otro número (ver gateway.destinationIsLid). Sin él, la
        // bandeja anunciaba un desvío que el envío no iba a hacer.
        '_id clinic channel phone externalUserId externalUsername contactName contactEmail patient assignedTo assignedToName workflowRestrictedTo workflowRestrictionActive ' +
          // El SELLO del nombre escrito a mano. Sin estos dos campos,
          // `sincronizarNombreDePaciente` creía que ningún chat de la página
          // había sido renombrado y le devolvía el nombre de la ficha en cada
          // recarga de la bandeja: «le cambio el nombre y vuelve a salir el otro».
          'contactNameEditedAt contactNameSource ' +
          'status isFeatured featuredNote blocked window24hExpiresAt lastInboundAt ' +
          'lastInboundAccount lastMessageAt lastMessagePreview lastMessageDirection unreadCount tags ' +
          // Quién atendió por última vez: es lo que la fila y la cabecera muestran
          // ahora en vez del asignado. Solo el nombre (String corto), no el ref:
          // 300 chats por petición y un populate más costaría otra consulta.
          'lastAgentReplyName lastAgentReplyAt ' +
          // `whatsappAccountPinned`: el agente eligió a mano el número de salida.
          // Es un booleano, así que no engorda la lista, y sin él la fila no
          // puede distinguir "responde por aquí porque escribió aquí" de
          // "responde por aquí porque alguien lo cambió".
          'whatsappAccount whatsappAccountPinned createdAt opportunity.isOpportunity opportunity.stage'
      )
      .populate('assignedTo', 'name email')
      .populate('whatsappAccount', 'label connectionType displayPhone connectedPhone')
      // El ORDEN lo decide el servidor, no el navegador. Con la lista paginada,
      // reordenar en el cliente solo reordenaría los 25 cargados: "el que más
      // tiempo lleva esperando primero" habría dejado fuera justamente a los que
      // más esperan, que están al final de la lista completa.
      .sort({ lastMessageAt: req.query.sort === 'oldest' ? 1 : -1 })
      .skip(skip)
      .limit(limit)
      .lean();

    // La página, los números y el total viajan A LA VEZ: son independientes.
    const [conversations, accounts, total] = await Promise.all([
      listQuery,
      accountsPromise,
      // `total` es el número REAL de chats que cumplen el filtro, no los que se han
      // llegado a cargar: es lo que hace que "Cargar más" sepa si queda algo y que
      // la pestaña pueda decir cuántos hay de verdad.
      // La bandeja sin más filtros sale del resumen compartido: contarla aquí
      // recorría todos los chats en cada mensaje y por cada asesor conectado.
      soloBandeja
        ? chatCounters.totalBandeja({
          clinicId: req.clinicId, userId: req.user._id, puedeVer: puedeVerEnBandeja(req),
          mios: assigned === 'me', excluirDestacados: excludeFeatured === 'true',
        })
        : Conversation.countDocuments(filter),
    ]);
    // Número EFECTIVO de salida por chat (y con él la ventana de 24h). Se resuelve
    // en memoria contra la lista de números conectados: un solo query extra para
    // toda la página, en vez de uno por conversación.
    const items = conversations.map((c) => decorateConversation(c, accounts));
    // Los chats con paciente vinculado cuyo nombre sigue siendo el apodo del
    // perfil de WhatsApp salen corregidos en esta misma respuesta (ver el
    // comentario de `sincronizarNombreDePaciente`).
    await sincronizarNombreDePaciente(items);

    res.json({ items, total, hasMore: skip + items.length < total });
  } catch (err) {
    res.status(500).json({ message: 'Error al listar conversaciones', error: err.message });
  }
};

/**
 * Los números conectados, en memoria, para resolver el de salida de MUCHAS
 * conversaciones sin una consulta por chat (la bandeja pinta 300 de golpe).
 * Mismo orden de preferencia que `getDefaultAccount`: el principal primero.
 * (La definición está justo debajo de `accountIdFamily`.)
 */

/**
 * Todos los ids que SON este número: el suyo y los de los documentos anteriores
 * del mismo teléfono que absorbió al reconectarse (ver utils/whatsappIdentity).
 */
async function accountIdFamily(accountId) {
  const ids = [new mongoose.Types.ObjectId(String(accountId))];
  try {
    const WhatsappAccount = require('../models/WhatsappAccount');
    const acc = await WhatsappAccount.findById(accountId).select('previousIds').lean();
    for (const prev of acc?.previousIds || []) ids.push(prev);
  } catch {
    /* sin el documento, se filtra solo por el id pedido */
  }
  return ids;
}

async function loadSendingAccounts() {
  try {
    const WhatsappAccount = require('../models/WhatsappAccount');
    const gateway = require('../utils/whatsappGateway');
    const campos =
      // `accessToken`/`status` no salen de aquí: solo se usan para decidir si el
      // número PUEDE ENVIAR. Lo que se guarda en el mapa es la versión saneada.
      '_id label connectionType displayPhone connectedPhone isDefault previousIds status accessToken phoneNumberId enabled archivedAt lastDisconnectNeedsQr';
    // Vivos y borrados en paralelo: son dos consultas independientes.
    const [raw, archivadas] = await Promise.all([
      WhatsappAccount.find({ enabled: true, archivedAt: null })
        .select(campos)
        .sort({ isDefault: -1, createdAt: 1 })
        .lean(),
      WhatsappAccount.find({ $or: [{ archivedAt: { $ne: null } }, { enabled: false }] })
        .select(campos)
        .lean(),
    ]);
    const accounts = raw.map((a) => ({
      _id: a._id,
      label: a.label,
      connectionType: a.connectionType,
      displayPhone: a.displayPhone || a.connectedPhone || '',
      isDefault: !!a.isDefault,
      previousIds: a.previousIds || [],
      status: a.status || '',
      // Un número BLOQUEADO por WhatsApp sigue `enabled` pero no puede enviar
      // nada: sin esta marca la bandeja seguiría prometiendo que sale por ahí.
      sendable: gateway.isSendableAccount(a),
      unsendableReason: gateway.unsendableReason(a),
    }));
    // El mapa indexa también los ids ANTERIORES de cada número (se borró y se
    // volvió a conectar el mismo teléfono): un chat que recuerde uno de esos
    // sigue resolviendo a SU número, no al número por defecto.
    const byId = new Map();
    for (const a of accounts) {
      byId.set(String(a._id), a);
      for (const prev of a.previousIds || []) {
        if (!byId.has(String(prev))) byId.set(String(prev), a);
      }
    }
    // NÚMEROS BORRADOS (lápidas). Se añaden al mapa SOLO para poder seguir
    // diciendo "este contacto escribió a Recepcion 2": sin ellos, borrar un
    // número dejaba a sus chats sin ninguna pista de por dónde habían entrado, y
    // esa es justo la información que hace falta para rescatarlos. Van los
    // últimos y solo si el id no lo reclama ya un número vivo: un id heredado
    // (`previousIds`) tiene que seguir resolviendo a quien lo heredó.
    for (const a of archivadas) {
      if (byId.has(String(a._id))) continue;
      byId.set(String(a._id), {
        _id: a._id,
        label: a.label,
        connectionType: a.connectionType,
        displayPhone: a.displayPhone || a.connectedPhone || '',
        isDefault: false,
        previousIds: a.previousIds || [],
        status: a.status || '',
        sendable: false,
        unsendableReason: a.archivedAt ? 'archived' : 'disabled',
      });
    }
    // El respaldo tiene que PODER ENVIAR: es exactamente lo que hace
    // `gateway.getSendableDefaultAccount`, y las dos vistas deben coincidir.
    return { byId, list: accounts, fallback: accounts.find((a) => a.sendable) || accounts[0] || null };
  } catch {
    return { byId: new Map(), list: [], fallback: null };
  }
}

/**
 * Número por el que el chat QUIERE responder, sin mirar todavía si puede enviar:
 * el enlazado (o el elegido a mano) y, si no hay, el del último entrante. Espejo
 * de `gateway.preferredAccountForConversation` salvo por el rodeo final por
 * `Message`, que aquí no se hace: la bandeja pinta 300 chats y no puede
 * permitirse una consulta por fila.
 */
function preferredAccountOf(conv, accounts) {
  const linkedId = conv?.whatsappAccount?._id || conv?.whatsappAccount;
  const linked = linkedId && accounts.byId.get(String(linkedId));
  if (linked) return linked;
  return inboundAccountOf(conv, accounts);
}

/**
 * Número al que el contacto NOS ESCRIBIÓ. Es un HECHO, no una decisión, y por eso
 * NO puede salir del número elegido a mano: en cuanto un agente fija «responder
 * desde Recepcion», el enlace del chat pasa a ser su elección, y leer de ahí
 * haría que la bandeja dijera «escribió a Recepcion» de alguien que en realidad
 * escribió a Recepcion 2. Justo lo que el agente necesita saber para entender por
 * qué el texto libre no sale.
 *
 * `whatsappAccount` solo sirve de respaldo mientras NO esté fijado a mano: en los
 * chats anteriores a `lastInboundAccount` es lo único que queda del número de
 * entrada.
 */
function inboundAccountOf(conv, accounts) {
  const inboundId = conv?.lastInboundAccount?._id || conv?.lastInboundAccount;
  const inbound = inboundId && accounts.byId.get(String(inboundId));
  if (inbound) return inbound;
  if (conv?.whatsappAccountPinned) return null;
  const linkedId = conv?.whatsappAccount?._id || conv?.whatsappAccount;
  return (linkedId && accounts.byId.get(String(linkedId))) || null;
}

/**
 * Número por el que SALDRÍA la respuesta de esta conversación. Es el espejo en
 * memoria de `whatsappGateway.resolveAccountForConversation`: el número del chat
 * si puede enviar y, si no, el número por defecto. Tiene que dar lo mismo que el
 * envío, porque de él dependen la ventana de 24h y el aviso que ve el agente.
 */
function resolveSendingAccount(conv, accounts) {
  const preferred = preferredAccountOf(conv, accounts);
  if (preferred && preferred.sendable) return preferred;
  // Chats de «número oculto» (@lid): su número si se sabe cuál es, y si no el
  // primer QR conectado — nunca uno de Cloud API, porque un LID solo existe
  // dentro de la sesión QR que lo recibió (ver gateway.destinationIsLid).
  if (require('../utils/whatsappGateway').destinationIsLid(conv)) {
    return preferred || accounts.list.find((a) => a.connectionType === 'qr' && a.sendable) || null;
  }
  return accounts.fallback || preferred || null;
}

/**
 * Añade a una conversación ya serializada los datos DERIVADOS que necesita la UI:
 *   - `effectiveConnectionType`: el del número por el que de verdad saldría el
 *     mensaje (enlazado, el del último entrante, o el número por defecto). Ojo:
 *     un enlace a un número BORRADO devuelve null al poblar, y antes eso se leía
 *     como "el tipo del número por defecto" sin más — que casualmente acertaba el
 *     tipo pero NO el número, que es lo que decide la ventana.
 *   - `window`: estado de la ventana de 24h calculado en el servidor (ver
 *     `messaging.describeWhatsappWindow`). El navegador ya no la recalcula: una
 *     sola regla, imposible que las dos vistas discrepen.
 *   - `sendingAccount`: qué número es ese, para poder decirlo en el chat.
 */
function decorateConversation(o, accounts) {
  const entrada = inboundAccountOf(o, accounts);
  const preferred = preferredAccountOf(o, accounts);
  const account = resolveSendingAccount(o, accounts);
  // Sin número de salida (un @lid cuyo número ya no existe), el tipo se toma del
  // número por el que entró: si no, un chat que llegó por QR pasaría a mostrarse
  // con la ventana de 24h de la API, que ahí no pinta nada.
  o.effectiveConnectionType = account?.connectionType || preferred?.connectionType || 'cloud_api';
  // La cuenta ENTERA (no su id): lleva `previousIds` y con ellos la ventana
  // reconoce como suyos los chats del mismo número antes de reconectarlo.
  o.window = messaging.describeWhatsappWindow(o, o.effectiveConnectionType, new Date(), account || null);
  o.sendingAccount = publicAccount(account);
  // A QUÉ NÚMERO NUESTRO ESCRIBIÓ EL CONTACTO. Es distinto del de salida en dos
  // casos que el agente TIENE que ver: cuando eligió otro número a mano, y cuando
  // el número al que le escribieron está bloqueado y la respuesta se desvía.
  o.inboundAccount = publicAccount(entrada);
  o.accountPinned = !!o.whatsappAccountPinned;
  // El número del chat no puede enviar (bloqueado por WhatsApp, sin credenciales,
  // esperando un QR nuevo) y se está respondiendo por otro. Se mide contra el
  // PREFERIDO —que es el que se intentó usar—, no contra el de entrada: en un
  // chat con número fijado a mano no hay desvío, hay una decisión.
  o.sendingAccountIsFallback = !!(preferred && !preferred.sendable && account && String(account._id) !== String(preferred._id));
  return o;
}

/** Lo que de un número puede ver el call center (nunca tokens ni sesiones). */
function publicAccount(account) {
  if (!account) return null;
  return {
    _id: account._id,
    label: account.label,
    connectionType: account.connectionType,
    displayPhone: account.displayPhone || account.connectedPhone || '',
    sendable: account.sendable !== false,
    unsendableReason: account.unsendableReason || '',
  };
}

/**
 * DEVOLVER UNA CONVERSACIÓN DESPUÉS DE TOCARLA. Puerta única.
 *
 * El navegador REEMPLAZA el chat abierto con lo que responde la mutación (ver
 * `applyConversationUpdate` en Chats.jsx), así que una respuesta sin los campos
 * DERIVADOS —`window`, `sendingAccount`, `inboundAccount`,
 * `effectiveConnectionType`— dejaba el chat como si no se supiera por qué número
 * había entrado el contacto: salía el aviso rojo «este chat no tiene ningún
 * número por el que responder» y, con la ventana de 24h sin calcular, el cuadro
 * de escribir se quedaba inhabilitado. Bastaba con destacar el chat o crearle
 * una oportunidad para no poder seguir conversando hasta recargar.
 *
 * Los derivados no se guardan en Mongo: los calcula `decorateConversation` al
 * salir. Por eso TODA mutación tiene que devolver por aquí, y no por un
 * `res.json(conv)` a pelo.
 */
async function respondConversation(res, conv, { status = 200 } = {}) {
  await populateConversation(conv);
  const plain = conv.toObject ? conv.toObject() : conv;
  return res.status(status).json(decorateConversation(plain, await loadSendingAccounts()));
}

/**
 * Lo mismo, pero para las respuestas que llevan la conversación DENTRO de un
 * objeto ({ patient, conversation } / { appointments, conversation }).
 */
async function conversationPayload(conv) {
  await populateConversation(conv);
  const plain = conv.toObject ? conv.toObject() : conv;
  return decorateConversation(plain, await loadSendingAccounts());
}

// Repuebla un documento de conversación con los campos que la UI necesita
// (paciente, agente, productos de la oportunidad). Se usa al devolver el conv
// tras una mutación para no perder los datos poblados en el cliente.
async function populateConversation(conv) {
  return conv.populate([
    { path: 'patient', select: 'firstName lastName cedula phone whatsapp email marketing tags' },
    { path: 'assignedTo', select: 'name email' },
    { path: 'featuredBy', select: 'name' },
    { path: 'whatsappAccount', select: 'label connectionType displayPhone connectedPhone' },
    { path: 'opportunity.appointment', select: 'date startTime status' },
    { path: 'opportunity.interestedIn.product', select: 'name salePrice' },
    { path: 'opportunities.interestedIn.product', select: 'name salePrice' },
  ]);
}

/**
 * EL NOMBRE DEL CHAT ES EL DE LA FICHA DEL PACIENTE.
 *
 * El contacto queda vinculado a su paciente por más caminos que el alta del
 * chat: lo enlaza el teléfono cuando escribe de nuevo, lo registraron desde
 * Clientes, o el alta es anterior a que esto existiera. En todos esos casos el
 * chat seguía mostrando el apodo del perfil de WhatsApp («amor a mis hijos»,
 * «Ruth ❤️») aunque la ficha ya diga el nombre real — la queja es siempre la
 * misma: la bandeja no dice con quién se habla.
 *
 * Esto es el ARREGLO DE LO EXISTENTE, leído en el momento: para la página de
 * chats que se pide (o para el detalle), busca los nombres de ficha en UNA
 * consulta y corrige los chats cuyo nombre difiere y no fue escrito a mano
 * (`contactNameEditedAt` / fuente 'manual' son intocables, igual que en
 * `messaging.applyContactName`). El cambio se persiste (bulkWrite) Y se aplica
 * sobre los objetos que se van a responder, así que la pantalla lo muestra sin
 * esperar a recargar; si la escritura falla, la siguiente lectura lo reintenta.
 *
 * Es un backfill perezoso a propósito: se corrige lo que se muestra, no la
 * colección entera de golpe.
 */
async function sincronizarNombreDePaciente(convs) {
  const lista = Array.isArray(convs) ? convs : convs ? [convs] : [];
  if (!lista.length) return;
  const ids = [
    ...new Set(
      lista
        .map((c) => c.patient?._id || c.patient)
        .filter(Boolean)
        .map(String)
    ),
  ];
  if (!ids.length) return;
  const pacientes = await Patient.find({ _id: { $in: ids } })
    .select('firstName lastName')
    .lean();
  const nombrePorId = new Map(
    pacientes.map((p) => [String(p._id), `${p.firstName || ''} ${p.lastName || ''}`.trim()])
  );
  const ops = [];
  for (const c of lista) {
    if (!c.patient) continue;
    if (c.contactNameEditedAt || c.contactNameSource === 'manual') continue;
    const nombre = nombrePorId.get(String(c.patient._id || c.patient));
    if (!nombre || c.contactName === nombre) continue;
    ops.push({
      updateOne: {
        // El sello va TAMBIÉN en el filtro: lo que se leyó puede ser de antes de
        // que un agente renombrara el chat, y esta escritura no puede pisarlo.
        filter: { _id: c._id, contactNameEditedAt: null, contactNameSource: { $ne: 'manual' } },
        update: { $set: { contactName: nombre, contactNameSource: 'contact' } },
      },
    });
    c.contactName = nombre;
    c.contactNameSource = 'contact';
  }
  if (ops.length) Conversation.bulkWrite(ops).catch(() => {});
}

exports.getConversation = async (req, res) => {
  try {
    // El chat y los números conectados se piden a la vez; después, lo que depende
    // del chat (nombre de ficha, correo detectado, otros canales) también en
    // paralelo. Antes eran cinco viajes a la base uno detrás de otro, y abrir un
    // chat los pagaba todos.
    const accountsPromise = loadSendingAccounts();
    const conv = await Conversation.findOne({ _id: req.params.id, ...buildVisibilityFilter(req) })
      .populate('patient', 'firstName lastName cedula phone whatsapp email marketing tags')
      .populate('assignedTo', 'name email')
      .populate('featuredBy', 'name')
      .populate('whatsappAccount', 'label connectionType displayPhone connectedPhone')
      .populate('opportunity.appointment', 'date startTime status')
      .populate('opportunity.interestedIn.product', 'name salePrice')
      .populate('opportunities.interestedIn.product', 'name salePrice');
    if (!conv) {
      accountsPromise.catch(() => {});
      return res.status(404).json({ message: 'Conversación no encontrada' });
    }
    // Recupera el nombre de chats de Messenger recibidos antes de esta mejora.
    if (conv.channel === 'messenger' && !conv.contactName && !conv.contactNameEditedAt && conv.externalUserId) {
      const cfg = await getChannelConfig(req.clinicId, 'messenger');
      const profileName = await fetchMessengerProfileName({
        senderId: conv.externalUserId,
        encryptedPageAccessToken: cfg?.pageAccessToken,
      });
      if (messaging.applyContactName(conv, profileName, { source: 'profile' })) await conv.save();
    }
    // Igual con Instagram: los chats de antes se veían como «Contacto de Instagram».
    if (conv.channel === 'instagram' && conv.externalUserId && !conv.externalUsername) {
      const cfg = await getChannelConfig(conv.clinic, 'instagram');
      const profile = await fetchInstagramProfile({
        senderId: conv.externalUserId,
        encryptedPageAccessToken: cfg?.pageAccessToken,
      });
      let dirty = messaging.applyContactName(conv, instagramDisplayName(profile), { source: 'profile' });
      if (profile.username) {
        conv.externalUsername = profile.username;
        dirty = true;
      }
      if (dirty) await conv.save();
    }
    const out = decorateConversation(conv.toObject(), await accountsPromise);
    // Otros chats (whatsapp/messenger/instagram) del MISMO contacto: alimenta la
    // pestaña de canal del compositor, para responder por cualquiera de ellos sin
    // salir de esta pantalla. Solo existe una vez que el chat está vinculado a un
    // paciente (ver registerPatientFromChat / findPatientForIncoming).
    const patientId = conv.patient?._id || conv.patient;
    const [, detectedEmail, linkedConversations] = await Promise.all([
      sincronizarNombreDePaciente(out),
      findEmailInConversation(conv._id),
      patientId
        ? Conversation.find({
            ...buildVisibilityFilter(req), patient: patientId, _id: { $ne: conv._id },
          })
            .select('channel phone lastMessageAt lastMessagePreview unreadCount')
            .sort({ lastMessageAt: -1 })
            .lean()
        : [],
    ]);
    out.detectedEmail = detectedEmail;
    out.linkedConversations = linkedConversations;
    res.json(out);
  } catch (err) {
    res.status(500).json({ message: 'Error al obtener conversación', error: err.message });
  }
};

// El correo tal y como lo escribe la gente en un chat: suelto, a veces con la
// frase alrededor ("mi correo es ana@x.com gracias"). Se busca en el ÚLTIMO
// mensaje entrante que contenga uno, porque si lo corrigió vale el segundo.
const EMAIL_RE = /[^\s@,;:<>()[\]"']+@[^\s@,;:<>()[\]"']+\.[a-zA-Z]{2,}/;

/**
 * Correo que el contacto haya escrito en la conversación, o '' si ninguno.
 * Se calcula al abrir el chat en vez de guardarse: así también aparece en las
 * conversaciones antiguas, sin migración ni tocar la ingesta.
 */
async function findEmailInConversation(conversationId) {
  const msg = await Message.findOne({
    conversation: conversationId,
    direction: 'in',
    body: { $regex: '[^\\s@]+@[^\\s@]+\\.[a-zA-Z]{2,}' },
  })
    .sort({ createdAt: -1 })
    .select('body')
    .lean();
  const match = msg?.body ? String(msg.body).match(EMAIL_RE) : null;
  // Se normaliza a minúsculas: los teléfonos escriben "Ana@Gmail.com".
  return match ? match[0].toLowerCase().replace(/[.,;:]+$/, '') : '';
}

/**
 * Cambia el estado leído/no leído de una conversación, SIN necesidad de responder.
 * Es un estado interno del CRM (nunca se manda "visto" a WhatsApp):
 *   - read=true (default compatible): contador 0 y todos los entrantes leídos.
 *   - read=false: contador mínimo 1 y solo el último entrante vuelve a no leído.
 */
/**
 * Contadores para los badges de la cabecera de la bandeja:
 *   - `mine`:     chats sin leer asignados a mí.
 *   - `all`:      chats sin leer de toda la bandeja del call center.
 *   - `featured`: chats destacados (su propia pestaña).
 * Cuenta CONVERSACIONES (no mensajes), igual que el badge de Daplox.
 *
 * `featured` vive aquí y no en /chats/stats a propósito: es UN countDocuments
 * sobre un índice, mientras que /chats/stats son 7 agregaciones (1,6 s medidos).
 * Antes la página entera pagaba esas 7 consultas al abrirse solo para pintar
 * este numerito; ahora las estadísticas se piden únicamente al entrar en
 * Supervisión, que es la pantalla que de verdad las usa.
 */
exports.unreadCounts = async (req, res) => {
  try {
    // `total`/`totalMine` = chats de la pestaña "Todos" (que excluye los
    // destacados, igual que el listado). Se cuentan en la BASE, no en la página:
    // la bandeja carga de 25 en 25 y el número de la pestaña tiene que seguir
    // siendo el de verdad aunque el agente no haya pulsado "Cargar más".
    res.json(await chatCounters.contadores({
      clinicId: req.clinicId, userId: req.user._id, puedeVer: puedeVerEnBandeja(req),
    }));
  } catch (err) {
    res.status(500).json({ message: 'Error al contar no leídos', error: err.message });
  }
};

exports.markConversationRead = async (req, res) => {
  try {
    const conv = await Conversation.findOne({ _id: req.params.id, clinic: req.clinicId });
    if (!conv) return res.status(404).json({ message: 'Conversación no encontrada' });
    // Marcar como visto es una acción de BANDEJA (baja el pendiente), no una acción
    // administrativa: cualquier agente que conserve acceso al chat puede hacerlo.
    // El middleware ya excluyó al call center cuando pertenece a otro asesor.
    if (!canReplyConversation(req, conv)) {
      return res.status(403).json({ message: 'No tienes acceso a la bandeja de chats' });
    }
    // Omitir `read` mantiene el contrato anterior del endpoint: marcar leído.
    const read = req.body?.read !== false;
    if (read) {
      conv.unreadCount = 0;
      await Promise.all([
        conv.save(),
        Message.updateMany(
          { conversation: conv._id, direction: 'in', isRead: false },
          { isRead: true }
        ),
      ]);
    } else {
      // "Marcar como no leído" crea UN pendiente, como WhatsApp. No revierte
      // todo el historial: solo el último entrante representa el recordatorio.
      conv.unreadCount = Math.max(1, Number(conv.unreadCount) || 0);
      await Promise.all([
        conv.save(),
        Message.findOneAndUpdate(
          { conversation: conv._id, direction: 'in' },
          { isRead: false },
          { sort: { createdAt: -1 } }
        ),
      ]);
    }
    emitToCallCenter('chat:updated', { id: conv._id, unreadCount: conv.unreadCount });
    res.json({ ok: true, read, unreadCount: conv.unreadCount });
  } catch (err) {
    res.status(500).json({ message: 'Error al cambiar el estado de lectura', error: err.message });
  }
};

exports.createConversation = async (req, res) => {
  try {
    // Normalización fuerte a E.164 (0999… → 593999…): un chat nuevo debe quedar
    // con un número al que de verdad se pueda escribir por WhatsApp.
    const norm = require('../utils/phoneNormalize').normalizePhone(req.body.phone);
    if (!norm.ok) {
      return res.status(400).json({ message: `Teléfono inválido${norm.reason ? `: ${norm.reason}` : ''}` });
    }
    const phone = norm.phone;

    // Detectar duplicado
    let conv = await Conversation.findOne({ clinic: req.clinicId, phone });
    if (conv) {
      if (!canAccessConversation(req, conv)) {
        return res.status(403).json({ message: 'Ese contacto tiene un chat reservado para otro asesor mediante un workflow' });
      }
      return respondConversation(res, conv);
    }

    // Vincular paciente si existe con ese teléfono (CRM global: en toda la organización).
    let patient = null;
    if (req.body.patient) {
      patient = await Patient.findById(req.body.patient);
    } else {
      patient = await Patient.findOne({
        phone: { $regex: phone.slice(-9) + '$' },
      });
    }

    conv = await Conversation.create({
      clinic: req.clinicId,
      phone,
      contactName:
        req.body.contactName ||
        (patient ? `${patient.firstName} ${patient.lastName}` : ''),
      // Lo escribió (o lo eligió) una persona aquí mismo: no es el apodo del perfil.
      contactNameSource: 'contact',
      patient: patient?._id || null,
      channel: req.body.channel || 'whatsapp',
      assignedTo: req.user._id,
      assignedToName: req.user.name,
      assignedAt: new Date(),
      createdBy: req.user._id,
      lastMessagePreview: '',
      lastMessageAt: new Date(),
    });

    await respondConversation(res, conv, { status: 201 });
  } catch (err) {
    res.status(500).json({ message: 'Error al crear conversación', error: err.message });
  }
};

exports.updateConversation = async (req, res) => {
  try {
    const conv = await Conversation.findOne({ _id: req.params.id, clinic: req.clinicId });
    if (!conv) return res.status(404).json({ message: 'Conversación no encontrada' });
    if (!canMutateConversation(req, conv)) {
      return res.status(403).json({ message: 'No puedes modificar esta conversación' });
    }

    const prevTags = new Set((conv.tags || []).map(String));
    const patientIdBefore = conv.patient?._id || conv.patient || null;
    const allowed = ['contactName', 'patient', 'status', 'tags'];
    allowed.forEach((k) => {
      if (req.body[k] !== undefined) conv[k] = req.body[k];
    });
    // Renombrar a mano deja sello: a partir de aquí ninguna vía automática (el
    // nombre del contacto importado, el de un envío masivo) puede sobrescribirlo.
    if (req.body.contactName !== undefined) {
      conv.contactNameEditedAt = new Date();
      conv.contactNameSource = 'manual';
    }
    // CORREO DEL CONTACTO (sep-2026): el agente lo corrige a mano cuando la
    // detección del chat lo corta (la gente escribe el correo con un espacio de
    // más y la detección se queda con la mitad). Se guarda tal cual — trim — y
    // con su sello, por si el correo detectado en un mensaje futuro intenta
    // retomar el mando.
    if (req.body.contactEmail !== undefined) {
      conv.contactEmail = String(req.body.contactEmail || '').trim();
      conv.contactEmailEditedAt = new Date();
      /**
       * SI EL CHAT ESTÁ VINCULADO A UN PACIENTE, LA FICHA SE ACTUALIZA (sep-2026,
       * a pedido de mostrador): el correo que call center/marketing corrigen
       * desde el chat es el correo REAL del contacto, y la ficha es donde vive
       * de verdad — lo lee facturación, el envío de resultados y las campañas.
       * Sin esto, la corrección quedaba solo en el chat y la ficha seguía
       * mostrando el correo mal escrito.
       *
       * Solo cuando se ESCRIBE un correo: borrar el del chat no limpia la
       * ficha — quitar un dato de contacto es otra decisión, que se toma en la
       * ficha misma.
       */
      const patientId = conv.patient?._id || conv.patient;
      if (patientId && conv.contactEmail) {
        await Patient.findByIdAndUpdate(patientId, { $set: { email: conv.contactEmail } });
        emitToClinic(req.clinicId, 'patient:updated', { id: patientId });
      }
    }
    await conv.save();
    // Etiquetar desde el chat también dispara los workflows de 'tag_added'
    // (antes solo el etiquetado masivo de pacientes emitía el evento).
    if (Array.isArray(req.body.tags) && patientIdBefore) {
      const added = (conv.tags || []).filter((t) => !prevTags.has(String(t)));
      if (added.length) {
        const { emitDomainEvent, DOMAIN_EVENTS } = require('../utils/events');
        for (const tag of added) {
          emitDomainEvent(DOMAIN_EVENTS.TAG_ADDED, {
            clinicId: String(req.clinicId),
            patientId: String(patientIdBefore),
            tag,
          });
        }
      }
    }
    await populateConversation(conv);
    // Los demás asesores tienen la bandeja abierta: sin esto, un chat renombrado
    // seguía saliendo con el apodo de WhatsApp en sus pantallas hasta recargar.
    emitToCallCenter('chat:updated', { id: conv._id });
    await respondConversation(res, conv);
  } catch (err) {
    res.status(500).json({ message: 'Error al actualizar conversación', error: err.message });
  }
};

// Roles que trabajan la bandeja: son los que pueden RECIBIR un chat transferido.
const INBOX_ROLES = ['call_center', 'admin', 'administrador', 'marketing'];

const ROLE_LABELS_INBOX = { call_center: 'Call center', marketing: 'Marketing', admin: 'Director general', administrador: 'Administrador' };

/**
 * Usuarios a los que se puede pasar un chat (para el selector de "Transferir").
 *
 * Solo aparece quien REALMENTE puede abrir esta bandeja: los tres roles de
 * `INBOX_ROLES` **en esta misma sede** (más el super-admin, que entra a todas).
 * Un cajero, un doctor o un admin de otra sucursal no salen en la lista: si se
 * les pasara el chat, no podrían verlo.
 *
 * `inShift` indica si el asesor está dentro de su horario configurado, para que
 * quien transfiere no le deje el chat a alguien que ya salió de turno.
 */
exports.listAssignableUsers = async (req, res) => {
  try {
    const users = await User.find({
      active: true,
      $or: [
        { clinics: { $elemMatch: { clinic: req.clinicId, role: { $in: INBOX_ROLES } } } },
        { isSuperAdmin: true },
      ],
    }).select('name email clinics callCenterSchedule isSuperAdmin').lean();
    const now = new Date();
    const list = users.map((u) => {
      // El rol que cuenta es el de ESTA sede (alguien puede ser admin aquí y
      // cajero en otra). El super-admin sin asignación explícita se trata como admin.
      const here = (u.clinics || []).find((c) => String(c.clinic) === String(req.clinicId));
      const role = here?.role || (u.isSuperAdmin ? 'admin' : null);
      return {
        _id: u._id,
        name: u.name,
        email: u.email,
        role,
        roleLabel: ROLE_LABELS_INBOX[role] || 'Sin rol',
        roles: role ? [role] : [],
        isAgent: role === 'call_center',
        // Sin horario configurado se asume disponible (comportamiento histórico).
        inShift: isWorkingAt(u.callCenterSchedule, now),
      };
    });
    list.sort((a, b) => Number(b.inShift) - Number(a.inShift) || a.name.localeCompare(b.name));
    res.json(list);
  } catch (err) {
    res.status(500).json({ message: 'Error al listar usuarios', error: err.message });
  }
};

exports.assignConversation = async (req, res) => {
  try {
    const conv = await Conversation.findOne({ _id: req.params.id, clinic: req.clinicId });
    if (!conv) return res.status(404).json({ message: 'Conversación no encontrada' });
    // La bandeja es compartida: cualquier usuario con acceso al chat puede
    // tomarlo o PASÁRSELO a otro compañero (transferencia). El candado real es
    // `requireConversationAccess`, que ya bloqueó los chats reservados por un
    // workflow a otro asesor antes de llegar hasta aquí.
    const target = req.body.userId || req.user._id;
    const isSelfTake = String(target) === String(req.user._id);
    if (!isSelfTake) {
      // Mismo criterio que el selector: el destinatario debe poder abrir ESTA bandeja.
      const user = await User.findOne({
        _id: target,
        active: true,
        $or: [
          { clinics: { $elemMatch: { clinic: req.clinicId, role: { $in: INBOX_ROLES } } } },
          { isSuperAdmin: true },
        ],
      }).select('name');
      if (!user) return res.status(404).json({ message: 'El usuario no existe o no atiende los chats de esta sede' });
      conv.assignedToName = user.name;
    } else {
      conv.assignedToName = req.user.name;
    }
    const previousAssignee = conv.assignedTo ? String(conv.assignedTo) : null;
    conv.assignedTo = target;
    conv.assignedAt = new Date();
    // Una asignacion hecha desde la bandeja pertenece al sistema compartido
    // tradicional. Si un supervisor reemplaza una restriccion de workflow, la
    // convierte deliberadamente otra vez en una asignacion visible para todos.
    conv.workflowRestrictedTo = null;
    conv.workflowRestrictedAt = null;
    conv.workflowRestrictionActive = false;
    await conv.save();
    emitChatAssignment({
      conversationId: conv._id,
      assignedTo: conv.assignedTo,
      assignedToName: conv.assignedToName,
      restrictedTo: null,
    });
    emitToUser(conv.assignedTo, 'chat:assigned', {
      conversationId: conv._id,
      // Transferencia: el que recibe ve de quién le llegó el chat.
      transferredBy: isSelfTake ? null : req.user.name,
      contactName: conv.contactName || conv.phone || '',
    });
    // Al que lo tenía se le avisa que ya no es suyo (si no fue él quien lo pasó).
    if (previousAssignee && previousAssignee !== String(conv.assignedTo) && previousAssignee !== String(req.user._id)) {
      emitToUser(previousAssignee, 'chat:transferred-away', {
        conversationId: conv._id,
        to: conv.assignedToName,
        by: req.user.name,
      });
    }
    await respondConversation(res, conv);
  } catch (err) {
    res.status(500).json({ message: 'Error al asignar conversación', error: err.message });
  }
};

// =================== Asistente IA: sugerir respuesta ===================

exports.suggestReply = async (req, res) => {
  try {
    const { suggestReply } = require('../utils/aiAssistant');
    const result = await suggestReply({ clinicId: req.clinicId, conversationId: req.params.id });
    if (!result.ok) return res.status(400).json({ message: result.reason });
    res.json({ suggestion: result.suggestion });
  } catch (err) {
    res.status(500).json({ message: 'Error al sugerir respuesta', error: err.message });
  }
};

exports.summarizeConversation = async (req, res) => {
  try {
    const { summarizeConversation } = require('../utils/aiAssistant');
    const result = await summarizeConversation({ clinicId: req.clinicId, conversationId: req.params.id });
    if (!result.ok) return res.status(400).json({ message: result.reason });
    res.json({ summary: result.summary });
  } catch (err) {
    res.status(500).json({ message: 'Error al resumir', error: err.message });
  }
};

// =================== Notas internas + @menciones ===================

exports.addInternalNote = async (req, res) => {
  try {
    const conv = await Conversation.findOne({ _id: req.params.id, clinic: req.clinicId });
    if (!conv) return res.status(404).json({ message: 'Conversación no encontrada' });
    const body = String(req.body.body || '').trim();
    if (!body) return res.status(400).json({ message: 'La nota está vacía' });
    const mentions = Array.isArray(req.body.mentions)
      ? req.body.mentions.filter((id) => mongoose.isValidObjectId(id))
      : [];
    const note = { author: req.user._id, authorName: req.user.name, body, mentions, at: new Date() };
    conv.internalNotes = [...(conv.internalNotes || []), note];
    await conv.save();
    // Notifica a los mencionados.
    for (const uid of mentions) {
      if (String(uid) !== String(req.user._id)) {
        emitToUser(uid, 'chat:mention', {
          conversationId: conv._id,
          by: req.user.name,
          preview: body.slice(0, 120),
        });
      }
    }
    res.status(201).json(conv.internalNotes[conv.internalNotes.length - 1]);
  } catch (err) {
    res.status(500).json({ message: 'Error al agregar nota', error: err.message });
  }
};

exports.listInternalNotes = async (req, res) => {
  try {
    const conv = await Conversation.findOne({ _id: req.params.id, clinic: req.clinicId })
      .select('internalNotes')
      .populate('internalNotes.author', 'name');
    if (!conv) return res.status(404).json({ message: 'Conversación no encontrada' });
    res.json(conv.internalNotes || []);
  } catch (err) {
    res.status(500).json({ message: 'Error', error: err.message });
  }
};

// =================== Auto-asignación round-robin ===================

/**
 * Devuelve el agente call_center con MENOS conversaciones abiertas asignadas.
 * Empata por el que tiene la asignación más antigua (reparto equitativo).
 */
async function pickRoundRobinAgent(clinicId) {
  // Call center único: cualquier agente call_center (de cualquier sucursal) entra
  // al reparto; se balancea por conversaciones abiertas en la bandeja (sede).
  const agents = await User.find({
    active: true,
    'clinics.role': 'call_center',
  }).select('_id name callCenterSchedule');
  if (!agents.length) return null;

  // El reparto automático está ligado a los horarios configurados: un asesor con
  // horario activo solo participa mientras está en turno. Los asesores sin horario
  // configurado conservan el comportamiento histórico 24/7.
  const available = agents.filter((agent) => isWorkingAt(agent.callCenterSchedule, new Date()));
  if (!available.length) return null;

  const counts = await Conversation.aggregate([
    { $match: { clinic: new mongoose.Types.ObjectId(clinicId), status: 'open', assignedTo: { $ne: null } } },
    { $group: { _id: '$assignedTo', count: { $sum: 1 } } },
  ]);
  const byAgent = new Map(counts.map((c) => [String(c._id), c.count]));
  available.sort((a, b) => (byAgent.get(String(a._id)) || 0) - (byAgent.get(String(b._id)) || 0));
  return available[0];
}

exports.autoAssign = async (req, res) => {
  try {
    const conv = await Conversation.findOne({ _id: req.params.id, clinic: req.clinicId });
    if (!conv) return res.status(404).json({ message: 'Conversación no encontrada' });
    const agent = await pickRoundRobinAgent(req.clinicId);
    if (!agent) return res.status(400).json({ message: 'No hay agentes de call center disponibles' });
    conv.assignedTo = agent._id;
    conv.assignedToName = agent.name;
    conv.assignedAt = new Date();
    conv.workflowRestrictedTo = null;
    conv.workflowRestrictedAt = null;
    conv.workflowRestrictionActive = false;
    await conv.save();
    emitToUser(agent._id, 'chat:assigned', { conversationId: conv._id });
    emitChatAssignment({
      conversationId: conv._id, assignedTo: agent._id, assignedToName: agent.name, restrictedTo: null,
    });
    await respondConversation(res, conv);
  } catch (err) {
    res.status(500).json({ message: 'Error al auto-asignar', error: err.message });
  }
};

exports.toggleFeatured = async (req, res) => {
  try {
    const conv = await Conversation.findOne({ _id: req.params.id, clinic: req.clinicId });
    if (!conv) return res.status(404).json({ message: 'Conversación no encontrada' });
    if (!canMutateConversation(req, conv)) {
      return res.status(403).json({ message: 'No puedes destacar esta conversación' });
    }
    const next = req.body.isFeatured !== undefined ? !!req.body.isFeatured : !conv.isFeatured;
    conv.isFeatured = next;
    if (next) {
      conv.featuredBy = req.user._id;
      conv.featuredAt = new Date();
      conv.featuredNote = req.body.note || '';
    } else {
      conv.featuredBy = null;
      conv.featuredAt = null;
      conv.featuredNote = '';
    }
    await conv.save();
    await respondConversation(res, conv);
  } catch (err) {
    res.status(500).json({ message: 'Error al destacar', error: err.message });
  }
};

/**
 * POST /chats/:id/opportunity — endpoint LEGACY de "la oportunidad del chat".
 *
 * Escribe sobre la oportunidad PRINCIPAL del array (creándola si el chat no
 * tenía ninguna) y deriva de ahí el espejo. Antes tocaba solo `conv.opportunity`:
 * el cambio no llegaba ni al embudo ni a las condiciones de los flujos, y en
 * cuanto alguien editaba las oportunidades desde el modal, `syncPrimaryOpportunity`
 * lo sobrescribía desde el array y lo escrito aquí desaparecía.
 */
exports.setOpportunity = async (req, res) => {
  try {
    const conv = await Conversation.findOne({ _id: req.params.id, clinic: req.clinicId });
    if (!conv) return res.status(404).json({ message: 'Conversación no encontrada' });
    if (!canMutateConversation(req, conv)) {
      return res.status(403).json({ message: 'No puedes crear oportunidad en esta conversación' });
    }
    opportunities.ensureArray(conv);
    const nueva = !conv.opportunities.length;
    if (nueva) {
      conv.opportunities = [{ isOpportunity: true, stage: 'nuevo', createdAt: new Date() }];
    }
    const op = conv.opportunities[conv.opportunities.length - 1];
    const prevStage = op.isOpportunity ? op.stage : null;
    op.isOpportunity = true;
    if (req.body.stage) opportunities.setStage(op, req.body.stage);
    if (Array.isArray(req.body.interestedIn)) {
      op.interestedIn = req.body.interestedIn.map((s) => ({
        product: s.product || s._id,
        name: s.name,
      }));
    }
    if (req.body.expectedValue !== undefined) op.expectedValue = Number(req.body.expectedValue) || 0;
    if (req.body.notes !== undefined) op.notes = req.body.notes;
    if (req.body.appointment) op.appointment = req.body.appointment;
    if (req.body.lostReason !== undefined) op.lostReason = req.body.lostReason;
    if (!op.createdAt) op.createdAt = new Date();
    conv.markModified('opportunities');
    opportunities.syncPrimaryOpportunity(conv);
    await conv.save();
    if (nueva || (req.body.stage && req.body.stage !== prevStage)) {
      await opportunities.announceOpportunity(conv, {
        type: nueva ? 'created' : 'stage', prevStage, opportunity: op, actor: humanActor(req),
      });
    }
    if (req.body.stage && req.body.stage !== prevStage) notifyOpportunityStage(conv, req.body.stage);
    await respondConversation(res, conv);
  } catch (err) {
    res.status(500).json({ message: 'Error al actualizar oportunidad', error: err.message });
  }
};

exports.removeOpportunity = async (req, res) => {
  try {
    const conv = await Conversation.findOne({ _id: req.params.id, clinic: req.clinicId });
    if (!conv) return res.status(404).json({ message: 'Conversación no encontrada' });
    if (!canMutateConversation(req, conv)) {
      return res.status(403).json({ message: 'No puedes modificar esta conversación' });
    }
    // Se vacía el array TAMBIÉN: limpiar solo el espejo dejaba las oportunidades
    // vivas en el embudo y en las condiciones de los flujos ("la borré y sigue ahí").
    conv.opportunities = [];
    conv.markModified('opportunities');
    opportunities.syncPrimaryOpportunity(conv);
    await conv.save();
    await respondConversation(res, conv);
  } catch (err) {
    res.status(500).json({ message: 'Error al eliminar oportunidad', error: err.message });
  }
};

// =================== Múltiples oportunidades por chat ===================

// Para cada item interestedIn intentamos resolver el precio actual desde el inventario.
const enrichInterested = async (clinicId, items) => {
  if (!Array.isArray(items)) return [];
  const ids = items.map((i) => i.product).filter(Boolean);
  if (ids.length === 0) return items.map((i) => ({ product: i.product, name: i.name }));
  const products = await Product.find({ _id: { $in: ids }, clinic: require('../utils/catalogoEmpresa').filtroCatalogo(clinicId) }).select('name salePrice');
  const byId = new Map(products.map((p) => [String(p._id), p]));
  return items
    .filter((i) => i.product)
    .map((i) => {
      const p = byId.get(String(i.product));
      return { product: i.product, name: p?.name || i.name };
    });
};

const sumInterestedValue = async (clinicId, items) => {
  if (!Array.isArray(items)) return 0;
  const ids = items.map((i) => i.product).filter(Boolean);
  if (ids.length === 0) return 0;
  const products = await Product.find({ _id: { $in: ids }, clinic: require('../utils/catalogoEmpresa').filtroCatalogo(clinicId) }).select('salePrice');
  return products.reduce((s, p) => s + Number(p.salePrice || 0), 0);
};

/**
 * Valor esperado de una oportunidad según su modo:
 *  - 'manual' → el importe que escribió el usuario (no se recalcula nunca).
 *  - 'auto'   → suma de los servicios de interés (precio del inventario).
 */
const resolveOpportunityValue = async (clinicId, { valueMode, expectedValue, interestedIn }) => {
  if (valueMode === 'manual') return Math.max(0, Number(expectedValue) || 0);
  return sumInterestedValue(clinicId, interestedIn);
};

/**
 * Nombre por defecto de una oportunidad cuando el usuario no escribe ninguno:
 * "<servicios> — <contacto>" (p.ej. "Botox, Láser — Ana Vera"). Sin servicios,
 * "Oportunidad — <contacto>". Así el embudo no se llena de "Oportunidad #1".
 */
const defaultOpportunityName = (conv, opp = {}) => {
  const servicios = (opp.interestedIn || []).map((i) => i.name).filter(Boolean).join(', ');
  const contacto = `${conv?.patient?.firstName || ''} ${conv?.patient?.lastName || ''}`.trim()
    || conv?.contactName
    || conv?.phone
    || '';
  return [servicios || 'Oportunidad', contacto].filter(Boolean).join(' — ').slice(0, 120);
};

// El nombre por defecto usa el nombre del PACIENTE cuando el chat lo tiene
// vinculado (el documento llega sin poblar desde findOne).
const withPatientName = async (conv) => {
  if (conv.patient && !conv.patient.firstName) {
    await conv.populate('patient', 'firstName lastName');
  }
  return conv;
};

/**
 * Mantiene el espejo legacy `conv.opportunity` en sync con el array
 * `conv.opportunities`. El panel lateral, los listados y el embudo leen
 * `conv.opportunity`; sin esta sincronización las ediciones del array no se
 * reflejan en la UI ("se edita y no se guarda"). La oportunidad principal es la
 * más reciente (última del array). Regla ÚNICA en utils/opportunities.js.
 */
const syncPrimaryOpportunity = opportunities.syncPrimaryOpportunity;

/**
 * Emite el evento de dominio "la oportunidad entró a la etapa X" para disparar
 * los workflows con trigger 'opportunity_stage'. Se llama SOLO cuando la etapa
 * cambió de verdad (o al crear una oportunidad nueva), no en cada guardado, para
 * no reinscribir de más. No pasa por el paso move_stage (evita cascadas).
 */
const notifyOpportunityStage = (conv, stage) => {
  if (!conv || !stage) return;
  try {
    const { emitDomainEvent, DOMAIN_EVENTS } = require('../utils/events');
    emitDomainEvent(DOMAIN_EVENTS.OPPORTUNITY_STAGE_CHANGED, {
      clinicId: String(conv.clinic),
      conversationId: String(conv._id),
      patientId: conv.patient ? String(conv.patient) : null,
      phone: conv.phone || '',
      stage,
    });
  } catch {
    /* la emisión nunca debe romper el guardado de la oportunidad */
  }
};

// Quién hizo el cambio, para el chip del hilo (ver utils/opportunities.js).
const humanActor = (req) => ({ userId: req.user._id, name: req.user.name });

/**
 * Atribución de anuncio de la CONVERSACIÓN, recortada a lo que guarda una
 * oportunidad. La ingesta ya no crea la oportunidad "hueco" del anuncio, así que
 * el `adId` se copia en el momento del alta — a mano aquí, o desde el paso
 * `create_opportunity` de una automatización (ver utils/workflowEngine.js).
 */
const adAttributionOf = (attribution) => ({
  adId: attribution?.adId || '',
  campaign: attribution?.campaign || '',
  ctwaClid: attribution?.ctwaClid || '',
});

exports.addOpportunity = async (req, res) => {
  try {
    const conv = await Conversation.findOne({ _id: req.params.id, clinic: req.clinicId });
    if (!conv) return res.status(404).json({ message: 'Conversación no encontrada' });
    if (!canMutateConversation(req, conv)) {
      return res.status(403).json({ message: 'No autorizado' });
    }
    const interestedIn = await enrichInterested(req.clinicId, req.body.interestedIn || []);
    // Valor esperado: desde el inventario ('auto', por defecto) o el importe que
    // escribió el usuario ('manual', p.ej. un paquete o un presupuesto cerrado).
    const valueMode = req.body.valueMode === 'manual' ? 'manual' : 'auto';
    const expectedValue = await resolveOpportunityValue(req.clinicId, {
      valueMode,
      expectedValue: req.body.expectedValue,
      interestedIn,
    });
    const opp = {
      isOpportunity: true,
      stage: req.body.stage || 'nuevo',
      interestedIn,
      valueMode,
      expectedValue,
      notes: req.body.notes || '',
      tags: Array.isArray(req.body.tags) ? req.body.tags.filter(Boolean) : [],
      createdAt: new Date(),
    };
    opp.name = String(req.body.name || '').trim() || defaultOpportunityName(await withPatientName(conv), opp);
    // De qué ANUNCIO vino el chat. Se copia a la oportunidad al darla de alta
    // porque la ingesta ya no crea el "hueco" que antes la traía: sin esto, una
    // oportunidad creada a mano en un chat que llegó por un anuncio no contaría
    // como venida de anuncio en las analíticas.
    if (conv.attribution?.adId) opp.attribution = adAttributionOf(conv.attribution);
    conv.opportunities = [...(conv.opportunities || []), opp];
    // Mantener compat: opportunity principal = última creada.
    syncPrimaryOpportunity(conv);
    await conv.save();
    // Marca interna en el hilo (visible solo para el equipo, no se envía al contacto).
    await opportunities.announceOpportunity(conv, { type: 'created', opportunity: opp, actor: humanActor(req) });
    // Una oportunidad nueva entró a su etapa → dispara workflows 'opportunity_stage'.
    notifyOpportunityStage(conv, opp.stage);
    await respondConversation(res, conv, { status: 201 });
  } catch (err) {
    res.status(500).json({ message: 'Error al crear oportunidad', error: err.message });
  }
};

exports.updateOpportunityAt = async (req, res) => {
  try {
    const conv = await Conversation.findOne({ _id: req.params.id, clinic: req.clinicId });
    if (!conv) return res.status(404).json({ message: 'Conversación no encontrada' });
    if (!canMutateConversation(req, conv)) return res.status(403).json({ message: 'No autorizado' });
    const idx = Number(req.params.idx);
    if (!Array.isArray(conv.opportunities) || !conv.opportunities[idx]) {
      return res.status(404).json({ message: 'Oportunidad no encontrada' });
    }
    const current = conv.opportunities[idx];
    const prevStage = current.stage;
    if (Array.isArray(req.body.interestedIn)) {
      current.interestedIn = await enrichInterested(req.clinicId, req.body.interestedIn);
    }
    if (req.body.valueMode) current.valueMode = req.body.valueMode === 'manual' ? 'manual' : 'auto';
    // El valor se recalcula desde el inventario en modo 'auto'; en 'manual' manda
    // el importe escrito (y no se toca aunque cambien los servicios).
    if ((current.valueMode || 'auto') === 'manual') {
      if (req.body.expectedValue !== undefined) {
        current.expectedValue = Math.max(0, Number(req.body.expectedValue) || 0);
      }
    } else if (Array.isArray(req.body.interestedIn) || req.body.valueMode) {
      current.expectedValue = await sumInterestedValue(req.clinicId, current.interestedIn);
    }
    if (req.body.name !== undefined) {
      current.name = String(req.body.name).trim() || defaultOpportunityName(await withPatientName(conv), current);
    }
    if (req.body.stage) opportunities.setStage(current, req.body.stage);
    if (req.body.notes !== undefined) current.notes = req.body.notes;
    if (req.body.lostReason !== undefined) current.lostReason = req.body.lostReason;
    if (Array.isArray(req.body.tags)) current.tags = req.body.tags.filter(Boolean);
    conv.opportunities[idx] = current;
    conv.markModified('opportunities');
    syncPrimaryOpportunity(conv);
    await conv.save();
    // Solo si la etapa cambió de verdad → aviso en el hilo + workflows 'opportunity_stage'.
    // OJO: el modal guarda TODAS las oportunidades del chat en bucle (un PUT por
    // fila), así que sin comparar con la etapa anterior cada "Guardar" escupiría un
    // chip por oportunidad.
    if (req.body.stage && req.body.stage !== prevStage) {
      await opportunities.announceOpportunity(conv, {
        type: 'stage', prevStage, opportunity: current, actor: humanActor(req),
      });
      notifyOpportunityStage(conv, req.body.stage);
    }
    await respondConversation(res, conv);
  } catch (err) {
    res.status(500).json({ message: 'Error al actualizar oportunidad', error: err.message });
  }
};

exports.removeOpportunityAt = async (req, res) => {
  try {
    const conv = await Conversation.findOne({ _id: req.params.id, clinic: req.clinicId });
    if (!conv) return res.status(404).json({ message: 'Conversación no encontrada' });
    if (!canMutateConversation(req, conv)) return res.status(403).json({ message: 'No autorizado' });
    const idx = Number(req.params.idx);
    conv.opportunities = (conv.opportunities || []).filter((_, i) => i !== idx);
    syncPrimaryOpportunity(conv);
    await conv.save();
    await respondConversation(res, conv);
  } catch (err) {
    res.status(500).json({ message: 'Error', error: err.message });
  }
};

// =================== Bloquear contacto ===================

exports.toggleBlocked = async (req, res) => {
  try {
    const conv = await Conversation.findOne({ _id: req.params.id, clinic: req.clinicId });
    if (!conv) return res.status(404).json({ message: 'Conversación no encontrada' });
    if (!canMutateConversation(req, conv)) return res.status(403).json({ message: 'No autorizado' });
    const next = req.body.blocked !== undefined ? !!req.body.blocked : !conv.blocked;
    conv.blocked = next;
    conv.blockedAt = next ? new Date() : null;
    conv.blockedBy = next ? req.user._id : null;
    await conv.save();
    await respondConversation(res, conv);
  } catch (err) {
    res.status(500).json({ message: 'Error al bloquear', error: err.message });
  }
};

// =================== Saved Replies ===================

const SavedReply = require('../models/SavedReply');
const { moveToTrash } = require('../utils/trashBin');

// ─────────── Carpetas de mensajes guardados (anidadas, tipo Windows) ───────────
// Rutas con '/' ("CITA/Recordatorios"). El registro persiste una carpeta aunque
// esté vacía, para poder crear subcarpetas antes de meterles mensajes.
const savedReplyFolders = require('../utils/folderCrud').makeFolderCrud({
  FolderModel: require('../models/SavedReplyFolder'),
  ItemModel: SavedReply,
  folderField: 'folder',
});
exports.listSavedReplyFolders = savedReplyFolders.list;
exports.createSavedReplyFolder = savedReplyFolders.create;
exports.deleteSavedReplyFolder = savedReplyFolders.remove; // DELETE ...?path=...&mode=empty|move|purge
exports.renameSavedReplyFolder = savedReplyFolders.rename; // PUT ...{ path, name }

exports.listSavedReplies = async (req, res) => {
  try {
    // Más usados primero (el menú del chat muestra el top 4 por defecto).
    const list = await SavedReply.find({ clinic: req.clinicId }).sort({ usageCount: -1, shortcut: 1 });
    res.json(list);
  } catch (err) {
    res.status(500).json({ message: 'Error', error: err.message });
  }
};

/**
 * Marca un mensaje guardado como usado (ordena el menú por "más usados") y
 * devuelve el documento ACTUALIZADO.
 *
 * Devolverlo es lo que garantiza que el chat inserte la versión vigente: la
 * lista del chat se carga al abrir la página y se quedaba vieja, así que si un
 * agente le adjuntaba un video al mensaje guardado desde la otra pestaña, el
 * chat seguía insertando la copia SIN adjunto y el video no se enviaba (el
 * mensaje salía como texto pelado, sin ningún aviso).
 */
exports.markSavedReplyUsed = async (req, res) => {
  try {
    const updated = await SavedReply.findOneAndUpdate(
      { _id: req.params.id, clinic: req.clinicId },
      { $inc: { usageCount: 1 } },
      { new: true }
    );
    if (!updated) return res.status(404).json({ message: 'Mensaje guardado no encontrado' });
    res.json(updated);
  } catch (err) {
    res.status(500).json({ message: 'Error', error: err.message });
  }
};

// Normaliza el atajo: minúsculas, sin espacios ni caracteres raros. Si no se
// envía, se deriva del título/nombre (sin acentos) para que "/" siga funcionando.
function normalizeShortcut(shortcut, title) {
  const base = String(shortcut || title || '')
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, '_')
    .replace(/[^a-z0-9_-]/g, '');
  return base.slice(0, 40);
}

function normalizeAttachment(att) {
  if (!att || !att.url) return { url: '', type: '', name: '' };
  const type = ['image', 'video', 'document'].includes(att.type) ? att.type : 'document';
  return {
    url: String(att.url).trim(),
    type,
    name: String(att.name || '').trim().slice(0, 120),
  };
}

exports.createSavedReply = async (req, res) => {
  try {
    const { shortcut, title, body, shared, folder, attachment } = req.body;
    const cut = normalizeShortcut(shortcut, title);
    if (!cut || !body) return res.status(400).json({ message: 'Nombre/atajo y mensaje requeridos' });
    const reply = await SavedReply.create({
      clinic: req.clinicId,
      shortcut: cut,
      title: title || '',
      body,
      folder: String(folder || '').trim().slice(0, 60),
      attachment: normalizeAttachment(attachment),
      shared: shared !== false,
      createdBy: req.user._id,
    });
    res.status(201).json(reply);
  } catch (err) {
    res.status(500).json({ message: 'Error al crear mensaje guardado', error: err.message });
  }
};

exports.updateSavedReply = async (req, res) => {
  try {
    const patch = {};
    if (req.body.title !== undefined) patch.title = req.body.title;
    if (req.body.body !== undefined) patch.body = req.body.body;
    if (req.body.folder !== undefined) patch.folder = String(req.body.folder || '').trim().slice(0, 60);
    if (req.body.shared !== undefined) patch.shared = req.body.shared !== false;
    if (req.body.attachment !== undefined) patch.attachment = normalizeAttachment(req.body.attachment);
    if (req.body.shortcut !== undefined || req.body.title !== undefined) {
      const cut = normalizeShortcut(req.body.shortcut, req.body.title);
      if (cut) patch.shortcut = cut;
    }
    const r = await SavedReply.findOneAndUpdate(
      { _id: req.params.id, clinic: req.clinicId },
      patch,
      { new: true }
    );
    if (!r) return res.status(404).json({ message: 'No encontrado' });
    res.json(r);
  } catch (err) {
    res.status(500).json({ message: 'Error', error: err.message });
  }
};

/**
 * Sube un adjunto del chat (imagen, video o audio como data URL). Lo usan los
 * mensajes guardados, el editor de workflows y el compositor del chat (imágenes
 * pegadas del portapapeles y notas de voz). Se almacena en ChatGalleryImage
 * (mismo storage autoalojado que las cabeceras de plantilla) y devuelve la URL
 * pública /api/public/media/:id que entienden los gateways de WhatsApp (QR la
 * lee directo de Mongo; Cloud API la descarga).
 *
 * El audio se normaliza a ogg/opus: es el único formato que WhatsApp reproduce
 * como nota de voz y que Meta acepta (el navegador graba WebM, que no sirve).
 */
exports.uploadSavedReplyMedia = async (req, res) => {
  try {
    let { name } = req.body;
    let buffer;
    let mimeType;
    // Duración REAL del audio (solo cuando kind === 'audio'): la devuelve el
    // conversor leída del fichero convertido con ffmpeg.
    let audioDuration = null;
    // El chat y workflows mandan multipart. Se conserva el Buffer de multer:
    // antes se inflaba 33% al pasarlo a Base64 y luego se volvía a decodificar,
    // manteniendo varias copias de un video grande en la RAM del VPS.
    if (req.file) {
      buffer = req.file.buffer;
      mimeType = String(req.file.mimetype || 'application/octet-stream').split(';')[0].toLowerCase();
      name = name || req.file.originalname;
    } else {
      // Compatibilidad con clientes antiguos que todavía mandan JSON/data URL.
      const parsed = require('../utils/dataUrl').parseDataUrl(req.body.dataUrl);
      if (!parsed) return res.status(400).json({ message: 'Archivo inválido' });
      buffer = Buffer.from(parsed.b64, 'base64');
      mimeType = parsed.mimeType;
    }
    // Clasifica por el tipo MIME: imagen/video/audio se envían como tales; TODO lo
    // demás (PDF, Word, Excel, ZIP…) se manda como DOCUMENTO adjunto.
    const kind = mediaKindOf(mimeType);
    // Topes sobre los bytes reales, iguales para clientes nuevos y antiguos.
    //
    // Los bytes van AL DISCO (ver utils/chatMedia → mediaStore), no a Mongo, así
    // que el techo de BSON ya no manda. El techo de verdad es el de WhatsApp:
    // los DOCUMENTOS admiten hasta 100 MB (Cloud API y WhatsApp Web), y por eso
    // el tope del documento subió de ~10 MB a ~100 MB (sep-2026): los exámenes
    // escaneados y los PDFs de laboratorio no cabían en el tope viejo. El resto
    // de la cadena aguanta: express.json admite 150 MB de cuerpo y nginx 1 GB.
    //
    // El VIDEO se deja subir hasta ~100 MB aunque WhatsApp solo entregue videos
    // de hasta 16 MB: al subirlo el video se COMPRIME solo (utils/videoTranscode,
    // que lo deja en H.264 y ≤ 15 MB). Un tope de subida de 32 MB rechazaba de
    // entrada videos que comprimidos cabían de sobra; si el video es demasiado
    // largo y no baja de 15 MB ni comprimiéndolo, videoTranscode lo rechaza con
    // un mensaje claro — ese es el momento correcto, no al elegir el archivo.
    const MAX_BYTES = {
      video: 100 * 1024 * 1024,
      audio: 15 * 1024 * 1024,
      image: 6 * 1024 * 1024,
      document: 100 * 1024 * 1024,
    };
    const TOO_BIG = {
      video: 'Video demasiado grande (máx ~100MB)',
      audio: 'Audio demasiado grande (máx ~15MB)',
      image: 'Imagen demasiado grande (máx ~6MB)',
      document: 'El archivo supera los 100 MB que admite WhatsApp',
    };
    if (buffer.length > MAX_BYTES[kind]) {
      return res.status(400).json({ message: TOO_BIG[kind] });
    }
    if (kind === 'audio') {
      const conv = await require('../utils/audioTranscode').toWhatsappVoiceBuffer(buffer, mimeType);
      if (!conv.ok) return res.status(400).json({ message: conv.error });
      buffer = conv.buffer;
      mimeType = conv.mimeType;
      // La DURACIÓN REAL la lee el conversor del fichero (ffmpeg): es la que
      // muestra el teléfono para la nota de voz y la que la burbuja del CRM
      // debe usar, sin depender del estimo del navegador.
      audioDuration = conv.duration ?? null;
    } else if (kind === 'video') {
      // El video se normaliza AQUÍ, al subirlo una vez, y no en cada envío: un
      // MP4 con pista H.265/HEVC (lo que graba cualquier iPhone reciente) lo
      // acepta Meta al subirlo y lo rechaza DESPUÉS al entregarlo, con el error
      // 131053, así que el fallo aparecía en el chat sin que nadie pudiera
      // explicarlo. Ver utils/videoTranscode. Si ya es H.264+AAC no se toca.
      const conv = await require('../utils/videoTranscode').toWhatsappVideoBuffer(buffer, mimeType);
      if (!conv.ok) return res.status(400).json({ message: conv.error });
      buffer = conv.buffer;
      mimeType = conv.mimeType;
      if (conv.transcoded) {
        console.log('[video] adjunto convertido a H.264 al subirlo (%s)', conv.reason);
      }
    } else if (kind === 'image') {
      // Igual que el video: WhatsApp solo entrega JPEG/PNG ≤ 5 MB. Un WebP, GIF,
      // HEIC o un JPEG enorme lo acepta Meta al subirlo y lo tira al entregarlo
      // con 131053 (dic-2026, imagen del catálogo). Ver utils/imageTranscode.
      const conv = await require('../utils/imageTranscode').toWhatsappImageBuffer(buffer, mimeType);
      if (!conv.ok) return res.status(400).json({ message: conv.error });
      buffer = conv.buffer;
      mimeType = conv.mimeType;
      if (conv.transcoded) {
        console.log('[imagen] adjunto convertido al subirlo (%s)', conv.reason);
        if (name) name = String(name).replace(/\.[a-z0-9]{2,5}$/i, '') + (mimeType === 'image/png' ? '.png' : '.jpg');
      }
    }
    // Los bytes van al DISCO del servidor, no dentro de Mongo (ver utils/mediaStore).
    const stored = await chatMedia.storeBufferMedia({
      clinicId: req.clinicId,
      buffer,
      mimeType,
      name: name || `adjunto_${Date.now()}`,
      kind: 'attachment',
      createdBy: req.user._id,
      // Ya medida por el conversor: no se vuelve a medir (si faltó, la mide el almacén).
      ...(audioDuration != null ? { duration: audioDuration } : {}),
    });
    if (!stored) return res.status(400).json({ message: 'Archivo inválido' });
    res.status(201).json({ id: stored.id, url: publicMediaUrl(req, stored.id), type: kind, name: name || `adjunto_${Date.now()}`, duration: stored.duration ?? audioDuration });
  } catch (err) {
    res.status(500).json({ message: 'Error al subir adjunto', error: err.message });
  }
};

// Carga diferida para no mover el require existente de más abajo.
function ChatGalleryImageModel() {
  return require('../models/ChatGalleryImage');
}

// ============ Automatizaciones desde el chat (disparo manual) ============

/**
 * Lista las automatizaciones ACTIVAS con sus flujos (nodos disparadores) para
 * el menú del chat: si el disparo automático no salió (p.ej. la cita se agendó
 * antes de crear el workflow), el agente puede ejecutar el flujo a mano.
 */
exports.listWorkflowsForChat = async (req, res) => {
  try {
    const Workflow = require('../models/Workflow');
    // Más usadas primero (stats.enrolled): el menú muestra el top 4 por defecto.
    const list = await Workflow.find({ clinic: req.clinicId, active: true })
      .select('name folder nodes edges triggers trigger stats')
      .sort({ 'stats.enrolled': -1, name: 1 })
      .lean();
    const out = list
      .map((wf) => {
        const triggerNodes = (wf.nodes || []).filter((n) => n.type === 'trigger');
        const flows = triggerNodes.length
          ? triggerNodes
              .filter((tn) => (wf.edges || []).some((e) => e.source === tn.id)) // sin pasos = nada que ejecutar
              .map((tn) => ({
                startNodeId: tn.id,
                triggerTypes: ((tn.data?.triggers?.length ? tn.data.triggers : wf.triggers) || [])
                  .map((t) => t.type)
                  .filter(Boolean),
              }))
          : [{ startNodeId: null, triggerTypes: (wf.triggers || []).map((t) => t.type).filter(Boolean) }];
        return { _id: wf._id, name: wf.name, folder: wf.folder || 'General', used: wf.stats?.enrolled || 0, flows };
      })
      .filter((w) => w.flows.length > 0);
    res.json(out);
  } catch (err) {
    res.status(500).json({ message: 'Error al listar automatizaciones', error: err.message });
  }
};

/**
 * Ejecuta manualmente un flujo de una automatización para ESTE chat.
 * body: { workflowId, startNodeId? } (startNodeId identifica el flujo cuando el
 * diagrama tiene varios). Si el paciente tiene una PRÓXIMA cita, se pone en el
 * contexto para que las variables de cita y los "esperar hasta la cita"
 * funcionen igual que en el disparo automático.
 */
exports.runWorkflowManually = async (req, res) => {
  try {
    const conv = await Conversation.findOne({ _id: req.params.id, clinic: req.clinicId });
    if (!conv) return res.status(404).json({ message: 'Conversación no encontrada' });
    const Workflow = require('../models/Workflow');
    const WorkflowEnrollment = require('../models/WorkflowEnrollment');
    const workflowEngine = require('../utils/workflowEngine');
    const wf = await Workflow.findOne({ _id: req.body.workflowId, clinic: req.clinicId });
    if (!wf) return res.status(404).json({ message: 'Automatización no encontrada' });
    if (!wf.active) return res.status(400).json({ message: 'La automatización está pausada: actívala primero.' });

    // Flujo a ejecutar (nodo disparador). Workflows lineales no tienen nodos.
    let flow = { startNodeId: null, currentNodeId: null };
    if ((wf.nodes || []).length) {
      const tn = (wf.nodes || []).find(
        (n) => n.type === 'trigger' && (!req.body.startNodeId || n.id === req.body.startNodeId)
      );
      const startChild = tn ? workflowEngine.nextNodeId(wf, tn.id) : null;
      if (!startChild) return res.status(400).json({ message: 'El flujo indicado no tiene pasos.' });
      flow = { startNodeId: tn.id, currentNodeId: startChild };
    }

    // Evitar doble ejecución simultánea del mismo flujo en este chat.
    const live = await WorkflowEnrollment.findOne({
      workflow: wf._id,
      conversation: conv._id,
      startNodeId: flow.startNodeId,
      status: { $in: ['active', 'waiting'] },
    });
    if (live) {
      return res.status(409).json({ message: 'Este chat ya tiene esa automatización en ejecución o en espera.' });
    }

    const patient = conv.patient ? await Patient.findById(conv.patient) : null;
    let appt = null;
    if (patient) {
      const { startOfToday } = require('../utils/appointmentDate');
      appt = await Appointment.findOne({
        patient: patient._id,
        status: { $in: ['pendiente', 'confirmada'] },
        date: { $gte: startOfToday() },
      }).sort({ date: 1, startTime: 1 });
    }
    const { appointmentDateTime } = require('../utils/appointmentDate');
    const enrollment = await WorkflowEnrollment.create({
      clinic: req.clinicId,
      workflow: wf._id,
      patient: patient?._id || null,
      conversation: conv._id,
      stepIndex: 0,
      currentNodeId: flow.currentNodeId,
      startNodeId: flow.startNodeId,
      status: 'active',
      nextRunAt: new Date(),
      context: {
        phone: conv.phone,
        conversationId: String(conv._id),
        eventType: 'manual', // no bloquea el dedup por (cita, evento) de los disparos automáticos
        ...(appt
          ? {
              appointmentId: String(appt._id),
              appointmentDate: appointmentDateTime(appt.date, appt.startTime),
              eventClinicId: String(appt.clinic),
            }
          : {}),
      },
    });
    await Workflow.updateOne({ _id: wf._id }, { $inc: { 'stats.enrolled': 1 } });
    try {
      const patientName = patient
        ? `${patient.firstName || ''} ${patient.lastName || ''}`.trim()
        : conv.contactName || conv.phone;
      require('../models/WorkflowTriggerEvent')
        .create({
          clinic: req.clinicId,
          workflow: wf._id,
          patient: patient?._id || null,
          patientName,
          eventType: 'manual',
          decision: 'enrolled',
          detail: `Disparada manualmente por ${req.user?.name || 'un agente'} desde el chat.`,
        })
        .catch(() => {});
    } catch {
      /* noop */
    }
    await workflowEngine.executeEnrollment(enrollment).catch(() => {});
    // Devolver el primer fallo del log (si lo hubo) para que el agente vea al
    // instante por qué no salió (ventana 24h, QR desconectado, sin teléfono…).
    const fresh = await WorkflowEnrollment.findById(enrollment._id).lean();
    const failed = (fresh?.log || []).find((l) => l.ok === false);
    res.json({ ok: true, status: fresh?.status || 'active', warning: failed?.info || '' });
  } catch (err) {
    res.status(500).json({ message: 'Error al ejecutar la automatización', error: err.message });
  }
};

/**
 * GET /chats/:id/automations — automatizaciones que se han activado en ESTE chat.
 *
 * El panel del contacto las lista para dar seguimiento: qué flujo entró, en qué
 * estado quedó (ejecutando / en espera / terminado / cancelado) y qué hizo cada
 * paso (el `log` de la inscripción, incluidos los envíos que fallaron).
 *
 * Una inscripción NO siempre guarda `conversation`: los disparadores de dominio
 * (cita agendada, cumpleaños, importación…) inscriben al PACIENTE y solo dejan
 * el teléfono en el contexto. Por eso se busca por conversación, por paciente y
 * por teléfono (últimos 9 dígitos: el contexto puede traer '09…' y el chat
 * '5939…'), o el agente vería el panel vacío para el caso más común.
 */
exports.listChatAutomations = async (req, res) => {
  try {
    const conv = await Conversation.findOne({ _id: req.params.id, clinic: req.clinicId }).lean();
    if (!conv) return res.status(404).json({ message: 'Conversación no encontrada' });

    const WorkflowEnrollment = require('../models/WorkflowEnrollment');
    const Workflow = require('../models/Workflow');

    const or = [{ conversation: conv._id }, { 'context.conversationId': String(conv._id) }];
    if (conv.patient) or.push({ patient: conv.patient });
    const digits = normalizePhone(conv.phone);
    // Un chat de "número oculto" (@lid) tiene por teléfono los dígitos del LID:
    // no es un número real, así que no se busca por él (no identifica a nadie).
    if (digits && digits.length >= 9 && digits.length <= 13) {
      // El contexto guarda el teléfono TAL CUAL estaba en la ficha o en el Excel
      // ('0999111222', '+593 99 911 1222'…): se comparan los últimos 9 dígitos
      // tolerando separadores entre ellos.
      const tail = digits.slice(-9).split('').join('\\D*');
      or.push({ 'context.phone': new RegExp(`${tail}\\D*$`) });
    }

    const rows = await WorkflowEnrollment.find({ $or: or })
      .sort({ createdAt: -1 })
      .limit(30)
      .lean();
    if (!rows.length) return res.json([]);

    const wfs = await Workflow.find({ _id: { $in: rows.map((r) => r.workflow) } })
      .select('name folder nodes triggers')
      .lean();
    const byId = new Map(wfs.map((w) => [String(w._id), w]));

    const out = rows.map((e) => {
      const wf = byId.get(String(e.workflow));
      // Qué disparó el flujo: el evento guardado en el contexto y, si no, los
      // disparadores del nodo por el que arrancó esta inscripción.
      const triggerNode = wf && e.startNodeId ? (wf.nodes || []).find((n) => n.id === e.startNodeId) : null;
      const triggerTypes = (
        (triggerNode?.data?.triggers?.length ? triggerNode.data.triggers : wf?.triggers) || []
      )
        .map((t) => t.type)
        .filter(Boolean);
      const log = e.log || [];
      return {
        _id: e._id,
        workflowId: e.workflow,
        name: wf?.name || 'Automatización eliminada',
        folder: wf?.folder || '',
        deleted: !wf,
        status: e.status,
        startedAt: e.createdAt,
        updatedAt: e.updatedAt,
        nextRunAt: e.status === 'waiting' ? e.nextRunAt : null,
        waitingForReply: !!e.waitingForReply,
        eventType: e.context?.eventType || '',
        triggerTypes,
        lastError: e.lastError || '',
        okCount: log.filter((l) => l.ok !== false).length,
        failCount: log.filter((l) => l.ok === false).length,
        log: log.map((l) => ({ at: l.at, type: l.type, ok: l.ok !== false, info: l.info || '' })),
      };
    });
    res.json(out);
  } catch (err) {
    res.status(500).json({ message: 'Error al listar las automatizaciones del chat', error: err.message });
  }
};

/**
 * Envío de prueba de un fragmento (como el "fragmento de prueba" de Daplox):
 * manda el texto + adjunto al número indicado por el WhatsApp por defecto.
 * No requiere que el fragmento esté guardado: recibe el contenido directo.
 */
exports.testSavedReply = async (req, res) => {
  try {
    const { phone, body, attachment } = req.body;
    const digits = String(phone || '').replace(/[^\d]/g, '');
    if (!digits || digits.length < 8) return res.status(400).json({ message: 'Número de teléfono inválido' });
    const att = normalizeAttachment(attachment);
    if (!String(body || '').trim() && !att.url) {
      return res.status(400).json({ message: 'El fragmento está vacío' });
    }
    const result = await messaging.send({
      clinicId: req.clinicId,
      channel: 'whatsapp',
      to: digits,
      body: String(body || ''),
      mediaUrl: att.url || null,
      mediaType: att.type || null,
      ignoreOptOut: true, // es una prueba a un número propio
      sentBy: req.user._id,
      sentByName: req.user.name,
    });
    if (result.skipped) {
      const reasons = {
        out_of_window: 'La ventana de 24h con ese número está cerrada (Cloud API). Escríbete primero desde ese número o usa un número QR.',
        provider_unavailable: 'No hay ningún número de WhatsApp configurado.',
        invalid_recipient: 'Número inválido.',
        blocked: 'Ese contacto está bloqueado.',
      };
      return res.status(409).json({ message: reasons[result.reason] || 'No se pudo enviar la prueba.', code: result.reason });
    }
    if (result.deliveryStatus === 'failed') {
      return res.status(502).json({ message: result.errorMessage || 'El proveedor rechazó el envío' });
    }
    res.json({ ok: true, deliveryStatus: result.deliveryStatus });
  } catch (err) {
    res.status(500).json({ message: 'Error al enviar prueba', error: err.message });
  }
};

exports.deleteSavedReply = async (req, res) => {
  try {
    const r = await SavedReply.findOne({ _id: req.params.id, clinic: req.clinicId });
    if (!r) return res.status(404).json({ message: 'No encontrado' });
    await moveToTrash({ entityType: 'SavedReply', doc: r, clinic: req.clinicId, user: req.user });
    await r.deleteOne();
    res.json({ message: 'Movido a la papelera de reciclaje' });
  } catch (err) {
    res.status(500).json({ message: 'Error', error: err.message });
  }
};

// =================== Auto Messages ===================

const AutoMessage = require('../models/AutoMessage');
const MessageFlow = require('../models/MessageFlow');
const FlowRun = require('../models/FlowRun');

/**
 * Evalúa las reglas de mensajes automáticos activas para una conversación recién
 * tocada por un mensaje entrante. Envía como mensaje saliente automatizado los
 * que coincidan, respetando trigger / audiencia / días / horario.
 *
 * - isNewConversation: true cuando la conversación se acaba de crear.
 * - now: Date opcional para tests; por defecto Date.now().
 */
// ¿El texto entrante coincide con las palabras clave de la regla?
function keywordMatches(rule, text) {
  const kws = (rule.keywords || []).map((k) => String(k || '').trim().toLowerCase()).filter(Boolean);
  if (kws.length === 0) return false;
  const t = String(text || '').trim().toLowerCase();
  if (!t) return false;
  return kws.some((kw) => {
    if (rule.matchType === 'exact') return t === kw;
    if (rule.matchType === 'starts') return t.startsWith(kw);
    return t.includes(kw); // contains (default)
  });
}

async function fireAutoMessages({ conv, clinicId, isNewConversation, incomingText = '', now = new Date() }) {
  try {
    const rules = await AutoMessage.find({ clinic: clinicId, active: true }).sort({ order: 1, createdAt: 1 });
    if (rules.length === 0) return;

    const dayOfWeek = now.getDay(); // 0=dom..6=sáb
    const hh = String(now.getHours()).padStart(2, '0');
    const mm = String(now.getMinutes()).padStart(2, '0');
    const hhmm = `${hh}:${mm}`;

    const audienceMatches = (rule) => {
      if (rule.audience === 'new') return !conv.patient;
      if (rule.audience === 'existing') return !!conv.patient;
      return true;
    };

    let createdOpportunity = false;
    let keywordFired = false;
    const avisos = []; // chips de oportunidad pendientes: se escriben tras el save

    for (const rule of rules) {
      if (!audienceMatches(rule)) continue;
      if (Array.isArray(rule.days) && rule.days.length && !rule.days.includes(dayOfWeek)) continue;

      let shouldFire = false;
      const inHours = (!rule.hourFrom || hhmm >= rule.hourFrom) && (!rule.hourTo || hhmm <= rule.hourTo);

      if (rule.trigger === 'welcome' && isNewConversation && inHours) {
        shouldFire = true;
      } else if (rule.trigger === 'keyword') {
        // Solo la primera regla de palabra clave que coincida (comportamiento de flujo).
        if (!keywordFired && keywordMatches(rule, incomingText)) {
          shouldFire = true;
          keywordFired = true;
        }
      } else if (rule.trigger === 'incoming' && inHours) {
        shouldFire = true;
      } else if (rule.trigger === 'out_of_hours' && !inHours) {
        // Fuera del horario laboral — útil para "estamos cerrados, te respondemos mañana"
        shouldFire = true;
      }
      // 'scheduled' lo dispara un cron, no este flujo de entrada.

      if (!shouldFire) continue;
      // eslint-disable-next-line no-await-in-loop
      await messaging.send({
        clinicId,
        channel: conv.channel || 'whatsapp',
        conversation: conv,
        to: conv.phone,
        patient: conv.patient,
        body: rule.body,
        isAutoReply: true,
      });

      // Acción: crear oportunidad automáticamente (una sola vez por mensaje
      // entrante) y SOLO si el chat no tiene ya alguna. La guardia miraba el
      // espejo legacy, así que en un chat con oportunidades solo en el array
      // creaba otra en cada mensaje entrante.
      if (rule.createOpportunity && !createdOpportunity && !opportunities.opportunitiesOf(conv).length) {
        avisos.push({
          resultado: opportunities.applyStage(conv, rule.opportunityStage || 'nuevo', {
            notes: `Creada automáticamente por flujo "${rule.name}"`,
          }),
          actor: opportunities.systemActor(`respuesta automática "${rule.name}"`),
        });
        createdOpportunity = true;
      }
    }
    await conv.save();
    // El chip va DESPUÉS del guardado (ver announceOpportunity).
    for (const a of avisos) await opportunities.announceStageResult(conv, a.resultado, a.actor);
  } catch (err) {
    console.error('[fireAutoMessages]', err);
  }
}

// ============================================================================
// MOTOR DE FLUJOS (estilo Daplox): disparador + secuencia de pasos
// (mensaje / espera / crear oportunidad). Las esperas se reanudan con un job.
// ============================================================================
function flowKeywordMatches(trigger, text) {
  const kws = (trigger.keywords || []).map((k) => String(k || '').trim().toLowerCase()).filter(Boolean);
  if (!kws.length) return false;
  const t = String(text || '').trim().toLowerCase();
  if (!t) return false;
  return kws.some((kw) => {
    if (trigger.matchType === 'exact') return t === kw;
    if (trigger.matchType === 'starts') return t.startsWith(kw);
    return t.includes(kw);
  });
}

function flowAudienceOk(trigger, conv) {
  if (trigger.audience === 'new') return !conv.patient;
  if (trigger.audience === 'existing') return !!conv.patient;
  return true;
}

async function sendFlowMessage(conv, clinicId, body) {
  return messaging.send({
    clinicId,
    channel: conv.channel || 'whatsapp',
    conversation: conv,
    to: conv.phone,
    patient: conv.patient,
    body,
    isAutoReply: true,
  });
}

/**
 * Paso "oportunidad" de un MessageFlow: mueve la oportunidad del chat a la etapa
 * del paso, o la crea si no hay ninguna. Antes AÑADÍA una oportunidad nueva al
 * array en cada ejecución (un chat que pasara tres veces por el flujo acababa con
 * tres oportunidades duplicadas) y no tocaba el espejo, así que el embudo seguía
 * mostrando la etapa anterior.
 */
async function applyFlowOpportunity(conv, stage, flowName = '') {
  const r = opportunities.applyStage(conv, stage || 'nuevo', { notes: 'Creada automáticamente por flujo' });
  await conv.save();
  emitToCallCenter('chat:opportunity', { conversationId: conv._id });
  await opportunities.announceStageResult(conv, r, opportunities.systemActor(flowName ? `flujo "${flowName}"` : 'flujo'));
}

/**
 * Ejecuta los pasos de un FlowRun desde su stepIndex hasta encontrar una espera
 * pendiente (la agenda) o terminar el flujo.
 */
async function executeFlowRun(run) {
  const flow = await MessageFlow.findById(run.flow);
  if (!flow || !flow.active) { run.status = 'cancelled'; await run.save(); return; }
  const conv = await Conversation.findById(run.conversation);
  if (!conv || conv.blocked) { run.status = 'cancelled'; await run.save(); return; }

  for (let i = run.stepIndex; i < flow.steps.length; i++) {
    const step = flow.steps[i];
    if (step.type === 'wait') {
      const mins = Number(step.waitMinutes || 0);
      if (mins > 0) {
        run.stepIndex = i + 1;
        run.nextRunAt = new Date(Date.now() + mins * 60000);
        run.status = 'pending';
        await run.save();
        return;
      }
      continue; // espera 0 → seguir
    }
    if (step.type === 'message') {
      // eslint-disable-next-line no-await-in-loop
      await sendFlowMessage(conv, run.clinic, step.body || '');
    } else if (step.type === 'opportunity') {
      // eslint-disable-next-line no-await-in-loop
      await applyFlowOpportunity(conv, step.opportunityStage, flow.name || '');
    }
  }
  run.stepIndex = flow.steps.length;
  run.status = 'done';
  await run.save();
}

/**
 * Dispara los flujos activos que coinciden con un mensaje entrante / nueva conversación.
 */
function flowInSchedule(flow, now = new Date()) {
  const day = now.getDay();
  if (Array.isArray(flow.days) && flow.days.length && !flow.days.includes(day)) return false;
  const hhmm = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;
  if (flow.hourFrom && hhmm < flow.hourFrom) return false;
  if (flow.hourTo && hhmm > flow.hourTo) return false;
  return true;
}

// Un disparador coincide con el evento entrante.
function triggerMatches(tr, { conv, incomingText, isNewConversation }) {
  if (!flowAudienceOk(tr, conv)) return false;
  if (tr.type === 'welcome') return !!isNewConversation;
  if (tr.type === 'incoming') return true;
  if (tr.type === 'keyword') return flowKeywordMatches(tr, incomingText);
  return false;
}

async function triggerFlows({ conv, clinicId, incomingText = '', isNewConversation }) {
  try {
    const flows = await MessageFlow.find({ clinic: clinicId, active: true }).sort({ updatedAt: -1 });
    if (!flows.length) return;
    const now = new Date();
    for (const flow of flows) {
      if (!flowInSchedule(flow, now)) continue;
      const triggers = (flow.triggers && flow.triggers.length) ? flow.triggers : [flow.trigger || {}];
      const matched = triggers.some((tr) => triggerMatches(tr, { conv, incomingText, isNewConversation }));
      if (!matched) continue;
      // No relanzar un flujo que ya está en curso para esta conversación.
      // eslint-disable-next-line no-await-in-loop
      const existing = await FlowRun.findOne({ flow: flow._id, conversation: conv._id, status: 'pending' });
      if (existing) continue;
      // eslint-disable-next-line no-await-in-loop
      const run = await FlowRun.create({
        clinic: clinicId,
        flow: flow._id,
        conversation: conv._id,
        stepIndex: 0,
        status: 'pending',
        nextRunAt: new Date(),
      });
      // eslint-disable-next-line no-await-in-loop
      await executeFlowRun(run);
    }
  } catch (e) {
    console.error('[triggerFlows]', e);
  }
}

/**
 * Job: reanuda los flujos cuyas esperas ya vencieron.
 */
async function processDueFlowRuns() {
  try {
    const due = await FlowRun.find({ status: 'pending', nextRunAt: { $lte: new Date() } })
      .sort({ nextRunAt: 1 })
      .limit(100);
    for (const run of due) {
      // eslint-disable-next-line no-await-in-loop
      await executeFlowRun(run);
    }
  } catch (e) {
    console.error('[processDueFlowRuns]', e);
  }
}

exports.triggerFlows = triggerFlows;
exports.processDueFlowRuns = processDueFlowRuns;

exports.listAutoMessages = async (req, res) => {
  try {
    const list = await AutoMessage.find({ clinic: req.clinicId }).sort({ name: 1 });
    res.json(list);
  } catch (err) {
    res.status(500).json({ message: 'Error', error: err.message });
  }
};

exports.createAutoMessage = async (req, res) => {
  try {
    const am = await AutoMessage.create({
      ...req.body,
      clinic: req.clinicId,
      createdBy: req.user._id,
    });
    res.status(201).json(am);
  } catch (err) {
    res.status(500).json({ message: 'Error al crear', error: err.message });
  }
};

exports.updateAutoMessage = async (req, res) => {
  try {
    const am = await AutoMessage.findOneAndUpdate(
      { _id: req.params.id, clinic: req.clinicId },
      req.body,
      { new: true }
    );
    if (!am) return res.status(404).json({ message: 'No encontrado' });
    res.json(am);
  } catch (err) {
    res.status(500).json({ message: 'Error', error: err.message });
  }
};

exports.deleteAutoMessage = async (req, res) => {
  try {
    const am = await AutoMessage.findOneAndDelete({ _id: req.params.id, clinic: req.clinicId });
    if (!am) return res.status(404).json({ message: 'No encontrado' });
    res.json({ message: 'Eliminado' });
  } catch (err) {
    res.status(500).json({ message: 'Error', error: err.message });
  }
};

// =================== Galería de imágenes ===================

const ChatGalleryImage = require('../models/ChatGalleryImage');

/**
 * URL pública (sin auth) que sirve los BYTES de una imagen de la galería por id
 * (mediaController.serve decodifica el data URL). La usa el <img> de la galería
 * para mostrar la MINIATURA REAL en vez de un icono genérico (el listado no trae
 * el dataUrl, que es pesado), y también Meta para las cabeceras de plantilla.
 */
function publicMediaUrl(req, id) {
  let base = process.env.PUBLIC_API_URL || `${req.protocol}://${req.get('host')}/api`;
  base = base.replace(/\/+$/, '').replace(/\/api$/, '');
  return `${base}/api/public/media/${id}`;
}

exports.listGallery = async (req, res) => {
  try {
    // No se trae el dataUrl (pesa MBs): el <img> carga la miniatura por `url`.
    // Se excluye lo que MANDA el contacto ('inbound'): comparte colección para no
    // duplicar el almacén, pero la galería es lo que el equipo elige para enviar.
    // Tampoco los medios del planificador de redes ('social').
    const list = await ChatGalleryImage.find({ clinic: req.clinicId, kind: { $nin: ['inbound', 'social'] } })
      .select('name mimeType size createdAt')
      .sort({ createdAt: -1 })
      .lean();
    res.json(list.map((g) => ({ ...g, url: publicMediaUrl(req, g._id) })));
  } catch (err) {
    res.status(500).json({ message: 'Error', error: err.message });
  }
};

exports.uploadGallery = async (req, res) => {
  try {
    let { name, dataUrl } = req.body;
    // Multipart: mismos motivos que uploadSavedReplyMedia (sin base64 gigante).
    if (!dataUrl && req.file) {
      const parts = dataUrlDeMultipart(req.file);
      dataUrl = parts.dataUrl;
      name = name || parts.name;
    }
    // Parseo tolerante (el tipo puede traer parámetros) y cabecera normalizada al
    // guardar, para que el adjunto siempre se pueda servir por su URL pública.
    const parsed = require('../utils/dataUrl').parseDataUrl(dataUrl);
    if (!parsed || !/^image\/(png|jpe?g|webp|gif)$/.test(parsed.mimeType)) {
      return res.status(400).json({ message: 'Imagen inválida' });
    }
    if (dataUrl.length > 8_000_000) {
      return res.status(400).json({ message: 'Imagen demasiado grande (máx ~6MB)' });
    }
    // Los bytes van al DISCO del servidor, no dentro de Mongo (ver utils/mediaStore).
    const stored = await chatMedia.storeInlineMedia({
      clinicId: req.clinicId,
      dataUrl: `data:${parsed.mimeType};base64,${parsed.b64}`,
      name: name || `imagen_${Date.now()}`,
      kind: 'gallery',
      createdBy: req.user._id,
    });
    if (!stored) return res.status(400).json({ message: 'Imagen inválida' });
    const img = await ChatGalleryImage.findById(stored.id).select('name mimeType size').lean();
    res.status(201).json({ _id: stored.id, name: img.name, mimeType: img.mimeType, size: img.size, url: publicMediaUrl(req, stored.id) });
  } catch (err) {
    res.status(500).json({ message: 'Error al subir', error: err.message });
  }
};

exports.deleteGalleryItem = async (req, res) => {
  try {
    const r = await ChatGalleryImage.findOneAndDelete({ _id: req.params.id, clinic: req.clinicId });
    if (!r) return res.status(404).json({ message: 'No encontrado' });
    // Borrar el registro sin borrar el archivo dejaría el disco creciendo con
    // basura invisible. Se hace después de quitarlo de Mongo: si el borrado del
    // archivo falla, lo peor es un huérfano, nunca un adjunto roto en un chat.
    if (r.storageKey) await require('../utils/mediaStore').remove(r.storageKey);
    res.json({ message: 'Eliminado' });
  } catch (err) {
    res.status(500).json({ message: 'Error', error: err.message });
  }
};

exports.sendGalleryImage = async (req, res) => {
  try {
    const conv = await Conversation.findOne({ _id: req.params.id, clinic: req.clinicId });
    if (!conv) return res.status(404).json({ message: 'Conversación no encontrada' });
    if (!canReplyConversation(req, conv)) {
      return res.status(403).json({ message: 'No puedes enviar mensajes en esta conversación' });
    }
    if (conv.blocked) return res.status(403).json({ message: 'Este contacto está bloqueado.' });
    const img = await ChatGalleryImage.findOne({ _id: req.body.imageId, clinic: req.clinicId }).select('_id name mimeType');
    if (!img) return res.status(404).json({ message: 'Imagen no encontrada' });

    // La media se envía DE VERDAD por el proveedor (Cloud la sube a Meta por id,
    // QR por bytes) usando su URL pública. BUG anterior: esta ruta SOLO creaba el
    // mensaje en la BD (deliveryStatus por defecto 'sent') y NUNCA contactaba a
    // WhatsApp — la imagen se veía "enviada" pero jamás le llegaba al contacto.
    const mime = String(img.mimeType || '');
    const kind = mediaKindOf(mime);
    const result = await messaging.send({
      clinicId: req.clinicId,
      channel: conv.channel || 'whatsapp',
      conversation: conv,
      to: conv.phone,
      patient: conv.patient,
      body: (req.body.caption || '').toString().trim(),
      mediaUrl: publicMediaUrl(req, img._id),
      mediaType: kind,
      mediaName: img.name,
      manualReply: true,
      sentBy: req.user._id,
      sentByName: req.user.name,
      clientId: String(req.body.clientId || '').slice(0, 60),
      // Igual que el envío del compositor: se acepta y se entrega por detrás. Un
      // video de la galería tardaba más de un minuto en subir por QR con la
      // petición HTTP colgada; el estado real llega por `chat:message:status` y
      // la burbuja se marca en rojo sola si el proveedor lo rechaza.
      background: true,
    });

    if (result.skipped) {
      return res.status(409).json({
        message: skipMessage(result.reason, conv.channel || 'whatsapp'),
        code: result.reason,
      });
    }
    if (!conv.assignedTo) {
      conv.assignedTo = req.user._id;
      conv.assignedToName = req.user.name;
      conv.assignedAt = new Date();
      await conv.save();
      emitChatAssignment({
        conversationId: conv._id, assignedTo: req.user._id, assignedToName: req.user.name,
      });
    }
    res.status(201).json(result.message);
  } catch (err) {
    res.status(500).json({ message: 'Error al enviar imagen', error: err.message });
  }
};

// =================== Vista global de oportunidades ===================

exports.listAllOpportunities = async (req, res) => {
  try {
    const { from, to, patient, service } = req.query;
    const query = buildVisibilityFilter(req);
    const orFilters = [
      { 'opportunity.isOpportunity': true },
      { 'opportunities.0': { $exists: true } },
    ];
    query.$and = [...(query.$and || []), { $or: orFilters }];
    const list = await Conversation.find(query)
      .populate('patient', 'firstName lastName cedula phone whatsapp email marketing')
      .sort({ lastMessageAt: -1 })
      .limit(500);

    // "Paciente" busca por nombre O por teléfono (así lo anuncia el campo). El
    // teléfono, en cualquier formato: 0988535561 encuentra el 593988535561.
    const patientQ = String(patient || '').trim().toLowerCase();
    const patientPhone = patientQ ? phoneSearchRegex(patientQ) : null;

    // Aplanar para devolver una oportunidad por fila. OJO: `opportunity` es el
    // ESPEJO de la última del array — si hay array, usar SOLO el array (antes se
    // sumaban ambos y la oportunidad principal salía duplicada en el embudo).
    const rows = [];
    for (const c of list) {
      const opps = [];
      const fromArray = Array.isArray(c.opportunities) && c.opportunities.length;
      if (fromArray) opps.push(...c.opportunities);
      else if (c.opportunity?.isOpportunity) opps.push(c.opportunity);
      for (const [oppIdx, op] of opps.entries()) {
        const created = op.createdAt ? new Date(op.createdAt) : null;
        if (from && created && created < new Date(from)) continue;
        if (to && created && created > new Date(`${to}T23:59:59`)) continue;
        if (
          service &&
          !(op.interestedIn || []).some((i) => String(i.product) === String(service))
        ) continue;
        const fullName = `${c.patient?.firstName || ''} ${c.patient?.lastName || ''} ${c.contactName || ''}`.toLowerCase();
        if (patientQ) {
          const byName = fullName.includes(patientQ);
          const byPhone = !!patientPhone
            && [c.phone, c.patient?.phone, c.patient?.whatsapp].some((p) => p && patientPhone.test(String(p)));
          if (!byName && !byPhone) continue;
        }
        rows.push({
          conversationId: c._id,
          // Posición dentro de `opportunities[]` (la que usan PUT/DELETE
          // /chats/:id/opportunities/:idx). -1 = viene del espejo legacy.
          index: fromArray ? oppIdx : -1,
          phone: c.phone,
          contactName: c.contactName,
          email: c.patient?.email || '',
          patient: c.patient,
          name: op.name || '',
          stage: op.stage,
          notes: op.notes,
          tags: op.tags || [],
          valueMode: op.valueMode || 'auto',
          expectedValue: op.expectedValue,
          interestedIn: op.interestedIn,
          createdAt: op.createdAt,
          // Anuncio del que nació la oportunidad (una por anuncio).
          adId: op.attribution?.adId || '',
          adCampaign: op.attribution?.campaign || '',
        });
      }
    }
    res.json(rows);
  } catch (err) {
    res.status(500).json({ message: 'Error', error: err.message });
  }
};

/**
 * GET /chats/opportunities/catalog — QUÉ NOMBRES Y QUÉ ETIQUETAS YA EXISTEN.
 *
 * El modal de oportunidades pedía las dos cosas a ciegas: un campo de texto en
 * blanco. Escrito a mano, "Prostata 1", "prostata 1" y "Próstata 1" son tres
 * filas distintas en el embudo y en la gráfica "Qué oportunidades son", así que
 * las métricas se rompían por una tilde. Ofreciendo lo que ya existe, quien
 * atiende ELIGE lo de siempre y solo escribe cuando de verdad es algo nuevo.
 *
 * Ordenado por USO, no alfabéticamente: lo que más se usa es lo que casi siempre
 * se busca, y así el nombre canónico sale el primero de la lista.
 */
exports.opportunityCatalog = async (req, res) => {
  try {
    const clinicOid = new mongoose.Types.ObjectId(req.clinicId);
    const [agg] = await Conversation.aggregate([
      { $match: { clinic: clinicOid, ...opportunities.hasOpportunityFilter() } },
      { $addFields: { _opps: opportunities.AGG_FLATTEN } },
      { $unwind: '$_opps' },
      {
        $facet: {
          nombres: [
            { $addFields: { _n: { $trim: { input: { $ifNull: ['$_opps.name', ''] } } } } },
            { $match: { _n: { $ne: '' } } },
            { $group: { _id: '$_n', count: { $sum: 1 } } },
            { $sort: { count: -1, _id: 1 } },
            { $limit: 300 },
          ],
          etiquetas: [
            { $unwind: '$_opps.tags' },
            { $addFields: { _t: { $trim: { input: { $ifNull: ['$_opps.tags', ''] } } } } },
            { $match: { _t: { $ne: '' } } },
            { $group: { _id: '$_t', count: { $sum: 1 } } },
            { $sort: { count: -1, _id: 1 } },
            { $limit: 300 },
          ],
        },
      },
    ]);
    // Etiquetas del CHAT: son otro vocabulario (el chat no es la oportunidad),
    // por eso van en su propia lista y no mezcladas con las de arriba.
    const chatTags = await Conversation.distinct('tags', { clinic: clinicOid });
    res.json({
      names: (agg?.nombres || []).map((r) => ({ name: r._id, count: r.count })),
      tags: (agg?.etiquetas || []).map((r) => ({ name: r._id, count: r.count })),
      chatTags: [...new Set(chatTags.map((t) => String(t || '').trim()).filter(Boolean))]
        .sort((a, b) => a.localeCompare(b, 'es')),
    });
  } catch (err) {
    res.status(500).json({ message: 'Error al listar el catálogo', error: err.message, names: [], tags: [], chatTags: [] });
  }
};

// =================== Analíticas del embudo ===================

const TZ_EC = 'America/Guayaquil';

/** Clave de día LOCAL (Ecuador) para las series temporales. */
const dayKey = (field) => ({ $dateToString: { format: '%Y-%m-%d', date: field, timezone: TZ_EC } });

/**
 * Cuántos de los mensajes del día cayeron FUERA de las franjas del asesor.
 *
 * `tramos` son cubos de 15 minutos [{ minuto, messages }] y `shift.intervals`
 * las franjas configuradas. Un tramo cuenta como dentro si su inicio cae en
 * alguna franja; con franjas en horas y cuartos (que es como se configuran) el
 * reparto es exacto.
 *
 * En un turno nocturno la franja cruza la medianoche y el minuto del día vuelve
 * a cero: por eso se compara también sumándole un día.
 */
function mensajesFueraDeFranja(tramos, shift) {
  if (!Array.isArray(tramos) || !tramos.length || !shift?.intervals?.length) return 0;
  const franjas = shift.intervals.map((i) => {
    const desde = clockMinutes(i.start);
    const hasta = clockMinutes(i.end);
    return { desde, hasta: hasta <= desde ? hasta + 1440 : hasta };
  });
  const dentro = (minuto) =>
    franjas.some((f) => (minuto >= f.desde && minuto < f.hasta) || (minuto + 1440 >= f.desde && minuto + 1440 < f.hasta));
  return tramos.reduce((total, t) => (dentro(t.minuto) ? total : total + t.messages), 0);
}

/**
 * CÓMO SE LLAMA UNA OPORTUNIDAD EN LOS INFORMES: por SU nombre y nada más.
 *
 * Ojo con `attribution.campaign`: NO es el nombre de una campaña publicitaria, es
 * el TITULAR del anuncio tal cual lo manda Meta (`referral.headline`) — cosas como
 * "Revisa Tu Próstata A Tiempo". Usarlo para rellenar el nombre de las que no lo
 * tienen mezclaba dos cosas distintas y el informe enseñaba "oportunidades" que
 * nadie había creado. Las que vienen de un anuncio se cuentan en su propia
 * gráfica, "Chats por anuncio"; aquí, sin nombre es "Sin nombre".
 */
const OPP_LABEL = {
  $let: {
    vars: { n: { $trim: { input: { $ifNull: ['$_opps.name', ''] } } } },
    in: { $cond: [{ $gt: [{ $strLenCP: '$$n' }, 0] }, '$$n', 'Sin nombre'] },
  },
};

/** Contador de una etapa dentro de un $group. */
const cuentaEtapa = (stage) => ({ $sum: { $cond: [{ $eq: ['$_stage', stage] }, 1, 0] } });

/** Días 'YYYY-MM-DD' entre dos fechas, ambas incluidas (para rellenar los huecos). */
function daysBetween(from, to) {
  const out = [];
  const a = new Date(`${from}T00:00:00Z`);
  const b = new Date(`${to}T00:00:00Z`);
  if (Number.isNaN(a.getTime()) || Number.isNaN(b.getTime()) || b < a) return out;
  for (let t = a.getTime(); t <= b.getTime() && out.length < 400; t += 86400000) {
    out.push(new Date(t).toISOString().slice(0, 10));
  }
  return out;
}

/**
 * GET /chats/opportunities/analytics — TODO lo que pinta la página de Analíticas.
 *
 * Se cuenta AQUÍ, en la base, y no en el navegador. La página anterior se armaba
 * con `GET /chats` (tope de 300 conversaciones) y `GET /chats/opportunities/all`
 * (tope de 500), así que los indicadores no eran del rango: eran "lo que cupo en
 * la última página". De ahí el «Chats: 300» clavado y un total de oportunidades
 * que no cuadraba con la página de Oportunidades.
 *
 * Reglas del conteo:
 *  - UNA FILA POR OPORTUNIDAD, aplanando con la misma expresión que el resto del
 *    sistema (`opportunities.AGG_FLATTEN`): el array manda y el espejo legacy solo
 *    cuenta si el chat nunca tuvo array. Así el embudo cuadra con Oportunidades.
 *  - El rango filtra por la fecha de CREACIÓN de la oportunidad (si le falta, la
 *    del chat: antes las que no la tenían se colaban en cualquier rango).
 *  - "Agendadas/ganadas por día" van por `stageChangedAt` — el día en que ENTRARON
 *    en la etapa—, con la fecha de creación como respaldo para las oportunidades
 *    anteriores a que ese campo existiera.
 */
exports.opportunityAnalytics = async (req, res) => {
  try {
    const clinicOid = new mongoose.Types.ObjectId(req.clinicId);
    const range = statsDateRange(req.query);
    const base = { clinic: clinicOid };

    // Cuatro lecturas independientes: a la vez. La de citas por agente no tumba el informe.
    const citaMatch = {
      clinic: clinicOid, // mismo alcance que el resto del informe: la clínica ancla del CRM
      createdByRole: { $in: ['call_center', 'marketing'] },
      ...(range ? { date: range } : {}),
    };
    const [[agg], chatsPorDia, anunciosAgg, citasAgg] = await Promise.all([
      Conversation.aggregate([
        { $match: { ...base, ...opportunities.hasOpportunityFilter() } },
        { $addFields: { _opps: opportunities.AGG_FLATTEN } },
        { $unwind: '$_opps' },
        {
          $addFields: {
            _created: { $ifNull: ['$_opps.createdAt', '$createdAt'] },
            _stage: { $ifNull: ['$_opps.stage', 'nuevo'] },
            _value: { $ifNull: ['$_opps.expectedValue', 0] },
          },
        },
        { $addFields: { _stageAt: { $ifNull: ['$_opps.stageChangedAt', '$_created'] } } },
        /**
         * CADA FACET PONE SU PROPIA FECHA (sep-2026, a petición de la clínica).
         *
         * El rango estaba ANTES del facet y filtraba TODO por la fecha de CREACIÓN
         * de la oportunidad: una oportunidad nacida hace cuarenta días que hoy se
         * marcó 'agendado' quedaba fuera de la cápsula «Agendadas» y de la serie
         * del día — el usuario contaba 10 agendados en la mañana y la página
         * mostraba 3. Ahora:
         *   · lo que se pregunta POR NACIMIENTO (embudo, tabla, serie de creadas)
         *     sigue filtrando por `_created`;
         *   · lo que se pregunta POR ENTRADA A UNA ETAPA (agendadas, ganadas,
         *     serie de etapas, motivos de pérdida) filtra por `_stageAt`.
         */
        {
          $facet: {
            porEtapa: [
              ...(range ? [{ $match: { _created: range } }] : []),
              { $group: { _id: '$_stage', count: { $sum: 1 }, value: { $sum: '$_value' } } },
            ],
            // En cuántos CHATS distintos están esas oportunidades. Es la respuesta a
            // «¿por qué hay más oportunidades que chats nuevos?»: un mismo chat puede
            // tener varias (cada anuncio en el que hace clic la persona crea la suya)
            // y una oportunidad de hoy puede estar en un chat de hace un mes.
            chatsConOportunidad: [
              ...(range ? [{ $match: { _created: range } }] : []),
              { $group: { _id: '$_id' } },
              { $count: 'n' },
            ],
            // Clasificación POR OPORTUNIDAD: qué son esas oportunidades y cómo va
            // cada una por el embudo.
            porOportunidad: [
              ...(range ? [{ $match: { _created: range } }] : []),
              {
                $group: {
                  _id: OPP_LABEL,
                  total: { $sum: 1 },
                  value: { $sum: '$_value' },
                  desdeAnuncio: {
                    $sum: { $cond: [{ $gt: [{ $strLenCP: { $ifNull: ['$_opps.attribution.adId', ''] } }, 0] }, 1, 0] },
                  },
                  nuevo: cuentaEtapa('nuevo'),
                  contactado: cuentaEtapa('contactado'),
                  interesado: cuentaEtapa('interesado'),
                  agendado: cuentaEtapa('agendado'),
                  ganado: cuentaEtapa('ganado'),
                  perdido: cuentaEtapa('perdido'),
                },
              },
              { $sort: { total: -1 } },
              // El tope es un freno contra un rango enorme, no un recorte: la
              // página avisa cuando hay más nombres de los que dibuja. Antes eran
              // 15 y el usuario contaba cuarenta filas de más — grave.
              { $limit: 100 },
            ],
            // CUÁNTOS nombres de oportunidad distintos hay (con y sin recorte), para
            // que la página diga «mostrando N de M» en vez de callar lo que falta.
            nombresTotales: [
              ...(range ? [{ $match: { _created: range } }] : []),
              { $group: { _id: OPP_LABEL } },
              { $count: 'n' },
            ],
            creadasPorDia: [
              ...(range ? [{ $match: { _created: range } }] : []),
              { $group: { _id: dayKey('$_created'), count: { $sum: 1 } } },
            ],
            etapaPorDia: [
              { $match: { _stage: { $in: ['agendado', 'ganado'] } } },
              // Por el DÍA EN QUE ENTRARON en la etapa: una oportunidad de hace
              // dos meses que hoy se agendó es un agendado de HOY.
              ...(range ? [{ $match: { _stageAt: range } }] : []),
              { $group: { _id: { day: dayKey('$_stageAt'), stage: '$_stage' }, count: { $sum: 1 } } },
            ],
            // ENTRADAS a la etapa dentro del rango, sin importar cuándo nació la
            // oportunidad: es la cifra que contesta «cuántas se agendaron / se
            // ganaron EN ESTE RANGO» (las cápsulas de arriba).
            entradasAgendado: [
              { $match: { _stage: 'agendado', ...(range ? { _stageAt: range } : {}) } },
              { $group: { _id: null, count: { $sum: 1 }, value: { $sum: '$_value' } } },
            ],
            entradasGanado: [
              { $match: { _stage: 'ganado', ...(range ? { _stageAt: range } : {}) } },
              { $group: { _id: null, count: { $sum: 1 }, value: { $sum: '$_value' } } },
            ],
            porCanal: [
              ...(range ? [{ $match: { _created: range } }] : []),
              { $group: { _id: { $ifNull: ['$channel', 'whatsapp'] }, count: { $sum: 1 } } },
            ],
            // EMBUDO DE ASISTENCIA (sep-2026, a petición de la clínica): de las
            // oportunidades del rango, cuántos CONTACTOS escribieron, cuántos
            // AGENDARON cita (oportunidad con cita vinculada) y de esas cuántas
            // citas terminaron ASISTIDAS/COMPLETADAS — el paciente de verdad fue.
            funnelAsistencia: [
              ...(range ? [{ $match: { _created: range } }] : []),
              {
                $lookup: {
                  from: 'appointments',
                  localField: '_opps.appointment',
                  foreignField: '_id',
                  as: '_cita',
                },
              },
              { $addFields: { _cita: { $arrayElemAt: ['$_cita', 0] } } },
              {
                $group: {
                  _id: '$_id', // un grupo por CHAT = un contacto
                  oportunidades: { $sum: 1 },
                  agendaron: { $sum: { $cond: [{ $ifNull: ['$_opps.appointment', false] }, 1, 0] } },
                  asistieron: {
                    $sum: {
                      $cond: [{ $in: [{ $ifNull: ['$_cita.status', ''] }, ['asistida', 'completada']] }, 1, 0],
                    },
                  },
                },
              },
              {
                $group: {
                  _id: null,
                  contactos: { $sum: 1 },
                  oportunidades: { $sum: '$oportunidades' },
                  agendaron: { $sum: '$agendaron' },
                  contactosAgendaron: { $sum: { $cond: [{ $gt: ['$agendaron', 0] }, 1, 0] } },
                  asistieron: { $sum: '$asistieron' },
                  contactosAsistieron: { $sum: { $cond: [{ $gt: ['$asistieron', 0] }, 1, 0] } },
                },
              },
            ],
            // Servicios: solo se cuentan oportunidades, NO se suma el valor — una
            // oportunidad con tres servicios repartiría su importe tres veces.
            servicios: [
              ...(range ? [{ $match: { _created: range } }] : []),
              { $unwind: '$_opps.interestedIn' },
              { $group: { _id: { $ifNull: ['$_opps.interestedIn.name', 'Sin nombre'] }, count: { $sum: 1 } } },
              { $sort: { count: -1 } },
              { $limit: 10 },
            ],
            motivosPerdida: [
              { $match: { _stage: 'perdido' } },
              // Por cuándo se PERDIERON, no por cuándo nacieron.
              ...(range ? [{ $match: { _stageAt: range } }] : []),
              { $group: { _id: { $ifNull: ['$_opps.lostReason', ''] }, count: { $sum: 1 } } },
              { $sort: { count: -1 } },
              { $limit: 8 },
            ],
          },
        },
      ]),
      // Chats ENTRADOS en el rango (no "los últimos 300"): misma serie diaria.
      Conversation.aggregate([
        { $match: { ...base, ...(range ? { createdAt: range } : {}) } },
        { $group: { _id: dayKey('$createdAt'), count: { $sum: 1 } } },
      ]),
      // Por anuncio (ver «CHATS POR ANUNCIO» abajo).
      Conversation.aggregate([
        {
          $match: {
            ...base,
            ...(range ? { createdAt: range } : {}),
            'attribution.adId': { $nin: ['', null] },
          },
        },
        {
          $group: {
            _id: '$attribution.adId',
            titular: { $last: '$attribution.campaign' },
            chats: { $sum: 1 },
          },
        },
        { $sort: { chats: -1 } },
      ]),
      require('../models/Appointment').aggregate([
        { $match: citaMatch },
        {
          $group: {
            _id: '$createdBy',
            nombre: { $first: '$createdByName' },
            total: { $sum: 1 },
            asistidas: { $sum: { $cond: [{ $eq: ['$status', 'asistida'] }, 1, 0] } },
            completadas: { $sum: { $cond: [{ $eq: ['$status', 'completada'] }, 1, 0] } },
          },
        },
        { $lookup: { from: 'users', localField: '_id', foreignField: '_id', as: '_u' } },
        {
          $addFields: {
            agente: { $ifNull: [{ $arrayElemAt: ['$_u.name', 0] }, '$nombre'] },
          },
        },
        { $sort: { total: -1 } },
        { $limit: 12 },
      ]).catch((err) => {
        console.warn('[analytics] no se pudo calcular citas por agente:', err.message);
        return [];
      }),
    ]);


    /**
     * CHATS POR ANUNCIO.
     *
     * Se cuenta sobre las MISMAS conversaciones que "Chats nuevos" (creadas en el
     * rango) y por el anuncio que quedó grabado en el chat la primera vez que
     * escribió: `Conversation.attribution.adId`. Así este desglose es un
     * SUBCONJUNTO de los chats nuevos y las dos cifras encajan (medido el
     * 13-ago-2026: 223 de 249 chats nuevos venían de un anuncio).
     *
     * Contarlo desde los mensajes daba un número MAYOR que el de chats nuevos
     * —260 contra 249— porque incluye chats viejos que vuelven a escribir desde
     * un anuncio nuevo: cierto, pero se lee como un error.
     *
     * OJO con la etiqueta: `attribution.campaign` NO es una campaña, es el TITULAR
     * del anuncio (`referral.headline`; ver chatController:3638). Meta no manda el
     * nombre de la campaña en el webhook, así que el titular es lo único legible
     * que tenemos. Dos anuncios distintos pueden compartir titular: se agrupa por
     * el id y solo se desempata en la etiqueta.
     */

    const facets = agg || {};
    const etapaMap = Object.fromEntries((facets.porEtapa || []).map((r) => [r._id, r]));
    const embudo = opportunities.STAGES.map((stage) => ({
      stage,
      label: opportunities.stageLabel(stage),
      count: etapaMap[stage]?.count || 0,
      value: Math.round((etapaMap[stage]?.value || 0) * 100) / 100,
    }));
    const de = (stage) => embudo.find((e) => e.stage === stage) || { count: 0, value: 0 };
    const total = embudo.reduce((a, e) => a + e.count, 0);

    // Eje de días: el rango pedido (con sus huecos a cero, para que la línea no
    // "salte" días sin actividad). Sin rango, los días que existan en los datos.
    const creadasMap = Object.fromEntries((facets.creadasPorDia || []).map((r) => [r._id, r.count]));
    const chatsMap = Object.fromEntries(chatsPorDia.map((r) => [r._id, r.count]));
    const etapaDiaMap = {};
    for (const r of facets.etapaPorDia || []) {
      etapaDiaMap[r._id.day] = { ...(etapaDiaMap[r._id.day] || {}), [r._id.stage]: r.count };
    }
    const dias = (req.query.from && req.query.to)
      ? daysBetween(req.query.from, req.query.to)
      : [...new Set([...Object.keys(creadasMap), ...Object.keys(chatsMap), ...Object.keys(etapaDiaMap)])].sort();

    const serie = dias.map((d) => ({
      date: d,
      chats: chatsMap[d] || 0,
      creadas: creadasMap[d] || 0,
      agendadas: etapaDiaMap[d]?.agendado || 0,
      ganadas: etapaDiaMap[d]?.ganado || 0,
    }));

    const chats = chatsPorDia.reduce((a, r) => a + r.count, 0);
    const chatsDesdeAnuncios = anunciosAgg.reduce((a, r) => a + r.chats, 0);
    /**
     * ANTES se devolvían solo los 15 anuncios que más chats traían y el usuario
     * decía —con razón— "tengo muchos más anuncios de los que aparecen": el
     * 21-ago-2026 escribieron desde 41 anuncios distintos y la página enseñaba
     * 15. El tope de 200 es un freno contra un rango enorme, no un recorte del
     * informe; la página dibuja los primeros y da el resto en su tabla.
     */
    const topAnuncios = anunciosAgg.slice(0, 200);
    const tituloDe = (r) => String(r.titular || '').trim() || `Anuncio ${r._id}`;
    const repetidos = topAnuncios.reduce((m, r) => ({ ...m, [tituloDe(r)]: (m[tituloDe(r)] || 0) + 1 }), {});
    /**
     * AGENDADAS/GANADAS VAN POR ENTRADA A LA ETAPA (sep-2026): cuántas
     * oportunidades ENTRARON a 'agendado' / 'ganado' dentro del rango, aunque la
     * oportunidad haya nacido hace meses. El conteo por etapa ACTUAL del rango de
     * creación hacía que la cápsula dijera 3 cuando en la mañana se habían
     * agendado 10 — la fecha que manda es `stageChangedAt`.
     */
    const agendadas = facets.entradasAgendado?.[0]?.count || 0;
    const ganadas = facets.entradasGanado?.[0]?.count || 0;
    const valorAgendadas = Math.round((facets.entradasAgendado?.[0]?.value || 0) * 100) / 100;
    const valorGanadas = Math.round((facets.entradasGanado?.[0]?.value || 0) * 100) / 100;
    const perdidas = de('perdido').count;
    const valorTotal = embudo.reduce((a, e) => a + e.value, 0);

    /**
     * LO QUE LOS PACIENTES HAN PAGADO EN LAS CITAS (sep-2026).
     *
     * Va POR LA FECHA DE LA CITA, no por cuándo se creó en el sistema: la
     * pregunta que contesta la cápsula es «cuánto han pagado los pacientes de
     * las citas del rango», y esas son las MISMAS citas que se ven en la agenda
     * del rango (una cita de hoy creada hace dos semanas se ve hoy). Contando
     * por `createdAt` la cápsula decía 54 donde la agenda mostraba 118 — el
     * desfase era la base de fechas, no citas perdidas.
     *
     * EL TOTAL TIENE TRES PARTES:
     *   1. Lo anotado en la cita al crearla (`advanceAmount`: abono o total).
     *   2. Lo cobrado en mostrador EN VENTAS LIGADAS A LA CITA
     *      (`Sale.appointment` — la venta nace desde «Cobrar cita» en la agenda
     *      y sus `payments[]` son el dinero que entró ahí mismo).
     *   3. Los cobros POSTERIORES de la cartera de esas ventas (la parte a
     *      crédito que el paciente saldó después: `Payment` tipo COBRO con
     *      aplicación sobre la venta).
     *
     * Las ventas NO ligadas a una cita no entran: no se sabe de qué cita son y
     * sumarlas inflaría el dato (además ya viven en Ventas). Es dato operativo
     * (ver utils/appointmentValue.js): no factura, no mueve contabilidad.
     */
    let valorPagado = 0;
    let valorPagadoAlCrear = 0;
    let valorPagadoMostrador = 0;
    let citasCreadas = 0;
    let citasConPago = 0;
    // Valor ESCRITO en oportunidades con cita asistida/completada (ver abajo).
    let valorPagadoOportunidades = 0;
    let oportunidadesPagadas = 0;
    try {
      const Appointment = require('../models/Appointment');
      const Sale = require('../models/Sale');
      const Payment = require('../models/Payment');
      const citasDelRango = await Appointment.aggregate([
        { $match: { clinic: clinicOid, ...(range ? { date: range } : {}) } },
        { $project: { advanceAmount: 1, status: 1 } },
      ]);
      citasCreadas = citasDelRango.length;
      valorPagadoAlCrear = citasDelRango.reduce((s, c) => s + (Number(c.advanceAmount) || 0), 0);
      const citaIds = citasDelRango.map((c) => c._id);

      // Dinero que entró EN MOSTRADOR por las ventas de estas citas.
      let ventaIds = []; // ids de las VENTAS (es lo que matchean los cobros)
      const citasConVenta = new Set(); // ids de las CITAS con venta ligada
      if (citaIds.length) {
        const ventasAgg = await Sale.aggregate([
          { $match: { clinic: clinicOid, appointment: { $in: citaIds }, status: { $ne: 'anulada' } } },
          {
            $addFields: {
              _pagos: { $sum: { $map: { input: { $ifNull: ['$payments', []] }, as: 'p', in: '$$p.amount' } } },
            },
          },
          {
            $group: {
              _id: '$appointment',
              cobrado: { $sum: '$_pagos' },
              ventas: { $addToSet: '$_id' },
            },
          },
        ]);
        ventaIds = ventasAgg.flatMap((v) => v.ventas || []);
        for (const v of ventasAgg) citasConVenta.add(String(v._id));
        valorPagadoMostrador = ventasAgg.reduce((s, v) => s + (v.cobrado || 0), 0);
      }
      // Y los cobros POSTERIORES: la parte a crédito de esas ventas que el
      // paciente saldó después (documentos de Cobro aplicados sobre la venta).
      if (ventaIds.length) {
        const cobrosAgg = await Payment.aggregate([
          {
            $match: {
              clinic: clinicOid,
              type: 'COBRO',
              status: { $ne: 'ANULADO' },
              applications: { $elemMatch: { docModel: 'Sale', docRef: { $in: ventaIds } } },
            },
          },
          { $unwind: '$applications' },
          { $match: { 'applications.docModel': 'Sale', 'applications.docRef': { $in: ventaIds } } },
          { $group: { _id: null, monto: { $sum: '$applications.amount' } } },
        ]);
        valorPagadoMostrador += cobrosAgg.reduce((s, c) => s + (c.monto || 0), 0);
      }

      citasConPago = citasDelRango.filter(
        (c) => (Number(c.advanceAmount) || 0) > 0 || citasConVenta.has(String(c._id))
      ).length;
      valorPagado = valorPagadoAlCrear + valorPagadoMostrador;

      /**
       * "PAGADO POR PACIENTES" SEGÚN LAS OPORTUNIDADES (petición de la clínica).
       *
       * El valor que el AGENTE ESCRIBE en la oportunidad (`expectedValue`) cuenta
       * como pagado SOLO cuando la cita vinculada a esa oportunidad —el enlace lo
       * sella el chat al agendar (opportunity.appointment)— quedó ASISTIDA o
       * COMPLETADA: esa es la prueba de que el paciente de verdad fue y pagó.
       */
      valorPagadoOportunidades = 0;
      oportunidadesPagadas = 0;
      const atendidasIds = citasDelRango
        .filter((c) => c.status === 'asistida' || c.status === 'completada')
        .map((c) => c._id);
      if (atendidasIds.length) {
        const atendidasSet = new Set(atendidasIds.map(String));
        const convsConCita = await Conversation.find({
          clinic: clinicOid,
          $or: [
            { 'opportunities.appointment': { $in: atendidasIds } },
            { 'opportunity.appointment': { $in: atendidasIds } },
          ],
        })
          .select('opportunities opportunity')
          .lean();
        const vistas = new Set(); // el espejo legacy puede duplicar la misma opp
        for (const conv of convsConCita) {
          const opps = conv.opportunities?.length
            ? conv.opportunities
            : (conv.opportunity?.isOpportunity ? [conv.opportunity] : []);
          for (const opp of opps) {
            if (!opp?.appointment || !atendidasSet.has(String(opp.appointment))) continue;
            const clave = `${String(conv._id)}|${String(opp.appointment)}|${opp.expectedValue ?? ''}`;
            if (vistas.has(clave)) continue;
            vistas.add(clave);
            valorPagadoOportunidades += Number(opp.expectedValue) || 0;
            oportunidadesPagadas += 1;
          }
        }
      }
    } catch (err) {
      console.warn('[analytics] no se pudo sumar el valor de las citas:', err.message);
    }

    /**
     * CITAS POR AGENTE (sep-2026, a petición de la clínica): la sección
     * "Oportunidades por agente" ahora muestra las CITAS agendadas por
     * usuarios con rol call center / marketing — snapshot `createdByRole` que
     * la agenda sella al crear la cita (utils/appointmentBooker.js). Se cuentan
     * también las que el paciente asistió (asistida/completada).
     */
    const porAgenteCitas = citasAgg.map((r) => ({
      agente: r.agente || 'Sin nombre',
      total: r.total,
      asistidas: r.asistidas,
      completadas: r.completadas,
      atendidas: r.asistidas + r.completadas,
    }));

    res.json({
      range: { from: req.query.from || '', to: req.query.to || '' },
      totals: {
        chats,
        // Chats del rango que entraron desde CUALQUIER anuncio (todos, no solo
        // los que caben en el listado). Es un subconjunto de `chats`.
        chatsDesdeAnuncios,
        // Cuántos anuncios distintos trajeron chats: la página avisa cuando
        // dibuja menos de los que hay.
        anuncios: anunciosAgg.length,
        oportunidades: total,
        chatsConOportunidad: facets.chatsConOportunidad?.[0]?.n || 0,
        agendadas,
        ganadas,
        perdidas,
        // En curso = del total del rango, las que HOY no están cerradas ni
        // agendadas ni perdidas (cuenta por etapa actual, como el embudo).
        enCurso: total - de('agendado').count - de('ganado').count - de('perdido').count,
        valorTotal: Math.round(valorTotal * 100) / 100,
        valorGanado: valorGanadas,
        valorAgendado: valorAgendadas,
        // "Agendamiento" incluye las ganadas: una oportunidad que ya se cerró pasó
        // por agendarse, y dejarla fuera hacía bajar la tasa al cerrar ventas.
        // La tasa va sobre el EMBUDO del rango (nacidas en él), coherente con la
        // cápsula «Oportunidades»; las cápsulas de arriba cuentan ENTRADAS.
        tasaAgendamiento: total ? (de('agendado').count + de('ganado').count) / total : 0,
        tasaCierre: total ? de('ganado').count / total : 0,
        // Dinero que entró con las citas del rango (pagado al crearlas).
        valorPagado: Math.round(valorPagado * 100) / 100,
        valorPagadoAlCrear: Math.round(valorPagadoAlCrear * 100) / 100,
        valorPagadoMostrador: Math.round(valorPagadoMostrador * 100) / 100,
        citasCreadas,
        citasConPago,
        // "Pagado por pacientes" REAL: el valor escrito por los agentes en las
        // oportunidades cuya cita vinculada quedó asistida/completada.
        valorPagadoOportunidades: Math.round(valorPagadoOportunidades * 100) / 100,
        oportunidadesPagadas,
      },
      embudo,
      serie,
      porCanal: (facets.porCanal || [])
        .map((r) => ({ canal: r._id || 'whatsapp', count: r.count }))
        .sort((a, b) => b.count - a.count),
      // De la OPORTUNIDAD a la CONSULTA: contactos distintos en cada peldaño.
      embudoAsistencia: (() => {
        const f = (facets.funnelAsistencia || [])[0] || {};
        return {
          escriben: { contactos: f.contactos || 0, oportunidades: f.oportunidades || 0 },
          agendan: { contactos: f.contactosAgendaron || 0, oportunidades: f.agendaron || 0 },
          asisten: { contactos: f.contactosAsistieron || 0, citas: f.asistieron || 0 },
        };
      })(),
      // CITAS agendadas por usuarios de call center / marketing (ya no son
      // oportunidades: ver "Citas por agente" en la página).
      porAgente: porAgenteCitas,
      porAnuncio: topAnuncios.map((r) => ({
        adId: r._id,
        // Dos anuncios con el mismo titular salían como dos filas idénticas: al
        // repetido se le pega el final del id para poder distinguirlos.
        titular: repetidos[tituloDe(r)] > 1
          ? `${tituloDe(r)} · …${String(r._id).slice(-4)}`
          : tituloDe(r),
        chats: r.chats,
      })),
      porOportunidad: (facets.porOportunidad || []).map((r) => ({
        nombre: r._id,
        total: r.total,
        value: Math.round((r.value || 0) * 100) / 100,
        desdeAnuncio: r.desdeAnuncio,
        nuevo: r.nuevo,
        contactado: r.contactado,
        interesado: r.interesado,
        agendado: r.agendado,
        ganado: r.ganado,
        perdido: r.perdido,
      })),
      // Cuántos nombres distintos hay en el rango: la página muestra
      // «mostrando N de M» cuando su tope recorta la tabla.
      nombresDeOportunidad: facets.nombresTotales?.[0]?.n || 0,
      servicios: (facets.servicios || []).map((r) => ({ servicio: r._id, count: r.count })),
      motivosPerdida: (facets.motivosPerdida || []).map((r) => ({
        motivo: r._id || 'Sin motivo',
        count: r.count,
      })),
    });
  } catch (err) {
    res.status(500).json({ message: 'Error al calcular analíticas', error: err.message });
  }
};

/**
 * GET /chats/opportunities/analytics/detail — QUIÉNES hay detrás de una barra.
 *
 * La página de Analíticas solo enseñaba cifras: se veía que 12 oportunidades se
 * perdieron por "otra provincia", pero no de quién eran ni cómo llegar a su
 * chat. Esto devuelve esas personas, con el id de su conversación para poder
 * abrirla en otra pestaña.
 *
 * Se cuenta EXACTAMENTE igual que la gráfica (mismo aplanado, mismo rango, misma
 * etiqueta): si aquí salieran 11 filas para una barra de 12, el informe dejaría
 * de ser creíble. Por eso el filtro se aplica sobre los mismos campos calculados.
 *
 *   by=motivo        value = el motivo de pérdida ('' o 'Sin motivo' = sin motivo)
 *   by=oportunidad   value = el nombre de la oportunidad ('Sin nombre' = sin nombre)
 *                    stage = opcional, para una etapa concreta de esa oportunidad
 *   by=anuncio       value = el ID del anuncio (source_id de Meta)
 *
 * `unidad` dice si lo que se devuelve son oportunidades o chats: "Chats por
 * anuncio" cuenta CONVERSACIONES, y llamarlas oportunidades en el modal haría
 * dudar de una cifra que sí es correcta.
 */
exports.opportunityAnalyticsDetail = async (req, res) => {
  try {
    const clinicOid = new mongoose.Types.ObjectId(req.clinicId);
    const range = statsDateRange(req.query);
    const by = String(req.query.by || '');
    const value = String(req.query.value ?? '');
    const stage = String(req.query.stage || '');
    if (!['motivo', 'oportunidad', 'anuncio'].includes(by)) {
      return res.status(400).json({ message: 'Falta indicar qué barra se está abriendo' });
    }

    /**
     * ANUNCIO: se sale por otro camino a propósito. La gráfica "Chats por
     * anuncio" agrupa CONVERSACIONES creadas en el rango por el anuncio que
     * quedó grabado en el chat (`attribution.adId`), no oportunidades; si el
     * detalle se calculara con el aplanado de oportunidades, un chat con dos
     * oportunidades saldría dos veces y las cifras no cuadrarían con la barra.
     */
    if (by === 'anuncio') {
      if (!value) return res.status(400).json({ message: 'Falta el anuncio' });
      const chats = await Conversation.aggregate([
        {
          $match: {
            clinic: clinicOid,
            'attribution.adId': value,
            ...(range ? { createdAt: range } : {}),
          },
        },
        { $sort: { createdAt: -1 } },
        { $limit: 500 },
        // La oportunidad "principal" del chat (la última), solo para enseñar en
        // qué punto del embudo está. Puede no existir: el chat entró por el
        // anuncio igual.
        { $addFields: { _op: { $arrayElemAt: [opportunities.AGG_FLATTEN, -1] } } },
        {
          $project: {
            _id: 0,
            conversationId: '$_id',
            phone: 1,
            contactName: 1,
            channel: { $ifNull: ['$channel', 'whatsapp'] },
            assignedToName: { $ifNull: ['$assignedToName', ''] },
            stage: { $ifNull: ['$_op.stage', ''] },
            nombre: { $trim: { input: { $ifNull: ['$_op.name', ''] } } },
            motivo: { $ifNull: ['$_op.lostReason', ''] },
            valor: { $ifNull: ['$_op.expectedValue', 0] },
            creada: '$createdAt',
            lastMessageAt: 1,
          },
        },
      ]);
      return res.json({
        items: chats,
        total: chats.length,
        truncated: chats.length >= 500,
        unidad: 'chats',
      });
    }

    const filtro = {};
    if (by === 'motivo') {
      filtro._stage = 'perdido';
      // "Sin motivo" es la etiqueta que pinta la gráfica cuando el campo está vacío.
      filtro._motivo = value === 'Sin motivo' ? '' : value;
    } else {
      filtro._label = value;
      if (stage) filtro._stage = stage;
    }

    const rows = await Conversation.aggregate([
      { $match: { clinic: clinicOid, ...opportunities.hasOpportunityFilter() } },
      { $addFields: { _opps: opportunities.AGG_FLATTEN } },
      { $unwind: '$_opps' },
      {
        $addFields: {
          _created: { $ifNull: ['$_opps.createdAt', '$createdAt'] },
          _stage: { $ifNull: ['$_opps.stage', 'nuevo'] },
          _value: { $ifNull: ['$_opps.expectedValue', 0] },
          _label: OPP_LABEL,
          // Sin $trim a propósito: la gráfica agrupa por el valor tal cual, y
          // limpiarlo aquí dejaría barras cuyo detalle sale vacío.
          _motivo: { $ifNull: ['$_opps.lostReason', ''] },
        },
      },
      { $addFields: { _stageAt: { $ifNull: ['$_opps.stageChangedAt', '$_created'] } } },
      // El detalle de una barra por ETAPA va por cuándo ENTRARON en ella (igual
      // que la cápsula que se abrió); el del total de una oportunidad, por
      // cuándo nació.
      ...(range ? [{ $match: stage ? { _stageAt: range } : { _created: range } }] : []),
      { $match: filtro },
      { $sort: { _created: -1 } },
      { $limit: 500 },
      {
        $project: {
          _id: 0,
          conversationId: '$_id',
          phone: 1,
          contactName: 1,
          channel: { $ifNull: ['$channel', 'whatsapp'] },
          assignedToName: { $ifNull: ['$assignedToName', ''] },
          stage: '$_stage',
          nombre: '$_label',
          motivo: '$_motivo',
          valor: '$_value',
          creada: '$_created',
          lastMessageAt: 1,
        },
      },
    ]);

    res.json({ items: rows, total: rows.length, truncated: rows.length >= 500, unidad: 'oportunidades' });
  } catch (err) {
    res.status(500).json({ message: 'Error al abrir el detalle', error: err.message });
  }
};

exports.bulkWhatsappOpportunities = async (req, res) => {
  try {
    const { conversationIds, body } = req.body;
    if (!Array.isArray(conversationIds) || conversationIds.length === 0) {
      return res.status(400).json({ message: 'Selecciona al menos una conversación' });
    }
    if (!body || !String(body).trim()) {
      return res.status(400).json({ message: 'Mensaje vacío' });
    }
    const convs = await Conversation.find({
      ...buildVisibilityFilter(req),
      _id: { $in: conversationIds },
      blocked: { $ne: true },
    }).populate('patient', 'firstName lastName phone whatsapp marketing');
    let sent = 0;
    let failed = 0;
    let skipped = 0;
    const results = [];
    for (const c of convs) {
      // eslint-disable-next-line no-await-in-loop
      const result = await messaging.send({
        clinicId: req.clinicId,
        channel: c.channel || 'whatsapp',
        conversation: c,
        to: c.phone,
        patient: c.patient,
        body: String(body).trim(),
        sentBy: req.user._id,
        sentByName: req.user.name,
        // Difusión: no debe pisar "quién atendió por última vez" en cada chat.
        broadcast: true,
      });
      if (result.skipped) skipped++;
      else if (result.ok) sent++;
      else failed++;
      results.push({
        conversationId: c._id,
        ok: !!result.ok,
        skipped: !!result.skipped,
        reason: result.reason || '',
        deliveryStatus: result.deliveryStatus || '',
        errorCode: result.errorCode || '',
        errorMessage: result.errorMessage || '',
      });
    }
    res.json({
      total: convs.length,
      requested: conversationIds.length,
      sent,
      failed,
      skipped,
      results,
    });
  } catch (err) {
    res.status(500).json({ message: 'Error al enviar masivo', error: err.message });
  }
};

// =================== Mensajes ===================

/**
 * GET /chats/:id/messages — hilo de la conversación.
 *
 * Dos reglas que hacen la diferencia entre abrir un chat al instante o no abrirlo:
 *
 *  1. NUNCA se devuelven los bytes de un adjunto. Antes se mandaban los data URL
 *     base64 tal cual: una conversación de 16 mensajes con un video pesaba 6.8 MB
 *     de JSON y el chat tardaba o fallaba directamente ("Error al cargar
 *     mensajes"). Ahora el adjunto viaja como URL y lo carga el navegador aparte,
 *     con caché y por rangos. Los mensajes anteriores a la migración, que aún
 *     tienen el adjunto dentro, se sirven por `serveMessageMedia`.
 *
 *  2. Se devuelven los mensajes MÁS RECIENTES, no los más viejos. El `sort`
 *     ascendente con `limit(500)` de antes cortaba por el principio: en cuanto una
 *     conversación pasara de 500 mensajes, el agente habría visto los primeros 500
 *     y NINGUNO de los recientes — el chat se le quedaría congelado en el pasado.
 */
exports.listMessages = async (req, res) => {
  try {
    // `requireConversationAccess` (router.use('/:id')) ya buscó y validó el chat
    // en ESTA sucursal: se reutiliza en vez de volver a leer la conversación
    // entera —con sus notas y oportunidades— solo para tener su id.
    const conv = req.chatConversation
      || await Conversation.findOne({ _id: req.params.id, clinic: req.clinicId }).select('_id').lean();
    if (!conv) return res.status(404).json({ message: 'Conversación no encontrada' });

    const limit = Math.min(Number(req.query.limit) || 80, 300);
    // Paginación hacia atrás: el chat pide los anteriores al hacer scroll arriba.
    const before = req.query.before ? new Date(req.query.before) : null;

    const messages = await Message.find({
      conversation: conv._id,
      clinic: req.clinicId,
      ...(before && !Number.isNaN(before.getTime()) ? { createdAt: { $lt: before } } : {}),
    })
      .sort({ createdAt: -1 }) // usa el índice { conversation: 1, createdAt: 1 }
      .limit(limit)
      .lean();

    messages.reverse(); // el chat se pinta del más antiguo al más nuevo
    // A propósito NO se marca como leído al abrir el chat: la notificación de
    // "no leído" debe permanecer hasta que el agente RESPONDA (ver messaging.send
    // y sendGalleryImage). Así, si el agente lee un mensaje y salta a otro chat,
    // el pendiente sigue visible y no se pierde entre tantas conversaciones.
    const normalized = await chatMedia.normalizeStoredMessageMedia(messages, req.clinicId);
    res.json(normalized.map((m) => chatMedia.sanitizeMessageForSocket(m)));
  } catch (err) {
    res.status(500).json({ message: 'Error al listar mensajes', error: err.message });
  }
};


/**
 * POST /chats/:id/messages/:messageId/retry-media — vuelve a pedir el archivo de
 * un mensaje entrante cuyo adjunto no se pudo descargar.
 *
 * Sin esto, una foto o una nota de voz que falló quedaba perdida para siempre: no
 * había forma de recuperarla salvo pedirle al paciente que la reenviara. El
 * archivo sigue estando en WhatsApp (en la sesión del número QR, o en Meta hasta
 * que caduca), así que se puede volver a intentar cuantas veces haga falta.
 */
exports.retryMessageMedia = async (req, res) => {
  try {
    const conv = await Conversation.findOne({ _id: req.params.id, clinic: req.clinicId });
    if (!conv) return res.status(404).json({ message: 'Conversación no encontrada' });
    const msg = await Message.findOne({
      _id: req.params.messageId,
      conversation: conv._id,
      clinic: req.clinicId,
    });
    if (!msg) return res.status(404).json({ message: 'Mensaje no encontrado' });
    if (!msg.mediaType) return res.status(400).json({ message: 'Este mensaje no tiene ningún archivo.' });
    if (msg.mediaUrl) return res.json(msg); // ya está descargado

    const gateway = require('../utils/whatsappGateway');
    const account = await gateway.resolveAccountForConversation(conv);
    if (!account) {
      return res.status(409).json({ message: 'No hay un número de WhatsApp con el que recuperar el archivo.' });
    }

    let dataUrl = '';
    let size = 0;
    let error = '';
    if (account.connectionType === 'qr') {
      // La sesión de WhatsApp Web todavía tiene el mensaje: se le pide de nuevo.
      const qr = require('../utils/whatsappQrManager');
      const r = await qr.redownloadMedia(account, msg.externalId);
      if (r.ok) {
        dataUrl = r.dataUrl;
        size = r.size || 0;
      } else {
        error = r.error || 'La sesión de WhatsApp no pudo entregar el archivo.';
      }
    } else if (msg.mediaExternalId) {
      const dl = await gateway.downloadMedia(account, msg.mediaExternalId);
      if (dl.ok) {
        dataUrl = dl.dataUrl;
        size = dl.size || 0;
      } else {
        error = dl.tooLarge ? 'El archivo es demasiado grande para guardarlo.' : dl.error || 'Meta no entregó el archivo.';
      }
    } else {
      error = 'Este mensaje no guarda el identificador del archivo en WhatsApp (llegó antes de esta mejora).';
    }

    if (!dataUrl) {
      msg.errorMessage = String(error).slice(0, 300);
      await msg.save();
      return res.status(409).json({ message: `No se pudo recuperar el archivo. ${error}`, messageDoc: msg });
    }

    // Los bytes recuperados van al almacén, no dentro del mensaje.
    const stored = await chatMedia.externalizeMedia({
      clinicId: req.clinicId,
      dataUrl,
      name: msg.mediaName || `${msg.mediaType || 'adjunto'}_${Date.now()}`,
    });
    msg.mediaUrl = stored.url;
    msg.mediaSize = size || stored.size || msg.mediaSize;
    if (stored.duration != null) msg.mediaDuration = stored.duration;
    msg.errorCode = '';
    msg.errorMessage = '';
    await msg.save();
    emitToCallCenter('chat:message', {
      conversationId: conv._id,
      message: chatMedia.sanitizeMessageForSocket(msg),
    });
    res.json(msg);
  } catch (err) {
    res.status(500).json({ message: 'Error al recuperar el archivo', error: err.message });
  }
};

// Resumen del mensaje citado. `who` (contacto) se pasa aparte porque el mensaje
// entrante no guarda el nombre del remitente. Devuelve null si no aplica.
function replySnapshotFrom(quoted, contactName) {
  if (!quoted) return null;
  const senderName =
    quoted.direction === 'out'
      ? quoted.sentByName || (quoted.isAutoReply ? 'Automático' : 'Equipo')
      : contactName || 'Contacto';
  let body = quoted.body || '';
  if (!body && quoted.mediaType) body = `[${quoted.mediaType}]`;
  return {
    message: quoted._id,
    externalId: quoted.externalId || '',
    direction: quoted.direction,
    senderName,
    body: String(body).slice(0, 300),
    mediaType: quoted.mediaType || '',
  };
}

// Carga el mensaje citado (por id) validando que sea de ESTA conversación.
async function buildReplySnapshot(replyToId, conv) {
  if (!replyToId) return null;
  const quoted = await Message.findOne({
    _id: replyToId,
    conversation: conv._id,
    clinic: conv.clinic,
  }).select('body direction externalId mediaType sentByName isAutoReply');
  if (!quoted) return null;
  return replySnapshotFrom(quoted, conv.contactName);
}

exports.sendMessage = async (req, res) => {
  try {
    const conv = await Conversation.findOne({ _id: req.params.id, clinic: req.clinicId });
    if (!conv) return res.status(404).json({ message: 'Conversación no encontrada' });
    // Puede responder si está libre o asignado a él; supervisores siempre.
    // Así funciona igual que enviar una imagen. Ver canReplyConversation.
    if (!canReplyConversation(req, conv)) {
      return res.status(403).json({ message: 'No puedes enviar mensajes en esta conversación' });
    }
    if (conv.blocked) {
      return res.status(403).json({ message: 'Este contacto está bloqueado.' });
    }

    const outboundBody = (req.body.body || '').toString().trim();
    const templateName = String(
      req.body.templateName || req.body.template?.name || req.body.template || ''
    ).trim();
    if (!outboundBody && !req.body.mediaUrl && !templateName) {
      return res.status(400).json({ message: 'Mensaje vacío' });
    }

    // Responder a un mensaje específico (cita estilo WhatsApp): se resuelve el
    // mensaje original de ESTA conversación y se arma el snapshot que se persiste
    // y se muestra en la burbuja; su wamid viaja a WhatsApp como `context`.
    const replyTo = await buildReplySnapshot(req.body.replyTo, conv);

    // Todo envío saliente pasa por la puerta única (ventana 24h, opt-out, registro de estado).
    const result = await messaging.send({
      clinicId: req.clinicId,
      channel: conv.channel || 'whatsapp',
      conversation: conv,
      to: conv.phone,
      patient: conv.patient,
      body: outboundBody,
      mediaUrl: req.body.mediaUrl || null,
      mediaType: req.body.mediaType || null,
      mediaName: req.body.mediaName || '',
      mediaSize: req.body.mediaSize || 0,
      // La duración la midió el SERVIDOR al subir el audio (ffmpeg): la burbuja
      // del CRM la muestra tal cual, sin el estimo del navegador.
      mediaDuration: Number.isFinite(Number(req.body.mediaDuration))
        ? Number(req.body.mediaDuration)
        : null,
      replyTo,
      template: templateName
        ? {
            name: templateName,
            language: req.body.templateLanguage || req.body.language || 'es',
            vars: req.body.templateVars || req.body.vars || [],
          }
        : null,
      manualReply: true,
      sentBy: req.user._id,
      sentByName: req.user.name,
      // El mismo envío pedido dos veces (doble clic, reintento del navegador) se
      // manda UNA sola vez. Lo genera el chat en el navegador.
      clientId: String(req.body.clientId || '').slice(0, 60),
      // ENTREGA EN SEGUNDO PLANO. La petición contesta en cuanto el mensaje está
      // guardado y anunciado por socket; el agente ve su burbuja al instante y
      // puede pasar al siguiente chat. Antes esta llamada esperaba a que el
      // proveedor terminara —hasta 5 minutos con un video por QR— y el call
      // center perdía ese tiempo mirando un "en cola" que parecía atascado.
      // El resultado real (enviado / fallido con su motivo) llega por
      // `chat:message:status`, así que sigue sin haber "dice enviado y nunca
      // llega": la burbuja se marca en rojo sola si el proveedor lo rechaza.
      background: true,
    });

    if (result.skipped) {
      return res.status(409).json({
        message: skipMessage(result.reason, conv.channel || 'whatsapp'),
        code: result.reason,
      });
    }

    if (!conv.assignedTo) {
      conv.assignedTo = req.user._id;
      conv.assignedToName = req.user.name;
      conv.assignedAt = new Date();
      await conv.save();
      emitChatAssignment({
        conversationId: conv._id, assignedTo: req.user._id, assignedToName: req.user.name,
      });
    }

    return res.status(201).json(result.message);
  } catch (err) {
    res.status(500).json({ message: 'Error al enviar mensaje', error: err.message });
  }
};

/**
 * GET /chats/accounts — números (globales) conectados, para el selector
 * "responder desde" del chat. Sólo campos no sensibles (sin tokens ni secretos).
 */
exports.listChatAccounts = async (req, res) => {
  try {
    // `loadSendingAccounts` ya deja cada número saneado y con `sendable`
    // calculado con la MISMA regla que usa el envío: el desplegable del chat no
    // puede ofrecer como opción un número que WhatsApp tiene bloqueado.
    const { list, byId } = await loadSendingAccounts();
    const salida = list.map((a) => ({
      _id: a._id,
      label: a.label,
      connectionType: a.connectionType,
      displayPhone: a.displayPhone,
      isDefault: a.isDefault,
      status: a.status,
      sendable: a.sendable,
      unsendableReason: a.unsendableReason,
    }));
    // Los números BORRADOS o desactivados también salen, al final: no se puede
    // responder por ellos, pero sus chats siguen ahí y el filtro de la bandeja
    // tiene que poder encontrarlos («¿qué contactos entraron por Recepcion 2?»).
    const vivos = new Set(salida.map((a) => String(a._id)));
    for (const a of byId.values()) {
      if (vivos.has(String(a._id)) || a.sendable) continue;
      vivos.add(String(a._id));
      salida.push({
        _id: a._id,
        label: a.label,
        connectionType: a.connectionType,
        displayPhone: a.displayPhone,
        isDefault: false,
        status: a.status,
        sendable: false,
        unsendableReason: a.unsendableReason,
      });
    }
    res.json(salida);
  } catch (e) {
    res.status(500).json({ message: 'Error al listar números', error: e.message });
  }
};

/**
 * PATCH /chats/:id/account — fija por qué número (global) se responde ESTA
 * conversación. Normalmente el número se enlaza SOLO al recibir (por eso se puede
 * responder desde el mismo número al que el contacto escribió); esto permite
 * corregirlo o elegirlo a mano.
 *
 * Body `{ whatsappAccountId }`:
 *   · un id  → se FIJA ese número (queda marcado como elegido a mano, así la
 *              ingesta del siguiente entrante no lo deshace en silencio);
 *   · null / '' / 'auto' → vuelve a AUTOMÁTICO: se responde por el número al que
 *              el contacto escribió, y por el de respaldo si ese está caído.
 */
exports.setConversationAccount = async (req, res) => {
  try {
    const conv = await Conversation.findOne({ _id: req.params.id, clinic: req.clinicId });
    if (!conv) return res.status(404).json({ message: 'Conversación no encontrada' });
    if (!canReplyConversation(req, conv)) {
      return res.status(403).json({ message: 'No puedes cambiar el número de esta conversación' });
    }
    const pedido = String(req.body.whatsappAccountId ?? '').trim();

    if (!pedido || pedido === 'auto') {
      // AUTOMÁTICO. Se suelta la elección manual y se vuelve a enlazar el chat al
      // número por el que ENTRÓ el contacto, que es el comportamiento de siempre.
      // Dejar `whatsappAccount` con el número elegido a mano y quitar solo la
      // marca sería peor que no hacer nada: el chat seguiría respondiendo por ahí
      // sin que nada lo explicara.
      //
      // Si `lastInboundAccount` no existe (chats anteriores a ese campo) se hace
      // el rodeo por los mensajes entrantes antes de rendirse: poner el enlace a
      // null a secas tiraría a la basura el ÚNICO rastro que quedaba del número de
      // entrada, y el chat pasaría a responderse por el principal para siempre.
      // Es una acción manual y puntual: la consulta extra sobra de sobra.
      conv.whatsappAccountPinned = false;
      conv.whatsappAccountPinnedBy = null;
      conv.whatsappAccountPinnedAt = null;
      if (conv.lastInboundAccount) {
        conv.whatsappAccount = conv.lastInboundAccount;
      } else {
        const entrada = await Message.findOne({
          conversation: conv._id,
          direction: 'in',
          whatsappAccount: { $ne: null },
        })
          .sort({ createdAt: -1 })
          .select('whatsappAccount')
          .lean();
        // Sin rastro ninguno el chat se queda sin enlace, que es lo que tenía
        // antes de que nadie eligiera nada: la resolución cae al principal.
        conv.whatsappAccount = entrada?.whatsappAccount || null;
      }
    } else {
      const WhatsappAccount = require('../models/WhatsappAccount');
      if (!mongoose.isValidObjectId(pedido)) {
        return res.status(400).json({ message: 'Número no válido' });
      }
      const acc = await WhatsappAccount.findOne({ _id: pedido, enabled: true, archivedAt: null });
      if (!acc) return res.status(400).json({ message: 'Número no válido o deshabilitado' });
      const gateway = require('../utils/whatsappGateway');
      if (!gateway.isSendableAccount(acc)) {
        // Elegir un número que no puede enviar deja el chat peor que antes: los
        // mensajes se quedarían en rojo sin que nadie sepa por qué.
        return res.status(409).json({
          message:
            `El número «${acc.label}» no puede enviar ahora mismo` +
            (gateway.unsendableReason(acc) === 'needs_qr'
              ? ' (está esperando que se escanee su QR).'
              : ' (le faltan credenciales).') +
            ' Elige otro número.',
          code: gateway.unsendableReason(acc),
        });
      }
      conv.whatsappAccount = acc._id;
      conv.whatsappAccountPinned = true;
      conv.whatsappAccountPinnedBy = req.user._id;
      conv.whatsappAccountPinnedAt = new Date();
    }
    await conv.save();

    // Se devuelve la conversación DECORADA (misma forma que la bandeja y el
    // detalle): el chat repinta con ella la ventana de 24h y el aviso del número,
    // y cambiar de número las cambia las dos. Devolver un objeto a medias —sin
    // `window`— dejaba el compositor con el estado del número anterior.
    const populated = await Conversation.findById(conv._id)
      .populate('whatsappAccount', 'label connectionType displayPhone connectedPhone')
      .lean();
    const out = decorateConversation(populated, await loadSendingAccounts());
    emitToCallCenter('chat:conversation:updated', {
      conversationId: conv._id,
      whatsappAccount: out.whatsappAccount,
      sendingAccount: out.sendingAccount,
      inboundAccount: out.inboundAccount,
      accountPinned: out.accountPinned,
      window: out.window,
      effectiveConnectionType: out.effectiveConnectionType,
    });
    res.json(out);
  } catch (e) {
    res.status(500).json({ message: 'Error al cambiar el número', error: e.message });
  }
};

/**
 * Envío externo legacy — DESHABILITADO. Toda la mensajería saliente pasa ahora
 * por la puerta única en utils/messaging.js. Se conserva la firma sólo para
 * referencia histórica; no se invoca desde ningún flujo.
 */
async function legacyExternalSendDisabled({ conv, msg, clinicId }) {
  const CallCenterConfigModel = require('../models/CallCenterConfig');
  const cfg = await CallCenterConfigModel.findOne({ clinic: clinicId });
  if (!cfg) return;
  const channel = conv.channel;
  if (channel === 'whatsapp' && cfg.whatsapp?.enabled) {
    const { phoneNumberId, accessToken } = cfg.whatsapp;
    if (!phoneNumberId || !accessToken) return;
    const r = await fetch(`https://graph.facebook.com/v20.0/${phoneNumberId}/messages`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        messaging_product: 'whatsapp',
        to: conv.phone,
        type: 'text',
        text: { body: msg.body || '' },
      }),
    });
    if (!r.ok) throw new Error(`whatsapp api ${r.status}`);
    return;
  }
  if (channel === 'messenger' && cfg.messenger?.enabled) {
    const { pageAccessToken } = cfg.messenger;
    if (!pageAccessToken) return;
    const r = await fetch(
      `https://graph.facebook.com/v20.0/me/messages?access_token=${pageAccessToken}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          recipient: { id: conv.externalUserId || conv.phone },
          message: { text: msg.body || '' },
          messaging_type: 'RESPONSE',
        }),
      }
    );
    if (!r.ok) throw new Error(`messenger api ${r.status}`);
    return;
  }
  if (channel === 'instagram' && cfg.instagram?.enabled) {
    const { pageAccessToken } = cfg.instagram;
    if (!pageAccessToken) return;
    const r = await fetch(
      `https://graph.facebook.com/v20.0/me/messages?access_token=${pageAccessToken}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          recipient: { id: conv.externalUserId || conv.phone },
          message: { text: msg.body || '' },
        }),
      }
    );
    if (!r.ok) throw new Error(`instagram api ${r.status}`);
    return;
  }
  // TikTok: la API de mensajería es específica del producto. Dejamos un stub.
  if (channel === 'tiktok' && cfg.tiktok?.enabled) {
    // Sin SDK público estable: el llamado real va aquí cuando se defina el endpoint del producto.
    return;
  }
}

// =================== Webhook / Simulación entrada ===================

/**
 * Endpoint público (sin auth) compatible con WhatsApp Business Cloud API.
 * Acepta el formato { entry: [{ changes: [{ value: { messages, contacts } }] }] }
 * y también un formato simplificado { clinicId, phone, body }.
 *
 * Para Meta es habitual implementar también el GET con hub.challenge para verificación.
 */
exports.webhookVerify = (req, res) => {
  const VERIFY_TOKEN = process.env.WHATSAPP_VERIFY_TOKEN || 'clinica-verify';
  const mode = req.query['hub.mode'];
  const token = req.query['hub.verify_token'];
  const challenge = req.query['hub.challenge'];
  if (mode === 'subscribe' && token === VERIFY_TOKEN) {
    return res.status(200).send(challenge);
  }
  return res.status(403).send('Verification failed');
};

exports.webhookReceive = async (req, res) => {
  try {
    // Soportar dos formatos
    const events = [];
    const statuses = [];
    if (Array.isArray(req.body.entry)) {
      req.body.entry.forEach((entry) => {
        (entry.changes || []).forEach((change) => {
          const value = change.value || {};
          (value.statuses || []).forEach((s) => statuses.push(s));
          (value.messages || []).forEach((m) => {
            const contact = (value.contacts || [])[0] || {};
            events.push({
              phone: m.from,
              body: m.text?.body || m.button?.text || '',
              externalId: m.id,
              contactName: contact.profile?.name,
            });
          });
        });
      });
    } else if (req.body.phone) {
      events.push({
        phone: req.body.phone,
        body: req.body.body,
        externalId: req.body.externalId,
        contactName: req.body.contactName,
      });
    }

    // Para webhook real necesitamos identificar la clínica destino.
    // Como múltiples clínicas pueden compartir el mismo endpoint, usamos
    // un header X-Clinic-Id o un campo clinicId en el body (configurable por clínica).
    const clinicId = req.headers['x-clinic-id'] || req.body.clinicId;
    if (!clinicId) {
      return res.status(400).json({ message: 'clinicId requerido en webhook' });
    }

    const signature = await validateMetaWebhookRequest(req, clinicId, 'whatsapp');
    if (!signature.ok) {
      return res.status(403).json({ message: 'Firma invalida', code: signature.reason });
    }

    const statusUpdates = await processMetaStatuses(clinicId, statuses);
    for (const ev of events) {
      // eslint-disable-next-line no-await-in-loop
      await ingestExternalMessage({
        clinicId,
        channel: 'whatsapp',
        phone: ev.phone,
        externalUserId: ev.phone,
        body: ev.body || '',
        contactName: ev.contactName,
        externalId: ev.externalId,
      });
    }
    return res.status(200).json({ received: events.length, statusUpdates });
  } catch (err) {
    console.error('Webhook error:', err);
    res.status(500).json({ message: 'Error en webhook', error: err.message });
  }
};

/**
 * Endpoint autenticado para simular un mensaje entrante (útil mientras no haya
 * conexión real con WhatsApp Business API). Recibe { phone, body, contactName }
 * y lo procesa como si viniera del webhook.
 */
exports.simulateIncoming = async (req, res) => {
  try {
    const phone = normalizePhone(req.body.phone);
    if (!phone) return res.status(400).json({ message: 'Teléfono inválido' });
    const body = (req.body.body || '').toString().trim();
    if (!body) return res.status(400).json({ message: 'Mensaje vacío' });

    let conv = await Conversation.findOne({ clinic: req.clinicId, phone });
    let isNewConversation = false;
    if (!conv) {
      const patient = await Patient.findOne({
        phone: { $regex: phone.slice(-9) + '$' },
      });
      conv = await Conversation.create({
        clinic: req.clinicId,
        phone,
        contactName:
          req.body.contactName ||
          (patient ? `${patient.firstName} ${patient.lastName}` : ''),
        patient: patient?._id || null,
        channel: 'whatsapp',
      });
      isNewConversation = true;
    }
    if (conv.blocked) {
      return res.status(403).json({ message: 'Este contacto está bloqueado.' });
    }
    const msg = await Message.create({
      clinic: req.clinicId,
      conversation: conv._id,
      direction: 'in',
      body,
      deliveryStatus: 'delivered',
    });
    conv.lastMessageAt = msg.createdAt;
    conv.lastMessagePreview = body.slice(0, 140);
    conv.lastMessageDirection = 'in';
    conv.lastInboundAt = msg.createdAt;
    // Entrante SIMULADO: se atribuye al número enlazado del chat, que es por el
    // que saldría la respuesta. Así la ventana simulada también es coherente.
    conv.lastInboundAccount = conv.whatsappAccount || null;
    conv.window24hExpiresAt = messaging.computeWhatsappWindowExpiresAt(msg.createdAt);
    conv.unreadCount = (conv.unreadCount || 0) + 1;
    if (conv.status === 'closed') conv.status = 'open';
    await conv.save();

    emitToCallCenter('chat:message', { conversationId: conv._id, message: chatMedia.sanitizeMessageForSocket(msg) });
    const optedOut = await applyIncomingOptOut({
      clinicId: req.clinicId,
      conv,
      incomingText: body,
    });
    if (!optedOut) {
      await require('../utils/workflowEngine')
        .resumeOnReply({ clinicId: req.clinicId, patientId: conv.patient, phone: conv.phone, text: body })
        .catch(() => {});
      await triggerFlows({
        conv,
        clinicId: req.clinicId,
        isNewConversation,
        incomingText: body,
      });
    }

    return res.status(201).json({ conversation: conv, message: msg });
  } catch (err) {
    res.status(500).json({ message: 'Error al simular mensaje', error: err.message });
  }
};

// =================== Webhooks por canal (Meta/TikTok) ===================
//
// Cada webhook se identifica por clinicId en la URL (/chats/webhook/<canal>/<clinicId>).
// El verifyToken se valida contra CallCenterConfig por clínica + canal.
// El endpoint NO requiere auth (lo invoca el proveedor externo).

const CallCenterConfig = require('../models/CallCenterConfig');

const getChannelConfig = async (clinicId, channel) => {
  const cfg = await CallCenterConfig.findOne({ clinic: clinicId });
  if (!cfg) return null;
  return cfg[channel] || null;
};

async function validateMetaWebhookRequest(req, clinicId, channel) {
  const cfg = await getChannelConfig(clinicId, channel);
  if (!cfg?.appSecret) return { ok: false, reason: 'app_secret_not_configured' };
  const { decryptSecret } = require('../utils/secretCrypto');
  return verifyMetaSignature({
    rawBody: req.rawBody || req.body,
    signature: req.headers['x-hub-signature-256'],
    appSecret: cfg?.appSecret ? decryptSecret(cfg.appSecret) : '',
  });
}

/**
 * El error de Meta EN CASTELLANO y accionable.
 *
 * Meta manda `title` en inglés y telegráfico ("Re-engagement message"), que es lo
 * que se pintaba en la burbuja roja: no dice ni qué pasó ni qué hacer. Para los
 * códigos que de verdad salen en la clínica se escribe la explicación real; para
 * el resto se prefiere `error_data.details` (la frase larga de Meta) al título.
 */
const META_ERROR_TEXTS = {
  131047: 'Han pasado más de 24 h desde el último mensaje del contacto: fuera de esa ventana solo se puede enviar una plantilla aprobada.',
  131026: 'El número no tiene WhatsApp o no puede recibir mensajes (revisa que esté bien escrito y con código de país).',
  131049: 'Meta limitó los mensajes de marketing a este contacto por hoy para no saturarlo. Reintenta más tarde o usa una plantilla de otra categoría.',
  131048: 'Se han enviado demasiados mensajes a este contacto en poco tiempo (límite de frecuencia de Meta).',
  131042: 'Problema de facturación en la cuenta de WhatsApp Business: revisa el método de pago en Business Manager.',
  131031: 'La cuenta de WhatsApp Business está bloqueada o restringida por Meta.',
  // Casi siempre es el CÓDEC, no el tamaño: WhatsApp solo entrega video H.264 +
  // AAC, y un MP4 con pista H.265/HEVC (lo que graba un iPhone) lo acepta al
  // subirlo y lo rechaza aquí, al entregarlo. Decir solo "formato o tamaño"
  // mandaba a todo el mundo a mirar los megas, que casi nunca son el problema.
  131053: 'WhatsApp no pudo procesar el archivo. Si es un video, casi siempre es porque está en H.265/HEVC (lo graban los iPhone) y WhatsApp solo entrega H.264: vuelve a subirlo al mensaje guardado y se convertirá solo.',
  130472: 'El contacto está en un experimento de Meta y no recibe mensajes de marketing.',
  132000: 'El número de variables enviadas no coincide con el de la plantilla.',
  132001: 'La plantilla no existe o no está aprobada en ese idioma.',
  132005: 'El texto de la plantilla, ya con las variables, supera el límite permitido.',
  133010: 'El número no está registrado en Cloud API: regístralo desde Configuración del Call Center.',
};

function metaErrorText(err) {
  const code = Number(err.code || err.error_subcode);
  return String(
    META_ERROR_TEXTS[code] || err.error_data?.details || err.title || err.message || ''
  ).slice(0, 300);
}
exports.metaErrorText = metaErrorText; // se prueba directo (el webhook exige firma)

function normalizeMetaStatus(status) {
  const err = (status.errors || [])[0] || {};
  const p = status.pricing || {};
  return {
    externalId: status.id,
    status: status.status,
    timestamp: status.timestamp,
    errorCode: err.code || err.error_subcode,
    errorMessage: metaErrorText(err),
    providerErrorMessage: String(err.error_data?.details || err.message || err.title || '').slice(0, 1000),
    // Cómo COBRÓ Meta este mensaje (lo manda en el estado 'sent'/'delivered').
    // Se guarda tal cual para auditar el gasto por plantilla.
    pricing: p.category || p.type || p.pricing_model || p.billable !== undefined
      ? {
        billable: p.billable,
        category: p.category || '',
        type: p.type || '',
        model: p.pricing_model || '',
      }
      : null,
  };
}

async function processMetaStatuses(clinicId, statuses = []) {
  let updated = 0;
  for (const status of statuses) {
    const normalized = normalizeMetaStatus(status);
    // eslint-disable-next-line no-await-in-loop
    const result = await messaging.updateMessageStatus({ clinicId, ...normalized });
    if (result.ok) updated++;
  }
  return updated;
}

async function findPatientForIncoming(clinicId, phone) {
  const normalized = normalizePhone(phone);
  if (!normalized) return null;
  // CRM global: vincula al paciente esté en la sucursal que esté. También por
  // sus OTROS números: el celular nuevo que se le asignó a mano desde un chat.
  return findPatientByAnyPhone(normalized);
}

async function applyIncomingOptOut({ clinicId, conv, incomingText }) {
  if (!messaging.isOptOutText(incomingText)) return false;
  const patientId = conv.patient?._id || conv.patient;
  const patient = conv.patient
    ? await Patient.findById(patientId)
    : await findPatientForIncoming(clinicId, conv.phone);
  if (patient) {
    patient.marketing = {
      ...(patient.marketing?.toObject ? patient.marketing.toObject() : patient.marketing || {}),
      whatsappOptIn: false,
      optOutAt: new Date(),
      optOutReason: 'keyword',
    };
    await patient.save();
    if (!conv.patient) {
      conv.patient = patient._id;
      await conv.save();
    }
    emitToClinic(clinicId, 'patient:updated', { id: patient._id });
  }
  await messaging.send({
    clinicId,
    channel: conv.channel || 'whatsapp',
    conversation: conv,
    to: conv.phone,
    patient,
    body: 'Hemos registrado tu baja. No volveremos a enviarte mensajes promocionales.',
    isAutoReply: true,
    ignoreOptOut: true,
  });
  return true;
}

/**
 * Texto legible para los mensajes de WhatsApp que NO son texto ni media
 * (ubicación, tarjeta de contacto, reacción, pedido, o un tipo que Meta aún no
 * documenta). Sin esto se creaba una burbuja COMPLETAMENTE VACÍA en el chat: el
 * agente veía un hueco y no sabía que el paciente le había mandado algo.
 */
function describeNonMediaMessage(m) {
  if (m.location) {
    const name = m.location.name || m.location.address || '';
    return `📍 Ubicación${name ? `: ${name}` : ''}`;
  }
  if (Array.isArray(m.contacts) && m.contacts.length) {
    const who = m.contacts
      .map((c) => c.name?.formatted_name || c.name?.first_name || '')
      .filter(Boolean)
      .join(', ');
    return `👤 Contacto compartido${who ? `: ${who}` : ''}`;
  }
  if (m.reaction) return `${m.reaction.emoji || '👍'} (reacción a un mensaje)`;
  if (m.order) return '🛒 Pedido del catálogo';
  if (m.system?.body) return m.system.body;
  if (m.type === 'unsupported' || m.errors?.length) {
    return '(mensaje que WhatsApp no permite mostrar aquí — míralo en el teléfono)';
  }
  return '';
}

// Texto corto para la bandeja cuando el mensaje es solo media (sin pie).
function mediaPreviewText(type, name) {
  const labels = {
    image: '📷 Foto',
    video: '🎬 Video',
    audio: '🎤 Nota de voz',
    document: '📄 Documento',
    sticker: '🌟 Sticker',
  };
  const base = labels[type] || (type ? '📎 Adjunto' : '');
  return name && type === 'document' ? `${base} · ${name}` : base;
}

/**
 * Texto de un mensaje para COMPARARLO con su eco de WhatsApp. WhatsApp Web
 * devuelve el cuerpo con sus propios finales de línea y espacios de sobra: sin
 * limpiarlos, dos copias del mismo mensaje no se reconocen entre sí.
 */
const normalizeEchoText = (s) =>
  String(s || '').replace(/\r\n/g, '\n').replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim();

/**
 * ¿Este saliente que anuncia WhatsApp es el ECO de un envío NUESTRO?
 *
 * EL RECORDATORIO DUPLICADO (ago-2026). Los mensajes con BOTONES —una plantilla
 * de recordatorio con "Confirmar"/"Cancelar", o un nodo de automatización con un
 * enlace— no caben tal cual en un número QR: WhatsApp Web no admite botones, así
 * que el envío les añade al final las líneas de respaldo ("1. Responde: …",
 * "🔗 Ver ubicación: https://…", ver messaging.appendButtonFallback). El mensaje
 * que se GUARDA en el chat lleva el texto limpio y los botones aparte, así que el
 * texto que sale y el que está guardado NO son iguales.
 *
 * La comparación de antes era una igualdad exacta contra `body`: el eco no casaba
 * con nada y se guardaba como un mensaje escrito «desde el teléfono». Al usuario
 * le llegaba UN mensaje, pero en el chat salían DOS burbujas, la segunda firmada
 * "WhatsApp (teléfono)" — y parecía que el recordatorio se enviaba dos veces.
 *
 * Ahora se comparan los textos normalizados y, SOLO si nuestro mensaje llevaba
 * botones, se acepta también que el eco empiece por él (el añadido es justo ese
 * respaldo). El mínimo de longitud evita que un "Ok" nuestro se coma cualquier
 * mensaje largo que el agente escriba de verdad desde el móvil.
 */
async function findOwnEcho({ clinicId, conversationId, body, mediaType, windowMs }) {
  const recientes = await Message.find({
    clinic: clinicId,
    conversation: conversationId,
    direction: 'out',
    createdAt: { $gte: new Date(Date.now() - windowMs) },
  })
    .sort({ createdAt: -1 })
    .limit(20)
    .select('_id body buttons mediaType')
    .lean();
  if (!recientes.length) return null;
  // Sin texto (adjunto suelto): casa por tipo de adjunto, como antes.
  if (!body) return recientes.find((m) => (m.mediaType || null) === (mediaType || null)) || null;
  const eco = normalizeEchoText(body);
  return (
    recientes.find((m) => {
      const propio = normalizeEchoText(m.body);
      if (!propio) return false;
      if (propio === eco) return true;
      return (m.buttons || []).length > 0 && propio.length >= 8 && eco.startsWith(propio);
    }) || null
  );
}

/**
 * Ingresa un mensaje SALIENTE que se envió desde el teléfono (número QR),
 * FUERA de nuestro sistema. whatsapp-web.js lo entrega por `message_create` con
 * `fromMe=true`; así el historial del CRM refleja también lo que el agente
 * contestó directo desde WhatsApp en el celular.
 *
 * Dedup: los mensajes que ESTE sistema envió también disparan `message_create`.
 * Se descartan (a) por `externalId` (wamid ya guardado) y (b) por un saliente
 * reciente con el mismo texto (nuestro envío puede no haber guardado aún el
 * wamid cuando llega el evento).
 */
async function ingestExternalOutbound({ clinicId, account, externalUserId, phone, body, media, externalId, contactName }) {
  const normalizedPhone = normalizePhone(phone || externalUserId);
  if (!normalizedPhone) return;
  // (a) ¿Ya lo tenemos por su wamid?
  if (externalId) {
    const dup = await Message.findOne({ clinic: clinicId, externalId, direction: 'out' }).select('_id');
    if (dup) return;
  }
  // Número oculto (@lid): casar por el JID estable (su `phone` es el número real ya
  // resuelto, que puede diferir del identificador del LID). Si no, por teléfono.
  const isLidJid = typeof externalUserId === 'string' && externalUserId.endsWith('@lid');
  let conv = isLidJid
    ? await Conversation.findOne({ clinic: clinicId, channel: 'whatsapp', externalUserId })
    : null;
  if (!conv) conv = await Conversation.findOne({ clinic: clinicId, channel: 'whatsapp', phone: normalizedPhone });
  // Sin conversación previa no creamos una desde un saliente del teléfono: sería
  // un chat que el agente inició fuera del CRM y del que no tenemos contexto.
  if (!conv) return;

  let mediaUrl = null;
  let mediaType = null;
  let mediaName = '';
  let mediaSize = 0;
  let mediaError = '';
  let finalBody = body || '';
  if (media) {
    mediaName = String(media.filename || '').slice(0, 200);
    // El tipo se conserva aunque la descarga falle (ver ingestExternalMessage).
    mediaType = media.type || null;
    mediaSize = Number(media.size) || 0;
    if (media.unavailable) {
      mediaError = String(media.error || 'No se pudo descargar el archivo de WhatsApp.').slice(0, 300);
    }
    if (!finalBody) finalBody = media.caption || '';
  }

  // (b) ¿Es el ECO de un envío NUESTRO que todavía está en vuelo? Un adjunto
  // pesado tarda en subir: medido en producción, un video sale de la sesión ~72s
  // después de que creamos el mensaje. WhatsApp anuncia entonces el mensaje por
  // `message_create` y nosotros aún no le habíamos guardado el wamid, así que la
  // comprobación (a) no lo reconocía y la ventana fija de 40s tampoco. Resultado:
  // el video aparecía DOS veces en el chat y su copia se guardaba entera en la
  // base (los 6.8 MB por conversación que hacían fallar la carga del chat).
  //
  // Un saliente propio en estado 'queued' es, por definición, un envío que aún no
  // ha terminado: si coincide el tipo de adjunto, el eco es ese mismo mensaje.
  const inFlight = mediaType
    ? await Message.findOne({
        clinic: clinicId,
        conversation: conv._id,
        direction: 'out',
        deliveryStatus: 'queued',
        mediaType,
      })
        .sort({ createdAt: -1 })
        .select('_id')
    : null;

  // (c) Dedup por texto reciente: un saliente idéntico creado por nuestro envío
  // hace poco es el mismo mensaje, no uno escrito desde el teléfono. La ventana
  // se estira con los adjuntos, que son justamente los que tardan en salir.
  const windowMs = mediaType ? 15 * 60 * 1000 : 3 * 60 * 1000;
  const recentSame = inFlight || (await findOwnEcho({
    clinicId,
    conversationId: conv._id,
    body: finalBody,
    mediaType,
    windowMs,
  }));
  if (recentSame) {
    // Es nuestro envío: aprovechamos para respaldar el wamid si no lo tenía.
    if (externalId) {
      await Message.updateOne(
        { _id: recentSame._id, externalId: { $in: [null, ''] } },
        { externalId }
      ).catch(() => {});
    }
    return;
  }

  // Es un mensaje escrito de verdad desde el teléfono: sus bytes se guardan
  // aparte, igual que los entrantes.
  let mediaDuration = null;
  if (media?.dataUrl) {
    const stored = await chatMedia.externalizeMedia({
      clinicId,
      dataUrl: media.dataUrl,
      name: mediaName || `${media.type || 'adjunto'}_${Date.now()}`,
    });
    mediaUrl = stored.url;
    if (!mediaSize && stored.size) mediaSize = stored.size;
    mediaDuration = stored.duration ?? null;
  }

  const msg = await Message.create({
    clinic: clinicId,
    conversation: conv._id,
    direction: 'out',
    body: finalBody,
    mediaUrl,
    mediaType,
    mediaName,
    mediaSize,
    ...(mediaDuration != null ? { mediaDuration } : {}),
    ...(mediaError ? { errorCode: 'media_unavailable', errorMessage: mediaError } : {}),
    externalId: externalId || undefined,
    origin: 'phone',
    sentByName: 'WhatsApp (teléfono)',
    deliveryStatus: 'sent',
  });
  conv.lastMessageAt = msg.createdAt;
  conv.lastMessagePreview = (finalBody || mediaPreviewText(mediaType, mediaName)).slice(0, 140);
  conv.lastMessageDirection = 'out';
  // Responder desde el teléfono también cuenta como responder: se limpia el
  // pendiente de "no leído" (coherente con la regla del sistema).
  conv.unreadCount = 0;
  // ...y como atender el chat. No hay usuario del CRM detrás (lo escribió alguien
  // desde el móvil), así que se rotula por lo que es: si dejáramos el valor
  // anterior, la bandeja diría que respondió una asesora que no fue.
  conv.lastAgentReplyAt = msg.createdAt;
  conv.lastAgentReplyBy = null;
  conv.lastAgentReplyName = 'WhatsApp (teléfono)';
  if (account && !conv.whatsappAccount) conv.whatsappAccount = account._id;
  await Message.updateMany(
    { conversation: conv._id, direction: 'in', isRead: false },
    { isRead: true }
  );
  await conv.save();
  emitToCallCenter('chat:message', { conversationId: conv._id, message: chatMedia.sanitizeMessageForSocket(msg) });
}

// Procesa un evento "normalizado" (externalUserId, body, contactName) creando/
// actualizando la conversación correspondiente.
async function ingestExternalMessage({ clinicId, channel, externalUserId, body, contactName, externalId, phone, referral, media, account, interactiveReply, contextId, externalUsername }) {
  if (!externalUserId && !phone) return;
  // Meta reintenta el webhook si no respondemos a tiempo: si este message id ya
  // se procesó, no lo dupliques (ni re-dispares flujos/workflows).
  if (externalId) {
    const dup = await Message.findOne({ clinic: clinicId, externalId, direction: 'in' }).select('_id');
    if (dup) return;
  }
  // TikTok no tiene teléfono y su conversation_id lleva letras: reducirlo a
  // dígitos podría juntar dos conversaciones distintas en un mismo chat.
  const normalizedPhone = channel === 'tiktok' && !phone ? null : normalizePhone(phone || externalUserId);
  // Contactos de número OCULTO (@lid): su identidad estable es el JID @lid, NO el
  // teléfono (que se resuelve aparte y puede llegar después). Buscar por externalUserId
  // evita duplicar el chat y permite CURAR el número mostrado al valor real.
  const isLidJid = typeof externalUserId === 'string' && externalUserId.endsWith('@lid');
  const findKey = isLidJid
    ? { clinic: clinicId, channel, externalUserId }
    : phone
      ? { clinic: clinicId, channel, phone: normalizedPhone }
      : { clinic: clinicId, channel, externalUserId };
  let conv = await Conversation.findOne(findKey);
  // LID sin chat aún por su JID: ¿ya hay uno con ESE número real (el contacto escribió
  // antes por Cloud u otro canal)? úsalo para no duplicar (se le fija el JID @lid).
  if (!conv && isLidJid && phone && normalizedPhone) {
    conv = await Conversation.findOne({ clinic: clinicId, channel, phone: normalizedPhone });
  }
  let isNew = false;
  let patient = phone ? await findPatientForIncoming(clinicId, normalizedPhone) : null;
  if (!conv) {
    const nueva = {
      clinic: clinicId,
      phone: normalizedPhone || phone || externalUserId, // unique constraint en (clinic, phone)
      externalUserId: externalUserId || '',
      contactName:
        contactName ||
        (patient ? `${patient.firstName || ''} ${patient.lastName || ''}`.trim() : ''),
      // El nombre que manda WhatsApp es el del PERFIL ("Yo…!!!", emojis, apodos):
      // se marca como tal para que el del Excel —o el que el propio contacto
      // escriba en el chat— pueda sustituirlo. Ver messaging.applyContactName.
      contactNameSource: contactName ? 'profile' : 'contact',
      patient: patient?._id || null,
      channel,
      ...(referral?.adId ? { attribution: referral } : {}),
    };
    try {
      conv = await Conversation.create(nueva);
      isNew = true;
    } catch (e) {
      /**
       * (clinic, phone) es ÚNICO. Dos mensajes del MISMO contacto nuevo llegando
       * a la vez —o dos ingestas del mismo mensaje— intentan crear el chat las
       * dos: la segunda revienta con E11000 y, sin esto, el mensaje se perdía en
       * el `catch` de quien llamara, sin dejar más rastro que una línea de log.
       * Gana la primera y la segunda se queda con el chat que acaba de nacer.
       */
      if (!e || e.code !== 11000) throw e;
      conv = await Conversation.findOne(findKey);
      if (!conv && normalizedPhone) {
        conv = await Conversation.findOne({ clinic: clinicId, channel, phone: normalizedPhone });
      }
      if (!conv) throw e;
    }
    // CAPI: solo una conversación nacida de un anuncio CTWA es una conversión
    // atribuible. Los chats orgánicos no se reportan como leads publicitarios.
    if (channel === 'whatsapp' && referral?.ctwaClid && account?.businessAccountId) {
      require('../utils/metaConversions')
        .reportLead({
          conversationId: conv._id,
          phone: conv.phone,
          contactName: conv.contactName,
          ctwaClid: referral.ctwaClid,
          adId: referral?.adId || '',
          wabaId: account.businessAccountId,
        })
        .catch(() => {});
    }
  } else if (!conv.patient && patient) {
    conv.patient = patient._id;
  }
  if (contactName) messaging.applyContactName(conv, contactName, { source: 'profile' });
  if (externalUsername && conv.externalUsername !== externalUsername) conv.externalUsername = externalUsername;
  // Mantener el identificador externo al día: para números QR ahora llega el JID
  // completo de WhatsApp (…@c.us / …@lid), necesario para poder responder a
  // contactos con número oculto. Cura conversaciones creadas solo con dígitos.
  if (externalUserId && conv.externalUserId !== externalUserId) {
    conv.externalUserId = externalUserId;
  }
  // Número oculto ya resuelto a su teléfono REAL: mostrarlo en vez del LID. Solo se
  // actualiza cuando de verdad se resolvió algo distinto al identificador del LID (si
  // la resolución falló, `phone` = dígitos del LID → no se pisa un número ya bueno).
  if (isLidJid && phone && normalizedPhone) {
    const lidDigits = externalUserId.replace(/@lid$/, '').replace(/\D/g, '');
    if (normalizePhone(lidDigits) !== normalizedPhone && conv.phone !== normalizedPhone) {
      // (clinic, phone) es ÚNICO: si ya hay OTRO chat con ese número real, cambiarlo
      // aquí reventaría el guardado (E11000) y el mensaje se perdería. En ese caso se
      // deja el identificador y se avisa; fusionar los dos chats es decisión humana.
      const clash = await Conversation.findOne({
        clinic: clinicId,
        phone: normalizedPhone,
        _id: { $ne: conv._id },
      }).select('_id');
      if (clash) {
        // Fusionar los dos chats es decisión humana, pero el sistema SÍ tiene que
        // saber que son la misma persona: se anota el teléfono real. Sin esta
        // anotación, un envío dirigido al teléfono solo veía el otro chat y salía
        // por su número, ignorando que el contacto acaba de escribir por aquí.
        if (conv.linkedPhone !== normalizedPhone) conv.linkedPhone = normalizedPhone;
        console.warn(
          '[chat lid] %s resuelto a %s, pero ya existe otro chat con ese número (%s): se mantiene el identificador y se enlazan',
          externalUserId, normalizedPhone, clash._id
        );
      } else {
        conv.phone = normalizedPhone;
      }
    }
  }
  // Si llega atribución (click-to-WhatsApp) y la conversación aún no la tiene, guárdala.
  if (referral && referral.adId && !conv.attribution?.adId) {
    conv.attribution = referral;
  }
  // ══ ABRIR UN CHAT **NO** CREA UNA OPORTUNIDAD ══
  //
  // Hasta ago-2026, un mensaje que llegaba desde un anuncio creaba aquí mismo una
  // oportunidad EN BLANCO (sin nombre, sin servicios y sin valor) solo para
  // guardarle el `adId`, contando con que la automatización de ese anuncio la
  // rellenara un segundo después. En la práctica el hueco casi nunca se rellenaba
  // —el chat no entraba en ninguna automatización, o entraba en una que no crea
  // oportunidad— y el embudo se llenó de miles de oportunidades «Sin nombre» que
  // nadie sabía de qué eran y que falseaban todas las estadísticas.
  //
  // LA REGLA DE AHORA: una oportunidad nace SOLO cuando alguien dice QUÉ es — el
  // paso "Crear oportunidad" de una automatización, o el agente desde el panel del
  // chat. La atribución del anuncio se guarda en la CONVERSACIÓN (justo arriba),
  // que es de donde sale el desglose "de qué anuncio vino cada chat"; el paso
  // `create_opportunity` y el alta manual la copian a la oportunidad que crean, así
  // que "cuántas oportunidades vinieron de anuncios" se sigue pudiendo responder.
  // Recuerda por qué número (global) entró el mensaje, para responder por el mismo.
  // EXCEPCIÓN: si un agente eligió el número a mano (`whatsappAccountPinned`), se
  // respeta su elección. Si no, el primer entrante después de elegirlo la
  // deshacía sin decir nada y el chat volvía a apuntar a un número que quizá no
  // puede enviar. Por dónde entró de verdad este mensaje sigue quedando anotado
  // en `lastInboundAccount` (más abajo), que es lo que la bandeja muestra.
  if (account && !conv.whatsappAccountPinned && String(conv.whatsappAccount || '') !== String(account._id)) {
    conv.whatsappAccount = account._id;
  }
  if (conv.blocked) return;

  // Media entrante (imagen/audio/documento/video/sticker de WhatsApp): se descarga
  // y persiste como dataUrl base64 para no perderla. Cap de tamaño en downloadMedia.
  let mediaUrl = null;
  let mediaType = null;
  let mediaName = '';
  let mediaSize = 0;
  let mediaError = '';
  // Duración real de una nota de voz recibida, medida al guardarla (oct-2026):
  // sin ella la burbuja dependía del cálculo del navegador.
  let mediaDuration = null;
  let finalBody = body || '';
  if (media && channel === 'whatsapp') {
    mediaName = String(media.filename || '').slice(0, 200);
    mediaSize = Number(media.size) || 0;
    // El TIPO se guarda SIEMPRE, aunque la descarga falle: así el agente ve
    // "📷 Foto (no disponible)" en el chat en vez de una burbuja vacía sin
    // explicación (o —peor— nada, como pasaba antes).
    mediaType = media.type || null;
    if (media.dataUrl) {
      // Número QR: la media llega ya descargada inline (whatsapp-web.js). Los
      // BYTES se guardan aparte y el mensaje solo se queda con la URL: si no,
      // una nota de voz de 7 MB se metía dentro del documento y luego viajaba
      // entera en cada apertura del chat y en cada evento de socket.
      const stored = await chatMedia.externalizeMedia({
        clinicId,
        dataUrl: media.dataUrl,
        name: mediaName || `${media.type || 'adjunto'}_${Date.now()}`,
      });
      mediaUrl = stored.url;
      if (!mediaSize && stored.size) mediaSize = stored.size;
      mediaDuration = stored.duration ?? null;
    } else if (media.unavailable) {
      // QR: la sesión de WhatsApp Web no logró entregar los bytes.
      mediaError = String(media.error || 'No se pudo descargar el archivo de WhatsApp.').slice(0, 300);
    } else if (media.id && account) {
      // Cloud API: se descarga por id usando las credenciales del número.
      const gateway = require('../utils/whatsappGateway');
      const dl = await gateway.downloadMedia(account, media.id);
      if (dl.ok) {
        const stored = await chatMedia.externalizeMedia({
          clinicId,
          dataUrl: dl.dataUrl,
          name: mediaName || dl.filename || `${media.type || 'adjunto'}_${Date.now()}`,
        });
        mediaUrl = stored.url;
        mediaSize = Number(dl.size) || stored.size || mediaSize;
        mediaDuration = stored.duration ?? null;
        if (!mediaName && dl.filename) mediaName = String(dl.filename).slice(0, 200);
      } else {
        mediaError = String(
          dl.tooLarge ? 'El archivo es demasiado grande para guardarlo.' : dl.error || 'Meta no entregó el archivo.'
        ).slice(0, 300);
        console.warn('[chat media] Cloud API NO entregó la media type=%s id=%s: %s', media.type, media.id, mediaError);
      }
    } else if (media.id && !account) {
      // Sin cuenta resuelta (phone_number_id desconocido) no hay credenciales con
      // las que bajar la media: antes se perdía en silencio.
      mediaError = 'No se pudo identificar el número de WhatsApp por el que llegó el archivo.';
      console.warn('[chat media] webhook sin cuenta resuelta: media type=%s id=%s no descargada', media.type, media.id);
    }
    // El texto de la burbuja es SOLO el pie real; el nombre del documento va
    // aparte en `mediaName` (se pinta como tarjeta) y los stickers no llevan texto.
    if (!finalBody) finalBody = media.caption || '';
  }
  // Instagram/Messenger: el adjunto llega como URL del CDN de Meta, que caduca.
  // Se copia ya; si no se puede, queda el tipo y el motivo (como en WhatsApp).
  if (media?.remoteUrl && channel !== 'whatsapp') {
    mediaType = media.type || null;
    const dl = await require('../utils/instagramInbound').downloadRemoteMedia(media.remoteUrl);
    if (dl.ok) {
      const stored = await chatMedia.storeBufferMedia({
        clinicId,
        buffer: dl.buffer,
        mimeType: dl.mimeType,
        name: `${media.type || 'adjunto'}_${Date.now()}`,
      }).catch((e) => {
        console.error('[chat media] no se pudo guardar el adjunto de %s: %s', channel, e.message);
        return null;
      });
      if (stored) {
        mediaUrl = stored.url;
        mediaSize = stored.size || 0;
        mediaDuration = stored.duration ?? null;
      } else {
        mediaError = 'No se pudo guardar el archivo.';
      }
    } else {
      mediaError = String(dl.error || 'No se pudo descargar el archivo.').slice(0, 300);
    }
  }
  // Miniatura de la historia / publicación / anuncio del que nos escriben
  // (Instagram). Mismo motivo: el enlace de Meta deja de funcionar en horas.
  let contextMediaUrl = '';
  let contextMediaType = '';
  if (referral?.mediaRemoteUrl) {
    const dl = await require('../utils/instagramInbound').downloadRemoteMedia(referral.mediaRemoteUrl);
    if (dl.ok && (dl.mediaType === 'image' || dl.mediaType === 'video')) {
      const stored = await chatMedia.storeBufferMedia({
        clinicId,
        buffer: dl.buffer,
        mimeType: dl.mimeType,
        name: `${referral.sourceType || 'contexto'}_${Date.now()}`,
      }).catch(() => null);
      if (stored) {
        contextMediaUrl = stored.url;
        contextMediaType = dl.mediaType;
      }
    } else if (!dl.ok) {
      console.warn('[chat %s] miniatura de %s no descargada: %s', channel, referral.sourceType, dl.error);
    }
  }

  // Cita entrante: el contacto respondió a un mensaje específico. Meta manda el
  // wamid citado en `context.id`; lo resolvemos a nuestro mensaje para mostrar la
  // burbuja citada (el remitente es el equipo si era saliente, o el contacto).
  let replyTo = null;
  if (contextId) {
    const fields = 'body direction externalId mediaType sentByName isAutoReply';
    let quoted = await Message.findOne({ clinic: clinicId, conversation: conv._id, externalId: contextId })
      .select(fields);
    if (!quoted) {
      // El mismo mensaje puede estar guardado con OTRA forma del JID (chats LID:
      // @lid vs @c.us), o el contexto puede llegar como hash pelado
      // (quotedStanzaID). La parte única del wamid identifica el mensaje igual.
      const parts = String(contextId).split('_');
      const hash = parts.length >= 3 ? parts[2] : String(contextId);
      if (hash && hash.length >= 8) {
        const esc = hash.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        quoted = await Message.findOne({
          clinic: clinicId,
          conversation: conv._id,
          externalId: new RegExp(`(^|_)${esc}$`),
        }).select(fields);
      }
    }
    if (quoted) replyTo = replySnapshotFrom(quoted, conv.contactName);
  }

  /**
   * EL INSERT ES EL CANDADO, no el `findOne` de arriba.
   *
   * Ese findOne es una comprobación barata que corta el caso normal (Meta
   * reintenta el webhook), pero es leer-y-luego-escribir: con dos ingestas
   * separadas por milisegundos —una sesión QR zombi dejaba DOS clientes vivos
   * escuchando— las dos leen «no existe» antes de que ninguna haya insertado.
   * Hubo mensajes guardados cinco veces.
   *
   * Aquí manda el índice único parcial (clinic, externalId) para entrantes: el
   * segundo insert revienta con E11000 y se sale ANTES de tocar nada más. Eso es
   * lo importante: debajo de este punto están el contador de no leídos, el aviso
   * por socket y el MOTOR DE AUTOMATIZACIONES, así que un duplicado no solo se
   * veía repetido — le respondía otra vez al paciente.
   */
  let msg;
  try {
    msg = await Message.create({
    clinic: clinicId,
    conversation: conv._id,
    direction: 'in',
    body: finalBody,
    mediaUrl,
    mediaType,
    mediaName,
    mediaSize,
    ...(mediaDuration != null ? { mediaDuration } : {}),
    // Id del archivo en Meta: permite reintentar la descarga después.
    mediaExternalId: media?.id || '',
    // Motivo por el que el archivo no está disponible (se muestra en la burbuja).
    ...(mediaError ? { errorCode: 'media_unavailable', errorMessage: mediaError } : {}),
    externalId,
    ...(interactiveReply ? { interactiveReply } : {}),
    ...(replyTo ? { replyTo } : {}),
    // Anuncio del que vino este mensaje (solo lo trae el 1er mensaje tras el clic).
    // En Instagram también la historia / publicación a la que responde (sin adId).
    ...(referral && (referral.adId || referral.sourceType)
      ? {
          referral: {
            sourceId: referral.adId || referral.sourceId || '',
            sourceType: referral.sourceType || '',
            sourceUrl: referral.sourceUrl || '',
            headline: referral.headline || '',
            body: referral.body || '',
            ctwaClid: referral.ctwaClid || '',
            mediaUrl: contextMediaUrl,
            mediaType: contextMediaType,
          },
        }
      : {}),
    // Número por el que entró (para responder por el mismo, aun sin enlazar la conv).
    whatsappAccount: account?._id || null,
    deliveryStatus: 'delivered',
    });
  } catch (e) {
    // 11000 = otra ingesta del MISMO mensaje ganó la carrera. No es un error: el
    // mensaje ya está guardado y ya disparó lo que tenía que disparar.
    if (e && e.code === 11000) {
      console.warn('[chat] mensaje entrante duplicado descartado (externalId=%s)', externalId);
      return;
    }
    throw e;
  }
  conv.lastMessageAt = msg.createdAt;
  conv.lastMessagePreview = (finalBody || mediaPreviewText(mediaType, mediaName)).slice(0, 140);
  conv.lastMessageDirection = 'in';
  conv.lastInboundAt = msg.createdAt;
  // POR QUÉ NÚMERO entró: la ventana de 24h solo vale para ese número (Meta la
  // lleva por pareja número-contacto), así que sin esto no se puede saber si el
  // texto libre va a salir o lo va a rechazar.
  conv.lastInboundAccount = account?._id || null;
  conv.window24hExpiresAt = messaging.computeWhatsappWindowExpiresAt(msg.createdAt);
  conv.unreadCount = (conv.unreadCount || 0) + 1;
  if (conv.status === 'closed') conv.status = 'open';
  // SI EL CONTACTO DICE CÓMO SE LLAMA, el chat se llama así. Casi todos los chats
  // se veían con el apodo del perfil de WhatsApp ("Yo…!!!", emojis, el número
  // pelado) aunque la persona hubiera escrito su nombre en el primer mensaje; el
  // asesor abría el chat sin saber con quién hablaba. `contactNameFromText` es
  // deliberadamente desconfiada y devuelve '' ante la duda, y `applyContactName`
  // no deja que esto pise ni lo escrito a mano ni el nombre del Excel.
  if (finalBody) {
    const dicho = require('../utils/contactNameFromText').contactNameFromText(finalBody, {
      // Un mensaje que es SOLO un nombre ("Ana Pérez") se acepta únicamente
      // cuando el chat aún no tiene ninguno: es la respuesta a "¿cuál es tu nombre?".
      allowBare: !String(conv.contactName || '').trim(),
    });
    if (dicho) messaging.applyContactName(conv, dicho, { source: 'chat' });
  }
  await conv.save();
  emitToCallCenter('chat:message', { conversationId: conv._id, message: chatMedia.sanitizeMessageForSocket(msg) });

  const optedOut = await applyIncomingOptOut({ clinicId, conv, incomingText: finalBody });
  if (optedOut) return;
  const workflowEngine = require('../utils/workflowEngine');
  // Reanuda workflows que esperaban respuesta del paciente (p.ej. confirmar cita).
  await workflowEngine
    .resumeOnReply({ clinicId, patientId: conv.patient, phone: conv.phone, text: finalBody, interactiveReply })
    .catch(() => {});
  // Motor nuevo: disparadores de chat (inbound_message / keyword / new_conversation).
  await workflowEngine
    .enrollForChatMessage({
      clinicId,
      conversation: conv,
      patient: patient || (conv.patient ? { _id: conv.patient } : null),
      phone: conv.phone,
      text: finalBody,
      isNew,
      referral, // anuncio CTWA del que vino este mensaje (trigger 'ctwa_ad')
    })
    .catch(() => {});
  // Legacy MessageFlow (en deprecación): sigue atendiendo flujos ya existentes.
  await triggerFlows({ conv, clinicId, isNewConversation: isNew, incomingText: finalBody });
}

// Expuesto para que whatsappQrManager reutilice el mismo pipeline de ingesta.
exports.ingestExternalMessage = ingestExternalMessage;
// Texto de los mensajes que no son ni texto ni media (ubicación, contacto…).
exports.describeNonMediaMessage = describeNonMediaMessage;
// Salientes enviados desde el teléfono (número QR), fuera del sistema.
exports.ingestExternalOutbound = ingestExternalOutbound;
// Lo reutiliza el controller de llamadas: una llamada entrante debe vincularse
// al mismo paciente que un mensaje entrante del mismo número.
exports.findPatientForIncoming = findPatientForIncoming;
exports.normalizePhone = normalizePhone;

// Verificación GET para canales Meta (whatsapp/messenger/instagram).
// El proveedor envía hub.mode/hub.verify_token/hub.challenge.
const metaVerify = (channel) => async (req, res) => {
  const { clinicId } = req.params;
  try {
    const c = await getChannelConfig(clinicId, channel);
    const expected = c?.verifyToken;
    const mode = req.query['hub.mode'];
    const token = req.query['hub.verify_token'];
    const challenge = req.query['hub.challenge'];
    if (mode === 'subscribe' && token && token === expected) {
      return res.status(200).send(challenge);
    }
    return res.status(403).send('Verification failed');
  } catch {
    return res.status(500).send('Error');
  }
};

exports.webhookMessengerVerify = metaVerify('messenger');
exports.webhookInstagramVerify = metaVerify('instagram');

// Config global de WhatsApp (appSecret/verifyToken compartidos + clínica sede).
async function getWhatsappAppConfig() {
  const CallCenterWhatsappConfig = require('../models/CallCenterWhatsappConfig');
  return CallCenterWhatsappConfig.getSingleton();
}

// Verificación GET del webhook único de WhatsApp (todos los números Cloud API).
// El verifyToken es a nivel de app (config global), no por clínica.
exports.webhookWhatsappVerify = async (req, res) => {
  try {
    const cfg = await getWhatsappAppConfig();
    const expected = cfg?.cloudApi?.verifyToken;
    const mode = req.query['hub.mode'];
    const token = req.query['hub.verify_token'];
    const challenge = req.query['hub.challenge'];
    if (mode === 'subscribe' && token && token === expected) return res.status(200).send(challenge);
    return res.status(403).send('Verification failed');
  } catch {
    return res.status(500).send('Error');
  }
};

exports.webhookWhatsappReceive = async (req, res) => {
  try {
    const appCfg = await getWhatsappAppConfig();
    const { decryptSecret } = require('../utils/secretCrypto');
    const signature = verifyMetaSignature({
      rawBody: req.rawBody || req.body,
      signature: req.headers['x-hub-signature-256'],
      appSecret: appCfg?.cloudApi?.appSecret ? decryptSecret(appCfg.cloudApi.appSecret) : '',
    });
    if (!signature.ok) {
      return res.status(403).json({ message: 'Firma invalida', code: signature.reason });
    }
    // El call center es global: las conversaciones viven en la clínica ancla (auto).
    const clinicId = await require('../utils/callCenterClinic').resolveCallCenterClinicId();
    if (!clinicId) {
      return res.status(400).json({ message: 'No hay ninguna clínica registrada para el call center' });
    }
    const gateway = require('../utils/whatsappGateway');
    const entries = Array.isArray(req.body.entry) ? req.body.entry : [];
    let statusUpdates = 0;
    for (const entry of entries) {
      for (const change of entry.changes || []) {
        const value = change.value || {};
        // Cambios de plantilla (categoría/estado) notificados por Meta en tiempo real.
        if (change.field === 'message_template_status_update' || change.field === 'template_category_update') {
          // eslint-disable-next-line no-await-in-loop
          await require('./messageTemplateController')
            .handleTemplateWebhook(clinicId, change.field, value)
            .catch((e) => console.error('[whatsapp webhook template]', e.message));
          continue;
        }
        // Salud del canal: Meta avisa si la calidad del número cae (spam/bloqueos)
        // o si cambia el límite diario de mensajería.
        if (change.field === 'phone_number_quality_update') {
          // eslint-disable-next-line no-await-in-loop
          await require('../utils/whatsappQuality')
            .handleQualityWebhook(clinicId, value)
            .catch((e) => console.error('[whatsapp webhook quality]', e.message));
          continue;
        }
        // Identifica POR CUÁL número (global) llegó el evento, vía phone_number_id.
        // eslint-disable-next-line no-await-in-loop
        const account = await gateway.getCloudAccountByPhoneNumberId(value.metadata?.phone_number_id);
        // Llamadas de voz (Calling API): señalización WebRTC + fin de llamada.
        if (change.field === 'calls') {
          // eslint-disable-next-line no-await-in-loop
          await require('./callController')
            .handleCallWebhook(clinicId, value, account)
            .catch((e) => console.error('[whatsapp webhook calls]', e.message));
          continue;
        }
        if (Array.isArray(value.statuses) && value.statuses.length) {
          // eslint-disable-next-line no-await-in-loop
          statusUpdates += await processMetaStatuses(clinicId, value.statuses);
        }
        const contact = (value.contacts || [])[0] || {};
        for (const m of value.messages || []) {
          // Media entrante: imagen/audio/video/documento/sticker.
          const media = m.image
            ? { type: 'image', id: m.image.id, caption: m.image.caption || '' }
            : m.audio
            ? { type: 'audio', id: m.audio.id }
            : m.video
            ? { type: 'video', id: m.video.id, caption: m.video.caption || '' }
            : m.document
            ? {
                type: 'document',
                id: m.document.id,
                // El nombre del archivo va aparte (se pinta como tarjeta); el
                // caption solo si el usuario escribió un pie de verdad.
                caption: m.document.caption || '',
                filename: m.document.filename || '',
              }
            : m.sticker
            ? { type: 'sticker', id: m.sticker.id }
            : null;
          // Respuesta interactiva: botón interactivo, lista, o botón de respuesta
          // rápida de plantilla (llega como m.button con payload). El id/payload
          // permite etiquetar interés (CRO) sin depender del texto visible.
          const reply = m.interactive?.button_reply || m.interactive?.list_reply || null;
          const interactiveReply = reply
            ? {
                id: reply.id || '',
                title: reply.title || '',
                type: m.interactive?.list_reply ? 'list_reply' : 'button_reply',
              }
            : m.button
            ? { id: m.button.payload || '', title: m.button.text || '', type: 'button_reply' }
            : null;
          // Atribución click-to-WhatsApp (anuncios Meta): solo viene en el 1er
          // mensaje tras tocar el anuncio y SOLO en números Cloud API. Se registra
          // en el log para poder auditar que llega y comparar el ID del anuncio
          // (source_id) con el configurado en el disparador ctwa_ad.
          const referral = m.referral
            ? {
                adId: m.referral.source_id || '',
                campaign: m.referral.headline || m.referral.body || '',
                ctwaClid: m.referral.ctwa_clid || '',
                // Detalle completo para mostrar en el chat de qué anuncio vino.
                headline: m.referral.headline || '',
                body: m.referral.body || '',
                sourceUrl: m.referral.source_url || '',
                sourceType: m.referral.source_type || '',
              }
            : null;
          if (m.referral) {
            console.log(
              '[ctwa_ad] mensaje desde anuncio — source_id=%s source_type=%s ctwa_clid=%s de %s',
              m.referral.source_id || '(vacío)',
              m.referral.source_type || '(sin tipo)',
              m.referral.ctwa_clid || '(sin clid)',
              m.from
            );
          }
          // eslint-disable-next-line no-await-in-loop
          await ingestExternalMessage({
            clinicId,
            channel: 'whatsapp',
            account,
            phone: m.from,
            externalUserId: m.from,
            body: m.text?.body || m.button?.text || reply?.title || describeNonMediaMessage(m),
            interactiveReply,
            media,
            contactName: contact.profile?.name || '',
            externalId: m.id,
            // Cita: wamid del mensaje al que el contacto respondió (si respondió a uno).
            contextId: m.context?.id || '',
            referral,
          });
        }
      }
    }
    res.status(200).json({ ok: true, statusUpdates });
  } catch (err) {
    console.error('[whatsapp webhook]', err);
    res.status(500).json({ message: 'Error', error: err.message });
  }
};

exports.webhookMessengerReceive = async (req, res) => {
  try {
    const { clinicId } = req.params;
    const signature = await validateMetaWebhookRequest(req, clinicId, 'messenger');
    if (!signature.ok) {
      console.error('[messenger webhook] firma invalida:', signature.reason);
      return res.status(403).json({ message: 'Firma invalida', code: signature.reason });
    }
    const entries = Array.isArray(req.body.entry) ? req.body.entry : [];
    let processed = 0;
    for (const entry of entries) {
      for (const event of entry.messaging || []) {
        if (event.message?.is_echo || String(event.sender?.id || '') === String(entry.id || '')) continue;
        const senderId = event.sender?.id;
        if (!senderId) continue;
        if (event.message?.text) {
          processed++;
          const existing = await Conversation.findOne({ clinic: clinicId, channel: 'messenger', externalUserId: senderId })
            .select('contactName contactNameEditedAt');
          let contactName = '';
          if (!existing?.contactName && !existing?.contactNameEditedAt) {
            const cfg = await getChannelConfig(clinicId, 'messenger');
            contactName = await fetchMessengerProfileName({
              senderId,
              encryptedPageAccessToken: cfg?.pageAccessToken,
            });
          }
          // eslint-disable-next-line no-await-in-loop
          await ingestExternalMessage({
            clinicId,
            channel: 'messenger',
            externalUserId: senderId,
            contactName,
            body: event.message.text,
            externalId: event.message.mid,
          });
        }
      }
    }
    console.log('[messenger webhook] entries:', entries.length, 'mensajes procesados:', processed);
    res.status(200).json({ ok: true });
  } catch (err) {
    console.error('[messenger webhook]', err);
    res.status(500).json({ message: 'Error', error: err.message });
  }
};

exports.webhookInstagramReceive = async (req, res) => {
  try {
    const { clinicId } = req.params;
    const signature = await validateMetaWebhookRequest(req, clinicId, 'instagram');
    if (!signature.ok) {
      console.error('[instagram webhook] firma invalida:', signature.reason);
      return res.status(403).json({ message: 'Firma invalida', code: signature.reason });
    }
    const ig = require('../utils/instagramInbound');
    const entries = Array.isArray(req.body.entry) ? req.body.entry : [];
    let processed = 0;
    for (const entry of entries) {
      for (const event of entry.messaging || []) {
        if (event.message?.is_echo || String(event.sender?.id || '') === String(entry.id || '')) continue;
        const senderId = event.sender?.id;
        if (!senderId) continue;
        // Tocó un anuncio y abrió el chat, pero aún no escribe: se guarda para su
        // primer mensaje (si no, ese chat no constaba como venido de un anuncio).
        if (!event.message) {
          ig.rememberReferral(senderId, event);
          continue;
        }
        if (event.message.is_deleted) continue;
        const parts = ig.parseInstagramEvent(event, { pendingReferral: ig.takePendingReferral(senderId) });
        if (!parts.length) continue;
        // El webhook solo trae el IGSID: el nombre y el @usuario se piden a Meta
        // la primera vez (o si aún faltan), no en cada mensaje.
        // eslint-disable-next-line no-await-in-loop
        const existing = await Conversation.findOne({ clinic: clinicId, channel: 'instagram', externalUserId: senderId })
          .select('contactName contactNameEditedAt externalUsername');
        let profile = { name: '', username: '' };
        if (!existing?.externalUsername || (!existing?.contactName && !existing?.contactNameEditedAt)) {
          // eslint-disable-next-line no-await-in-loop
          const cfg = await getChannelConfig(clinicId, 'instagram');
          // eslint-disable-next-line no-await-in-loop
          profile = await fetchInstagramProfile({ senderId, encryptedPageAccessToken: cfg?.pageAccessToken });
        }
        for (let i = 0; i < parts.length; i++) {
          const part = parts[i];
          processed++;
          // eslint-disable-next-line no-await-in-loop
          await ingestExternalMessage({
            clinicId,
            channel: 'instagram',
            externalUserId: senderId,
            contactName: instagramDisplayName(profile),
            externalUsername: profile.username,
            body: part.body,
            media: part.media,
            referral: part.referral,
            // Varias fotos en un mismo mensaje: cada una es una burbuja con su id.
            externalId: i === 0 ? event.message.mid : `${event.message.mid}_${i}`,
            contextId: i === 0 ? event.message.reply_to?.mid || '' : '',
          });
        }
      }
    }
    console.log('[instagram webhook] entries:', entries.length, 'mensajes procesados:', processed);
    res.status(200).json({ ok: true });
  } catch (err) {
    console.error('[instagram webhook]', err);
    res.status(500).json({ message: 'Error', error: err.message });
  }
};

// TikTok: no hay handshake de verify token como en Meta (el webhook se registra
// por API, ver utils/tiktokMessaging.registerWebhook). El GET solo confirma que
// la URL responde.
exports.webhookTiktokVerify = (req, res) => res.status(200).send('ok');

// TikTok: vuelta de la pantalla de permisos (ventana emergente abierta desde
// Configuración → TikTok). Pública: llega el navegador redirigido por TikTok;
// la sede sale del `state` firmado. Canjea el código por los tokens.
exports.tiktokOauthCallback = async (req, res) => {
  const { callbackHtml } = require('../utils/social/oauth');
  const reply = (ok, message) => res.status(ok ? 200 : 400).type('html').send(callbackHtml({ ok, network: 'tiktok-chat', message }));
  let state;
  try {
    state = require('jsonwebtoken').verify(String(req.query.state || ''), process.env.JWT_SECRET);
  } catch {
    state = null;
  }
  if (!state || state.p !== 'tiktok_chat_oauth') {
    return reply(false, 'El enlace caducó o no es válido. Vuelve a pulsar «Conectar cuenta de TikTok».');
  }
  const authCode = req.query.auth_code || req.query.code;
  if (!authCode) {
    return reply(false, String(req.query.error_description || req.query.error || 'TikTok no devolvió el código de autorización.'));
  }
  try {
    await require('../utils/tiktokMessaging').exchangeAuthCode(state.c, { authCode: String(authCode), redirectUri: state.r });
    return reply(true, 'La cuenta de TikTok quedó conectada a la bandeja.');
  } catch (err) {
    return reply(false, `TikTok: ${err.message}`);
  }
};

// TikTok: recepción. Cada aviso llega firmado (TikTok-Signature) con el App
// Secret; sin firma válida no entra nada. Se responde 200 enseguida (TikTok lo
// exige y reintenta hasta 72 h si no) y se procesa después.
exports.webhookTiktokReceive = async (req, res) => {
  const { clinicId } = req.params;
  const tiktok = require('../utils/tiktokMessaging');
  let cfg;
  try {
    cfg = await getChannelConfig(clinicId, 'tiktok');
  } catch (err) {
    console.error('[tiktok webhook]', err);
    return res.status(500).json({ message: 'Error' });
  }
  const { decryptSecret } = require('../utils/secretCrypto');
  const check = tiktok.verifySignature({
    rawBody: req.rawBody || JSON.stringify(req.body || {}),
    header: req.headers['tiktok-signature'],
    secret: cfg?.appSecret ? decryptSecret(cfg.appSecret) : '',
  });
  if (!check.ok) {
    console.warn('[tiktok webhook] aviso rechazado clinic=%s: %s', clinicId, check.reason);
    // Queda a la vista en Configuración → TikTok para poder diagnosticarlo.
    CallCenterConfig.updateOne(
      { clinic: clinicId },
      { $set: { 'tiktok.lastEventAt': new Date(), 'tiktok.lastEventError': `Aviso rechazado: ${check.reason}` } }
    ).catch(() => {});
    return res.status(401).json({ message: 'Invalid signature' });
  }
  res.status(200).json({ ok: true });
  if (!cfg?.enabled) return;
  tiktok.processWebhook(clinicId, req.body, ingestExternalMessage).catch((err) => {
    console.error('[tiktok webhook] error procesando el aviso:', err.message);
    CallCenterConfig.updateOne(
      { clinic: clinicId },
      { $set: { 'tiktok.lastEventError': String(err.message || err).slice(0, 300) } }
    ).catch(() => {});
  });
};

// =================== Métricas / supervisor ===================

// Una cita cuenta como asistida tanto si se marcó 'asistida' como si ya se
// 'completada' (el doctor la atendió): en ambos casos el paciente vino.
const ATTENDED_STATUSES = ['asistida', 'completada'];

/**
 * Rango de fechas del panel de Supervisión. `from`/`to` llegan como 'YYYY-MM-DD'
 * y se interpretan en hora de Ecuador (todo el sistema va en America/Guayaquil,
 * y el server fuerza TZ), de modo que "hoy" es el hoy del usuario y no el UTC.
 * Sin parámetros no filtra: devuelve el histórico completo.
 */
function statsDateRange(query) {
  const parse = (v, endOfDay) => {
    const m = String(v || '').match(/^(\d{4})-(\d{2})-(\d{2})$/);
    if (!m) return null;
    const [, y, mo, d] = m;
    return new Date(
      Number(y), Number(mo) - 1, Number(d),
      ...(endOfDay ? [23, 59, 59, 999] : [0, 0, 0, 0])
    );
  };
  const from = parse(query.from, false);
  const to = parse(query.to, true);
  if (!from && !to) return null;
  return { ...(from ? { $gte: from } : {}), ...(to ? { $lte: to } : {}) };
}

/**
 * Cuántos días como mucho se listan "en blanco" (turno sin actividad). Más allá
 * de eso el panel solo enseña los días con mensajes: con un rango de un año y
 * ocho asesores serían miles de filas vacías que no dicen nada.
 */
const AGENT_ACTIVITY_MAX_DAYS = 62;

/** Días 'YYYY-MM-DD' entre dos fechas, ambas incluidas. `null` si son demasiados. */
function expandDayKeys(fromKey, toKey, max) {
  const parse = (v) => {
    const m = String(v || '').match(/^(\d{4})-(\d{2})-(\d{2})$/);
    return m ? Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])) : null;
  };
  const from = parse(fromKey);
  const to = parse(toKey);
  if (from === null || to === null || to < from) return null;
  if ((to - from) / 86400000 + 1 > max) return null;
  const out = [];
  for (let cur = from; cur <= to; cur += 86400000) {
    out.push(new Date(cur).toISOString().slice(0, 10));
  }
  return out;
}

/**
 * GET /api/chats/agent-activity
 *
 * «¿Están cumpliendo el horario?», por asesor y por DÍA: a qué hora salió su primer
 * mensaje, a qué hora el último, cuántos chats atendió a mano y cuántos mensajes
 * escribió — todo contra el turno configurado en Config. Call Center.
 *
 * Qué cuenta como "escrito por la persona" (y qué no):
 *  · saliente de verdad: `direction:'out'` y `kind:'message'` (los chips internos
 *    de evento no son mensajes que reciba nadie),
 *  · con autor: `sentBy`. Lo automático no lleva autor,
 *  · `isAutoReply:false` — fuera workflows, campañas y respuestas automáticas,
 *  · `isBroadcast:false` — una difusión a 300 chats no es atender 300 chats.
 *
 * Los mensajes escritos DESDE EL TELÉFONO en un número QR (`origin:'phone'`) no
 * pasan por el sistema y no traen autor: no se pueden atribuir a nadie y quedan
 * fuera de la cuenta. El panel lo advierte.
 *
 * Los días en los que el asesor TENÍA turno y no escribió nada salen igual, con la
 * fila vacía: son justo los que hay que ver.
 */
exports.getAgentActivity = async (req, res) => {
  try {
    const clinicOid = new mongoose.Types.ObjectId(req.clinicId);
    const range = statsDateRange(req.query);
    // Margen de cortesía antes de dar un día por "entró tarde".
    const toleranceMinutes = Math.max(0, Number(req.query.toleranceMinutes) || 10);

    /**
     * MENSAJES POR FRANJA. El resumen del día solo sabe el primero y el último
     * del día, y con eso el turno se mira como un bloque de la primera franja a
     * la última — el hueco del almuerzo queda dentro. Quien trabaja de 08:00 a
     * 12:00 y de 14:00 a 18:00 aparecía cumpliendo aunque escribiera a las 13:00,
     * y quien solo hace tardes no salía tarde por escribir a las 09:00.
     *
     * Aquí se cuentan los mensajes por tramos de 15 minutos (las franjas se
     * configuran en horas y cuartos), que es lo que permite decir después
     * cuántos cayeron DENTRO de sus franjas y cuántos fuera.
     *
     * El resumen del día se arma sumando los tramos: antes eran dos lecturas
     * iguales de todos los mensajes del período, una detrás de otra.
     */
    const tramos = await Message.aggregate([
      {
        $match: {
          clinic: clinicOid,
          kind: 'message',
          direction: 'out',
          // Con autor. Escrito así para que use el índice parcial de Message.
          sentBy: { $type: 'objectId' },
          isAutoReply: { $ne: true },
          isBroadcast: { $ne: true },
          ...(range ? { createdAt: range } : {}),
        },
      },
      {
        $group: {
          _id: {
            agent: '$sentBy',
            day: dayKey('$createdAt'),
            // Minuto del día en hora de Ecuador, redondeado a 15.
            tramo: {
              $floor: {
                $divide: [
                  {
                    $add: [
                      { $multiply: [{ $hour: { date: '$createdAt', timezone: TZ_EC } }, 60] },
                      { $minute: { date: '$createdAt', timezone: TZ_EC } },
                    ],
                  },
                  15,
                ],
              },
            },
          },
          messages: { $sum: 1 },
          firstAt: { $min: '$createdAt' },
          lastAt: { $max: '$createdAt' },
          chats: { $addToSet: '$conversation' },
        },
      },
    ]);

    // agente|día → [{ minuto, messages }]
    const tramosPorDia = new Map();
    const resumenPorDia = new Map();
    for (const t of tramos) {
      const k = `${String(t._id.agent)}|${t._id.day}`;
      const dia = resumenPorDia.get(k)
        || { agent: t._id.agent, day: t._id.day, firstAt: t.firstAt, lastAt: t.lastAt, messages: 0, chats: new Set() };
      if (t.firstAt < dia.firstAt) dia.firstAt = t.firstAt;
      if (t.lastAt > dia.lastAt) dia.lastAt = t.lastAt;
      dia.messages += t.messages;
      // Un chat con veinte mensajes es UN chat atendido, aunque caigan en tramos distintos.
      for (const c of t.chats) dia.chats.add(String(c));
      resumenPorDia.set(k, dia);
      if (!tramosPorDia.has(k)) tramosPorDia.set(k, []);
      tramosPorDia.get(k).push({ minuto: t._id.tramo * 15, messages: t.messages });
    }

    const activity = [...resumenPorDia.values()].map((d) => ({ ...d, chats: d.chats.size }));

    // Los asesores del call center + cualquiera que haya escrito en el periodo
    // (un admin que entra a responder también sale en el panel).
    const activeIds = [...new Set(activity.map((a) => String(a.agent)))];
    const users = await User.find({
      $or: [
        ...(activeIds.length ? [{ _id: { $in: activeIds } }] : []),
        { active: true, clinics: { $elemMatch: { clinic: clinicOid, role: 'call_center' } } },
      ],
    })
      .select('name email callCenterSchedule')
      .lean();
    const userById = new Map(users.map((u) => [String(u._id), u]));

    const dayKeys = expandDayKeys(req.query.from, req.query.to, AGENT_ACTIVITY_MAX_DAYS);
    const scheduleDaysOmitted = dayKeys === null;

    const byKey = new Map();
    const keyOf = (agentId, day) => `${agentId}|${day}`;

    // 1) Lo que realmente se escribió.
    for (const row of activity) {
      const agentId = String(row.agent);
      byKey.set(keyOf(agentId, row.day), {
        day: row.day,
        agentId,
        agentName: userById.get(agentId)?.name || 'Usuario eliminado',
        firstAt: row.firstAt,
        lastAt: row.lastAt,
        manualChats: row.chats,
        manualMessages: row.messages,
      });
    }

    // 2) Los días de turno sin actividad (solo si el rango es manejable).
    if (dayKeys) {
      for (const user of users) {
        for (const day of dayKeys) {
          if (!shiftForDay(user.callCenterSchedule, day)) continue;
          const key = keyOf(String(user._id), day);
          if (byKey.has(key)) continue;
          byKey.set(key, {
            day,
            agentId: String(user._id),
            agentName: user.name,
            firstAt: null,
            lastAt: null,
            manualChats: 0,
            manualMessages: 0,
          });
        }
      }
    }

    const rows = [...byKey.values()].map((row) => {
      const shift = shiftForDay(userById.get(row.agentId)?.callCenterSchedule, row.day);
      const out = {
        ...row,
        shift: shift
          ? {
            start: shift.start,
            end: shift.end,
            // Las franjas REALES del día, no solo el bloque de la primera a la
            // última: es lo que distingue 08–12 y 14–18 de un 08–18 corrido.
            intervals: shift.intervals.map((i) => ({ start: i.start, end: i.end })),
          }
          : null,
        lateMinutes: null,
        earlyLeaveMinutes: null,
        // Mensajes escritos fuera de sus franjas (almuerzo, antes de entrar,
        // después de salir). Sin horario configurado no se puede decir nada.
        outOfShiftMessages: shift ? mensajesFueraDeFranja(tramosPorDia.get(keyOf(row.agentId, row.day)), shift) : null,
        // Tenía turno y no escribió ni un mensaje en todo el día.
        absent: !!shift && row.manualMessages === 0,
      };
      if (shift && row.firstAt && row.lastAt) {
        // En un turno nocturno el reloj sigue corriendo después de medianoche.
        const first = ecMinutesOfDay(row.firstAt);
        const last = ecMinutesOfDay(row.lastAt);
        const firstAdj = shift.overnight && first < shift.startMinutes ? first + 1440 : first;
        const lastAdj = shift.overnight && last < shift.startMinutes ? last + 1440 : last;
        out.lateMinutes = Math.max(0, firstAdj - shift.startMinutes);
        out.earlyLeaveMinutes = Math.max(0, shift.endMinutes - lastAdj);
      }
      return out;
    });

    // Día más reciente primero; dentro del día, por asesor.
    rows.sort((a, b) => (a.day === b.day ? a.agentName.localeCompare(b.agentName) : b.day.localeCompare(a.day)));

    // Resumen por asesor del periodo entero.
    const totalsByAgent = new Map();
    for (const row of rows) {
      const acc = totalsByAgent.get(row.agentId) || {
        agentId: row.agentId,
        agentName: row.agentName,
        manualChats: 0,
        manualMessages: 0,
        activeDays: 0,
        scheduledDays: 0,
        absentDays: 0,
        lateDays: 0,
        lateMinutes: 0,
      };
      acc.manualChats += row.manualChats;
      acc.manualMessages += row.manualMessages;
      if (row.manualMessages > 0) acc.activeDays += 1;
      if (row.shift) acc.scheduledDays += 1;
      if (row.absent) acc.absentDays += 1;
      if (row.lateMinutes > toleranceMinutes) {
        acc.lateDays += 1;
        acc.lateMinutes += row.lateMinutes;
      }
      totalsByAgent.set(row.agentId, acc);
    }
    const totals = [...totalsByAgent.values()].sort((a, b) => b.manualChats - a.manualChats);

    res.json({
      range: { from: req.query.from || '', to: req.query.to || '' },
      toleranceMinutes,
      rows,
      totals,
      // El panel lo dice en pantalla: sin esto, un rango largo parecería "nadie
      // faltó nunca" cuando en realidad no se calcularon las ausencias.
      scheduleDaysOmitted,
      maxScheduleDays: AGENT_ACTIVITY_MAX_DAYS,
    });
  } catch (err) {
    res.status(500).json({ message: 'Error al obtener la actividad por agente', error: err.message });
  }
};

exports.getStats = async (req, res) => {
  try {
    const clinicOid = new mongoose.Types.ObjectId(req.clinicId);
    const range = statsDateRange(req.query);
    // El rango filtra por creación de la conversación: el panel mide el trabajo
    // sobre los chats que ENTRARON en el periodo.
    const match = { clinic: clinicOid, ...(range ? { createdAt: range } : {}) };

    // Tiempo de primera respuesta (promedio) por agente + SLA (conversaciones sin
    // responder cuyo último mensaje es entrante y lleva más del umbral abierto).
    const SLA_MINUTES = Number(req.query.slaMinutes || 60);
    const slaCutoff = new Date(Date.now() - SLA_MINUTES * 60000);

    // `funnel`, no `opportunities`: ese nombre es el del módulo de etapas.
    const [byStatus, funnel, featuredCount, byAgent, firstResponses, unanswered, appointmentsByAgent] = await Promise.all([
      Conversation.aggregate([
        { $match: match },
        { $group: { _id: '$status', count: { $sum: 1 } } },
      ]),
      // Embudo: UNA FILA POR OPORTUNIDAD, no por conversación. Agrupaba por el
      // espejo legacy `opportunity.stage`, que solo refleja la ÚLTIMA del chat:
      // un chat con tres oportunidades en tres etapas contaba como una sola, y el
      // número de "agendados" no cuadraba con la página de Oportunidades (que sí
      // cuenta por el array). Misma regla de aplanado en utils/opportunities.js.
      Conversation.aggregate([
        { $match: match },
        { $addFields: { _opps: opportunities.AGG_FLATTEN } },
        { $unwind: '$_opps' },
        { $group: { _id: '$_opps.stage', count: { $sum: 1 }, value: { $sum: '$_opps.expectedValue' } } },
      ]),
      Conversation.countDocuments({ ...match, isFeatured: true }),
      // Ojo: NO se filtra por assignedTo. Los chats SIN ASIGNAR salen agrupados en
      // su propia fila: son justo los que nadie responde, y ocultarlos hacía que
      // la tabla no cuadrara con el indicador de "sin responder".
      Conversation.aggregate([
        { $match: match },
        {
          $group: {
            _id: '$assignedTo',
            total: { $sum: 1 },
            open: { $sum: { $cond: [{ $eq: ['$status', 'open'] }, 1, 0] } },
            // Esperando respuesta: chat abierto cuyo ÚLTIMO mensaje es del paciente.
            unanswered: {
              $sum: {
                $cond: [
                  { $and: [{ $eq: ['$status', 'open'] }, { $eq: ['$lastMessageDirection', 'in'] }] },
                  1,
                  0,
                ],
              },
            },
          },
        },
        { $lookup: { from: 'users', localField: '_id', foreignField: '_id', as: 'user' } },
        { $unwind: { path: '$user', preserveNullAndEmptyArrays: true } },
        {
          $project: {
            _id: 1,
            name: { $ifNull: ['$user.name', 'Sin asignar'] },
            email: '$user.email',
            total: 1,
            open: 1,
            unanswered: 1,
          },
        },
        { $sort: { total: -1 } },
      ]),
      Conversation.find({ ...match, firstResponseAt: { $ne: null } })
        .select('assignedTo firstResponseBy createdAt firstResponseAt')
        .lean(),
      Conversation.countDocuments({
        ...match,
        status: 'open',
        lastMessageDirection: 'in',
        lastMessageAt: { $lt: slaCutoff },
      }),
      // Citas nacidas de un chat, por agente que las creó. Se filtran por el chat
      // (`conversation`), no por Appointment.clinic: una cita del call center puede
      // agendarse en OTRA sucursal y se perdería al filtrar por clínica.
      Appointment.aggregate([
        {
          $match: {
            conversation: { $ne: null },
            ...(range ? { createdAt: range } : {}),
          },
        },
        {
          $lookup: {
            from: 'conversations',
            localField: 'conversation',
            foreignField: '_id',
            // Solo se comprueba que el chat sea de este CRM: sin esto la base
            // cargaba cada conversación entera.
            pipeline: [{ $match: { clinic: clinicOid } }, { $project: { _id: 1 } }],
            as: 'conv',
          },
        },
        { $match: { 'conv.0': { $exists: true } } },
        {
          $group: {
            _id: '$createdBy',
            created: { $sum: 1 },
            attended: { $sum: { $cond: [{ $in: ['$status', ATTENDED_STATUSES] }, 1, 0] } },
          },
        },
      ]),
    ]);

    // Promedio por el agente que REALMENTE dio la primera respuesta. En chats
    // antiguos (sin firstResponseBy) se usa assignedTo como respaldo. Cuando el
    // asesor tiene turno configurado se descuentan noches/días libres; si no,
    // se conserva el cálculo histórico 24/7.
    const responseUserIds = [...new Set(firstResponses
      .map((c) => String(c.firstResponseBy || c.assignedTo || ''))
      .filter(Boolean))];
    const responseUsers = responseUserIds.length
      ? await User.find({ _id: { $in: responseUserIds } }).select('name callCenterSchedule').lean()
      : [];
    const responseUserMap = new Map(responseUsers.map((u) => [String(u._id), u]));
    const responseGroups = new Map();
    for (const conv of firstResponses) {
      const agentId = String(conv.firstResponseBy || conv.assignedTo || 'unassigned');
      const agent = responseUserMap.get(agentId);
      const elapsed = workingMsBetween(conv.createdAt, conv.firstResponseAt, agent?.callCenterSchedule);
      const current = responseGroups.get(agentId) || {
        _id: agentId === 'unassigned' ? null : agentId,
        name: agent?.name || 'Sin asignar',
        totalMs: 0,
        count: 0,
        scheduleApplied: agent?.callCenterSchedule?.enabled === true,
      };
      current.totalMs += elapsed;
      current.count += 1;
      responseGroups.set(agentId, current);
    }
    const responseTimes = [...responseGroups.values()]
      .map(({ totalMs, ...row }) => ({ ...row, avgMinutes: Math.round((totalMs / row.count / 60000) * 10) / 10 }))
      .sort((a, b) => a.avgMinutes - b.avgMinutes);

    // Las citas se cuelgan del agente en la tabla "Por agente". Un agente puede
    // haber creado citas sin tener chats asignados (tomó un chat de otro), así
    // que las filas que no existan en byAgent se añaden al final.
    const apptByAgent = new Map(appointmentsByAgent.map((a) => [String(a._id), a]));
    const rows = byAgent.map((a) => {
      // La fila "Sin asignar" tiene _id null y nunca casa con un createdBy.
      const appt = a._id ? apptByAgent.get(String(a._id)) : null;
      if (a._id) apptByAgent.delete(String(a._id));
      return { ...a, appointmentsCreated: appt?.created || 0, appointmentsAttended: appt?.attended || 0 };
    });
    if (apptByAgent.size) {
      const extra = await User.find({ _id: { $in: [...apptByAgent.keys()] } }).select('name email');
      for (const u of extra) {
        const appt = apptByAgent.get(String(u._id));
        rows.push({
          _id: u._id,
          name: u.name,
          email: u.email,
          total: 0,
          open: 0,
          appointmentsCreated: appt?.created || 0,
          appointmentsAttended: appt?.attended || 0,
          unanswered: 0,
        });
      }
    }

    const appointments = appointmentsByAgent.reduce(
      (acc, a) => ({ created: acc.created + a.created, attended: acc.attended + a.attended }),
      { created: 0, attended: 0 }
    );

    res.json({
      byStatus,
      opportunities: funnel,
      featuredCount,
      byAgent: rows,
      responseTimes,
      appointments,
      range: { from: req.query.from || '', to: req.query.to || '' },
      sla: { thresholdMinutes: SLA_MINUTES, unanswered },
    });
  } catch (err) {
    res.status(500).json({ message: 'Error al obtener estadísticas', error: err.message });
  }
};

/**
 * POST /api/chats/:id/appointment
 * Crea una cita a partir de una conversación. Requiere que conv.patient esté vinculado.
 * Body: { date, startTime, reason?, services?: [{product, quantity?}], clinic? }
 */
/**
 * Registra un paciente en el sistema a partir del contacto de la conversación
 * y lo vincula a la conversación. Si ya existe un paciente con la misma cédula
 * o teléfono, lo reutiliza.
 */
exports.registerPatientFromChat = async (req, res) => {
  try {
    const conv = await Conversation.findOne({ _id: req.params.id, clinic: req.clinicId });
    if (!conv) return res.status(404).json({ message: 'Conversación no encontrada' });
    if (conv.patient) {
      const existing = await Patient.findById(conv.patient);
      if (existing) {
        // Volver a pasar por el alta de un chat YA vinculado tampoco puede
        // dejar el apodo del perfil de WhatsApp: si la ficha tiene nombre real
        // y el chat no lo muestra, se corrige aquí.
        if (
          messaging.applyContactName(
            conv,
            `${existing.firstName || ''} ${existing.lastName || ''}`.trim(),
            { source: 'contact' }
          )
        ) {
          await conv.save();
        }
        return res.json({ patient: existing, conversation: await conversationPayload(conv) });
      }
    }

    const { firstName, lastName, cedula, gender, email, address } = req.body;
    // Nombre, apellido y género DEJARON DE SER OBLIGATORIOS (misma regla que en
    // el alta desde Clientes): al contacto de un chat muchas veces se le conoce
    // solo por el nombre que trae de WhatsApp, y exigir los tres empujaba a
    // rellenarlos a ojo. El género va a `undefined` y no a '' porque el enum del
    // modelo no admite la cadena vacía.
    //
    // `gender` sigue aceptándose aunque el modal del call center ya no lo
    // pregunte —pide CORREO y DIRECCIÓN, que es lo que el contacto da por el
    // chat—: el campo no desapareció del paciente, solo de este formulario.

    // `conv.phone` SOLO es un teléfono real en WhatsApp: en Messenger/Instagram es
    // el identificador interno del contacto (PSID/IGSID) — Meta no comparte el
    // teléfono real ahí. Para poder vincular este chat con el WhatsApp del mismo
    // contacto (y que las respuestas futuras se reconozcan solas por teléfono,
    // ver findPatientForIncoming/ingestExternalMessage), el agente tiene que
    // escribirlo a mano en ese caso.
    const isWhatsapp = (conv.channel || 'whatsapp') === 'whatsapp';
    const enteredPhone = String(req.body.phone || '').replace(/[^\d]/g, '');
    const phone = isWhatsapp ? (conv.phone || enteredPhone) : enteredPhone;
    if (!isWhatsapp && !phone) {
      return res.status(400).json({
        message: `Este chat es de ${conv.channel === 'instagram' ? 'Instagram' : 'Messenger'}: escribe el teléfono real del contacto para poder vincularlo con su WhatsApp.`,
      });
    }
    let patient = null;
    if (cedula) patient = await Patient.findOne(patientIdentificationFilter(cedula));
    if (!patient && phone) {
      // Principal, WhatsApp u otro número suyo (el celular que cambió).
      patient = await findPatientByAnyPhone(phone);
    }
    if (!patient && !req.body.confirmSameName) {
      /**
       * ¿ESTE NOMBRE YA ES DE OTRA PERSONA CON OTRO TELÉFONO? (sep-2026)
       *
       * Caso real: una asesora llevaba dos chats a la vez, registró a «DEYSI
       * MABEL RUIZ MIRANDA» en el suyo y, tres minutos después, pegó ese mismo
       * nombre al registrar el chat de OTRA paciente. Salió una segunda Deysi con
       * el teléfono y el correo de la otra; recepción ya no encontraba a la
       * paciente de verdad por su número y le abrió una tercera ficha. Nada de
       * eso se ve hasta que alguien busca a la paciente y le salen dos chats.
       *
       * No se prohíbe —hay homónimos—, se PREGUNTA: el cliente enseña a quién se
       * parece y vuelve a llamar con `confirmSameName: true`.
       */
      const nombreAlta = `${firstName || ''} ${lastName || ''}`.trim();
      const { nameSearchFilter, palabrasDe } = require('../utils/nameSearch');
      const filtroNombre = nombreAlta ? nameSearchFilter(nombreAlta, ['firstName', 'lastName']) : null;
      if (filtroNombre) {
        const clave = (p) => palabrasDe(`${p.firstName || ''} ${p.lastName || ''}`).sort().join(' ');
        const buscada = palabrasDe(nombreAlta).sort().join(' ');
        const cola = phone ? phone.slice(-9) : '';
        const tocayos = (
          await Patient.find({ ...filtroNombre, active: { $ne: false }, mergedInto: null })
            .select('firstName lastName phone whatsapp otherPhones createdAt')
            .limit(20)
            .lean()
        ).filter((p) => {
          if (clave(p) !== buscada) return false;
          const suyos = [p.phone, p.whatsapp, ...(p.otherPhones || [])]
            .map((t) => String(t || '').replace(/\D/g, '')).filter(Boolean);
          // Con el mismo teléfono no es otra persona: es ella (y no llegaría aquí).
          return !cola || !suyos.some((t) => t.slice(-9) === cola);
        });
        if (tocayos.length) {
          return res.status(409).json({
            code: 'SAME_NAME_OTHER_PHONE',
            message: `Ya hay ${tocayos.length > 1 ? `${tocayos.length} pacientes registrados` : 'un paciente registrado'} como «${nombreAlta}» con otro teléfono.`,
            // El cliente ofrece, por cada uno, «es esta persona: vincular el chat»
            // (POST /chats/:id/link-patient): es lo que pasa cuando el paciente
            // cambió de número y escribe desde el nuevo.
            // Solo los 4 últimos dígitos: basta para reconocer el número y no
            // enseña el dato de contacto completo a quien no le toca.
            matches: tocayos.map((p) => ({
              _id: p._id,
              name: `${p.firstName || ''} ${p.lastName || ''}`.trim(),
              phoneTail: String(p.phone || p.whatsapp || '').replace(/\D/g, '').slice(-4),
              createdAt: p.createdAt,
            })),
          });
        }
      }
    }
    if (!patient) {
      patient = await Patient.create({
        clinic: req.clinicId,
        firstName: firstName || '',
        lastName: lastName || '',
        cedula: cedula || '',
        gender: gender || undefined,
        email: String(email || '').trim(),
        address: String(address || '').trim(),
        phone,
        whatsapp: phone,
        source: 'anuncio',
      });
    } else {
      /**
       * El paciente YA EXISTÍA (se encontró por cédula o por teléfono) y aquí no
       * se crea nada. Sin esto, el correo y la dirección que el agente acababa de
       * escribir se tiraban en silencio: se registraba el chat, se decía
       * «Paciente agregado» y el dato no estaba en ninguna parte.
       *
       * Solo se RELLENAN LOS HUECOS. Lo que el paciente ya tenía no se pisa: el
       * correo de su ficha puede ser el bueno y este el que dictó por el chat.
       */
      const huecos = {};
      if (email && !patient.email) huecos.email = String(email).trim();
      if (address && !patient.address) huecos.address = String(address).trim();
      if (Object.keys(huecos).length) {
        Object.assign(patient, huecos);
        await patient.save();
      }
    }
    conv.patient = patient._id;
    /**
     * EL NOMBRE DEL CHAT PASA A SER EL DEL PACIENTE.
     *
     * El que trae WhatsApp es el del PERFIL del contacto —apodos, emojis, «amor
     * a mis hijos»—; el agente acaba de escribir el nombre real en el alta y la
     * bandeja tiene que mostrar el de la ficha. Va por `applyContactName` con
     * rango 'contact' (el mismo del Excel importado): pisa al del perfil, queda
     * por debajo de lo escrito a mano en el panel y no toca nada si el paciente
     * se registró sin nombre.
     */
    messaging.applyContactName(
      conv,
      `${patient.firstName || ''} ${patient.lastName || ''}`.trim(),
      { source: 'contact' }
    );
    // Atribución: traspasa el origen del anuncio (click-to-WhatsApp) al paciente.
    if (conv.attribution?.adId && !patient.attribution?.adId) {
      patient.attribution = {
        ...(patient.attribution?.toObject ? patient.attribution.toObject() : patient.attribution || {}),
        utmCampaign: conv.attribution.campaign || '',
        adId: conv.attribution.adId,
        // ctwa_clid: matching fuerte para la Conversions API (Schedule/Purchase).
        ctwaClid: conv.attribution.ctwaClid || '',
        firstTouchAt: patient.attribution?.firstTouchAt || conv.createdAt || new Date(),
      };
      await patient.save();
    }
    await conv.save();
    // Vincula EN EL ACTO cualquier otro chat (whatsapp/messenger/instagram) que ya
    // tenga este mismo teléfono y aún no esté vinculado a nadie: así el agente ve
    // el hilo completo (pestañas de canal) sin esperar al PRÓXIMO mensaje entrante
    // por ese otro canal.
    if (phone) {
      await Conversation.updateMany(
        { clinic: req.clinicId, phone: { $regex: phone.slice(-9) + '$' }, patient: null, _id: { $ne: conv._id } },
        { $set: { patient: patient._id } }
      );
      // El nombre real también alcanza a los OTROS chats del mismo contacto
      // (Messenger/Instagram, un WhatsApp viejo): si siguieran con el apodo del
      // perfil, la pestaña de canal diría un nombre y la bandeja otro. Mismo
      // orden de prioridad que en el chat de arriba: pisa al del perfil, nunca a
      // lo escrito a mano.
      const nombrePaciente = `${patient.firstName || ''} ${patient.lastName || ''}`.trim();
      if (nombrePaciente) {
        await Conversation.updateMany(
          {
            clinic: req.clinicId,
            phone: { $regex: phone.slice(-9) + '$' },
            _id: { $ne: conv._id },
            contactNameEditedAt: null,
            contactNameSource: { $in: ['', 'profile', 'chat'] },
          },
          { $set: { contactName: nombrePaciente, contactNameSource: 'contact' } }
        );
      }
    }
    emitToClinic(req.clinicId, 'patient:created', { id: patient._id });
    emitToCallCenter('chat:updated', { id: conv._id });
    res.status(201).json({ patient, conversation: await conversationPayload(conv) });
  } catch (err) {
    res.status(500).json({ message: 'Error al registrar paciente', error: err.message });
  }
};

/**
 * El teléfono REAL de un chat, o '' si no lo hay: en Messenger/Instagram `phone`
 * es el id interno del contacto, y en un chat de número oculto (@lid) es el LID;
 * en ese caso vale el número que se le enlazó (`linkedPhone`).
 */
function telefonoRealDelChat(conv) {
  if ((conv.channel || 'whatsapp') !== 'whatsapp') return '';
  if (conv.linkedPhone) return conv.linkedPhone;
  const jid = String(conv.externalUserId || '');
  const esOculto = jid.endsWith('@lid')
    && String(conv.phone || '').replace(/\D/g, '') === jid.replace(/@lid$/, '').replace(/\D/g, '');
  return esOculto ? '' : String(conv.phone || '');
}

/**
 * POST /api/chats/:id/link-patient   { patientId, phone? }
 *
 * ASIGNAR ESTE CHAT A UN PACIENTE YA REGISTRADO, a mano (sep-2026).
 *
 * El caso: el paciente cambió de número y escribe desde el nuevo. El chat no lo
 * reconoce (el número no es el de su ficha) y el alta desde el chat choca con
 * «ya hay un paciente con ese nombre y otro teléfono»: la única salida era
 * abrirle una ficha duplicada o no poder agendarle.
 *
 * Aquí el agente dice «es este paciente» y:
 *   · el chat queda vinculado a su ficha (y con él, sus citas en el panel);
 *   · el número del chat se AÑADE a sus otros teléfonos —no pisa el principal:
 *     el viejo puede seguir siendo bueno—, así que la próxima vez que escriba
 *     desde ese número se le reconoce solo (ver findPatientByAnyPhone);
 *   · el nombre del chat pasa a ser el de la ficha, como en el alta.
 *
 * Si el chat ya estaba vinculado a OTRO paciente, se cambia (el cliente lo
 * confirma antes): es la forma de corregir un vínculo equivocado.
 */
exports.linkPatientToChat = async (req, res) => {
  try {
    const conv = await Conversation.findOne({ _id: req.params.id, clinic: req.clinicId });
    if (!conv) return res.status(404).json({ message: 'Conversación no encontrada' });
    const { patientId } = req.body || {};
    if (!patientId || !mongoose.Types.ObjectId.isValid(String(patientId))) {
      return res.status(400).json({ message: 'Escoge el paciente al que asignar este chat.' });
    }
    const patient = await Patient.findOne({ _id: patientId, active: { $ne: false } });
    if (!patient) return res.status(404).json({ message: 'No se encontró al paciente (¿está desactivado o fusionado?).' });

    // El número que se le suma: el del chat en WhatsApp; fuera de WhatsApp, el
    // que el agente escriba (opcional).
    const telefono = telefonoRealDelChat(conv) || String(req.body.phone || '').replace(/[^\d+]/g, '');
    const cola = colaTelefono(telefono);
    let numeroAgregado = false;
    if (cola.length >= 7) {
      const suyos = [patient.phone, patient.whatsapp, ...(patient.otherPhones || [])].map(colaTelefono);
      if (!suyos.includes(cola)) {
        if (!patient.phone && !patient.whatsapp) {
          // Sin ningún número: este pasa a ser el principal.
          patient.phone = telefono;
          patient.whatsapp = telefono;
        } else {
          patient.otherPhones = [...(patient.otherPhones || []), telefono];
        }
        numeroAgregado = true;
      }
    }

    const anterior = conv.patient ? String(conv.patient) : null;
    conv.patient = patient._id;
    messaging.applyContactName(
      conv,
      `${patient.firstName || ''} ${patient.lastName || ''}`.trim(),
      { source: 'contact' }
    );
    if (numeroAgregado) await patient.save();
    await conv.save();

    // Los otros chats sueltos del mismo número (Messenger con ese teléfono, un
    // WhatsApp viejo) quedan con el mismo paciente, igual que en el alta.
    if (cola.length >= 7) {
      await Conversation.updateMany(
        { clinic: req.clinicId, phone: { $regex: `${cola}$` }, patient: null, _id: { $ne: conv._id } },
        { $set: { patient: patient._id } }
      );
    }

    emitToClinic(req.clinicId, 'patient:updated', { id: patient._id });
    emitToCallCenter('chat:updated', { id: conv._id });
    res.json({
      patient: { _id: patient._id, firstName: patient.firstName, lastName: patient.lastName },
      numeroAgregado,
      cambiado: Boolean(anterior && anterior !== String(patient._id)),
      conversation: await conversationPayload(conv),
    });
  } catch (err) {
    res.status(500).json({ message: 'Error al asignar el chat al paciente', error: err.message });
  }
};

/**
 * LAS TANDAS DE UN MISMO CHAT, DE UNA EN UNA (oct-2026).
 *
 * El doble clic en un PC lento mandaba la misma tanda dos veces casi a la vez:
 * las dos pasaban la comprobación de cita repetida antes de que ninguna hubiera
 * escrito, y el paciente salía dos veces en la agenda. En fila, la segunda ya
 * ve la cita de la primera y se rechaza como repetida.
 */
exports.createAppointmentFromChat = (req, res) =>
  require('../utils/candadoEnProceso').conCandado(
    `chat-citas:${req.params.id}`,
    () => crearCitasDesdeChat(req, res)
  );

async function crearCitasDesdeChat(req, res) {
  try {
    const conv = await Conversation.findOne({
      _id: req.params.id,
      clinic: req.clinicId,
    }).populate('patient');
    if (!conv) return res.status(404).json({ message: 'Conversación no encontrada' });

    // Acepta dos formatos:
    //  - { appointments: [{ date, startTime, reason?, services?, clinic?, patientId? }, ...] }
    //  - { date, startTime, reason?, services?, clinic? }   → una sola cita (legacy)
    const requested = Array.isArray(req.body.appointments) && req.body.appointments.length
      ? req.body.appointments
      : [{
          date: req.body.date,
          startTime: req.body.startTime,
          reason: req.body.reason,
          serviceItem: req.body.serviceItem,
          derivationOf: req.body.derivationOf,
          services: req.body.services || [],
          clinic: req.body.clinic,
        }];

    /**
     * LA CITA NO SIEMPRE ES PARA QUIEN ESCRIBE, Y NO TODAS LAS DE LA TANDA SON
     * PARA LA MISMA PERSONA.
     *
     * El caso es diario en el call center: la señora que ya es paciente llama
     * para pedir hora «para mi esposo», o una hija agenda por su madre. Al
     * principio esto no existía y la cita se creaba a nombre del contacto —el
     * único paciente que este endpoint conocía—, así que quien llegaba a la
     * clínica no era el de la agenda: la historia clínica se escribía en la
     * ficha equivocada.
     *
     * Después se admitió un `patientId` para la TANDA ENTERA, y se quedó corto
     * por la misma razón: la madre que llama pide hora para ella Y para el
     * niño en la misma llamada, y eso obligaba a abrir la ventana dos veces.
     * Ahora el destinatario va POR FILA (`appointments[].patientId`), igual que
     * la sucursal o la hora, y una sola tanda puede repartirse entre varias
     * personas.
     *
     * Compatibilidad: el `patientId` de primer nivel sigue valiendo como valor
     * por defecto de todas las filas, y sin ninguno de los dos se agenda al
     * paciente del chat — que entonces sí tiene que existir.
     *
     * El chat sigue siendo el ORIGEN de todas ellas (`conversation` se guarda
     * igual, y por eso el panel de Supervisión las cuenta como suyas): lo que
     * cambia es de quién es cada cita.
     */
    const idPedido = (a) => String(a?.patientId || a?.patient || '').trim();
    const idPorDefecto = idPedido(req.body);
    const idsTerceros = [...new Set(requested.map((a) => idPedido(a) || idPorDefecto).filter(Boolean))];
    if (idsTerceros.some((id) => !mongoose.Types.ObjectId.isValid(id))) {
      return res.status(400).json({ message: 'El paciente de la cita no es válido.' });
    }
    const terceros = idsTerceros.length
      ? await Patient.find({ _id: { $in: idsTerceros }, active: { $ne: false } })
          .select('firstName lastName')
          .lean()
      : [];
    const pacientePorId = new Map(terceros.map((p) => [String(p._id), p]));
    if (pacientePorId.size !== idsTerceros.length) {
      return res.status(404).json({ message: 'No se encontró al paciente de la cita.' });
    }

    /**
     * Las filas, ya con SU paciente resuelto. A partir de aquí no se vuelve a
     * mirar `conv.patient`: cada cita sabe de quién es.
     */
    const filas = [];
    for (let i = 0; i < requested.length; i++) {
      const id = idPedido(requested[i]) || idPorDefecto;
      const suyo = id ? pacientePorId.get(id) : conv.patient;
      if (!suyo) {
        return res.status(400).json({
          message: 'La conversación no está vinculada a un paciente. Vincula primero al paciente.',
        });
      }
      filas.push({ ...requested[i], patient: suyo._id });
    }

    const { isPastLocalDate, isPastLocalDateTime, PAST_DATE_MESSAGE, PAST_TIME_MESSAGE } = require('../utils/appointmentDate');
    for (let i = 0; i < filas.length; i++) {
      const a = filas[i];
      if (!a.date || !a.startTime) {
        return res.status(400).json({ message: `La cita #${i + 1} requiere fecha y hora de inicio.` });
      }
      // No se puede agendar en una fecha anterior a hoy.
      if (isPastLocalDate(a.date)) {
        return res.status(400).json({ message: `La cita #${i + 1}: ${PAST_DATE_MESSAGE}` });
      }
      // Ni HOY en una hora que ya pasó (hora Ecuador).
      if (isPastLocalDateTime(a.date, a.startTime)) {
        return res.status(400).json({ message: `La cita #${i + 1}: ${PAST_TIME_MESSAGE}` });
      }
      // El servicio del INVENTARIO dejó de ser obligatorio: la agenda usa su
      // propio catálogo (`serviceItem`) desde que se separó lo operativo de lo
      // contable, y ese tampoco bloquea el agendamiento.
    }

    /**
     * NI REPETIDA NI REPETIDA CONSIGO MISMA. Se agenda desde aquí en tandas, y
     * quien las escribe vuelve a abrir esta ventana con frecuencia —para poner
     * el motivo, o porque no vio la cita aparecer y creyó que no se guardó—; sin
     * esto la tanda entera se creaba otra vez y el paciente salía dos veces en
     * la agenda del día. Se comprueba TODO antes de crear la primera cita: ver
     * `utils/citaRepetida.js`.
     */
    const { revisarTandaDeCitas } = require('../utils/citaRepetida');
    const tanda = await revisarTandaDeCitas({
      Appointment,
      // Sin `patient` de tanda: cada fila trae el suyo. Importa que sea por
      // paciente y no por hueco, porque la madre y el niño SÍ pueden estar
      // citados a la misma hora — son dos personas.
      filas,
    });
    if (!tanda.ok) return res.status(tanda.status).json({ message: tanda.message });

    // Normaliza 'YYYY-MM-DD' a fecha local-noon para que el filtro por día coincida.
    const parseLocalDate = (value) => {
      if (!value) return null;
      if (value instanceof Date) return value;
      const m = String(value).match(/^(\d{4})-(\d{2})-(\d{2})/);
      if (m) return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), 12, 0, 0, 0);
      return new Date(value);
    };

    // Recoge todos los IDs de servicios para snapshot en una sola consulta
    const allIds = new Set();
    filas.forEach((a) => (a.services || []).forEach((s) => s.product && allIds.add(String(s.product))));
    const productsMap = new Map();
    if (allIds.size) {
      const products = await Product.find({ _id: { $in: [...allIds] } });
      products.forEach((p) => productsMap.set(String(p._id), p));
    }

    /**
     * QUIÉN AGENDA. El call center trabaja en pareja —una cierra la cita por
     * teléfono, otra la escribe— y sin poder decirlo la cita se apuntaba a quien
     * teclea, falseando el reporte por asesor. Vale para toda la tanda: se
     * resuelve una vez. Ver `utils/appointmentBooker.js`.
     */
    const atribucion = await resolverAgendadoPor(req, req.body.bookedBy);
    if (!atribucion.ok) return res.status(atribucion.status).json({ message: atribucion.message });

    const created = [];
    /**
     * "PACIENTE NUEVO" ES DE CADA PACIENTE, NO DE LA TANDA.
     *
     * Nuevo es quien no tiene NINGÚN rastro previo, no solo quien no tiene citas:
     * los que se atendían en papel llevan años viniendo (ver utils/firstVisit.js).
     *
     * Se resuelve una vez POR PERSONA y se apaga en cuanto se le crea la primera
     * cita: en una tanda mixta —una para la madre, otra para el niño— la madre
     * puede ser antigua y el niño nuevo, y con una sola bandera compartida el
     * segundo heredaba la respuesta del primero.
     */
    const primerasVisitas = new Map();
    for (const id of new Set(filas.map((f) => String(f.patient)))) {
      primerasVisitas.set(id, await esPrimeraVisita(id));
    }
    /**
     * DOS PASADAS: PRIMERO SE VALIDA TODA LA TANDA, DESPUÉS SE CREA (oct-2026).
     *
     * El servicio, la sucursal y los bloqueos se comprobaban DENTRO del bucle
     * que crea: si la fila 2 caía en un bloqueo, la 1 ya estaba guardada y la
     * pantalla decía «error». Quien agenda corregía y volvía a guardar la tanda
     * entera, y así salían citas repetidas. Ahora o se crean todas, o ninguna.
     */
    const preparadas = [];
    const pendientesPorPaciente = new Map();
    const derivacionesElegidas = new Set();
    for (const a of filas) {
      const patientId = a.patient;
      // ¿ESTA cita es de otra persona? De ahí cuelga el motivo por defecto: quien
      // la recibe en mostrador tiene que saber de qué chat salió.
      const esParaOtro = String(patientId) !== String(conv.patient?._id || '');
      const localDate = parseLocalDate(a.date);
      const serviceItems = (a.services || [])
        .filter((s) => s.product)
        .map((s) => {
          const p = productsMap.get(String(s.product));
          return {
            product: s.product,
            name: p?.name || '',
            quantity: Number(s.quantity) || 1,
          };
        });

      // Servicio de agenda del catálogo propio. El uso (que ordena el buscador
      // por lo más pedido) se suma al CREAR, no al validar.
      let servicioAgenda = null;
      if (a.serviceItem) {
        servicioAgenda = await require('../models/AppointmentServiceItem').findById(a.serviceItem)
          .catch(() => null);
      }
      // El servicio vuelve a ser obligatorio, también desde el CRM.
      if (!servicioAgenda) {
        return res.status(400).json({
          message: `Cita #${filas.indexOf(a) + 1}: selecciona un servicio`,
        });
      }

      /**
       * OTROS SERVICIOS DE LA CITA (sep-2026): agendar con VARIOS. Llegan como
       * ids del catálogo de la agenda y aquí se resuelven — con `serviceItem`,
       * el snapshot del nombre y quién los añadió —; el principal no se repite y
       * un id que ya no exista rechaza la tanda entera (se comprueba ANTES de
       * crear nada, igual que el resto de las validaciones).
       */
      const extrasDeCita = [];
      const vistosEnLaCita = new Set([String(servicioAgenda._id)]);
      for (const bruto of (Array.isArray(a.additionalServices) ? a.additionalServices : [])) {
        const id = typeof bruto === 'string' ? bruto : (bruto?.serviceItem || bruto?._id || '');
        if (!id) continue;
        // eslint-disable-next-line no-await-in-loop
        const svcExtra = await require('../models/AppointmentServiceItem').findById(id).lean();
        if (!svcExtra) {
          return res.status(400).json({
            message: `Cita #${filas.indexOf(a) + 1}: uno de los servicios adicionales ya no existe`,
          });
        }
        if (vistosEnLaCita.has(String(svcExtra._id))) continue;
        vistosEnLaCita.add(String(svcExtra._id));
        extrasDeCita.push({
          serviceItem: svcExtra._id,
          name: svcExtra.name || '',
          addedAt: new Date(),
          addedBy: req.user._id,
        });
      }

      /**
       * La sucursal destino se comprueba igual que en el alta normal de citas,
       * y por la MISMA función: aquí llegaba tal cual del cuerpo de la petición,
       * así que una sede dada de baja —o un id inventado— dejaba la cita en un
       * limbo del que nadie la ve. Ver `validarSucursalDestino`.
       */
      const destino = await validarSucursalDestino(req, a.clinic);
      if (!destino.ok) return res.status(destino.status).json({ message: destino.message });
      const targetClinic = destino.clinicId;

      // El CRM debe acreditar a quien escribió la indicación, no al último
      // profesional de una consulta con varios turnos. Nunca confiar en un
      // doctor enviado por el navegador ni aceptar una derivación de otro paciente.
      let derivacion = null;
      if (a.derivationOf) {
        if (!mongoose.isValidObjectId(a.derivationOf)) {
          return res.status(400).json({ message: 'La derivación seleccionada no es válida.' });
        }
        const pid = String(patientId);
        if (!pendientesPorPaciente.has(pid)) {
          pendientesPorPaciente.set(pid, await require('../services/pendientesDelPaciente').derivacionesPendientes(patientId));
        }
        derivacion = pendientesPorPaciente.get(pid).find((d) =>
          String(d.derivationOf) === String(a.derivationOf)
          && String(d.serviceItem) === String(servicioAgenda._id));
        if (!derivacion || !derivacion.doctor) {
          return res.status(400).json({ message: 'La derivación ya fue agendada o no corresponde al paciente y servicio seleccionados. Actualiza las derivaciones.' });
        }
        if (derivacionesElegidas.has(derivacion.key)) {
          return res.status(400).json({ message: 'La misma derivación no puede agendarse dos veces en la tanda.' });
        }
        const origen = await Appointment.findById(derivacion.derivationOf).select('clinic').lean();
        const companies = require('../utils/companies');
        await companies.ensureCompanyCache();
        const sedes = companies.sisterClinicsSync(targetClinic, { includeInactive: true });
        if (!origen || !(sedes.length ? sedes : [String(targetClinic)]).map(String).includes(String(origen.clinic))) {
          return res.status(400).json({ message: 'La derivación no pertenece a la empresa de la sucursal seleccionada.' });
        }
        derivacionesElegidas.add(derivacion.key);
      }

      /**
       * LOS BLOQUEOS DE HORARIO TAMBIÉN CORTAN AQUÍ.
       *
       * Esta puerta creaba la cita DIRECTO (Appointment.create) sin mirar los
       * TimeBlock de administración/marketing: un bloqueo del día 20 —general o
       * por servicio— existía y la agenda lo respetaba, pero una cita agendada
       * desde el CRM pasaba por encima igual. Es la misma regla que
       * `createAppointment` (ver utils/timeBlockCheck): el bloqueo por servicio
       * casa con el catálogo de la agenda y con el legado del inventario.
       */
      const rechazo = await require('../utils/timeBlockCheck').bloqueoQueRechaza({
        clinicId: targetClinic,
        date: localDate,
        startTime: a.startTime,
        endTime: a.endTime || null,
        // Los OTROS SERVICIOS (sep-2026): el bloqueo por servicio también casa
        // con los que la cita lleva como adicionales.
        serviceIds: [
          a.serviceItem,
          ...(Array.isArray(a.additionalServices) ? a.additionalServices : [])
            .map((s) => (typeof s === 'string' ? s : (s?.serviceItem || s?._id)))
            .filter(Boolean),
          ...(a.services || []).map((s) => s.product),
        ],
        serviceNames: [
          a.serviceName,
          ...(a.services || []).map((s) => s?.name),
          ...(a.additionalServices || []).map((s) => s?.name),
        ],
        doctor: a.doctor || null,
        room: a.room || null,
      });
      if (rechazo) {
        return res.status(400).json({
          message: `Cita #${filas.indexOf(a) + 1}: ${require('../utils/timeBlockCheck').mensajeBloqueo(rechazo)}`,
        });
      }

      preparadas.push({
        a, patientId, esParaOtro, localDate, serviceItems, servicioAgenda, extrasDeCita, targetClinic, derivacion,
      });
    }

    // Toda la tanda pasó: ahora sí se escribe.
    for (const {
      a, patientId, esParaOtro, localDate, serviceItems, servicioAgenda, extrasDeCita, targetClinic, derivacion,
    } of preparadas) {
      await require('../models/AppointmentServiceItem')
        .updateOne({ _id: servicioAgenda._id }, { $inc: { usageCount: 1 } })
        .catch(() => {});

      /**
       * VALOR ACORDADO Y PAGO ADELANTADO, por la misma puerta que el resto.
       *
       * El call center cierra la cita por teléfono y cobra en el momento: puede
       * abonar para reservar o pagarla entera. Antes eso no cabía en ningún
       * campo y acababa escrito en el motivo de la cita, donde no lo lee ningún
       * reporte y mostrador no lo ve al recibir al paciente.
       *
       * `aplicarValorDeCita` es quien decide —comprueba el rol, resuelve canje
       * contra importe y sella quién lo puso—; aquí solo se le pasa la cita que
       * se está creando. Va por ítem porque cada cita de la tanda tiene su
       * precio.
       */
      const valorCita = {};
      aplicarValorDeCita(valorCita, a, req, [
        a.serviceItem,
        ...(Array.isArray(a.additionalServices) ? a.additionalServices : []),
      ]);
      const appointmentData = {
        clinic: targetClinic,
        patient: patientId,
        date: localDate,
        startTime: a.startTime,
        ...valorCita,
        /**
         * Si la cita es PARA OTRA PERSONA y no se escribió motivo, el motivo por
         * defecto dice quién la pidió. Sin eso, mostrador recibe a alguien que no
         * ha hablado nunca con la clínica y en la cita solo pone «Cita desde chat
         * 0999…», que es el número de OTRA persona: el rastro se pierde justo
         * cuando más falta hace.
         */
        reason:
          a.reason ||
          (esParaOtro
            ? `Cita pedida desde el chat de ${conv.contactName || conv.phone}`
            : conv.opportunity?.notes || `Cita desde chat ${conv.phone}`),
        services: serviceItems,
        serviceItem: servicioAgenda?._id || null,
        serviceName: servicioAgenda?.name || '',
        // Los OTROS SERVICIOS, ya resueltos contra el catálogo (ver arriba).
        additionalServices: extrasDeCita,
        status: 'pendiente',
        isFirstVisit: primerasVisitas.get(String(patientId)) || false,
        // A nombre de quién queda (normalmente quien la escribe; el call center
        // puede acreditarla a la compañera que la cerró por teléfono).
        ...atribucion.fields,
        // Deja rastro del chat de origen: el panel de Supervisión cuenta por aquí
        // las citas que produjo el call center.
        conversation: conv._id,
      };
      const advances = require('../services/appointmentAdvances');
      const appointment = derivacion
        ? await require('../utils/accounting').runInTransaction(async (session) => {
          const Referral = require('../models/Referral');
          const referral = new Referral({
            clinic: targetClinic, patient: patientId, fromDoctor: derivacion.doctor,
            specialty: servicioAgenda.name || '',
            reason: `Derivación del doctor: ${servicioAgenda.name || 'servicio de agenda'}`,
            status: 'agendada',
          });
          const cita = await advances.createAppointment({ ...appointmentData,
            origin: 'referral', referral: referral._id, derivationSource: derivacion.derivationOf,
          }, req, { session });
          referral.appointment = cita._id;
          await referral.save({ session });
          cita.$session(null);
          return cita;
        })
        : await advances.createAppointment(appointmentData, req);
      // Solo la primera de cada persona puede ser "primera visita".
      primerasVisitas.set(String(patientId), false);
      created.push(appointment);
      emitToClinic(targetClinic, 'appointment:created', { id: appointment._id });
      // Evento de DOMINIO: sin esto, las citas creadas desde el chat jamás
      // disparaban los workflows de "cita agendada" (solo las de la página de
      // Citas y la reserva online lo emitían).
      const { emitDomainEvent, DOMAIN_EVENTS } = require('../utils/events');
      emitDomainEvent(DOMAIN_EVENTS.APPOINTMENT_CREATED, {
        clinicId: String(targetClinic),
        patientId: String(patientId),
        appointmentId: String(appointment._id),
        conversationId: String(conv._id),
        appointmentDate: require('../utils/appointmentDate').appointmentDateTime(appointment.date, appointment.startTime),
        isFirstVisit: !!appointment.isFirstVisit,
        services: serviceItems.map((s) => String(s.product)).filter(Boolean),
      });
    }

    // Link primera cita a la oportunidad. Se escribe en el ARRAY (fuente única):
    // antes esto tocaba solo el espejo legacy y pasaban dos cosas —el embudo y la
    // página de Oportunidades seguían mostrando la etapa vieja, y la siguiente
    // edición manual borraba el "agendado" y el enlace a la cita al recalcular el
    // espejo desde el array. Ver utils/opportunities.js.
    //
    // Vale IGUAL cuando la cita es para otra persona (`esParaOtro`): la
    // oportunidad mide lo que este chat produjo, y agendar para el esposo es
    // exactamente el resultado que se estaba buscando. Lo que cambia es el
    // paciente de la cita, no de quién es la conversación.
    const movida = opportunities.applyStage(conv, 'agendado', { appointment: created[0]?._id });
    await conv.save();
    emitToCallCenter('chat:updated', { id: conv._id });
    emitToCallCenter('chat:opportunity', { conversationId: conv._id });
    // Agendar desde el chat mueve la oportunidad a "agendado" → chip en el hilo +
    // workflows. El chip sale UNA vez: el evento de cita también intenta mover la
    // etapa (opportunityAutoStage) pero ahí ya está en 'agendado' y no anuncia nada.
    await opportunities.announceStageResult(conv, movida, humanActor(req));
    if (movida.changed) notifyOpportunityStage(conv, 'agendado');

    res.status(201).json({
      appointment: created[0],
      appointments: created,
      conversation: await conversationPayload(conv),
    });
  } catch (err) {
    res.status(err.status || 500).json({ message: err.status ? err.message : 'Error al crear cita desde chat', error: err.message });
  }
}

/**
 * POST /api/chats/:id/quotation
 * Crea una cotización a partir de una conversación y envía el enlace por el chat.
 * Body: { items: [{ product, quantity?, unitPrice?, discount? }], validUntil?, notes?, send? }
 */
exports.createQuotationFromChat = async (req, res) => {
  try {
    const conv = await Conversation.findOne({
      _id: req.params.id,
      clinic: req.clinicId,
    }).populate('patient', 'firstName lastName cedula email phone');
    if (!conv) return res.status(404).json({ message: 'Conversación no encontrada' });

    const items = Array.isArray(req.body.items) ? req.body.items : [];
    if (items.length === 0) {
      return res.status(400).json({ message: 'Agrega al menos un ítem' });
    }

    const ids = items.map((i) => i.product).filter(Boolean);
    const products = ids.length
      ? await Product.find({ _id: { $in: ids }, clinic: require('../utils/catalogoEmpresa').filtroCatalogo(req.clinicId) })
      : [];
    const byId = new Map(products.map((p) => [String(p._id), p]));

    let subtotal = 0;
    let discountTotal = 0;
    const enriched = items.map((it) => {
      const p = byId.get(String(it.product));
      const qty = Number(it.quantity || 1);
      const unit = Number(it.unitPrice ?? p?.salePrice ?? 0);
      const discPct = Math.min(Math.max(Number(it.discount || 0), 0), 100);
      const baseSub = unit * qty;
      const discAmount = +(baseSub * (discPct / 100)).toFixed(2);
      const sub = +(baseSub - discAmount).toFixed(2);
      subtotal += baseSub;
      discountTotal += discAmount;
      return {
        product: it.product,
        productCode: p?.code,
        productName: p?.name || it.productName || '',
        category: p?.category,
        quantity: qty,
        unitPrice: unit,
        taxRate: 0,
        discount: discPct,
        subtotal: sub,
      };
    });
    const total = +(subtotal - discountTotal).toFixed(2);

    const patient = conv.patient;
    const quotation = await Quotation.create({
      clinic: req.clinicId,
      patient: patient?._id,
      clientName:
        req.body.clientName ||
        (patient ? `${patient.firstName} ${patient.lastName}` : conv.contactName) ||
        '',
      clientCedula: req.body.clientCedula || patient?.cedula || '',
      clientEmail: req.body.clientEmail || patient?.email || '',
      clientPhone: req.body.clientPhone || patient?.phone || conv.phone || '',
      notes: req.body.notes || '',
      validUntil: req.body.validUntil || undefined,
      items: enriched,
      subtotal: +subtotal.toFixed(2),
      discountTotal: +discountTotal.toFixed(2),
      taxAmount: 0,
      total,
      createdBy: req.user._id,
    });

    // Enviar mensaje al chat con enlace
    const crypto = require('crypto');
    if (!quotation.shareToken) {
      quotation.shareToken = crypto.randomBytes(16).toString('hex');
      quotation.status = 'enviada';
      await quotation.save();
    }
    const base = process.env.PUBLIC_API_URL || `${req.protocol}://${req.get('host')}`;
    const pdfUrl = `${base}/api/quotations/public/${quotation.shareToken}/pdf`;
    const body =
      `Hola ${quotation.clientName || ''}, te enviamos la cotización ${quotation.quotationNumber} ` +
      `por un total de $${Number(quotation.total || 0).toFixed(2)}.\n${pdfUrl}`;

    // El enlace se envía DE VERDAD por el proveedor (antes solo se creaba el
    // mensaje con deliveryStatus 'sent' y NUNCA salía a WhatsApp). Si el proveedor
    // lo rechaza, el mensaje queda FALLIDO con su motivo, no un "enviado" falso.
    const result = await messaging.send({
      clinicId: req.clinicId,
      channel: conv.channel || 'whatsapp',
      conversation: conv,
      to: conv.phone,
      patient: conv.patient,
      body,
      manualReply: true,
      sentBy: req.user._id,
      sentByName: req.user.name,
    });
    emitToCallCenter('chat:updated', { id: conv._id });

    res.status(201).json({
      quotation,
      pdfUrl,
      message: result.message || null,
      deliveryStatus: result.deliveryStatus || (result.skipped ? 'skipped' : 'failed'),
      sendError: result.ok ? null : (result.errorMessage || skipMessage(result.reason, conv.channel || 'whatsapp')),
      conversation: conv,
    });
  } catch (err) {
    res.status(500).json({ message: 'Error al crear cotización desde chat', error: err.message });
  }
};
