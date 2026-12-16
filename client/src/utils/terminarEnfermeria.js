import api from '../api/axios';

/**
 * ENFERMERÍA TERMINA SU PARTE (la usan la ficha y la agenda).
 *
 * En un paso compartido —uno hace la hidroterapia, otro pone el suero— se puede cerrar
 * con el suero sin registrar: le queda a quien sigue. El servidor lo avisa y aquí se
 * pregunta. Devuelve la cita actualizada, o null si se arrepintió.
 */
export async function terminarParteDeEnfermeria(appointmentId, { todos = false } = {}) {
  const url = `/appointments/${appointmentId}/nurse-complete`;
  // `terminarParaTodos` cierra también las partes de los compañeros del paso.
  const body = todos ? { terminarParaTodos: true } : {};
  try {
    return (await api.post(url, body)).data;
  } catch (err) {
    if (err.response?.data?.code !== 'NURSING_SERUM_LEFT_TO_PARTNER') throw err;
    if (!window.confirm(`${err.response.data.message}\n\n¿Terminar solo tu parte?`)) return null;
    return (await api.post(url, { ...body, dejarSueroPendiente: true })).data;
  }
}
