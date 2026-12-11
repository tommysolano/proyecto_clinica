const router = require('express').Router();
const ctrl = require('../controllers/chatController');
const { auth, requireClinic, requireRole } = require('../middleware/auth');

// Webhook público (sin auth) — WhatsApp Business API (legacy / dev)
router.get('/webhook', ctrl.webhookVerify);
router.post('/webhook', ctrl.webhookReceive);

// Webhook ÚNICO global de WhatsApp (call center compartido por todas las sedes).
// El número se identifica por phone_number_id; la sede sale de la config global.
router.get('/webhook/whatsapp', ctrl.webhookWhatsappVerify);
router.post('/webhook/whatsapp', ctrl.webhookWhatsappReceive);
// Compatibilidad: la ruta antigua con :clinicId sigue funcionando (el param se ignora).
router.get('/webhook/whatsapp/:clinicId', ctrl.webhookWhatsappVerify);
router.post('/webhook/whatsapp/:clinicId', ctrl.webhookWhatsappReceive);

// Webhooks por canal con clinicId en URL (sin auth — los invoca Meta/TikTok).
router.get('/webhook/messenger/:clinicId', ctrl.webhookMessengerVerify);
router.post('/webhook/messenger/:clinicId', ctrl.webhookMessengerReceive);
router.get('/webhook/instagram/:clinicId', ctrl.webhookInstagramVerify);
router.post('/webhook/instagram/:clinicId', ctrl.webhookInstagramReceive);
router.get('/webhook/tiktok/:clinicId', ctrl.webhookTiktokVerify);
router.post('/webhook/tiktok/:clinicId', ctrl.webhookTiktokReceive);
// Vuelta del OAuth de la cuenta de TikTok (sin auth: la sede va en el state firmado).
router.get('/oauth/tiktok/callback', ctrl.tiktokOauthCallback);

// El resto requiere auth + clínica
router.use(auth, requireClinic);
// Bandeja ÚNICA: todas las rutas del chat operan sobre la sede del call center,
// para que todos los agentes (de cualquier sucursal) compartan la misma bandeja.
router.use(require('../middleware/callCenterScope'));

const CALL_CENTER_ROLES = ['admin', 'call_center', 'marketing'];

// IMPORTANTE: rutas específicas ANTES de las paramétricas (/:id/...)
router.get('/stats', requireRole('admin', 'marketing'), ctrl.getStats);
// Cumplimiento de horario: primer/último mensaje escrito a mano por día y agente.
router.get('/agent-activity', requireRole('admin', 'marketing'), ctrl.getAgentActivity);

// Mensajes guardados (canned/saved replies)
router.get('/saved-replies', requireRole(...CALL_CENTER_ROLES), ctrl.listSavedReplies);
// Carpetas: ANTES de las rutas '/:id' (si no, DELETE /folders casa con /:id id='folders').
router.get('/saved-replies/folders', requireRole(...CALL_CENTER_ROLES), ctrl.listSavedReplyFolders);
router.post('/saved-replies/folders', requireRole(...CALL_CENTER_ROLES), ctrl.createSavedReplyFolder);
router.put('/saved-replies/folders', requireRole(...CALL_CENTER_ROLES), ctrl.renameSavedReplyFolder); // { path, name }
router.delete('/saved-replies/folders', requireRole(...CALL_CENTER_ROLES), ctrl.deleteSavedReplyFolder); // ?path=...&mode=
// Multipart opcional: el cliente puede mandar el archivo EN CRUDO (FormData)
// o el data URL en JSON como siempre. Ver chatController.mediaUploadMiddleware.
router.post('/saved-replies/upload', requireRole(...CALL_CENTER_ROLES), ctrl.mediaUploadMiddleware, ctrl.uploadSavedReplyMedia);
router.post('/saved-replies/test', requireRole(...CALL_CENTER_ROLES), ctrl.testSavedReply);
router.post('/saved-replies', requireRole(...CALL_CENTER_ROLES), ctrl.createSavedReply);
router.post('/saved-replies/:id/used', requireRole(...CALL_CENTER_ROLES), ctrl.markSavedReplyUsed);
router.put('/saved-replies/:id', requireRole(...CALL_CENTER_ROLES), ctrl.updateSavedReply);
router.delete('/saved-replies/:id', requireRole(...CALL_CENTER_ROLES), ctrl.deleteSavedReply);

// Llamadas de voz por WhatsApp (Calling API de Meta). Las rutas por :callId van
// antes que las paramétricas de conversación para que /calls no se confunda con
// un id de chat.
//
// El ADMINISTRADOR NO LLAMA (sep-2026): las llamadas son de call center y
// marketing. El super-admin sí, pero no hace falta listarlo: `requireRole`
// siempre lo deja pasar. El cliente aplica la misma regla (WhatsappCallContext).
const CALL_ROLES = ['call_center', 'marketing'];
const callCtrl = require('../controllers/callController');
// Registro de llamadas (Fénix): solo lectura, así que también lo ve el
// administrador aunque no llame.
router.get('/calls/log', requireRole(...CALL_CENTER_ROLES), require('../controllers/callLogController').callLog);
router.get('/calls/ice-config', requireRole(...CALL_ROLES), callCtrl.getIceConfig);
router.get('/calls/pending', requireRole(...CALL_ROLES), callCtrl.getPendingCall);
router.post('/calls/:callId/accept', requireRole(...CALL_ROLES), callCtrl.acceptCall);
router.post('/calls/:callId/reject', requireRole(...CALL_ROLES), callCtrl.rejectCall);
router.post('/calls/:callId/terminate', requireRole(...CALL_ROLES), callCtrl.terminateCall);

// Automatizaciones (workflows) desde el chat: listar activas y disparar a mano.
router.get('/workflows-list', requireRole(...CALL_CENTER_ROLES), ctrl.listWorkflowsForChat);
// Compañeros a los que se puede transferir un chat (va antes de las rutas '/:id').
router.get('/assignable-users', requireRole(...CALL_CENTER_ROLES), ctrl.listAssignableUsers);

// Mensajes automáticos (legacy)
router.get('/auto-messages', requireRole(...CALL_CENTER_ROLES), ctrl.listAutoMessages);
router.post('/auto-messages', requireRole(...CALL_CENTER_ROLES), ctrl.createAutoMessage);
router.put('/auto-messages/:id', requireRole(...CALL_CENTER_ROLES), ctrl.updateAutoMessage);
router.delete('/auto-messages/:id', requireRole(...CALL_CENTER_ROLES), ctrl.deleteAutoMessage);

// Flujos de mensajes (carpetas + flujos con pasos)
const flowCtrl = require('../controllers/flowController');
router.get('/flow-folders', requireRole(...CALL_CENTER_ROLES), flowCtrl.listFolders);
router.post('/flow-folders', requireRole(...CALL_CENTER_ROLES), flowCtrl.createFolder);
router.put('/flow-folders/:id', requireRole(...CALL_CENTER_ROLES), flowCtrl.renameFolder);
router.delete('/flow-folders/:id', requireRole(...CALL_CENTER_ROLES), flowCtrl.deleteFolder);
router.get('/flows', requireRole(...CALL_CENTER_ROLES), flowCtrl.listFlows);
router.post('/flows', requireRole(...CALL_CENTER_ROLES), flowCtrl.createFlow);
router.get('/flows/:id', requireRole(...CALL_CENTER_ROLES), flowCtrl.getFlow);
router.put('/flows/:id', requireRole(...CALL_CENTER_ROLES), flowCtrl.updateFlow);
router.delete('/flows/:id', requireRole(...CALL_CENTER_ROLES), flowCtrl.deleteFlow);

// Galería de imágenes
router.get('/gallery', requireRole(...CALL_CENTER_ROLES), ctrl.listGallery);
router.post('/gallery', requireRole(...CALL_CENTER_ROLES), ctrl.mediaUploadMiddleware, ctrl.uploadGallery);
router.delete('/gallery/:id', requireRole(...CALL_CENTER_ROLES), ctrl.deleteGalleryItem);

// Vista global de oportunidades
router.get('/opportunities/all', requireRole(...CALL_CENTER_ROLES), ctrl.listAllOpportunities);
// Nombres y etiquetas que YA existen, para los buscadores del modal de
// oportunidades (escribirlos a mano partía el embudo por una tilde).
router.get('/opportunities/catalog', requireRole(...CALL_CENTER_ROLES), ctrl.opportunityCatalog);
// Analíticas del embudo (todo agregado en la base). Mismos roles que la página
// /analytics: el call center no la ve.
router.get('/opportunities/analytics', requireRole('admin', 'marketing'), ctrl.opportunityAnalytics);
// Quiénes hay detrás de una barra de la gráfica (para abrir su chat desde ahí).
router.get('/opportunities/analytics/detail', requireRole('admin', 'marketing'), ctrl.opportunityAnalyticsDetail);
router.post('/opportunities/bulk-whatsapp', requireRole(...CALL_CENTER_ROLES), ctrl.bulkWhatsappOpportunities);

// Números (globales) conectados, para el selector "responder desde" del chat.
router.get('/accounts', requireRole(...CALL_CENTER_ROLES), ctrl.listChatAccounts);

// Contadores de chats NO LEÍDOS (para los badges del riel): { mine, all }.
// Antes de '/:id' para que no lo capture como un id.
router.get('/unread-counts', requireRole(...CALL_CENTER_ROLES), ctrl.unreadCounts);

router.get('/', requireRole(...CALL_CENTER_ROLES), ctrl.listConversations);
router.get('/patient/:patientId', requireRole(...CALL_CENTER_ROLES), ctrl.listPatientConversations);
router.post('/', requireRole(...CALL_CENTER_ROLES), ctrl.createConversation);
router.post('/simulate', requireRole('admin', 'marketing'), ctrl.simulateIncoming);

// Desde aquí todas las rutas operan sobre una conversación concreta. El middleware
// aplica el candado de asignación antes de leer mensajes, llamadas o datos del chat.
router.use('/:id', ctrl.requireConversationAccess);

router.post('/:id/run-workflow', requireRole(...CALL_CENTER_ROLES), ctrl.runWorkflowManually);
// Automatizaciones que YA se activaron en este chat (panel del contacto).
router.get('/:id/automations', requireRole(...CALL_CENTER_ROLES), ctrl.listChatAutomations);

router.get('/:id', requireRole(...CALL_CENTER_ROLES), ctrl.getConversation);
router.put('/:id', requireRole(...CALL_CENTER_ROLES), ctrl.updateConversation);
// Fijar por qué número (global) se responde ESTA conversación (normalmente se enlaza solo al recibir).
router.patch('/:id/account', requireRole(...CALL_CENTER_ROLES), ctrl.setConversationAccount);
router.post('/:id/assign', requireRole(...CALL_CENTER_ROLES), ctrl.assignConversation);
router.post('/:id/auto-assign', requireRole(...CALL_CENTER_ROLES), ctrl.autoAssign);
router.get('/:id/notes', requireRole(...CALL_CENTER_ROLES), ctrl.listInternalNotes);
router.post('/:id/notes', requireRole(...CALL_CENTER_ROLES), ctrl.addInternalNote);
router.post('/:id/suggest-reply', requireRole(...CALL_CENTER_ROLES), ctrl.suggestReply);
router.post('/:id/summary', requireRole(...CALL_CENTER_ROLES), ctrl.summarizeConversation);
router.post('/:id/featured', requireRole(...CALL_CENTER_ROLES), ctrl.toggleFeatured);
router.post('/:id/read', requireRole(...CALL_CENTER_ROLES), ctrl.markConversationRead);
router.post('/:id/block', requireRole(...CALL_CENTER_ROLES), ctrl.toggleBlocked);
router.post('/:id/opportunity', requireRole(...CALL_CENTER_ROLES), ctrl.setOpportunity);
router.delete('/:id/opportunity', requireRole(...CALL_CENTER_ROLES), ctrl.removeOpportunity);
router.post('/:id/opportunities', requireRole(...CALL_CENTER_ROLES), ctrl.addOpportunity);
router.put('/:id/opportunities/:idx', requireRole(...CALL_CENTER_ROLES), ctrl.updateOpportunityAt);
router.delete('/:id/opportunities/:idx', requireRole(...CALL_CENTER_ROLES), ctrl.removeOpportunityAt);

// Llamadas de un chat concreto.
router.get('/:id/calling-status', requireRole(...CALL_ROLES), callCtrl.getCallingStatus);
router.post('/:id/calling-enable', requireRole('marketing'), callCtrl.enableCalling);
// Solo lectura (las llamadas dentro del hilo): también el administrador.
router.get('/:id/calls', requireRole(...CALL_CENTER_ROLES), callCtrl.listCalls);
router.post('/:id/call', requireRole(...CALL_ROLES), callCtrl.startCall);
router.post('/:id/call-permission', requireRole(...CALL_ROLES), callCtrl.requestCallPermission);

router.get('/:id/messages', requireRole(...CALL_CENTER_ROLES), ctrl.listMessages);
router.post('/:id/messages', requireRole(...CALL_CENTER_ROLES), ctrl.sendMessage);
// Vuelve a pedirle a WhatsApp el archivo de un mensaje cuyo adjunto no bajó.
router.post('/:id/messages/:messageId/retry-media', requireRole(...CALL_CENTER_ROLES), ctrl.retryMessageMedia);
router.post('/:id/send-image', requireRole(...CALL_CENTER_ROLES), ctrl.sendGalleryImage);
router.post(
  '/:id/register-patient',
  requireRole(...CALL_CENTER_ROLES),
  ctrl.registerPatientFromChat
);
// Asignar el chat a un paciente YA registrado (cambió de número, etc.).
router.post(
  '/:id/link-patient',
  requireRole(...CALL_CENTER_ROLES),
  ctrl.linkPatientToChat
);
router.post(
  '/:id/appointment',
  requireRole(...CALL_CENTER_ROLES),
  ctrl.createAppointmentFromChat
);
router.post(
  '/:id/quotation',
  requireRole(...CALL_CENTER_ROLES),
  ctrl.createQuotationFromChat
);

module.exports = router;
