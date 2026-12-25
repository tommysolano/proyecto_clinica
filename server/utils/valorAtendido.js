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
const { tipoSinCobroDelServicio } = require('./appointmentValue');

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
    const idx = (v.items || []).findIndex((it) => p.saleItem ? idDe(it._id) === idDe(p.saleItem)
      : idDe(it.product) === linea && (!p.appointment || require('../services/saleAppointmentLinks').appointmentOf(v, it) === idDe(p.appointment)));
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
  const ids = lista.map((c) => idDe(c._id));

  // Producto de cada servicio de agenda (para repartir por servicio).
  const AppointmentServiceItem = require('../models/AppointmentServiceItem');
  const idsServicios = new Set();
  for (const c of lista) {
    if (c.serviceItem) idsServicios.add(idDe(c.serviceItem));
    for (const s of c.additionalServices || []) if (s.serviceItem) idsServicios.add(idDe(s.serviceItem));
  }
  const [, serviciosAgenda, ventas] = await Promise.all([
    anotarFacturado(lista, { extraSales: reconciled }),
    AppointmentServiceItem.find({ _id: { $in: [...idsServicios] } }).select('product').lean(),
    // Ventas de las citas y paquetes vendidos en ellas o usados en ellas.
    Sale.find({ ...require('../services/saleAppointmentLinks').appointmentQuery(ids), status: 'completada' })
      .select('appointment invoice items._id items.product items.category items.lineTotal items.unitPrice items.quantity items.discount items.appointment items.patient total createdAt').lean(),
  ]);
  const productoDeServicio = new Map(serviciosAgenda.map((s) => [idDe(s._id), idDe(s.product)]));
  ventas.push(...reconciled);
  if (reconcileUnlinkedSales) {
    // Las líneas antiguas pueden carecer de categoría. Un producto físico no
    // debe convertirse por defecto en ingreso por atención del doctor.
    const products = await require('../models/Product').find({ _id: { $in: ventas.flatMap((v) => v.items.filter((i) => !i.category).map((i) => i.product)).filter(Boolean) } }).select('category').lean();
    const categories = new Map(products.map((p) => [idDe(p), p.category]));
    for (const v of ventas) for (const item of v.items) if (!item.category) item.category = categories.get(idDe(item.product));
  }
  const invoiceLabels = reconcileUnlinkedSales ? await require('./invoiceNumbers').invoiceNumbers(ventas) : new Map();
  let paquetes = await PrepaidService.find({
    status: 'activo',
    $or: [{ sale: { $in: ventas.map((v) => v._id) } }, { 'uses.appointment': { $in: ids } }],
  }).lean();
  const ventaDe = new Map(ventas.map((v) => [idDe(v._id), v]));
  const faltan = paquetes.map((p) => idDe(p.sale)).filter((s) => !ventaDe.has(s));
  if (faltan.length) {
    const otras = await Sale.find({ _id: { $in: faltan } })
      .select('appointment items._id items.product items.category items.lineTotal items.unitPrice items.quantity items.discount items.appointment items.patient total createdAt').lean();
    for (const v of otras) ventaDe.set(idDe(v._id), v);
  }
  // A report filtered to the recipient must still price a session using ALL siblings
  // of its original sale, including sessions retained or ceded to other patients.
  if (paquetes.length) paquetes = await PrepaidService.find({
    sale: { $in: [...new Set(paquetes.map((p) => idDe(p.sale)))] }, status: 'activo',
  }).lean();
  const precio = precioPorSesion(paquetes, ventaDe);
  const { clasificarUsos } = require('./sesionesPrepagadas');
  const usos = await clasificarUsos(paquetes);
  const ventasPorCita = new Map();
  for (const v of require('../services/saleAppointmentLinks').salesByAppointment(ventas, ids)) {
    const key = idDe(v.appointment);
    if (!ventasPorCita.has(key)) ventasPorCita.set(key, []);
    ventasPorCita.get(key).push(v);
  }
  const paquetesPorCita = new Map();
  for (const p of paquetes) {
    const citasDelPaquete = new Set((p.uses || []).map((u) => idDe(u.appointment)));
    const sourceSale = ventaDe.get(idDe(p.sale));
    const sourceLine = p.saleItem ? sourceSale?.items.find((it) => idDe(it._id) === idDe(p.saleItem)) : null;
    const vendidaEn = sourceLine?.appointment || sourceSale?.appointment || p.appointment;
    if (vendidaEn) citasDelPaquete.add(idDe(vendidaEn));
    for (const key of citasDelPaquete) {
      if (!paquetesPorCita.has(key)) paquetesPorCita.set(key, []);
      paquetesPorCita.get(key).push(p);
    }
  }

  for (const c of lista) {
    const cid = idDe(c._id);
    const fact = c._facturado;
    const conVenta = fact && fact.ventas > 0;
    const ventasDeCita = ventasPorCita.get(cid) || [];
    // Importe por producto de servicio, ajustable.
    const porProducto = new Map();
    let servicios = conVenta ? Number(fact.servicios) || 0 : null;
    let productos = conVenta ? Number(fact.productos) || 0 : 0;
    let tieneLineasServicio = false;
    if (reconcileUnlinkedSales && conVenta) {
      servicios = null;
      productos = 0;
      for (const v of ventasDeCita) {
        const amounts = importesDeVenta(v);
        for (let i = 0; i < v.items.length; i++) {
          if (!v.items[i].category || SERVICIO.has(v.items[i].category)) {
            tieneLineasServicio = true;
            servicios = (servicios || 0) + amounts[i];
          } else productos += amounts[i];
        }
        if (!v.items.length) servicios = (servicios || 0) + Number(v.total || 0);
      }
    }
    if (conVenta) {
      for (const v of ventasDeCita) {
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
    for (const p of paquetesPorCita.get(cid) || []) {
      const pid = idDe(p._id);
      const ps = precio.get(pid) || 0;
      const aqui = (p.uses || []).filter((u) => idDe(u.appointment) === cid).length;
      // Another line of the same invoice may belong to this appointment without
      // being the line that funded the package (e.g. the spouse's Plan Vital).
      const vendidoAqui = ventasDeCita.some((v) => idDe(v._id) === idDe(p.sale)
        && v.items.some((it) => p.saleItem ? idDe(it._id) === idDe(p.saleItem)
          : idDe(it.product) === (idDe(p.program) || idDe(p.product))));
      if (vendidoAqui) {
        // Lo que se cobró hoy para otras citas sale de esta: cuenta donde se atienda.
        const quedan = Math.max(0, (Number(p.quantity) || 0) - aqui);
        const linea = idDe(p.program) || idDe(p.product);
        servicios = (servicios || 0) - ps * quedan;
        porProducto.set(linea, (porProducto.get(linea) || 0) - ps * quedan);
        const agendaIncluyeHijo = [c.serviceItem, ...(c.additionalServices || []).map((s) => s.serviceItem)]
          .some((s) => productoDeServicio.get(idDe(s)) === idDe(p.product));
        if (linea !== idDe(p.product) && aqui && agendaIncluyeHijo) {
          porProducto.set(idDe(p.product), (porProducto.get(idDe(p.product)) || 0) + ps * aqui);
          porProducto.set(linea, (porProducto.get(linea) || 0) - ps * aqui);
        }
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
      const escrito = valorDeCita(reconcileUnlinkedSales ? { ...c, _facturado: null } : c);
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
    if ((servicios !== null || reconcileUnlinkedSales) && servs.length) {
      porServicio = {};
      let asignado = 0;
      const sinPrecio = [];
      for (const s of servs) {
        const prod = productoDeServicio.get(s);
        if (prod && porProducto.has(prod)) {
          porServicio[s] = r2(Math.max(0, porProducto.get(prod)));
          asignado += porServicio[s];
        } else if (reconcileUnlinkedSales && tipoSinCobroDelServicio(c, s)) porServicio[s] = 0;
        else sinPrecio.push(s);
      }
      // Lo que no se pudo atar a un servicio concreto (programas, valor escrito) se reparte por igual.
      const resto = Math.max(0, servicios - asignado);
      for (const s of sinPrecio) porServicio[s] = servicios === null || (reconcileUnlinkedSales && tieneLineasServicio && resto < 0.005)
        ? null : r2(resto / sinPrecio.length);
    }
    c._atendido = {
      sales: ventasDeCita.map((v) => ({ id: idDe(v), ...invoiceLabels.get(idDe(v)), reconciliation: v.reconciliation || null })),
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
