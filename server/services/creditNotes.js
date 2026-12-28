/**
 * NOTA DE CRÉDITO ELECTRÓNICA A PARTIR DE UNA FACTURA (dic-2026).
 *
 * Hay dos tipos (28-12-2026): DEVOLUCIÓN, que da de baja lo vendido, y PRECIO, que solo
 * acredita la diferencia con el precio correcto y deja al paciente lo que compró.
 * Quien la emite elige la FACTURA, las cantidades y, si hace falta, otro precio. Lo demás
 * sale solo: el cliente, los valores, la fecha (hoy) y el número (del punto de emisión).
 *
 * En una sola transacción:
 *   · asiento: baja el ingreso (la misma cuenta con la que se vendió) y el IVA; lo que la
 *     venta aún debía baja la cuenta por cobrar y lo ya pagado queda como SALDO A FAVOR
 *     del paciente (anticipo de clientes);
 *   · inventario: lo que vuelve regresa a las capas de las que salió, con su costo;
 *   · sesiones prepagadas e ítems guardados en la clínica: se quitan los que no se usaron.
 * Después se firma y se envía al SRI (services/creditNoteEmission). Anularla deshace
 * exactamente lo que movió.
 */
const mongoose = require('mongoose');
const Sale = require('../models/Sale');
const Invoice = require('../models/Invoice');
const Clinic = require('../models/Clinic');
const Product = require('../models/Product');
const Receivable = require('../models/Receivable');
const PatientItem = require('../models/PatientItem');
const PrepaidService = require('../models/PrepaidService');
const DeferredIncome = require('../models/DeferredIncome');
const InventoryLayer = require('../models/InventoryLayer');
const InventoryMovement = require('../models/InventoryMovement');
const CreditDebitNote = require('../models/CreditDebitNote');
const { createEntry, reverseEntry, runInTransaction, assertPeriodOpen } = require('../utils/accounting');
const { getAccount } = require('../utils/accountMap');
const { applyToReceivable, unapplyFromReceivable } = require('../utils/subledger');
const { sriVatCode } = require('../utils/tax');
const kardex = require('../utils/kardex');
const saldoAFavor = require('../utils/saldoAFavor');
const { clasificarUsos } = require('../utils/sesionesPrepagadas');
const { unidadGuardable } = require('../utils/itemsDelPaciente');
const { configDeEmpresa } = require('./puntoEmision');

const EPS = 1e-6;
const r2 = (n) => Math.round((Number(n) || 0) * 100 + 1e-7) / 100;
const r6 = (n) => +Number(n || 0).toFixed(6);
const idDe = (v) => (v ? String(v._id || v) : null);
const err = (status, message, code) => Object.assign(new Error(message), { status, code });
const numeroDe = (d) => `${d.estab}-${d.ptoEmi}-${String(d.secuencial || '').padStart(9, '0')}`;
const nombrePaciente = (p) => (p ? [p.firstName, p.lastName].filter(Boolean).join(' ') : '');

/** Notas de crédito vigentes sobre la factura (las anuladas ya devolvieron todo). */
const notasVigentes = (invoiceId, session = null) => CreditDebitNote.find({
  refModel: 'Invoice', refDoc: invoiceId, kind: 'NC', direction: 'EMITIDA', estado: { $ne: 'ANULADA' },
}).select('-xmlFirmado -xmlAutorizado').session(session).lean();

/** Qué salió del inventario por cada UNIDAD vendida de la línea: [{ product, name, perUnit }]. */
function piezasDeInventario(item, product) {
  const piezas = [];
  const qty = Number(item.quantity) || 1;
  const ilimitado = !product || product.unlimited || ['servicio', 'programa'].includes(product.category);
  if (!item.composite && !ilimitado && item.category !== 'servicio'
    && item.delivery !== 'en_clinica' && !item.applicationMaterialIds?.length) {
    piezas.push({ product: idDe(item.product), name: item.productName, perUnit: 1 });
  }
  for (const l of item.linkedItems || []) {
    if (Number(l.stockMoved) > 0) piezas.push({ product: idDe(l.product), name: l.productName, perUnit: r6(l.quantity / qty) });
  }
  return piezas;
}

/**
 * Todo lo que hace falta para acreditar una factura, leído de una vez: la venta, lo ya
 * acreditado, lo que salió del inventario y lo que quedó a nombre del paciente.
 */
async function leerContexto(invoice, session = null) {
  const sale = await Sale.findOne({ _id: invoice.sale })
    .populate('patient', 'firstName lastName cedula phone email address').session(session);
  if (!sale) throw err(400, 'La venta de esta factura no está en el sistema: no se puede llenar la nota de crédito.');
  const notas = await notasVigentes(invoice._id, session);
  const ids = [...new Set(sale.items
    .flatMap((i) => [idDe(i.product), ...(i.linkedItems || []).map((l) => idDe(l.product))]).filter(Boolean))];
  const productos = new Map((await Product.find({ _id: { $in: ids } }).populate('inventoryCategory').session(session))
    .map((p) => [String(p._id), p]));

  // Lo que salió por esta venta menos lo que ya devolvieron otras notas, por producto.
  const salidas = await InventoryMovement.find({ sourceModel: 'Sale', sourceRef: sale._id, type: 'salida' })
    .session(session).lean();
  const devuelto = new Map();
  for (const n of notas) {
    for (const r of n.stockReturns || []) {
      for (const c of r.consumption || []) {
        const k = `${c.movement}|${c.layer}`;
        devuelto.set(k, r6((devuelto.get(k) || 0) + c.qty));
      }
    }
  }
  const salido = new Map();
  for (const m of salidas) {
    for (const c of m.layerConsumption || []) {
      const k = `${m._id}|${c.layer}`;
      const ya = Math.min(devuelto.get(k) || 0, c.qty);
      devuelto.set(k, r6((devuelto.get(k) || 0) - ya));
      const qty = r6(c.qty - ya);
      if (!c.layer || qty <= EPS) continue;
      const p = idDe(m.product);
      if (!salido.has(p)) salido.set(p, []);
      salido.get(p).push({ movement: m._id, warehouse: m.warehouse || null, layer: c.layer, qty, unitCost: Number(c.unitCost) || 0 });
    }
  }

  const propios = { sale: sale._id, status: 'activo', 'transferredFrom.patient': null };
  const paquetes = await PrepaidService.find(propios).sort({ createdAt: 1 }).session(session).lean();
  const usos = await clasificarUsos(paquetes, session);
  for (const p of paquetes) {
    const c = usos.get(String(p._id));
    p.libres = Math.max(0, p.quantity - c.usadas.length - c.apartadas.length);
  }
  const guardados = await PatientItem.find(propios).sort({ date: 1 }).session(session).lean();
  return { invoice, sale, notas, productos, salido, paquetes, guardados };
}

/**
 * Lo ya acreditado de una línea por las notas vigentes. Una unidad devuelta a un precio menor
 * que el cobrado gasta TODO su valor de factura (`*Facturada`): lo que no se reconoció queda
 * cobrado y no se le suma a las unidades que siguen. Una corrección de precio baja el valor
 * de la línea, pero no devuelve unidades.
 */
function acreditadoDe(notas, idx) {
  const t = { cantidad: 0, base: 0, iva: 0, descuento: 0, corregida: false };
  for (const n of notas) {
    for (const it of n.items || []) {
      if (it.lineIndex !== idx) continue;
      if (n.tipo === 'PRECIO') t.corregida = true;
      else t.cantidad = r6(t.cantidad + Number(it.cantidad || 0));
      t.base = r2(t.base + Number(it.baseFacturada ?? it.base ?? 0));
      t.iva = r2(t.iva + Number(it.ivaFacturado ?? it.iva ?? 0));
      t.descuento = r2(t.descuento + Number(it.descuentoFacturado ?? it.descuento ?? 0));
    }
  }
  return t;
}

/** Lo COBRADO por `cantidad` unidades; si es todo lo que queda, exactamente lo que queda. */
function valoresDe(item, ya, cantidad) {
  const queda = {
    cantidad: r6(item.quantity - ya.cantidad),
    base: r2(item.taxBase - ya.base),
    iva: r2(item.taxAmount - ya.iva),
    descuento: r2((item.discountTaxBase || 0) - ya.descuento),
  };
  if (cantidad >= queda.cantidad - EPS) return queda;
  const p = cantidad / queda.cantidad;
  const base = Math.min(queda.base, r2(queda.base * p));
  return {
    cantidad,
    base,
    iva: Math.min(queda.iva, r2(base * Number(item.taxRate || 0) / 100)),
    descuento: Math.min(queda.descuento, r2(queda.descuento * p)),
  };
}

/** Precio y descuento (%) con los que está cobrada hoy la línea: los de la factura o los ya corregidos. */
function precioCobrado(item, ya) {
  if (ya.corregida) {
    const q = valoresDe(item, ya, Infinity);
    return { nombre: 'Ya corregido', precio: q.cantidad > 0 ? r2((q.base + q.iva) / q.cantidad) : 0, descuento: 0, conIva: true };
  }
  const bruto = r2(Number(item.unitPrice || 0) * Number(item.quantity || 0));
  return {
    nombre: 'Facturado', precio: r2(item.unitPrice), conIva: item.priceIncludesVat !== false,
    descuento: bruto > 0 ? r2(Number(item.discount || 0) / bruto * 100) : 0,
  };
}

/** Los precios que se pueden elegir: el cobrado y los de la lista del producto (los mismos de Ventas). */
function preciosDe(item, product, ya) {
  const lista = product?.salePrices?.length ? product.salePrices
    : product ? [{ name: 'General', price: Number(product.salePrice) || 0 }] : [];
  const conIva = product?.priceIncludesVat !== false;
  const { descuento, ...cobrado } = precioCobrado(item, ya);
  return [cobrado, ...lista.map((p) => ({ nombre: p.name, precio: r2(p.price), conIva }))];
}

/**
 * Valores de la línea con OTRO precio o descuento (28-12-2026). Espejo de `valores` en
 * client/src/pages/accounting/NotaCreditoCliente.jsx: si cambias uno, cambia el otro.
 *   · devolución → se acreditan las unidades al precio elegido;
 *   · PRECIO     → se acredita la diferencia entre lo cobrado y el precio elegido.
 * Nunca más de lo que se cobró por esas unidades.
 */
function valoresConPrecio({ item, cobrado, precio, conIva, descuento, cantidad, soloPrecio }) {
  const tarifa = Number(item.taxRate || 0);
  const antes = r2(cobrado.base + cobrado.iva);
  const bruto = r2(precio * cantidad);
  const neto = r2(bruto - r2(bruto * descuento / 100));
  const nuevo = conIva ? neto : r2(neto + r2(neto * tarifa / 100));
  if (nuevo > antes + 0.009) {
    throw err(400, `«${item.productName}»: el precio elegido ($${nuevo.toFixed(2)}) es mayor que lo cobrado en la factura ($${antes.toFixed(2)}).`);
  }
  const total = soloPrecio ? r2(antes - nuevo) : nuevo;
  if (Math.abs(total - antes) < 0.005) return { base: cobrado.base, iva: cobrado.iva };
  const base = Math.max(0, Math.min(cobrado.base, r2(total / (1 + tarifa / 100))));
  return { base, iva: Math.max(0, Math.min(cobrado.iva, r2(total - base))) };
}

/** Sesiones del paquete que dejó cada unidad vendida de la línea. */
function sesionesPorUnidad(paquete, product) {
  if (!paquete.program) return 1;
  const def = [...(product?.programServices || []), ...(product?.packageSessions || [])]
    .find((s) => idDe(s.product) === idDe(paquete.product));
  return Number(def?.quantity) || 1;
}

const paquetesDe = (ctx, item) => ctx.paquetes.filter((p) => idDe(p.program || p.product) === idDe(item.product)
  && (item.prepaid || p.program || item.applicationPolicy?.mode === 'application'));

/** Ítems a nombre del paciente que dejó esta línea: [{ holding, perUnit }]. */
function guardadosDe(ctx, item, product) {
  const sueltos = ctx.guardados.filter((g) => !g.prepaid);
  if (['en_clinica', 'llevado'].includes(item.delivery)) {
    const u = item.delivery === 'en_clinica' && product ? unidadGuardable(product) : { product: idDe(item.product), factor: 1 };
    return sueltos.filter((g) => g.mode === item.delivery && idDe(g.product) === u.product)
      .map((holding) => ({ holding, perUnit: u.factor }));
  }
  if (item.applicationPolicy?.mode !== 'application') return [];
  return (item.linkedItems || []).filter((l) => l.source === 'inventario').flatMap((l) => sueltos
    .filter((g) => g.mode === 'en_clinica' && idDe(g.product) === idDe(l.product))
    .map((holding) => ({ holding, perUnit: r6(l.quantity / item.quantity) })));
}

function compradorDe(invoice, sale) {
  const { _datosComprador, _tipoIdentificacion } = require('../controllers/invoiceController');
  const d = _datosComprador(sale);
  const identificacion = invoice.identificacionComprador || d.compradorIdent;
  return {
    // Las facturas importadas no traen el tipo: se deduce del número, como al facturar.
    tipoIdentificacionComprador: invoice.tipoIdentificacionComprador || _tipoIdentificacion(identificacion),
    identificacionComprador: identificacion,
    razonSocialComprador: invoice.razonSocialComprador || d.compradorNombre,
    direccionComprador: invoice.direccionComprador || d.compradorDir,
    emailComprador: invoice.emailComprador || d.compradorEmail,
    telefonoComprador: invoice.telefonoComprador || d.compradorTel,
  };
}

function motivoBloqueo(invoice, sale, acreditado) {
  if (invoice.estado !== 'AUTORIZADO') return 'Solo se puede hacer una nota de crédito de una factura autorizada por el SRI.';
  if (sale.status === 'anulada') return 'La venta de esta factura está anulada.';
  if (r2(invoice.importeTotal - acreditado) <= 0.009) return 'Esta factura ya está acreditada por completo.';
  return '';
}

const totalDeNotas = (notas) => r2(notas.reduce((s, n) => s + Number(n.total || 0), 0));

/** LO QUE SE VE AL ELEGIR LA FACTURA: cliente, factura y líneas listas para acreditar. */
async function facturaParaNota(invoice) {
  const ctx = await leerContexto(invoice);
  const { sale, notas } = ctx;
  const clinic = await Clinic.findById(invoice.clinic).select('name').lean();
  const acreditado = totalDeNotas(notas);
  const comprador = compradorDe(invoice, sale);
  const lineas = sale.items.map((item, index) => {
    const product = ctx.productos.get(idDe(item.product));
    const ya = acreditadoDe(notas, index);
    const queda = valoresDe(item, ya, Infinity);
    const piezas = piezasDeInventario(item, product);
    const esProducto = !['servicio', 'programa'].includes(item.category) && !product?.unlimited;
    const puede = piezas.length > 0 && piezas.every((p) => (ctx.salido.get(p.product) || []).length);
    const paquetes = paquetesDe(ctx, item);
    const guardados = guardadosDe(ctx, item, product);
    let aviso = '';
    if (item.delivery === 'aplicado') aviso = 'Se le aplicó al paciente el día de la venta.';
    else if (esProducto && !puede && item.delivery !== 'en_clinica') {
      aviso = 'La salida de este producto no está registrada en las bodegas del sistema. Si lo devuelven, ingrésalo desde Inventario.';
    }
    return {
      index,
      code: item.productCode || '',
      name: item.productName || '',
      category: item.category || '',
      quantity: item.quantity,
      disponible: queda.cantidad,
      taxRate: Number(item.taxRate || 0),
      precios: preciosDe(item, product, ya),
      descuento: precioCobrado(item, ya).descuento,
      base: queda.base,
      iva: queda.iva,
      total: r2(queda.base + queda.iva),
      inventario: { puede, porDefecto: puede && esProducto && item.delivery !== 'aplicado', aviso },
      sesiones: paquetes.length
        ? { libres: paquetes.reduce((s, p) => s + p.libres, 0), total: paquetes.reduce((s, p) => s + p.quantity, 0) } : null,
      guardado: item.delivery === 'en_clinica' && guardados.length
        ? { quedan: r6(guardados.reduce((s, g) => s + Number(g.holding.remaining), 0)) } : null,
    };
  });
  return {
    invoice: {
      _id: invoice._id, numero: numeroDe(invoice), fechaEmision: invoice.fechaEmision, estado: invoice.estado,
      subtotal: invoice.totalSinImpuestos, iva: invoice.totalImpuesto, total: invoice.importeTotal,
      sucursal: clinic?.name || '', saleNumber: sale.saleNumber,
    },
    comprador: {
      nombre: comprador.razonSocialComprador, identificacion: comprador.identificacionComprador,
      email: comprador.emailComprador, telefono: comprador.telefonoComprador, direccion: comprador.direccionComprador,
    },
    paciente: sale.patient ? { _id: sale.patient._id, nombre: nombrePaciente(sale.patient) } : null,
    saldoPendiente: r2(sale.balance),
    acreditado,
    disponible: r2(invoice.importeTotal - acreditado),
    notas: notas.map((n) => ({ _id: n._id, serie: n.serie, total: n.total, estado: n.estado })),
    lineas,
    bloqueo: motivoBloqueo(invoice, sale, acreditado)
      || (lineas.every((l) => l.disponible <= EPS) ? 'Ya se devolvió todo lo de esta factura.' : ''),
  };
}

async function movimiento({ type, product, quantity, cost, warehouse, note, reason, userId, date, session }) {
  const actual = await kardex.currentStock({ clinicId: note.clinic, product, warehouse }, session);
  await InventoryMovement.create([{
    clinic: note.clinic, product, type, quantity, unitCost: quantity ? +(cost / quantity).toFixed(4) : 0, totalCost: cost,
    balanceAfter: actual.qty, warehouse: warehouse || null, costCenter: note.costCenter || null,
    movementDate: date, dateSource: 'DOCUMENTO', reason, reference: note.serieAfecta,
    sourceModel: 'CreditDebitNote', sourceRef: note._id, createdBy: userId,
  }], { session });
}

/** Devuelve `cantidad` de la línea a las capas de las que salió. Va restando de `ctx.salido`. */
async function devolverInventario({ ctx, item, lineIndex, cantidad, note, userId, date, session }) {
  const out = [];
  for (const pieza of piezasDeInventario(item, ctx.productos.get(idDe(item.product)))) {
    let falta = r6(pieza.perUnit * cantidad);
    const porBodega = new Map();
    for (const s of ctx.salido.get(pieza.product) || []) {
      const qty = Math.min(falta, s.qty);
      if (qty <= EPS) continue;
      s.qty = r6(s.qty - qty);
      falta = r6(falta - qty);
      const k = idDe(s.warehouse) || '';
      if (!porBodega.has(k)) porBodega.set(k, { warehouse: s.warehouse, consumption: [] });
      porBodega.get(k).consumption.push({ movement: s.movement, layer: s.layer, qty, unitCost: s.unitCost });
    }
    if (falta > EPS) {
      throw err(409, `No se puede devolver esa cantidad de «${pieza.name}»: no salió tanto del inventario en esta venta. Desmarca «Vuelve al inventario».`);
    }
    for (const { warehouse, consumption } of porBodega.values()) {
      const quantity = r6(consumption.reduce((s, c) => s + c.qty, 0));
      const cost = r2(consumption.reduce((s, c) => s + c.qty * c.unitCost, 0));
      await kardex.reverseIssue({ consumption: consumption.map((c) => ({ layerId: c.layer, qty: c.qty })) }, session);
      await movimiento({
        type: 'entrada', product: pieza.product, quantity, cost, warehouse, note,
        reason: `Devolución por nota de crédito (factura ${note.serieAfecta})`, userId, date, session,
      });
      out.push({ lineIndex, product: pieza.product, name: pieza.name, quantity, warehouse, cost, consumption });
    }
  }
  return out;
}

/** Quita `quantity` de un ítem guardado a nombre del paciente (hasta lo que le quede). */
async function quitarGuardado({ holding, quantity, sale, userId, note, session }) {
  const toma = r6(Math.min(Number(holding.remaining), quantity));
  if (toma <= EPS) return null;
  const use = new mongoose.Types.ObjectId();
  const hecho = await PatientItem.findOneAndUpdate(
    { _id: holding._id, status: 'activo', remaining: { $gte: toma } },
    {
      $inc: { remaining: -toma },
      $push: {
        uses: {
          _id: use, at: new Date(), quantity: toma, sale: sale._id, saleNumber: sale.saleNumber || '',
          detail: `Nota de crédito de la factura ${note.serieAfecta}`, clinic: note.clinic, by: userId, action: 'nota_credito',
        },
      },
    },
    { new: true, session },
  );
  if (!hecho) throw err(409, `«${holding.productName}» se acaba de usar. Vuelve a abrir la factura.`);
  holding.remaining = r6(holding.remaining - toma);
  return { ref: holding._id, use, quantity: toma };
}

async function ponerSaldo({ saleId, invoiceId, balance, session }) {
  const $set = { balance, paid: balance <= 0.005 };
  await Sale.updateOne({ _id: saleId }, { $set }, { session });
  await Invoice.updateOne({ _id: invoiceId }, { $set }, { session });
}

/**
 * Líneas pedidas por el usuario: Map(index → { cantidad, alInventario, precio, descuento }).
 * `precio` es la posición en `preciosDe` con su importe; sin `precio`, vale lo cobrado.
 */
function leerPedido(lineas) {
  const pedidas = new Map();
  for (const l of Array.isArray(lineas) ? lineas : []) {
    const index = Number(l.index);
    const cantidad = Number(l.cantidad);
    if (!Number.isInteger(index) || !Number.isFinite(cantidad) || cantidad < 0) throw err(400, 'Hay una cantidad que no es válida.');
    if (pedidas.has(index)) throw err(400, 'Hay una línea repetida.');
    let cambio = null;
    if (l.precio) {
      const [nombre, precio, descuento] = [String(l.precio.nombre || ''), Number(l.precio.precio), Number(l.precio.descuento || 0)];
      if (!Number.isFinite(precio) || precio < 0) throw err(400, 'Hay un precio que no es válido.');
      if (!Number.isFinite(descuento) || descuento < 0 || descuento > 100) throw err(400, 'El descuento tiene que estar entre 0 y 100 %.');
      cambio = { nombre, precio, descuento };
    }
    if (cantidad > 0) pedidas.set(index, { cantidad: r6(cantidad), alInventario: !!l.alInventario, cambio });
  }
  if (!pedidas.size) throw err(400, 'Elige al menos un producto o servicio de la factura.');
  return pedidas;
}

/** Los débitos al ingreso: la MISMA cuenta con la que se vendió (categoría → ficha → general). */
async function lineasDeIngreso({ ctx, items, note, session }) {
  const clinicId = note.clinic;
  const debe = new Map();
  const sumar = (account, amount, description) => {
    const k = idDe(account);
    debe.set(k, { account: k, debit: r2((debe.get(k)?.debit || 0) + amount), credit: 0, description });
  };
  for (const it of items) {
    const item = ctx.sale.items[it.lineIndex];
    const product = ctx.productos.get(idDe(item.product));
    const servicio = item.category === 'servicio';
    let bruto = r2(it.base + it.descuento);
    if (bruto <= 0) continue;
    if (product?.deferredIncome) {
      // Paquete con ingreso diferido: primero baja lo que todavía no se reconoció.
      const di = await DeferredIncome.findOne({
        clinic: clinicId, sourceModel: 'Sale', sourceRef: ctx.sale._id, product: item.product, status: { $ne: 'ANULADO' },
      }).session(session);
      const parte = Math.min(bruto, Number(di?.balance || 0));
      if (parte > 0) {
        di.total = r2(di.total - parte);
        await di.save({ session });
        note.deferred.push({ ref: di._id, amount: parte });
        sumar(di.deferredAccount || await getAccount(clinicId, 'ingresoDiferido', { session }), parte, 'Ingreso diferido acreditado');
        bruto = r2(bruto - parte);
      }
      if (bruto > 0) sumar(di?.incomeAccount || await getAccount(clinicId, 'ingresoServicios', { session }), bruto, 'Ingreso acreditado');
      continue;
    }
    const cuenta = product?.inventoryCategory?.incomeAccount || (!servicio && product?.incomeAccount)
      || await getAccount(clinicId, servicio ? 'ingresoServicios' : 'ingresoProductos', { session });
    sumar(cuenta, bruto, servicio ? 'Servicios acreditados' : 'Productos acreditados');
  }
  return [...debe.values()];
}

/** Da de baja lo entregado: inventario, sesiones e ítems guardados. Devuelve el asiento de costo. */
async function darDeBaja({ ctx, items, note, userId, date, session }) {
  const { sale } = ctx;
  const costos = [];
  for (const it of items) {
    const item = sale.items[it.lineIndex];
    const product = ctx.productos.get(idDe(item.product));
    if (it.alInventario) {
      const vueltas = await devolverInventario({ ctx, item, lineIndex: it.lineIndex, cantidad: it.cantidad, note, userId, date, session });
      note.stockReturns.push(...vueltas);
      for (const v of vueltas.filter((x) => x.cost > 0)) {
        const cat = ctx.productos.get(v.product)?.inventoryCategory;
        if (!cat?.expenseAccount || !cat?.assetAccount) {
          throw err(400, `«${v.name}» no tiene una categoría de inventario con cuenta de costo y de inventario. Configúrela en Inventario → Categorías.`);
        }
        costos.push({ account: cat.assetAccount, debit: v.cost, credit: 0, description: `Vuelve al inventario ${v.name}` });
        costos.push({ account: cat.expenseAccount, debit: 0, credit: v.cost, description: `Costo de venta ${v.name}` });
      }
    }
    for (const p of paquetesDe(ctx, item)) {
      const quantity = Math.min(p.libres, Math.floor(sesionesPorUnidad(p, product) * it.cantidad + EPS));
      if (quantity < 1) continue;
      const hecho = await PrepaidService.findOneAndUpdate(
        { _id: p._id, rev: p.rev || 0, status: 'activo' }, { $inc: { quantity: -quantity, rev: 1 } }, { session },
      );
      if (!hecho) throw err(409, `Las sesiones de «${p.productName}» se acaban de usar. Vuelve a abrir la factura.`);
      p.libres -= quantity;
      p.rev = (p.rev || 0) + 1;
      note.sessionsRemoved.push({ lineIndex: it.lineIndex, ref: p._id, name: p.productName, quantity });
      // Los materiales apartados para esas sesiones dejan de estar reservados.
      for (const g of ctx.guardados.filter((x) => idDe(x.prepaid) === idDe(p._id))) {
        const q = await quitarGuardado({ holding: g, quantity: r6(Number(g.perSession || 0) * quantity), sale, userId, note, session });
        if (q) note.holdingsRemoved.push(q);
      }
    }
    // Lo que se llevó solo deja de ser suyo si lo devuelve.
    if (item.delivery === 'llevado' && !it.alInventario) continue;
    const falta = new Map();
    for (const { holding, perUnit } of guardadosDe(ctx, item, product)) {
      const k = idDe(holding.product);
      if (!falta.has(k)) falta.set(k, r6(perUnit * it.cantidad));
      const q = await quitarGuardado({ holding, quantity: falta.get(k), sale, userId, note, session });
      if (!q) continue;
      falta.set(k, r6(falta.get(k) - q.quantity));
      note.holdingsRemoved.push(q);
    }
  }
  return costos;
}

/**
 * REGISTRA la nota (todavía sin número ni SRI). `lineas`: [{ index, cantidad, alInventario,
 * precio: { nombre, precio, descuento } }]. `tipo`: DEVOLUCION o PRECIO.
 */
async function registrar({ invoice, lineas, motivo, tipo = 'DEVOLUCION', userId }) {
  if (!['DEVOLUCION', 'PRECIO'].includes(tipo)) throw err(400, 'El tipo de nota no es válido.');
  const soloPrecio = tipo === 'PRECIO';
  const texto = String(motivo || '').trim();
  if (texto.length < 5) throw err(400, 'Escribe el motivo de la nota de crédito (mínimo 5 letras).');
  const pedidas = leerPedido(lineas);

  return runInTransaction(async (session) => {
    // Dos notas a la vez sobre la misma factura: la segunda choca aquí y vuelve a leer.
    const actual = await Invoice.findOneAndUpdate({ _id: invoice._id }, { $inc: { creditNoteRevision: 1 } }, { new: true, session });
    const ctx = await leerContexto(actual, session);
    const { sale } = ctx;
    const clinicId = actual.clinic;
    const acreditado = totalDeNotas(ctx.notas);
    const bloqueo = motivoBloqueo(actual, sale, acreditado);
    if (bloqueo) throw err(400, bloqueo);
    const date = new Date();
    await assertPeriodOpen(clinicId, date, { session });

    const items = [];
    for (const [index, pedido] of pedidas) {
      const item = sale.items[index];
      if (!item) throw err(400, 'Una de las líneas no es de esta factura.');
      const ya = acreditadoDe(ctx.notas, index);
      const queda = r6(item.quantity - ya.cantidad);
      if (pedido.cantidad > queda + EPS) throw err(400, `De «${item.productName}» solo quedan ${queda} por acreditar.`);
      const cobrado = valoresDe(item, ya, pedido.cantidad);
      let v = cobrado;
      let elegido = null;
      if (pedido.cambio) {
        // Solo valen el precio cobrado y los de la lista del producto, igual que al vender.
        elegido = preciosDe(item, ctx.productos.get(idDe(item.product)), ya)
          .find((p) => p.nombre === pedido.cambio.nombre && Math.abs(p.precio - pedido.cambio.precio) < 0.005);
        if (!elegido) throw err(400, `El precio elegido para «${item.productName}» ya no está en la lista del producto. Vuelve a abrir la factura.`);
        const nuevo = valoresConPrecio({ item, cobrado, ...elegido, descuento: pedido.cambio.descuento, cantidad: pedido.cantidad, soloPrecio });
        // El descuento que tenía la venta se deshace en la misma proporción que el valor.
        const parte = cobrado.base > 0 ? nuevo.base / cobrado.base : 0;
        v = { ...nuevo, cantidad: cobrado.cantidad, descuento: soloPrecio ? 0 : r2(cobrado.descuento * parte) };
      } else if (soloPrecio) continue; // Sin precio nuevo no hay nada que corregir en esta línea.
      if (soloPrecio && r2(v.base + v.iva) <= 0) continue;
      const tarifa = Number(item.taxRate || 0);
      items.push({
        lineIndex: index, product: item.product, codigoInterno: item.productCode || idDe(item.product),
        descripcion: `${item.productName || 'Ítem'}${soloPrecio ? ' - Corrección de precio' : ''}`, cantidad: v.cantidad, base: v.base, iva: v.iva,
        descuento: v.descuento, total: r2(v.base + v.iva), tarifa,
        codigoPorcentaje: sriVatCode(item.taxCategory, tarifa, item.taxCodeSri), alInventario: !soloPrecio && pedido.alInventario,
        ...(elegido && { precioElegido: { ...elegido, descuento: pedido.cambio.descuento } }),
        ...(elegido && !soloPrecio && { baseFacturada: cobrado.base, ivaFacturado: cobrado.iva, descuentoFacturado: cobrado.descuento }),
      });
    }
    const suma = (campo) => r2(items.reduce((s, i) => s + i[campo], 0));
    const subtotal = suma('base');
    const iva = suma('iva');
    const descuento = suma('descuento');
    const total = r2(subtotal + iva);
    const disponible = r2(actual.importeTotal - acreditado);
    if (total <= 0) {
      throw err(400, soloPrecio ? 'Elige un precio o un descuento que baje lo cobrado: la nota queda en $0.' : 'La nota queda en $0: elige una línea con valor.');
    }
    if (total > disponible + 0.009) {
      throw err(400, `La nota ($${total.toFixed(2)}) supera lo que queda por acreditar de la factura ($${disponible.toFixed(2)}).`);
    }
    const baseDe = (codigo) => r2(items.filter((i) => i.codigoPorcentaje === codigo).reduce((s, i) => s + i.base, 0));
    const [base0, baseNoObjeto, baseExento] = ['0', '6', '7'].map(baseDe);
    const tarifas = [...new Set(items.map((i) => i.tarifa))];
    const config = await configDeEmpresa(clinicId);
    const comprador = compradorDe(actual, sale);
    const aLaDeuda = Math.min(total, Math.max(0, r2(sale.balance)));
    const aFavor = r2(total - aLaDeuda);
    const [dd, mm, yyyy] = String(actual.fechaEmision || '').split('/').map(Number);

    const note = new CreditDebitNote({
      clinic: clinicId, tipo, kind: 'NC', direction: 'EMITIDA', refModel: 'Invoice', refDoc: actual._id,
      serieAfecta: numeroDe(actual), fechaEmisionAfecta: yyyy ? new Date(Date.UTC(yyyy, mm - 1, dd, 17)) : actual.createdAt,
      sale: sale._id, patient: sale.patient?._id || null, costCenter: sale.costCenter || null,
      ...comprador, ambiente: actual.ambiente, fechaEmision: date, motivo: texto, items, subtotal, iva, total,
      ivaRate: tarifas.length === 1 ? tarifas[0] : null,
      taxBreakdown: { base0, baseExento, baseNoObjeto, baseGravada: r2(subtotal - base0 - baseExento - baseNoObjeto), iva },
      estado: 'REGISTRADA', appliedToBalance: aLaDeuda, creditedToPatient: sale.patient ? aFavor : 0,
      emailDelivery: {
        status: config?.smtpEnabled ? (comprador.emailComprador ? 'PENDIENTE' : 'SIN_CORREO') : 'NO_CONFIGURADO',
        recipient: comprador.emailComprador || '',
      },
      createdBy: userId,
    });

    const lines = await lineasDeIngreso({ ctx, items, note, session });
    if (iva > 0) lines.push({ account: (await getAccount(clinicId, 'ivaVentas', { session }))._id, debit: iva, credit: 0, description: 'IVA de la nota de crédito' });
    if (descuento > 0) lines.push({ account: (await getAccount(clinicId, 'descuentoVentas', { session }))._id, debit: 0, credit: descuento, description: 'Descuento que tenía la venta' });

    // Contrapartida: baja lo que aún debía; lo ya pagado queda a su favor.
    if (aLaDeuda > 0) {
      let cuenta = null;
      for (const [sourceModel, sourceRef] of [['Sale', sale._id], ['Invoice', actual._id]]) {
        const doc = await Receivable.findOne({ clinic: clinicId, sourceModel, sourceRef, status: { $ne: 'ANULADO' } }).session(session);
        const amount = Math.min(aLaDeuda, r2(doc?.balance));
        if (!doc || amount <= 0) continue;
        await applyToReceivable({ clinicId, sourceModel, sourceRef, amount }, { session });
        note.receivables.push({ sourceModel, sourceRef, amount });
        cuenta = cuenta || doc.account;
      }
      lines.push({
        account: cuenta || (await getAccount(clinicId, 'clientes', { session }))._id,
        debit: 0, credit: aLaDeuda, description: `Baja la deuda de la venta ${sale.saleNumber}`,
      });
      await ponerSaldo({ saleId: sale._id, invoiceId: actual._id, balance: r2(sale.balance - aLaDeuda), session });
    }
    if (aFavor > 0) {
      lines.push({
        account: (await getAccount(clinicId, 'anticipoClientes', { session }))._id,
        debit: 0, credit: aFavor, description: `Saldo a favor de ${nombrePaciente(sale.patient) || comprador.razonSocialComprador}`,
      });
      if (sale.patient) {
        await saldoAFavor.registrar({
          clinic: clinicId, patient: sale.patient._id, type: 'ANTICIPO', amount: aFavor, date, creditNote: note._id,
          description: `Nota de crédito de la factura ${note.serieAfecta}`, createdBy: userId,
        }, { session });
      }
    }

    // Al corregir el precio el paciente conserva lo que compró: no se da nada de baja.
    const costos = soloPrecio ? [] : await darDeBaja({ ctx, items, note, userId, date, session });
    const asiento = (sourceAction, ls, description) => createEntry({
      clinicId, date, description, source: 'NC', sourceRef: note._id, sourceModel: 'CreditDebitNote', sourceAction,
      lines: ls.map((l) => ({ ...l, costCenter: note.costCenter })), userId, costCenter: note.costCenter, session,
    });
    note.journalEntry = (await asiento('POST', lines, `Nota de crédito de la factura ${note.serieAfecta} - ${texto}`))._id;
    if (costos.length) note.costJournalEntry = (await asiento('POST_COST', costos, `Costo devuelto, factura ${note.serieAfecta}`))._id;
    await note.save({ session });
    return note._id;
  });
}

/** DESHACE lo que movió una nota hecha desde la factura (dentro de la transacción). */
async function deshacer(note, { userId, date, session }) {
  await Invoice.updateOne({ _id: note.refDoc }, { $inc: { creditNoteRevision: 1 } }, { session });
  await saldoAFavor.revertirDe({ clinicId: note.clinic, filtro: { creditNote: note._id }, userId, date, session });
  for (const r of note.receivables || []) {
    await unapplyFromReceivable({ clinicId: note.clinic, sourceModel: r.sourceModel, sourceRef: r.sourceRef, amount: r.amount }, { session });
  }
  if (note.appliedToBalance > 0) {
    const sale = await Sale.findById(note.sale).select('balance').session(session);
    await ponerSaldo({ saleId: note.sale, invoiceId: note.refDoc, balance: r2(Number(sale?.balance || 0) + note.appliedToBalance), session });
  }
  for (const d of note.deferred || []) {
    const di = await DeferredIncome.findById(d.ref).session(session);
    if (di) { di.total = r2(di.total + d.amount); await di.save({ session }); }
  }
  for (const s of note.sessionsRemoved || []) {
    await PrepaidService.updateOne({ _id: s.ref }, { $inc: { quantity: s.quantity, rev: 1 } }, { session });
  }
  for (const h of note.holdingsRemoved || []) {
    await PatientItem.updateOne({ _id: h.ref }, { $inc: { remaining: h.quantity }, $pull: { uses: { _id: h.use } } }, { session });
  }
  for (const s of note.stockReturns || []) {
    for (const c of s.consumption) {
      const layer = await InventoryLayer.findById(c.layer).session(session);
      if (!layer || layer.qtyRemaining + EPS < c.qty) {
        throw err(409, `No se puede anular: «${s.name}» que volvió al inventario con esta nota ya salió otra vez.`);
      }
      layer.qtyRemaining = r6(layer.qtyRemaining - c.qty);
      layer.exhausted = layer.qtyRemaining <= EPS;
      await layer.save({ session });
    }
    await require('../utils/inventoryStock').syncProductStock(s.product, session);
    await movimiento({
      type: 'salida', product: s.product, quantity: s.quantity, cost: s.cost, warehouse: s.warehouse, note,
      reason: `Se anuló la nota de crédito ${note.serie || ''}`.trim(), userId, date, session,
    });
  }
  for (const entryId of [note.journalEntry, note.costJournalEntry].filter(Boolean)) {
    await reverseEntry({ clinicId: note.clinic, entryId, userId, reason: 'Anulación de la nota de crédito', date, session });
  }
}

module.exports = { facturaParaNota, registrar, deshacer, notasVigentes, totalDeNotas, numeroDe };
