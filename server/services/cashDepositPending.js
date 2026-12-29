/**
 * EFECTIVO PENDIENTE DE DEPOSITAR, POR CAJA (29-12-2026).
 *
 * La página de Depósitos separa el efectivo por CAJA (punto de emisión) y deja juntar varias
 * en un mismo depósito. Las cajas son de la EMPRESA, no de la sucursal: Caja 1 cobra en Central
 * y en Laboratorio, Caja 3 en Extensión. Por eso aquí se lee el efectivo de todas las
 * sucursales que alcanza quien pregunta, y no solo el de la activa.
 *
 * De qué caja es cada documento:
 *  - Venta: la caja con la que se registró (`Sale.puntoEmision`).
 *  - Cobro de cartera o abono: no guardan caja. Es la que tenía ABIERTA quien lo registró en
 *    ese momento y, si no consta, la que esa persona tiene asignada (la misma regla del
 *    arqueo, que cuenta los cobros de quien abrió la caja).
 *
 * Lo importado de Contífico (sin caja ni usuario) va aparte y solo si se pide: son miles de
 * documentos de antes de usar el sistema y taparían los de verdad.
 */
const Sale = require('../models/Sale');
const Payment = require('../models/Payment');
const CashClosing = require('../models/CashClosing');
const PuntoEmision = require('../models/PuntoEmision');
const { normalizeSalePayments } = require('./salePayments');
const { sucursalSri } = require('./puntoEmision');

const SIN_CAJA = 'sin-caja';
const IMPORTADAS = 'importadas';
const TOPE = 5000;

const round2 = (n) => +Number(n || 0).toFixed(2);

/** Parte EN EFECTIVO de una venta (en una venta mixta no es su total). */
function efectivoDeVenta(sale) {
  const { rows } = normalizeSalePayments(sale);
  return round2(rows.filter((r) => r.method === 'efectivo').reduce((s, r) => s + r.amount, 0));
}

/** Límites de un rango de días 'YYYY-MM-DD' en hora local (Ecuador). */
function rangoDeDias(desde, hasta) {
  const dia = (v) => String(v).slice(0, 10);
  const rango = {};
  if (desde) rango.$gte = new Date(`${dia(desde)}T00:00:00`);
  if (hasta) rango.$lte = new Date(`${dia(hasta)}T23:59:59.999`);
  return rango;
}

const nombreDeCaja = (p) => (p ? `${p.nombre || 'Caja'} (${p.establecimiento}-${p.codigo})` : '');

/** Cajas (puntos de emisión) de la empresa, en orden de serie. */
async function cajasDeEmpresa(clinicId, session = null) {
  return PuntoEmision.find({ clinic: await sucursalSri(clinicId) })
    .select('establecimiento codigo nombre usuario activo')
    .populate('usuario', 'name')
    .sort({ establecimiento: 1, codigo: 1 })
    .session(session)
    .lean();
}

/** Devuelve `(usuario, fecha) => id de caja | null` para documentos que no guardan su caja. */
async function cajaPorUsuario(usuarios, cajas, session = null) {
  const ids = [...new Set(usuarios.filter(Boolean).map(String))];
  if (!ids.length) return () => null;
  const sesiones = await CashClosing.find({
    openedBy: { $in: ids }, puntoEmision: { $ne: null }, openedAt: { $ne: null }, status: { $ne: 'ANULADO' },
  }).select('openedBy openedAt closedAt puntoEmision').sort({ openedAt: -1 }).session(session).lean();
  return (usuario, fecha) => {
    if (!usuario) return null;
    const t = new Date(fecha).getTime();
    const sesion = sesiones.find((c) => String(c.openedBy) === String(usuario)
      && new Date(c.openedAt).getTime() <= t && (!c.closedAt || new Date(c.closedAt).getTime() >= t));
    if (sesion) return String(sesion.puntoEmision);
    const asignada = cajas.find((c) => String(c.usuario?._id || '') === String(usuario));
    return asignada ? String(asignada._id) : null;
  };
}

/**
 * Pendientes de `clinicIds` en el rango, con su caja.
 * `cobrosDirectos(clinicIds, rango)` son los abonos asentados sin `Payment` (los lee el
 * controlador, que también los valida al depositar).
 */
async function pendientesPorCaja({ clinicId, clinicIds, desde, hasta, conImportadas = false, cobrosDirectos }) {
  const rango = rangoDeDias(desde, hasta);
  const conRango = (campo) => (Object.keys(rango).length ? { [campo]: rango } : {});
  const ventaBase = {
    clinic: { $in: clinicIds }, status: 'completada', cashDeposit: null,
    $or: [{ paymentMethod: 'efectivo' }, { 'payments.method': 'efectivo' }],
    ...conRango('createdAt'),
  };
  const cobroBase = {
    clinic: { $in: clinicIds }, type: 'COBRO', method: 'EFECTIVO', status: 'REGISTRADO', cashDeposit: null,
    ...conRango('date'),
  };
  const ventaImportada = { puntoEmision: null, createdBy: null };
  const cobroImportado = { createdBy: null };
  // De la más nueva a la más antigua: si hay más que el tope, se quedan fuera las viejas.
  const leerVentas = (extra) => Sale.find({ ...ventaBase, ...extra })
    .select('clinic saleNumber createdAt createdBy clientName total balance paymentMethod payments patient puntoEmision')
    .populate('patient', 'firstName lastName').sort({ createdAt: -1 }).limit(TOPE + 1).lean();
  const leerCobros = (extra) => Payment.find({ ...cobroBase, ...extra })
    .select('clinic number date partyName total createdBy').sort({ date: -1 }).limit(TOPE + 1).lean();

  const [cajas, ventas, cobros, directos, ventasImp, cobrosImp, nVentasImp, nCobrosImp] = await Promise.all([
    cajasDeEmpresa(clinicId),
    leerVentas({ $nor: [ventaImportada] }),
    leerCobros({ createdBy: { $ne: null } }),
    cobrosDirectos(clinicIds, rango),
    conImportadas ? leerVentas(ventaImportada) : [],
    conImportadas ? leerCobros(cobroImportado) : [],
    Sale.countDocuments({ ...ventaBase, ...ventaImportada }),
    Payment.countDocuments({ ...cobroBase, ...cobroImportado }),
  ]);
  const truncado = [ventas, cobros, ventasImp, cobrosImp].some((l) => l.length > TOPE);
  const cajaDe = await cajaPorUsuario([...cobros, ...directos].map((d) => d.createdBy), cajas);

  const deVenta = (caja) => (s) => ({
    docModel: 'Sale', docRef: s._id, number: s.saleNumber || '', docDate: s.createdAt,
    party: s.clientName || [s.patient?.firstName, s.patient?.lastName].filter(Boolean).join(' ') || '',
    total: round2(s.total), amount: efectivoDeVenta(s), mixta: s.paymentMethod === 'mixto',
    caja: caja || String(s.puntoEmision || SIN_CAJA),
  });
  const deCobro = (caja) => (p) => ({
    docModel: 'Payment', docRef: p._id, number: p.number, docDate: p.date, party: p.partyName || '',
    total: round2(p.total), amount: round2(p.total), mixta: false,
    caja: caja || cajaDe(p.createdBy, p.date) || SIN_CAJA,
  });
  const items = [
    ...ventas.slice(0, TOPE).map(deVenta()),
    ...cobros.slice(0, TOPE).map(deCobro()),
    ...directos.map(({ createdBy, clinic, ...d }) => ({ ...d, total: d.amount, mixta: false, caja: cajaDe(createdBy, d.docDate) || SIN_CAJA })),
    ...ventasImp.slice(0, TOPE).map(deVenta(IMPORTADAS)),
    ...cobrosImp.slice(0, TOPE).map(deCobro(IMPORTADAS)),
  ].filter((i) => i.amount > 0.005).sort((a, b) => new Date(a.docDate) - new Date(b.docDate));

  // Una caja dada de baja solo se ofrece si todavía tiene efectivo por depositar.
  const conDinero = new Set(items.map((i) => i.caja));
  return {
    items,
    total: round2(items.reduce((s, i) => s + i.amount, 0)),
    count: items.length,
    cajas: cajas.filter((c) => c.activo !== false || conDinero.has(String(c._id))).map((c) => ({
      _id: String(c._id), nombre: c.nombre || 'Caja', serie: `${c.establecimiento}-${c.codigo}`, usuario: c.usuario?.name || '',
    })),
    importadas: nVentasImp + nCobrosImp,
    truncado,
  };
}

module.exports = {
  SIN_CAJA, IMPORTADAS, efectivoDeVenta, rangoDeDias, nombreDeCaja, cajasDeEmpresa, cajaPorUsuario, pendientesPorCaja,
};
