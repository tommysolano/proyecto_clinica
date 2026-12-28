const mongoose = require('mongoose');
const Sale = require('../models/Sale');
const Product = require('../models/Product');
const Patient = require('../models/Patient');
const Service = require('../models/AppointmentServiceItem');
const { scope } = require('./professionalMetrics');
const { ensureCompanyCache, roleForCoveredClinic, coversClinic } = require('../utils/companies');
const { NURSE_ROLE } = require('../constants/roles');
const { recomendadorDeLinea, filtroRecomendadoPor } = require('../utils/recomendadoPor');

const id = (v) => String(v?._id || v || '');
const round = (v) => Math.round((Number(v) || 0) * 100) / 100;
const PERSONA = 'name specialty clinics companies worksInAllClinics active';
/** El nombre sin tildes, mayúsculas ni signos; el bio scaner, siempre la misma clave. */
const clave = (name) => {
  const n = String(name || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]/g, '');
  return /^(bioscan{1,2}er(?:computarizado)?|bioescaner(?:computarizado)?|bioresonancia(?:computarizada)?)$/.test(n) ? 'bioscaner' : n;
};
/** ¿El servicio de agenda es el de esta línea? Por producto o por nombre (cada empresa tiene su copia). */
const esElServicio = (servicio, linea) =>
  (!!servicio.product && id(servicio.product) === linea.productId) || clave(servicio.name) === linea.key;

/**
 * SERVICIOS RECOMENDADOS POR ENFERMERÍA: una fila por línea facturada con un enfermero en
 * «Recomendado por», sea el servicio que sea (28-12-2026; antes solo el bio scaner). Los
 * productos no entran. La usa `calcularComisionesDoctores`, que les pone la comisión.
 */
async function lineasRecomendadas({ clinicFilter = {}, start, end, selected = [], services = [] }) {
  await ensureCompanyCache();
  const pedidos = services.length ? await Service.find({ _id: { $in: services } }).select('name product').lean() : [];
  const sales = await Sale.find({ ...clinicFilter, status: 'completada',
    // Quien recomendó la venta o alguna línea (recetas de varios doctores, dic-2026).
    ...(selected.length ? filtroRecomendadoPor(selected) : { $or: [{ recommendedBy: { $ne: null } }, { 'items.recommendedBy': { $ne: null } }] }),
    createdAt: { $gte: start, $lte: end } })
    .select('clinic saleNumber patient clientName createdAt recommendedBy recommendedByNoAplica items balance paid')
    .populate('recommendedBy', PERSONA)
    .populate('items.recommendedBy', PERSONA)
    .populate({ path: 'patient', select: 'firstName lastName', model: Patient }).populate('clinic', 'name nombreComercial')
    .sort({ createdAt: -1, _id: -1 }).lean();
  const productos = [...new Set(sales.flatMap((v) => (v.items || []).map((i) => id(i.product))))].filter((v) => mongoose.isValidObjectId(v));
  const catalogo = new Map((await Product.find({ _id: { $in: productos } }).select('category').lean()).map((p) => [id(p), p.category]));
  // El nombre histórico de la factura permite reconocer un bio scaner cuyo producto se eliminó.
  const esServicio = (i) => ['servicio', 'programa'].includes(i.category || catalogo.get(id(i.product))) || clave(i.productName) === 'bioscaner';

  const lineas = [];
  for (const sale of sales) {
    const clinicId = id(sale.clinic);
    for (const i of sale.items || []) {
      // Cada línea es de quien la recomendó: una venta puede tener varios (dic-2026).
      const user = recomendadorDeLinea(sale, i);
      if (!user?._id || (selected.length && !selected.includes(id(user)))) continue;
      const directRole = user.clinics?.find((c) => id(c.clinic) === clinicId)?.role;
      const role = directRole || (coversClinic(user, clinicId) ? roleForCoveredClinic(user, clinicId) : null);
      if (role !== NURSE_ROLE || i.fromComposition || !esServicio(i)) continue;
      const total = round(Number(i.lineTotal) || Number(i.subtotal) || 0);
      const linea = { nurseId: id(user), user, saleId: id(sale), number: sale.saleNumber, date: sale.createdAt, clinicId,
        clinic: sale.clinic?.nombreComercial || sale.clinic?.name || '',
        patient: sale.patient ? `${sale.patient.firstName || ''} ${sale.patient.lastName || ''}`.trim() : sale.clientName || 'Cliente',
        productId: id(i.product), service: i.productName, key: clave(i.productName),
        quantity: Number(i.quantity || 0), total, sinIva: Math.max(0, round(total - (Number(i.taxAmount) || 0))),
        payment: sale.paid === false || sale.balance > 0.01 ? 'Saldo pendiente' : 'Pagada',
        // Las pone el cálculo de comisiones: null = ese servicio no tiene tarifa.
        commission: null, paid: false };
      if (!services.length || pedidos.some((s) => esElServicio(s, linea))) lineas.push(linea);
    }
  }
  return lineas;
}

/** Lo recomendado por cada enfermero con su comisión, para Comisiones > Enfermería y su PDF. */
async function nursingRecommendations(req) {
  const lista = (v, message) => {
    const ids = String(v || '').split(',').filter(Boolean);
    if (ids.some((x) => !mongoose.isValidObjectId(x))) throw Object.assign(new Error(message), { status: 400 });
  };
  lista(req.query.doctor, 'Enfermero no válido');
  lista(req.query.service, 'Servicio no válido');
  // Valida las fechas y que llegue a la sucursal pedida.
  await scope({ ...req, query: { ...req.query, doctor: undefined,
    area: 'enfermeria', startDate: req.query.start, endDate: req.query.end } });
  const calc = await require('../controllers/commissionController')._calcularComisionesDoctores(req.clinicId, {
    ...req.query, end: req.query.end || req.query.start, clinic: req.query.clinic || 'all', area: 'enfermeria', soloRecomendaciones: true });

  const nurses = [...new Set(calc.recomendadas.map((l) => l.nurseId))].map((nurseId) => {
    const lines = calc.recomendadas.filter((l) => l.nurseId === nurseId);
    return {
      nurseId, name: lines[0].user.name,
      quantity: lines.reduce((sum, l) => sum + l.quantity, 0),
      total: round(lines.reduce((sum, l) => sum + l.total, 0)),
      commission: round(lines.reduce((sum, l) => sum + (l.commission || 0), 0)),
      sales: new Set(lines.map((l) => l.saleId)).size,
      services: calc.serviciosRecomendados(nurseId),
      lines: lines.map(({ user, key, productId, sinIva, clinicId, nurseId: _n, ...l }) => l),
    };
  }).sort((a, b) => b.quantity - a.quantity || a.name.localeCompare(b.name));
  return { nurses, summary: { nurses: nurses.length, sales: new Set(calc.recomendadas.map((l) => l.saleId)).size,
    quantity: nurses.reduce((sum, n) => sum + n.quantity, 0), total: round(nurses.reduce((sum, n) => sum + n.total, 0)),
    commission: round(nurses.reduce((sum, n) => sum + n.commission, 0)) } };
}

module.exports = nursingRecommendations;
Object.assign(module.exports, { lineasRecomendadas, esElServicio });
