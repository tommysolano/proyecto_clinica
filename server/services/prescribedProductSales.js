const Sale = require('../models/Sale');
const Product = require('../models/Product');
const ClinicalRecord = require('../models/ClinicalRecord');
const Patient = require('../models/Patient');
const { invoiceNumbers } = require('../utils/invoiceNumbers');
const { importesDeVenta } = require('../utils/valorAtendido');
const id = (v) => String(v?._id || v || '');
const round = (v) => Math.round((Number(v) || 0) * 100) / 100;
const day = (v) => new Date(v).toLocaleDateString('en-CA', { timeZone: 'America/Guayaquil' });
const key = (v) => String(v || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/\s+/g, ' ').trim();
const recipeItems = (f) => (f?.recetaItems || []).filter((i) => !i.isService && !i.isSerum && !i.fromDerivacion);
const matches = (recipe, item) => recipeItems(recipe).some((i) => i.product ? id(i.product) === id(item.product) : key(i.name) && key(i.name) === key(item.productName));

module.exports = async function prescribedProductSales(req, { s, allowed, selected }) {
  const productFilter = req.query.product || '';
  if (productFilter && !require('mongoose').isValidObjectId(productFilter)) throw Object.assign(new Error('Producto inválido'), { status: 400 });
  const sales = await Sale.find({ ...s.clinicFilter, status: 'completada', $or: [
    { date: { $gte: s.start, $lte: s.end } }, { date: null, createdAt: { $gte: s.start, $lte: s.end } },
  ] }).select('clinic patient clientName items total paid balance date createdAt invoice receta').populate('clinic', 'name nombreComercial').lean();
  const [records, products, patients, invoiceLabels] = await Promise.all([
    ClinicalRecord.find({ $or: [{ patient: { $in: sales.map((v) => v.patient).filter(Boolean) } },
      { 'followUps._id': { $in: sales.map((v) => v.receta?.followUp).filter(Boolean) } }] })
      .select('patient followUps._id followUps.createdBy followUps.createdByRole followUps.fecha followUps.recetaItems').lean(),
    Product.find({ _id: { $in: sales.flatMap((v) => v.items.map((i) => i.product)).filter(Boolean) } }).select('name category').lean(),
    Patient.find({ _id: { $in: sales.map((v) => v.patient).filter(Boolean) } }).select('firstName lastName').lean(),
    invoiceNumbers(sales),
  ]);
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
    for (let index = 0; index < sale.items.length; index++) {
      const item = sale.items[index];
      const productId = id(item.product);
      if (['servicio', 'programa'].includes(item.category || catalog.get(productId)?.category)) continue;
      const quantity = Number(item.quantity) || 0;
      let recipe = recipeById.get(id(sale.receta?.followUp));
      let source = 'Receta vinculada';
      if (recipe && (!sale.patient || id(recipe.patient) === id(sale.patient)) && matches(recipe, item)) {
        // El enlace explícito prevalece, aunque otra persona haya recomendado o cobrado.
      } else if (!sale.receta?.followUp) {
        const boughtDay = new Date(`${day(date)}T23:59:59.999-05:00`);
        const candidates = (byPatient.get(id(sale.patient)) || []).filter((f) => {
          const age = new Date(`${day(date)}T12:00:00Z`) - new Date(`${day(f.fecha)}T12:00:00Z`);
          return f.createdBy && new Date(f.fecha) <= boughtDay && age >= 0 && age <= 60 * 86400000 && matches(f, item);
        });
        const doctors = new Set(candidates.map((f) => id(f.createdBy)));
        if (doctors.size === 1) {
          recipe = candidates.sort((a, b) => new Date(b.fecha) - new Date(a.fecha))[0];
          source = 'Coincidencia única de paciente, producto y prescriptor (60 días)';
        } else {
          recipe = null;
          if (doctors.size > 1 && (!productFilter || productFilter === productId)) ambiguousUnits += quantity;
        }
      } else recipe = null;
      if (!recipe) {
        if (!productFilter || productFilter === productId) unattributedUnits += quantity;
        continue;
      }
      const doctorId = id(recipe.createdBy);
      if (!selected.has(doctorId)) continue;
      if (recipe.createdByRole === 'terapeuta' && !canReadTherapy) {
        if (!productFilter || productFilter === productId) reservedUnits += quantity;
        continue;
      }
      rows.push({ id: `${id(sale)}-${index}`, saleId: id(sale), ...invoiceLabels.get(id(sale)),
        productId, product: item.productName || catalog.get(productId)?.name || 'Producto', quantity, total: round(amounts[index]),
        professionalId: doctorId, professional: allowed.get(doctorId)?.name || 'Profesional',
        patientId: id(sale.patient || recipe.patient), patient: patientNames.get(id(sale.patient)) || sale.clientName || 'Paciente',
        clinic: sale.clinic?.nombreComercial || sale.clinic?.name || '', date, recipeDate: recipe.fecha, source,
        payment: sale.paid === false || sale.balance > 0.01 ? 'Saldo pendiente' : 'Pagada',
      });
    }
  }
  const options = [...new Map(rows.map((r) => [r.productId, { _id: r.productId, name: r.product }])).values()].sort((a, b) => a.name.localeCompare(b.name));
  const filtered = rows.filter((r) => !productFilter || r.productId === productFilter);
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
  return { rows: filtered, products: options, byDoctor: aggregate((r) => r.professionalId, (r) => r.professional),
    byProduct: aggregate((r) => r.productId, (r) => r.product),
    trend: aggregate((r) => day(r.date), (r) => day(r.date)).sort((a, b) => a.id.localeCompare(b.id)),
    summary: { quantity: filtered.reduce((sum, r) => sum + r.quantity, 0), total: round(filtered.reduce((sum, r) => sum + r.total, 0)),
      sales: new Set(filtered.map((r) => r.saleId)).size, patients: new Set(filtered.map((r) => r.patientId)).size,
      doctors: new Set(filtered.map((r) => r.professionalId)).size, unattributedUnits, ambiguousUnits, reservedUnits },
  };
};
