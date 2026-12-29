const Sale = require('../models/Sale');
const Clinic = require('../models/Clinic');
const Product = require('../models/Product');
const CreditCard = require('../models/CreditCard');
const InventoryMovement = require('../models/InventoryMovement');
const Discount = require('../models/Discount');
const Treatment = require('../models/Treatment');
const DeferredIncome = require('../models/DeferredIncome');
const { createEntry, reverseEntry, runInTransaction, assertPeriodOpen } = require('../utils/accounting');
const { getAccount } = require('../utils/accountMap');
const { openReceivable, applyToReceivable, voidReceivable } = require('../utils/subledger');
const kardex = require('../utils/kardex');
const { createResolver, auditarDiferencias } = require('../services/costCenterPolicy');
const { calculateSaleLine, summarizeSaleTaxes } = require('../utils/tax');
const { assertNotPastDocumentDate } = require('../utils/fiscalDocumentDate');
const { invoiceDate } = require('../utils/dates');
const { emitToClinic } = require('../realtime');
const { puntoDelUsuario, assertCajaAbiertaParaFacturar, assertHabilitadoConPunto } = require('../services/puntoEmision');
const { scopedDocuments } = require('../services/scopedDocuments');

/**
 * Precio unitario de una línea de venta.
 *
 * Un producto puede tener VARIOS precios de venta (`salePrices[]`: público, corporativo,
 * promoción…) de los cuales uno está activo y es el que refleja `salePrice`. El cajero puede
 * elegir otro al vender, indicando `priceName` (preferido) o `unitPrice`.
 *
 * El precio se VALIDA contra la lista del producto. Si se aceptara cualquier `unitPrice` que
 * llegue en el body, cualquiera con acceso al navegador podría facturar al precio que quisiera:
 * la lista de precios dejaría de ser una política y pasaría a ser una sugerencia.
 *
 * Productos sin lista (los anteriores a esta función) siguen funcionando: su único precio
 * válido es `salePrice`.
 */
function resolveUnitPrice(product, item) {
  // (Nov-2026: se quitó el «precio variable»; el precio sale siempre de la lista.)
  const lista = Array.isArray(product.salePrices) && product.salePrices.length
    ? product.salePrices
    : [{ name: 'General', price: Number(product.salePrice) || 0, active: true }];

  // 1) Por nombre de precio: es lo que manda la UI y no depende de redondeos.
  if (item.priceName) {
    const coincidencias = lista.filter((p) => String(p.name) === String(item.priceName));
    if (!coincidencias.length) {
      throw Object.assign(
        new Error(`El precio "${item.priceName}" no existe en la lista de "${product.name}"`),
        { status: 400 }
      );
    }
    // Si hay nombres repetidos, el importe distingue la opcion y debe pertenecer a ese nombre.
    if (coincidencias.length > 1 && item.unitPrice !== undefined && item.unitPrice !== null && item.unitPrice !== '') {
      const pedido = Number(item.unitPrice);
      const elegido = coincidencias.find((p) => Number.isFinite(pedido) && Math.abs(Number(p.price) - pedido) < 0.005);
      if (!elegido) throw Object.assign(new Error(`El precio elegido para "${product.name}" ya no esta disponible`), { status: 400 });
      return Number(elegido.price);
    }
    return Number(coincidencias[0].price);
  }

  // 2) Por importe: se admite solo si coincide con alguno de la lista.
  if (item.unitPrice !== undefined && item.unitPrice !== null && item.unitPrice !== '') {
    const pedido = +Number(item.unitPrice).toFixed(2);
    if (!Number.isFinite(pedido)) {
      throw Object.assign(new Error(`Precio inválido para "${product.name}"`), { status: 400 });
    }
    const existe = lista.some((p) => Math.abs(+Number(p.price).toFixed(2) - pedido) < 0.005);
    if (!existe) {
      const opciones = lista.map((p) => `${p.name} $${Number(p.price).toFixed(2)}`).join(', ');
      throw Object.assign(
        new Error(`El precio $${pedido.toFixed(2)} no está en la lista de "${product.name}". Precios disponibles: ${opciones}`),
        { status: 400 }
      );
    }
    return pedido;
  }

  // 3) Sin indicación: el precio activo.
  return Number(product.salePrice) || 0;
}
exports._resolveUnitPrice = resolveUnitPrice;

exports.previewDiscounts = async (req, res) => {
  try {
    const items = Array.isArray(req.body.items) ? req.body.items : [];
    if (!items.length) return res.json({ items: [] });
    const ids = [...new Set(items.map((i) => String(i.product)))];
    const products = await Product.find({ _id: { $in: ids }, clinic: require('../utils/catalogoEmpresa').filtroCatalogo(req.clinicId), active: true, disabled: { $ne: true } });
    if (products.length !== ids.length) return res.status(400).json({ message: 'Algún producto no existe, está inactivo o inhabilitado para facturar.' });
    await require('../services/saleAppointmentLinks').validateLinks(req, items, new Map(products.map((p) => [String(p._id), p])), null);
    const result = await require('../services/saleDiscounts').calculateDiscounts({
      clinicId: req.clinicId, patientId: req.body.patient || null, items,
      products: new Map(products.map((p) => [String(p._id), p])), priceOf: resolveUnitPrice,
    });
    return res.json({ items: result });
  } catch (e) { return res.status(e.status || 500).json({ message: e.message }); }
};

exports.getSales = async (req, res) => {
  try {
    const { startDate, endDate, status, patient, product, client, page = 1, limit = 20 } = req.query;
    const query = scopedDocuments(req);

    if (startDate && endDate) {
      query.createdAt = { $gte: new Date(startDate), $lte: new Date(endDate) };
    }
    if (status) query.status = status;
    if (patient) query.patient = patient;
    // Filtro por cliente (29-10-2026): igual que la agenda, POR PALABRAS SUELTAS, sin tildes
    // y en cualquier orden (utils/nameSearch): «cesar guatumillo» encuentra a «GUATUMILLO
    // VALLEJO CESAR DANIEL». Antes era la expresión del texto tal cual y había que escribir
    // el nombre exacto. Busca a quién se facturó (nombre/cédula) y al paciente de la venta
    // (nombre, cédula o teléfono), que puede ser otra persona.
    if (client && String(client).trim()) {
      const { nameSearchFilter } = require('../utils/nameSearch');
      const { phoneSearchRegex } = require('../utils/phoneNormalize');
      const Patient = require('../models/Patient');
      const term = String(client).trim();
      const telefono = phoneSearchRegex(term);
      const porNombrePaciente = nameSearchFilter(term, ['firstName', 'lastName', 'cedula', 'identificationAliases']);
      const altPaciente = [
        ...(porNombrePaciente ? [porNombrePaciente] : []),
        ...(telefono ? [{ phone: telefono }, { whatsapp: telefono }, { otherPhones: telefono }] : []),
      ];
      // Sin filtrar al paciente por sucursal: las VENTAS ya van recortadas por `scopedDocuments`.
      const pacientes = altPaciente.length
        ? await Patient.find({ $or: altPaciente }).select('_id').limit(500).lean()
        : [];
      const porComprador = nameSearchFilter(term, ['clientName', 'clientCedula']);
      const alternativas = [
        ...(porComprador ? [porComprador] : []),
        ...(telefono ? [{ clientPhone: telefono }] : []),
        ...(pacientes.length ? [{ patient: { $in: pacientes.map((p) => p._id) } }] : []),
      ];
      // Texto de solo signos: no casa nada (un `$or: []` lo rechaza mongo).
      query.$and = [...(query.$and || []), alternativas.length ? { $or: alternativas } : { _id: null }];
    }
    // Filtro por producto/servicio: solo trae ventas que contengan ese producto.
    if (product) query['items.product'] = product;
    // El cajero ve solo lo suyo: lo que registró, cobró o facturó él.
    const delCajero = await require('../utils/soloDelCajero').filtroVentasDelCajero(req);
    if (delCajero) query.$and = [...(query.$and || []), delCajero];

    const sales = await Sale.find(query)
      .populate('patient', 'firstName lastName cedula')
      .populate('createdBy', 'name email')
      .populate('invoice', 'estado claveAcceso secuencial estab ptoEmi')
      .sort({ createdAt: -1 })
      .skip((page - 1) * limit)
      .limit(parseInt(limit));

    const total = await Sale.countDocuments(query);

    res.json({
      sales,
      total,
      pages: Math.ceil(total / limit),
      currentPage: parseInt(page),
    });
  } catch (error) {
    res.status(500).json({ message: 'Error al obtener ventas', error: error.message });
  }
};

exports.getSale = async (req, res) => {
  try {
    const sale = await Sale.findOne({ _id: req.params.id, ...scopedDocuments(req) })
      .populate('patient', 'firstName lastName cedula address phone email')
      .populate('items.product', 'name code')
      .populate('createdBy', 'name')
      .populate('callCenter', 'name')
      .populate('doctor', 'name')
      .populate('nurse', 'name')
      .populate('recommendedBy', 'name')
      .populate('items.recommendedBy', 'name')
      .populate('bankAccount', 'name bank')
      .populate('creditCard', 'name brand')
      .populate('invoice');

    if (!sale) return res.status(404).json({ message: 'Venta no encontrada' });
    res.json(sale);
  } catch (error) {
    res.status(500).json({ message: 'Error al obtener venta' });
  }
};

/**
 * DETALLE COMPLETO de una venta y su factura (página «Detalle de factura», nov-2026).
 *
 * Contabilidad necesitaba ver de una vez QUÉ se vendió, CÓMO se pagó (cada método del pago
 * dividido, con el banco, la tarjeta, el lote/voucher…), la factura con su bitácora del SRI,
 * los cobros posteriores de un saldo a crédito y las notas de crédito. Antes eso estaba
 * repartido entre la pestaña Ventas y el modal de Facturas.
 *
 * `:id` puede ser el de la VENTA o el de la FACTURA (los enlaces de Facturas, reportes y
 * libro mayor apuntan a uno u otro): si no es una venta, se busca la factura y se usa su venta.
 */
exports.getSaleDetail = async (req, res) => {
  try {
    const Invoice = require('../models/Invoice');
    const Payment = require('../models/Payment');
    const CreditDebitNote = require('../models/CreditDebitNote');
    const mongoose = require('mongoose');
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) return res.status(404).json({ message: 'Venta no encontrada' });

    let saleId = req.params.id;
    let facturaSuelta = null;
    if (!(await Sale.exists({ _id: saleId, ...scopedDocuments(req) }))) {
      facturaSuelta = await Invoice.findOne({ _id: req.params.id, ...scopedDocuments(req) })
        .select('-xmlFirmado -xmlAutorizado -xmlAnulacion').populate('puntoEmision', 'establecimiento codigo nombre').lean();
      if (!facturaSuelta) return res.status(404).json({ message: 'Venta o factura no encontrada' });
      saleId = facturaSuelta.sale;
    }

    const sale = saleId ? await Sale.findOne({ _id: saleId })
      .populate('patient', 'firstName lastName cedula address phone email')
      .populate('items.product', 'name code category categoria')
      .populate('items.warehouse', 'name')
      .populate('items.linkedItems.warehouse', 'name')
      .populate('createdBy', 'name').populate('cashier', 'name').populate('callCenter', 'name')
      .populate('doctor', 'name').populate('nurse', 'name').populate('recommendedBy', 'name')
      .populate('items.recommendedBy', 'name')
      .populate('bankAccount', 'name bank accountNumber').populate('creditCard', 'name brand type')
      .populate('payments.bankAccount', 'name bank accountNumber')
      .populate('payments.creditCard', 'name brand type')
      .populate('warehouse', 'name').populate('costCenter', 'code name')
      .populate('puntoEmision', 'establecimiento codigo nombre')
      .populate('appointment', 'date startTime status')
      .lean() : null;

    // Todas las facturas de la venta (una no autorizada y su reemisión, por ejemplo).
    const facturas = sale
      ? await Invoice.find({ sale: sale._id }).select('-xmlFirmado -xmlAutorizado -xmlAnulacion')
        .populate('puntoEmision', 'establecimiento codigo nombre').populate('anuladaBy', 'name')
        .sort({ createdAt: 1 }).lean()
      : [facturaSuelta];
    const invoiceIds = facturas.map((f) => f._id);

    // Cobros posteriores (saldo a crédito) aplicados a la venta o a su factura.
    const cobros = sale || invoiceIds.length ? await Payment.find({
      type: 'COBRO',
      applications: { $elemMatch: { $or: [
        ...(sale ? [{ docModel: 'Sale', docRef: sale._id }] : []),
        { docModel: 'Invoice', docRef: { $in: invoiceIds } },
      ] } },
    }).populate('bankAccount', 'name bank accountNumber').populate('createdBy', 'name').sort({ date: 1 }).lean() : [];
    const ids = new Set([String(sale?._id || ''), ...invoiceIds.map(String)]);
    const cobrosVista = cobros.map((p) => ({
      _id: p._id, number: p.number, date: p.date, method: p.method, status: p.status,
      bankAccount: p.bankAccount, reference: p.reference, checkNumber: p.checkNumber,
      createdBy: p.createdBy?.name || '', total: p.total,
      amount: (p.applications || []).filter((a) => ids.has(String(a.docRef))).reduce((s, a) => s + (Number(a.amount) || 0), 0),
    }));

    const notas = invoiceIds.length ? await CreditDebitNote.find({ refModel: 'Invoice', refDoc: { $in: invoiceIds } })
      .select('kind direction estab ptoEmi secuencial serie fechaEmision motivo subtotal iva total estado status refDoc')
      .sort({ fechaEmision: 1 }).lean() : [];

    res.json({ sale, invoices: facturas, cobros: cobrosVista, notas });
  } catch (error) {
    console.error('[sales/detalle]', error);
    res.status(500).json({ message: 'Error al obtener el detalle de la venta' });
  }
};

/**
 * Crea una venta. Valida stock por ítem (no permite si stock insuficiente para
 * productos no-servicio) y descuenta de forma atómica usando $inc condicional.
 */
exports.createSale = async (req, res) => {
  // Idempotencia: clave provista por el cliente para evitar ventas duplicadas
  // por doble-submit / reintento de red. Declarada fuera del try para usarla en el catch.
  const idempotencyKey = (req.body.idempotencyKey || '').trim() || null;
  try {
    const {
      items,
      patient: patientBody,
      clientName,
      clientCedula,
      clientEmail,
      clientPhone,
      clientAddress,
      paymentMethod,
      notes,
    } = req.body;
    // Motivo del descuento / comentario del cobro: uno por venta, no por línea.
    const discountReason = String(req.body.discountReason || '').trim().slice(0, 1000);
    // «No aplica» del campo «Recomendado por» llega como marca, no como usuario.
    if (req.body.recommendedBy === 'NO_APLICA') { req.body.recommendedBy = null; req.body.recommendedByNoAplica = true; }

    if (!Array.isArray(items) || items.length === 0) {
      return res.status(400).json({ message: 'Debe agregar al menos un ítem' });
    }
    // Sin paciente elegido pero facturando a la cédula/RUC de un paciente: es esa persona
    // (utils/pacientePorCedula). Así la venta queda en su historia igual que desde la cita.
    let patient = patientBody
      || (await require('../utils/pacientePorCedula').pacientePorCedula(clientCedula))
      || null;
    if (patient && !patientBody) req.body.patient = String(patient);

    /**
     * COBRAR UNA CITA = FACTURA DESDE LA AGENDA (oct-2026, en prueba). Solo quien
     * tiene `User.canBill` (lo enciende el super admin) registra ventas enlazadas
     * a una cita; y la cita tiene que existir y ser de una sucursal que ve.
     */
    if (items.some((item) => item.appointment) && !patient && !req.body.appointment) {
      return res.status(400).json({ message: 'Selecciona al paciente principal de la venta antes de vincular otras citas.' });
    }
    let appointmentToCharge = null;
    if (req.body.appointment) {
      if (!req.user?.isSuperAdmin && !req.user?.canBill) {
        return res.status(403).json({
          message: 'No tienes habilitada la facturación desde la agenda. La activa el super administrador en Configuración.',
          code: 'BILLING_DISABLED',
        });
      }
      const Appointment = require('../models/Appointment');
      const { sucursalesVisibles } = require('../utils/clinicScope');
      const cita = await Appointment.findById(req.body.appointment).select('clinic patient').lean();
      const visibles = sucursalesVisibles(req);
      if (!cita || (visibles !== null && !visibles.some((c) => String(c) === String(cita.clinic)))) {
        return res.status(404).json({ message: 'La cita a cobrar no existe o no es de tu sucursal' });
      }
      // El receptor fiscal puede ser otra persona; el paciente atendido lo define la cita.
      if (patientBody && String(patientBody) !== String(cita.patient)) {
        return res.status(400).json({ message: 'El paciente del cobro debe ser el de la cita. Los datos de la factura pueden ser de otra persona.' });
      }
      patient = cita.patient;
      req.body.patient = String(cita.patient);
      appointmentToCharge = cita;
      if (req.body.recommendedBy) {
        const recommender = await require('../services/purchaseRecommenders')
          .findRecommender(cita.clinic, req.body.recommendedBy);
        if (!recommender) {
          return res.status(400).json({ message: 'El profesional que recomendó la compra no es válido' });
        }
      }
    }

    // IDENTIFICACIÓN OBLIGATORIA del comprador. Ninguna venta puede quedar sin cédula, RUC o
    // pasaporte: el ATS y el anexo de ventas del SRI la exigen, y sin ella no hay a quién
    // cobrarle si la venta queda a crédito.
    //
    // El caso real era el cajero BORRANDO el campo (que viene con Consumidor Final por
    // defecto): mongoose no aplica el valor por defecto a una cadena vacía, así que la venta
    // se guardaba con la identificación en blanco. Un campo vacío o con basura se rechaza;
    // si no viene el campo en absoluto, se factura a Consumidor Final, que es una
    // identificación válida (9999999999999) y no una venta sin identificar.
    const CONSUMIDOR_FINAL = '9999999999999';
    const cedulaVenta = clientCedula === undefined || clientCedula === null
      ? CONSUMIDOR_FINAL
      : String(clientCedula).trim();
    if (!cedulaVenta) {
      return res.status(400).json({
        message: 'Falta la cédula, RUC o pasaporte del cliente. Si no lo identifica, use Consumidor Final (9999999999999).',
      });
    }
    if (cedulaVenta.length < 5) {
      return res.status(400).json({
        message: `«${cedulaVenta}» no es una cédula, RUC ni pasaporte válido. Use Consumidor Final (9999999999999) si no identifica al comprador.`,
      });
    }

    // Si el cliente reenvía la misma operación, devolvemos la venta ya creada.
    if (idempotencyKey) {
      const existingSale = await Sale.findOne({ clinic: req.clinicId, idempotencyKey })
        .populate('patient', 'firstName lastName cedula')
        .populate('createdBy', 'name');
      if (existingSale) return res.status(200).json(existingSale);
    }

    // Ciudad y zona del cliente: texto libre. El listado de zonas de Guayaquil solo sugiere;
    // desde el 30-10-2026 una zona fuera de él ya no bloquea el cobro (pedido de la clínica).
    const clientCity = (req.body.clientCity || 'Guayaquil').trim();
    const clientZone = (req.body.clientZone || '').trim();

    // RECETA COBRADA (nov-2026): la venta se hace con la receta de un seguimiento del paciente.
    // Queda el doctor que la recetó y deja de ofrecerse en «Recetas del paciente».
    //
    // VARIAS RECETAS (dic-2026): llegan en `recetaFollowUps` y cada línea que salió de una
    // receta trae su `recetaFollowUp`. Esa línea es del doctor que escribió la receta: lo fija
    // el servidor, no lo que mande la pantalla (el cajero no cambia quién recetó).
    const fusPedidos = [...new Set([
      ...(Array.isArray(req.body.recetaFollowUps) ? req.body.recetaFollowUps : []),
      req.body.recetaFollowUp,
      ...items.map((it) => it?.recetaFollowUp),
    ].filter(Boolean).map(String))];
    const recetasCobradas = [];
    for (const fu of fusPedidos) {
      const r = await require('../services/pendientesDelPaciente').recetaParaVenta(patient, fu);
      if (!r) return res.status(400).json({ message: 'La receta escogida no es de este paciente. Vuelve a escogerla.' });
      recetasCobradas.push(r);
    }
    const recetaCobrada = recetasCobradas[0] || null;
    const doctorDeReceta = new Map(recetasCobradas.map((r) => [String(r.followUp), r.doctor || null]));

    // RECOMENDADO POR, POR LÍNEA. Solo cuando la pantalla lo manda por línea (o hay líneas de
    // receta); si no, como siempre: el de la venta para todo.
    const porLinea = items.some((it) => it && (it.recetaFollowUp || it.recommendedBy));
    const recomendadoLinea = items.map((it) => {
      if (!porLinea) return null;
      if (it.recetaFollowUp) {
        return { recommendedBy: doctorDeReceta.get(String(it.recetaFollowUp)) || null, recommendedByNoAplica: false, recetaFollowUp: it.recetaFollowUp };
      }
      if (it.recommendedBy === 'NO_APLICA') return { recommendedBy: null, recommendedByNoAplica: true };
      if (it.recommendedBy) {
        if (!require('mongoose').isValidObjectId(it.recommendedBy)) return { invalido: true };
        return { recommendedBy: it.recommendedBy, recommendedByNoAplica: false };
      }
      // Línea sin dato: hereda el de la venta.
      return req.body.recommendedBy
        ? { recommendedBy: req.body.recommendedBy, recommendedByNoAplica: false }
        : { recommendedBy: null, recommendedByNoAplica: !!req.body.recommendedByNoAplica };
    });
    if (recomendadoLinea.some((r) => r?.invalido)) {
      return res.status(400).json({ message: 'El profesional que recomendó un producto no es válido' });
    }
    if (porLinea) {
      // La venta queda con quien recomendó: si es uno solo, ese; si son varios, el primero
      // (las líneas dicen el resto). Nadie en ninguna línea = «No aplica».
      const quienes = [...new Set(recomendadoLinea.map((r) => r.recommendedBy).filter(Boolean).map(String))];
      req.body.recommendedBy = quienes[0] || null;
      req.body.recommendedByNoAplica = !quienes.length;
      if (appointmentToCharge) {
        const { findRecommender } = require('../services/purchaseRecommenders');
        const elegidos = [...new Set(recomendadoLinea
          .filter((r, i) => !items[i].recetaFollowUp && r.recommendedBy)
          .map((r) => String(r.recommendedBy)))];
        for (const u of elegidos) {
          if (!(await findRecommender(appointmentToCharge.clinic, u))) {
            return res.status(400).json({ message: 'El profesional que recomendó la compra no es válido' });
          }
        }
      }
    }

    {
      const saleWarnings = [];
      // Caja (punto de venta) de quien registra: su cierre de caja cuenta esta venta.
      const puntoVenta = await puntoDelUsuario(req.clinicId, req.user._id);
      // Quien factura electrónicamente (tiene punto) no cobra con la caja cerrada. Y quien está
      // habilitado para facturar (canBill) pero no tiene punto, no cobra en absoluto (nov-2026).
      try {
        if (!puntoVenta && req.user?.canBill) await assertHabilitadoConPunto(req.clinicId, req.user);
        await assertCajaAbiertaParaFacturar(req.clinicId, req.user._id, puntoVenta);
      } catch (e) {
        return res.status(e.status || 409).json({ message: e.message, code: e.code });
      }
      await require('../services/saleInvoice').prepareSaleInvoiceStorage();
      const txSaleId = await runInTransaction(async (session) => {
        saleWarnings.length = 0; // idempotente ante reintentos de la transacción
        let previousAppointmentSales = [];
        const linkService = require('../services/saleAppointmentLinks');
        const linkedAppointments = await linkService.validateLinks(req, items, new Map(
          (await Product.find({ _id: { $in: items.map((i) => i.product) } }).session(session).lean()).map((p) => [String(p._id), p])
        ), session);
        if (appointmentToCharge) linkedAppointments.set(String(appointmentToCharge._id), appointmentToCharge);
        for (const cita of [...linkedAppointments.values()].sort((a, b) => String(a._id).localeCompare(String(b._id)))) {
          const claim = await require('../models/Appointment').updateOne(
            { _id: cita._id, patient: cita.patient }, { $inc: { billingRevision: 1 } }, { session }
          );
          if (!claim.matchedCount) throw Object.assign(new Error('La cita cambi?. Vuelve a abrir el cobro.'), { status: 409 });
          const previous = await Sale.find({ ...linkService.appointmentQuery([cita._id]), status: 'completada' })
            .select('_id saleNumber total createdAt items appointment').session(session).lean();
          previousAppointmentSales.push(...previous.map((v) => v._id));
          if (previous.length && req.body.additionalChargeConfirmed !== true) {
            throw Object.assign(new Error('Una de las citas ya tiene cobros registrados. Revisa y confirma el cobro adicional.'), {
              status: 409, payload: { code: 'APPOINTMENT_ALREADY_CHARGED', cobro: require('../services/appointmentCharges').summarizeAppointmentSales(linkService.salesByAppointment(previous, [cita._id])) },
            });
          }
        }
        previousAppointmentSales = [...new Set(previousAppointmentSales.map(String))];
        if (idempotencyKey) {
          const existing = await Sale.findOne({ clinic: req.clinicId, idempotencyKey }).select('_id').session(session).lean();
          if (existing) throw Object.assign(new Error('Este cobro ya fue registrado'), { code: 'IDEMPOTENT_SALE' });
        }
        const saleDate = req.body.date ? new Date(req.body.date) : new Date();
        // Una VENTA no se registra con fecha pasada: el comprobante lo emitimos nosotros y su
        // factura electrónica se emite hoy (el SRI rechaza una emisión atrasada). Registrar la
        // venta ayer y facturarla hoy dejaría la venta y su factura en meses distintos.
        // La regla contraria rige en COMPRAS: allí la fecha es la del comprobante del proveedor.
        assertNotPastDocumentDate(saleDate, { label: 'la venta' });
        await assertPeriodOpen(req.clinicId, saleDate, { session });

        const txProductIds = [...new Set(items.map((i) => String(i.product)))];
        // Catálogo compartido: el producto se resuelve por _id en toda la organización
        // (no por la sucursal dueña). El stock, en cambio, se descuenta por sucursal.
        // Se puebla la categoría contable: es la fuente principal de las cuentas del
        // asiento (ingreso por venta, costo de venta e inventario), igual que en compras.
        const txProducts = await Product.find({
          _id: { $in: txProductIds },
          clinic: require('../utils/catalogoEmpresa').filtroCatalogo(req.clinicId),
          active: true,
          disabled: { $ne: true },
        }).populate('inventoryCategory').session(session);
        if (txProducts.length !== txProductIds.length) {
          throw Object.assign(new Error('Algún producto no existe, está inactivo o inhabilitado para facturar.'), { status: 400 });
        }

        const txProductMap = new Map(txProducts.map((p) => [String(p._id), p]));
        const billingPolicies = await require('../services/applicationBilling').validate({ items, patient, clinicId: req.clinicId, session });
        for (const item of items) if ((item.applicationIds || []).length) {
          const p = txProductMap.get(String(item.product));
          if (p?.applicationConfig?.mode !== 'application' && Number(item.quantity) !== item.applicationIds.length) throw Object.assign(new Error('Para un servicio cuya configuracion cambio, cobra solo las aplicaciones seleccionadas en esta linea.'), { status: 400 });
          if (p?.category !== 'servicio' || (p.packageSessions || []).length) throw Object.assign(new Error('Selecciona el servicio individual configurado para esta atencion.'), { status: 400 });
        }
        const childIds = txProducts.flatMap((p) => [...(p.packageSessions || []), ...(p.programServices || [])].map((c) => c.product));
        const applicationChildren = new Set((childIds.length ? await Product.find({ _id: { $in: childIds }, clinic: require('../utils/catalogoEmpresa').filtroCatalogo(req.clinicId), 'applicationConfig.mode': 'application' }).select('_id').session(session) : []).map((p) => String(p._id)));
        for (const p of txProducts) if ([...(p.packageSessions || []), ...(p.programServices || [])].some((c) => applicationChildren.has(String(c.product)))) {
          if (!patient) throw Object.assign(new Error('Selecciona al paciente para las sesiones de este paquete.'), { status: 400 });
          if (p.includedComponents?.enabled || (p.linkedItems || []).length || (p.serviceItems || []).length) throw Object.assign(new Error('Este paquete incluye servicios que consumen al aplicar. Configura sus materiales en cada servicio individual y retira los vinculados del paquete para evitar consumos duplicados.'), { status: 400 });
        }
        const txIsUnlimited = (p) => p.unlimited === true || p.category === 'servicio';

        /**
         * ¿SE LO LLEVA? E ÍTEMS VINCULADOS (oct-2026, ver utils/itemsDelPaciente).
         *  · Un ítem físico de un paciente se lo lleva ('llevado', sale del inventario)
         *    o lo deja para aplicárselo aquí ('en_clinica': NO sale ahora, queda a su
         *    nombre y sale el día que se le aplica).
         *  · Cada línea puede llevar los ítems VINCULADOS que se usaron (las ampollas
         *    de la sueroterapia): no suman al precio y salen del inventario ahora,
         *    salvo los que trajo el paciente.
         */
        const itemsPaciente = require('../utils/itemsDelPaciente');
        // COMPUESTO CON COMPOSICIÓN FIJA (29-10-2026, utils/composicion): no tiene stock propio;
        // al cobrarlo salen sus componentes, como ítems vinculados obligatorios (más abajo).
        const { tieneComposicion, lineasDe } = require('../utils/composicion');
        const esCompuesto = (p) => tieneComposicion(p);
        /**
         * ENTREGA DE CADA ÍTEM FÍSICO (nov-2026, tres opciones):
         *  · 'llevado'    — se lo lleva: sale del inventario hoy.
         *  · 'aplicado'   — se lo aplica aquí hoy: sale del inventario hoy (no queda nada guardado).
         *  · 'en_clinica' — lo compra y lo DEJA en la clínica: se factura pero NO sale hoy; queda a
         *                   su nombre y sale el día que se le aplica. También los compuestos: al
         *                   aplicarlos salen sus componentes.
         */
        const lineDelivery = items.map((item) => {
          if (item.applicationMaterialIds?.length) return '';
          const product = txProductMap.get(String(item.product));
          if ((product.applicationConfig?.mode === 'application' || (product.supplyProfile?.kind && product.supplyProfile.wholeUnits))
            && !Number.isSafeInteger(Number(item.quantity))) throw Object.assign(new Error('Este producto o servicio se vende en unidades completas según su configuración.'), { status: 400 });
          if (product.applicationConfig?.mode === 'application' && !patient) throw Object.assign(new Error('Selecciona al paciente para registrar la atención pendiente.'), { status: 400 });
          if (Number(item.appliedNow) > 0) throw Object.assign(new Error('Caja registra el cobro; la utilización se confirma desde la aplicación de enfermería.'), { status: 400 });
          if (txIsUnlimited(product) || !patient) {
            if (['en_clinica', 'aplicado'].includes(item.delivery) && !txIsUnlimited(product)) {
              throw Object.assign(new Error(`Para dejar «${product.name}» guardado en la clínica, la venta tiene que ser de un paciente.`), { status: 400 });
            }
            return txIsUnlimited(product) ? '' : (item.delivery === 'aplicado' ? 'aplicado' : '');
          }
          return ['en_clinica', 'aplicado'].includes(item.delivery) ? 'en_clinica' : 'llevado';
        });
        const FUENTES_VINCULADO = new Set(['inventario', 'paciente', 'trajo']);
        /**
         * SESIONES PREPAGADAS Y SUS MATERIALES (14-12-2026). De un servicio pagado para varias
         * sesiones, hoy salen solo los materiales de las sesiones que se hacen HOY (las que la
         * cita del cobro aparta); los del resto quedan a favor del paciente
         * (utils/materialesDeSesion) y salen cuando acuda. Mismo reparto que crearDesdeVenta.
         */
        const planSesiones = patient ? (await require('../utils/sesionesPrepagadas').planDeSesiones({
          appointmentId: req.body.appointment || null,
          items: items.map((item) => {
            const p = txProductMap.get(String(item.product));
            return { product: item.product, quantity: item.quantity, appointment: item.appointment, patient: item.patient, sessionAssignments: item.sessionAssignments,
              prepaid: (item.prepaid === true || p.applicationConfig?.mode === 'application' || !!item.applicationIds?.length) && txIsUnlimited(p),
              applicationPolicy: { mode: p.applicationConfig?.mode } };
          }),
          productMap: txProductMap, session,
        })).entradas : [];
        // Línea de servicio prepagado: cuántas de sus unidades son de hoy.
        const unidadesHoy = new Map(planSesiones.filter((e) => !e.program).map((e) => [e.idx, e.hoy]));
        const linkedIds = new Set();
        const linkedReq = items.map((item, idx) => {
          const product = txProductMap.get(String(item.product));
          if (item.applicationMaterialIds?.length || item.applicationIds?.length) return [];
          // Los componentes incluidos se venden como derechos del paciente.
          // Los utensilios configurados por aplicación no se consumen en caja.
          if (product.applicationConfig?.mode === 'application' && !product.includedComponents?.enabled) return [];
          // Los «items relacionados» de antes (`serviceItems`) valen mientras el producto no
          // se vuelva a guardar con su lista de vinculados.
          const lista = (product.linkedItems || []).length ? product.linkedItems : (product.serviceItems || []);
          const config = product.includedComponents;
          const byCategory = config?.enabled === true;
          /**
           * ÍTEMS VINCULADOS AUTOMÁTICOS (nov-2026). Lo que se gasta al hacer el servicio (guantes,
           * jeringas…) se configura en la ficha del producto y sale SOLO al cobrar: cantidad
           * configurada × unidades vendidas, del inventario. Quien cobra no escoge nada, así
           * que lo que mande el navegador para estos productos se ignora.
           */
          if (!byCategory) {
            const juntos = new Map();
            // Prepagado: solo las sesiones de hoy (el resto queda reservado al paciente).
            const unidades = unidadesHoy.has(idx) ? unidadesHoy.get(idx) : Number(item.quantity);
            for (const l of lista) {
              const pid = String(l?.product?._id || l?.product || '');
              const qty = +(Number(l?.quantity) > 0 ? Number(l.quantity) : 1) * unidades;
              if (!pid || !(qty > 0) || pid === String(product._id)) continue;
              juntos.set(pid, { product: pid, quantity: +((juntos.get(pid)?.quantity || 0) + qty).toFixed(4), source: 'inventario', auto: true });
              linkedIds.add(pid);
            }
            return [...juntos.values()];
          }
          // Componentes por categoría: estos sí los escoge quien cobra.
          const pedidos = Array.isArray(item.linkedItems) ? item.linkedItems : [];
          if (!pedidos.length) return [];
          const permitidos = new Set(lista.map((l) => String(l.product)));
          const juntos = new Map();
          let totalIncluded = 0;
          for (const l of pedidos) {
            const pid = String(l?.product || '');
            const qty = Number(l?.quantity);
            if (!pid || !Number.isFinite(qty) || !(qty > 0) || (byCategory && !Number.isSafeInteger(qty))) {
              throw Object.assign(new Error('La cantidad de componentes debe ser un entero mayor que cero.'), { status: 400 });
            }
            if (!byCategory && !permitidos.has(pid)) {
              throw Object.assign(new Error(`Un ítem escogido no está vinculado a «${product.name}» en el inventario.`), { status: 400 });
            }
            totalIncluded += qty;
            const source = FUENTES_VINCULADO.has(l.source) ? l.source : 'inventario';
            if (source !== 'inventario' && !patient) {
              throw Object.assign(new Error('Para usar lo que el paciente compró o trajo, la venta tiene que ser de un paciente.'), { status: 400 });
            }
            const k = `${pid}|${source}`;
            juntos.set(k, { product: pid, quantity: +((juntos.get(k)?.quantity || 0) + qty).toFixed(4), source });
            linkedIds.add(pid);
          }
          if (byCategory && totalIncluded > Number(config.maxQuantity) * Number(item.quantity)) {
            throw Object.assign(new Error(`«${product.name}» admite hasta ${config.maxQuantity} componentes por unidad.`), { status: 400 });
          }
          return [...juntos.values()];
        });
        // PAQUETES Y PROGRAMAS: la sesión de hoy de cada servicio incluido gasta sus materiales
        // (los de las demás sesiones quedan reservados al paciente, como arriba).
        {
          const hijosHoy = planSesiones.filter((e) => e.program && (e.materialsNow ?? e.hoy) > 0);
          if (hijosHoy.length) {
            const { porSesion } = require('../utils/materialesDeSesion');
            const hijos = await Product.find({ _id: { $in: hijosHoy.map((e) => e.product) } }).session(session).lean();
            const applied = await require('../models/CareApplication').find({
              appointment: { $in: hijosHoy.map((e) => e.cita?._id).filter(Boolean) }, status: 'confirmed',
            }).select('appointment materials').session(session).lean();
            const consumed = new Map();
            for (const app of applied) for (const material of app.materials || []) {
              const key = `${app.appointment}:${material.product}`;
              consumed.set(key, (consumed.get(key) || 0) + Number(material.quantityConsumed || 0));
            }
            for (const e of hijosHoy) {
              for (const m of porSesion(hijos.find((h) => String(h._id) === e.product))) {
                const quantity = +(m.perSession * (e.materialsNow ?? e.hoy)).toFixed(4);
                const key = `${e.cita?._id}:${m.product}`;
                const previouslyApplied = Math.min(quantity, consumed.get(key) || 0);
                consumed.set(key, Math.max(0, (consumed.get(key) || 0) - previouslyApplied));
                const pending = +(quantity - previouslyApplied).toFixed(4);
                if (pending <= 0) continue;
                linkedReq[e.idx].push({ product: m.product, quantity: pending, source: 'inventario', auto: true });
                linkedIds.add(m.product);
              }
            }
          }
        }
        // Lo que se DEJA en la clínica no mueve nada hoy: ni sus vinculados ni (si es
        // compuesto) sus componentes. Salen el día que se le aplica.
        // «Se aplica una parte hoy» (nov-2026): de lo que deja en la clínica, `appliedNow`
        // unidades guardables (el producto, o sus ampollas si es un compuesto simple) se usan
        // hoy. Salen con la venta como un vinculado más (costo y anulación incluidos); el resto
        // queda a su nombre. Si se aplica todo, es simplemente «se lo aplica aquí».
        const aplicadoHoy = items.map(() => 0);
        for (const [idx, item] of items.entries()) {
          if (lineDelivery[idx] !== 'en_clinica') continue;
          const n = Number(item.appliedNow) || 0;
          const product = txProductMap.get(String(item.product));
          const u = itemsPaciente.unidadGuardable(product);
          const total = +(u.factor * Number(item.quantity)).toFixed(6);
          if (n >= total - 1e-9) { lineDelivery[idx] = 'aplicado'; continue; }
          linkedReq[idx] = linkedReq[idx].filter((l) => !l.auto);
          if (!(n > 0)) continue;
          aplicadoHoy[idx] = +n.toFixed(6);
          linkedReq[idx].push({ product: u.product, quantity: aplicadoHoy[idx], source: 'inventario', hoy: true });
          linkedIds.add(u.product);
        }
        // Los componentes del compuesto: cantidad por unidad × unidades vendidas, del inventario.
        for (const [idx, item] of items.entries()) {
          const product = txProductMap.get(String(item.product));
          if (!esCompuesto(product) || lineDelivery[idx] === 'en_clinica' || item.applicationMaterialIds?.length) continue;
          for (const c of lineasDe(product)) {
            const pid = String(c.product);
            linkedReq[idx].push({ product: pid, quantity: +(Number(c.quantity) * Number(item.quantity)).toFixed(4), source: 'inventario', composicion: true });
            linkedIds.add(pid);
          }
        }
        const linkedMap = new Map();
        if (linkedIds.size) {
          const vinculados = await Product.find({ _id: { $in: [...linkedIds] }, clinic: require('../utils/catalogoEmpresa').filtroCatalogo(req.clinicId) }).populate('inventoryCategory').session(session);
          for (const p of vinculados) linkedMap.set(String(p._id), p);
          // Un vinculado automático que ya no existe (o es un servicio sin stock) no frena el
          // cobro: simplemente no hay nada que descontar de él.
          const usable = (l) => {
            if (!l.auto) return true;
            const p = linkedMap.get(l.product);
            return !!p && p.category !== 'servicio' && !p.unlimited;
          };
          for (let i = 0; i < linkedReq.length; i++) linkedReq[i] = linkedReq[i].filter(usable);
          if ([...linkedIds].some((id) => !linkedMap.has(id) && linkedReq.some((ls) => ls.some((l) => l.product === id)))) {
            throw Object.assign(new Error('Un ítem vinculado ya no existe en el inventario'), { status: 400 });
          }
        }
        for (const [idx, item] of items.entries()) {
          const parent = txProductMap.get(String(item.product));
          if (!parent.includedComponents?.enabled) continue;
          const categories = new Set((parent.includedComponents.categories || []).map(String));
          for (const linked of linkedReq[idx]) {
            if (linked.composicion || linked.hoy) continue;
            const child = linkedMap.get(linked.product);
            if (!child || child.active === false || child.disabled === true || child.category !== 'insumo' || child.unlimited ||
                !categories.has(String(child.inventoryCategory?._id || child.inventoryCategory || '')) || String(child._id) === String(parent._id)) {
              throw Object.assign(new Error(`Un componente de «${parent.name}» no pertenece a las categorías permitidas o está inactivo.`), { status: 400 });
            }
          }
        }

        // ── Bodega y CENTRO DE COSTO de la venta ────────────────────────────
        // El centro se propone desde la bodega y solo se cambia confirmando la diferencia
        // (misma regla que en compras: `services/costCenterPolicy`). Una venta de puro
        // servicio no lleva bodega: entonces no hay centro de bodega que proponer, y el que
        // el usuario elija a mano se respeta tal cual.
        const resolver = createResolver({ clinicId: req.clinicId, session, assignedWarehouse: puntoVenta?.bodega });
        const branch = await Clinic.findById(req.clinicId).select('accountingCostCenter').session(session);
        const movesInventory = items.some((it, i) => !it.applicationMaterialIds?.length && !txIsUnlimited(txProductMap.get(String(it.product))) && lineDelivery[i] !== 'en_clinica')
          || linkedReq.some((lines, idx) => txProductMap.get(String(items[idx].product)).applicationConfig?.mode !== 'application' && lines.some((line) => line.source !== 'trajo'));
        // Con punto de emisión, su bodega manda incluso si un cliente antiguo
        // envía una selección manual. Sin punto se conserva el flujo anterior.
        if (movesInventory && puntoVenta && !puntoVenta.bodega) {
          throw Object.assign(new Error('El punto de emisión no tiene una bodega configurada. Asígnala en Configuración SRI → Puntos de emisión antes de vender productos.'), { status: 400 });
        }
        const saleWarehouse = puntoVenta
          ? (movesInventory ? puntoVenta.bodega : null)
          : (req.body.warehouse || null);
        const cc = await resolver.resolve({
          warehouse: saleWarehouse,
          costCenter: req.body.costCenter || (!saleWarehouse && branch?.accountingCostCenter) || null,
          confirmed: req.body.costCenterConfirmed === true || req.body.costCenterConfirmed === 'true',
          contexto: 'la venta',
        });
        const txWarehouse = cc.warehouse || null;

        // SIN STOCK NO BLOQUEA (29-10-2026): se puede cobrar y facturar aunque el inventario
        // no alcance. El faltante queda como déficit trazable y se compensa con
        // futuras entradas. La venta devuelve un aviso. Los componentes siguen la misma regla.
        for (const item of items) {
          const product = txProductMap.get(String(item.product));
          const qty = Number(item.quantity);
          if (!qty || qty <= 0) {
            throw Object.assign(new Error(`Cantidad invalida para ${product.name}`), { status: 400 });
          }
        }

        const stockMovido = new Map();
        for (const [idx, item] of items.entries()) {
          const product = txProductMap.get(String(item.product));
          const qty = Number(item.quantity);
          if (item.applicationMaterialIds?.length || txIsUnlimited(product) || esCompuesto(product)) continue;
          // Lo deja en la clínica: sigue en la percha hasta que se le aplique.
          if (lineDelivery[idx] === 'en_clinica') continue;
          // CATÁLOGO COMPARTIDO: el producto se busca por su _id, NO por la sucursal activa.
          await require('../utils/inventoryStock').ensureOpeningStock(product._id, session);
          const disponible = Math.max(0, (await kardex.currentStock({ clinicId: req.clinicId,
            product: product._id, warehouse: txWarehouse }, session)).qty);
          const toma = qty;
          stockMovido.set(idx, toma);
          if (disponible < qty) {
            saleWarnings.push(`«${product.name}»: se vendieron ${qty} y el inventario tenía ${disponible}. Revisa el stock de ese ítem.`);
          }
          product.stock = +(disponible - toma).toFixed(4);
        }

        const automaticDiscounts = await require('../services/saleDiscounts').calculateDiscounts({
          clinicId: req.clinicId, patientId: patient || null, items, products: txProductMap,
          priceOf: resolveUnitPrice, now: new Date(), session,
        });
        if (Array.isArray(req.body.discountPreview) && (req.body.discountPreview.length !== items.length
          || automaticDiscounts.some((d, i) => Math.abs(d.discount - Number(req.body.discountPreview[i])) > 0.005))) {
          throw Object.assign(new Error('Los descuentos cambiaron. Revisa los importes antes de cobrar.'), { status: 409, code: 'DISCOUNT_CHANGED' });
        }
        let descuentoCambiado = false;
        const usedDiscounts = new Set();
        const txSaleItems = items.map((item, idx) => {
          const product = txProductMap.get(String(item.product));
          // PRECIO DE LA LÍNEA: por defecto el activo del producto (`salePrice`). El cajero
          // puede escoger OTRO de la lista de precios del producto, pero solo uno de ESA lista:
          // aceptar cualquier `unitPrice` del cliente permitiría facturar a un precio inventado
          // desde el navegador. Un precio que no está en la lista se rechaza.
          const unitPrice = resolveUnitPrice(product, item);
          // DESCUENTO: por defecto el del PRODUCTO (inventario). Desde el 29-10-2026 el
          // cajero lo puede cambiar al cobrar; si lo cambia, la venta exige el motivo.
          const auto = automaticDiscounts[idx];
          const manual = item.discount !== undefined && item.discount !== null && item.discount !== '';
          const desc = manual
            ? { discount: Math.min(Math.max(Number(item.discount) || 0, 0), unitPrice * Number(item.quantity)), cambiado: Math.abs(Number(item.discount) - auto.discount) > 0.005 }
            : { discount: auto.discount, cambiado: false };
          const refs = !manual || !desc.cambiado ? auto.applied.map((r) => r.id) : [];
          refs.forEach((id) => usedDiscounts.add(id));
          if (desc.cambiado && desc.discount > 0) descuentoCambiado = true;
          const tax = calculateSaleLine({
            product,
            quantity: item.quantity,
            unitPrice,
            discount: desc.discount,
            priceIncludesVat: item.priceIncludesVat,
          });
          return {
            product: product._id,
            productCode: product.code,
            productName: product.name,
            category: product.category,
            applicationPolicy: product.applicationConfig?.mode !== 'application' && billingPolicies.has(idx) ? billingPolicies.get(idx) : require('../utils/applicationConfig').snapshot(product),
            applicationIds: item.applicationIds || [],
            applicationMaterialIds: item.applicationMaterialIds || [],
            quantity: tax.quantity,
            unitPrice: tax.unitPrice,
            unitPriceExcludingTax: tax.unitPriceExcludingTax,
            grossAmount: tax.grossAmount,
            taxBase: tax.taxBase,
            taxAmount: tax.taxAmount,
            lineTotal: tax.lineTotal,
            taxRate: tax.taxRate,
            taxCodeSri: tax.taxCodeSri,
            taxCategory: tax.taxCategory,
            priceIncludesVat: tax.priceIncludesVat,
            discount: tax.discount,
            discountRef: refs[0] || undefined,
            discountRefs: refs,
            discountTaxBase: tax.discountTaxBase,
            patient: item.appointment ? item.patient : undefined,
            appointment: item.appointment || undefined,
            sessionAssignments: item.sessionAssignments || [],
            treatment: item.treatment || undefined,
            // Para citas futuras: solo un servicio (lo que tiene stock no se «guarda»).
            prepaid: (item.prepaid === true || product.applicationConfig?.mode === 'application' || item.applicationIds?.length) && txIsUnlimited(product),
            // Bodega de la que sale el ítem. Antes NO se copiaba: `issueStock` leía un
            // `it.warehouse` que nunca existía, así que toda venta consumía capas FIFO de
            // CUALQUIER bodega y su movimiento quedaba sin bodega (invisible en el kardex).
            warehouse: txIsUnlimited(product) || esCompuesto(product) ? null : txWarehouse,
            delivery: lineDelivery[idx],
            appliedNow: aplicadoHoy[idx] || 0,
            // Compuesto: el compuesto no sale del inventario, salen sus componentes (vinculados).
            composite: esCompuesto(product),
            stockMoved: item.applicationMaterialIds?.length ? 0 : stockMovido.has(idx) ? stockMovido.get(idx) : undefined,
            // El inventario de cada vinculado se mueve con la venta ya creada (más abajo).
            linkedItems: linkedReq[idx].map((l) => {
              const lp = linkedMap.get(l.product);
              return { product: lp._id, productCode: lp.code, productName: lp.name, quantity: l.quantity, source: l.source, fromComposition: !!l.composicion };
            }),
            // Quién recomendó esta línea (dic-2026): solo cuando el cobro lo trae por línea.
            ...(recomendadoLinea[idx] || {}),
            subtotal: tax.taxBase,
          };
        });
        if (descuentoCambiado && !discountReason) {
          throw Object.assign(new Error('Escribe el motivo del descuento aplicado'), { status: 400 });
        }
        for (const id of usedDiscounts) {
          const result = await Discount.updateOne({ _id: id, active: true, $expr: { $or: [
            { $lte: [{ $ifNull: ['$maxUses', 0] }, 0] },
            { $lt: [{ $ifNull: ['$usedCount', 0] }, '$maxUses'] },
          ] } }, { $inc: { usedCount: 1 } }, { session });
          if (!result.modifiedCount) throw Object.assign(new Error('Un descuento alcanzó su límite de usos. Revisa la venta antes de cobrar.'), { status: 409, code: 'DISCOUNT_CHANGED' });
        }
        const txTotals = summarizeSaleTaxes(txSaleItems);

        // ── Desglose de pago (uno o varios métodos) ──────────────────────────
        // Si el cliente envía `payments`, se usa (pago dividido: p.ej. mitad
        // efectivo + mitad tarjeta, o una parte a crédito). Si no, se sintetiza
        // un solo pago del método clásico (compatibilidad con clientes viejos).
        // 'anticipo' = con el SALDO A FAVOR del paciente (ver utils/saldoAFavor).
        const VALID_METHODS = new Set(['efectivo', 'tarjeta', 'transferencia', 'credito', 'anticipo']);
        const rawPayments = Array.isArray(req.body.payments) && req.body.payments.length
          ? req.body.payments
          : [{
              method: paymentMethod || 'efectivo',
              amount: txTotals.total,
              bankAccount: req.body.bankAccount || null,
              reference: req.body.reference || '',
              creditCard: req.body.creditCard || null,
              cardType: req.body.cardType || '',
              cardPos: req.body.cardPos || '',
              cardLote: req.body.cardLote || '',
              cardVoucher: req.body.cardVoucher || '',
              cardDeferredType: req.body.cardDeferredType || 'CORRIENTE',
              cardDeferredMonths: req.body.cardDeferredMonths || 0,
            }];
        const CARD_TYPES = new Set(['DEBITO', 'CREDITO', 'CORRIENTE']);
        const DEFERRED_TYPES = new Set(['CORRIENTE', 'SIN_INTERES', 'CON_INTERES']);
        const txPayments = rawPayments
          .map((p) => ({
            method: p.method,
            amount: +(Number(p.amount) || 0).toFixed(2),
            date: saleDate,
            bankAccount: p.method === 'transferencia' ? (p.bankAccount || null) : null,
            reference: String(p.reference || '').trim(),
            creditNote: p.method === 'anticipo' && p.creditNote ? String(p.creditNote) : null,
            creditCard: p.method === 'tarjeta' ? (p.creditCard || null) : null,
            // Tipo elegido por el cajero (débito/crédito). Solo se acepta un valor del catálogo.
            cardType: p.method === 'tarjeta' && CARD_TYPES.has(String(p.cardType || '').toUpperCase())
              ? String(p.cardType).toUpperCase() : '',
            cardPos: p.method === 'tarjeta' ? (p.cardPos || '') : '',
            cardLote: p.method === 'tarjeta' ? String(p.cardLote || '').trim() : '',
            cardVoucher: p.method === 'tarjeta' ? String(p.cardVoucher || '').trim() : '',
            // Diferido: solo tiene sentido en tarjeta de CRÉDITO. En débito o en cualquier otro
            // método se normaliza a corriente para que el reporte no muestre un diferido falso.
            cardDeferredType: p.method === 'tarjeta' && DEFERRED_TYPES.has(String(p.cardDeferredType || '').toUpperCase())
              ? String(p.cardDeferredType).toUpperCase() : 'CORRIENTE',
            cardDeferredMonths: p.method === 'tarjeta' ? Math.max(0, Math.min(48, parseInt(p.cardDeferredMonths, 10) || 0)) : 0,
          }))
          .filter((p) => p.amount > 0);

        // SNAPSHOT del tipo de tarjeta (débito/crédito) en el momento de la venta: si mañana se
        // reconfigura la tarjeta, el reporte histórico NO puede cambiar. Sin esto, el reporte no
        // podía separar débito de crédito sin mentir sobre el pasado.
        //
        // MANDA LO QUE ELIGIÓ EL CAJERO. Un mismo adquirente (p. ej. Datafast) procesa débito y
        // crédito con el mismo registro de tarjeta: derivar el tipo solo de `accountType` metía
        // todas las ventas en la misma columna del reporte. La configuración de la tarjeta queda
        // como respaldo cuando no se eligió tipo (ventas de clientes antiguos).
        const cardIds = [...new Set(txPayments.filter((p) => p.creditCard).map((p) => String(p.creditCard)))];
        const byId = new Map();
        if (cardIds.length) {
          const cards = await CreditCard.find({ _id: { $in: cardIds }, clinic: req.clinicId }).session(session);
          for (const c of cards) byId.set(String(c._id), c);
        }
        for (const p of txPayments) {
          if (p.method !== 'tarjeta') continue;
          const card = p.creditCard ? byId.get(String(p.creditCard)) : null;
          p.cardTypeSnapshot = p.cardType || card?.accountType || '';
          p.cardBrandSnapshot = card?.brand || '';
          delete p.cardType;   // no se persiste aparte: el snapshot es la única fuente
          // El diferido es exclusivo del CRÉDITO: una tarjeta de débito no difiere.
          if (p.cardTypeSnapshot === 'DEBITO') { p.cardDeferredType = 'CORRIENTE'; p.cardDeferredMonths = 0; }
          if (p.cardDeferredType === 'CORRIENTE') p.cardDeferredMonths = 0;
        }
        if (!txPayments.length && txTotals.total > 0.005) throw Object.assign(new Error('Debe indicar al menos un método de pago'), { status: 400 });
        for (const p of txPayments) {
          if (!VALID_METHODS.has(p.method)) throw Object.assign(new Error(`Método de pago inválido: ${p.method}`), { status: 400 });
        }
        const paidSum = +txPayments.reduce((s, p) => s + p.amount, 0).toFixed(2);
        if (paidSum < txTotals.total - 0.01) {
          throw Object.assign(new Error(`Los pagos ($${paidSum.toFixed(2)}) no cubren el total de la venta ($${txTotals.total.toFixed(2)})`), { status: 400 });
        }
        const creditoAmount = +txPayments.filter((p) => p.method === 'credito').reduce((s, p) => s + p.amount, 0).toFixed(2);

        /**
         * SALDO A FAVOR (oct-2026). El paciente puede pagar MÁS que el total —300 por
         * un servicio de 100, porque sigue un tratamiento—: se factura solo lo vendido
         * y el excedente queda como anticipo suyo (pasivo, ver más abajo). Solo con
         * paciente (tiene que haber de quién es) y solo con dinero que de verdad entra:
         * un excedente «a crédito» o pagado con el mismo saldo no es un anticipo.
         *
         * Y puede pagar CON su saldo (método 'anticipo'), hasta lo que tenga: lo que había
         * pagado de más o, con `creditNote`, lo que le dejó esa nota de crédito.
         */
        const { saldosDelPaciente, notasConSaldo, registrar: registrarSaldo } = require('../utils/saldoAFavor');
        const excedente = +(paidSum - txTotals.total).toFixed(2);
        const anticipoUsado = +txPayments.filter((p) => p.method === 'anticipo').reduce((s, p) => s + p.amount, 0).toFixed(2);
        if (excedente > 0.01) {
          if (!patient) {
            throw Object.assign(new Error(
              `Los pagos ($${paidSum.toFixed(2)}) superan el total ($${txTotals.total.toFixed(2)}). Para dejar el `
              + 'excedente como saldo a favor, la venta tiene que ser de un paciente.'
            ), { status: 400 });
          }
          // El excedente tiene que salir de dinero que entra. El saldo elegido
          // no puede superar el total (lo que sobra es efectivo/tarjeta/…).
          if (creditoAmount > 0 || anticipoUsado > txTotals.total + 0.01) {
            throw Object.assign(new Error(
              'Un saldo a favor solo puede salir de dinero que entra (efectivo, transferencia o tarjeta): '
              + 'quita la parte a crédito o la que se paga con saldo a favor.'
            ), { status: 400 });
          }
        }
        if (anticipoUsado > 0 && !patient) {
          throw Object.assign(new Error('Pagar con saldo a favor requiere la venta de un paciente'), { status: 400 });
        }
        // Cuánto se usa de cada origen: '' = lo pagado de más; si no, el id de la nota.
        const usoDeSaldo = new Map();
        for (const p of txPayments.filter((x) => x.method === 'anticipo')) {
          const k = p.creditNote || '';
          usoDeSaldo.set(k, +((usoDeSaldo.get(k) || 0) + p.amount).toFixed(2));
        }
        const numeroDeNota = new Map();
        if (patient && usoDeSaldo.size) {
          const saldos = await saldosDelPaciente(req.clinicId, patient, { session });
          const notas = await notasConSaldo(saldos.notas, { session });
          for (const n of notas) numeroDeNota.set(String(n._id), n.numero);
          for (const [nota, usado] of usoDeSaldo) {
            const disponible = nota ? saldos.notas.get(nota) || 0 : saldos.libre;
            if (usado <= disponible + 0.01) continue;
            const enNotas = notas.reduce((s, n) => s + n.disponible, 0);
            throw Object.assign(new Error(nota
              ? `La nota de crédito ${numeroDeNota.get(nota) || ''} del paciente tiene $${disponible.toFixed(2)} disponibles; no alcanza para $${usado.toFixed(2)}.`.replace('  ', ' ')
              : `El paciente tiene $${disponible.toFixed(2)} de saldo a favor; no alcanza para $${usado.toFixed(2)}.${enNotas > 0.005 ? ` Tiene además $${enNotas.toFixed(2)} en notas de crédito, que se eligen aparte.` : ''}`
            ), { status: 400, code: 'SALDO_A_FAVOR_INSUFICIENTE' });
          }
          for (const p of txPayments) if (p.creditNote) p.reference = numeroDeNota.get(p.creditNote) || '';
        }

        /**
         * PLAZO DE CRÉDITO. El cajero elige los días (5, 15, 30…) y de ahí sale el vencimiento;
         * si en cambio manda una fecha concreta, esa manda y los días se deducen de ella.
         *
         * La fecha se ancla al MEDIODÍA local (utils/dates.invoiceDate): con `new Date('YYYY-MM-DD')`
         * quedaba a medianoche UTC, que en Ecuador es el día ANTERIOR a las 19:00, y la cartera
         * mostraba la factura vencida un día antes de tiempo.
         */
        let txCreditDays = null;
        let txDueDate = null;
        if (creditoAmount > 0) {
          const diasPedidos = req.body.creditDays === '' || req.body.creditDays === null || req.body.creditDays === undefined
            ? null : parseInt(req.body.creditDays, 10);
          if (Number.isFinite(diasPedidos) && diasPedidos >= 0) {
            txCreditDays = diasPedidos;
            const base = invoiceDate(saleDate);
            base.setDate(base.getDate() + diasPedidos);
            txDueDate = base;
          } else if (req.body.dueDate) {
            txDueDate = invoiceDate(req.body.dueDate);
            const desde = invoiceDate(saleDate);
            txCreditDays = Math.max(0, Math.round((txDueDate - desde) / 86400000));
          }
        }
        const distinctMethods = [...new Set(txPayments.map((p) => p.method))];
        const resolvedMethod = distinctMethods.length === 0 ? 'desconocido' : distinctMethods.length === 1 ? distinctMethods[0] : 'mixto';
        // Datos de banco/tarjeta a nivel cabecera (compat + liquidaciones de tarjeta):
        // se toman del primer pago con tarjeta / transferencia.
        const firstCard = txPayments.find((p) => p.method === 'tarjeta') || {};
        const firstTransfer = txPayments.find((p) => p.method === 'transferencia') || {};

        let txIsFirstVisit = false;
        if (patient) {
          const previousCount = await Sale.countDocuments({
            clinic: req.clinicId,
            patient,
            status: 'completada',
          }).session(session);
          if (previousCount === 0) txIsFirstVisit = txProducts.length > 0;
        }

        const [txSale] = await Sale.create([{
          clinic: req.clinicId,
          items: txSaleItems,
          discountUses: [...usedDiscounts],
          warehouse: txWarehouse,
          costCenter: cc.costCenter || null,
          patient: patient || undefined,
          clientName,
          clientCedula: cedulaVenta,
          clientEmail,
          clientPhone,
          clientAddress,
          subtotal: txTotals.visibleSubtotal,
          taxableSubtotal: txTotals.taxableSubtotal,
          subtotal0: txTotals.subtotal0,
          subtotalExento: txTotals.subtotalExento,
          subtotalNoObjeto: txTotals.subtotalNoObjeto,
          discountTotal: txTotals.discountTotal,
          discountTaxBase: txTotals.discountTaxBase,
          taxAmount: txTotals.taxAmount,
          total: txTotals.total,
          paymentMethod: resolvedMethod,
          payments: txPayments,
          creditDays: creditoAmount > 0 ? txCreditDays : null,
          dueDate: creditoAmount > 0 ? txDueDate : null,
          balance: creditoAmount,
          paid: creditoAmount <= 0.01,
          advanceCreated: excedente > 0.01 ? excedente : 0,
          notes,
          discountReason: discountReason || undefined,
          isFirstVisit: txIsFirstVisit,
          clientCity,
          clientZone,
          callCenter: req.body.callCenter || undefined,
          cashier: req.body.cashier || (req.role === 'cajero' ? req.user._id : undefined),
          puntoEmision: puntoVenta?._id || null,
          doctor: req.body.doctor || undefined,
          nurse: req.body.nurse || undefined,
          recommendedBy: req.body.recommendedBy || undefined,
          recommendedByNoAplica: !req.body.recommendedBy && !!req.body.recommendedByNoAplica,
          ...(recetaCobrada ? { receta: recetaCobrada } : {}),
          ...(recetasCobradas.length ? { recetas: recetasCobradas } : {}),
          bankAccount: firstTransfer.bankAccount || undefined,
          creditCard: firstCard.creditCard || undefined,
          cardPos: firstCard.cardPos || '',
          cardLote: firstCard.cardLote || '',
          cardVoucher: firstCard.cardVoucher || '',
          cardDeferredType: firstCard.cardDeferredType || 'CORRIENTE',
          cardDeferredMonths: firstCard.cardDeferredMonths || 0,
          appointment: req.body.appointment || undefined,
          additionalAppointmentCharge: previousAppointmentSales.length > 0,
          previousAppointmentSales,
          idempotencyKey,
          createdAt: saleDate,
          createdBy: req.user._id,
        }], { session });

        await require('../services/applicationBilling').claim(txSale, session);
        // SESIONES PREPAGADAS: lo pagado para citas futuras queda como saldo de sesiones.
        const paquetesCreados = await require('../utils/sesionesPrepagadas').crearDesdeVenta({
          sale: txSale, items: txSaleItems, productMap: txProductMap, userId: req.user._id, session,
        });
        // Los materiales de las sesiones que NO son de hoy quedan a favor del paciente y salen
        // cuando acuda (dic-2026, utils/materialesDeSesion). Los de hoy salieron arriba.
        await require('../utils/materialesDeSesion').reservarDesdePaquetes({
          sale: txSale, paquetes: paquetesCreados, userId: req.user._id, session,
        });

        for (const it of txSaleItems) {
          if (!it.treatment || it.applicationPolicy?.mode === 'application') continue;
          try {
            const treatment = await Treatment.findOne({ _id: it.treatment, clinic: req.clinicId }).session(session);
            if (!treatment) continue;
            const idx = treatment.items.findIndex((x) => String(x.product) === String(it.product));
            if (idx >= 0) {
              treatment.items[idx].completed = Math.min((treatment.items[idx].completed || 0) + it.quantity, treatment.items[idx].quantity);
              treatment.items[idx].completionRefs.push({ type: 'sale', ref: txSale._id, date: saleDate });
              if (treatment.progress >= 100) treatment.status = 'completado';
              await treatment.save({ session });
            }
          } catch (e) {
            console.warn('No se pudo actualizar tratamiento', it.treatment, e.message);
          }
        }

        for (const it of txSaleItems) {
          if (it.applicationMaterialIds?.length) continue;
          const prod = txProductMap.get(String(it.product));
          if (prod && txIsUnlimited(prod)) continue;
          if (it.delivery === 'en_clinica') continue;
          if (it.composite) continue; // salen sus componentes, como vinculados (más abajo)
          // Kardex: consume capas FIFO -> costo de venta exacto. allowNegative cubre
          // productos con stock previo al kardex (sin capas): el faltante se valora
          // al costo promedio como respaldo.
          const issue = await kardex.issueStock({
            clinicId: req.clinicId,
            product: it.product,
            warehouse: it.warehouse || null,
            quantity: it.quantity,
            lot: it.lot || null,
            allowNegative: true,
            unitCost: Number(prod.averageCost || prod.purchasePrice || 0),
            sourceModel: 'Sale', sourceRef: txSale._id, date: saleDate,
          }, session);
          let itemCost = issue.totalCost;
          if (issue.shortfall > 0.00001) {
            itemCost = +(itemCost + issue.shortfall * Number(prod.averageCost || prod.purchasePrice || 0)).toFixed(2);
          }
          it._cogs = itemCost;
          const cur = await kardex.currentStock({ clinicId: req.clinicId, product: it.product, warehouse: it.warehouse || null }, session);
          await InventoryMovement.create([{
            clinic: req.clinicId,
            product: it.product,
            type: 'salida',
            quantity: it.quantity,
            unitCost: it.quantity > 0 ? +(itemCost / it.quantity).toFixed(4) : 0,
            totalCost: itemCost,
            balanceAfter: cur.qty,
            lot: it.lot || '',
            layerConsumption: issue.consumption.map((c) => ({ layer: c.layerId, qty: c.qty, unitCost: c.unitCost })),
            // Bodega, centro y fecha FUNCIONAL de la venta: sin esto la salida no aparecía en el
            // kardex de su bodega y se fechaba por `createdAt`.
            warehouse: it.warehouse || null,
            costCenter: cc.costCenter || null,
            movementDate: saleDate,
            dateSource: 'DOCUMENTO',
            reason: 'Venta',
            reference: txSale.saleNumber,
            sourceModel: 'Sale',
            sourceRef: txSale._id,
            createdBy: req.user._id,
          }], { session });
        }

        // Lo que el paciente deja guardado (o se lleva siendo ítem vinculado) queda a su nombre.
        // Va ANTES de los vinculados: lo que compra hoy y se aplica hoy sale de aquí mismo.
        await itemsPaciente.crearDesdeVenta({ sale: txSale, items: txSaleItems, userId: req.user._id, session, productMap: txProductMap });
        const usaComprasDelPaciente = linkedReq.some((ls) => ls.some((l) => l.source !== 'inventario'));
        const sucursalesEmpresa = usaComprasDelPaciente
          ? await require('../utils/sesionesPrepagadas').sucursalesDeLaEmpresa(req.clinicId)
          : null;
        const costosVinculados = [];
        for (const [idx, it] of txSaleItems.entries()) {
          if (it.applicationPolicy?.mode === 'application') {
            // Se entregarán/aplicarán después; no consumir saldos ni inventario aquí.
            for (const l of txSale.items[idx].linkedItems) { l.stockMoved = 0; l.cost = 0; }
            continue;
          }
          for (const [j, l] of (it.linkedItems || []).entries()) {
            const lp = linkedMap.get(String(l.product));
            let holdings = [];
            const uso = {
              patient: it.patient || patient, product: lp._id, productName: lp.name, quantity: l.quantity, clinics: sucursalesEmpresa,
              sale: txSale._id, saleNumber: txSale.saleNumber, detail: it.productName, clinic: req.clinicId,
              userId: req.user._id, userName: req.user.name || '', session,
            };
            // Del paciente: tiene que alcanzar lo que dejó guardado. Lo que trajo puede
            // venir de una compra en otra parte: se descuenta lo que haya anotado.
            if (l.source === 'paciente') holdings = (await itemsPaciente.consumir({ ...uso, mode: 'en_clinica', strict: true })).usados;
            else if (l.source === 'trajo') holdings = (await itemsPaciente.consumir({ ...uso, mode: 'llevado' })).usados;
            let mov = { stockMoved: 0, cost: 0, aviso: null };
            if (l.source !== 'trajo') {
              mov = await itemsPaciente.salidaDeInventario({
                clinicId: req.clinicId, product: lp, quantity: l.quantity, warehouse: txWarehouse,
                costCenter: cc.costCenter || null,
                reason: l.source === 'paciente' ? `Del paciente · usado en ${it.productName}` : `Usado en ${it.productName}`,
                reference: txSale.saleNumber, sourceModel: 'Sale', sourceRef: txSale._id,
                movementDate: saleDate, userId: req.user._id, session,
              });
              if (mov.aviso) saleWarnings.push(mov.aviso);
            }
            const sub = txSale.items[idx].linkedItems[j];
            sub.stockMoved = mov.stockMoved;
            sub.cost = mov.cost;
            sub.warehouse = itemsPaciente.esIlimitado(lp) ? null : txWarehouse;
            sub.holdings = holdings;
            if (mov.cost > 0) costosVinculados.push({ prod: lp, cost: mov.cost, parent: it.productName });
          }
        }

        // Asiento de venta: una línea de DÉBITO por cada método de pago. El
        // efectivo va a Caja, la transferencia a la cuenta del banco, la tarjeta a
        // "Tarjetas por liquidar" y el crédito a Clientes (CxC). Así el arqueo de
        // caja, la conciliación bancaria y la CxC quedan correctos aunque una misma
        // venta se pague con varios métodos.
        const txLines = [];
        let clientesAcc = null; // cuenta de CxC (para abrir el documento de cartera)
        const ChartOfAccount = require('../models/ChartOfAccount');
        /**
         * El catálogo de productos es compartido, pero el asiento pertenece a la sucursal
         * que cobra. Las cuentas de una categoría pueden apuntar al plan de otra sucursal.
         * Se busca el mismo código en el plan local y, si falta, se copia la cuenta y sus
         * padres dentro de la transacción. Así un plan parcial no bloquea la venta ni deja
         * asientos referidos a cuentas de otra sucursal.
         */
        const cuentasLocales = new Map();
        const cuentaLocal = async (accountId) => {
          if (!accountId) return accountId;
          const k = String(accountId._id || accountId);
          if (cuentasLocales.has(k)) return cuentasLocales.get(k);
          const acc = await ChartOfAccount.findById(k).session(session).lean();
          if (!acc) {
            throw Object.assign(new Error(`La cuenta contable vinculada (${k}) ya no existe.`), { status: 400 });
          }
          let out = acc._id;
          if (String(acc.clinic) !== String(req.clinicId)) {
            let local = await ChartOfAccount.findOne({ clinic: req.clinicId, code: acc.code })
              .select('_id').session(session).lean();
            if (!local) {
              const parent = acc.parent ? await cuentaLocal(acc.parent) : null;
              local = await ChartOfAccount.findOneAndUpdate(
                { clinic: req.clinicId, code: acc.code },
                { $setOnInsert: {
                  name: acc.name, type: acc.type, nature: acc.nature, parent,
                  level: acc.level, allowsMovement: acc.allowsMovement,
                  taxCode: acc.taxCode, description: acc.description,
                  active: acc.active, isSystem: acc.isSystem,
                } },
                { upsert: true, new: true, session }
              ).select('_id').lean();
            }
            out = local._id;
          }
          cuentasLocales.set(k, out);
          return out;
        };
        for (const p of txPayments) {
          let acc = null;
          if (p.method === 'transferencia' && p.bankAccount) {
            // Bancos de la EMPRESA (nov-2026): la cuenta puede estar en Central; el asiento
            // usa la copia de su cuenta contable en esta sucursal (utils/planEmpresa).
            const bank = await require('../utils/bancosEmpresa').bancoDeEmpresa(p.bankAccount, req.clinicId, session);
            if (bank?.chartAccount) acc = await ChartOfAccount.findById(bank.chartAccount).session(session);
          } else if (p.method === 'tarjeta' && p.creditCard) {
            const CreditCard = require('../models/CreditCard');
            const card = await CreditCard.findOne({ _id: p.creditCard, clinic: req.clinicId }).session(session);
            if (card?.chartAccount) acc = await ChartOfAccount.findById(card.chartAccount).session(session);
          }
          if (!acc) {
            let role = 'clientes';
            if (p.method === 'efectivo') role = 'caja';
            else if (p.method === 'tarjeta') role = 'tarjetasPorLiquidar';
            else if (p.method === 'transferencia') role = 'bancos';
            // Pagar con saldo a favor baja el pasivo «Anticipos de clientes».
            else if (p.method === 'anticipo') role = 'anticipoClientes';
            acc = await getAccount(req.clinicId, role, { session });
          }
          if (p.method === 'credito') clientesAcc = acc;
          txLines.push({ account: acc._id, debit: p.amount, credit: 0, description: `Venta ${txSale.saleNumber} (${p.creditNote ? `nota de crédito ${p.reference}`.trim() : p.method})` });
        }

        // Ingreso diferido (paquetes): la base de los ítems marcados como
        // deferredIncome NO se reconoce ahora; se acredita a "Ingresos diferidos".
        const isDeferred = (i) => txProductMap.get(String(i.product))?.deferredIncome === true;
        const serviceBase = +txSaleItems
          .filter((i) => i.category === 'servicio' && !isDeferred(i))
          .reduce((s, i) => s + i.taxBase + (i.discountTaxBase || 0), 0)
          .toFixed(2);
        const deferredBase = +txSaleItems
          .filter(isDeferred)
          .reduce((s, i) => s + i.taxBase + (i.discountTaxBase || 0), 0)
          .toFixed(2);
        // Ingreso por PRODUCTOS: la cuenta sale de la categoría contable del producto
        // (incomeAccount) → cuenta legacy del producto → rol 'ingresoProductos'.
        // Se agrupa por cuenta (una línea de crédito por cada cuenta de ingreso).
        {
          const incomeByAccount = new Map();
          let accProdDefault = null;
          for (const i of txSaleItems) {
            if (i.category === 'servicio' || isDeferred(i)) continue;
            const base = Number(i.taxBase || 0) + Number(i.discountTaxBase || 0);
            if (base <= 0) continue;
            const prod = txProductMap.get(String(i.product));
            let acc = await cuentaLocal(prod?.inventoryCategory?.incomeAccount || prod?.incomeAccount || null);
            if (!acc) {
              if (!accProdDefault) accProdDefault = await getAccount(req.clinicId, 'ingresoProductos');
              acc = accProdDefault._id;
            }
            const key = String(acc);
            incomeByAccount.set(key, { account: acc, amount: (incomeByAccount.get(key)?.amount || 0) + base });
          }
          for (const { account, amount } of incomeByAccount.values()) {
            txLines.push({ account, debit: 0, credit: +amount.toFixed(2), description: 'Ingreso productos' });
          }
        }
        // Ingreso por SERVICIOS: si el servicio tiene categoría de inventario (tipo SERVICIO)
        // con cuenta de ingreso, esa cuenta MANDA (regla de la contadora); si no la tiene, se
        // usa el rol genérico 'ingresoServicios' y se avisa (no se bloquea: el genérico es un
        // ingreso válido, a diferencia del costo). Se agrupa por cuenta (una línea por cuenta).
        const uncategorizedServices = new Set();
        if (serviceBase > 0) {
          const serviceIncomeByAccount = new Map();
          let accServDefault = null;
          for (const i of txSaleItems) {
            if (i.category !== 'servicio' || isDeferred(i)) continue;
            const base = Number(i.taxBase || 0) + Number(i.discountTaxBase || 0);
            if (base <= 0) continue;
            const prod = txProductMap.get(String(i.product));
            let acc = await cuentaLocal(prod?.inventoryCategory?.incomeAccount || null);
            if (!acc) {
              if (!accServDefault) accServDefault = await getAccount(req.clinicId, 'ingresoServicios');
              acc = accServDefault._id;
              uncategorizedServices.add(i.productName);
            }
            const key = String(acc);
            serviceIncomeByAccount.set(key, { account: acc, amount: (serviceIncomeByAccount.get(key)?.amount || 0) + base });
          }
          for (const { account, amount } of serviceIncomeByAccount.values()) {
            txLines.push({ account, debit: 0, credit: +amount.toFixed(2), description: 'Ingreso servicios' });
          }
        }
        let accDeferred = null;
        let accDeferredIncomeTarget = null;
        if (deferredBase > 0) {
          accDeferred = await getAccount(req.clinicId, 'ingresoDiferido');
          accDeferredIncomeTarget = await getAccount(req.clinicId, 'ingresoServicios');
          txLines.push({ account: accDeferred._id, debit: 0, credit: deferredBase, description: 'Ingreso diferido (paquete)' });
        }
        if (txTotals.taxAmount > 0) {
          const ivaV = await getAccount(req.clinicId, 'ivaVentas');
          txLines.push({ account: ivaV._id, debit: 0, credit: txTotals.taxAmount, description: 'IVA en ventas' });
        }
        if (txTotals.discountTaxBase > 0) {
          const desc = await getAccount(req.clinicId, 'descuentoVentas');
          txLines.push({ account: desc._id, debit: txTotals.discountTaxBase, credit: 0, description: 'Descuento en venta' });
        }
        // El EXCEDENTE no es ingreso: es lo que se le debe al paciente hasta que lo
        // use (pasivo «Anticipos de clientes»). El dinero ya entró por sus débitos.
        if (excedente > 0.01) {
          const anticipoAcc = await getAccount(req.clinicId, 'anticipoClientes', { session });
          txLines.push({ account: anticipoAcc._id, debit: 0, credit: excedente, description: `Saldo a favor del paciente (venta ${txSale.saleNumber})` });
        }

        // Asiento de COSTO por producto vendido (Débito: costo de venta / Crédito: inventario),
        // valorado por el kardex (capas FIFO). Las cuentas salen ÚNICA y EXCLUSIVAMENTE de la
        // categoría de inventario del producto (expenseAccount/assetAccount). SIN respaldos
        // silenciosos: si el producto no tiene categoría, o la categoría no tiene esas cuentas,
        // la venta NO se contabiliza —se bloquea con un mensaje que dice exactamente qué falta—.
        // (Regla de la contadora: la cuenta de costo/inventario solo sale de la categoría.)
        const costLines = [];
        for (const it of txSaleItems) {
          const prod = txProductMap.get(String(it.product));
          if (!prod || txIsUnlimited(prod) || it.composite) continue; // el costo va por sus componentes
          const totalCost = +Number(it._cogs || 0).toFixed(2);
          if (totalCost <= 0) continue;
          const cat = prod.inventoryCategory || null;
          if (!cat) {
            throw Object.assign(new Error(
              `El producto "${it.productName}" no tiene categoría de inventario asignada. `
              + 'Asígnele una categoría con cuentas configuradas en Inventario → Categorías antes de vender este producto.'
            ), { status: 400 });
          }
          if (!cat.expenseAccount) {
            throw Object.assign(new Error(
              `La categoría "${cat.name}" del producto "${it.productName}" no tiene cuenta de costo configurada. `
              + 'Configúrela en Inventario → Categorías antes de vender este producto.'
            ), { status: 400 });
          }
          if (!cat.assetAccount) {
            throw Object.assign(new Error(
              `La categoría "${cat.name}" del producto "${it.productName}" no tiene cuenta de inventario configurada. `
              + 'Configúrela en Inventario → Categorías antes de vender este producto.'
            ), { status: 400 });
          }
          costLines.push({ account: await cuentaLocal(cat.expenseAccount), debit: totalCost, credit: 0, description: `Costo venta ${it.productName}` });
          costLines.push({ account: await cuentaLocal(cat.assetAccount), debit: 0, credit: totalCost, description: `Salida inventario ${it.productName}` });
        }
        // Lo que se usó como ítem vinculado también es costo de esta venta (misma regla:
        // las cuentas salen solo de la categoría del ítem).
        for (const cv of costosVinculados) {
          const cat = cv.prod.inventoryCategory || null;
          if (!cat || !cat.expenseAccount || !cat.assetAccount) {
            throw Object.assign(new Error(
              `El ítem "${cv.prod.name}" (usado en "${cv.parent}") no tiene una categoría de inventario con cuenta de costo e inventario. `
              + 'Configúrela en Inventario → Categorías antes de cobrar.'
            ), { status: 400 });
          }
          const cost = +Number(cv.cost).toFixed(2);
          costLines.push({ account: await cuentaLocal(cat.expenseAccount), debit: cost, credit: 0, description: `Costo ${cv.prod.name} (en ${cv.parent})` });
          costLines.push({ account: await cuentaLocal(cat.assetAccount), debit: 0, credit: cost, description: `Salida inventario ${cv.prod.name} (en ${cv.parent})` });
        }

        // Centro de costo de la venta: el resuelto contra la bodega (no el crudo del body).
        // Va en la cabecera de AMBOS asientos y en CADA línea —ingreso, IVA, CxC y costo de
        // venta—, que es lo que permite leer el margen del centro sin cruzar documentos a mano.
        const txCostCenter = cc.costCenter || null;
        for (const l of txLines) if (!l.costCenter) l.costCenter = txCostCenter;
        for (const l of costLines) if (!l.costCenter) l.costCenter = txCostCenter;

        // DOS asientos por venta (contadora): (1) la venta —ingresos, IVA, cobro/CxC— y
        // (2) el costo —costo de venta contra inventario—. Mismo documento origen (Sale) con
        // sourceAction distinguible (POST vs POST_COST) para que el by-source los traiga ambos.
        // Todo en la misma transacción: se crean los dos o ninguno.
        const txEntry = await createEntry({
          clinicId: req.clinicId,
          date: saleDate,
          description: `Venta ${txSale.saleNumber}`,
          source: 'VENTA',
          sourceRef: txSale._id,
          sourceModel: 'Sale',
          sourceAction: 'POST',
          lines: txLines,
          userId: req.user._id,
          doctor: txSale.doctor || null,
          costCenter: txCostCenter,
          session,
        });
        txSale.journalEntry = txEntry._id;
        let costEntry = null;
        if (costLines.length) {
          costEntry = await createEntry({
            clinicId: req.clinicId,
            date: saleDate,
            description: `Costo venta ${txSale.saleNumber}`,
            source: 'VENTA',
            sourceRef: txSale._id,
            sourceModel: 'Sale',
            sourceAction: 'POST_COST',
            lines: costLines,
            userId: req.user._id,
            doctor: txSale.doctor || null,
            costCenter: txCostCenter,
            session,
          });
          txSale.costJournalEntry = costEntry._id;
        }
        await txSale.save({ session });

        // El detalle del saldo a favor por paciente, en la MISMA transacción que el
        // asiento: lo que dejó de más y lo que usó (ver utils/saldoAFavor).
        if (excedente > 0.01) {
          await registrarSaldo({
            clinic: req.clinicId, patient, type: 'ANTICIPO', amount: excedente, date: saleDate,
            sale: txSale._id, description: `Excedente de la venta ${txSale.saleNumber}`, createdBy: req.user._id,
          }, { session });
        }
        for (const [nota, usado] of usoDeSaldo) {
          await registrarSaldo({
            clinic: req.clinicId, patient, type: 'APLICACION', amount: -usado, date: saleDate, creditNote: nota || null,
            sale: txSale._id, createdBy: req.user._id,
            description: `Pago de la venta ${txSale.saleNumber}${nota ? ` con la nota de crédito ${numeroDeNota.get(nota) || ''}`.trimEnd() : ''}`,
          }, { session });
        }

        // ── El dinero que entra por BANCO también entra al LIBRO DE BANCOS ──────────────
        // Una venta cobrada por transferencia debitaba la cuenta contable del banco en el
        // asiento, pero no dejaba ningún BankTransaction. Consecuencia: ese ingreso no existía
        // para el libro del banco —no aparecía en Movimientos, no se podía conciliar (la
        // conciliación solo mostraba pagos) y el `bookBalance` de la cuenta quedaba por debajo
        // de su propia cuenta contable. Cada venta por transferencia agrandaba la diferencia.
        {
          const BankTransaction = require('../models/BankTransaction');
          const BankAccount = require('../models/BankAccount');
          for (const p of txPayments) {
            if (p.method !== 'transferencia' || !p.bankAccount) continue;
            const banco = await require('../utils/bancosEmpresa').bancoDeEmpresa(p.bankAccount, req.clinicId, session);
            if (!banco) continue;
            await BankTransaction.create([{
              // En la sede del BANCO: es donde se concilia (puede ser Central).
              clinic: banco.clinic,
              bankAccount: banco._id,
              date: saleDate,
              type: 'COBRO',
              amount: p.amount,
              direction: 1,
              description: `Venta ${txSale.saleNumber}`,
              reference: p.reference || txSale.saleNumber,
              partyName: txSale.clientName || '',
              costCenter: txCostCenter || null,
              journalEntry: txEntry._id,
              sourceModel: 'Sale',
              sourceRef: txSale._id,
              createdBy: req.user._id,
            }], { session });
          }
        }

        // El movimiento de inventario apunta al asiento de COSTO (donde vive la salida de
        // inventario); si la venta no movió inventario, al asiento de la venta.
        await InventoryMovement.updateMany(
          { clinic: require('../utils/catalogoEmpresa').filtroCatalogo(req.clinicId), sourceModel: 'Sale', sourceRef: txSale._id },
          { $set: { journalEntry: (costEntry || txEntry)._id } },
          { session }
        );
        await auditarDiferencias(cc.aviso ? [cc.aviso] : [], {
          clinicId: req.clinicId, req, entity: 'sales', entityId: txSale._id, session,
        });

        // Ingreso diferido: registra un documento por cada ítem de paquete para
        // reconocer el ingreso por sesión más adelante.
        if (deferredBase > 0 && accDeferred) {
          for (const it of txSaleItems) {
            if (!isDeferred(it)) continue;
            const base = +(Number(it.taxBase || 0) + Number(it.discountTaxBase || 0)).toFixed(2);
            if (base <= 0) continue;
            const prod = txProductMap.get(String(it.product));
            await DeferredIncome.create([{
              clinic: req.clinicId,
              sourceModel: 'Sale',
              sourceRef: txSale._id,
              product: it.product,
              productName: it.productName,
              patient: txSale.patient || null,
              partyName: txSale.clientName || '',
              treatment: it.treatment || null,
              deferredAccount: accDeferred._id,
              incomeAccount: (await cuentaLocal(prod?.inventoryCategory?.incomeAccount || (prod && prod.incomeAccount))) || accDeferredIncomeTarget._id,
              total: base,
              sessionsTotal: (prod && prod.sessionsIncluded) || 0,
              issueDate: saleDate,
              createdBy: req.user._id,
            }], { session });
          }
        }

        // Cartera (CxC): abre un documento de cobro por la PARTE a crédito (que en
        // un pago total a crédito es el total, y en un pago dividido es solo la
        // porción no pagada al contado).
        if (creditoAmount > 0) {
          if (!clientesAcc) clientesAcc = await getAccount(req.clinicId, 'clientes');
          await openReceivable({
            clinic: req.clinicId,
            party: { model: 'Patient', ref: txSale.patient || null, name: txSale.clientName || '' },
            sourceModel: 'Sale',
            sourceRef: txSale._id,
            docType: 'VENTA',
            number: txSale.saleNumber,
            issueDate: saleDate,
            dueDate: txSale.dueDate || null,
            total: creditoAmount,
            account: clientesAcc._id,
          }, { session });
        }
        // Aviso (no bloqueante) por servicios sin categoría: su ingreso fue al rol genérico
        // 'ingresoServicios'. Conviene categorizarlos para que el ingreso vaya a la cuenta de
        // su categoría (a diferencia del costo, aquí no se bloquea: el genérico es válido).
        if (uncategorizedServices.size) {
          saleWarnings.push(
            `Servicios sin categoría de inventario (su ingreso fue a la cuenta genérica): ${[...uncategorizedServices].join(', ')}. `
            + 'Asígneles una categoría de tipo SERVICIO en Inventario → Categorías para contabilizar su ingreso en la cuenta de la categoría.'
          );
        }
        // El cobro y su documento local se confirman juntos. Si falla guardar
        // la factura, la transacción tampoco registra venta, caja ni inventario.
        await require('../services/saleInvoice').ensureSaleInvoice(txSale, session);
        return txSale._id;
      });

      try {
        await require('./invoiceController').processSaleInvoice(txSaleId);
      } catch (e) {
        saleWarnings.push(`La factura quedó guardada pendiente de emisión: ${e.message}`);
      }
      const txPopulated = await Sale.findById(txSaleId)
        .populate('invoice', 'estado estab ptoEmi secuencial errorUltimo importeTotal')
        .populate('patient', 'firstName lastName cedula')
        .populate('createdBy', 'name');
      emitToClinic(req.clinicId, 'sale:created', { id: txSaleId });
      // Constancia en Observaciones del paciente: qué se llevó, cuánto, cómo y quién cobró.
      require('../utils/observacionesAutomaticas').registrarVenta(txSaleId, req.user._id);
      // Evento de dominio para el motor de workflows (trigger sale_created).
      if (txPopulated.patient?._id) {
        const { emitDomainEvent, DOMAIN_EVENTS } = require('../utils/events');
        emitDomainEvent(DOMAIN_EVENTS.SALE_CREATED, {
          clinicId: String(req.clinicId),
          patientId: String(txPopulated.patient._id),
          saleId: String(txSaleId),
          // Sin esto, el filtro "solo si incluye este servicio" del disparador
          // de venta nunca coincidía.
          services: (txPopulated.items || []).map((it) => String(it.product)).filter(Boolean),
        });
      }
      const responseBody = txPopulated.toObject ? txPopulated.toObject() : txPopulated;
      if (saleWarnings.length) responseBody.warnings = saleWarnings;
      return res.status(201).json(responseBody);
    }
  } catch (error) {
    // Carrera de idempotencia: otra petición con la misma clave ganó. Devolvemos esa venta.
    if ((error.code === 11000 || error.code === 'IDEMPOTENT_SALE') && idempotencyKey) {
      const existingSale = await Sale.findOne({ clinic: req.clinicId, idempotencyKey })
        .populate('patient', 'firstName lastName cedula')
        .populate('createdBy', 'name');
      if (existingSale) return res.status(200).json(existingSale);
    }
    // Un error de negocio (400/409) lleva SU mensaje y su payload (p.ej. el código
    // COST_CENTER_MISMATCH con la bodega y los dos centros): la pantalla necesita poder
    // explicarlo y ofrecer la confirmación. Solo un fallo inesperado queda genérico.
    res.status(error.status || 500).json({
      message: error.status ? error.message : 'Error al crear venta',
      ...(error.code === 'DISCOUNT_CHANGED' ? { code: error.code } : {}),
      ...(error.payload || {}),
      error: error.message,
    });
  }
};

/**
 * Reversa una venta dentro de una transacción: devuelve stock/kardex, reversa
 * los asientos (venta, cobros, ingresos diferidos), anula movimientos bancarios,
 * deshace el progreso de tratamientos y cierra la CxC. Reutilizable desde la
 * anulación de venta y desde la anulación de la factura electrónica asociada.
 *
 * @param {object} opts.allowInvoiced  Si true, no bloquea cuando la venta tiene
 *   factura AUTORIZADO (se usa al anular la propia factura electrónica).
 */
async function reverseSaleTx(session, { clinicId, saleId, userId, reversalDate, allowInvoiced = false }) {
  const sale = await Sale.findOne({ _id: saleId, clinic: clinicId })
    .populate('invoice')
    .session(session);
  if (!sale) throw Object.assign(new Error('Venta no encontrada'), { status: 404 });
  if (sale.status === 'anulada') throw Object.assign(new Error('La venta ya esta anulada'), { status: 400 });
  if (sale.invoice?.emitiendoHasta > new Date()) throw Object.assign(new Error('La factura se está emitiendo. Espera a que termine antes de anular la venta.'), { status: 409 });
  if (!allowInvoiced && sale.invoice && sale.invoice.estado === 'AUTORIZADO') {
    throw Object.assign(
      new Error('No se puede anular: tiene factura autorizada por el SRI. Anule primero la factura electronica.'),
      { status: 400 }
    );
  }

  // Con una nota de crédito vigente, parte de la venta ya se dio de baja: anularla entera
  // devolvería dos veces el dinero y el inventario.
  if (sale.invoice && await require('../models/CreditDebitNote').exists({
    refModel: 'Invoice', refDoc: sale.invoice._id, kind: 'NC', estado: { $ne: 'ANULADA' },
  }).session(session)) {
    throw Object.assign(new Error('La factura de esta venta tiene una nota de crédito. Anula primero la nota de crédito.'), { status: 409 });
  }

  // Una venta ya incluida en un depósito o liquidación no puede desaparecer del
  // submayor mientras el documento de Tesorería siga vigente. Deshacer primero
  // esos documentos conserva la trazabilidad del dinero hasta el banco.
  const CashDeposit = require('../models/CashDeposit');
  const CreditCardBatch = require('../models/CreditCardBatch');
  const CardSettlement = require('../models/CardSettlement');
  const Payment = require('../models/Payment');
  const JournalEntry = require('../models/JournalEntry');
  const activeDeposit = sale.cashDeposit && await CashDeposit.exists({ _id: sale.cashDeposit, status: 'REGISTRADO' }).session(session);
  const depositedCollection = await JournalEntry.exists({ clinic: clinicId, sourceModel: 'Sale', sourceRef: sale._id,
    source: 'COBRO', cashDeposit: { $ne: null }, isReversed: false }).session(session);
  if (activeDeposit || depositedCollection) {
    throw Object.assign(new Error('Anula primero el depósito de efectivo de esta venta o sus cobros'), { status: 409 });
  }
  const activeSettlement = (sale.cardSettlement && await CardSettlement.exists({ _id: sale.cardSettlement,
    clinic: clinicId, status: 'CONTABILIZADO' }).session(session)) ||
    await CardSettlement.exists({ clinic: clinicId, status: 'CONTABILIZADO',
      'sourceSales.sale': sale._id }).session(session);
  const activeBatch = await CreditCardBatch.exists({ clinic: clinicId, status: { $ne: 'ANULADO' }, 'vouchers.sale': sale._id }).session(session);
  if (activeSettlement || activeBatch) {
    throw Object.assign(new Error('Anula primero la liquidación y el lote de tarjeta de esta venta'), { status: 409 });
  }
  const refs = [sale._id, sale.invoice?._id].filter(Boolean);
  const activePayment = await Payment.exists({ clinic: clinicId, type: 'COBRO', status: 'REGISTRADO',
    $or: [{ 'applications.docRef': { $in: refs } }, { 'applications.appliedTo.sourceRef': { $in: refs } }] }).session(session);
  if (activePayment) {
    throw Object.assign(new Error('Anula primero los cobros registrados sobre esta venta o factura'), { status: 409 });
  }

  await assertPeriodOpen(clinicId, reversalDate, { session });

  // SALDO A FAVOR: se deshace lo que movió la venta (lo que dejó y lo que usó). Va
  // primero porque puede impedir la anulación: si lo que dejó ya se gastó.
  await require('../utils/saldoAFavor').revertirDe({
    clinicId, filtro: { sale: sale._id }, userId, date: reversalDate, session,
  });
  // SESIONES PREPAGADAS: se anulan con la venta, salvo que ya se usaran en otras citas.
  await require('../utils/sesionesPrepagadas').anularDeVenta({ saleId: sale._id, session });
  if (await require('../models/CareApplication').exists({ sale: sale._id, status: 'confirmed' }).session(session)) {
    throw Object.assign(new Error('La venta ya tiene una aplicación confirmada. Revisa la aplicación antes de anular el cobro.'), { status: 409 });
  }
  // ÍTEMS DEL PACIENTE: lo que dejó guardado se anula (salvo que ya se le aplicara) y lo
  // que esta venta usó de compras anteriores vuelve a estar a su nombre.
  await require('../utils/itemsDelPaciente').anularDeVenta({ saleId: sale._id, session });

  // Kardex: devuelve a sus capas originales lo consumido por las salidas de esta venta.
  // Por documento en la empresa: la salida lleva la sucursal de su bodega (utils/sucursalDeBodega).
  const salidas = await InventoryMovement.find({
    clinic: require('../utils/catalogoEmpresa').filtroCatalogo(clinicId),
    sourceModel: 'Sale',
    sourceRef: sale._id,
    type: 'salida',
    reversedAt: null,
  }).session(session);
  for (const mov of salidas) {
    await kardex.reverseIssue({ consumption: (mov.layerConsumption || []).map((c) => ({ layerId: c.layer, qty: c.qty })) }, session);
  }

  await require('../services/applicationBilling').release(sale, session);
  for (const item of sale.items) {
    if (item.applicationMaterialIds?.length) continue;
    if (item.category === 'servicio') continue;
    // Lo dejó en la clínica: nunca salió del inventario, no hay nada que devolver.
    if (item.delivery === 'en_clinica') continue;
    // Compuesto: no salió él sino sus componentes, que vuelven con los vinculados (abajo).
    if (item.composite) continue;
    // Catálogo compartido: el producto por su _id, no por la sucursal de la venta (si no,
    // anular desde otra sucursal no devolvía el stock; ver createSale).
    const prod = await Product.findOne({ _id: item.product })
      .select('unlimited category stock averageCost purchasePrice')
      .session(session);
    if (prod && (prod.unlimited || prod.category === 'servicio')) continue;
    await Product.updateOne(
      { _id: item.product },
      { $inc: { stock: item.stockMoved ?? item.quantity } },
      { session }
    );
    // El costo promedio sale de las capas de ESTA sucursal: solo se recalcula en el
    // producto de esta sucursal (como antes), para no pisarlo con el de otra sede.
    const cur = await kardex.currentStock({ clinicId, product: item.product }, session);
    await Product.updateOne(
      { _id: item.product, clinic: require('../utils/catalogoEmpresa').filtroCatalogo(clinicId) },
      { $set: { averageCost: cur.averageCost } },
      { session }
    );
    const unitCost = Number(prod?.averageCost || prod?.purchasePrice || 0);
    await InventoryMovement.create([{
      clinic: clinicId,
      product: item.product,
      type: 'entrada',
      quantity: item.quantity,
      unitCost,
      totalCost: +(Number(item.quantity || 0) * unitCost).toFixed(2),
      // La devolución vuelve a la MISMA bodega y al MISMO centro de la venta: anular no
      // reclasifica nada (y el kardex de esa bodega tiene que ver la entrada).
      warehouse: item.warehouse || sale.warehouse || null,
      costCenter: sale.costCenter || null,
      movementDate: reversalDate,
      dateSource: 'DOCUMENTO',
      reason: 'Anulacion de venta',
      reference: sale.saleNumber,
      sourceModel: 'Sale',
      sourceRef: sale._id,
      createdBy: userId,
    }], { session });
  }

  // Ítems vinculados: vuelve exactamente lo que bajó del stock (las capas ya se
  // devolvieron arriba con las salidas de la venta).
  for (const item of sale.items) {
    for (const l of item.linkedItems || []) {
      if (!(Number(l.stockMoved) > 0)) continue;
      await Product.updateOne({ _id: l.product }, { $inc: { stock: l.stockMoved } }, { session });
      const cur = await kardex.currentStock({ clinicId, product: l.product }, session);
      await Product.updateOne({ _id: l.product, clinic: require('../utils/catalogoEmpresa').filtroCatalogo(clinicId) }, { $set: { averageCost: cur.averageCost } }, { session });
      await InventoryMovement.create([{
        clinic: clinicId,
        product: l.product,
        type: 'entrada',
        quantity: l.quantity,
        unitCost: l.quantity > 0 ? +(Number(l.cost || 0) / l.quantity).toFixed(4) : 0,
        totalCost: +Number(l.cost || 0).toFixed(2),
        warehouse: l.warehouse || sale.warehouse || null,
        costCenter: sale.costCenter || null,
        movementDate: reversalDate,
        dateSource: 'DOCUMENTO',
        reason: `Anulacion de venta (usado en ${item.productName})`,
        reference: sale.saleNumber,
        sourceModel: 'Sale',
        sourceRef: sale._id,
        createdBy: userId,
      }], { session });
    }
  }

  // Revertir cobros previos (venta a crédito): reversa cada asiento de COBRO y
  // anula su movimiento bancario para que Clientes y caja/banco queden cuadrados.
  const BankTransaction = require('../models/BankTransaction');
  const cobros = await JournalEntry.find({
    clinic: clinicId,
    sourceModel: 'Sale',
    sourceRef: sale._id,
    source: 'COBRO',
    status: 'CONTABILIZADO',
    isReversed: false,
  }).session(session);
  for (const cobro of cobros) {
    await reverseEntry({
      clinicId,
      entryId: cobro._id,
      userId,
      reason: `Anulacion venta ${sale.saleNumber}`,
      date: reversalDate,
      session,
    });
  }
  // Movimientos bancarios de la venta (el cobro por transferencia del mostrador y los abonos
  // posteriores de la CxC): se anulan y se DESCUENTA su efecto del saldo de la cuenta. Con un
  // `updateMany` masivo no se descontaba —el gancho que mantiene `bookBalance` solo corre al
  // crear—, así que anular una venta cobrada por banco dejaba el saldo del banco inflado.
  const BankAccount = require('../models/BankAccount');
  // En cualquier sede de la empresa: el movimiento vive en la sede del banco (nov-2026).
  const bancarios = await BankTransaction.find({
    clinic: { $in: await require('../utils/bancosEmpresa').sedesEmpresa(clinicId) },
    sourceModel: 'Sale', sourceRef: sale._id, voided: false,
  }).session(session);
  for (const bt of bancarios) {
    bt.voided = true;
    bt.voidedAt = reversalDate;
    bt.voidedBy = userId;
    bt.voidReason = `Anulacion venta ${sale.saleNumber}`;
    await bt.save({ session });
    await BankAccount.updateOne(
      { _id: bt.bankAccount },
      { $inc: { bookBalance: -(Number(bt.amount || 0) * Number(bt.direction || 0)) } },
      { session }
    );
  }

  // Revertir el progreso de tratamiento que esta venta marcó como cumplido.
  for (const item of sale.items) {
    if (!item.treatment) continue;
    const treatment = await Treatment.findOne({ _id: item.treatment, clinic: clinicId }).session(session);
    if (!treatment) continue;
    const idx = treatment.items.findIndex((x) => String(x.product) === String(item.product));
    if (idx < 0) continue;
    const before = treatment.items[idx].completionRefs.length;
    treatment.items[idx].completionRefs = treatment.items[idx].completionRefs.filter(
      (r) => !(r.type === 'sale' && String(r.ref) === String(sale._id))
    );
    if (treatment.items[idx].completionRefs.length !== before) {
      treatment.items[idx].completed = Math.max(0, (treatment.items[idx].completed || 0) - item.quantity);
    }
    if (treatment.status === 'completado') treatment.status = 'activo';
    await treatment.save({ session });
  }

  if (sale.journalEntry) {
    await reverseEntry({
      clinicId,
      entryId: sale.journalEntry,
      userId,
      reason: 'Anulacion venta',
      date: reversalDate,
      session,
    });
  }
  const paymentCorrections = await JournalEntry.find({ clinic: clinicId, sourceModel: 'Sale', sourceRef: sale._id,
    sourceAction: /^PAYMENT_CORRECTION:/, status: 'CONTABILIZADO', isReversed: false }).session(session);
  for (const correction of paymentCorrections) {
    await reverseEntry({ clinicId, entryId: correction._id, userId, reason: 'Anulacion venta (correccion de cobro)', date: reversalDate, session });
  }
  // Anula TAMBIÉN el asiento de costo de venta (segundo asiento de la venta). Se reversa
  // solo si sigue vigente: un asiento ya reversado (p.ej. por una edición previa) lanzaría.
  if (sale.costJournalEntry) {
    const costEntry = await JournalEntry.findOne({ _id: sale.costJournalEntry, clinic: clinicId }).session(session);
    if (costEntry && costEntry.status === 'CONTABILIZADO' && !costEntry.isReversed) {
      await reverseEntry({
        clinicId,
        entryId: sale.costJournalEntry,
        userId,
        reason: 'Anulacion venta (costo)',
        date: reversalDate,
        session,
      });
    }
  }
  // Ingreso diferido: reversa los asientos de reconocimiento ya emitidos y anula los documentos.
  const deferreds = await DeferredIncome.find({
    clinic: clinicId, sourceModel: 'Sale', sourceRef: sale._id, status: { $ne: 'ANULADO' },
  }).session(session);
  for (const di of deferreds) {
    const recEntries = await JournalEntry.find({
      clinic: clinicId, sourceModel: 'DeferredIncome', sourceRef: di._id,
      status: 'CONTABILIZADO', isReversed: false,
    }).session(session);
    for (const re of recEntries) {
      await reverseEntry({
        clinicId, entryId: re._id, userId,
        reason: `Anulacion venta ${sale.saleNumber}`, date: reversalDate, session,
      });
    }
    di.status = 'ANULADO';
    await di.save({ session });
  }

  // Cartera: anula el documento de cobro (CxC) si la venta era a crédito.
  await voidReceivable({ clinicId, sourceModel: 'Sale', sourceRef: sale._id }, { session });

  for (const id of sale.discountUses || []) {
    await Discount.updateOne({ _id: id, usedCount: { $gt: 0 } }, { $inc: { usedCount: -1 } }, { session });
  }

  sale.status = 'anulada';
  for (const product of new Set(salidas.map((m) => String(m.product)))) {
    await require('../utils/inventoryStock').syncProductStock(product, session);
  }
  sale.balance = 0;
  await sale.save({ session });
  await require('../models/Invoice').updateMany({ sale: sale._id, xmlFirmado: null,
    estado: { $in: ['PENDIENTE_EMISION', 'EN_COLA', 'ERROR'] } }, { $set: {
      estado: 'ANULADA', anuladaAt: new Date(), anuladaBy: userId,
      motivoAnulacion: 'Venta anulada antes de emitir la factura', proximoReintento: null,
    } }, { session });
  return { message: 'Venta anulada exitosamente' };
}

exports.reverseSaleTx = reverseSaleTx;

/**
 * Anula una venta. Si tenía factura emitida, debe anularse antes la factura
 * (proceso aparte por el SRI). Esta acción solo cubre la venta interna.
 */
exports.cancelSale = async (req, res) => {
  try {
    {
      const result = await runInTransaction(async (session) => {
        const reversalDate = req.body.date ? new Date(req.body.date) : new Date();
        return reverseSaleTx(session, {
          clinicId: req.clinicId,
          saleId: req.params.id,
          userId: req.user._id,
          reversalDate,
        });
      });
      require('../utils/observacionesAutomaticas').registrarVenta(req.params.id, req.user._id);
      return res.json(result);
    }
  } catch (error) {
    res.status(error.status || 500).json({ message: 'Error al anular venta', error: error.message });
  }
};

/**
 * Registra el cobro (total o parcial) de una venta a crédito (CxC):
 * Débito caja/banco, crédito Clientes; reduce el saldo de la venta.
 * Body: { amount, paymentMethod: 'efectivo'|'transferencia', bankAccount?, date? }
 */
exports.collectSale = async (req, res) => {
  try {
    const BankAccount = require('../models/BankAccount');
    const BankTransaction = require('../models/BankTransaction');
    {
      const result = await runInTransaction(async (session) => {
        const sale = await Sale.findOne({ _id: req.params.id, clinic: req.clinicId }).session(session);
        if (!sale) throw Object.assign(new Error('Venta no encontrada'), { status: 404 });
        if (sale.status !== 'completada') throw Object.assign(new Error('La venta no esta activa'), { status: 400 });
        // Se cobra sobre cualquier venta con saldo pendiente: crédito total o la
        // parte a crédito de un pago dividido (mixto).
        if (sale.paid || Number(sale.balance || 0) <= 0.01) throw Object.assign(new Error('La venta no tiene saldo pendiente por cobrar'), { status: 400 });

        const amount = +(Number(req.body.amount) || 0).toFixed(2);
        if (amount <= 0) throw Object.assign(new Error('Monto invalido'), { status: 400 });
        if (amount > Number(sale.balance || 0) + 0.01) {
          throw Object.assign(new Error(`El monto excede el saldo (${Number(sale.balance || 0).toFixed(2)})`), { status: 400 });
        }

        const method = req.body.paymentMethod || 'efectivo';
        if (!['efectivo', 'transferencia'].includes(method)) {
          throw Object.assign(new Error('Este cobro directo solo admite efectivo o transferencia; registra otros medios desde Pagos / Cobros'), { status: 400 });
        }
        if (method === 'transferencia' && !req.body.bankAccount) {
          throw Object.assign(new Error('Selecciona la cuenta bancaria para el cobro por transferencia'), { status: 400 });
        }
        const date = req.body.date ? new Date(req.body.date) : new Date();
        await assertPeriodOpen(req.clinicId, date, { session });

        const clientes = await getAccount(req.clinicId, 'clientes');
        let debitAcc;
        let bank = null;
        if (method === 'transferencia' && req.body.bankAccount) {
          bank = await require('../utils/bancosEmpresa').bancoDeEmpresa(req.body.bankAccount, req.clinicId, session);
          if (!bank) throw Object.assign(new Error('Cuenta bancaria no encontrada'), { status: 404 });
          const ChartOfAccount = require('../models/ChartOfAccount');
          debitAcc = await ChartOfAccount.findById(bank.chartAccount).session(session);
        } else {
          debitAcc = await getAccount(req.clinicId, 'caja');
        }

        const sourceAction = req.body.idempotencyKey
          ? `COLLECT:${req.body.idempotencyKey}`
          : `COLLECT:${Date.now()}:${Math.random().toString(36).slice(2)}`;
        const entry = await createEntry({
          clinicId: req.clinicId,
          date,
          description: `Cobro venta ${sale.saleNumber}`,
          source: 'COBRO',
          sourceRef: sale._id,
          sourceModel: 'Sale',
          sourceAction,
          lines: [
            { account: debitAcc._id, debit: amount, credit: 0, description: `Cobro ${sale.saleNumber}` },
            { account: clientes._id, debit: 0, credit: amount, description: `Cobro ${sale.saleNumber}` },
          ],
          userId: req.user._id,
          session,
        });

        if (bank) {
          await BankTransaction.create([{
            clinic: bank.clinic,   // sede del banco: donde se concilia
            bankAccount: bank._id,
            date,
            type: 'COBRO',
            amount,
            direction: 1,
            description: `Cobro venta ${sale.saleNumber}`,
            reference: sale.saleNumber,
            journalEntry: entry._id,
            sourceModel: 'Sale',
            sourceRef: sale._id,
            createdBy: req.user._id,
          }], { session });
        }

        // Cartera (CxC): asegura el documento de cobro y aplica el abono. Idempotente:
        // si la venta es anterior al subledger, lo abre reconstruyendo el saldo previo.
        // El total de la CxC es la PARTE a crédito (en un pago dividido no es el total
        // de la venta, sino la porción no pagada al contado).
        const creditTotal = (sale.payments && sale.payments.length)
          ? +sale.payments.filter((p) => p.method === 'credito').reduce((s, p) => s + (p.amount || 0), 0).toFixed(2)
          : Number(sale.total || 0);
        await openReceivable({
          clinic: req.clinicId,
          party: { model: 'Patient', ref: sale.patient || null, name: sale.clientName || '' },
          sourceModel: 'Sale',
          sourceRef: sale._id,
          docType: 'VENTA',
          number: sale.saleNumber,
          issueDate: sale.createdAt || date,
          dueDate: sale.dueDate || null,
          total: creditTotal,
          applied: +(creditTotal - Number(sale.balance || 0)).toFixed(2),
          account: clientes._id,
        }, { session });
        await applyToReceivable({ clinicId: req.clinicId, sourceModel: 'Sale', sourceRef: sale._id, amount }, { session });

        sale.balance = +(Number(sale.balance || 0) - amount).toFixed(2);
        sale.paid = sale.balance <= 0.01;
        if (sale.paid) sale.balance = 0;
        await sale.save({ session });
        return {
          ok: true,
          balance: sale.balance,
          paid: sale.paid,
          patientId: sale.patient,
          saleId: sale._id,
          amount,
          entryId: entry._id,
        };
      });
      // Evento de dominio: cobro registrado a un paciente (dispara CAPI Purchase).
      if (result.patientId && result.amount > 0) {
        const { emitDomainEvent, DOMAIN_EVENTS } = require('../utils/events');
        emitDomainEvent(DOMAIN_EVENTS.PAYMENT_RECEIVED, {
          clinicId: String(req.clinicId),
          patientId: String(result.patientId),
          saleId: String(result.saleId),
          paymentId: String(result.entryId),
          total: Number(result.amount),
        });
      }
      return res.json({ ok: result.ok, balance: result.balance, paid: result.paid });
    }
  } catch (e) { res.status(e.status || 400).json({ message: e.message }); }
};

/*
 * NOTA CONTABLE: aquí vivía `editJournalSale`, que permitía reescribir a mano el asiento de
 * una venta ya contabilizada. Se ELIMINÓ: un asiento contabilizado es inmutable. Para
 * corregirlo se ANULA la venta (que reversa el asiento de ingreso y el de costo) y se rehace.
 */
