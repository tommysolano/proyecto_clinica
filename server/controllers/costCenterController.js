const CostCenter = require('../models/CostCenter');
const { describeScope, scopeOptions } = require('../services/accountingScope');

/**
 * Centro de costo con el que se filtra la contabilidad (middleware/accountingScope) y las
 * opciones del selector de la cabecera: «Toda la empresa» y el centro de cada sucursal ligada.
 */
exports.scope = async (req, res) => {
  try {
    const scope = describeScope(req.accountingScope, req.userClinicId);
    if (scope.linked) scope.options = await scopeOptions(req.activeClinicId || req.clinicId);
    res.json(scope);
  } catch (e) {
    res.status(500).json({ message: e.message });
  }
};

exports.list = async (req, res) => {
  const company = String(req.query.scope || '').toLowerCase() === 'company';
  const clinicIds = company ? await require('../services/companyCostCenters').companyClinicIds(req.clinicId) : null;
  const filter = { clinic: clinicIds ? { $in: clinicIds } : req.clinicId };
  if (req.query.active !== undefined) filter.active = req.query.active === 'true';
  let items = await CostCenter.find(filter).sort({ code: 1 });
  if (!items.length && !company) {
    const clinic = await require('../models/Clinic').findById(req.clinicId).select('accountingCostCenter').lean();
    if (clinic?.accountingCostCenter) {
      const shared = await CostCenter.findById(clinic.accountingCostCenter);
      if (shared && (req.query.active === undefined || shared.active === (req.query.active === 'true'))) items = [shared];
    }
  }
  res.json(items);
};

exports.create = async (req, res) => {
  try {
    const { code, name, parent, description } = req.body;
    if (!code || !name) return res.status(400).json({ message: 'code y name requeridos' });
    const exists = await CostCenter.findOne({ clinic: req.clinicId, code });
    if (exists) return res.status(400).json({ message: 'Código ya existe' });
    const cc = await CostCenter.create({ clinic: req.clinicId, code, name, parent: parent || null, description: description || '' });
    res.status(201).json(cc);
  } catch (e) { res.status(400).json({ message: e.message }); }
};

exports.update = async (req, res) => {
  try {
    const cc = await CostCenter.findOne({ _id: req.params.id, clinic: req.clinicId });
    if (!cc) return res.status(404).json({ message: 'No encontrado' });
    ['code', 'name', 'parent', 'description', 'active'].forEach((f) => {
      if (req.body[f] !== undefined) cc[f] = req.body[f];
    });
    await cc.save();
    res.json(cc);
  } catch (e) { res.status(400).json({ message: e.message }); }
};

exports.remove = async (req, res) => {
  const cc = await CostCenter.findOne({ _id: req.params.id, clinic: req.clinicId });
  if (!cc) return res.status(404).json({ message: 'No encontrado' });
  await cc.deleteOne();
  res.json({ message: 'Eliminado' });
};
