/**
 * REGISTRO DE PETICIONES LENTAS.
 *
 * El aviso «Conexión lenta: esperando al servidor…» salía sin que quedara rastro de qué
 * pantalla lo había causado ni por qué. Toda petición que pase de UMBRAL_MS deja UNA
 * línea en el log de pm2, con lo necesario para saber de quién es la culpa:
 *
 *   [lento] GET /api/appointments?startDate&endDate 200 5230ms consultas=15 base=4100ms cpu=3ms rol=cajero
 *
 *   consultas  viajes a la base que hizo la petición
 *   base       tiempo con al menos una consulta en vuelo: si es casi todo, es la base
 *   cpu        retraso máximo del servidor en el último tramo: si es alto, es el VPS
 *
 * PRIVACIDAD: de la dirección solo se guardan los NOMBRES de los filtros, nunca sus
 * valores (ahí viajan nombres, cédulas y teléfonos), y los ids se tapan.
 *
 * Se leen con: grep '\[lento\]' ~/.pm2/logs/clinica-api-error-0.log | tail -50
 */
const { AsyncLocalStorage } = require('node:async_hooks');
const { monitorEventLoopDelay } = require('node:perf_hooks');

const UMBRAL_MS = Number(process.env.SLOW_REQUEST_MS) || 2000;

const contexto = new AsyncLocalStorage();

/**
 * Cuenta los viajes a la base con los eventos del POOL de conexiones: cada operación (y
 * cada lote extra de un listado) pide una conexión y la devuelve al terminar, dentro del
 * contexto de la petición que la lanzó.
 *
 * NO usar `monitorCommands`: con él el driver decodifica cada respuesta DOS veces (una
 * para el evento y otra para quien la pidió), y eso es CPU tirada en los listados grandes.
 */
function observarBase(client) {
  client.on('connectionCheckOutStarted', () => {
    const c = contexto.getStore();
    if (!c) return;
    c.consultas += 1;
    if (c.abiertas === 0) c.desde = performance.now();
    c.abiertas += 1;
  });
  const fin = () => {
    const c = contexto.getStore();
    if (!c || c.abiertas === 0) return;
    c.abiertas -= 1;
    if (c.abiertas === 0) c.base += performance.now() - c.desde;
  };
  client.on('connectionCheckedIn', fin);
  client.on('connectionCheckOutFailed', fin);
}

/** `/api/patients/665f…?search=ana` → `/api/patients/:id?search` */
function rutaSinDatos(url) {
  const [ruta, filtros = ''] = String(url || '').split('?');
  const limpia = ruta.split('/').map((parte) => (
    /^[a-z][a-z-]*(\.[a-z]+)?$/i.test(parte) || parte === '' ? parte : ':id'
  )).join('/');
  const nombres = [...new URLSearchParams(filtros).keys()].filter((k) => /^\w+$/.test(k));
  return nombres.length ? `${limpia}?${[...new Set(nombres)].join('&')}` : limpia;
}

let retraso = null;

function slowRequests(req, res, next) {
  if (!retraso) {
    retraso = monitorEventLoopDelay({ resolution: 20 });
    retraso.enable();
    setInterval(() => retraso.reset(), 60 * 1000).unref();
  }
  const inicio = performance.now();
  const c = { consultas: 0, abiertas: 0, desde: 0, base: 0 };
  res.on('finish', () => {
    const ms = performance.now() - inicio;
    if (ms < UMBRAL_MS) return;
    console.warn(
      `[lento] ${req.method} ${rutaSinDatos(req.originalUrl)} ${res.statusCode} ${Math.round(ms)}ms `
      + `consultas=${c.consultas} base=${Math.round(c.base)}ms cpu=${Math.round(retraso.max / 1e6)}ms rol=${req.role || '-'}`
    );
  });
  contexto.run(c, next);
}

module.exports = { slowRequests, observarBase, rutaSinDatos };
