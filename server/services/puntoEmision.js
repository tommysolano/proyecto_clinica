/**
 * PUNTOS DE EMISIÓN: de qué serie (estab-ptoEmi) emite cada usuario y cómo se reserva el número.
 *
 * Regla única para facturas, notas de crédito, ventas y caja:
 *  - Sucursal SIN puntos creados → modo anterior: la serie única de InvoicingConfig.
 *  - Sucursal CON puntos → cada usuario emite desde SU punto (uno por usuario); sin punto
 *    asignado no puede facturar ni abrir caja (400 SIN_PUNTO_EMISION).
 *
 * LA CONFIGURACIÓN SRI ES DE LA EMPRESA (29-10-2026). Emisor, certificado y puntos viven en
 * UNA sucursal de la empresa (la que tiene la configuración: hoy Central) y valen para todas
 * sus sucursales. Antes se buscaban en la sucursal activa y quien cobraba en otra (p.ej.
 * Laboratorio) guardaba la venta sin factura y sin aviso. `sucursalSri` resuelve esa sucursal.
 */
const PuntoEmision = require('../models/PuntoEmision');
const InvoicingConfig = require('../models/InvoicingConfig');

const httpError = (status, message, code) => Object.assign(new Error(message), { status, code });

const MSG_SIN_PUNTO =
  'No tienes un punto de emisión asignado en esta empresa. Pide al administrador que te asigne uno en Configuración SRI → Puntos de emisión.';

/**
 * Sucursal que guarda la configuración SRI de la empresa de `clinicId`: la propia si tiene
 * una (empresas o sucursales con emisor propio) y, si no, la de su empresa que la tenga.
 * Sin ninguna, la misma sucursal (todo sigue como si no hubiera configuración).
 */
async function sucursalSri(clinicId) {
  if (!clinicId) return clinicId;
  const { companyCacheVersion } = require('../utils/companies');
  const key = String(clinicId);
  const version = `${InvoicingConfig.cacheVersion()}:${companyCacheVersion()}`;
  const hit = cacheSri.get(key);
  if (hit && hit.version === version && Date.now() - hit.at < SRI_TTL_MS) return hit.sri;
  const sri = await buscarSucursalSri(clinicId);
  cacheSri.set(key, { sri, version, at: Date.now() });
  return sri;
}

/**
 * Se recuerda 30 s: la respuesta cambia una vez al año y la pedían todas las pestañas
 * abiertas cada 30 s (16-dic-2026: unas 30.000 lecturas de la configuración en 6 horas).
 * Crear o borrar una configuración, o mover una sucursal de empresa, la olvida al momento.
 */
const SRI_TTL_MS = 30 * 1000;
const cacheSri = new Map(); // sucursal -> { sri, version, at }

async function buscarSucursalSri(clinicId) {
  if (await InvoicingConfig.exists({ clinic: clinicId })) return clinicId;
  const { ensureCompanyCache, sisterClinicsSync } = require('../utils/companies');
  await ensureCompanyCache();
  const hermanas = sisterClinicsSync(clinicId, { includeInactive: true }).filter((id) => id !== String(clinicId));
  if (!hermanas.length) return clinicId;
  const cfg = await InvoicingConfig.findOne({ clinic: { $in: hermanas } }).sort({ createdAt: 1 }).select('clinic').lean();
  return cfg ? cfg.clinic : clinicId;
}

/** Configuración SRI de la empresa de la sucursal (documento mongoose), o null. */
async function configDeEmpresa(clinicId) {
  return InvoicingConfig.findOne({ clinic: await sucursalSri(clinicId) });
}

/** ¿La empresa ya trabaja con puntos de emisión? (basta con que exista uno, activo o no). */
async function sucursalUsaPuntos(clinicId) {
  return !!(await PuntoEmision.exists({ clinic: await sucursalSri(clinicId) }));
}

/** Punto ACTIVO asignado al usuario en la empresa, o null. */
async function puntoDelUsuario(clinicId, userId) {
  if (!clinicId || !userId) return null;
  return PuntoEmision.findOne({ clinic: await sucursalSri(clinicId), usuario: userId, activo: true });
}

/**
 * Punto obligatorio del usuario cuando la sucursal usa puntos. Devuelve null si la sucursal
 * aún no tiene puntos (modo anterior) y lanza 400 si los tiene pero el usuario no tiene uno.
 */
async function puntoRequerido(clinicId, userId) {
  if (!(await sucursalUsaPuntos(clinicId))) return null;
  const punto = await puntoDelUsuario(clinicId, userId);
  if (!punto) throw httpError(400, MSG_SIN_PUNTO, 'SIN_PUNTO_EMISION');
  return punto;
}

const MSG_CAJA_CERRADA =
  'No puedes facturar hasta tener la caja abierta. Abre tu caja en Caja (Apertura/Cierre) y vuelve a intentarlo.';

/**
 * LA CAJA ES DEL PUNTO DE EMISIÓN, NO DE LA SUCURSAL (19-11-2026). El punto vale en toda la
 * empresa, así que su caja también: abierta en una sucursal, es la MISMA caja al entrar por
 * otra sucursal (se ve, se cobra y se cierra desde cualquiera). Antes cada sucursal buscaba
 * «su» caja, ofrecía abrir otra y el mismo punto quedaba con dos cajas abiertas (Jeniffer,
 * 003-001, en Extensión y Laboratorio).
 *
 * Filtro de la caja ABIERTA del usuario: con punto, la de su punto (en cualquier sucursal) o,
 * por compatibilidad, una suya sin punto en esta sucursal; sin punto, la suya de esta sucursal.
 */
function filtroCajaAbierta(clinicId, userId, punto) {
  if (punto?._id) {
    return { status: 'ABIERTA', openedBy: userId, $or: [{ puntoEmision: punto._id }, { clinic: clinicId, puntoEmision: null }] };
  }
  return { clinic: clinicId, status: 'ABIERTA', openedBy: userId };
}

/** ¿El usuario tiene su caja ABIERTA? (con punto, en cualquier sucursal; ver filtroCajaAbierta). */
async function cajaAbiertaDelUsuario(clinicId, userId, punto) {
  if (!clinicId || !userId) return false;
  const p = punto === undefined ? await puntoDelUsuario(clinicId, userId) : punto;
  const CashClosing = require('../models/CashClosing');
  return !!(await CashClosing.exists(filtroCajaAbierta(clinicId, userId, p)));
}

/**
 * BLOQUEO DE FACTURACIÓN SIN CAJA (nov-2026). Quien factura electrónicamente (tiene punto de
 * emisión) no cobra ni factura con la caja cerrada: todo lo que cobra tiene que caer en una
 * caja suya para que su cierre cuadre. Lanza 409 CAJA_CERRADA; sin punto no aplica.
 * `punto` evita volver a buscarlo cuando quien llama ya lo tiene.
 */
async function assertCajaAbiertaParaFacturar(clinicId, userId, punto) {
  const p = punto === undefined ? await puntoDelUsuario(clinicId, userId) : punto;
  if (!p) return;
  if (!(await cajaAbiertaDelUsuario(clinicId, userId, p))) throw httpError(409, MSG_CAJA_CERRADA, 'CAJA_CERRADA');
}

/** Ambiente del SRI de un punto: el suyo o, si no lo tiene definido, el de la configuración. */
function ambienteDelPunto(punto, config) {
  return punto?.ambiente || config?.ambiente || '1';
}

/**
 * Serie con la que emite `userId`: { punto, estab, ptoEmi, dirEstablecimiento, ambiente }.
 * `punto` es null en el modo anterior (serie de la configuración).
 */
async function serieDelEmisor(clinicId, userId, config) {
  return serieDePunto(await puntoRequerido(clinicId, userId), config);
}

/** Serie de un punto concreto (null = la de la configuración). */
function serieDePunto(punto, config) {
  const dirConfig = config.direccionEstablecimiento || config.direccionMatriz || '';
  if (!punto) {
    return {
      punto: null,
      estab: config.establecimiento || '001',
      ptoEmi: config.puntoEmision || '001',
      dirEstablecimiento: dirConfig,
      ambiente: config.ambiente || '1',
    };
  }
  return {
    punto,
    estab: punto.establecimiento,
    ptoEmi: punto.codigo,
    dirEstablecimiento: punto.direccionEstablecimiento || dirConfig,
    ambiente: ambienteDelPunto(punto, config),
  };
}

/**
 * Serie de una NOTA DE CRÉDITO (dic-2026): el punto de quien la emite y, si no tiene uno
 * (contabilidad no tiene caja), el punto que emitió la factura que se acredita.
 */
async function serieParaNotaCredito(clinicId, userId, config, invoice) {
  if (await puntoDelUsuario(clinicId, userId) || !(await sucursalUsaPuntos(clinicId))) return serieDelEmisor(clinicId, userId, config);
  const punto = await PuntoEmision.findOne({
    clinic: await sucursalSri(clinicId), activo: true, establecimiento: invoice.estab, codigo: invoice.ptoEmi,
  });
  if (!punto) {
    throw httpError(400, `No tienes un punto de emisión asignado y el de la factura (${invoice.estab}-${invoice.ptoEmi}) no está activo. Pide al administrador que te asigne uno en Configuración SRI → Puntos de emisión.`, 'SIN_PUNTO_EMISION');
  }
  return serieDePunto(punto, config);
}

/**
 * Serie para VOLVER A FACTURAR una factura no autorizada (dic-2026): la misma caja que la
 * emitió, con su siguiente número. Así la factura nueva sigue en la serie de su sucursal
 * aunque la emita un administrador o contabilidad (que no tienen esa caja). Sin puntos en la
 * sucursal, la serie de la configuración.
 */
async function serieDeFactura(clinicId, config, invoice) {
  const punto = invoice.puntoEmision
    ? await PuntoEmision.findOne({ _id: invoice.puntoEmision, activo: true })
    : await PuntoEmision.findOne({ clinic: await sucursalSri(clinicId), activo: true, establecimiento: invoice.estab, codigo: invoice.ptoEmi });
  if (punto) return serieDePunto(punto, config);
  if (!invoice.puntoEmision && !(await sucursalUsaPuntos(clinicId))) return serieDePunto(null, config);
  throw httpError(400, `La caja de esta factura (${invoice.estab}-${invoice.ptoEmi}) no está activa. Actívela en Configuración SRI → Puntos de emisión.`, 'PUNTO_INACTIVO');
}

/**
 * Ambiente con el que se emite desde la serie `estab-ptoEmi` (retenciones, que eligen la
 * serie a mano): el del punto de esa serie; sin punto, el de la configuración.
 */
async function ambienteDeSerie(clinicId, estab, ptoEmi, config) {
  const punto = await PuntoEmision.findOne({ clinic: await sucursalSri(clinicId), establecimiento: estab, codigo: ptoEmi })
    .select('ambiente').lean();
  return ambienteDelPunto(punto, config);
}

const CAMPO = { factura: 'secuencialFactura', notaCredito: 'secuencialNotaCredito' };

/**
 * Reserva ATÓMICA del siguiente secuencial (9 dígitos) de la serie para `tipo`
 * ('factura' | 'notaCredito'). Nunca entrega el mismo número dos veces, aunque dos cajas
 * emitan en el mismo instante.
 */
async function reservarSecuencial(serie, tipo, config) {
  if (!serie.punto) {
    return tipo === 'factura' ? config.reserveSequential() : config.reserveCreditNoteSequential();
  }
  const campo = CAMPO[tipo];
  if (!campo) throw new Error(`Tipo de comprobante desconocido: ${tipo}`);
  const antes = await PuntoEmision.findOneAndUpdate(
    { _id: serie.punto._id, activo: true },
    { $inc: { [campo]: 1 } },
    { new: false }
  );
  if (!antes) throw httpError(400, 'Tu punto de emisión fue desactivado. Pide al administrador que lo revise.', 'SIN_PUNTO_EMISION');
  // Contadores informativos de la configuración (no numeran nada).
  const stats = tipo === 'factura'
    ? { $inc: { invoiceCount: 1 }, $set: { lastInvoiceDate: new Date() } }
    : { $inc: { creditNoteCount: 1 } };
  await InvoicingConfig.updateOne({ clinic: config.clinic }, stats);
  return String(antes[campo]).padStart(9, '0');
}

/**
 * Series para elegir al emitir retenciones: las de `establishments[]`/par único de la
 * configuración más las de los puntos de emisión activos, agrupadas por establecimiento.
 */
async function seriesDisponibles(clinicId, config) {
  const porEstab = new Map();
  const add = (estab, pto, name = '') => {
    if (!estab || !pto) return;
    const cur = porEstab.get(estab) || { estab, name, puntosEmision: [] };
    if (!cur.name && name) cur.name = name;
    if (!cur.puntosEmision.includes(pto)) cur.puntosEmision.push(pto);
    porEstab.set(estab, cur);
  };
  const usaPuntos = await sucursalUsaPuntos(clinicId);
  const puntos = usaPuntos
    ? await PuntoEmision.find({ clinic: await sucursalSri(clinicId), activo: true }).sort({ establecimiento: 1, codigo: 1 }).lean()
    : [];
  if (!usaPuntos) {
    for (const s of config.availableSeries()) for (const p of s.puntosEmision) add(s.estab, p, s.name);
  } else {
    // Con puntos, la lista suelta de la configuración solo suma lo que esté declarado a mano.
    for (const s of (config.establishments || [])) for (const p of (s.puntosEmision || [])) add(s.estab, p, s.name);
  }
  for (const p of puntos) add(p.establecimiento, p.codigo);
  for (const v of porEstab.values()) v.puntosEmision.sort();
  return [...porEstab.values()].sort((a, b) => a.estab.localeCompare(b.estab));
}

const MSG_HABILITADO_SIN_PUNTO =
  'Estás habilitado para facturar electrónicamente pero no tienes un punto de emisión asignado. '
  + 'No puedes abrir caja ni cobrar hasta que el administrador te asigne uno en Configuración SRI → Puntos de emisión.';

/**
 * HABILITADO PARA FACTURAR PERO SIN PUNTO (nov-2026). Quien tiene la facturación activada
 * (`User.canBill`, la enciende el super admin) y no tiene un punto de emisión activo en la
 * empresa NO abre caja ni cobra: sin punto su venta no sale con su serie ni cae en su caja.
 * Antes pasaba sin aviso (sin punto no se exigía caja abierta) y cobraba fuera de toda caja.
 * Devuelve el punto (o null si el usuario no está habilitado y no tiene punto).
 */
async function assertHabilitadoConPunto(clinicId, user) {
  const punto = await puntoDelUsuario(clinicId, user?._id);
  if (!punto && user?.canBill) throw httpError(400, MSG_HABILITADO_SIN_PUNTO, 'HABILITADO_SIN_PUNTO');
  return punto;
}

module.exports = {
  MSG_SIN_PUNTO,
  MSG_HABILITADO_SIN_PUNTO,
  assertHabilitadoConPunto,
  MSG_CAJA_CERRADA,
  cajaAbiertaDelUsuario,
  filtroCajaAbierta,
  assertCajaAbiertaParaFacturar,
  sucursalSri,
  configDeEmpresa,
  sucursalUsaPuntos,
  puntoDelUsuario,
  puntoRequerido,
  serieDelEmisor,
  serieParaNotaCredito,
  serieDeFactura,
  ambienteDelPunto,
  ambienteDeSerie,
  reservarSecuencial,
  seriesDisponibles,
};
