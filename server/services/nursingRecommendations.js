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
const isBioscanner = (name) => /^(bioscan{1,2}er(?:computarizado)?|bioescaner(?:computarizado)?|bioresonancia(?:computarizada)?)$/.test(
  String(name || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]/g, ''));

module.exports = async function nursingRecommendations(req) {
  const selected = String(req.query.doctor || '').split(',').filter(Boolean);
  if (selected.some((v) => !require('mongoose').isValidObjectId(v))) {
    throw Object.assign(new Error('Enfermero no válido'), { status: 400 });
  }
  const s = await scope({ ...req, query: { ...req.query, doctor: undefined,
    area: 'enfermeria', startDate: req.query.start, endDate: req.query.end } });
  const services = String(req.query.service || '').split(',').filter(Boolean);
  if (services.some((v) => !require('mongoose').isValidObjectId(v))) {
    throw Object.assign(new Error('Servicio no válido'), { status: 400 });
  }
  const matchingFilter = !services.length || (await Service.find({ _id: { $in: services } }).select('name').lean()).some((v) => isBioscanner(v.name));
  const products = await Product.find({ name: /bio/i }).select('_id name').lean();
  const productIds = new Set(products.filter((p) => isBioscanner(p.name)).map(id));
  const sales = matchingFilter ? await Sale.find({ ...s.clinicFilter, status: 'completada',
    // Quien recomendó la venta o alguna línea (recetas de varios doctores, dic-2026).
    ...(selected.length ? filtroRecomendadoPor(selected) : { $or: [{ recommendedBy: { $ne: null } }, { 'items.recommendedBy': { $ne: null } }] }),
    createdAt: { $gte: s.start, $lte: s.end } })
    .select('clinic saleNumber patient clientName createdAt recommendedBy recommendedByNoAplica items balance paid')
    .populate('recommendedBy', 'name clinics companies worksInAllClinics')
    .populate('items.recommendedBy', 'name clinics companies worksInAllClinics')
    .populate({ path: 'patient', select: 'firstName lastName', model: Patient }).populate('clinic', 'name nombreComercial')
    .sort({ createdAt: -1, _id: -1 }).lean() : [];
  const nurses = new Map();
  for (const sale of sales) {
    const clinicId = id(sale.clinic);
    // Cada línea es de quien la recomendó: una venta puede tener varios (dic-2026).
    const porQuien = new Map();
    for (const i of sale.items || []) {
      const quien = recomendadorDeLinea(sale, i);
      if (!quien?._id || (selected.length && !selected.includes(id(quien)))) continue;
      if (!porQuien.has(id(quien))) porQuien.set(id(quien), { user: quien, items: [] });
      porQuien.get(id(quien)).items.push(i);
    }
    for (const { user, items: lineas } of porQuien.values()) {
      const directRole = user.clinics?.find((c) => id(c.clinic) === clinicId)?.role;
      const role = directRole || (coversClinic(user, clinicId) ? roleForCoveredClinic(user, clinicId) : null);
      if (role !== NURSE_ROLE) continue;
      // El nombre histórico de la factura permite reconocer un servicio eliminado.
      // No se cuentan programas que solo mencionan bioresonancia entre sus componentes.
      const items = lineas.filter((i) => !i.fromComposition && (productIds.has(id(i.product)) || isBioscanner(i.productName)));
      if (!items.length) continue;
      const nurseId = id(user);
      if (!nurses.has(nurseId)) nurses.set(nurseId, { nurseId, name: user.name, quantity: 0, total: 0, sales: [] });
      const nurse = nurses.get(nurseId);
      const quantity = items.reduce((sum, i) => sum + Number(i.quantity || 0), 0);
      const total = round(items.reduce((sum, i) => sum + (Number(i.lineTotal) || Number(i.subtotal) || 0), 0));
      nurse.quantity += quantity;
      nurse.total = round(nurse.total + total);
      nurse.sales.push({ id: id(sale), number: sale.saleNumber, date: sale.createdAt, clinic: sale.clinic?.nombreComercial || sale.clinic?.name || '',
        patient: sale.patient ? `${sale.patient.firstName || ''} ${sale.patient.lastName || ''}`.trim() : sale.clientName || 'Cliente',
        quantity, total, payment: sale.paid === false || sale.balance > 0.01 ? 'Saldo pendiente' : 'Pagada',
        services: [...new Set(items.map((i) => i.productName))].join(', '),
      });
    }
  }
  const rows = [...nurses.values()].sort((a, b) => b.quantity - a.quantity || a.name.localeCompare(b.name));
  return { nurses: rows, summary: { nurses: rows.length, sales: rows.reduce((sum, n) => sum + n.sales.length, 0),
    quantity: rows.reduce((sum, n) => sum + n.quantity, 0), total: round(rows.reduce((sum, n) => sum + n.total, 0)) } };
};
