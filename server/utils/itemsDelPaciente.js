/**
 * ÍTEMS DEL PACIENTE E ÍTEMS VINCULADOS (oct-2026). Ver models/PatientItem y
 * `Product.linkedItems`.
 *
 * Regla de la clínica (20-10-2026): el inventario se descuenta AL COBRAR. La única
 * excepción es lo que el paciente compra y NO se lleva: queda a su nombre en la
 * clínica y sale del inventario al entregarlo o aplicarlo. No aparta existencias
 * para nuevas ventas: conserva un derecho en unidades a nombre del paciente.
 *
 * Se permite cobrar con faltante, conservándolo como déficit trazable en las
 * capas. Las próximas entradas lo compensan. No hay sincronización con Contífico.
 */
const PatientItem = require('../models/PatientItem');
const Product = require('../models/Product');
const InventoryMovement = require('../models/InventoryMovement');
const kardex = require('./kardex');

const idDe = (v) => (v ? String(v._id || v) : null);
const esIlimitado = (p) => !p || p.unlimited === true || p.category === 'servicio' || p.category === 'programa';
const r2 = (n) => +Number(n || 0).toFixed(2);
const err = (status, message, extra = {}) => Object.assign(new Error(message), { status, ...extra });

/** De estos productos, los que son ítem vinculado de algún otro (Set de ids). */
async function componentesVinculados(productIds, session = null) {
  const ids = [...new Set((productIds || []).map(idDe).filter(Boolean))];
  if (!ids.length) return new Set();
  const filas = await Product.find({ 'linkedItems.product': { $in: ids } })
    .select('linkedItems.product').session(session).lean();
  const buscados = new Set(ids);
  const out = new Set();
  for (const f of filas) for (const l of f.linkedItems || []) if (buscados.has(idDe(l.product))) out.add(idDe(l.product));
  const productos = await Product.find({ _id: { $in: ids } }).select('inventoryCategory').session(session).lean();
  const categorias = [...new Set(productos.map((p) => idDe(p.inventoryCategory)).filter(Boolean))];
  if (categorias.length) {
    const servicios = await Product.find({ 'includedComponents.enabled': true, 'includedComponents.categories': { $in: categorias } })
      .select('includedComponents.categories').session(session).lean();
    const permitidas = new Set(servicios.flatMap((s) => (s.includedComponents?.categories || []).map(idDe)));
    for (const p of productos) if (permitidas.has(idDe(p.inventoryCategory))) out.add(idDe(p._id));
  }
  return out;
}

/**
 * EN QUÉ UNIDAD SE GUARDA lo que el paciente deja en la clínica (nov-2026). Un compuesto de
 * UN solo componente («NEURO REGENERADOR 20ML» = 2 × «TRIPTOFANO 10 ML») se guarda como sus
 * ampollas, para poder aplicar una hoy y otra después; lo demás, como el producto mismo.
 * Devuelve { product (id), factor } — factor = unidades guardadas por unidad vendida.
 */
function unidadGuardable(product) {
  const { tieneComposicion, lineasDe } = require('./composicion');
  if (tieneComposicion(product)) {
    const lineas = lineasDe(product);
    const q = Number(lineas[0]?.quantity);
    if (lineas.length === 1 && Number.isInteger(q) && q >= 1) return { product: idDe(lineas[0].product), factor: q };
  }
  return { product: idDe(product._id), factor: 1 };
}

/**
 * Deja a nombre del paciente lo que compró en esta venta: lo que NO se lleva
 * ('en_clinica') y lo que se lleva siendo ítem vinculado de algún servicio
 * ('llevado', para avisar el día que lo traiga).
 */
async function crearDesdeVenta({ sale, items, userId, session, productMap = null }) {
  if (!sale.patient) return [];
  // Componentes incluidos en servicios: ya pagados, todavía en la percha.
  // Las fuentes paciente/trajo ya pertenecen al paciente y no crean otro saldo.
  items = [...items, ...items.filter((i) => i.applicationPolicy?.mode === 'application')
    .flatMap((i) => (i.linkedItems || []).filter((l) => l.source === 'inventario')
      .map((l) => ({ product: l.product, productCode: l.productCode, productName: l.productName,
        quantity: l.quantity, patient: i.patient, delivery: 'en_clinica' })))];
  const llevados = items.filter((i) => i.delivery === 'llevado').map((i) => i.product);
  const comps = llevados.length ? await componentesVinculados(llevados, session) : new Set();
  const elegidos = items.filter((i) => !i.applicationMaterialIds?.length).filter((i) => i.delivery === 'en_clinica' || (i.delivery === 'llevado' && comps.has(idDe(i.product))));
  // Lo dejado en la clínica se guarda en su unidad (las ampollas de un compuesto simple).
  const unidades = new Map();
  for (const i of elegidos) {
    if (i.delivery !== 'en_clinica') continue;
    const prod = productMap?.get(idDe(i.product)) || await Product.findById(i.product).session(session).lean();
    if (prod) unidades.set(i, unidadGuardable(prod));
  }
  const otros = [...new Set([...unidades.values()].map((u) => u.product))];
  const nombres = new Map((otros.length
    ? await Product.find({ _id: { $in: otros } }).select('code name').session(session).lean() : [])
    .map((p) => [String(p._id), p]));
  const docs = elegidos.map((i) => {
    const u = unidades.get(i);
    const propio = !u || u.product === idDe(i.product);
    const total = +(Number(i.quantity) * (u?.factor || 1)).toFixed(6);
    const hoy = i.delivery === 'en_clinica' ? Math.min(Math.max(0, Number(i.appliedNow) || 0), total) : 0;
    const comp = propio ? null : nombres.get(u.product);
    return {
      clinic: sale.clinic,
      patient: i.patient || sale.patient,
      product: propio ? i.product : u.product,
      productCode: propio ? (i.productCode || '') : (comp?.code || ''),
      productName: propio ? (i.productName || '') : `${comp?.name || 'Componente'} (de ${i.productName || 'un compuesto'})`,
      mode: i.delivery,
      quantity: total,
      remaining: +(total - hoy).toFixed(6),
      // Lo que se aplicó el mismo día de la compra (ya salió del inventario con la venta).
      uses: hoy > 0 ? [{
        at: new Date(), quantity: hoy, sale: sale._id, saleNumber: sale.saleNumber || '',
        detail: 'Aplicado el día de la compra', clinic: sale.clinic, by: userId, stockMoved: hoy,
      }] : [],
      sale: sale._id,
      saleNumber: sale.saleNumber || '',
      date: sale.createdAt || new Date(),
      createdBy: userId,
    };
  });
  if (!docs.length) return [];
  return PatientItem.insertMany(docs, { session });
}

/**
 * Gasta `quantity` de las compras del paciente de ese producto y modo, de la más
 * antigua a la más nueva. Con `strict` falla si no alcanza; sin él gasta lo que
 * haya (lo que «trajo» puede venir de una compra en otra parte).
 * Devuelve { usados: [{holding, quantity}], falta }.
 */
async function consumir({
  patient, product, productName = '', quantity, mode, clinics = null, strict = false,
  sale = null, saleNumber = '', detail = '', clinic = null, userId = null, userName = '', stockMoved = 0, application = null, session = null,
}) {
  let falta = Number(quantity) || 0;
  const usados = [];
  if (!patient || falta <= 0) return { usados, falta };
  const candidatos = await PatientItem.find({
    // Lo reservado para sesiones prepagadas solo lo gastan esas sesiones (utils/materialesDeSesion).
    patient, product, mode, status: 'activo', remaining: { $gt: 0 }, prepaid: null,
    ...(clinics ? { clinic: { $in: clinics } } : {}),
  }).sort({ date: 1, _id: 1 }).session(session);
  for (const c of candidatos) {
    if (falta <= 1e-9) break;
    const toma = Math.min(falta, Number(c.remaining));
    // Condicional: dos cobros a la vez no pueden gastar la misma ampolla.
    const hecho = await PatientItem.findOneAndUpdate(
      { _id: c._id, status: 'activo', remaining: { $gte: toma } },
      {
        $inc: { remaining: -toma },
        $push: { uses: { at: new Date(), quantity: toma, sale, saleNumber, detail, clinic, by: userId, byName: userName, stockMoved: stockMoved ? toma : 0, application } },
      },
      { new: true, session },
    );
    if (!hecho) continue;
    usados.push({ holding: c._id, quantity: toma });
    falta = +(falta - toma).toFixed(6);
  }
  if (strict && falta > 1e-9) {
    const tiene = +(Number(quantity) - falta).toFixed(4);
    throw err(400, `El paciente tiene ${tiene} de «${productName || 'este ítem'}» guardado${tiene === 1 ? '' : 's'} en la clínica; no alcanza para ${quantity}.`, { code: 'PATIENT_ITEM_INSUFICIENTE' });
  }
  return { usados, falta };
}

/**
 * SALIDA DE INVENTARIO de un ítem que se usa (vinculado de una venta o aplicado a
 * mano): actualiza el saldo completo, consume capas FIFO del kardex (lo
 * que falte se valora al costo promedio) y deja el movimiento. No traba por stock:
 * devuelve un `aviso`.
 */
async function salidaDeInventario({
  clinicId, product, quantity, warehouse = null, costCenter = null, reason, reference = '',
  sourceModel, sourceRef, movementDate = new Date(), userId, session, lot = null,
}) {
  const qty = Number(quantity) || 0;
  if (qty <= 0 || esIlimitado(product)) return { stockMoved: 0, cost: 0, aviso: null };
  const fresco = await Product.findById(product._id).select('name stock averageCost purchasePrice').session(session);
  await require('./inventoryStock').ensureOpeningStock(product._id, session);
  let disponible = Math.max(0, (await kardex.currentStock({ clinicId, product: product._id, warehouse }, session)).qty);
  if (lot) {
    const layers = await require('../models/InventoryLayer').find({ product: product._id, lot,
      ...(warehouse ? { warehouse } : { clinic: clinicId }) }).select('qtyRemaining').session(session).lean();
    disponible = Math.max(0, layers.reduce((n, l) => n + l.qtyRemaining, 0));
  }
  const toma = qty;
  const aviso = disponible < qty
    ? `«${fresco?.name || product.name}»: se usaron ${qty} y el inventario tenía ${disponible}. Revisa el stock de ese ítem.`
    : null;
  const issue = await kardex.issueStock({
    clinicId, product: product._id, warehouse, quantity: qty, allowNegative: true, lot,
    unitCost: Number(fresco?.averageCost || fresco?.purchasePrice || 0), sourceModel, sourceRef, date: movementDate,
  }, session);
  let cost = issue.totalCost;
  if (issue.shortfall > 0.00001) {
    cost = r2(cost + issue.shortfall * Number(fresco?.averageCost || fresco?.purchasePrice || 0));
  }
  const cur = await kardex.currentStock({ clinicId, product: product._id, warehouse }, session);
  const [movement] = await InventoryMovement.create([{
    clinic: clinicId,
    product: product._id,
    type: 'salida',
    quantity: qty,
    lot: lot || '',
    unitCost: qty > 0 ? +(cost / qty).toFixed(4) : 0,
    totalCost: cost,
    balanceAfter: cur.qty,
    layerConsumption: issue.consumption.map((c) => ({ layer: c.layerId, qty: c.qty, unitCost: c.unitCost })),
    warehouse: warehouse || null,
    costCenter: costCenter || null,
    movementDate,
    dateSource: 'DOCUMENTO',
    reason,
    reference,
    sourceModel,
    sourceRef,
    createdBy: userId,
  }], { session });
  const layers = await require('../models/InventoryLayer').find({ _id: { $in: issue.consumption.map((c) => c.layerId) } })
    .select('lot expiryDate').session(session).lean();
  const trace = issue.consumption.map((c) => { const layer = layers.find((l) => idDe(l) === idDe(c.layerId));
    return { layer: c.layerId, lot: layer?.lot || '', expiryDate: layer?.expiryDate || null, quantity: c.qty }; });
  return { stockMoved: toma, cost: r2(cost), aviso, movement: movement._id, trace };
}

/**
 * Qué sale del inventario al APLICAR `quantity` de un producto que el paciente dejó en la
 * clínica (nov-2026): el producto mismo o, si es COMPUESTO, sus componentes (composición
 * fija × cantidad); y en ambos casos sus ítems vinculados automáticos. Devuelve
 * [{ product (doc), quantity }].
 */
async function salidasAlAplicar(product, quantity, session = null, { includeLinked = true } = {}) {
  const { tieneComposicion, lineasDe } = require('./composicion');
  const qty = Number(quantity) || 0;
  const pedidos = new Map();
  const sumar = (id, q) => {
    const k = idDe(id);
    if (!k || !(q > 0)) return;
    pedidos.set(k, +((pedidos.get(k) || 0) + q).toFixed(6));
  };
  if (tieneComposicion(product)) lineasDe(product).forEach((c) => sumar(c.product, Number(c.quantity) * qty));
  else sumar(product._id, qty);
  if (includeLinked && !product.includedComponents?.enabled) {
    (product.linkedItems || []).forEach((l) => sumar(l.product, (Number(l.quantity) > 0 ? Number(l.quantity) : 1) * qty));
  }
  if (!pedidos.size) return [];
  const docs = await Product.find({ _id: { $in: [...pedidos.keys()] } }).session(session);
  return docs.filter((d) => !esIlimitado(d)).map((d) => ({ product: d, quantity: pedidos.get(String(d._id)) }));
}

/**
 * CEDER A OTRO PACIENTE lo que este dejó en la clínica (nov-2026): sale de su saldo (queda
 * anotado como uso «Cedido a …») y el otro lo recibe a su nombre, de la misma venta. El
 * inventario no se mueve: sigue en la clínica hasta que se le aplique a quien lo recibió.
 */
async function cederItem({ itemId, fromPatient, toPatient, toPatientName = '', quantity, reason, userId, userName = '', clinics = null, session = null }) {
  const n = Number(quantity);
  if (!(n > 0)) throw err(400, 'Indica cuánto cede');
  if (!String(reason || '').trim()) throw err(400, 'Escribe el motivo de la cesión');
  if (String(fromPatient) === String(toPatient)) throw err(400, 'Elige a otro paciente');
  const h = await PatientItem.findOne({
    _id: itemId, patient: fromPatient, status: 'activo', mode: 'en_clinica', prepaid: null,
    ...(clinics ? { clinic: { $in: clinics } } : {}),
  }).session(session);
  if (!h) throw err(404, 'Ese ítem no está guardado en la clínica a nombre del paciente');
  if (n > Number(h.remaining) + 1e-9) throw err(400, `Solo le quedan ${h.remaining} de «${h.productName}»`);
  const hecho = await PatientItem.findOneAndUpdate(
    { _id: h._id, status: 'activo', remaining: { $gte: n } },
    {
      $inc: { remaining: -n },
      $push: { uses: { at: new Date(), quantity: n, action: 'ceder', detail: `Cedido a ${toPatientName || 'otro paciente'}: ${String(reason).trim()}`, by: userId, byName: userName, stockMoved: 0 } },
    },
    { new: true, session },
  );
  if (!hecho) throw err(409, 'Alguien lo usó al mismo tiempo. Vuelve a cargar la ficha.');
  const [nuevo] = await PatientItem.create([{
    clinic: h.clinic, patient: toPatient, product: h.product, productCode: h.productCode, productName: h.productName,
    mode: 'en_clinica', quantity: n, remaining: n, sale: h.sale, saleNumber: h.saleNumber, date: new Date(),
    createdBy: userId,
    transferredFrom: { patient: fromPatient, ref: h._id, reason: String(reason).trim(), by: userId, at: new Date() },
  }], { session });
  return nuevo;
}

/** Lo que el paciente tiene a su nombre (con saldo), de las sucursales indicadas. */
async function delPaciente(patientId, clinics = null, { soloConSaldo = true } = {}) {
  const filas = await PatientItem.find({
    patient: patientId,
    status: 'activo',
    ...(soloConSaldo ? { remaining: { $gt: 0 } } : {}),
    ...(clinics ? { clinic: { $in: clinics } } : {}),
  }).sort({ date: 1, _id: 1 }).lean();
  const Patient = require('../models/Patient');
  const origen = [...new Set(filas.map((f) => idDe(f.transferredFrom?.patient)).filter(Boolean))];
  const nombres = new Map((origen.length ? await Patient.find({ _id: { $in: origen } }).select('firstName lastName').lean() : [])
    .map((x) => [String(x._id), [x.firstName, x.lastName].filter(Boolean).join(' ')]));
  const applicationProducts = await require('./applicationConfig').applicationProducts(filas.map((f) => f.product), clinics || [...new Set(filas.map((f) => f.clinic))]);
  return filas.map((f) => ({
    requiresApplication: applicationProducts.has(idDe(f.product)),
    // Materiales reservados para sesiones prepagadas: salen solos cuando acude (sin botones).
    reservadoPara: f.prepaid ? (f.forServiceName || 'sus sesiones') : null,
    perSession: f.perSession || 0,
    cedidoPor: f.transferredFrom?.patient ? nombres.get(idDe(f.transferredFrom.patient)) || 'otro paciente' : null,
    _id: f._id,
    product: f.product,
    productCode: f.productCode,
    productName: f.productName,
    mode: f.mode,
    quantity: f.quantity,
    remaining: f.remaining,
    saleNumber: f.saleNumber,
    sale: f.sale,
    date: f.date,
    clinic: f.clinic,
    uses: (f.uses || []).map((u) => ({
      at: u.at, quantity: u.quantity, saleNumber: u.saleNumber, detail: u.detail, byName: u.byName, action: u.action, warehouse: u.warehouse, application: u.application, voidedAt: u.voidedAt,
    })),
  }));
}

/**
 * Anular una venta: lo que DEJÓ a nombre del paciente se anula —salvo que ya se
 * haya usado fuera de esta misma venta (se le aplicó: eso no se devuelve)— y lo
 * que GASTÓ de compras anteriores vuelve a estar disponible.
 */
async function anularDeVenta({ saleId, session }) {
  const sid = idDe(saleId);
  const propios = await PatientItem.find({ sale: sid, status: 'activo' }).session(session);
  for (const p of propios) {
    const ajeno = (p.uses || []).find((u) => !u.voidedAt && (!u.sale || idDe(u.sale) !== sid));
    if (ajeno) {
      const donde = ajeno.sale
        ? `en la venta ${ajeno.saleNumber || ''}`.trim()
        : `el ${new Date(ajeno.at).toLocaleDateString('es-EC', { timeZone: 'America/Guayaquil' })}`;
      throw err(409, `«${p.productName}» que el paciente dejó en esta venta ya se le aplicó (${donde}). No se puede anular.`, { code: 'PATIENT_ITEM_USADO' });
    }
  }
  for (const p of propios) {
    p.status = 'anulado';
    p.remaining = 0;
    p.voidedAt = new Date();
    await p.save({ session });
  }
  const gastados = await PatientItem.find({ 'uses.sale': sid }).session(session);
  for (const g of gastados) {
    const mios = (g.uses || []).filter((u) => idDe(u.sale) === sid);
    if (!mios.length) continue;
    g.uses = (g.uses || []).filter((u) => idDe(u.sale) !== sid);
    if (g.status === 'activo') g.remaining = +(Number(g.remaining) + mios.reduce((s, u) => s + Number(u.quantity || 0), 0)).toFixed(6);
    await g.save({ session });
  }
}

module.exports = {
  componentesVinculados,
  crearDesdeVenta,
  consumir,
  salidaDeInventario,
  salidasAlAplicar,
  unidadGuardable,
  cederItem,
  delPaciente,
  anularDeVenta,
  esIlimitado,
};
