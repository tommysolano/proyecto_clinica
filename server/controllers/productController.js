const Product = require('../models/Product');
const InventoryCategory = require('../models/InventoryCategory');
const InventoryMovement = require('../models/InventoryMovement');
const Counter = require('../models/Counter');
const kardex = require('../utils/kardex');
const { runInTransaction } = require('../utils/accounting');
const { normName, isPhysicalProduct } = require('../utils/productCategoryResolver');
// Los SERVICIOS del inventario son lo que se ofrece al agendar: tocar uno hace
// que la agenda se vuelva a sincronizar en la siguiente lectura.
const { marcarServiciosPendientes } = require('../utils/serviciosInventario');
const { sisterClinicsSync } = require('../utils/companies');
const { canViewProductCosts, visibleProduct, protectHiddenCosts } = require('../utils/productCostVisibility');

/**
 * Sucursales cuyo catálogo es el de esta (oct-2026): las de su empresa, como ObjectId.
 * Sin mapa de empresas, solo ella.
 */
const catalogClinics = (clinicId) => {
  const ids = sisterClinicsSync(clinicId, { includeInactive: true });
  return (ids.length ? ids : [String(clinicId)]).map((id) => new (require('mongoose').Types.ObjectId)(id));
};

async function validateIncludedComponents(clinicId, body) {
  if (body.includedComponents === undefined) return;
  const config = body.includedComponents || {};
  if (!config.enabled) {
    body.includedComponents = { enabled: false, maxQuantity: 0, categories: [] };
    return;
  }
  const maxQuantity = Number(config.maxQuantity);
  const categories = [...new Set((Array.isArray(config.categories) ? config.categories : []).map(String))];
  const mongoose = require('mongoose');
  if (!Number.isSafeInteger(maxQuantity) || maxQuantity < 1 || !categories.length || categories.some((id) => !mongoose.isValidObjectId(id))) {
    throw Object.assign(new Error('Indica un máximo entero mayor que cero y al menos una categoría de componentes.'), { status: 400 });
  }
  const count = await InventoryCategory.countDocuments({ _id: { $in: categories }, clinic: { $in: catalogClinics(clinicId) }, kind: 'INVENTARIO', active: { $ne: false } });
  if (count !== categories.length) throw Object.assign(new Error('Las categorías de componentes deben estar activas y ser de inventario.'), { status: 400 });
  body.includedComponents = { enabled: true, maxQuantity, categories };
}

/**
 * Resuelve y valida la categoría contable de inventario (`InventoryCategory`,
 * kind INVENTARIO) de un producto y sincroniza el campo legacy `categoria`.
 * Muta `body`. Reglas:
 *   - Si llega `inventoryCategory`: debe existir, pertenecer a la clínica, estar
 *     activa y ser kind INVENTARIO (error claro si no).
 *   - Si solo llega `categoria` (texto legacy): intenta resolver una categoría
 *     por nombre normalizado; si existe la asigna a `inventoryCategory`.
 *   - Si el producto es físico y `enforce`, exige una categoría contable.
 *   - Si se resuelve una categoría, copia su `name` a `categoria` (compat visual).
 *
 * @param {boolean} enforce  exigir categoría para productos físicos (true en create).
 * @param {Object|null} existing  producto actual (para inferir tipo en updates parciales).
 */
async function applyInventoryCategory(clinicId, body, { enforce, existing = null } = {}) {
  // '' desde el front = sin categoría → null. (undefined en update = no se toca.)
  if (body.inventoryCategory === '') body.inventoryCategory = null;
  const effCategory = body.category !== undefined ? body.category : existing?.category;
  const effUnlimited = body.unlimited !== undefined ? body.unlimited : existing?.unlimited;
  const physical = isPhysicalProduct(effCategory, effUnlimited);

  /**
   * CLASE DE CATEGORÍA SEGÚN EL PRODUCTO (oct-2026). Un insumo solo puede ir a una
   * categoría INVENTARIO. Un SERVICIO va a una categoría SERVICIO (de ahí sale la
   * cuenta de ingreso de la venta, ver saleController) o, en los antiguos, a una
   * INVENTARIO. Antes se exigía INVENTARIO a todos y cualquier servicio con su
   * categoría SERVICIO ya no se podía guardar («EXAMENES DE LABORATORIO no es de
   * tipo INVENTARIO» al marcarle precio variable).
   */
  const clasesValidas = physical ? ['INVENTARIO'] : ['SERVICIO', 'INVENTARIO'];

  let category = null;
  const provided = body.inventoryCategory != null && body.inventoryCategory !== '';
  if (provided) {
    // Las categorías del catálogo son compartidas entre sucursales de la empresa.
    // Se conserva la sucursal dueña para productos históricos ya existentes.
    const clinicasValidas = [...catalogClinics(clinicId), existing?.clinic].filter(Boolean);
    category = await InventoryCategory.findOne({ _id: body.inventoryCategory, clinic: { $in: clinicasValidas } });
    if (!category) throw Object.assign(new Error('La categoría de inventario no existe o no pertenece a la clínica'), { status: 400 });
    // La que ya tenía el producto no bloquea la edición aunque luego se haya desactivado.
    const sinCambio = existing && String(existing.inventoryCategory || '') === String(category._id);
    if (category.active === false && !sinCambio) throw Object.assign(new Error(`La categoría de inventario "${category.name}" está inactiva`), { status: 400 });
    if (!clasesValidas.includes(category.kind)) {
      throw Object.assign(new Error(
        physical
          ? `La categoría "${category.name}" no es de tipo INVENTARIO: un insumo necesita una categoría de inventario.`
          : `La categoría "${category.name}" es de tipo ${category.kind}: un servicio necesita una categoría de tipo SERVICIO.`
      ), { status: 400 });
    }
  } else if (body.categoria) {
    // Compatibilidad legacy: resolver por nombre normalizado dentro de la clínica.
    const target = normName(body.categoria);
    const candidates = await InventoryCategory.find({ clinic: { $in: catalogClinics(clinicId) }, kind: { $in: clasesValidas }, active: true });
    category = candidates.find((c) => normName(c.name) === target) || null;
    if (category) body.inventoryCategory = category._id;
    else if (physical && enforce) {
      throw Object.assign(new Error(`No existe una categoría contable de inventario "${body.categoria}". Créala en Categorías de Inventario y asígnala.`), { status: 400 });
    }
  }

  // Exigir categoría contable para productos físicos (solo en create / cuando enforce).
  const effInventoryCategory = category || (existing && existing.inventoryCategory);
  if (enforce && physical && !effInventoryCategory) {
    throw Object.assign(new Error('Los productos de inventario (insumos) requieren una categoría contable de inventario.'), { status: 400 });
  }

  // Sincronizar el campo legacy `categoria` con el nombre de la categoría contable.
  if (category) body.categoria = category.name;
}

// Código automático de producto: prefijo + secuencia por clínica.
const CODE_PREFIX = 'P';
const CODE_PAD = 5;
const CODE_KEY = 'product-code';

// Siembra el contador la primera vez a partir del mayor código P##### existente,
// para no chocar con productos previos. Idempotente.
async function ensureCodeCounter(clinicId) {
  let counter = await Counter.findOne({ clinic: clinicId, key: CODE_KEY });
  if (counter) return counter;
  const last = await Product.findOne({
    clinic: clinicId,
    code: new RegExp(`^${CODE_PREFIX}\\d+$`),
  })
    .sort({ code: -1 })
    .select('code');
  let start = 0;
  if (last) {
    const m = last.code.match(/(\d+)$/);
    if (m) start = parseInt(m[1], 10);
  }
  try {
    counter = await Counter.create({ clinic: clinicId, key: CODE_KEY, seq: start });
  } catch (e) {
    if (e.code !== 11000) throw e;
    counter = await Counter.findOne({ clinic: clinicId, key: CODE_KEY });
  }
  return counter;
}

const fmtCode = (n) => `${CODE_PREFIX}${String(n).padStart(CODE_PAD, '0')}`;

// Genera (y reserva) el siguiente código libre de forma atómica. Reintenta si el
// código generado coincidiera con uno ingresado manualmente.
async function nextProductCode(clinicId) {
  await ensureCodeCounter(clinicId);
  for (let i = 0; i < 50; i++) {
    const updated = await Counter.findOneAndUpdate(
      { clinic: clinicId, key: CODE_KEY },
      { $inc: { seq: 1 } },
      { new: true, upsert: true }
    );
    const code = fmtCode(updated.seq);
    const clash = await Product.findOne({ clinic: { $in: catalogClinics(clinicId) }, code }).select('_id');
    if (!clash) return code;
  }
  throw Object.assign(new Error('No se pudo generar un código de producto único'), { status: 500 });
}

// Calcula el siguiente código SIN reservarlo (solo para previsualizar en la UI).
async function peekProductCode(clinicId) {
  const counter = await ensureCodeCounter(clinicId);
  let seq = counter ? counter.seq : 0;
  for (let i = 1; i <= 50; i++) {
    const code = fmtCode(seq + i);
    const clash = await Product.findOne({ clinic: { $in: catalogClinics(clinicId) }, code }).select('_id');
    if (!clash) return code;
  }
  return fmtCode(seq + 1);
}

// Populate de la categoría contable de inventario + sus cuentas (activo/costo/ingreso).
const INVENTORY_CATEGORY_POPULATE = {
  path: 'inventoryCategory',
  select: 'code name kind active assetAccount expenseAccount incomeAccount',
  populate: [
    { path: 'assetAccount', select: 'code name' },
    { path: 'expenseAccount', select: 'code name' },
    { path: 'incomeAccount', select: 'code name' },
  ],
};

/**
 * `?ligero=1` (dic-2026): el catálogo para ELEGIR un producto (Ventas, receta, compra
 * de la cita), sin la configuración contable ni la de la agenda, que esas pantallas no
 * usan. La lista completa pesa más de 1 MB y se baja cada vez que se entra a vender.
 */
const CAMPOS_FUERA_DEL_LIGERO = [
  'inventoryAccount', 'incomeAccount', 'expenseAccount',
  'inventoryAccountCode', 'incomeAccountCode', 'costAccountCode',
  'costingMethod', 'deferredIncome', 'programServices', 'maxAppointmentsPerDay',
  'excludeFromFirstVisit', 'availableInClinics', 'updatedAt', '__v',
].map((c) => `-${c}`).join(' ');

/** `?ligero=lista`: lo justo para un FILTRO de producto (buscar por nombre o código). */
const CAMPOS_DE_LISTA = 'code name category categoria inventoryCategory salePrice stock unlimited active disabled';

exports.getProducts = async (req, res) => {
  try {
    const { search, category, categoria, inventoryCategory, lowStock, bookable, includeDisabled } = req.query;
    // Catálogo COMPARTIDO por toda la empresa: un producto se ofrece en todas sus
    // sucursales (nov-2026: se quitó «Disponible solo en estas clínicas»).
    const query = {
      active: true,
      // Cada empresa tiene su catálogo (oct-2026): el de las sucursales de su empresa.
      clinic: { $in: catalogClinics(req.clinicId) },
      $and: [],
    };

    if (search) {
      // Escapa el texto: códigos con ( ) + [ . etc. rompían el regex y "no encontraba" el producto.
      const safe = String(search).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      query.$and.push({
        $or: [
          { name: { $regex: safe, $options: 'i' } },
          { code: { $regex: safe, $options: 'i' } },
        ],
      });
    }
    // Inhabilitados: fuera de los buscadores de venta. La agenda puede incluir
    // servicios autorizados y gestión puede consultar todo el catálogo.
    if (includeDisabled !== 'true' && includeDisabled !== '1') {
      if (bookable === 'true') query.$and.push({ $or: [{ disabled: { $ne: true } }, { category: 'servicio', bookableWhenDisabled: true }] });
      else query.disabled = { $ne: true };
    }
    if (category) query.category = category;
    // Filtro principal por categoría contable; `categoria` (texto) queda como legacy.
    if (inventoryCategory) query.inventoryCategory = inventoryCategory;
    if (categoria) query.categoria = categoria;
    // Solo lo que se puede ofrecer a un paciente (servicios, programas e ilimitados).
    // Lo pide el chat: antes descargaba el catálogo ENTERO —insumos incluidos, que
    // son la mayoría— para quedarse con los servicios en el navegador. Con internet
    // débil eso retrasaba todo lo demás que la bandeja estaba cargando.
    if (bookable === 'true') {
      query.$and.push({ $or: [{ category: { $in: ['servicio', 'programa'] } }, { unlimited: true }] });
    }
    if (lowStock === 'true') {
      query.unlimited = { $ne: true };
      query.$expr = { $lte: ['$stock', '$minStock'] };
    }

    // `lean`: el modelo no tiene virtuales ni toJSON propio, así que el JSON es el
    // mismo y nos ahorramos hidratar cientos de documentos de mongoose.
    const { listPage, pageResult } = require('../utils/listPage');
    const paging = listPage(req.query);
    const { ligero } = req.query;
    const request = Product.find(query).sort({ name: 1, _id: 1 });
    if (ligero === 'lista') request.select(CAMPOS_DE_LISTA);
    else if (ligero === '1') request.select(CAMPOS_FUERA_DEL_LIGERO).populate({ path: 'inventoryCategory', select: 'code name kind active' });
    else request.populate(INVENTORY_CATEGORY_POPULATE);
    if (paging) request.skip(paging.skip).limit(paging.limit);
    const [products, total] = await Promise.all([request
      .lean(), paging ? Product.countDocuments(query) : null]);
    // Compuestos con composición: cuánto alcanzan sus componentes (`compositeAvailable`).
    await require('../utils/composicion').anotarDisponibles(products);
    if (canViewProductCosts(req) && req.query.includeLastPurchasePrice === 'true') {
      await require('../services/productPurchasePrices').annotateLastPurchasePrices(products, catalogClinics(req.clinicId));
    }
    const visible = products.map((product) => visibleProduct(req, product));
    res.json(paging ? pageResult(visible, total, paging) : visible);
  } catch (error) {
    res.status(500).json({ message: 'Error al obtener productos' });
  }
};

/**
 * AMPOLLAS Y MOLÉCULAS DEL SUERO, SACADAS DEL INVENTARIO (oct-2026).
 *
 * El selector del suero ofrecía la lista fija de `constants/sueroterapia.js`, y
 * esa lista se quedaba atrás de lo que la clínica de verdad tiene en la percha
 * (y con códigos que a veces no eran los del producto: la ampolla se aplicaba
 * sin descontar nada). Ahora se ofrece lo que está en el inventario con la
 * categoría AMPOLLAS o MOLÉCULAS — la contable (`inventoryCategory`) o, en los
 * productos viejos, el texto `categoria`. El código que viaja es el del
 * producto, que es justo con el que se descuenta al aplicar.
 */
const GRUPO_SUERO = (nombre) => {
  const n = normName(nombre || '');
  if (n.includes('MOLECUL')) return 'molecula';
  if (n.includes('AMPOLL')) return 'ampolla';
  return null;
};

exports.getSueroComponentes = async (req, res) => {
  try {
    const clinicas = catalogClinics(req.clinicId);
    const categorias = await InventoryCategory.find({ clinic: { $in: clinicas } })
      .select('name')
      .lean();
    const grupoDeCategoria = new Map();
    categorias.forEach((c) => {
      const g = GRUPO_SUERO(c.name);
      if (g) grupoDeCategoria.set(String(c._id), g);
    });

    const productos = await Product.find({
      active: true,
      disabled: { $ne: true },
      clinic: { $in: clinicas },
      $and: [
        {
          $or: [
            { 'supplyProfile.kind': 'component' },
            { inventoryCategory: { $in: [...grupoDeCategoria.keys()] } },
            { categoria: { $regex: 'ampoll|mol[eé]cul', $options: 'i' } },
          ],
        },
      ],
    })
      .select('code name stock unlimited clinic inventoryCategory categoria supplyProfile')
      .sort({ name: 1 })
      .lean();

    // Un código por opción: con varias sucursales en la empresa el mismo producto
    // puede estar dado de alta en cada una. Gana el de esta sede.
    const porCodigo = new Map();
    productos.forEach((p) => {
      const code = String(p.code || '').trim();
      if (!code) return;
      const grupo =
        grupoDeCategoria.get(String(p.inventoryCategory || '')) || GRUPO_SUERO(p.categoria) || (p.supplyProfile?.kind === 'component' ? 'otro' : 'ampolla');
      const previo = porCodigo.get(code);
      if (previo && String(previo.clinic) === String(req.clinicId)) return;
      porCodigo.set(code, {
        code,
        name: p.name,
        grupo,
        stock: p.unlimited ? null : Number(p.stock) || 0,
        clinic: p.clinic,
      });
    });
    res.json([...porCodigo.values()].map(({ clinic, ...o }) => o));
  } catch (error) {
    res.status(500).json({ message: 'Error al obtener las ampollas y moléculas' });
  }
};

exports.getProduct = async (req, res) => {
  try {
    // Catálogo compartido: el producto se puede consultar desde cualquier sucursal.
    const product = await Product.findOne({ _id: req.params.id }).populate(INVENTORY_CATEGORY_POPULATE);
    if (!product) return res.status(404).json({ message: 'Producto no encontrado' });
    res.json(visibleProduct(req, product));
  } catch (error) {
    res.status(500).json({ message: 'Error al obtener producto' });
  }
};

// Si se envía stockByClinic, el stock total del producto es la suma por clínica.
const syncStockFromClinics = (body) => {
  if (Array.isArray(body.stockByClinic) && body.stockByClinic.length > 0) {
    body.stock = body.stockByClinic.reduce((a, s) => a + (Number(s.stock) || 0), 0);
  }
};

/**
 * LISTA DE PRECIOS ⇄ PRECIO ACTIVO. Normaliza `salePrices[]` y deja `salePrice` sincronizado
 * con el precio marcado como activo.
 *
 * Por qué se sincroniza en vez de sustituir: TODO el sistema (ventas, cotizaciones, facturas,
 * reportes, importadores) lee `salePrice`. Si la lista fuera la única fuente, cada uno de esos
 * puntos tendría que aprender a resolver el precio activo y bastaría con olvidar uno para
 * facturar a un precio que no es. Aquí `salePrice` es siempre el activo, por construcción.
 *
 * Reglas:
 *   · lista vacía ⇒ se sintetiza una entrada «General» con el `salePrice` recibido (o el que
 *     ya tenía el producto), para que un alta sencilla siga funcionando igual que antes;
 *   · exactamente UN activo: si vienen varios o ninguno, gana el primero marcado, y si no hay
 *     ninguno marcado, la primera entrada;
 *   · se descartan filas sin precio numérico y se deduplican nombres vacíos.
 *
 * @param {object} body   payload de la petición (se muta)
 * @param {object} [prev] producto existente (en edición), para conservar su precio si no llega
 */
const syncSalePrices = (body, prev = null) => {
  const tieneLista = Array.isArray(body.salePrices);
  const enviaPrecio = body.salePrice !== undefined && body.salePrice !== null && body.salePrice !== '';

  // Ni lista ni precio: no se toca nada (edición parcial de otros campos).
  if (!tieneLista && !enviaPrecio) return;

  let lista = (tieneLista ? body.salePrices : [])
    .map((p) => ({
      name: String(p?.name ?? '').trim() || 'General',
      price: Number(p?.price),
      active: !!p?.active,
    }))
    .filter((p) => Number.isFinite(p.price) && p.price >= 0);

  if (!lista.length) {
    const base = enviaPrecio ? Number(body.salePrice) : Number(prev?.salePrice ?? 0);
    if (!Number.isFinite(base)) {
      throw Object.assign(new Error('El precio de venta es requerido'), { status: 400 });
    }
    lista = [{ name: 'General', price: base, active: true }];
  }

  // Exactamente un activo (el primero marcado; si ninguno, el primero de la lista).
  const idxActivo = Math.max(0, lista.findIndex((p) => p.active));
  lista = lista.map((p, i) => ({ ...p, active: i === idxActivo }));

  body.salePrices = lista;
  body.salePrice = lista[idxActivo].price;
};
exports._syncSalePrices = syncSalePrices;

/**
 * ÍTEMS VINCULADOS (oct-2026): sin repetidos, sin el propio producto, cantidad > 0.
 * Si no llega la lista, no se toca (edición parcial).
 */
const saneaVinculados = (body, selfId = null) => {
  if (!Array.isArray(body.linkedItems)) return;
  const { isValidObjectId } = require('mongoose');
  const vistos = new Set();
  body.linkedItems = body.linkedItems
    .map((l) => ({ product: String(l?.product?._id || l?.product || ''), quantity: Number(l?.quantity), preselect: !!l?.preselect }))
    .filter((l) => {
      if (!l.product || !isValidObjectId(l.product) || l.product === String(selfId || '') || vistos.has(l.product)) return false;
      vistos.add(l.product);
      return true;
    })
    .map((l) => ({ ...l, quantity: Number.isFinite(l.quantity) && l.quantity > 0 ? l.quantity : 1 }));
};

/**
 * PAQUETE DE SESIONES (nov-2026): solo servicios, sin repetidos ni el propio servicio,
 * cantidad entera >= 1, y cada sesión tiene que ser un servicio. Sin lista, no se toca.
 */
const saneaPaquete = async (body, selfId = null) => {
  if (!Array.isArray(body.packageSessions)) return;
  const { isValidObjectId } = require('mongoose');
  if (body.category && body.category !== 'servicio') { body.packageSessions = []; return; }
  const vistos = new Set();
  const filas = body.packageSessions
    .map((l) => ({ product: String(l?.product?._id || l?.product || ''), quantity: Math.round(Number(l?.quantity)) }))
    .filter((l) => {
      if (!l.product || !isValidObjectId(l.product) || l.product === String(selfId || '') || vistos.has(l.product)) return false;
      vistos.add(l.product);
      return true;
    })
    .map((l) => ({ ...l, quantity: Number.isFinite(l.quantity) && l.quantity >= 1 ? l.quantity : 1 }));
  if (filas.length) {
    const servicios = await Product.find({ _id: { $in: filas.map((f) => f.product) } }).select('category unlimited').lean();
    const ok = new Set(servicios.filter((x) => x.category === 'servicio' || x.unlimited).map((x) => String(x._id)));
    if (filas.some((f) => !ok.has(f.product))) {
      throw Object.assign(new Error('El paquete de sesiones solo puede llevar servicios.'), { status: 400 });
    }
  }
  body.packageSessions = filas;
};

/**
 * La ficha solo manda `taxRate`. La tarifa (`taxCategory`) y el código SRI se alinean con
 * él: si no, un producto importado como IVA_15 seguía cobrando IVA tras ponerle 0 %.
 * Exento / no objeto se respetan si la tasa sigue en 0.
 */
const alineaIva = (body, existing = null) => {
  if (body.taxRate === undefined || body.taxRate === null || body.taxCategory !== undefined) return;
  const rate = Number(body.taxRate);
  if (!Number.isFinite(rate)) return;
  const actual = existing?.taxCategory;
  if (rate <= 0) {
    if (actual === 'EXENTO' || actual === 'NO_OBJETO') return;
    Object.assign(body, { taxRate: 0, taxCategory: 'IVA_0', taxCodeSri: '0' });
  } else if (rate === 5) Object.assign(body, { taxCategory: 'IVA_5', taxCodeSri: '5' });
  else if (rate === 12) Object.assign(body, { taxCategory: 'IVA_12', taxCodeSri: '2' });
  else if (rate === 15) Object.assign(body, { taxCategory: 'IVA_15', taxCodeSri: '4' });
};

exports.createProduct = async (req, res) => {
  protectHiddenCosts(req);
  try {
    delete req.body.commissionPriceHistory;
    let code = String(req.body.code || '').trim();
    if (!code) {
      // Sin código → el sistema lo genera automáticamente.
      code = await nextProductCode(req.clinicId);
    } else {
      // Código único en el catálogo de la EMPRESA (no solo dentro de una sucursal).
      const existing = await Product.findOne({ clinic: { $in: catalogClinics(req.clinicId) }, code });
      if (existing) {
        return res.status(400).json({ message: 'Ya existe un producto con ese código' });
      }
    }

    syncStockFromClinics(req.body);
    // Nov-2026: la ficha ya no pide «Stock por clínica»; el saldo inicial queda en la
    // sucursal que crea el producto (igual que hace la sincronización con Contífico).
    if (!Array.isArray(req.body.stockByClinic) || !req.body.stockByClinic.length) {
      const inicial = Number(req.body.stock) || 0;
      req.body.stockByClinic = inicial > 0 && !req.body.unlimited ? [{ clinic: req.clinicId, stock: inicial }] : [];
    }
    syncSalePrices(req.body);
    alineaIva(req.body);
    saneaVinculados(req.body);
    await saneaPaquete(req.body);
    await validateIncludedComponents(req.clinicId, req.body);
    await require('../utils/applicationConfig').validate(req.clinicId, req.body);
    await require('../utils/composicion').saneaComposicion(req.body);
    // Valida/resuelve la categoría contable de inventario (obligatoria para insumos).
    await applyInventoryCategory(req.clinicId, req.body, { enforce: true });
    const product = await Product.create({ ...req.body, clinic: req.clinicId, code });
    if (product.category === 'servicio') marcarServiciosPendientes();
    res.status(201).json(visibleProduct(req, product));
  } catch (error) {
    res.status(error.status || 500).json({ message: error.message || 'Error al crear producto', error: error.message });
  }
};

// Previsualiza el próximo código automático (no lo reserva).
exports.previewNextCode = async (req, res) => {
  try {
    const code = await peekProductCode(req.clinicId);
    res.json({ code });
  } catch (error) {
    res.status(500).json({ message: 'Error al generar código' });
  }
};

exports.updateProduct = async (req, res) => {
  protectHiddenCosts(req);
  try {
    delete req.body.commissionPriceHistory;
    // Catálogo compartido: editable desde cualquier sucursal.
    const existing = await Product.findOne({ _id: req.params.id, clinic: require('../utils/catalogoEmpresa').filtroCatalogo(req.clinicId) });
    if (!existing) return res.status(404).json({ message: 'Producto no encontrado' });
    // EL STOCK NO SE EDITA DESDE LA FICHA DEL PRODUCTO. Lo fijan las compras, las ventas, los
    // movimientos de inventario y las tomas físicas: un PUT de la ficha pisaba ese saldo (y con
    // él el kardex) sin dejar ni asiento ni movimiento que lo explicara. Para ajustarlo hay que
    // usar «Movimiento» en Inventario o una toma física, que sí dejan rastro.
    delete req.body.stock;
    delete req.body.stockByClinic;
    syncSalePrices(req.body, existing);
    alineaIva(req.body, existing);
    saneaVinculados(req.body, existing._id);
    if (Array.isArray(req.body.packageSessions)) {
      const tmp = { category: req.body.category || existing.category, packageSessions: req.body.packageSessions };
      await saneaPaquete(tmp, existing._id);
      req.body.packageSessions = tmp.packageSessions;
    }
    await validateIncludedComponents(req.clinicId, req.body);
    await require('../utils/applicationConfig').validate(req.clinicId, req.body, existing);
    await require('../utils/composicion').saneaComposicion(req.body, existing._id);
    // Valida/resuelve la categoría contable si se envía; NO bloquea la edición de
    // productos legacy sin categoría (enforce:false) para no romper flujos existentes.
    await applyInventoryCategory(req.clinicId, req.body, { enforce: false, existing });
    const product = await Product.findOneAndUpdate(
      { _id: req.params.id },
      req.body,
      { new: true, runValidators: true }
    ).populate(INVENTORY_CATEGORY_POPULATE);
    if (existing.category === 'servicio' || product?.category === 'servicio') marcarServiciosPendientes();
    res.json(visibleProduct(req, product));
  } catch (error) {
    res.status(error.status || 500).json({ message: error.message || 'Error al actualizar producto' });
  }
};

exports.deleteProduct = async (req, res) => {
  try {
    // Catálogo compartido: se puede desactivar desde cualquier sucursal.
    const product = await Product.findOneAndUpdate(
      { _id: req.params.id },
      { active: false },
      { new: true }
    );
    if (!product) return res.status(404).json({ message: 'Producto no encontrado' });
    if (product.category === 'servicio') marcarServiciosPendientes();
    res.json({ message: 'Producto eliminado' });
  } catch (error) {
    res.status(500).json({ message: 'Error al eliminar producto' });
  }
};

/**
 * Inhabilitar / habilitar un producto o servicio (admin, super admin y contabilidad).
 * Inhabilitado = sigue en el inventario y no se vende; puede permitirse en agenda.
 */
exports.setProductDisabled = async (req, res) => {
  try {
    const disabled = !!req.body?.disabled;
    const product = await Product.findOneAndUpdate(
      { _id: req.params.id, clinic: { $in: catalogClinics(req.clinicId) } },
      { disabled },
      { new: true }
    ).populate(INVENTORY_CATEGORY_POPULATE);
    if (!product) return res.status(404).json({ message: 'Producto no encontrado' });
    // El estado puede cambiar su disponibilidad en la agenda.
    if (product.category === 'servicio') marcarServiciosPendientes();
    res.json(visibleProduct(req, product));
  } catch (error) {
    res.status(500).json({ message: 'Error al cambiar el estado del producto' });
  }
};

// Movimientos de inventario
exports.getMovements = async (req, res) => {
  try {
    const { product, type, startDate, endDate } = req.query;
    const query = { clinic: req.clinicId };

    if (product) query.product = product;
    if (type) query.type = type;
    if (startDate && endDate) {
      query.createdAt = { $gte: new Date(startDate), $lte: new Date(endDate) };
    }

    const { listPage, pageResult } = require('../utils/listPage');
    const paging = listPage(req.query);
    const request = InventoryMovement.find(query)
      .populate('product', 'name code')
      .populate('warehouse toWarehouse', 'code name')
      .populate('createdBy', 'name')
      .sort({ createdAt: -1, _id: -1 });
    if (paging) request.skip(paging.skip).limit(paging.limit);
    else request.limit(200);
    const [movements, total] = await Promise.all([request, paging ? InventoryMovement.countDocuments(query) : null]);
    res.json(paging ? pageResult(movements, total, paging) : movements);
  } catch (error) {
    res.status(500).json({ message: 'Error al obtener movimientos' });
  }
};

/**
 * Si el producto tiene stock pero ninguna capa de inventario viva (datos previos
 * al kardex), crea una capa de apertura "Sin bodega" para conciliar, de modo que
 * los movimientos posteriores no descarten ese stock heredado al recalcular el
 * stock global desde las capas. Idempotente: solo actúa cuando no hay capas.
 */
async function reconcileOpeningLayer(clinicId, product, userId, session) {
  await require('../utils/inventoryStock').ensureOpeningStock(product._id, session);
}

/**
 * Movimiento manual de inventario (entrada / salida / ajuste), opcionalmente en
 * una bodega. Pasa por el sistema de capas (kardex) para que las existencias por
 * bodega y la valoración FIFO sean reales. El stock global del producto queda como
 * caché de la suma de capas vivas. Atómico en transacción.
 */
exports.createMovement = async (req, res) => {
  try {
    const { product: productId, type, quantity, reason, reference, warehouse, unitCost } = req.body;
    const qty = Number(quantity);
    if (!Number.isFinite(qty) || qty < 0 || (type !== 'ajuste' && qty === 0)) return res.status(400).json({ message: 'Cantidad inválida' });
    if (!['entrada', 'salida', 'ajuste'].includes(type)) return res.status(400).json({ message: 'Tipo inválido' });
    const wh = warehouse || null;
    // Una bodega INACTIVA no admite movimientos nuevos (nov-2026, como en Contífico).
    if (wh) {
      const bodega = await require('../models/Warehouse').findOne({ _id: wh,
        clinic: require('../utils/catalogoEmpresa').filtroCatalogo(req.clinicId) }).select('name active').lean();
      if (!bodega) return res.status(400).json({ message: 'La bodega seleccionada no existe' });
      if (bodega.active === false) return res.status(400).json({ message: `La bodega "${bodega.name}" está inactiva: no se pueden registrar movimientos en ella.` });
    }

    const movId = await runInTransaction(async (session) => {
      const product = await Product.findOne({ _id: productId, clinic: require('../utils/catalogoEmpresa').filtroCatalogo(req.clinicId) }).session(session);
      if (!product) throw Object.assign(new Error('Producto no encontrado'), { status: 404 });
      if (product.unlimited) throw Object.assign(new Error('Los productos/servicios ilimitados no manejan stock'), { status: 400 });

      await reconcileOpeningLayer(req.clinicId, product, req.user._id, session);

      const layerConsumption = [];
      let movUnitCost = Number(unitCost) || Number(product.averageCost || product.purchasePrice || 0);
      let movTotalCost = 0;
      let movementQuantity = qty;

      if (type === 'entrada') {
        await kardex.receiveStock({
          clinicId: req.clinicId, product: product._id, warehouse: wh,
          quantity: qty, unitCost: movUnitCost, date: new Date(),
          sourceModel: 'Adjustment', userId: req.user._id,
        }, session);
        movTotalCost = kardex.round2(qty * movUnitCost);
      } else if (type === 'salida') {
        const issue = await kardex.issueStock({
          clinicId: req.clinicId, product: product._id, warehouse: wh,
          quantity: qty, allowNegative: false, unassignedOnly: !wh,
        }, session);
        movTotalCost = issue.totalCost;
        movUnitCost = qty > 0 ? kardex.round4(issue.totalCost / qty) : 0;
        for (const c of issue.consumption) layerConsumption.push({ layer: c.layerId, qty: c.qty, unitCost: c.unitCost });
      } else { // ajuste: fija el stock de la bodega (o "sin bodega") al valor indicado
        const curWh = await kardex.currentStock({ clinicId: req.clinicId, product: product._id, warehouse: wh, unassignedOnly: !wh }, session);
        const delta = kardex.round4(qty - curWh.qty);
        movementQuantity = delta;
        if (delta > 0) {
          await kardex.receiveStock({
            clinicId: req.clinicId, product: product._id, warehouse: wh,
            quantity: delta, unitCost: movUnitCost, date: new Date(),
            sourceModel: 'Adjustment', userId: req.user._id,
          }, session);
          movTotalCost = kardex.round2(delta * movUnitCost);
        } else if (delta < 0) {
          const issue = await kardex.issueStock({
            clinicId: req.clinicId, product: product._id, warehouse: wh,
            quantity: -delta, allowNegative: false, unassignedOnly: !wh,
          }, session);
          movTotalCost = issue.totalCost;
          for (const c of issue.consumption) layerConsumption.push({ layer: c.layerId, qty: c.qty, unitCost: c.unitCost });
        }
      }

      // El stock global y el costo promedio pasan a ser caché de las capas vivas.
      const cur = await kardex.currentStock({ clinicId: req.clinicId, product: product._id, warehouse: wh, unassignedOnly: !wh }, session);
      await require('../utils/inventoryStock').syncProductStock(product._id, session);

      const [movement] = await InventoryMovement.create([{
        clinic: req.clinicId,
        product: productId,
        type,
        warehouse: wh,
        quantity: movementQuantity,
        unitCost: movUnitCost,
        totalCost: movTotalCost,
        balanceAfter: cur.qty,
        layerConsumption,
        reason,
        reference,
        createdBy: req.user._id,
      }], { session });
      return movement._id;
    });

    const populated = await InventoryMovement.findById(movId)
      .populate('product', 'name code stock')
      .populate('warehouse toWarehouse', 'code name')
      .populate('createdBy', 'name');
    res.status(201).json(populated);
  } catch (error) {
    res.status(error.status || 500).json({ message: error.message || 'Error al crear movimiento' });
  }
};

/**
 * Inventario consolidado: agrupa por código de producto el stock de TODAS las
 * clínicas a las que el usuario tiene acceso (o todas las activas si es superadmin).
 * Devuelve también el desglose por clínica para cada producto.
 */
exports.getConsolidated = async (req, res) => {
  try {
    const Clinic = require('../models/Clinic');
    let clinicIds;
    // Solo las sucursales de la empresa activa: el inventario es de cada empresa.
    const empresa = new Set(sisterClinicsSync(req.clinicId).map(String));
    if (req.user.isSuperAdmin) {
      clinicIds = (await Clinic.find({ active: true }).select('_id')).map((c) => c._id);
    } else {
      clinicIds = (req.user.clinics || []).map((c) => c.clinic);
    }
    if (empresa.size) clinicIds = clinicIds.filter((id) => empresa.has(String(id)));
    if (!clinicIds.length) return res.json([]);

    const rows = await Product.aggregate([
      { $match: { clinic: { $in: clinicIds }, active: true } },
      {
        $group: {
          _id: '$code',
          name: { $first: '$name' },
          category: { $first: '$category' },
          unit: { $first: '$unit' },
          unlimited: { $first: '$unlimited' },
          totalStock: { $sum: '$stock' },
          minStockSum: { $sum: '$minStock' },
          avgSalePrice: { $avg: '$salePrice' },
          avgPurchasePrice: { $avg: '$purchasePrice' },
          totalValue: { $sum: { $multiply: ['$stock', { $ifNull: ['$averageCost', '$purchasePrice'] }] } },
          byClinic: {
            $push: {
              clinic: '$clinic',
              productId: '$_id',
              stock: '$stock',
              minStock: '$minStock',
              salePrice: '$salePrice',
              purchasePrice: '$purchasePrice',
              averageCost: '$averageCost',
            },
          },
        },
      },
      { $sort: { name: 1 } },
    ]);

    // Resolver nombres de clínicas (una sola consulta)
    const clinics = await Clinic.find({ _id: { $in: clinicIds } }).select('name');
    const cmap = Object.fromEntries(clinics.map((c) => [String(c._id), c.name]));
    for (const r of rows) {
      r.byClinic = r.byClinic.map((x) => ({ ...x, clinicName: cmap[String(x.clinic)] || '—' }));
    }
    res.json(rows);
  } catch (e) {
    res.status(500).json({ message: 'Error al obtener inventario consolidado', error: e.message });
  }
};
