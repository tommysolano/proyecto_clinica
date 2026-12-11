const mongoose = require('mongoose');
const id = (v) => String(v?._id || v || '');
const bad = (message) => Object.assign(new Error(message), { status: 400 });

function snapshot(product) {
  const raw = product?.applicationConfig || {};
  return {
    mode: raw.mode === 'application' ? 'application' : 'sale',
    requireAssignedWarehouse: raw.requireAssignedWarehouse === true,
    defaultWarehouse: id(raw.defaultWarehouse), requireBase: raw.requireBase === true,
    baseProducts: (raw.baseProducts || []).map(id), allowUnpaid: raw.allowUnpaid !== false,
    allowSubstitution: raw.allowSubstitution === true,
    extraPolicy: raw.extraPolicy === 'pending_charge' ? 'pending_charge' : 'forbid',
    expiryPolicy: raw.expiryPolicy === 'block' ? 'block' : 'warn',
    materials: (raw.materials || []).map((m) => ({ product: id(m.product), quantity: Number(m.quantity),
      requirement: m.requirement || 'required', group: String(m.group || '').trim(), when: m.when || 'always' })),
    includedComponents: { enabled: !!product?.includedComponents?.enabled,
      maxQuantity: Number(product?.includedComponents?.maxQuantity || 0),
      categories: (product?.includedComponents?.categories || []).map(id) },
    suggestedComponents: ((product?.linkedItems || []).length ? product.linkedItems : product?.serviceItems || [])
      .map((m) => ({ product: id(m.product), quantity: Number(m.quantity || 1) })),
  };
}

async function validate(clinicId, body, existing = null) {
  const { filtroCatalogo } = require('./catalogoEmpresa');
  const Product = require('../models/Product');
  if (body.supplyProfile !== undefined) {
    const p = body.supplyProfile || {};
    if (!['', 'component', 'equipment', 'base'].includes(p.kind || '')) throw bad('Tipo de material inválido.');
    const contents = Number(p.contentsPerUnit ?? 1);
    if (!Number.isFinite(contents) || contents <= 0) throw bad('El contenido por envase debe ser mayor que cero.');
    body.supplyProfile = { kind: p.kind || '', wholeUnits: p.wholeUnits !== false,
      contentsPerUnit: contents, contentUnit: String(p.contentUnit || '').trim().slice(0, 20) };
  }
  if (body.applicationConfig === undefined) return;
  if (!['sale', 'application'].includes(body.applicationConfig?.mode)) throw bad('Selecciona cuándo se consumen los materiales.');
  if (!Array.isArray(body.applicationConfig.materials || []) || !Array.isArray(body.applicationConfig.baseProducts || [])) throw bad('Los materiales y soluciones base deben ser listas de productos.');
  const policy = snapshot({ ...(existing?.toObject ? existing.toObject() : existing), ...body });
  if (policy.mode === 'application' && (body.category || existing?.category) !== 'servicio') throw bad('El consumo por atención se configura en un servicio. Los insumos se clasifican como materiales.');
  if (policy.mode === 'application' && (body.packageSessions || existing?.packageSessions || []).length) throw bad('Configura el consumo por aplicación en cada servicio individual del paquete. El paquete conserva sus sesiones por servicio.');
  const ids = [...policy.baseProducts, ...policy.materials.map((m) => m.product)];
  if (ids.some((v) => !mongoose.isValidObjectId(v))) throw bad('Selecciona productos válidos para los materiales y soluciones base.');
  if (policy.requireBase && !policy.baseProducts.length) throw bad('Selecciona las soluciones base permitidas.');
  if (policy.defaultWarehouse && !mongoose.isValidObjectId(policy.defaultWarehouse)) throw bad('Selecciona una bodega válida.');
  if (policy.materials.length > 100 || policy.baseProducts.length > 100) throw bad('La configuración admite hasta 100 materiales y 100 soluciones base.');
  if (policy.materials.some((m) => !Number.isFinite(m.quantity) || m.quantity <= 0 || !['required', 'optional', 'alternative'].includes(m.requirement)
    || !['always', 'infusion', 'direct'].includes(m.when)
    || (m.requirement === 'alternative' && !m.group))) throw bad('Revisa cantidades y grupos de los materiales de aplicación.');
  if (new Set(policy.materials.map((m) => m.product)).size !== policy.materials.length) throw bad('Un material no puede repetirse en la configuración.');
  const products = ids.length ? await Product.find({ _id: { $in: ids }, clinic: filtroCatalogo(clinicId),
    category: 'insumo', unlimited: { $ne: true }, active: { $ne: false }, isComposite: { $ne: true } }).select('_id supplyProfile').lean() : [];
  if (new Set(products.map((p) => id(p))).size !== new Set(ids).size) throw bad('Los materiales deben ser insumos físicos activos de esta empresa.');
  if (policy.materials.some((m) => products.find((p) => id(p) === m.product)?.supplyProfile?.wholeUnits !== false && !Number.isSafeInteger(m.quantity))) throw bad('Los materiales configurados por envases completos requieren cantidades enteras.');
  if (policy.defaultWarehouse && !await require('../models/Warehouse').exists({ _id: policy.defaultWarehouse,
    clinic: filtroCatalogo(clinicId), active: { $ne: false } })) throw bad('La bodega predeterminada no pertenece a esta empresa o está inactiva.');
  const { suggestedComponents, includedComponents, ...config } = policy;
  body.applicationConfig = config;
}

async function applicationProducts(productIds, clinics, session = null) {
  const Product = require('../models/Product');
  const services = await Product.find({ clinic: { $in: clinics }, 'applicationConfig.mode': 'application' })
    .select('applicationConfig linkedItems serviceItems includedComponents').session(session).lean();
  if (!services.length) return new Set();
  const products = await Product.find({ _id: { $in: productIds } }).select('supplyProfile inventoryCategory').session(session).lean();
  return new Set(products.filter((p) => p.supplyProfile?.kind || services.some((s) => {
    const policy = snapshot(s);
    return policy.materials.some((m) => m.product === id(p)) || policy.baseProducts.includes(id(p))
      || policy.suggestedComponents.some((m) => m.product === id(p))
      || (policy.includedComponents.enabled && policy.includedComponents.categories.includes(id(p.inventoryCategory)));
  })).map(id));
}

module.exports = { snapshot, validate, applicationProducts };
