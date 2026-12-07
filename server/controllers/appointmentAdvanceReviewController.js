const mongoose = require('mongoose');
const Appointment = require('../models/Appointment');
const Conversation = require('../models/Conversation');
const Message = require('../models/Message');
const Patient = require('../models/Patient');
const advances = require('../services/appointmentAdvances');
const { sucursalesDelSaldo } = require('../utils/saldoAFavor');
const media = require('../utils/chatMedia');
const sid = (v) => String(v?._id || v || '');
const fail = (message, status = 400) => Object.assign(new Error(message), { status });

async function context(req, chosen) {
  if (![req.params.id, req.params.appointmentId].every(mongoose.isValidObjectId)) throw fail('Pago no encontrado', 404);
  const clinics = await sucursalesDelSaldo(req.clinicId);
  const appointment = await Appointment.findOne({ _id: req.params.appointmentId, patient: req.params.id, clinic: { $in: clinics } });
  if (!appointment || !advances.requiresReview(appointment) || !(appointment.advanceAmount > 0)) throw fail('Pago no encontrado en los registros desde el 7 de diciembre de 2026', 404);
  // Se usa el chat de origen, nunca se adivina por nombre o teléfono. Si la cita
  // no tiene origen, el revisor elige entre los chats vinculados al mismo paciente.
  const conversations = await Conversation.find(appointment.conversation
    ? { _id: appointment.conversation }
    : { patient: appointment.patient }).select('_id clinic contactName phone channel').lean();
  const conversation = chosen ? conversations.find((c) => sid(c) === sid(chosen)) : conversations.length === 1 ? conversations[0] : null;
  if (chosen && !conversation) throw fail('El chat seleccionado no corresponde al pago de este paciente', 403);
  return { appointment, conversations, conversation };
}

exports.chat = async (req, res) => {
  try {
    const { appointment, conversations, conversation } = await context(req, req.query?.conversation);
    const patient = await Patient.findById(appointment.patient).select('firstName lastName').lean();
    let messages = [];
    let next = null;
    if (conversation) {
      const cursor = req.query?.before;
      if (cursor && !mongoose.isValidObjectId(cursor)) throw fail('Página de mensajes inválida');
      messages = await Message.find({ clinic: conversation.clinic, conversation: conversation._id, ...(cursor ? { _id: { $lt: cursor } } : {}) })
        .select('kind direction body mediaUrl mediaType mediaName createdAt sentByName replyTo.body')
        .sort({ _id: -1 }).limit(81).lean();
      const hasMore = messages.length > 80;
      messages = messages.slice(0, 80);
      next = hasMore ? sid(messages[messages.length - 1]) : null;
      messages = (await media.normalizeStoredMessageMedia(messages.reverse(), conversation.clinic)).map(media.sanitizeMessageForSocket);
    }
    res.json({ patientName: `${patient?.firstName || ''} ${patient?.lastName || ''}`.trim(),
      appointment: { _id: appointment._id, serviceName: appointment.serviceName, date: appointment.date,
        advanceAmount: appointment.advanceAmount, advanceMethod: appointment.advanceMethod, advanceReportedAt: appointment.advanceReportedAt || appointment.createdAt,
        confirmed: !!appointment.advancePaymentRef, verifiedAt: appointment.advanceVerifiedAt },
      conversations, conversation: conversation?._id || null, messages, next });
  } catch (e) { res.status(e.status || 500).json({ message: e.message }); }
};

exports.confirm = async (req, res) => {
  try {
    const { appointment, conversation } = await context(req, req.body?.conversation);
    if (appointment.advancePaymentRef) return res.json({ appointment: appointment._id, payment: appointment.advancePaymentRef, alreadyConfirmed: true });
    const pending = await advances.pending(req.clinicId, req.params.id);
    if (!pending.some((a) => sid(a) === sid(appointment))) throw fail('Este pago ya fue incorporado o requiere revisar sus cobros.', 409);
    if (!conversation) throw fail('Vincula la cita o el paciente con el chat del comprobante antes de confirmar.', 409);
    if (!await Message.exists({ clinic: conversation.clinic, conversation: conversation._id, kind: { $ne: 'event' } })) throw fail('No hay mensajes del pago disponibles para revisar en este chat.', 409);
    if (req.body.reviewed !== true) throw fail('Confirma que revisaste la conversación y verificaste la recepción del dinero.');
    if (!['efectivo', 'transferencia', 'tarjeta_credito', 'tarjeta_debito'].includes(req.body.advanceMethod)) throw fail('Selecciona la forma de pago verificada.');
    if (!Number.isFinite(Number(req.body.amount)) || Number(req.body.amount) !== appointment.advanceAmount) throw fail('El importe cambió. Actualiza el chat antes de confirmar.', 409);
    appointment.advanceMethod = req.body.advanceMethod;
    const saved = await advances.saveAppointment(appointment, req, { confirmLegacy: true, verification: {
      amount: Number(req.body.amount), patient: appointment.patient, clinic: appointment.clinic, conversation: conversation._id, appointmentConversation: appointment.conversation,
    } });
    res.json({ appointment: saved._id, payment: saved.advancePaymentRef });
  } catch (e) { res.status(e.status || 500).json({ message: e.message }); }
};
