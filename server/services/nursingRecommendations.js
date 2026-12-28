const mongoose = require('mongoose');
const Sale = require('../models/Sale');
const Product = require('../models/Product');
const Service = require('../models/AppointmentServiceItem');
const Patient = require('../models/Patient');
const { scope } = require('./professionalMetrics');
const { roleForCoveredClinic, coversClinic } = require('../utils/companies');
const { NURSE_ROLE } = require('../constants/roles');
const { recomendadorDeLinea, filtroRecomendadoPor } = require('../utils/recomendadoPor');

const id = (v) => String(v?._id || v || '');
const round = (v) => Math.round((Number(v) || 0) * 100) / 100;
/** El nombre sin tildes, mayúsculas ni signos; el bio scaner, siempre la misma clave. */
const clave = (name) => {
  const n = String(name || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]/g, '');
  return /^(bioscan{1,2}er(?:computarizado)?|bioescaner(?:computarizado)?|bioresonancia(?:computarizada)?)$/.test(n) ? 'bioscaner' : n;
};

/**
 * SERVICIOS RECOMENDADOS POR ENFERMERÍA (Comisiones > Enfermería): cada línea facturada con un
 * enfermero en «Recomendado por», sea el servicio que sea (28-12-2026; antes solo el bio
 * scaner). Los productos no entran. Es información: no suma a la comisión ganada.
 *
 * `rango` = { start, end } 'YYYY-MM-DD' sin el tope de un año (el PDF de comisiones no lo tiene).
 */
module.exports = async function nursingRecommendations(req, rango = null) {
  const lista = (v, message) => {
    const ids = String(v || '').split(',').filter(Boolean);
    if (ids.some((x) => !mongoose.isValidObjectId(x))) throw Object.assign(new Error(message), { status: 400 });
    return ids;
  };
  const selected = lista(req.query.doctor, 'Enfermero no válido');
  const services = lista(req.query.service, 'Servicio no válido');
  const s = await scope({ ...req, query: { ...req.query, doctor: undefined,
    area: 'enfermeria', startDate: req.query.start, endDate: req.query.end } }, !rango);
  if (rango) {
    s.start = new Date(`${rango.start}T00:00:00.000-05:00`);
    s.end = new Date(`${rango.end}T23:59:59.999-05:00`);
  }
  // «Todas las sucursales» son las de todas las empresas, como el resto de Comisiones.
  if (req.user?.isSuperAdmin && (!req.query.clinic || req.query.clinic === 'all')) s.clinicFilter = {};

  const pedidos = services.length ? await Service.find({ _id: { $in: services } }).select('name product').lean() : [];
  const nombresPedidos = new Set(pedidos.map((v) => clave(v.name)));
  const productosPedidos = new Set(pedidos.map((v) => id(v.product)).filter(Boolean));

  const sales = await Sale.find({ ...s.clinicFilter, status: 'completada',
    // Quien recomendó la venta o alguna línea (recetas de varios doctores, dic-2026).
    ...(selected.length ? filtroRecomendadoPor(selected) : { $or: [{ recommendedBy: { $ne: null } }, { 'items.recommendedBy': { $ne: null } }] }),
    createdAt: { $gte: s.start, $lte: s.end } })
    .select('clinic saleNumber patient clientName createdAt recommendedBy recommendedByNoAplica items balance paid')
    .populate('recommendedBy', 'name clinics companies worksInAllClinics')
    .populate('items.recommendedBy', 'name clinics companies worksInAllClinics')
    .populate({ path: 'patient', select: 'firstName lastName', model: Patient }).populate('clinic', 'name nombreComercial')
    .sort({ createdAt: -1, _id: -1 }).lean();
  const productos = [...new Set(sales.flatMap((v) => (v.items || []).map((i) => id(i.product))))].filter((v) => mongoose.isValidObjectId(v));
  const catalogo = new Map((await Product.find({ _id: { $in: productos } }).select('category').lean()).map((p) => [id(p), p.category]));
  // El nombre histórico de la factura permite reconocer un bio scaner cuyo producto se eliminó.
  const esServicio = (i) => ['servicio', 'programa'].includes(i.category || catalogo.get(id(i.product))) || clave(i.productName) === 'bioscaner';

  const nurses = new Map();
  for (const sale of sales) {
    const clinicId = id(sale.clinic);
    for (const i of sale.items || []) {
      // Cada línea es de quien la recomendó: una venta puede tener varios (dic-2026).
      const user = recomendadorDeLinea(sale, i);
      if (!user?._id || (selected.length && !selected.includes(id(user)))) continue;
      const directRole = user.clinics?.find((c) => id(c.clinic) === clinicId)?.role;
      const role = directRole || (coversClinic(user, clinicId) ? roleForCoveredClinic(user, clinicId) : null);
      if (role !== NURSE_ROLE || i.fromComposition || !esServicio(i)) continue;
      const key = clave(i.productName);
      if (services.length && !nombresPedidos.has(key) && !productosPedidos.has(id(i.product))) continue;

      const nurseId = id(user);
      if (!nurses.has(nurseId)) nurses.set(nurseId, { nurseId, name: user.name, quantity: 0, total: 0, services: new Map(), saleIds: new Set(), lines: [] });
      const nurse = nurses.get(nurseId);
      const quantity = Number(i.quantity || 0);
      const total = round(Number(i.lineTotal) || Number(i.subtotal) || 0);
      const service = nurse.services.get(key) || { name: i.productName, quantity: 0, total: 0 };
      service.quantity += quantity;
      service.total = round(service.total + total);
      nurse.services.set(key, service);
      nurse.quantity += quantity;
      nurse.total = round(nurse.total + total);
      nurse.saleIds.add(id(sale));
      nurse.lines.push({ saleId: id(sale), number: sale.saleNumber, date: sale.createdAt, clinic: sale.clinic?.nombreComercial || sale.clinic?.name || '',
        patient: sale.patient ? `${sale.patient.firstName || ''} ${sale.patient.lastName || ''}`.trim() : sale.clientName || 'Cliente',
        service: i.productName, quantity, total,
        payment: sale.paid === false || sale.balance > 0.01 ? 'Saldo pendiente' : 'Pagada',
      });
    }
  }
  const rows = [...nurses.values()].map(({ saleIds, services: porServicio, ...n }) => ({ ...n, sales: saleIds.size,
    services: [...porServicio.values()].sort((a, b) => b.quantity - a.quantity || a.name.localeCompare(b.name)) }))
    .sort((a, b) => b.quantity - a.quantity || a.name.localeCompare(b.name));
  return { nurses: rows, summary: { nurses: rows.length, sales: new Set(rows.flatMap((n) => n.lines.map((l) => l.saleId))).size,
    quantity: rows.reduce((sum, n) => sum + n.quantity, 0), total: round(rows.reduce((sum, n) => sum + n.total, 0)) } };
};
