/**
 * Capa de tiempo real con Socket.IO.
 *
 * - El cliente se conecta enviando `{ auth: { token } }` (JWT firmado por la app).
 * - Cada socket se une a la "room" de la clínica activa (`clinic:<id>`).
 * - Los doctores también se unen a su sala personal (`user:<id>`).
 * - Los controllers usan `getIO()` para emitir eventos que el cliente refleja en vivo.
 *
 * Eventos estándar:
 *   appointment:created | updated | deleted
 *   treatment:created | updated | deleted
 *   patient:created | updated
 *   chat:conversation | message
 *   clinicalRecord:updated
 *   notify  (mensajes broadcast tipo toast)
 */
const { Server } = require('socket.io');
const jwt = require('jsonwebtoken');
const User = require('./models/User');
const { ownerIdOf, restrictionIsActive } = require('./utils/workflowChatRestriction');

let io = null;

function init(httpServer) {
  const allowedOrigins = process.env.ALLOWED_ORIGINS
    ? process.env.ALLOWED_ORIGINS.split(',').map((o) => o.trim())
    : ['http://localhost:5173', 'http://localhost:4173'];

  io = new Server(httpServer, {
    cors: {
      origin: (origin, cb) => {
        if (!origin || allowedOrigins.includes(origin)) return cb(null, true);
        cb(new Error(`CORS: origin no permitido: ${origin}`));
      },
      credentials: true,
    },
    transports: ['websocket', 'polling'],
  });

  io.use(async (socket, next) => {
    try {
      const token =
        socket.handshake.auth?.token ||
        socket.handshake.headers?.authorization?.replace('Bearer ', '');
      if (!token) return next(new Error('No token'));
      // Mismo criterio que middleware/auth.js: las sesiones no caducan.
      const decoded = jwt.verify(token, process.env.JWT_SECRET, { ignoreExpiration: true });
      const user = await User.findById(decoded.id).select('name email isSuperAdmin clinics worksInAllClinics companies active activeClinicId');
      // El rol de quien "trabaja en todas" depende de la empresa de la sucursal.
      await require('./utils/companies').ensureCompanyCache();
      if (!user || !user.active) return next(new Error('Usuario inactivo'));
      socket.data.user = user;
      socket.data.clinicId = decoded.clinicId || null;
      socket.data.role = decoded.clinicId
        ? user.isSuperAdmin && !user.getRoleForClinic(decoded.clinicId)
          ? 'admin'
          : user.getRoleForClinic(decoded.clinicId)
        : user.isSuperAdmin
        ? 'admin'
        : null;
      next();
    } catch (err) {
      next(new Error('Token inválido'));
    }
  });

  io.on('connection', (socket) => {
    const { user, clinicId, role } = socket.data;
    const workClinic = role === 'enfermero' && user.worksInAllClinics && user.activeClinicId
      && user.getRoleForClinic(user.activeClinicId) === 'enfermero' ? String(user.activeClinicId) : clinicId;
    if (workClinic) socket.join(`clinic:${workClinic}`);
    socket.data.workClinicId = workClinic;
    socket.join(`user:${user._id}`);
    if (role) socket.join(`clinic:${workClinic}:role:${role}`);

    /**
     * QUIEN ROTA ENTRE SEDES ESCUCHA LAS DE TODAS… menos el ENFERMERO.
     *
     * `worksInAllClinics` le da las citas de cualquier sucursal en la agenda y
     * los avisos al móvil (`User.enSucursal`), pero el socket solo lo metía en
     * la sala de su sede ACTIVA: la cita que le asignaban en la otra no
     * aparecía sola en pantalla, solo al recargar.
     *
     * El ENFERMERO se sale de esa regla (sep-2026): su agenda está filtrada por
     * la sede que eligió al entrar (ver getAppointments), así que escuchar las
     * demás solo le trae eventos —y avisos de campana— de citas que no verá.
     * Cambia de sede en el header, el socket se reconecta y salta de sala.
     */
    // Call center, marketing y super admin miran la agenda de TODAS las empresas (dic-2026): sin las
    // salas de las demás, la cita nueva de otra empresa no aparecía hasta recargar. Solo
    // la sala de la sucursal; la de rol lleva avisos dirigidos al personal de esa sede.
    const agendaDeTodas = require('./utils/clinicScope').veTodasLasEmpresas({ role, user });
    if ((user.worksInAllClinics || agendaDeTodas) && role !== 'enfermero') {
      require('./models/Clinic')
        .find({ active: { $ne: false } })
        .select('_id')
        .lean()
        .then((sedes) => {
          sedes.forEach((c) => {
            if (String(c._id) === String(clinicId)) return; // ya está dentro
            socket.join(`clinic:${c._id}`);
            if (role && user.worksInAllClinics) socket.join(`clinic:${c._id}:role:${role}`);
          });
        })
        .catch(() => {}); // sin esto sigue viendo su sede: no es motivo para tirar el socket
    }
    // Call center ÚNICO: los agentes (de cualquier sucursal) comparten una sola
    // bandeja. Se unen a una sala común para recibir los eventos de chat en vivo.
    if (user.isSuperAdmin || ['admin', 'administrador', 'marketing', 'call_center'].includes(role)) {
      socket.join('callcenter');
    }
    if (user.isSuperAdmin || ['admin', 'administrador', 'marketing'].includes(role)) {
      socket.join('callcenter-supervisors');
    } else if (role === 'call_center') {
      socket.join('callcenter-agents');
    }

    /**
     * Presencia efímera de escritura en el chat compartido. No se guarda en BD:
     * el servidor toma la identidad del JWT (nunca del payload) y retransmite a
     * los demás asesores. `typingId` distingue dos pestañas del mismo usuario;
     * cerrar una no apaga por error el indicador de la otra.
    */
    const canUseSharedChat = user.isSuperAdmin || ['admin', 'administrador', 'marketing', 'call_center'].includes(role);
    const validConversationId = (value) => /^[a-f\d]{24}$/i.test(String(value || ''));
    const loadTypingConversation = async (conversationId) => {
      if (!validConversationId(conversationId)) return null;
      const Conversation = require('./models/Conversation');
      const conv = await Conversation.findById(conversationId)
        .select('_id workflowRestrictedTo workflowRestrictionActive')
        .lean();
      if (!conv) return null;
      const restrictedTo = String(ownerIdOf(conv) || '');
      if (role === 'call_center' && restrictedTo) {
        const isOwner = restrictedTo === String(user._id);
        if ((restrictionIsActive(conv) && !isOwner) || (!restrictionIsActive(conv) && isOwner)) return null;
      }
      socket.data.typingConversation = conv;
      return conv;
    };
    const broadcastTyping = async (conversationId, isTyping, knownConversation = null) => {
      if (!canUseSharedChat || !validConversationId(conversationId)) return;
      const conv = knownConversation || await loadTypingConversation(conversationId);
      if (!conv) return;
      const restrictedTo = String(ownerIdOf(conv) || '');
      let target = socket.to('callcenter-supervisors');
      if (!restrictedTo) {
        target = target.to('callcenter-agents');
      } else if (restrictionIsActive(conv)) {
        target = target.to(`user:${restrictedTo}`);
      } else {
        target = target.to('callcenter-agents').except(`user:${restrictedTo}`);
      }
      target.emit('chat:typing', {
        conversationId: String(conversationId),
        isTyping: !!isTyping,
        typingId: `${user._id}:${socket.id}`,
        userId: String(user._id),
        name: String(user.name || user.email || 'Asesor').slice(0, 80),
        at: new Date().toISOString(),
      });
    };

    socket.on('chat:typing', async (payload = {}) => {
      if (!canUseSharedChat) return;
      const conversationId = String(payload.conversationId || '');
      if (!validConversationId(conversationId)) return;

      // Una pestaña solo puede estar escribiendo en un chat a la vez. Si cambia
      // de conversación, apaga primero la señal anterior.
      const previous = socket.data.typingConversationId;
      if (previous && previous !== conversationId) await broadcastTyping(previous, false);
      if (payload.isTyping === false) {
        if (!previous || previous === conversationId) {
          await broadcastTyping(conversationId, false);
          socket.data.typingConversationId = null;
          socket.data.typingConversation = null;
        }
        return;
      }
      const conv = await loadTypingConversation(conversationId);
      if (!conv) return;
      socket.data.typingConversationId = conversationId;
      await broadcastTyping(conversationId, true, conv);
    });

    socket.on('switch-clinic', (newClinicId) => {
      // La clínica y el rol proceden del token verificado. Para cambiar de
      // sede el cliente se reconecta con el token emitido por select-clinic.
      if (String(newClinicId) !== String(socket.data.clinicId)) return;
    });

    socket.on('disconnect', () => {
      // Evita dejar los tres puntos prendidos hasta que venza el timeout del
      // cliente cuando el asesor cierra la pestaña o pierde la conexión.
      if (socket.data.typingConversationId) {
        broadcastTyping(socket.data.typingConversationId, false).catch(() => {});
      }
    });
  });

  return io;
}

function getIO() {
  return io;
}

function refreshNursingRooms(user, clinicId) {
  if (!io || !user.worksInAllClinics || user.getRoleForClinic(clinicId) !== 'enfermero') return;
  for (const socket of io.of('/').sockets.values()) {
    if (String(socket.data.user?._id) !== String(user._id) || socket.data.role !== 'enfermero') continue;
    const previous = socket.data.workClinicId || socket.data.clinicId;
    if (previous) {
      socket.leave(`clinic:${previous}`);
      socket.leave(`clinic:${previous}:role:enfermero`);
    }
    socket.join(`clinic:${clinicId}`);
    socket.join(`clinic:${clinicId}:role:enfermero`);
    socket.data.workClinicId = String(clinicId);
    socket.emit('appointments:refresh');
  }
}

/**
 * Foto del estado del tiempo real, para el panel de diagnóstico: cuántos sockets
 * hay conectados en total y cuántos en la bandeja del call center (los que reciben
 * `chat:message` en vivo). Si `callcenter` es 0 mientras hay agentes con el chat
 * abierto, el tiempo real NO está llegando y toca revisar la conexión del socket.
 */
function getRealtimeStats() {
  if (!io) return { up: false, totalSockets: 0, callcenterSockets: 0 };
  let callcenterSockets = 0;
  try {
    callcenterSockets = io.sockets.adapter.rooms.get('callcenter')?.size || 0;
  } catch {
    callcenterSockets = 0;
  }
  return {
    up: true,
    totalSockets: io.of('/').sockets.size,
    callcenterSockets,
  };
}

/**
 * Emite a la sala de una clínica.
 */
function emitToClinic(clinicId, event, payload) {
  if (!io || !clinicId) return;
  io.to(`clinic:${clinicId}`).emit(event, payload);
}

/**
 * Emite a un usuario específico (todas sus sesiones abiertas).
 */
function emitToUser(userId, event, payload) {
  if (!io || !userId) return;
  io.to(`user:${userId}`).emit(event, payload);
}

/**
 * Emite a todos los usuarios con un rol específico en una clínica.
 */
function emitToRole(clinicId, role, event, payload) {
  if (!io || !clinicId || !role) return;
  io.to(`clinic:${clinicId}:role:${role}`).emit(event, payload);
}

/**
 * Emite a TODA la bandeja del call center (todos los agentes, sin importar su
 * sucursal). Se usa para los eventos de chat, que son globales del call center.
 */
function emitToCallCenter(event, payload) {
  if (!io) return;
  const isPrivateChatEvent = /^(chat|call):/.test(String(event || ''));
  const conversationId = payload?.conversationId || payload?.id || null;
  if (!isPrivateChatEvent || !conversationId) {
    io.to('callcenter').emit(event, payload);
    return;
  }

  // Los eventos con contenido del chat siguen el mismo candado de workflow que
  // la API. `assignedTo` no restringe: la bandeja normal continua compartida. La
  // consulta se hace aquí para cubrir todos los emisores existentes (Cloud, QR,
  // workflows, llamadas y cambios de oportunidad) sin dejar una vía lateral.
  const Conversation = require('./models/Conversation');
  Conversation.findById(conversationId)
    .select('workflowRestrictedTo workflowRestrictionActive')
    .lean()
    .then((conv) => {
      if (!io || !conv) return;
      const restrictedTo = String(ownerIdOf(conv) || '');
      let target = io.to('callcenter-supervisors');
      if (!restrictedTo) {
        target = target.to('callcenter-agents');
      } else if (restrictionIsActive(conv)) {
        target = target.to(`user:${restrictedTo}`);
      } else {
        target = target.to('callcenter-agents').except(`user:${restrictedTo}`);
      }
      target.emit(event, payload);
    })
    .catch((err) => console.error('[realtime] no se pudo resolver acceso al chat:', err.message));
}

/**
 * Aviso mínimo de asignación/privacidad. `restrictedTo` identifica al asesor y
 * `restrictionActive` indica si está en turno. `assignedTo` por sí solo conserva
 * la asignación compartida tradicional.
 */
function emitChatAssignment({
  conversationId,
  assignedTo,
  assignedToName = '',
  restrictedTo = null,
  restrictionActive = !!restrictedTo,
}) {
  if (!io || !conversationId) return;
  io.to('callcenter').emit('chat:assignment', {
    conversationId: String(conversationId),
    assignedTo: assignedTo ? String(assignedTo) : null,
    assignedToName: String(assignedToName || '').slice(0, 80),
    restrictedTo: restrictedTo ? String(restrictedTo) : null,
    restrictionActive: !!restrictedTo && restrictionActive !== false,
  });
}

module.exports = {
  init, getIO, getRealtimeStats, emitToClinic, emitToUser, emitToRole, refreshNursingRooms,
  emitToCallCenter, emitChatAssignment,
};
