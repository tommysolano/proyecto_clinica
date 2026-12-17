const mongoose = require('mongoose');

/**
 * Una Conversation representa un chat de WhatsApp (o canal similar) con un contacto.
 * - phone: número internacional sin "+" (clave junto a clinic para detectar duplicados).
 * - patient: vinculado cuando el contacto es paciente existente.
 * - assignedTo: agente del call center que está atendiendo el chat.
 * - status: open | closed | archived.
 * - isFeatured: marcado como destacado para seguimiento.
 * - opportunity: cuando el chat se convierte en una oportunidad de venta/cita,
 *   se completa esta sub-estructura. opportunity.stage sigue el flujo Kanban.
 * - lastMessage*: snapshot del último mensaje para listados rápidos.
 * - unreadCount: sube con cada mensaje entrante. NO se limpia al abrir el chat:
 *   el pendiente permanece hasta que un agente RESPONDE (así no se pierde entre
 *   muchas conversaciones). Se pone en 0 al enviar respuesta (ver messaging.send
 *   y chatController.sendGalleryImage).
 */
const opportunitySchema = new mongoose.Schema(
  {
    isOpportunity: { type: Boolean, default: false },
    // Nombre de la oportunidad ("Botox — Ana Vera"). Es lo que la identifica en el
    // embudo y en los listados; sin él solo se distinguían por "Oportunidad #1,
    // #2…". Si se guarda vacío, el servidor le pone uno por defecto a partir de
    // los servicios de interés y del contacto (defaultOpportunityName).
    name: { type: String, trim: true, default: '' },
    stage: {
      type: String,
      enum: ['nuevo', 'contactado', 'interesado', 'agendado', 'ganado', 'perdido'],
      default: 'nuevo',
    },
    interestedIn: [
      {
        product: { type: mongoose.Schema.Types.ObjectId, ref: 'Product' },
        name: String,
      },
    ],
    // De dónde sale `expectedValue`:
    //  - 'auto'   → suma del precio de venta de los servicios de interés (inventario).
    //  - 'manual' → importe escrito a mano (presupuestos, paquetes, descuentos…),
    //               que el servidor NO recalcula aunque cambien los servicios.
    valueMode: { type: String, enum: ['auto', 'manual'], default: 'auto' },
    expectedValue: { type: Number, default: 0, min: 0 },
    notes: { type: String, trim: true },
    // Etiquetas propias de la oportunidad (independientes de las del contacto/paciente).
    tags: { type: [String], default: [] },
    appointment: { type: mongoose.Schema.Types.ObjectId, ref: 'Appointment', default: null },
    convertedAt: { type: Date },
    // CUÁNDO entró en la etapa actual. Sin esto, la analítica no podía decir en qué
    // día se agendó o se ganó una oportunidad: solo existía la fecha de creación,
    // así que "agendadas por día" acababa pintándose en el día de alta. Lo escribe
    // `utils/opportunities.setStage` (el único sitio que mueve etapas). En las
    // oportunidades anteriores a ago-2026 no existe: los informes caen a `createdAt`.
    stageChangedAt: { type: Date },
    lostReason: { type: String, trim: true },
    // De qué ANUNCIO nació esta oportunidad (click-to-WhatsApp). Permite tener
    // una oportunidad por anuncio dentro del mismo chat.
    attribution: {
      adId: { type: String, trim: true, default: '' },
      campaign: { type: String, trim: true, default: '' },
      ctwaClid: { type: String, trim: true, default: '' },
    },
    createdAt: { type: Date, default: Date.now },
  },
  { _id: false }
);

const conversationSchema = new mongoose.Schema(
  {
    clinic: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Clinic',
      required: true,
      index: true,
    },
    // Identificación del contacto
    phone: { type: String, required: true, trim: true, index: true },
    contactName: { type: String, trim: true },
    // Sello de "esto lo escribió una persona". El nombre que llega de WhatsApp es
    // el del PERFIL del contacto ("Yo…!!!", emojis, apodos), casi nunca el real;
    // cuando alguien lo corrige a mano, ninguna vía automática puede pisarlo.
    contactNameEditedAt: { type: Date, default: null },
    // CORREO DEL CONTACTO, escrito por el AGENTE (sep-2026).
    //
    // El correo que el contacto ESCRIBE en el chat se detecta solo
    // (`findEmailInConversation`), pero la gente lo dicta mal: «tommysolano
    // 18@hotmail.com» — con un espacio de más — y la detección se lleva solo
    // «18@hotmail.com». El agente corrige el correo AQUÍ (panel del chat), y
    // este campo manda sobre lo detectado. El sello es el mismo del nombre:
    // una vez editado a mano, es el que se muestra.
    contactEmail: { type: String, trim: true, default: '' },
    contactEmailEditedAt: { type: Date, default: null },
    // DE DÓNDE salió el nombre que se está mostrando. Antes solo se distinguía
    // "escrito a mano" de "lo demás", y lo demás no se pisaba nunca: un chat que
    // nacía con el apodo del perfil de WhatsApp ("Yo…!!!") se quedaba con él para
    // siempre, aunque después importáramos el Excel con el nombre real o el propio
    // contacto nos lo escribiera en el chat. Con la fuente se puede aplicar una
    // prioridad: manual > contacto/Excel > lo que dijo en el chat > perfil de
    // WhatsApp. Vacío = chats antiguos, que se tratan como 'profile'.
    // Ver utils/messaging.applyContactName, que es el ÚNICO que escribe esto.
    contactNameSource: {
      type: String,
      enum: ['', 'profile', 'chat', 'contact', 'manual'],
      default: '',
    },
    patient: { type: mongoose.Schema.Types.ObjectId, ref: 'Patient', default: null },
    channel: {
      type: String,
      enum: ['whatsapp', 'sms', 'web', 'messenger', 'instagram', 'tiktok'],
      default: 'whatsapp',
    },
    // Identificador del usuario en el canal externo (ej: PSID de Messenger, IGSID, etc.)
    externalUserId: { type: String, trim: true, default: '' },
    // @usuario de Instagram (sin la arroba). El IGSID no le dice nada a nadie: se
    // muestra junto al nombre para saber a quién se le está escribiendo.
    externalUsername: { type: String, trim: true, default: '' },
    // Teléfono REAL de un chat de "número oculto" (@lid) cuando `phone` no lo puede
    // guardar porque YA existe otro chat con ese número (p.ej. la persona escribió
    // antes al número de Cloud API y ahora escribe al QR). (clinic, phone) es único,
    // así que sin este campo los dos chats quedaban como dos personas distintas y
    // una campaña dirigida al teléfono no veía nunca la conversación del QR: le
    // respondía por el número por defecto en vez de por el último que usó el
    // contacto. Es el enlace que permite tratarlos como la misma persona.
    linkedPhone: { type: String, trim: true, default: '', index: true },
    // Número de WhatsApp (global) por el que entró/responde esta conversación.
    // Si está vacío, al responder se usa el número marcado como `isDefault`.
    whatsappAccount: { type: mongoose.Schema.Types.ObjectId, ref: 'WhatsappAccount', default: null },
    // El agente FIJÓ A MANO por qué número sale la respuesta de ESTE chat.
    //
    // POR QUÉ EXISTE: normalmente el número se enlaza solo al recibir, y eso es lo
    // correcto (se responde por el número al que el contacto escribió). Pero cuando
    // WhatsApp BLOQUEA uno de nuestros números (02-sep-2026: «Recepcion 2», por el
    // que había entrado la mayor parte de la bandeja) ese número no vuelve a enviar
    // nunca, y sus chats se quedaban sin salida. El agente elige entonces otro
    // número desde el propio chat; sin esta marca, el siguiente entrante volvía a
    // reenlazar `whatsappAccount` y deshacía su elección en silencio. Se limpia
    // eligiendo «Automático».
    whatsappAccountPinned: { type: Boolean, default: false },
    whatsappAccountPinnedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
    whatsappAccountPinnedAt: { type: Date, default: null },
    // Asignación
    assignedTo: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
    assignedToName: { type: String, trim: true },
    assignedAt: { type: Date },
    // Candado independiente de la asignacion operativa. Solo se establece cuando
    // un workflow elige explicitamente un asesor; assignedTo por si solo NO hace
    // privado el chat y conserva el comportamiento historico de la bandeja.
    workflowRestrictedTo: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
    workflowRestrictedAt: { type: Date, default: null },
    // Estado EFECTIVO del candado anterior. El workflow conserva siempre a su
    // asesor responsable en `workflowRestrictedTo`, pero el chat solo es privado
    // mientras ese asesor esta dentro de su horario. Fuera de turno queda visible
    // para los otros call center y vuelve a cerrarse al comenzar otra franja.
    // `true` por defecto mantiene privados los documentos antiguos hasta que el
    // sincronizador de horarios calcule su estado real al arrancar.
    workflowRestrictionActive: { type: Boolean, default: true, index: true },
    // Estado
    status: {
      type: String,
      enum: ['open', 'closed', 'archived'],
      default: 'open',
      index: true,
    },
    isFeatured: { type: Boolean, default: false, index: true },
    featuredBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
    featuredAt: { type: Date },
    featuredNote: { type: String, trim: true },
    // Bloqueo de contacto: no se podrán enviar/recibir mensajes mientras esté bloqueado.
    blocked: { type: Boolean, default: false, index: true },
    blockedAt: { type: Date },
    blockedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
    window24hExpiresAt: { type: Date, default: null, index: true },
    // Fecha del ÚLTIMO mensaje ENTRANTE (del contacto). Es la fuente de verdad de
    // la ventana de 24h de WhatsApp: sobrevive a los mensajes salientes (cuando un
    // agente responde o envía una cotización, `lastMessageDirection` pasa a 'out'
    // pero la ventana sigue viva 24h desde este momento). Antes, sin este campo,
    // un chat contestado hace minutos aparecía como "ventana cerrada".
    lastInboundAt: { type: Date, default: null },
    // Número (global) por el que llegó ese último entrante. La ventana de 24h de
    // Meta es de la pareja (nuestro número, contacto): que el paciente escriba al
    // WhatsApp de recepción NO abre ventana en el número de la API. Sin este dato
    // la ventana se calculaba a ciegas y el CRM decía "abierta" mientras Meta
    // rechazaba el texto con 131047 (ver `inboundCameFromAnotherNumber`).
    lastInboundAccount: { type: mongoose.Schema.Types.ObjectId, ref: 'WhatsappAccount', default: null },
    attribution: {
      adId: { type: String, trim: true, default: '' },
      campaign: { type: String, trim: true, default: '' },
      ctwaClid: { type: String, trim: true, default: '' },
    },
    internalNotes: {
      type: [
        {
          author: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
          authorName: { type: String, trim: true, default: '' },
          body: { type: String, trim: true },
          mentions: { type: [{ type: mongoose.Schema.Types.ObjectId, ref: 'User' }], default: [] },
          at: { type: Date, default: Date.now },
        },
      ],
      default: [],
    },
    firstResponseAt: { type: Date, default: null },
    // Usuario que dio la PRIMERA respuesta real. `assignedTo` puede cambiar luego;
    // guardar este actor evita atribuir la métrica al último reasignado.
    firstResponseBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
    lastAgentReplyAt: { type: Date, default: null },
    // QUIÉN respondió por última vez. Es distinto de `assignedTo`: un chat puede
    // estar asignado a una asesora y haberlo contestado otra, y en la bandeja lo
    // que se quiere ver es quién lo atendió de verdad la última vez.
    // Solo se escribe cuando el envío lleva `sentBy` (una persona): los envíos
    // automáticos y de workflow no cuentan como "atendido".
    lastAgentReplyBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
    lastAgentReplyName: { type: String, trim: true, default: '' },
    // Oportunidad principal (compatibilidad). El array `opportunities` permite tener varias por chat.
    opportunity: { type: opportunitySchema, default: () => ({}) },
    opportunities: { type: [opportunitySchema], default: [] },
    // Snapshot último mensaje
    lastMessageAt: { type: Date, default: Date.now, index: true },
    lastMessagePreview: { type: String, trim: true },
    // Por defecto 'out': una conversación recién creada NO tiene ningún mensaje,
    // así que "el último es del contacto" siempre sería mentira. Con el antiguo
    // default 'in' un chat nacido de un envío nuestro parecía tener un entrante
    // reciente → ventana de 24h fantasma y chats contados como "esperando
    // respuesta". La ingesta de entrantes lo pone en 'in' cuando toca.
    lastMessageDirection: { type: String, enum: ['in', 'out'], default: 'out' },
    unreadCount: { type: Number, default: 0 },
    // Tags libres para segmentar
    tags: { type: [String], default: [] },
    createdBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
  },
  { timestamps: true }
);

conversationSchema.index({ clinic: 1, phone: 1 }, { unique: true });
conversationSchema.index({ clinic: 1, lastMessageAt: -1 });
// Analíticas del CRM: los chats que entraron en un período.
conversationSchema.index({ clinic: 1, createdAt: 1 });
// Borrar una cita busca el chat cuya oportunidad la enlazaba: sin estos dos
// índices recorría dos veces todas las conversaciones.
conversationSchema.index({ 'opportunities.appointment': 1 }, { sparse: true });
conversationSchema.index({ 'opportunity.appointment': 1 }, { sparse: true });
// Chats SIN LEER: un puñado entre decenas de miles. Parcial, así que solo guarda esos: los
// contadores de la bandeja leían los 53.856 chats para encontrar 4 (dic-2026).
conversationSchema.index({ clinic: 1, unreadCount: 1 }, { partialFilterExpression: { unreadCount: { $gt: 0 } } });
conversationSchema.index({ clinic: 1, patient: 1, lastMessageAt: -1 });
// Bandeja privada por asesor: evita escanear todos los chats para resolver
// "libres + asignados a mí" y mantener el orden por actividad.
conversationSchema.index({ clinic: 1, assignedTo: 1, lastMessageAt: -1 });
conversationSchema.index({ clinic: 1, workflowRestrictionActive: 1, workflowRestrictedTo: 1, lastMessageAt: -1 });
// Filtro «¿qué chats entraron por este número?» de la bandeja: sin índice, elegir
// un número en el desplegable escanearía la colección entera de conversaciones.
// Hacen falta LOS DOS: el filtro busca por el número del último entrante y también
// por el enlazado (los chats anteriores a `lastInboundAccount` solo tienen ese).
conversationSchema.index({ clinic: 1, lastInboundAccount: 1, lastMessageAt: -1 });
conversationSchema.index({ clinic: 1, whatsappAccount: 1, lastMessageAt: -1 });

module.exports = mongoose.model('Conversation', conversationSchema);
