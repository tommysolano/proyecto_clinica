const Sale = require('../models/Sale');
const Product = require('../models/Product');
const ClinicalRecord = require('../models/ClinicalRecord');
const Patient = require('../models/Patient');
const Appointment = require('../models/Appointment');
const User = require('../models/User');
const { DOCTOR_LIKE_ROLES } = require('../constants/roles');
const { invoiceNumbers } = require('../utils/invoiceNumbers');
const { importesDeVenta } = require('../utils/valorAtendido');
const id = (v) => String(v?._id || v || '');
const { recetasDeVenta, recomendadorDeLinea } = require('../utils/recomendadoPor');
const round = (v) => Math.round((Number(v) || 0) * 100) / 100;
const day = (v) => new Date(v).toLocaleDateString('en-CA', { timeZone: 'America/Guayaquil' });
const key = (v) => String(v || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/\s+/g, ' ').trim();

module.exports = async function prescribedProductSales(req, { s, allowed, selected }) {
  const productFilter = req.query.product || '';
  if (productFilter && !require('mongoose').isValidObjectId(productFilter)) throw Object.assign(new Error('Producto inválido'), { status: 400 });
  const [sales, appointments] = await Promise.all([
    Sale.find({ ...s.clinicFilter, status: 'completada', $or: [
      { date: { $gte: s.start, $lte: s.end } }, { date: null, createdAt: { $gte: s.start, $lte: s.end } },
    ] }).select('clinic patient clientName items total paid balance date createdAt invoice receta recetas recommendedBy').populate('clinic', 'name nombreComercial').lean(),
    // Pacientes únicos con atención completada; no contar asignaciones pendientes.
    Appointment.find({ ...s.clinicFilter, date: { $gte: s.start, $lte: s.end },
      status: { $nin: ['cancelada', 'no_asistio'] },
      $or: [{ 'turns.user': { $in: [...selected] } }, { 'serviceAttendants.doctors': { $in: [...selected] } }, { doctor: { $in: [...selected] } }, { attendedByNurse: { $in: [...selected] } }],
    }).select('patient doctor attendedByNurse serviceAttendants status turns.kind turns.user turns.status').lean(),
  ]);
  // «Recomendado por» del cobro (dic-2026): cuando la receta no identifica al doctor
  // —no se eligió al cobrar o el doctor no escribió ese producto—, caja anota en el
  // cobro al doctor que lo recetó. Solo cuenta si quien figura es médico: una
  // recomendación de enfermería o del call center no es una prescripción.
  const recomendadores = [...new Set(sales.flatMap((v) => v.items.map((i) => id(recomendadorDeLinea(v, i)))).filter(Boolean))];
  const [records, products, patients, invoiceLabels, medicos] = await Promise.all([
    ClinicalRecord.find({ $or: [{ patient: { $in: sales.map((v) => v.patient).filter(Boolean) } },
      { 'followUps._id': { $in: sales.flatMap((v) => recetasDeVenta(v).map((r) => r.followUp)).filter(Boolean) } }] })
      .select('patient followUps._id followUps.createdBy followUps.createdByRole followUps.fecha'
        + ' followUps.recetaItems.product followUps.recetaItems.name followUps.recetaItems.isService followUps.recetaItems.isSerum followUps.recetaItems.fromDerivacion').lean(),
    Product.find({ _id: { $in: sales.flatMap((v) => v.items.map((i) => i.product)).filter(Boolean) } }).select('name category').lean(),
    Patient.find({ _id: { $in: sales.map((v) => v.patient).filter(Boolean) } }).select('firstName lastName').lean(),
    invoiceNumbers(sales),
    recomendadores.length ? User.find({ _id: { $in: recomendadores }, 'clinics.role': { $in: DOCTOR_LIKE_ROLES } }).select('_id').lean() : [],
  ]);
  const esMedico = new Set(medicos.map((u) => id(u)));
  const catalog = new Map(products.map((p) => [id(p), p]));
  const patientNames = new Map(patients.map((p) => [id(p), `${p.firstName || ''} ${p.lastName || ''}`.trim()]));
  const recipes = records.flatMap((r) => r.followUps.map((f) => ({ ...f, patient: r.patient })));
  const recipeById = new Map(recipes.map((f) => [id(f), f]));
  const byPatient = new Map();
  for (const f of recipes) {
    const patientId = id(f.patient);
    if (!byPatient.has(patientId)) byPatient.set(patientId, []);
    byPatient.get(patientId).push(f);
  }
  const canReadTherapy = req.user?.isSuperAdmin || ['admin', 'administrador', 'terapeuta'].includes(req.role) || req.user?.alsoTherapist;
  let unattributedUnits = 0;
  let ambiguousUnits = 0;
  let reservedUnits = 0;
  const rows = [];
  for (const sale of sales) {
    const date = sale.date || sale.createdAt;
    const amounts = importesDeVenta(sale);
    // Una venta puede cobrar varias recetas (dic-2026): cada línea va con la suya.
    const fusVenta = recetasDeVenta(sale).map((r) => id(r.followUp)).filter(Boolean);
    for (let index = 0; index < sale.items.length; index++) {
      const item = sale.items[index];
      const productId = id(item.product);
      const quantity = Number(item.quantity) || 0;
      const esServicio = ['servicio', 'programa'].includes(item.category || catalog.get(productId)?.category);
      // TODO lo que el doctor generó es venta suya (dic-2026): productos, sueros y
      // servicios. Una línea es de la receta si la receta la tiene, en cualquier forma
      // (producto, suero o servicio derivado).
      const mismoItem = (i) => (i.product ? id(i.product) === productId : !!key(i.name) && key(i.name) === key(item.productName));
      const delPaciente = (r) => !sale.patient || id(r.patient) === id(sale.patient);
      const enReceta = (r) => !!r && delPaciente(r) && (r.recetaItems || []).some(mismoItem);
      const esSueroDe = (r) => !!r && (r.recetaItems || []).some((i) => i.isSerum && mismoItem(i));
      const reciente = (r) => {
        const age = new Date(`${day(date)}T12:00:00Z`) - new Date(`${day(r.fecha)}T12:00:00Z`);
        return age >= 0 && age <= 60 * 86400000;
      };
      const recomendo = id(recomendadorDeLinea(sale, item));
      let recipe = item.recetaFollowUp
        ? recipeById.get(id(item.recetaFollowUp))
        : fusVenta.map((v) => recipeById.get(v)).find(enReceta) || recipeById.get(fusVenta[0]);
      const esSuero = !esServicio && (esSueroDe(recipe) || (byPatient.get(id(sale.patient)) || []).some((r) => reciente(r) && esSueroDe(r)));
      let source = 'Receta vinculada';
      if (enReceta(recipe)) {
        // El enlace explícito prevalece, aunque otra persona haya recomendado o cobrado.
      } else if (esMedico.has(recomendo)) {
        // Lo que caja anotó en el cobro va antes que adivinar por coincidencia.
        recipe = { createdBy: recomendo, fecha: null, patient: sale.patient, porRecomendacion: true };
        source = 'Recomendado por, anotado en el cobro';
      } else if (!fusVenta.length) {
        const boughtDay = new Date(`${day(date)}T23:59:59.999-05:00`);
        const candidates = (byPatient.get(id(sale.patient)) || []).filter((r) => r.createdBy && new Date(r.fecha) <= boughtDay && reciente(r) && enReceta(r));
        const doctors = new Set(candidates.map((r) => id(r.createdBy)));
        if (doctors.size === 1) {
          recipe = candidates.sort((a, b) => new Date(b.fecha) - new Date(a.fecha))[0];
          source = 'Coincidencia única de paciente, producto y prescriptor (60 días)';
        } else {
          recipe = null;
          if (doctors.size > 1 && !esServicio && !esSuero && (!productFilter || productFilter === productId)) ambiguousUnits += quantity;
        }
      } else recipe = null;
      if (!recipe) {
        // Un servicio o un suero sin doctor no es una «compra sin prescriptor»: muchos no salen de recetas.
        if (!esServicio && !esSuero && (!productFilter || productFilter === productId)) unattributedUnits += quantity;
        continue;
      }
      const doctorId = id(recipe.createdBy);
      if (!selected.has(doctorId)) continue;
      if (recipe.createdByRole === 'terapeuta' && !recipe.porRecomendacion && !canReadTherapy) {
        if (!productFilter || productFilter === productId) reservedUnits += quantity;
        continue;
      }
      rows.push({ id: `${id(sale)}-${index}`, saleId: id(sale), ...invoiceLabels.get(id(sale)),
        productId, product: item.productName || catalog.get(productId)?.name || 'Producto', quantity, total: round(amounts[index]),
        professionalId: doctorId, professional: allowed.get(doctorId)?.name || 'Profesional',
        patientId: id(sale.patient || recipe.patient), patient: patientNames.get(id(sale.patient)) || sale.clientName || 'Paciente',
        clinic: sale.clinic?.nombreComercial || sale.clinic?.name || '', date, recipeDate: recipe.fecha, source, byRecommendation: !!recipe.porRecomendacion,
        kind: esServicio ? 'Servicio' : esSuero ? 'Suero' : 'Producto',
        payment: sale.paid === false || sale.balance > 0.01 ? 'Saldo pendiente' : 'Pagada',
      });
    }
  }
  const options = [...new Map(rows.map((r) => [r.productId, { _id: r.productId, name: r.product }])).values()].sort((a, b) => a.name.localeCompare(b.name));
  const filtered = rows.filter((r) => !productFilter || r.productId === productFilter);
  const attended = new Map();
  for (const appointment of appointments) {
    const kind = s.area === 'enfermeria' ? 'enfermeria' : 'doctor';
    const turns = (appointment.turns || []).filter((t) => t.kind === kind);
    const legacyProfessionals = kind === 'doctor' && appointment.serviceAttendants?.length
      ? appointment.serviceAttendants.filter((a) => a.kind === 'doctor').flatMap((a) => a.doctors || [])
      : [kind === 'doctor' ? appointment.doctor : appointment.attendedByNurse];
    const professionals = turns.length ? turns.filter((t) => t.status === 'completado').map((t) => t.user)
      : ['asistida', 'completada'].includes(appointment.status) ? legacyProfessionals : [];
    for (const professional of professionals) {
      const doctorId = id(professional);
      if (!selected.has(doctorId) || !appointment.patient) continue;
      if (!attended.has(doctorId)) attended.set(doctorId, new Set());
      attended.get(doctorId).add(id(appointment.patient));
    }
  }
  const aggregate = (getId, getName) => {
    const groups = new Map();
    for (const row of filtered) {
      const k = getId(row);
      if (!groups.has(k)) groups.set(k, { id: k, name: getName(row), quantity: 0, total: 0, invoices: new Set(), patients: new Set() });
      const group = groups.get(k);
      group.quantity += row.quantity;
      group.total += row.total;
      group.invoices.add(row.saleId);
      group.patients.add(row.patientId);
    }
    return [...groups.values()].map((v) => ({ ...v, total: round(v.total), invoices: v.invoices.size, patients: v.patients.size }))
      .sort((a, b) => b.quantity - a.quantity || b.total - a.total || a.name.localeCompare(b.name));
  };
  const doctors = new Map(aggregate((r) => r.professionalId, (r) => r.professional).map((r) => [r.id, r]));
  for (const doctorId of attended.keys()) if (!doctors.has(doctorId)) doctors.set(doctorId, {
    id: doctorId, name: allowed.get(doctorId)?.name || 'Profesional', quantity: 0, total: 0, invoices: 0, patients: 0,
  });
  const byDoctor = [...doctors.values()].map((r) => ({ ...r, attendedPatients: attended.get(r.id)?.size || 0,
    attendedBuyers: new Set(filtered.filter((v) => v.professionalId === r.id && attended.get(r.id)?.has(v.patientId)).map((v) => v.patientId)).size,
  })).sort((a, b) => b.quantity - a.quantity || b.total - a.total || a.name.localeCompare(b.name));
  return { rows: filtered, products: options, byDoctor,
    byProduct: aggregate((r) => r.productId, (r) => r.product),
    trend: aggregate((r) => day(r.date), (r) => day(r.date)).sort((a, b) => a.id.localeCompare(b.id)),
    summary: { quantity: filtered.reduce((sum, r) => sum + r.quantity, 0), total: round(filtered.reduce((sum, r) => sum + r.total, 0)),
      sales: new Set(filtered.map((r) => r.saleId)).size, patients: new Set(filtered.map((r) => r.patientId)).size,
      doctors: new Set(filtered.map((r) => r.professionalId)).size, unattributedUnits, ambiguousUnits, reservedUnits,
      recommendedUnits: filtered.filter((r) => r.byRecommendation).reduce((sum, r) => sum + r.quantity, 0) },
  };
};
