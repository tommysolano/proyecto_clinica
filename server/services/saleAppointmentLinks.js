const mongoose = require('mongoose');
const id = (v) => String(v?._id || v || '');
const fail = (message, status = 400) => { throw Object.assign(new Error(message), { status }); };

// Header links are retained for old sales. New lines can override the appointment.
const appointmentQuery = (ids) => ({ $or: [
  { appointment: { $in: ids } }, { 'items.appointment': { $in: ids } },
] });
const appointmentOf = (sale, item) => id(item.appointment || sale.appointment);
const patientOf = (sale, item) => id(item.patient || sale.patient);
const lineAmount = (item) => item.lineTotal != null && item.lineTotal !== 0 ? Number(item.lineTotal)
  : Number(item.unitPrice || 0) * Number(item.quantity || 0) - Number(item.discount || 0);

// Views only: never create extra sales, invoices or accounting entries.
function salesByAppointment(sales, requestedIds) {
  const requested = new Set(requestedIds.map(id));
  const out = [];
  for (const sale of sales) {
    const groups = new Map();
    for (const item of sale.items || []) {
      const key = appointmentOf(sale, item);
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(item);
    }
    if (!(sale.items || []).length && requested.has(id(sale.appointment))) groups.set(id(sale.appointment), []);
    const all = (sale.items || []).reduce((n, item) => n + lineAmount(item), 0);
    let accumulated = 0; let allocated = 0;
    for (const [appointment, items] of groups) {
      const fraction = all ? items.reduce((n, item) => n + lineAmount(item), 0) / all : 1;
      accumulated += fraction;
      const cumulative = Math.round(Number(sale.total ?? all) * accumulated * 100) / 100;
      const total = Math.round((cumulative - allocated) * 100) / 100;
      allocated = cumulative;
      if (!requested.has(appointment)) continue;
      out.push({ ...sale, appointment, items,
        invoiceTotal: sale.total,
        total,
      });
    }
  }
  return out;
}

async function validateLinks(req, items, products, session) {
  for (const item of items) if (!item.appointment) delete item.patient;
  const allocated = await validateSessionAssignments(req, items, products, session);
  const explicit = items.filter((item) => item.appointment);
  if (!explicit.length) return allocated.appointments;
  if (!req.user?.isSuperAdmin && !req.user?.canBill) fail('No tienes habilitada la facturación desde la agenda.', 403);
  const Appointment = require('../models/Appointment');
  const Service = require('../models/AppointmentServiceItem');
  const ids = [...new Set(explicit.map((item) => id(item.appointment)))];
  if (ids.some((key) => !mongoose.isValidObjectId(key))) fail('Selecciona una cita válida.');
  const appointments = await Appointment.find({ _id: { $in: ids } }).session(session).lean();
  const visible = require('../utils/clinicScope').sucursalesVisibles(req);
  const companyClinics = await require('../utils/sesionesPrepagadas').sucursalesDeLaEmpresa(req.clinicId);
  const services = await Service.find({ _id: { $in: appointments.flatMap((a) => [a.serviceItem, ...(a.additionalServices || []).map((s) => s.serviceItem)]).filter(Boolean) } })
    .select('product').session(session).lean();
  const productOf = new Map(services.map((s) => [id(s), id(s.product)]));
  const byId = new Map(appointments.map((a) => [id(a), a]));
  const counts = allocated.counts;
  for (const item of explicit) {
    const a = byId.get(id(item.appointment));
    if (!a || (visible && !visible.some((c) => id(c) === id(a.clinic)))
      || (companyClinics && !companyClinics.includes(id(a.clinic)))) fail('La cita no existe o no pertenece a una sucursal autorizada de esta empresa.', 404);
    if (['cancelada', 'no_asistio', 'no_asistida'].includes(a.status)) fail('No puedes facturar una cita cancelada o marcada como no asistida.');
    const p = products.get(id(item.product));
    if (p?.category !== 'servicio' || p.packageSessions?.length) fail('Asigna a otra cita servicios individuales. Los paquetes se administran desde sus sesiones.');
    const { tipoSinCobroDelServicio } = require('../utils/appointmentValue');
    const matching = [a.serviceItem, ...(a.additionalServices || []).map((s) => s.serviceItem)]
      .filter((s) => productOf.get(id(s)) === id(item.product) && !tipoSinCobroDelServicio(a, s));
    const key = `${id(a)}:${id(item.product)}`;
    const count = (counts.get(key) || 0) + Number(item.quantity);
    if (!matching.length || count > matching.length || !(Number(item.quantity) > 0)) fail('El servicio y la cantidad deben corresponder a la cita seleccionada.');
    counts.set(key, count);
    if (item.patient && id(item.patient) !== id(a.patient)) fail('El paciente del servicio debe ser el de la cita seleccionada.');
    if (item.prepaid || item.recetaFollowUp) fail('Asigna servicios de esta atención; las sesiones futuras y recetas se administran desde su paciente.');
    if (item.treatment && !(await require('../models/Treatment').exists({ _id: item.treatment, patient: a.patient }).session(session))) fail('El tratamiento no corresponde al paciente de esta cita.');
    item.patient = a.patient;
  }
  return new Map([...allocated.appointments, ...byId]);
}

async function validateSessionAssignments(req, items, products, session) {
  const result = { appointments: new Map(), counts: new Map() };
  if (!items.some((it) => it.sessionAssignments?.length)) return result;
  if (!req.user?.isSuperAdmin && !req.user?.canBill) fail('No tienes habilitada la facturación desde la agenda.', 403);
  const visible = require('../utils/clinicScope').sucursalesVisibles(req);
  const company = await require('../utils/sesionesPrepagadas').sucursalesDeLaEmpresa(req.clinicId);
  for (const item of items) {
    if (item.sessionAssignments != null && !Array.isArray(item.sessionAssignments)) fail('Revisa la distribución de sesiones.');
    const allocations = item.sessionAssignments || [];
    if (!allocations.length) continue;
    const product = products.get(id(item.product));
    if (!product?.packageSessions?.length || item.appointment || item.recetaFollowUp) fail('La distribución solo corresponde a sesiones de un paquete.');
    const available = new Map(product.packageSessions.map((p) => [id(p.product), Number(p.quantity) * Number(item.quantity)]));
    for (const assignment of allocations) {
      const quantity = Number(assignment.quantity);
      if (!mongoose.isValidObjectId(assignment.appointment) || !mongoose.isValidObjectId(assignment.product)
        || !Number.isSafeInteger(quantity) || quantity < 1) fail('Selecciona una cita y una cantidad entera de sesiones.');
      const key = id(assignment.product);
      if (!(available.get(key) >= quantity)) fail('Las sesiones asignadas superan las incluidas en la compra.');
      available.set(key, available.get(key) - quantity);
      const a = await require('../models/Appointment').findById(assignment.appointment).session(session).lean();
      if (!a || (visible && !visible.some((c) => id(c) === id(a.clinic))) || (company && !company.includes(id(a.clinic)))) fail('La cita no pertenece a una sucursal autorizada de esta empresa.', 404);
      if (['cancelada', 'no_asistio'].includes(a.status)) fail('No puedes asignar sesiones a una cita cancelada o no asistida.');
      if (assignment.patient && id(assignment.patient) !== id(a.patient)) fail('La sesión debe asignarse al paciente de la cita.');
      const serviceIds = [a.serviceItem, ...(a.additionalServices || []).map((s) => s.serviceItem)].filter(Boolean);
      const services = await require('../models/AppointmentServiceItem').find({ _id: { $in: serviceIds } }).select('product').session(session).lean();
      const productOf = new Map(services.map((s) => [id(s), id(s.product)]));
      const matching = serviceIds.filter((s) => productOf.get(id(s)) === key && !require('../utils/appointmentValue').tipoSinCobroDelServicio(a, s));
      const countKey = `${id(a)}:${key}`;
      const total = (result.counts.get(countKey) || 0) + quantity;
      if (total > matching.length) fail('El servicio y la cantidad de sesiones no corresponden a la cita.');
      result.counts.set(countKey, total);
      assignment.patient = a.patient;
      result.appointments.set(id(a), a);
    }
  }
  return result;
}

// Minimal appointment picker; billing permission and company scope also apply on save.
async function listBillableAppointments(req, res) {
  try {
    if (!req.user?.isSuperAdmin && !req.user?.canBill) fail('No tienes habilitada la facturación desde la agenda.', 403);
    if (!mongoose.isValidObjectId(req.query.patient) || !mongoose.isValidObjectId(req.query.product)) fail('Selecciona un paciente y un servicio.');
    const company = await require('../utils/sesionesPrepagadas').sucursalesDeLaEmpresa(req.clinicId);
    const visible = require('../utils/clinicScope').sucursalesVisibles(req);
    const clinics = company ? company.filter((c) => !visible || visible.some((v) => id(v) === id(c))) : visible;
    const services = await require('../models/AppointmentServiceItem').find({ product: req.query.product }).select('_id').lean();
    const query = { patient: req.query.patient, status: { $nin: ['cancelada', 'no_asistio', 'no_asistida'] },
      ...(clinics ? { clinic: { $in: clinics } } : {}),
      $or: [{ serviceItem: { $in: services.map((s) => s._id) } }, { 'additionalServices.serviceItem': { $in: services.map((s) => s._id) } }],
    };
    const rows = await require('../models/Appointment').find(query)
      .select('patient clinic date startTime status serviceItem serviceName additionalServices isCanje isCortesia noChargeServices')
      .populate('clinic', 'name').sort({ date: -1, startTime: -1 }).limit(100).lean();
    const charged = await require('./appointmentCharges').attachAppointmentCharges(req, rows);
    res.json(charged.map((a) => ({ _id: a._id, patient: a.patient, date: a.date, startTime: a.startTime,
      clinic: a.clinic?.name || '', status: a.status, serviceName: a.serviceName, hasCharges: !!a.cobro,
    })));
  } catch (e) { res.status(e.status || 500).json({ message: e.status ? e.message : 'No se pudieron consultar las citas.' }); }
}

module.exports = { id, appointmentQuery, appointmentOf, patientOf, salesByAppointment, validateLinks, listBillableAppointments };
