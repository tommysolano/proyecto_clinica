/**
 * CAMBIAR UNA AMPOLLA/MOLÉCULA RECETADA POR OTRA (14-12-2026, pedido de la clínica).
 *
 * Al administrar un suero, enfermería puede reemplazar un componente recetado por otro
 * producto de la MISMA CATEGORÍA de inventario (p. ej. no hay stock de la recetada y hay otra
 * que funciona igual). Sin motivo obligatorio. No se agregan componentes: solo se cambian los
 * recetados. En el registro quedan las dos: lo recetado (`code`/`name`) y lo puesto
 * (`substitute`). Del inventario sale lo puesto; lo que el paciente pagó de la recetada lo
 * cubre (ver automaticCareApplication `coveredBy`).
 */
const mongoose = require('mongoose');
const Product = require('../models/Product');
const { filtroCatalogo } = require('../utils/catalogoEmpresa');

const idDe = (v) => (v ? String(v._id || v) : '');
const fail = (message, status = 400) => { throw Object.assign(new Error(message), { status }); };
const usable = { category: 'insumo', unlimited: { $ne: true }, active: { $ne: false }, disabled: { $ne: true } };

/** El producto recetado de un componente (por código, en el catálogo de la empresa). */
async function recetadoDe(clinicId, code) {
  if (!String(code || '').trim()) return null;
  return Product.findOne({ code: String(code).trim(), clinic: filtroCatalogo(clinicId), category: 'insumo' })
    .select('code name inventoryCategory').lean();
}

/** Opciones de reemplazo de cada componente recetado del ítem de receta. */
async function opciones(req) {
  const ClinicalRecord = require('../models/ClinicalRecord');
  const { patientId, followUpId, itemId } = req.params;
  const allowed = await require('../utils/saldoAFavor').sucursalesDelSaldo(req.clinicId);
  const record = await ClinicalRecord.findOne({ patient: patientId, clinic: { $in: allowed } }).select('followUps').lean();
  const fu = record?.followUps?.find((f) => idDe(f._id) === String(followUpId));
  const item = fu?.recetaItems?.find((i) => idDe(i._id) === String(itemId));
  if (!item) fail('Ítem de receta no encontrado', 404);
  const salida = [];
  for (const [index, c] of (item.serumComponents || []).entries()) {
    const original = await recetadoDe(req.clinicId, c.code);
    let lista = [];
    if (original?.inventoryCategory) {
      lista = await Product.find({ ...usable, clinic: filtroCatalogo(req.clinicId),
        inventoryCategory: original.inventoryCategory, _id: { $ne: original._id } })
        .select('code name stock').sort({ name: 1 }).limit(200).lean();
    }
    salida.push({ index, code: c.code || '', name: c.name || '',
      opciones: lista.map((p) => ({ _id: p._id, code: p.code || '', name: p.name, stock: Number(p.stock) || 0 })) });
  }
  return salida;
}

/**
 * Valida los cambios pedidos en la dosis (`componentes[i].substituteProduct`) y los deja como
 * `substitute: { product, code, name }`. Lanza 400 si el reemplazo no es válido.
 */
async function resolver({ clinicId, componentes }) {
  for (const c of componentes || []) {
    const pedido = c.substituteProduct;
    delete c.substituteProduct;
    if (!pedido || !(Number(c.quantityApplied) > 0)) continue;
    if (!mongoose.isValidObjectId(pedido)) fail(`Escoge una ampolla válida para reemplazar a «${c.name}».`);
    const sub = await Product.findOne({ _id: pedido, ...usable, clinic: filtroCatalogo(clinicId) })
      .select('code name inventoryCategory').lean();
    if (!sub) fail(`La ampolla escogida para reemplazar a «${c.name}» no está disponible en el inventario.`);
    const original = await recetadoDe(clinicId, c.code);
    if (original && idDe(original._id) === idDe(sub._id)) continue; // es la misma: no hay cambio
    if (original?.inventoryCategory && idDe(original.inventoryCategory) !== idDe(sub.inventoryCategory)) {
      fail(`«${sub.name}» no es de la misma categoría que «${c.name}». Escoge una de la misma categoría.`);
    }
    c.substitute = { product: sub._id, code: sub.code || '', name: sub.name };
  }
  return componentes;
}

module.exports = { opciones, resolver };
