/**
 * SESIONES PREPAGADAS (oct-2026). Ver models/PrepaidService.
 *
 * Cada `uses[]` del paquete enlaza una sesión con una CITA. Lo que esa sesión
 * es se deduce SIEMPRE del estado de la cita, al leer (14-10-2026, pedido de la
 * clínica: «solo cuentan las citas asistidas/completadas»):
 *
 *   · cita ASISTIDA o COMPLETADA     → sesión USADA: cuenta, «Sesión 2 de 5».
 *   · cita PENDIENTE o CONFIRMADA    → sesión APARTADA: no cuenta como usada,
 *                                      pero ya no está libre para otra cita.
 *   · cita CANCELADA, NO ASISTIÓ o
 *     BORRADA                        → sesión LIBRE: vuelve al paciente.
 *
 * Así no hace falta engancharse a cada puerta por la que una cita cambia de
 * estado (el doctor que la cierra, enfermería, el barrido de no-show, la
 * papelera…): la sesión cuenta cuando el paciente de verdad se atendió.
 *
 * El ciclo:
 *   1. Se COBRA (createSale): una línea de servicio marcada «para citas
 *      futuras» —o un PROGRAMA— deja un paquete. Si la venta es de una cita que
 *      lleva ese servicio, esa cita aparta la primera sesión.
 *   2. Se ASIGNA LA ATENCIÓN de otra cita (assignDoctor / markAttended), sea de
 *      hoy o de otro día: cada servicio de la cita que no esté pagado por su
 *      propia venta aparta una sesión de un paquete del paciente en la MISMA
 *      EMPRESA. Cuenta como usada cuando la cita queda asistida/completada.
 *   3. Anular la venta anula el paquete, salvo que ya se hayan USADO sesiones
 *      en otras citas (como el saldo a favor: lo gastado no se devuelve).
 */
const PrepaidService = require('../models/PrepaidService');

const ATENDIDA = new Set(['asistida', 'completada']);
const APARTA = new Set(['pendiente', 'confirmada']);
// Citas que todavía pasan por «Asignar atención».
const POR_RECIBIR = new Set(['pendiente', 'confirmada', 'no_asistio']);
const idDe = (v) => (v ? String(v._id || v) : null);
const esServicio = (p) => p && (p.category === 'servicio' || p.unlimited === true);

/** Sucursales de la empresa de esta sucursal (ids). `null` = sin mapa de empresas: todas. */
async function sucursalesDeLaEmpresa(clinicId) {
  const { ensureCompanyCache, sisterClinicsSync } = require('./companies');
  await ensureCompanyCache();
  const hermanas = sisterClinicsSync(idDe(clinicId), { includeInactive: true });
  return hermanas.length ? hermanas : null;
}

/**
 * Productos del inventario de los servicios de cada cita (con repetición: una
 * cita con el mismo servicio dos veces necesita dos sesiones). Acepta citas con
 * el servicio poblado (con `product`) o en crudo; lo que falte se lee de una vez.
 * Devuelve Map(idCita → [idProducto]).
 */
async function productosDeCitas(citas) {
  const faltan = new Set();
  // El servicio que va como canje/cortesía por su cuenta (oct-2026) no gasta
  // sesión ni se cobra: no entra en la cuenta.
  const { tipoSinCobroDelServicio } = require('./appointmentValue');
  const refs = (apt) => [apt.serviceItem, ...(apt.additionalServices || []).map((x) => x.serviceItem)]
    .filter(Boolean)
    .filter((si) => !tipoSinCobroDelServicio(apt, si));
  for (const apt of citas) {
    for (const si of refs(apt)) if (!(si && typeof si === 'object' && 'product' in si)) faltan.add(idDe(si));
  }
  const productoDe = new Map();
  if (faltan.size) {
    const AppointmentServiceItem = require('../models/AppointmentServiceItem');
    const filas = await AppointmentServiceItem.find({ _id: { $in: [...faltan] } }).select('product').lean();
    for (const f of filas) productoDe.set(String(f._id), idDe(f.product));
  }
  const out = new Map();
  for (const apt of citas) {
    const lista = [];
    for (const si of refs(apt)) {
      const prod = si && typeof si === 'object' && 'product' in si ? idDe(si.product) : productoDe.get(idDe(si));
      if (prod) lista.push(prod);
    }
    out.set(idDe(apt._id), lista);
  }
  return out;
}

/** Conteo de ids: ['a','a','b'] → Map(a→2, b→1). */
const contar = (ids) => ids.reduce((m, id) => m.set(id, (m.get(id) || 0) + 1), new Map());

/** Orden de atención de dos usos: fecha y hora de su cita y, si empatan, cuándo se registraron. */
const momento = (c) => `${c?.date ? new Date(c.date).toISOString().slice(0, 10) : ''} ${c?.startTime || ''}`;
const porAtencion = (a, b) => momento(a.cita).localeCompare(momento(b.cita)) || new Date(a.usedAt) - new Date(b.usedAt);

/**
 * Clasifica los usos de cada paquete por el estado de su cita.
 * Devuelve Map(idPaquete → { usadas, apartadas }) — cada uso con `cita`
 * ({ status, date, startTime }). Las usadas, en orden de atención (fecha y hora
 * de la cita): la primera atendida es la «Sesión 1».
 */
async function clasificarUsos(paquetes, session = null) {
  const ids = new Set();
  for (const p of paquetes) for (const u of p.uses || []) ids.add(String(u.appointment));
  const citaDe = new Map();
  if (ids.size) {
    const Appointment = require('../models/Appointment');
    const q = Appointment.find({ _id: { $in: [...ids] } }).select('status date startTime').lean();
    if (session) q.session(session);
    for (const a of await q) citaDe.set(String(a._id), a);
  }
  const out = new Map();
  for (const p of paquetes) {
    const usadas = [];
    const apartadas = [];
    {
      for (const u of p.applicationUses || []) if (!u.voidedAt) usadas.push({
        ...u, usedAt: u.at, cita: { date: u.at, startTime: '', status: 'completada' },
      });
    }
    for (const u of p.uses || []) {
      const cita = citaDe.get(String(u.appointment));
      if (!cita) continue;
      if (usadas.some((a) => a.application && idDe(a.appointment) === idDe(u.appointment))) continue;
      if (p.applicationPolicy?.mode === 'application') {
        if (usadas.some((a) => idDe(a.appointment) === idDe(u.appointment))) continue;
        // Asistir o cerrar la cita no libera la sesión pendiente de aplicación.
        if (APARTA.has(cita.status) || ATENDIDA.has(cita.status)) apartadas.push({ ...u, cita });
        continue;
      }
      if (ATENDIDA.has(cita.status)) usadas.push({ ...u, cita });
      else if (APARTA.has(cita.status)) apartadas.push({ ...u, cita });
    }
    usadas.sort(porAtencion);
    out.set(String(p._id), { usadas, apartadas });
  }
  return out;
}

const libresDe = (p, c) => Math.max(0, p.quantity - c.usadas.length - c.apartadas.length);

/**
 * 1. AL COBRAR. `items` son las líneas ya armadas de la venta (con `prepaid`),
 * `productMap` el de createSale (producto completo por id). Va dentro de la
 * transacción de la venta.
 */
/**
 * QUÉ SESIONES DEJA UNA VENTA Y CUÁNTAS SON DE HOY (dic-2026, compartido con createSale para
 * repartir los materiales de cada sesión). `items` llevan { product, quantity, prepaid,
 * applicationPolicy?, applicationIds?, treatment? }; `appointmentId` es la cita del cobro.
 * Devuelve [{ idx, product, qty, hoy, program?, paquete?, name?, policy?, applicationIds?, treatment? }]
 * y la cita leída. Lo de hoy lo aparta la cita del cobro; el resto queda para después.
 */
async function planDeSesiones({ appointmentId, items, productMap, session = null }) {
  if (items.some((it) => it.sessionAssignments?.length)) {
    const base = await planDeSesiones({ appointmentId,
      items: items.map((it) => ({ ...it, sessionAssignments: undefined })), productMap, session });
    const entries = [];
    for (const e of base.entradas) {
      let remaining = e.qty;
      for (const assignment of (items[e.idx].sessionAssignments || []).filter((a) => idDe(a.product) === e.product)) {
        const cita = await require('../models/Appointment').findById(assignment.appointment)
          .select('clinic patient status date serviceItem additionalServices isCanje isCortesia noChargeServices').session(session).lean();
        const quantity = Number(assignment.quantity);
        entries.push({ ...e, qty: quantity, hoy: quantity, purchaseQuantity: e.qty,
          materialsNow: ['asistida', 'completada'].includes(cita.status) ? quantity : 0,
          cita, patient: assignment.patient });
        remaining -= quantity;
      }
      if (remaining > 0) entries.push({ ...e, qty: remaining, hoy: Math.min(e.hoy, remaining), purchaseQuantity: e.qty });
    }
    return { entradas: entries, cita: base.cita };
  }
  if (items.some((it) => it.appointment)) {
    const groups = new Map();
    for (const [idx, it] of items.entries()) {
      const key = String(it.appointment || appointmentId || '');
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push({ idx, it });
    }
    const entradas = [];
    for (const [key, group] of groups) {
      const planned = await planDeSesiones({ appointmentId: key || null,
        items: group.map(({ it }) => ({ ...it, appointment: undefined })), productMap, session });
      for (const e of planned.entradas) entradas.push({ ...e, idx: group[e.idx].idx,
        cita: planned.cita, patient: group[e.idx].it.patient });
    }
    return { entradas, cita: null };
  }
  const entradas = [];
  for (const [idx, it] of items.entries()) {
    const prod = productMap.get(String(it.product));
    if (!prod) continue;
    if (prod.category === 'programa' && (prod.programServices || []).length) {
      for (const ps of prod.programServices) {
        const qty = Math.round(Number(ps.quantity || 1) * Number(it.quantity || 1));
        if (ps.product && qty > 0) entradas.push({ idx, product: idDe(ps.product), qty, program: prod });
      }
    } else if (esServicio(prod) && (prod.packageSessions || []).length) {
      // PAQUETE DE SESIONES (nov-2026): «2 DETOX PLUS» deja 2 sesiones de «DETOX PLUS».
      for (const ps of prod.packageSessions) {
        const qty = Math.round(Number(ps.quantity || 1) * Number(it.quantity || 1));
        if (ps.product && qty > 0) entradas.push({ idx, product: idDe(ps.product), qty, program: prod, paquete: idDe(prod._id) });
      }
    } else if ((it.prepaid || it.applicationPolicy?.mode === 'application') && esServicio(prod)) {
      entradas.push({ idx, product: String(prod._id), qty: Number(it.quantity) || 0, name: prod.name,
        policy: it.applicationPolicy, applicationIds: it.applicationIds || [], treatment: it.treatment });
    }
  }
  if (!entradas.length) return { entradas, cita: null };

  // Lo que la cita de este cobro lleva: esas sesiones las aparta ella.
  let cita = null;
  let deHoy = new Map();
  if (appointmentId) {
    const Appointment = require('../models/Appointment');
    const q = Appointment.findById(appointmentId)
      .select('clinic serviceItem additionalServices isCanje isCortesia noChargeServices')
      .lean();
    if (session) q.session(session);
    cita = await q;
    if (cita && !cita.isCanje && !cita.isCortesia) {
      deHoy = contar((await productosDeCitas([cita])).get(String(cita._id)) || []);
      // La cita agendada con el PAQUETE mismo («2 DETOX PLUS») hoy usa una sesión de cada
      // servicio del paquete; las demás quedan a su favor.
      for (const [pid, veces] of [...deHoy.entries()]) {
        const paquete = productMap.get(pid);
        if (!paquete || !(paquete.packageSessions || []).length) continue;
        for (const ps of paquete.packageSessions) {
          const sid = idDe(ps.product);
          deHoy.set(sid, (deHoy.get(sid) || 0) + veces);
        }
      }
    }
  }
  for (const e of entradas) {
    e.hoy = Math.min(e.qty, deHoy.get(e.product) || 0);
    if (e.hoy) deHoy.set(e.product, deHoy.get(e.product) - e.hoy);
  }
  return { entradas: entradas.map((e) => ({ ...e, cita })), cita };
}

async function crearDesdeVenta({ sale, items, productMap, userId, session }) {
  if (!sale.patient) return [];
  const Product = require('../models/Product');
  const { entradas, cita: originalCita } = await planDeSesiones({ appointmentId: sale.appointment, items, productMap, session });
  if (!entradas.length) return [];

  const sinNombre = entradas.filter((e) => !e.name).map((e) => e.product);
  const nombres = new Map();
  if (sinNombre.length) {
    const prods = await Product.find({ _id: { $in: sinNombre } }).select('name').session(session).lean();
    for (const p of prods) nombres.set(String(p._id), p.name);
  }

  const docs = [];
  for (const e of entradas) {
    const cita = e.cita || originalCita;
    const linePatient = e.patient || sale.patient;
    const hoy = e.hoy;
    // Todo es para la cita de hoy: no queda nada para después y no hace falta paquete.
    let policy = e.policy;
    if (!policy) {
      const child = await Product.findById(e.product).session(session);
      policy = require('./applicationConfig').snapshot(child);
    }
    if (e.qty - hoy <= 0 && policy.mode !== 'application' && !e.program) continue;
    const applicationUses = [];
    if ((e.applicationIds || []).length) {
      if (policy.mode !== 'application' || new Set(e.applicationIds.map(String)).size !== e.applicationIds.length || e.applicationIds.length > e.qty) {
        throw Object.assign(new Error('Las aplicaciones a cobrar no corresponden a la cantidad del servicio.'), { status: 400 });
      }
      const { sucursalesDelSaldo } = require('./saldoAFavor');
      const apps = await require('../models/CareApplication').find({ _id: { $in: e.applicationIds },
        patient: linePatient, service: e.product, clinic: { $in: await sucursalesDelSaldo(sale.clinic) },
        status: 'confirmed', sale: null }).session(session);
      if (apps.length !== e.applicationIds.length) throw Object.assign(new Error('Alguna atención ya fue cobrada o no corresponde al paciente.'), { status: 409 });
      for (const app of apps) {
        if (e.treatment) await require('./applicationTreatment').complete(app, e.treatment, await sucursalesDelSaldo(sale.clinic), session);
        app.sale = sale._id; await app.save({ session });
        applicationUses.push({ application: app._id, appointment: app.appointment, at: app.createdAt, by: app.by });
      }
    }
    docs.push({
      clinic: sale.clinic,
      patient: linePatient,
      product: e.product,
      productName: e.name || nombres.get(e.product) || '',
      treatment: e.treatment || null,
      program: e.program?._id || null,
      programName: e.program?.name || '',
      sale: sale._id,
      saleItem: sale.items?.[e.idx]?._id || null,
      saleNumber: sale.saleNumber || '',
      appointment: cita?._id || null,
      quantity: e.qty,
      purchaseQuantity: e.purchaseQuantity || e.qty,
      applicationPolicy: policy, applicationUses,
      uses: Array.from({ length: hoy }, () => ({
        appointment: cita._id, clinic: cita.clinic, materialsAtSale: e.materialsNow !== 0, usedAt: new Date(), usedBy: userId,
      })),
      createdBy: userId,
    });
  }
  if (!docs.length) return [];
  const created = await PrepaidService.insertMany(docs, { session });
  for (const p of created) for (const u of p.applicationUses || []) {
    await require('../models/CareApplication').updateOne({ _id: u.application }, { $set: { prepaid: p._id } }, { session });
  }
  return created;
}

/**
 * 2. AL ASIGNAR LA ATENCIÓN (de hoy o de otro día). Aparta una sesión por cada
 * servicio de la cita que no esté ya pagado (por la venta de la propia cita)
 * ni apartado. Idempotente. Devuelve [{productName, total, quedan}] de lo que
 * apartó ahora.
 */
async function usarEnCita(apt, userId) {
  if (!apt || apt.isCanje || apt.isCortesia || !apt.patient || apt.status === 'cancelada') return [];
  const aptId = String(apt._id);
  const productos = (await productosDeCitas([apt])).get(aptId) || [];
  if (!productos.length) return [];
  const necesita = contar(productos);
  // Una cita agendada con un PAQUETE («2 DETOX PLUS») gasta una sesión de cada servicio
  // que el paquete incluye (nov-2026).
  const Product = require('../models/Product');
  const paquetes = await Product.find({ _id: { $in: [...necesita.keys()] }, 'packageSessions.0': { $exists: true } })
    .select('packageSessions').lean();
  for (const paq of paquetes) {
    const veces = necesita.get(String(paq._id)) || 0;
    necesita.delete(String(paq._id));
    for (const ps of paq.packageSessions) {
      const sid = idDe(ps.product);
      necesita.set(sid, (necesita.get(sid) || 0) + veces);
    }
  }

  // Ya apartadas/usadas por esta cita.
  const conUso = await PrepaidService.find({ 'uses.appointment': apt._id, status: 'activo' }).lean();
  for (const p of conUso) {
    const n = (p.uses || []).filter((u) => String(u.appointment) === aptId).length;
    const k = String(p.product);
    if (necesita.has(k)) necesita.set(k, necesita.get(k) - n);
  }
  // Pagadas por la venta de la propia cita, en una línea normal (no de paquete).
  const Sale = require('../models/Sale');
  const ventas = await Sale.find({ ...require('../services/saleAppointmentLinks').appointmentQuery([apt._id]), status: 'completada' }).select('appointment items.product items.prepaid items.quantity items.appointment').lean();
  for (const v of require('../services/saleAppointmentLinks').salesByAppointment(ventas, [apt._id])) {
    for (const it of v.items || []) {
      if (it.prepaid) continue;
      const k = String(it.product);
      if (necesita.has(k)) necesita.set(k, necesita.get(k) - Number(it.quantity || 0));
    }
  }

  const sucursales = await sucursalesDeLaEmpresa(apt.clinic);
  const apartadas = [];
  for (const [product, falta] of necesita) {
    for (let i = 0; i < falta; i += 1) {
      const r = await apartarUna({ apt, product, sucursales, userId });
      if (!r) break;
      apartadas.push(r);
    }
  }
  return apartadas;
}

/** Aparta UNA sesión del paquete más antiguo con libres. Reintenta si otro lo tocó a la vez. */
async function apartarUna({ apt, product, sucursales, userId }) {
  for (let intento = 0; intento < 4; intento += 1) {
    const paquetes = await PrepaidService.find({
      patient: idDe(apt.patient),
      product,
      status: 'activo',
      ...(sucursales ? { clinic: { $in: sucursales } } : {}),
    }).sort({ createdAt: 1 }).lean();
    if (!paquetes.length) return null;
    const clases = await clasificarUsos(paquetes);
    const paquete = paquetes.find((p) => libresDe(p, clases.get(String(p._id))) > 0);
    if (!paquete) return null;
    const c = clases.get(String(paquete._id));
    // Se guardan solo los usos que siguen ocupando sesión: los de citas canceladas,
    // no asistidas o borradas se sueltan aquí.
    const vivos = [...c.usadas, ...c.apartadas].map(({ cita, ...u }) => u);
    const uso = { appointment: apt._id, clinic: idDe(apt.clinic), usedAt: new Date(), usedBy: userId };
    const hecho = await PrepaidService.findOneAndUpdate(
      { _id: paquete._id, rev: paquete.rev || 0, status: 'activo' },
      { $set: { uses: [...vivos, uso] }, $inc: { rev: 1 } },
      { new: true }
    );
    if (hecho) {
      return { paquete: paquete._id, productName: paquete.productName, total: paquete.quantity, quedan: paquete.quantity - vivos.length - 1 };
    }
  }
  return null;
}

/**
 * 3. AL ANULAR LA VENTA (dentro de su transacción). Si ya se USARON sesiones en
 * citas que no son la del cobro, no se deja: esas atenciones ya se dieron.
 */
async function anularDeVenta({ saleId, session }) {
  const paquetes = await PrepaidService.find({ sale: saleId, status: 'activo' }).session(session).lean();
  if (!paquetes.length) return;
  const clases = await clasificarUsos(paquetes, session);
  for (const p of paquetes) {
    if ((p.applicationUses || []).some((u) => !u.voidedAt)) throw Object.assign(new Error('Esta venta ya tiene aplicaciones confirmadas. Corrige primero la aplicación con trazabilidad.'), { status: 409 });
    const otras = clases.get(String(p._id)).usadas.filter((u) => String(u.appointment) !== String(p.appointment || ''));
    if (otras.length) {
      throw Object.assign(
        new Error(`No se puede anular: ya se usaron ${otras.length} de las ${p.quantity} sesiones prepagadas de «${p.productName}» en otras citas.`),
        { status: 400, code: 'SESIONES_USADAS' }
      );
    }
  }
  await PrepaidService.updateMany(
    { _id: { $in: paquetes.map((p) => p._id) } },
    { $set: { status: 'anulado', voidedAt: new Date() } },
    { session }
  );
}

/**
 * PARA LA AGENDA. A cada cita (objeto plano) le añade:
 *   `sesiones`: [{product, productName, total, n?, apartada?}] — lo prepagado que
 *               cubre esta cita. Atendida: «Sesión 2 de 5» (`n`). Pendiente:
 *               `apartada` (se descuenta cuando el paciente se atienda). Para
 *               todos: no lleva importes. `total` son las sesiones de ESE paciente
 *               en la compra: 2 repartidas entre dos personas son «1 de 1» cada una.
 *   `prepago` (solo con `disponibles`, citas por recibir): { cubre, todo } —
 *             `cubre` = lo que el paciente tiene libre para los servicios de
 *             esta cita que aún no están cubiertos; `todo` = no hace falta
 *             cobrar nada para asignar la atención.
 */
async function enriquecerCitas(citas, { disponibles = false } = {}) {
  if (!citas.length) return citas;
  const ids = citas.map((c) => idDe(c._id));
  const pacientes = disponibles ? [...new Set(citas.map((c) => idDe(c.patient)).filter(Boolean))] : [];
  // Tres lecturas sin dependencia entre ellas: van juntas (la agenda pasa por aquí en cada carga).
  const [conUso, paquetesDelPaciente, productos] = await Promise.all([
    PrepaidService.find({ 'uses.appointment': { $in: ids }, status: 'activo' }).lean(),
    pacientes.length ? PrepaidService.find({ patient: { $in: pacientes }, status: 'activo' }).lean() : [],
    disponibles ? productosDeCitas(citas) : new Map(),
  ]);
  const todos = new Map();
  for (const p of [...conUso, ...paquetesDelPaciente]) todos.set(String(p._id), p);
  // Una compra repartida deja un paquete por cita: se traen los demás del mismo paciente
  // para numerar juntas sus sesiones aunque sus otras citas no estén en esta página.
  const repartidos = [...todos.values()].filter((p) => p.purchaseQuantity > p.quantity);
  if (repartidos.length) {
    const hermanos = await PrepaidService.find({
      sale: { $in: repartidos.map((p) => p.sale) }, patient: { $in: repartidos.map((p) => p.patient) }, status: 'activo',
    }).lean();
    for (const p of hermanos) todos.set(String(p._id), p);
  }
  const clases = await clasificarUsos([...todos.values()]);

  const usosPorCita = new Map();
  const anotar = (k, v) => { if (!usosPorCita.has(k)) usosPorCita.set(k, []); usosPorCita.get(k).push(v); };
  const compras = new Map();
  for (const p of todos.values()) {
    const k = [p.sale, p.saleItem, p.product, p.patient].map(idDe).join('|');
    if (!compras.has(k)) compras.set(k, []);
    compras.get(k).push(p);
  }
  for (const grupo of compras.values()) {
    const usos = grupo.map((p) => clases.get(String(p._id)));
    const base = { product: String(grupo[0].product), productName: grupo[0].productName, total: grupo.reduce((s, p) => s + p.quantity, 0) };
    usos.flatMap((c) => c.usadas).sort(porAtencion).forEach((u, i) => anotar(String(u.appointment), { ...base, n: i + 1 }));
    usos.flatMap((c) => c.apartadas).forEach((u) => anotar(String(u.appointment), { ...base, apartada: true }));
  }

  const empresaDe = new Map();
  for (const c of citas) {
    const id = idDe(c._id);
    const sesiones = usosPorCita.get(id) || [];
    if (sesiones.length) c.sesiones = sesiones;
    if (!disponibles || !POR_RECIBIR.has(c.status)) continue;
    const falta = contar(productos.get(id) || []);
    for (const s of sesiones) if (falta.has(s.product)) falta.set(s.product, falta.get(s.product) - 1);
    const pendientes = [...falta].filter(([, n]) => n > 0);
    // Todo lo de la cita ya está apartado de sus sesiones: no hay nada que cobrar.
    if (!pendientes.length) {
      if (sesiones.length) c.prepago = { cubre: [], todo: true };
      continue;
    }
    if (!paquetesDelPaciente.length) continue;
    const clinicId = idDe(c.clinic);
    if (!empresaDe.has(clinicId)) empresaDe.set(clinicId, await sucursalesDeLaEmpresa(clinicId));
    const sucursales = empresaDe.get(clinicId);
    const cubre = [];
    let todo = true;
    for (const [product, n] of pendientes) {
      const suyos = paquetesDelPaciente.filter((p) =>
        String(p.patient) === idDe(c.patient) && String(p.product) === product &&
        (!sucursales || sucursales.includes(String(p.clinic))));
      const quedan = suyos.reduce((s, p) => s + libresDe(p, clases.get(String(p._id))), 0);
      if (quedan > 0) {
        const total = suyos.reduce((s, p) => s + p.quantity, 0);
        cubre.push({ product, productName: suyos[0].productName, quedan, total });
      }
      if (quedan < n) todo = false;
    }
    if (cubre.length) c.prepago = { cubre, todo };
  }
  return citas;
}

/** Paquetes de un paciente (perfil): usadas (con su cita), apartadas y libres. */
/** Nombres de pacientes por id (para mostrar cesiones). */
async function nombresDePacientes(ids) {
  const unicos = [...new Set(ids.map(idDe).filter(Boolean))];
  if (!unicos.length) return new Map();
  const Patient = require('../models/Patient');
  const filas = await Patient.find({ _id: { $in: unicos } }).select('firstName lastName').lean();
  return new Map(filas.map((x) => [String(x._id), [x.firstName, x.lastName].filter(Boolean).join(' ')]));
}

async function paquetesDelPaciente(patientId, sucursales) {
  const paquetes = await PrepaidService.find({
    patient: patientId,
    ...(sucursales ? { clinic: { $in: sucursales } } : {}),
  }).sort({ createdAt: -1 }).populate('clinic', 'name').lean();
  const clases = await clasificarUsos(paquetes);
  const Appointment = require('../models/Appointment');
  const citaIds = [...new Set([...clases.values()].flatMap((c) => [...c.usadas, ...c.apartadas]).map((u) => u.appointment).filter(Boolean).map(String))];
  const citas = citaIds.length
    ? await Appointment.find({ _id: { $in: citaIds } }).select('clinic').populate('clinic', 'name').lean()
    : [];
  const sedeDe = new Map(citas.map((c) => [String(c._id), c.clinic?.name || '']));
  const nombreDe = await nombresDePacientes(paquetes.flatMap((p) => [p.transferredFrom?.patient, ...(p.transfers || []).map((t) => t.toPatient)]));
  const sales = await require('../models/Sale').find({ _id: { $in: paquetes.map((p) => p.sale) },
    ...(sucursales ? { clinic: { $in: sucursales } } : {}),
  }).select('saleNumber clientName invoice balance paid paymentEvidenceStatus status')
    .populate('invoice', 'estab ptoEmi secuencial estado').lean();
  const receipts = new Map(sales.map((sale) => [idDe(sale._id), require('../services/prepaidReceiptCoverage').receipt(sale)]));
  const fila = (u, extra) => ({
    appointment: u.appointment, date: u.cita.date, startTime: u.cita.startTime || '',
    clinic: sedeDe.get(String(u.appointment)) || '', ...extra,
  });
  return paquetes.map((p) => {
    const c = clases.get(String(p._id));
    return {
      _id: p._id,
      productName: p.productName,
      programName: p.programName,
      saleNumber: p.saleNumber,
      sale: p.sale,
      originReceipt: receipts.get(idDe(p.sale)) || null,
      clinic: p.clinic?.name || '',
      clinicId: p.clinic?._id || p.clinic || null,
      createdAt: p.createdAt,
      status: p.status,
      quantity: p.quantity,
      usadas: c.usadas.length,
      apartadas: c.apartadas.length,
      quedan: p.status === 'activo' ? libresDe(p, c) : 0,
      cedidoPor: p.transferredFrom?.patient ? { nombre: nombreDe.get(idDe(p.transferredFrom.patient)) || 'otro paciente', motivo: p.transferredFrom.reason || '' } : null,
      cesiones: (p.transfers || []).map((t) => ({ quantity: t.quantity, a: nombreDe.get(idDe(t.toPatient)) || 'otro paciente', motivo: t.reason || '', at: t.at })),
      usos: [
        ...c.usadas.map((u, i) => fila(u, { n: i + 1 })),
        ...c.apartadas.map((u) => fila(u, { apartada: true })),
      ],
    };
  });
}

/**
 * CEDER SESIONES A OTRO PACIENTE (nov-2026). Solo las LIBRES (ni usadas ni apartadas en una
 * cita). Al que cede se le restan del paquete (queda anotado a quién y por qué); el que recibe
 * tiene un paquete nuevo de la MISMA venta, que gasta en sus citas como si fuera suyo.
 */
async function cederSesiones({ packageId, fromPatient, toPatient, quantity, reason, userId, sucursales = null, transferKey = null }) {
  const n = Number(quantity);
  const fail = (message, status = 400) => Object.assign(new Error(message), { status });
  if (!Number.isSafeInteger(n) || n < 1) throw fail('Indica una cantidad entera de sesiones.');
  const motivo = String(reason || '').trim();
  if (!motivo) throw fail('Escribe el motivo de la cesión');
  if (String(fromPatient) === String(toPatient)) throw fail('Elige a otro paciente');
  const key = String(transferKey || '').trim().slice(0, 150);
  return require('./accounting').runInTransaction(async (session) => {
    if (!(await require('../models/Patient').exists({ _id: toPatient }).session(session))) throw fail('El paciente que recibe no existe', 404);
    const p = await PrepaidService.findOne({
      _id: packageId, patient: fromPatient, status: 'activo',
      ...(sucursales ? { clinic: { $in: sucursales } } : {}),
    }).session(session).lean();
    if (!p) throw fail('Ese paquete no está a nombre del paciente', 404);
    const sale = await require('../models/Sale').findOne({ _id: p.sale, status: 'completada' }).session(session).lean();
    if (!sale) throw fail('La venta de origen ya no está vigente.', 409);
    const previous = key && (p.transfers || []).find((t) => t.transferKey === key);
    if (previous) {
      if (idDe(previous.toPatient) !== idDe(toPatient) || previous.quantity !== n || previous.reason !== motivo) throw fail('La solicitud de cesión cambió. Vuelve a abrir el formulario.', 409);
      return PrepaidService.findById(previous.toPackage).session(session);
    }
    const libres = libresDe(p, (await clasificarUsos([p], session)).get(String(p._id)));
    if (n > libres) throw fail(`Solo le quedan ${libres} sesión(es) libre(s) de «${p.productName}»`);
    const nuevoId = new (require('mongoose').Types.ObjectId)();
    const now = new Date();
    const hecho = await PrepaidService.updateOne(
      { _id: p._id, rev: p.rev || 0, status: 'activo' },
      { $inc: { quantity: -n, rev: 1 }, $push: { transfers: {
        quantity: n, toPatient, toPackage: nuevoId, reason: motivo, by: userId, at: now, transferKey: key || undefined,
      } } }, { session }
    );
    if (!hecho.modifiedCount) throw fail('El saldo cambió mientras se cedía. Vuelve a intentarlo.', 409);
    const [nuevo] = await PrepaidService.create([{
      _id: nuevoId,
      clinic: p.clinic, patient: toPatient, product: p.product, productName: p.productName,
      program: p.program, programName: p.programName, sale: p.sale, saleNumber: p.saleNumber,
      saleItem: p.saleItem || sale.items.find((it) =>
        idDe(it.product) === idDe(p.program || p.product)
        && (!p.appointment || require('../services/saleAppointmentLinks').appointmentOf(sale, it) === idDe(p.appointment)))?._id || null,
      quantity: n, purchaseQuantity: p.purchaseQuantity || p.quantity + (p.transfers || []).reduce((sum, t) => sum + t.quantity, 0), uses: [], createdBy: userId, applicationPolicy: p.applicationPolicy,
      transferredFrom: { patient: fromPatient, ref: p._id, reason: motivo, by: userId, at: now },
    }], { session });
    await require('./materialesDeSesion').cederReservas({ from: p, to: nuevo, quantity: n, reason: motivo, userId, session });
    await require('../models/AuditLog').create([{
      clinic: p.clinic, user: userId, action: 'UPDATE', entity: 'PrepaidService', entityId: String(p._id),
      description: `Cesión de ${n} sesión(es) de ${p.productName}`,
      before: { patient: p.patient, quantity: p.quantity },
      after: { quantity: p.quantity - n, toPatient, toPackage: nuevoId, reason: motivo, sale: p.sale },
    }], { session });
    return nuevo;
  });
}

module.exports = {
  cederSesiones,
  crearDesdeVenta,
  planDeSesiones,
  usarEnCita,
  anularDeVenta,
  enriquecerCitas,
  paquetesDelPaciente,
  sucursalesDeLaEmpresa,
  productosDeCitas,
  // Para el valor atendido de las métricas (dic-2026, utils/valorAtendido).
  clasificarUsos,
};
