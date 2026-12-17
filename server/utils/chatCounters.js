/**
 * CONTADORES DE LA BANDEJA SIN LEER TODOS LOS CHATS CADA VEZ.
 *
 * Medido el 16-dic-2026: estos contadores se llevaban cerca del 70 % del tiempo de lectura
 * de toda la base. Cada mensaje hacía que cada asesor conectado pidiera cinco conteos, y
 * casi todos recorrían los 53.856 chats… para encontrar 4 sin leer.
 *
 * Ahora se separa lo que tiene que estar al segundo de lo que no:
 *
 *   · SIN LEER y DESTACADOS: se leen siempre frescos. Son un puñado y cada uno tiene su
 *     índice, así que se traen esas filas y se cuentan aquí para quien pregunta.
 *   · EL TOTAL de la pestaña «Todos»: es un número de cinco cifras que cambia con cada
 *     contacto nuevo. Sale de un resumen agrupado que comparten TODOS los asesores y se
 *     rehace como mucho cada 30 s.
 */
const mongoose = require('mongoose');
const Conversation = require('../models/Conversation');

const TTL_MS = 30 * 1000;
const CAMPOS = 'assignedTo workflowRestrictedTo workflowRestrictionActive isFeatured';
const resumenes = new Map(); // clínica -> { at, promise }

const igual = (a, b) => !!a && !!b && String(a) === String(b);

async function leerResumen(clinicId) {
  const filas = await Conversation.aggregate([
    { $match: { clinic: new mongoose.Types.ObjectId(String(clinicId)) } },
    {
      $group: {
        _id: {
          assignedTo: '$assignedTo',
          workflowRestrictedTo: '$workflowRestrictedTo',
          workflowRestrictionActive: '$workflowRestrictionActive',
        },
        n: { $sum: 1 },
      },
    },
  ]);
  return filas.map((f) => ({ ...f._id, n: f.n }));
}

/** Cuántos chats hay por asignado y candado. Dos peticiones a la vez comparten la lectura. */
function resumen(clinicId) {
  const key = String(clinicId);
  const hit = resumenes.get(key);
  if (hit && Date.now() - hit.at < TTL_MS) return hit.promise;
  const promise = leerResumen(key);
  resumenes.set(key, { at: Date.now(), promise });
  // Un fallo no se recuerda: la próxima petición vuelve a leer.
  promise.catch(() => { if (resumenes.get(key)?.promise === promise) resumenes.delete(key); });
  return promise;
}

const sumar = (filas) => filas.reduce((total, f) => total + (f.n ?? 1), 0);

/**
 * Chats de la pestaña «Todos» (sin destacados) que ve quien pregunta.
 * `puedeVer(fila)` es la regla de visibilidad del chat; `excluirDestacados=false` los cuenta.
 */
async function totalBandeja({ clinicId, userId, puedeVer, mios = false, excluirDestacados = true }) {
  const [filas, destacados] = await Promise.all([
    resumen(clinicId),
    excluirDestacados ? Conversation.find({ clinic: clinicId, isFeatured: true }).select(CAMPOS).lean() : [],
  ]);
  const cuenta = (f) => puedeVer(f) && (!mios || igual(f.assignedTo, userId));
  return Math.max(0, sumar(filas.filter(cuenta)) - destacados.filter(cuenta).length);
}

/** Los cinco números de la cabecera de la bandeja. */
async function contadores({ clinicId, userId, puedeVer }) {
  const [filas, sinLeer, destacados] = await Promise.all([
    resumen(clinicId),
    Conversation.find({ clinic: clinicId, unreadCount: { $gt: 0 } }).select(CAMPOS).lean(),
    Conversation.find({ clinic: clinicId, isFeatured: true }).select(CAMPOS).lean(),
  ]);
  const mio = (f) => igual(f.assignedTo, userId);
  const todos = filas.filter(puedeVer);
  const noLeidos = sinLeer.filter(puedeVer);
  const marcados = destacados.filter(puedeVer);
  return {
    all: noLeidos.length,
    mine: noLeidos.filter(mio).length,
    featured: marcados.length,
    total: Math.max(0, sumar(todos) - marcados.length),
    totalMine: Math.max(0, sumar(todos.filter(mio)) - marcados.filter(mio).length),
  };
}

module.exports = { contadores, totalBandeja, _internals: { resumenes } };
