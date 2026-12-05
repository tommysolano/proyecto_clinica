/**
 * VALOR ATENDIDO DE LAS CITAS (dic-2026).
 *
 * Pedido de la clínica: en las métricas, cada cita vale lo que se ATENDIÓ en
 * ella, no lo que se cobró ese día. Con las sesiones prepagadas eso cambia:
 *
 *   1 dic: María paga 5 sesiones de $50 ($250) y se atiende la 1ª (Dr. A).
 *   8 dic: 2ª sesión (Dr. B), sin cobro.
 *
 * Con lo facturado, la del 1 dic valía $250 y la del 8 dic $0 («sin valor»). Con
 * el valor atendido, la del 1 dic vale $50 —y dice «dejó prepagado 5 sesiones =
 * $250»— y la del 8 dic vale $50 —«sesión 2 de 5, prepagada el 1 dic»—. La suma
 * de las citas sigue siendo lo que entró, sin contar nada dos veces; las sesiones
 * que aún no se usan no se le cuentan a nadie hasta que se atiendan.
 *
 * El precio de una sesión sale de la venta original: lo cobrado por esa línea
 * (con su descuento, proporcional al total de la venta) ÷ sesiones que dejó.
 *
 * Esto es para MÉTRICAS (analíticas, reportes por doctor). Caja, ventas y
 * contabilidad siguen con lo facturado; las comisiones no se tocan aquí.
 */
const Sale = require('../models/Sale');
const PrepaidService = require('../models/PrepaidService');
const { anotarFacturado, valorDeCita } = require('./valorFacturado');

const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const idDe = (v) => (v && typeof v === 'object' && v._id ? String(v._id) : v ? String(v) : '');
const SERVICIO = new Set(['servicio', 'programa']);
const importeLinea = (it) => (it.lineTotal != null && it.lineTotal !== 0
  ? Number(it.lineTotal)
  : (Number(it.unitPrice) || 0) * (Number(it.quantity) || 0) - (Number(it.discount) || 0));

/** Lo cobrado por cada línea de una venta, repartiendo el total de la venta (incluye IVA). */
function importesDeVenta(v) {
  const lineas = (v.items || []).reduce((s, it) => s + importeLinea(it), 0);
  const total = v.total != null && Number.isFinite(Number(v.total)) ? Number(v.total) : lineas;
  const factor = lineas > 0 ? total / lineas : 1;
  return (v.items || []).map((it) => importeLinea(it) * factor);
}

/**
 * Precio de UNA sesión de cada paquete: lo cobrado en su línea ÷ sesiones de esa
 * línea. Un programa o paquete con varios servicios reparte su línea por igual
 * entre todas sus sesiones.
 */
function precioPorSesion(paquetes, ventaDe) {
  // Sesiones que dejó cada línea (varios paquetes pueden salir de la misma línea de programa).
  const sesionesDeLinea = new Map();
  const lineaDe = new Map();
  for (const p of paquetes) {
    const v = ventaDe.get(idDe(p.sale));
    if (!v) continue;
    const linea = idDe(p.program) || idDe(p.product);
    const idx = (v.items || []).findIndex((it) => idDe(it.product) === linea);
    if (idx < 0) continue;
    const k = `${idDe(v._id)}|${idx}`;
    lineaDe.set(idDe(p._id), k);
    sesionesDeLinea.set(k, (sesionesDeLinea.get(k) || 0) + (Number(p.quantity) || 0));
  }
  const out = new Map();
  for (const p of paquetes) {
    const k = lineaDe.get(idDe(p._id));
    if (!k) continue;
    const [ventaId, idx] = k.split('|');
    const importe = importesDeVenta(ventaDe.get(ventaId))[Number(idx)] || 0;
    const sesiones = sesionesDeLinea.get(k) || 0;
    out.set(idDe(p._id), sesiones > 0 ? importe / sesiones : 0);
  }
  return out;
}

/**
 * Anota en cada cita `_atendido`:
 *   { servicios, productos, total, porServicio: { idServicio → valor } | null,
 *     prepagoDejado: [{ producto, sesiones, total }],
 *     sesionesPrepagadas: [{ producto, n, de, vendidaEl, valor }] }
 * `porServicio` reparte `servicios` entre los servicios de la visita; null si la
 * cita no tiene valor de ningún tipo.
 */
async function anotarValorAtendido(citas, { reconcileUnlinkedSales = false } = {}) {
  const lista = (citas || []).filter(Boolean);
  if (!lista.length) return citas;
  const reconciled = reconcileUnlinkedSales ? await require('../services/reconcileAppointmentSales')(lista) : [];
  await anotarFacturado(lista, { extraSales: reconciled });
  const ids = lista.map((c) => idDe(c._id));

  // Producto de cada servicio de agenda (para repartir por servicio).
  const AppointmentServiceItem = require('../models/AppointmentServiceItem');
  const idsServicios = new Set();
  for (const c of lista) {
    if (c.serviceItem) idsServicios.add(idDe(c.serviceItem));
    for (const s of c.additionalServices || []) if (s.serviceItem) idsServicios.add(idDe(s.serviceItem));
  }
  const productoDeServicio = new Map(
    (await AppointmentServiceItem.find({ _id: { $in: [...idsServicios] } }).select('product').lean())
      .map((s) => [idDe(s._id), idDe(s.product)])
  );

  // Ventas de las citas y paquetes vendidos en ellas o usados en ellas.
  const ventas = await Sale.find({ appointment: { $in: ids }, status: 'completada' })
    .select('appointment invoice items.product items.category items.lineTotal items.unitPrice items.quantity items.discount total createdAt').lean();
  ventas.push(...reconciled);
  const invoiceLabels = reconcileUnlinkedSales ? await require('./invoiceNumbers').invoiceNumbers(ventas) : new Map();
  const paquetes = await PrepaidService.find({
    status: 'activo',
    $or: [{ sale: { $in: ventas.map((v) => v._id) } }, { 'uses.appointment': { $in: ids } }],
  }).lean();
  const ventaDe = new Map(ventas.map((v) => [idDe(v._id), v]));
  const faltan = paquetes.map((p) => idDe(p.sale)).filter((s) => !ventaDe.has(s));
  if (faltan.length) {
    const otras = await Sale.find({ _id: { $in: faltan } })
      .select('appointment items.product items.category items.lineTotal items.unitPrice items.quantity items.discount total createdAt').lean();
    for (const v of otras) ventaDe.set(idDe(v._id), v);
  }
  const precio = precioPorSesion(paquetes, ventaDe);
  const { clasificarUsos } = require('./sesionesPrepagadas');
  const usos = await clasificarUsos(paquetes);

  for (const c of lista) {
    const cid = idDe(c._id);
    const fact = c._facturado;
    const conVenta = fact && fact.ventas > 0;
    // Importe por producto de servicio, ajustable.
    const porProducto = new Map();
    let servicios = conVenta ? Number(fact.servicios) || 0 : null;
    const productos = conVenta ? Number(fact.productos) || 0 : 0;
    if (conVenta) {
      for (const v of ventas.filter((x) => idDe(x.appointment) === cid)) {
        const importes = importesDeVenta(v);
        (v.items || []).forEach((it, i) => {
          if (it.category && !SERVICIO.has(it.category)) return;
          const k = idDe(it.product);
          if (k) porProducto.set(k, (porProducto.get(k) || 0) + importes[i]);
        });
      }
    }
    const prepagoDejado = [];
    const sesionesPrepagadas = [];
    for (const p of paquetes) {
      const pid = idDe(p._id);
      const ps = precio.get(pid) || 0;
      const aqui = (p.uses || []).filter((u) => idDe(u.appointment) === cid).length;
      const vendidoAqui = ventas.some((v) => idDe(v._id) === idDe(p.sale) && idDe(v.appointment) === cid);
      if (vendidoAqui) {
        // Lo que se cobró hoy para otras citas sale de esta: cuenta donde se atienda.
        const quedan = Math.max(0, (Number(p.quantity) || 0) - aqui);
        const linea = idDe(p.program) || idDe(p.product);
        servicios = (servicios || 0) - ps * quedan;
        porProducto.set(linea, (porProducto.get(linea) || 0) - ps * quedan);
        if (aqui) porProducto.set(idDe(p.product), (porProducto.get(idDe(p.product)) || 0) + (linea === idDe(p.product) ? 0 : ps * aqui));
        if (linea !== idDe(p.product) && aqui) porProducto.set(linea, (porProducto.get(linea) || 0) - ps * aqui);
        prepagoDejado.push({ producto: p.programName || p.productName, sesiones: Number(p.quantity) || 0, total: r2(ps * (Number(p.quantity) || 0)) });
      } else if (aqui) {
        // Sesión de un paquete pagado en otra visita: vale su parte aquí.
        servicios = (servicios || 0) + ps * aqui;
        porProducto.set(idDe(p.product), (porProducto.get(idDe(p.product)) || 0) + ps * aqui);
        const clas = usos.get(pid);
        const n = clas ? clas.usadas.findIndex((u) => idDe(u.appointment) === cid) + 1 : 0;
        const vendida = ventaDe.get(idDe(p.sale));
        sesionesPrepagadas.push({
          producto: p.productName, n: n || null, de: Number(p.quantity) || 0,
          vendidaEl: vendida?.createdAt || p.createdAt || null, valor: r2(ps * aqui),
        });
      }
    }
    if (servicios === null) {
      // Sin venta ni sesión prepagada: el valor escrito de siempre.
      const escrito = valorDeCita(c);
      // La marca operativa «total» sin importe no prueba que el servicio fue gratuito.
      servicios = reconcileUnlinkedSales && escrito === 0 && !c.isCanje && !c.isCortesia
        && c.agreedValue == null && !(Number(c.advanceAmount) > 0) ? null : escrito;
    }
    const servs = [];
    const vistos = new Set();
    for (const si of [c.serviceItem, ...(c.additionalServices || []).map((s) => s.serviceItem)]) {
      const k = idDe(si);
      if (k && !vistos.has(k)) { vistos.add(k); servs.push(k); }
    }
    let porServicio = null;
    if (servicios !== null && servs.length) {
      porServicio = {};
      let asignado = 0;
      const sinPrecio = [];
      for (const s of servs) {
        const prod = productoDeServicio.get(s);
        if (prod && porProducto.has(prod)) {
          porServicio[s] = r2(Math.max(0, porProducto.get(prod)));
          asignado += porServicio[s];
        } else sinPrecio.push(s);
      }
      // Lo que no se pudo atar a un servicio concreto (programas, valor escrito) se reparte por igual.
      const resto = Math.max(0, servicios - asignado);
      for (const s of sinPrecio) porServicio[s] = r2(resto / sinPrecio.length);
    }
    c._atendido = {
      sales: ventas.filter((v) => idDe(v.appointment) === cid).map((v) => ({ id: idDe(v), ...invoiceLabels.get(idDe(v)), reconciliation: v.reconciliation || null })),
      servicios: servicios === null ? null : r2(Math.max(0, servicios)),
      productos: r2(productos),
      total: servicios === null && !productos ? null : r2(Math.max(0, servicios || 0) + productos),
      porServicio,
      prepagoDejado,
      sesionesPrepagadas,
    };
  }
  return citas;
}

module.exports = { anotarValorAtendido, importesDeVenta };
