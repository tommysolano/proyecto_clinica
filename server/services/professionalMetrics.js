const mongoose = require('mongoose');
const User = require('../models/User');
const Sale = require('../models/Sale');
const Appointment = require('../models/Appointment');
const ClinicalRecord = require('../models/ClinicalRecord');
const Clinic = require('../models/Clinic');
const CommissionPosting = require('../models/CommissionPosting');
const { DOCTOR_LIKE_ROLES, NURSE_ROLE } = require('../constants/roles');
const { sucursalesVisibles, alcanzaSucursal } = require('../utils/clinicScope');
const { ensureCompanyCache } = require('../utils/companies');

const id = (v) => String(v?._id || v || '');
const { filtroRecetas, recetasDeVenta, filtroRecomendadoPor, recomendadorDeLinea } = require('../utils/recomendadoPor');
const round = (v) => Math.round((Number(v) || 0) * 100) / 100;
const error = (status, message) => Object.assign(new Error(message), { status });
const name = (p) => p ? `${p.firstName || ''} ${p.lastName || ''}`.trim() : '';
const day = (date) => new Date(date).toLocaleDateString('en-CA', { timeZone: 'America/Guayaquil' });

async function scope(req, dates = true) {
  await ensureCompanyCache();
  let clinics = sucursalesVisibles(req);
  if (req.query.clinic && req.query.clinic !== 'all') {
    if (!mongoose.isValidObjectId(req.query.clinic)) throw error(400, 'Sucursal inválida');
    if (!alcanzaSucursal(req, req.query.clinic)) throw error(403, 'No tienes acceso a esa sucursal');
    clinics = [new mongoose.Types.ObjectId(req.query.clinic)];
  }
  const area = req.query.area === 'enfermeria' ? 'enfermeria' : 'doctor';
  const professional = req.query.doctor || null;
  if (professional && !mongoose.isValidObjectId(professional)) throw error(400, 'Profesional inválido');
  const out = { clinics, clinicFilter: clinics === null ? {} : { clinic: { $in: clinics } }, area, professional };
  if (!dates) return out;
  const parse = (s, end) => {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(s || '')) throw error(400, 'Elige fechas válidas');
    const d = new Date(`${s}T${end ? '23:59:59.999' : '00:00:00.000'}-05:00`);
    if (Number.isNaN(d.getTime()) || day(d) !== s) throw error(400, 'Fecha inválida');
    return d;
  };
  out.start = parse(req.query.startDate, false);
  out.end = parse(req.query.endDate || req.query.startDate, true);
  if (out.start > out.end || out.end - out.start > 371 * 86400000) throw error(400, 'Elige un rango de hasta un año, con inicio anterior al fin');
  return out;
}

async function professionalsForScope(s) {
  const roles = s.area === 'enfermeria' ? [NURSE_ROLE] : DOCTOR_LIKE_ROLES;
  const match = s.clinics === null
    ? { 'clinics.role': { $in: roles } }
    : { $or: [
      { clinics: { $elemMatch: { clinic: { $in: s.clinics }, role: { $in: roles } } } },
      // User.enSucursal también contempla a quienes trabajan en todas las sedes.
      ...s.clinics.flatMap((c) => User.enSucursal(c, roles).$or || []),
    ] };
  return User.find(match).select('name specialty active clinics').sort({ name: 1 }).lean();
}

async function options(req) {
  const s = await scope(req, false);
  return (await professionalsForScope(s)).map((u) => ({ _id: u._id, name: u.name, specialty: u.specialty, active: u.active,
    roleInClinic: u.clinics.find((c) => (s.clinics === null || s.clinics.some((v) => id(v) === id(c.clinic))) && (s.area === 'enfermeria' ? c.role === NURSE_ROLE : DOCTOR_LIKE_ROLES.includes(c.role)))?.role,
  }));
}

async function clinics(req) {
  const s = await scope(req, false);
  return Clinic.find(s.clinics === null ? {} : { _id: { $in: s.clinics } }).select('name nombreComercial').sort({ name: 1 }).lean();
}

function payment(sale) {
  return sale.paid === false || Number(sale.balance) > 0.01 ? 'Saldo pendiente' : 'Pagada';
}

// Solo comparar productos identificados: las líneas libres no permiten asegurar compra completa.
function coverage(items, sales) {
  if (!items.length || items.some((i) => !i.product)) return 'Sin detalle comparable';
  const bought = new Map();
  for (const s of sales) for (const i of s.items || []) bought.set(id(i.product), (bought.get(id(i.product)) || 0) + Number(i.quantity || 0));
  const wanted = new Map();
  for (const i of items) wanted.set(id(i.product), (wanted.get(id(i.product)) || 0) + Number(i.quantity || 1));
  return [...wanted].every(([p, qty]) => (bought.get(p) || 0) >= qty) ? 'Completa' : 'Parcial / modificada';
}

async function activity(req, { all = false } = {}) {
  const s = await scope(req);
  const users = await professionalsForScope(s);
  const allowed = new Map(users.map((u) => [id(u), u]));
  if (s.professional && !allowed.has(id(s.professional))) throw error(403, 'El profesional no pertenece al alcance del reporte');
  const ids = (s.professional ? [s.professional] : [...allowed.keys()]).map((v) => new mongoose.Types.ObjectId(v));
  const selected = new Set(ids.map(String));
  // La página (dic-2026) solo muestra el ranking por profesional: no calcula recetas,
  // recomendaciones ni comisiones, que siguen saliendo en el Excel.
  const ligero = req.query.vista === 'ranking';
  // Cada lectura es un viaje a la base: las que no dependen entre sí van juntas.
  const [productSales, serumApplications, performedServices, clinicDocs, rawRecipes] = await Promise.all([
    require('./prescribedProductSales')(req, { s, allowed, selected }),
    require('./prescribedSerumApplications')(req, { s, allowed, selected }),
    require('./professionalPerformedServices')({ s, allowed, selected }),
    Clinic.find(s.clinics === null ? {} : { _id: { $in: s.clinics } }).select('name nombreComercial').lean(),
    // No se usa ClinicalRecord.clinic: solo indica dónde se abrió la historia, que es global.
    ligero ? [] : ClinicalRecord.aggregate([
      { $match: { followUps: { $elemMatch: { createdBy: { $in: ids }, fecha: { $gte: s.start, $lte: s.end } } } } },
      // Solo lo que se usa: la historia completa pesa decenas de KB por paciente.
      { $project: { patient: 1, 'followUps._id': 1, 'followUps.fecha': 1, 'followUps.createdBy': 1, 'followUps.createdByRole': 1, 'followUps.receta': 1,
        'followUps.recetaItems.name': 1, 'followUps.recetaItems.quantity': 1, 'followUps.recetaItems.product': 1, 'followUps.recetaItems.isService': 1, 'followUps.recetaItems.fromDerivacion': 1 } },
      { $unwind: '$followUps' },
      { $match: { 'followUps.createdBy': { $in: ids }, 'followUps.fecha': { $gte: s.start, $lte: s.end } } },
    ]),
  ]);
  const serumDoctors = new Map(serumApplications.byDoctor.map((r) => [r.id, r]));
  for (const r of serumApplications.byDoctor) if (!productSales.byDoctor.some((d) => d.id === r.id)) {
    productSales.byDoctor.push({ id: r.id, name: r.name, quantity: 0, total: 0, invoices: 0, patients: 0, attendedPatients: 0, attendedBuyers: 0 });
  }
  productSales.byDoctor = productSales.byDoctor.map((r) => ({ ...r, serumApplications: serumDoctors.get(r.id)?.count || 0, serumPatients: serumDoctors.get(r.id)?.patients || 0 }));
  const serviceDoctors = new Map(performedServices.byDoctor.map((r) => [r.id, r]));
  for (const r of performedServices.byDoctor) if (!productSales.byDoctor.some((d) => d.id === r.id)) {
    productSales.byDoctor.push({ id: r.id, name: r.name, quantity: 0, total: 0, invoices: 0, patients: 0, attendedPatients: 0, attendedBuyers: 0, serumApplications: 0, serumPatients: 0 });
  }
  productSales.byDoctor = productSales.byDoctor.map((r) => ({ ...r, performedServices: serviceDoctors.get(r.id)?.count || 0 }));
  productSales.products = [...new Map([...productSales.products, ...serumApplications.rows.filter((r) => r.productId).map((r) => ({ _id: r.productId, name: r.product }))].map((r) => [id(r._id), r])).values()].sort((a, b) => a.name.localeCompare(b.name));
  const clinicNames = new Map(clinicDocs.map((c) => [id(c), c.nombreComercial || c.name]));

  // Ranking (dic-2026): todos los profesionales activos del alcance, aunque no tengan
  // movimiento, y por cada uno lo que vendió, los sueros aplicados y los servicios
  // realizados, ítem por ítem (cantidades, sin importes).
  for (const quien of selected) {
    const u = allowed.get(quien);
    if (!u || u.active === false || productSales.byDoctor.some((d) => d.id === quien)) continue;
    productSales.byDoctor.push({ id: quien, name: u.name, quantity: 0, total: 0, invoices: 0, patients: 0, attendedPatients: 0, attendedBuyers: 0, serumApplications: 0, serumPatients: 0, performedServices: 0 });
  }
  const contar = (filas, clave, nombre, cantidad, extra = () => ({})) => {
    const porDoctor = new Map();
    for (const r of filas) {
      if (!porDoctor.has(r.professionalId)) porDoctor.set(r.professionalId, new Map());
      const m = porDoctor.get(r.professionalId);
      const k = clave(r);
      if (!m.has(k)) m.set(k, { name: nombre(r), quantity: 0, ...extra(r) });
      m.get(k).quantity += cantidad(r);
    }
    return (doctorId) => [...(porDoctor.get(doctorId)?.values() || [])].sort((a, b) => b.quantity - a.quantity || a.name.localeCompare(b.name));
  };
  const vendidos = contar(productSales.rows, (r) => `${r.productId || r.product}|${r.kind}`, (r) => r.product, (r) => r.quantity, (r) => ({ kind: r.kind }));
  const sueros = contar(serumApplications.rows, (r) => r.productId || r.product, (r) => r.product, (r) => r.quantity || 1);
  const servicios = contar(performedServices.rows, (r) => r.service, (r) => r.service, () => 1);
  productSales.byDoctor = productSales.byDoctor
    .map((r) => ({ ...r, items: vendidos(r.id), serumsDetail: sueros(r.id), servicesDetail: servicios(r.id) }))
    .sort((a, b) => b.total - a.total || b.quantity - a.quantity || a.name.localeCompare(b.name));
  if (ligero) {
    return {
      productSales: { ...productSales, rows: undefined,
        serums: { count: serumApplications.count, patients: serumApplications.patients, unscoped: serumApplications.unscoped },
        services: { count: performedServices.count, patients: performedServices.patients } },
      canSeeCommissions: !!req.user?.isSuperAdmin || ['admin', 'administrador', 'contabilidad'].includes(req.role),
    };
  }

  const recipesWithProducts = rawRecipes.filter((r) => (r.followUps.recetaItems || []).some((i) => !i.isService && !i.fromDerivacion && i.name?.trim()) || r.followUps.receta?.trim());
  const followUpIds = recipesWithProducts.map((r) => r.followUps._id);
  const patients = [...new Set(recipesWithProducts.map((r) => id(r.patient)))];
  const [recipeSales, appts, sales, patientDocs] = await Promise.all([
    Sale.find({ status: { $ne: 'anulada' }, ...filtroRecetas(followUpIds) })
      .select('clinic receta recetas invoice patient items total balance paid createdAt cashier createdBy').populate('cashier createdBy', 'name').lean(),
    Appointment.find({ patient: { $in: patients }, $or: [
      { 'turns.followUp': { $in: followUpIds } },
      { date: { $gte: s.start, $lte: s.end } },
    ] }).select('clinic patient date doctor turns.user turns.followUp').lean(),
    // El que recomendó la venta o, con recetas de varios doctores (dic-2026), alguna línea.
    Sale.find({ ...s.clinicFilter, status: { $ne: 'anulada' }, ...filtroRecomendadoPor(ids), createdAt: { $gte: s.start, $lte: s.end } })
      .select('clinic invoice patient clientName items total balance paid createdAt cashier createdBy recommendedBy recommendedByNoAplica receta recetas').populate('patient', 'firstName lastName').populate('cashier createdBy', 'name').lean(),
    require('../models/Patient').find({ _id: { $in: patients } }).select('firstName lastName').lean(),
  ]);
  const invoiceLabels = await require('../utils/invoiceNumbers').invoiceNumbers([...recipeSales, ...sales]);
  const number = (v) => invoiceLabels.get(id(v))?.invoiceNumber || 'Sin factura emitida';
  const patientNames = new Map(patientDocs.map((p) => [id(p), name(p)]));
  const salesByRecipe = new Map();
  for (const sale of recipeSales) {
    for (const r of recetasDeVenta(sale)) {
      const key = id(r.followUp);
      if (!salesByRecipe.has(key)) salesByRecipe.set(key, []);
      // Con varias recetas en la venta, a ESTA receta solo le tocan sus líneas (y las sueltas).
      const varias = recetasDeVenta(sale).length > 1;
      salesByRecipe.get(key).push(varias ? { ...sale, items: sale.items.filter((i) => !i.recetaFollowUp || id(i.recetaFollowUp) === key) } : sale);
    }
  }
  let unscopedRecipes = 0;
  const visibleClinic = (clinicId) => s.clinics === null || s.clinics.some((c) => id(c) === id(clinicId));
  const recipes = [];
  for (const r of recipesWithProducts) {
    const fu = r.followUps;
    const linked = salesByRecipe.get(id(fu._id)) || [];
    const exact = appts.filter((a) => (a.turns || []).some((t) => id(t.followUp) === id(fu._id)));
    const fallback = exact.length ? [] : appts.filter((a) => id(a.patient) === id(r.patient) && day(a.date) === day(fu.fecha)
      && (id(a.doctor) === id(fu.createdBy) || (a.turns || []).some((t) => id(t.user) === id(fu.createdBy))));
    // El respaldo solo atribuye sucursal cuando la coincidencia es inequívoca.
    const origins = exact.length ? exact : new Set(fallback.map((a) => id(a.clinic))).size === 1 ? fallback : [];
    const clinicIds = [...new Set([...origins.map((a) => id(a.clinic)), ...linked.map((v) => id(v.clinic))])];
    if (s.clinics !== null && !clinicIds.length) { unscopedRecipes += 1; continue; }
    if (!clinicIds.some(visibleClinic) && s.clinics !== null) continue;
    const items = (fu.recetaItems || []).filter((i) => !i.isService && !i.fromDerivacion && i.name?.trim());
    // Misma reserva que hideTherapyNotes: el reporte no es la puerta de dispensación.
    const redacted = fu.createdByRole === 'terapeuta' && !(req.user?.isSuperAdmin || ['admin', 'administrador'].includes(req.role) || req.role === 'terapeuta' || req.user?.alsoTherapist);
    recipes.push({
      id: id(fu._id), patientId: id(r.patient), patient: patientNames.get(id(r.patient)) || 'Paciente',
      professionalId: id(fu.createdBy), professional: allowed.get(id(fu.createdBy))?.name || 'Profesional',
      date: fu.fecha, clinics: clinicIds.filter(visibleClinic).map((c) => clinicNames.get(c) || 'Sucursal'),
      scopeSource: exact.length ? 'Cita vinculada' : origins.length ? 'Coincidencia de fecha y profesional' : linked.length ? 'Venta vinculada' : 'Sin sucursal identificada',
      items: redacted ? [] : items.map((i) => ({ name: i.name, quantity: i.quantity || 1 })), legacyText: redacted ? '' : fu.receta || '', redacted,
      status: linked.length ? linked.some((v) => payment(v) !== 'Pagada') ? 'Con saldo pendiente' : 'Pagada' : 'Sin venta vinculada',
      coverage: linked.length ? coverage(items, linked) : 'Sin compra vinculada',
      hasSale: linked.length > 0,
      hiddenSales: linked.filter((v) => !visibleClinic(v.clinic)).length,
      sales: linked.filter((v) => visibleClinic(v.clinic)).map((v) => ({ id: id(v), number: number(v), date: v.createdAt, total: v.total, balance: v.balance || 0, payment: payment(v), cashier: v.cashier?.name || v.createdBy?.name || '' })),
    });
  }

  const canSeeCommissions = !!req.user?.isSuperAdmin || ['admin', 'administrador', 'contabilidad'].includes(req.role);
  const commissions = [];
  if (canSeeCommissions && sales.length) {
    const { computeRecommendationCommissions } = require('../controllers/commissionController');
    const porSede = await Promise.all([...new Set(sales.map((v) => id(v.clinic)))].map(async (clinicId) => {
      const [{ detail }, postings] = await Promise.all([
        computeRecommendationCommissions(clinicId, s.start, s.end),
        CommissionPosting.find({ clinic: clinicId, status: 'CONTABILIZADO', start: { $lte: s.end }, end: { $gte: s.start } }).select('start end byUser.userId').lean(),
      ]);
      return { clinicId, detail, postings };
    }));
    for (const { clinicId, detail, postings } of porSede) {
      for (const d of detail.filter((d) => d.source === 'recomendación' && selected.has(d.userId))) {
        commissions.push({ ...d, invoiceNumber: number(d.saleId), clinic: clinicNames.get(clinicId) || 'Sucursal',
          posting: postings.some((p) => new Date(d.date) >= p.start && new Date(d.date) <= p.end && p.byUser.some((u) => id(u.userId) === d.userId)) ? 'Período contabilizado' : 'Sin contabilizar',
        });
      }
    }
  }
  // Una fila por venta y profesional: con recetas de varios doctores (dic-2026) cada uno ve
  // solo las líneas que recomendó, y su total es el de esas líneas.
  const recommendations = sales.flatMap((v) => {
    const porQuien = new Map();
    for (const i of v.items || []) {
      const quien = id(recomendadorDeLinea(v, i));
      if (!quien || !selected.has(quien)) continue;
      if (!porQuien.has(quien)) porQuien.set(quien, []);
      porQuien.get(quien).push(i);
    }
    const varios = new Set((v.items || []).map((i) => id(recomendadorDeLinea(v, i)))).size > 1;
    return [...porQuien].map(([quien, lineas]) => {
      const propias = commissions.filter((d) => d.saleId === id(v) && d.userId === quien);
      return {
        id: varios ? `${id(v)}-${quien}` : id(v), saleId: id(v), number: number(v), date: v.createdAt, patientId: id(v.patient), patient: name(v.patient) || v.clientName || 'Cliente',
        professionalId: quien, professional: allowed.get(quien)?.name || 'Profesional',
        clinic: clinicNames.get(id(v.clinic)) || 'Sucursal', cashier: v.cashier?.name || v.createdBy?.name || '',
        items: lineas.map((i) => ({ name: i.productName, quantity: i.quantity, total: i.lineTotal ?? i.subtotal ?? 0 })),
        total: varios ? round(lineas.reduce((sum, i) => sum + Number(i.lineTotal ?? i.subtotal ?? 0), 0)) : v.total,
        balance: v.balance || 0, payment: payment(v),
        commission: canSeeCommissions ? round(propias.reduce((sum, d) => sum + d.amount, 0)) : null,
        hasRule: canSeeCommissions ? propias.length > 0 : null,
      };
    });
  });
  const page = Math.max(1, Number.parseInt(req.query.page, 10) || 1);
  const limit = 50;
  const paginate = (rows, dateKey = 'date', sort = 'date-desc') => {
    const [field, direction] = ['date-desc', 'date-asc', 'quantity-desc', 'quantity-asc', 'total-desc', 'total-asc'].includes(sort) ? sort.split('-') : ['date', 'desc'];
    rows.sort((a, b) => (direction === 'asc' ? 1 : -1) * (field === 'date' ? new Date(a[dateKey]) - new Date(b[dateKey]) : a[field] - b[field]) || id(a.id).localeCompare(id(b.id)));
    const pages = Math.max(1, Math.ceil(rows.length / limit));
    const actualPage = Math.min(page, pages);
    return { items: all ? rows : rows.slice((actualPage - 1) * limit, actualPage * limit), total: rows.length, page: actualPage, pages };
  };
  return {
    productSales: { ...productSales, rows: undefined, ...paginate(productSales.rows, 'date', req.query.productSort),
      serums: { ...paginate(serumApplications.rows), count: serumApplications.count, patients: serumApplications.patients, unscoped: serumApplications.unscoped, trend: serumApplications.trend },
      services: { ...paginate(performedServices.rows), count: performedServices.count, patients: performedServices.patients, trend: performedServices.trend } },
    summary: { recipes: recipes.length, soldRecipes: recipes.filter((r) => r.hasSale).length, paidRecipes: recipes.filter((r) => r.status === 'Pagada').length,
      pendingRecipes: recipes.filter((r) => !r.hasSale).length, recommendations: recommendations.length,
      recommendedSales: round(recommendations.reduce((sum, v) => sum + Number(v.total || 0), 0)),
      recommendationCommission: canSeeCommissions ? round(commissions.reduce((sum, d) => sum + d.amount, 0)) : null },
    recipes: paginate(recipes), recommendations: paginate(recommendations), commissions: paginate(commissions), canSeeCommissions, unscopedRecipes,
  };
}

module.exports = { scope, options, clinics, activity, coverage };
