/**
 * MATERIALES DE LAS SESIONES PREPAGADAS (14-12-2026, decisión de la clínica).
 *
 * Un servicio puede tener ÍTEMS VINCULADOS automáticos (lo que se gasta en cada sesión:
 * guantes, mascarilla…). Antes, al pagar 5 sesiones por adelantado salían HOY los materiales
 * de las 5. Ahora:
 *   · al cobrar sale solo lo de las sesiones que se hacen hoy (la cita del cobro);
 *   · lo de las demás queda A FAVOR DEL PACIENTE (PatientItem 'en_clinica' con `prepaid`),
 *     reservado para ese paquete — no se entrega ni se cede por separado; acompaña la cesión de sesiones;
 *   · cada vez que el paciente ACUDE (caja le asigna la atención y la cita aparta una sesión),
 *     sale del inventario lo de UNA sesión, de la bodega de esa atención (la del punto de
 *     emisión de quien la asigna), y baja lo reservado.
 * Los paquetes vendidos antes de este cambio no tienen reserva: ya descontaron al cobrar
 * (o nunca lo hicieron) y no se les descuenta nada al usarlos, para no duplicar.
 */
const PatientItem = require('../models/PatientItem');
const Product = require('../models/Product');

const idDe = (v) => (v ? String(v._id || v) : null);
const sinStock = (p) => !p || p.unlimited === true || p.category === 'servicio' || p.category === 'programa';

/**
 * Lo que gasta UNA sesión del servicio: sus vinculados automáticos (no los componentes que
 * se escogen por categoría, ni los servicios por aplicación, que consume enfermería).
 * Devuelve [{ product (id), perSession }].
 */
function porSesion(service) {
  if (!service || service.includedComponents?.enabled || service.applicationConfig?.mode === 'application') return [];
  const lista = (service.linkedItems || []).length ? service.linkedItems : (service.serviceItems || []);
  const juntos = new Map();
  for (const l of lista) {
    const pid = idDe(l?.product);
    if (!pid || pid === idDe(service._id)) continue;
    const q = Number(l?.quantity) > 0 ? Number(l.quantity) : 1;
    juntos.set(pid, +((juntos.get(pid) || 0) + q).toFixed(4));
  }
  return [...juntos.entries()].map(([product, perSession]) => ({ product, perSession }));
}

/**
 * AL COBRAR (dentro de la transacción de la venta): por cada paquete creado, lo de las
 * sesiones que NO son de hoy queda reservado a nombre del paciente.
 */
async function reservarDesdePaquetes({ sale, paquetes, userId, session }) {
  if (!sale.patient || !(paquetes || []).length) return [];
  const servicios = await Product.find({ _id: { $in: [...new Set(paquetes.map((p) => idDe(p.product)))] } }).session(session).lean();
  const porId = new Map(servicios.map((s) => [idDe(s._id), s]));
  const planes = paquetes.map((p) => ({ p, servicio: porId.get(idDe(p.product)), mats: porSesion(porId.get(idDe(p.product))) }))
    .filter((x) => x.mats.length && x.p.applicationPolicy?.mode !== 'application');
  if (!planes.length) return [];
  const materiales = await Product.find({ _id: { $in: [...new Set(planes.flatMap((x) => x.mats.map((m) => m.product)))] } })
    .select('code name category unlimited').session(session).lean();
  const matDe = new Map(materiales.map((m) => [idDe(m._id), m]));
  const docs = [];
  for (const { p, servicio, mats } of planes) {
    const futuras = Number(p.quantity) - (p.uses || []).filter((u) => u.materialsAtSale !== false).length;
    if (!(futuras > 0)) continue;
    for (const m of mats) {
      const mat = matDe.get(m.product);
      if (sinStock(mat)) continue;
      const total = +(m.perSession * futuras).toFixed(4);
      // Las sesiones de HOY (la cita del cobro) ya sacaron sus materiales con la venta: quedan
      // marcadas como servidas para que «Asistió» no las descuente otra vez de la reserva.
      const servidas = (p.uses || []).filter((u) => u.appointment && u.materialsAtSale !== false).map((u) => ({
        at: new Date(), quantity: 0, detail: 'Sesión cobrada hoy: sus materiales salieron con la venta',
        // Con `sale`: anular la venta no la toma por un uso ajeno.
        sale: sale._id, saleNumber: sale.saleNumber || '',
        clinic: sale.clinic, by: userId, stockMoved: 0, action: 'aplicar', operationId: `cita:${idDe(u.appointment)}`,
      }));
      docs.push({
        clinic: sale.clinic, patient: p.patient, product: mat._id, productCode: mat.code || '',
        productName: `${mat.name} (sesiones de ${servicio.name})`,
        mode: 'en_clinica', quantity: total, remaining: total,
        sale: sale._id, saleNumber: sale.saleNumber || '', date: sale.createdAt || new Date(),
        prepaid: p._id, forService: servicio._id, forServiceName: servicio.name, perSession: m.perSession,
        createdBy: userId, uses: servidas,
      });
    }
  }
  return docs.length ? PatientItem.insertMany(docs, { session }) : [];
}

/**
 * CUANDO EL PACIENTE ACUDE: la cita apartó UNA sesión del paquete `prepaidId`. Sale del
 * inventario lo de esa sesión y baja lo reservado. Sin reserva (paquete antiguo) no hace nada.
 * Nunca tumba la asignación: devuelve los avisos.
 */
async function consumirSesion({ prepaidId, apt, warehouseId = null, userId, userName = '' }) {
  const reservas = await PatientItem.find({ prepaid: prepaidId, status: 'activo' }).lean();
  if (!reservas.length) return [];
  // Si el servicio pasó a consumir «por aplicación», sus materiales los descuenta enfermería al
  // confirmar: descontar aquí también los sacaría dos veces.
  const servicio = await Product.findById(reservas[0].forService).select('applicationConfig').lean();
  if (servicio?.applicationConfig?.mode === 'application') return [];
  // Una vez por cita y paquete: volver a marcarla asistida o reasignarla no descuenta otra vez.
  const clave = `cita:${idDe(apt._id)}`;
  if (reservas.some((r) => (r.uses || []).some((u) => u.operationId === clave && !u.voidedAt))) return [];
  const itemsPaciente = require('./itemsDelPaciente');
  const { runInTransaction, createEntry } = require('./accounting');
  const avisos = [];
  await runInTransaction(async (session) => {
    avisos.length = 0;
    // Serialize consuming/ceding the same package and re-read its reserves on retry.
    const locked = await require('../models/PrepaidService').findOneAndUpdate({
      _id: prepaidId, patient: apt.patient?._id || apt.patient, status: 'activo', 'uses.appointment': apt._id,
    }, { $inc: { rev: 1 } }, { session, new: true });
    if (!locked) return;
    const currentAppointment = await require('../models/Appointment').findById(apt._id).select('status').session(session).lean();
    if (!currentAppointment || !['asistida', 'completada'].includes(currentAppointment.status)) return;
    const currentReserves = await PatientItem.find({ prepaid: prepaidId, status: 'activo' }).session(session).lean();
    if (currentReserves.some((r) => (r.uses || []).some((u) => u.operationId === clave && !u.voidedAt))) return;
    const Warehouse = require('../models/Warehouse');
    const bodega = warehouseId ? await Warehouse.findById(warehouseId).select('clinic costCenter').session(session) : null;
    const clinicId = bodega?.clinic || apt.clinic;
    // Un producto puede estar en varias filas (no debería): una sesión por producto.
    const porProducto = new Map();
    for (const r of currentReserves) if (!porProducto.has(idDe(r.product))) porProducto.set(idDe(r.product), r);
    const costLines = [];
    for (const r of porProducto.values()) {
      const product = await Product.findById(r.product).session(session);
      if (!product || sinStock(product)) continue;
      const n = Number(r.perSession) || 0;
      if (!(n > 0)) continue;
      const mov = await itemsPaciente.salidaDeInventario({
        clinicId, product, quantity: n, warehouse: bodega?._id || null, costCenter: bodega?.costCenter || null,
        reason: `Sesión prepagada de ${r.forServiceName || 'un servicio'} (materiales reservados)`,
        reference: r.saleNumber || '', sourceModel: 'PatientItem', sourceRef: r._id,
        userId, session,
      });
      if (mov.aviso) avisos.push(mov.aviso);
      // Baja lo reservado (lo que alcance: si ya no queda, igual salió lo que se usó).
      const toma = Math.min(n, Number(r.remaining) || 0);
      // Sin saldo reservado igual se marca la cita (uso en 0) para no repetir la salida.
      {
        await PatientItem.updateOne({ _id: r._id, remaining: { $gte: toma } }, {
          $inc: { remaining: -toma },
          $push: { uses: { at: new Date(), quantity: toma, detail: `Sesión de ${r.forServiceName || 'servicio'}`, clinic: apt.clinic,
            by: userId, byName: userName, stockMoved: n, action: 'aplicar', warehouse: bodega?._id || null, operationId: clave } },
        }, { session });
      }
      if (mov.cost > 0) {
        const cat = product.inventoryCategory
          ? await require('../models/InventoryCategory').findById(product.inventoryCategory).session(session) : null;
        if (cat?.expenseAccount && cat?.assetAccount) {
          const { copiarAlPlan } = require('./accountMap');
          const Chart = require('../models/ChartOfAccount');
          const expense = await copiarAlPlan(await Chart.findById(cat.expenseAccount).session(session), clinicId, session);
          const asset = await copiarAlPlan(await Chart.findById(cat.assetAccount).session(session), clinicId, session);
          costLines.push({ account: expense._id, debit: mov.cost, credit: 0, description: `Sesión ${product.name}` });
          costLines.push({ account: asset._id, debit: 0, credit: mov.cost, description: `Salida ${product.name}` });
        } else {
          avisos.push(`Configura las cuentas de inventario y costo de ${product.name}: su salida quedó sin asiento.`);
        }
      }
    }
    if (costLines.length) {
      await createEntry({
        clinicId, date: new Date(), description: 'Materiales de sesión prepagada',
        source: 'AJUSTE', sourceModel: 'Appointment', sourceRef: apt._id, sourceAction: `SESION-${idDe(prepaidId)}`,
        lines: costLines, userId, session,
      });
    }
  });
  return avisos;
}

/**
 * EL PACIENTE ACUDIÓ: la cita quedó asistida/completada. Por cada sesión prepagada que la
 * cita tiene apartada salen sus materiales reservados (una vez por cita). Se llama al
 * recibir al paciente («Asistió» o asignar la atención de hoy). Nunca lanza.
 */
async function consumirDeCita({ apt, warehouseId = null, userId, userName = '' }) {
  if (!apt || !['asistida', 'completada'].includes(apt.status)) return [];
  try {
    const PrepaidService = require('../models/PrepaidService');
    const paquetes = await PrepaidService.find({ status: 'activo', 'uses.appointment': apt._id }).select('_id').lean();
    const avisos = [];
    for (const p of paquetes) avisos.push(...await consumirSesion({ prepaidId: p._id, apt, warehouseId, userId, userName }));
    return avisos;
  } catch (e) {
    console.warn('[sesiones] no se pudieron descontar los materiales de la sesión:', e.message);
    return [];
  }
}

// Transfer only the reserves belonging to the free sessions; no stock or ledger movement.
async function cederReservas({ from, to, quantity, reason, userId, session }) {
  const reserves = await PatientItem.find({ prepaid: from._id, status: 'activo' }).session(session);
  for (const reserve of reserves) {
    const amount = +(Number(reserve.perSession) * quantity).toFixed(6);
    if (!(amount > 0) || reserve.remaining + 1e-9 < amount) {
      throw Object.assign(new Error('Los insumos reservados no alcanzan para ceder estas sesiones. Revisa el saldo antes de continuar.'), { status: 409 });
    }
    reserve.remaining = +(reserve.remaining - amount).toFixed(6);
    reserve.uses.push({ quantity: amount, action: 'ceder', stockMoved: 0, by: userId,
      sale: from.sale, saleNumber: from.saleNumber, clinic: from.clinic,
      detail: `Insumos de sesiones cedidas: ${reason}`, operationId: `cesion:${idDe(to._id)}`,
    });
    await reserve.save({ session });
    await PatientItem.create([{
      clinic: reserve.clinic, patient: to.patient, product: reserve.product,
      productCode: reserve.productCode, productName: reserve.productName, mode: reserve.mode,
      quantity: amount, remaining: amount, sale: reserve.sale, saleNumber: reserve.saleNumber,
      date: reserve.date, prepaid: to._id, forService: reserve.forService,
      forServiceName: reserve.forServiceName, perSession: reserve.perSession, createdBy: userId,
      transferredFrom: { patient: from.patient, ref: reserve._id, reason, by: userId, at: new Date() },
    }], { session });
  }
}

module.exports = { porSesion, reservarDesdePaquetes, consumirSesion, consumirDeCita, cederReservas };
