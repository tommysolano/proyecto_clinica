const Supplier = require('../models/Supplier');

/** Busca el texto TAL CUAL se escribió: un RUC con guiones o un nombre con paréntesis no puede
 *  cambiar lo que se busca (ni reventar la expresión regular). */
const escaparRegex = (v) => String(v).trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

exports.list = async (req, res) => {
  const filter = { clinic: req.clinicId };
  if (req.query.q) {
    const rx = new RegExp(escaparRegex(req.query.q), 'i');
    filter.$or = [{ ruc: rx }, { razonSocial: rx }, { nombreComercial: rx }];
  }
  if (req.query.active !== undefined) filter.active = req.query.active === 'true';
  if (req.query.role) filter.roles = req.query.role;
  const { listPage, pageResult } = require('../utils/listPage');
  const paging = listPage(req.query);
  const q = Supplier.find(filter).populate('defaultExpenseAccount defaultPayableAccount', 'code name').sort({ razonSocial: 1, _id: 1 });
  // El buscador de cliente de Nueva Venta escribe letra a letra: sin tope traería el padrón entero.
  const lim = Math.min(parseInt(req.query.limit, 10) || 0, 500);
  if (paging) q.skip(paging.skip).limit(paging.limit);
  else if (lim) q.limit(lim);
  const [items, total] = await Promise.all([q.lean(), paging ? Supplier.countDocuments(filter) : null]);
  res.json(paging ? pageResult(items, total, paging) : items);
};

/**
 * Buscador de CLIENTES para el mostrador (Nueva Venta).
 *
 * Una persona registrada en Personas con el rol CLIENTE no aparecía en ninguna parte al vender:
 * el buscador de la venta solo miraba los PACIENTES, así que quien registraba a un cliente por
 * aquí no lo volvía a encontrar ni por nombre ni por cédula. Es un endpoint aparte —y no el
 * listado completo de Personas— porque el cajero solo necesita a quién facturar: devuelve los
 * datos del comprobante y nada de la ficha contable (cuentas, crédito, régimen).
 */
exports.searchClients = async (req, res) => {
  const filter = { clinic: req.clinicId, roles: 'CLIENTE', active: true };
  const q = String(req.query.q || '').trim();
  if (q) {
    const rx = new RegExp(escaparRegex(q), 'i');
    filter.$or = [{ ruc: rx }, { razonSocial: rx }, { nombreComercial: rx }];
  }
  const limite = Math.min(parseInt(req.query.limit, 10) || 15, 50);
  const items = await Supplier.find(filter)
    .select('ruc tipoIdentificacion razonSocial nombreComercial email phone address')
    .sort({ razonSocial: 1 })
    .limit(limite * 3)
    .lean();
  // UNA PERSONA, UNA FILA (nov-2026): quien ya es paciente (misma cédula, o RUC = cédula
  // + 001) sale en el buscador como paciente, no también como «Cliente». Los pacientes son
  // de toda la organización: no se filtra por sucursal.
  const { candidatas } = require('../utils/pacientePorCedula');
  const Patient = require('../models/Patient');
  const ids = [...new Set(items.flatMap((s) => candidatas(s.ruc)))];
  const yaPacientes = new Set(ids.length
    ? (await Patient.find({ cedula: { $in: ids } }).distinct('cedula')).map(String)
    : []);
  res.json(items.filter((s) => !candidatas(s.ruc).some((c) => yaPacientes.has(c))).slice(0, limite));
};

exports.get = async (req, res) => {
  const s = await Supplier.findOne({ _id: req.params.id, clinic: req.clinicId });
  if (!s) return res.status(404).json({ message: 'No encontrado' });
  res.json(s);
};

/**
 * FICHA DEL PROVEEDOR (nov-2026, pedido del contador): todo lo que el sistema tiene de una
 * persona/proveedor en una sola vista —la abre el RUC en la lista de Personas, en otra
 * pestaña—: sus datos, régimen tributario y cuentas por defecto; compras, saldo por pagar,
 * pagos y retenciones; y, si también es CLIENTE, las ventas hechas a su identificación.
 *
 * Los documentos se filtran por las SUCURSALES del alcance contable, no por centro de costo:
 * una retención o un pago sin centro no puede desaparecer de la ficha por el selector «CC».
 */
exports.ficha = async (req, res) => {
  try {
    const mongoose = require('mongoose');
    if (!mongoose.isValidObjectId(req.params.id)) return res.status(400).json({ message: 'Identificador inválido' });
    const s = await Supplier.findOne({ _id: req.params.id, clinic: req.clinicId })
      .populate('defaultExpenseAccount', 'code name')
      .populate('defaultPayableAccount', 'code name')
      .lean();
    if (!s) return res.status(404).json({ message: 'No encontrado' });

    const PurchaseInvoice = require('../models/PurchaseInvoice');
    const Payable = require('../models/Payable');
    const Payment = require('../models/Payment');
    const RetentionVoucher = require('../models/RetentionVoucher');
    const Sale = require('../models/Sale');
    const { scopedDocuments } = require('../services/scopedDocuments');
    const alcance = scopedDocuments(req);
    const sucursales = alcance.clinic
      ? { clinic: alcance.clinic }
      : { clinic: { $in: (alcance.$or || []).map((o) => o.clinic).filter(Boolean) } };
    const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

    const compras = await PurchaseInvoice.find({ ...sucursales, supplier: s._id })
      .select('docType serie estab ptoEmi secuencial fechaEmision fechaVencimiento total retentionTotal balance status autorizacion retentionNumber')
      .sort({ fechaEmision: -1 }).limit(500).lean();
    const compraIds = compras.map((c) => c._id);
    const [porPagar, pagos, retenciones] = await Promise.all([
      Payable.find({ ...sucursales, 'party.ref': s._id, status: { $in: ['ABIERTO', 'PARCIAL'] } })
        .select('docType number issueDate dueDate total applied balance sourceModel sourceRef').sort({ issueDate: 1 }).lean(),
      Payment.find({
        ...sucursales, type: 'PAGO', status: { $ne: 'ANULADO' },
        $or: [{ partyModel: 'Supplier', partyRef: s._id }, { 'applications.docRef': { $in: compraIds } }],
      }).select('number date method total reference checkNumber applications.docNumber').sort({ date: -1 }).limit(300).lean(),
      RetentionVoucher.find({ supplier: s._id, purchaseInvoice: { $in: compraIds } })
        .select('serie fechaEmision periodoFiscal purchaseSerie totalRetenido estado').sort({ fechaEmision: -1 }).limit(300).lean(),
    ]);

    // Si también es CLIENTE: ventas a su identificación (RUC o la cédula dentro del RUC).
    let ventas = [];
    if ((s.roles || []).includes('CLIENTE')) {
      const ids = [...new Set([s.ruc, String(s.ruc || '').slice(0, 10)].filter((x) => x && x.length >= 10))];
      ventas = await Sale.find({ ...sucursales, clientCedula: { $in: ids } })
        .select('saleNumber date total balance status paymentMethod invoice')
        .populate('invoice', 'estab ptoEmi secuencial estado')
        .sort({ date: -1 }).limit(200).lean();
    }

    const vigentes = compras.filter((c) => c.status !== 'ANULADA');
    const hoy = Date.now();
    res.json({
      supplier: s,
      resumen: {
        compras: vigentes.length,
        totalComprado: r2(vigentes.reduce((n, c) => n + (c.total || 0), 0)),
        porPagar: r2(porPagar.reduce((n, p) => n + (p.balance || 0), 0)),
        vencido: r2(porPagar.filter((p) => p.dueDate && new Date(p.dueDate) < hoy).reduce((n, p) => n + (p.balance || 0), 0)),
        totalPagado: r2(pagos.reduce((n, p) => n + (p.total || 0), 0)),
        totalRetenido: r2(retenciones.filter((x) => x.estado !== 'ANULADO').reduce((n, x) => n + (x.totalRetenido || 0), 0)),
        ultimaCompra: vigentes[0]?.fechaEmision || null,
        ventas: ventas.filter((v) => v.status !== 'anulada').length,
        totalVendido: r2(ventas.filter((v) => v.status !== 'anulada').reduce((n, v) => n + (v.total || 0), 0)),
      },
      compras,
      porPagar,
      pagos,
      retenciones,
      ventas,
    });
  } catch (e) {
    res.status(500).json({ message: 'Error al cargar la ficha', error: e.message });
  }
};

/**
 * Respuesta cuando la identificación ya está registrada. La unicidad la garantiza el índice
 * { clinic, ruc }; aquí solo se traduce su error: el E11000 crudo no le decía al usuario que la
 * persona YA existía (caso real: un segundo clic en «Guardar» con el primero ya registrado).
 */
async function responderError(res, e, clinicId, ruc) {
  if (e.code !== 11000) return res.status(400).json({ message: e.message });
  const id = String(ruc || '').trim();
  const existente = await Supplier.findOne({ clinic: clinicId, ruc: id })
    .select('razonSocial active').lean().catch(() => null);
  const quien = existente ? `: ${existente.razonSocial}${existente.active === false ? ' (inactiva)' : ''}` : '';
  return res.status(409).json({
    code: 'PERSONA_DUPLICADA',
    message: `Ya hay una persona registrada con la identificación ${id}${quien}. Búscala en la lista y edítala; no hace falta crearla de nuevo.`,
  });
}

exports.create = async (req, res) => {
  try {
    const data = { ...req.body, clinic: req.clinicId };
    const s = await Supplier.create(data);
    res.status(201).json(s);
  } catch (e) { await responderError(res, e, req.clinicId, req.body?.ruc); }
};

exports.update = async (req, res) => {
  try {
    const s = await Supplier.findOne({ _id: req.params.id, clinic: req.clinicId });
    if (!s) return res.status(404).json({ message: 'No encontrado' });
    Object.assign(s, req.body);
    await s.save();
    res.json(s);
  } catch (e) { await responderError(res, e, req.clinicId, req.body?.ruc); }
};

exports.remove = async (req, res) => {
  const s = await Supplier.findOne({ _id: req.params.id, clinic: req.clinicId });
  if (!s) return res.status(404).json({ message: 'No encontrado' });
  await s.deleteOne();
  res.json({ message: 'Eliminado' });
};
