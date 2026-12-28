const CreditDebitNote = require('../models/CreditDebitNote');
const Invoice = require('../models/Invoice');
const PurchaseInvoice = require('../models/PurchaseInvoice');
const { createEntry, reverseEntry, runInTransaction, assertPeriodOpen } = require('../utils/accounting');
const { getAccount } = require('../utils/accountMap');
const Clinic = require('../models/Clinic');
const { configDeEmpresa } = require('../services/puntoEmision');
const { documentoDeLaEmpresa } = require('../services/scopedDocuments');
const { applyToPayable, unapplyFromPayable } = require('../utils/subledger');
const notasDeFactura = require('../services/creditNotes');
const emision = require('../services/creditNoteEmission');
const Supplier = require('../models/Supplier');
const { nameSearchFilter } = require('../utils/nameSearch');
const { dia } = require('../utils/invoiceListFilter');

const SIN_XML = '-xmlFirmado -xmlAutorizado';
const responder = (res, e) => res.status(e.status || 400).json({ message: e.message, code: e.code });

/** Sucursales de la empresa de la activa: las facturas y notas se buscan en todas. */
async function sedesDeLaEmpresa(req) {
  const { hermanas } = require('../utils/planEmpresa');
  return [...new Set([...(await hermanas(req.clinicId)), String(req.userClinicId || req.clinicId)])];
}

/** Número de la NOTA: completo («001-002-000000007», con o sin guiones y ceros) o solo «7». */
function filtroNumero(texto) {
  const partes = texto.match(/^(\d{1,3})[\s-]+(\d{1,3})[\s-]+(\d{1,9})$/) || texto.replace(/[\s-]+/g, '').match(/^(\d{3})(\d{3})(\d{9})$/);
  if (partes) return { serie: new RegExp(`^${partes[1].padStart(3, '0')}-?${partes[2].padStart(3, '0')}-?0*${Number(partes[3])}$`) };
  if (!/^\d{1,9}$/.test(texto)) return { _id: null };
  return { $or: [{ secuencial: new RegExp(`^0*${Number(texto)}$`) }, { serie: new RegExp(`-0*${Number(texto)}$`) }] };
}

/** Notas (dentro de `alcance`) de un cliente o proveedor, por nombre, cédula o RUC. */
async function filtroContraparte(texto, alcance) {
  const comprador = nameSearchFilter(texto, ['razonSocialComprador', 'identificacionComprador']);
  const refs = await CreditDebitNote.distinct('refDoc', alcance);
  const proveedores = await Supplier.find({
    _id: { $in: await PurchaseInvoice.distinct('supplier', { _id: { $in: refs } }) },
    ...nameSearchFilter(texto, ['razonSocial', 'nombreComercial', 'ruc']),
  }).distinct('_id');
  const [facturas, compras] = await Promise.all([
    Invoice.distinct('_id', { _id: { $in: refs }, ...comprador }),
    PurchaseInvoice.distinct('_id', { _id: { $in: refs }, supplier: { $in: proveedores } }),
  ]);
  return { $or: [comprador, { refDoc: { $in: [...facturas, ...compras] } }] };
}

exports.list = async (req, res) => {
  const { kind, direction, page = 1, limit = 20 } = req.query;
  const filter = req.companyClinicIds?.length ? { clinic: { $in: req.companyClinicIds } } : { clinic: req.clinicId };
  // Sucursal ligada a un centro (middleware/accountingScope): las notas de sus documentos,
  // y siempre las que se hicieron sobre facturas de la propia sucursal.
  if (req.costCenterScope) {
    const refs = await CreditDebitNote.distinct('refDoc', { clinic: req.clinicId });
    const [invoices, purchases] = await Promise.all([
      Invoice.find({ _id: { $in: refs }, costCenter: req.costCenterScope }).distinct('_id'),
      PurchaseInvoice.find({ _id: { $in: refs }, 'items.costCenter': req.costCenterScope }).distinct('_id'),
    ]);
    const historicas = { clinic: req.clinicId, $or: [{ refDoc: { $in: [...invoices, ...purchases] } }, { costCenter: req.costCenterScope }] };
    delete filter.clinic;
    filter.$or = [historicas, { clinic: req.userClinicId }];
  }
  if (kind) filter.kind = kind;
  if (direction) filter.direction = direction;
  // Días completos en hora de Ecuador.
  const desde = dia(req.query.startDate, false);
  const hasta = dia(req.query.endDate, true);
  if (desde || hasta) filter.fechaEmision = { ...(desde && { $gte: desde }), ...(hasta && { $lte: hasta }) };
  const numero = String(req.query.numero || '').trim();
  const contraparte = String(req.query.contraparte || '').trim();
  if (numero) filter.$and = [filtroNumero(numero)];
  if (contraparte) filter.$and = [...(filter.$and || []), await filtroContraparte(contraparte, { ...filter })];
  const total = await CreditDebitNote.countDocuments(filter);
  const items = await CreditDebitNote.find(filter)
    .select(`${SIN_XML} -intentos`)
    .sort({ fechaEmision: -1, _id: -1 })
    .skip((page - 1) * limit)
    .limit(parseInt(limit, 10)).lean();
  await ponerContraparte(items);
  res.json({ items, total, pages: Math.ceil(total / limit), currentPage: parseInt(page, 10) });
};

/** A quién es cada nota: el comprador de la factura o el proveedor de la compra. */
async function ponerContraparte(notas) {
  const de = (modelo) => notas.filter((n) => n.refModel === modelo && n.refDoc).map((n) => n.refDoc);
  const [facturas, compras] = await Promise.all([
    Invoice.find({ _id: { $in: de('Invoice') } }).select('razonSocialComprador').lean(),
    PurchaseInvoice.find({ _id: { $in: de('PurchaseInvoice') } }).select('supplier').populate('supplier', 'razonSocial').lean(),
  ]);
  const nombre = new Map([
    ...facturas.map((f) => [String(f._id), f.razonSocialComprador]),
    ...compras.map((p) => [String(p._id), p.supplier?.razonSocial]),
  ]);
  for (const n of notas) n.contraparte = n.razonSocialComprador || nombre.get(String(n.refDoc)) || '';
}

exports.get = async (req, res) => {
  const note = await documentoDeLaEmpresa(CreditDebitNote, req, req.params.id);
  if (!note) return res.status(404).json({ message: 'No encontrada' });
  res.json(note);
};

// ── NOTA DE CRÉDITO A UN CLIENTE, DESDE SU FACTURA (dic-2026) ──────────────────────────────

/** Buscador de facturas autorizadas: por número (en cualquier formato), cliente o identificación. */
exports.buscarFacturas = async (req, res) => {
  try {
    const { invoiceListFilter } = require('../utils/invoiceListFilter');
    let q = String(req.query.q || '').trim();
    const filtro = { clinic: { $in: await sedesDeLaEmpresa(req) }, estado: 'AUTORIZADO' };
    if (/^\d{49}$/.test(q)) { filtro.claveAcceso = q; q = ''; }
    // «001001000001515» escrito seguido, o con espacios en vez de guiones.
    const seguido = q.replace(/[\s-]+/g, '').match(/^(\d{3})(\d{3})(\d{9})$/);
    if (seguido) q = seguido.slice(1).join('-');
    const facturas = await Invoice.find({ ...filtro, ...(await invoiceListFilter({ q })) })
      .select('clinic sale estab ptoEmi secuencial fechaEmision razonSocialComprador identificacionComprador importeTotal createdAt')
      .sort({ createdAt: -1, _id: -1 }).limit(20).lean();
    const [notas, sedes] = await Promise.all([
      CreditDebitNote.find({ refModel: 'Invoice', kind: 'NC', refDoc: { $in: facturas.map((f) => f._id) }, estado: { $ne: 'ANULADA' } })
        .select('refDoc total').lean(),
      Clinic.find({ _id: { $in: facturas.map((f) => f.clinic) } }).select('name').lean(),
    ]);
    const sede = new Map(sedes.map((c) => [String(c._id), c.name]));
    res.json(facturas.map((f) => ({
      _id: f._id, numero: notasDeFactura.numeroDe(f), fecha: f.fechaEmision, cliente: f.razonSocialComprador || '',
      identificacion: f.identificacionComprador || '', total: f.importeTotal, sucursal: sede.get(String(f.clinic)) || '',
      acreditado: notasDeFactura.totalDeNotas(notas.filter((n) => String(n.refDoc) === String(f._id))),
    })));
  } catch (e) { responder(res, e); }
};

/** Todo lo que se llena solo al elegir la factura. */
exports.datosDeFactura = async (req, res) => {
  try {
    const invoice = await documentoDeLaEmpresa(Invoice, req, req.params.invoiceId);
    if (!invoice) return res.status(404).json({ message: 'Factura no encontrada' });
    res.json(await notasDeFactura.facturaParaNota(invoice));
  } catch (e) { responder(res, e); }
};

/** Crea la nota desde la factura y la envía al SRI. Body: { lineas, motivo, tipo }. */
exports.crearDesdeFactura = async (req, res) => {
  let noteId = null;
  try {
    const invoice = await documentoDeLaEmpresa(Invoice, req, req.params.invoiceId);
    if (!invoice) return res.status(404).json({ message: 'Factura no encontrada' });
    // Antes de mover nada: que haya firma y punto de emisión.
    const preparada = await emision.prepararEmision({ invoice, userId: req.user._id });
    noteId = await notasDeFactura.registrar({ invoice, lineas: req.body.lineas, motivo: req.body.motivo, tipo: req.body.tipo, userId: req.user._id });
    const note = await emision.emitir(await CreditDebitNote.findById(noteId), req.user._id, preparada);
    res.status(201).json({ note: sinXml(note), message: emision.mensajeDe(note) });
  } catch (e) {
    if (!noteId) return responder(res, e);
    // Ya quedó registrada: el fallo es solo del envío y se reintenta desde la lista.
    console.error('[creditNotes] envío', e);
    const note = await CreditDebitNote.findById(noteId).select(SIN_XML);
    res.status(201).json({ note, message: `La nota quedó registrada, pero no se pudo enviar al SRI: ${e.message}` });
  }
};

function sinXml(note) {
  const { xmlFirmado, xmlAutorizado, ...resto } = note.toObject();
  return resto;
}

/** PDF (RIDE) de la nota emitida. */
exports.pdf = async (req, res) => {
  try {
    const note = await documentoDeLaEmpresa(CreditDebitNote, req, req.params.id);
    if (!note) return res.status(404).json({ message: 'Nota no encontrada' });
    if (!note.xmlFirmado && !note.xmlAutorizado) return res.status(400).json({ message: 'Esta nota no se emitió desde el sistema: no tiene PDF.' });
    const [config, clinic] = await Promise.all([configDeEmpresa(note.clinic), Clinic.findById(note.clinic)]);
    const pdf = await require('../modules/invoicing/ec/ride').buildRidePdf({
      invoice: note, sale: null, config, clinic, autorizacion: { fechaAutorizacion: note.fechaAutorizacion },
    });
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `inline; filename="nota-credito-${note.serie}.pdf"`);
    res.send(pdf);
  } catch (e) { res.status(500).json({ message: 'Error al generar el PDF' }); }
};

function affectedSerie(origin) {
  return origin.serie || `${origin.estab || ''}-${origin.ptoEmi || ''}-${origin.secuencial || ''}`;
}

/**
 * Tarifa y desglose por tarifa de una nota de crédito/débito.
 *  - Si el cuerpo trae un `taxBreakdown` explícito, se respeta.
 *  - Si trae `ivaRate`, se usa esa tarifa.
 *  - Si no, se infiere del IVA: IVA>0 ⇒ toda la base es gravada (≠0%); IVA=0 ⇒ tarifa 0%.
 * La declaración SRI resta la nota de la base de su misma tarifa a partir de esto.
 */
function deriveNoteTax(body = {}, subtotal, iva) {
  const num = (x) => +Number(x || 0).toFixed(2);
  const inferRate = (base, tax) => {
    if (!tax || !base) return 0;
    const known = [5, 12, 13, 14, 15];
    return known.find((rate) => Math.abs(num(base * rate / 100) - tax) <= 0.01) || null;
  };
  if (body.taxBreakdown && typeof body.taxBreakdown === 'object') {
    const tb = body.taxBreakdown;
    const taxBreakdown = {
      base0: num(tb.base0), baseGravada: num(tb.baseGravada), baseExento: num(tb.baseExento),
      baseNoObjeto: num(tb.baseNoObjeto), iva: num(tb.iva != null ? tb.iva : iva),
    };
    const rate = body.ivaRate != null ? Number(body.ivaRate) : inferRate(taxBreakdown.baseGravada, taxBreakdown.iva);
    return { ivaRate: rate, taxBreakdown };
  }
  const rate = body.ivaRate != null ? Number(body.ivaRate) : inferRate(subtotal, iva);
  const gravada = rate > 0 || iva > 0;
  return {
    ivaRate: rate,
    taxBreakdown: {
      base0: gravada ? 0 : num(subtotal),
      baseGravada: gravada ? num(subtotal) : 0,
      baseExento: 0,
      baseNoObjeto: 0,
      iva: num(iva),
    },
  };
}

async function getOrigin(refModel, refDoc, clinicId, session) {
  if (refModel === 'Invoice') return Invoice.findOne({ _id: refDoc, clinic: clinicId }).session(session);
  if (refModel === 'PurchaseInvoice') return PurchaseInvoice.findOne({ _id: refDoc, clinic: clinicId }).session(session);
  return null;
}

exports.create = async (req, res) => {
  try {
    const noteId = await runInTransaction(async (session) => {
      const { kind, direction, refModel, refDoc, motivo, items, subtotal, iva, total, fechaEmision, estab, ptoEmi, secuencial, autorizacion } = req.body;
      if (!['NC', 'ND'].includes(kind)) throw Object.assign(new Error('kind invalido'), { status: 400 });
      if (!['EMITIDA', 'RECIBIDA'].includes(direction)) throw Object.assign(new Error('direction invalido'), { status: 400 });

      // Una fecha sin hora es ese día en Ecuador (a medianoche UTC caía el día anterior).
      const noteDate = fechaEmision ? new Date(/^\d{4}-\d{2}-\d{2}$/.test(fechaEmision) ? `${fechaEmision}T12:00:00-05:00` : fechaEmision) : new Date();
      const noteSubtotal = +Number(subtotal || 0).toFixed(2);
      const noteIva = +Number(iva || 0).toFixed(2);
      const noteTotal = +Number(total || (noteSubtotal + noteIva)).toFixed(2);
      if (noteTotal <= 0) throw Object.assign(new Error('Total de nota invalido'), { status: 400 });

      // Tarifa/desglose de la nota: para que las declaraciones SRI resten la nota de la
      // base de su MISMA tarifa. Se toma el desglose explícito si viene; si no, se infiere
      // del IVA (>0 ⇒ base gravada ≠0%, =0 ⇒ base tarifa 0%).
      const { ivaRate: noteRate, taxBreakdown: noteTb } = deriveNoteTax(req.body, noteSubtotal, noteIva);
      if (noteRate == null || ![0, 5, 12, 13, 14, 15].includes(noteRate)
        || (noteIva > 0 && Math.abs(+(noteTb.baseGravada * noteRate / 100).toFixed(2) - noteIva) > 0.01)) {
        throw Object.assign(new Error('La tarifa de IVA de la nota no concilia con su base e impuesto'), { status: 400 });
      }

      // El documento puede ser de otra sucursal de la empresa: la nota se registra en la suya.
      const Modelo = { Invoice, PurchaseInvoice }[refModel];
      const propio = Modelo && await documentoDeLaEmpresa(Modelo, req, refDoc);
      const clinicId = propio?.clinic;
      const origin = propio && await getOrigin(refModel, refDoc, clinicId, session);
      if (!origin) throw Object.assign(new Error('Elige el documento al que corresponde la nota.'), { status: 404 });
      await assertPeriodOpen(clinicId, noteDate, { session });
      if (origin.estado === 'ANULADA' || origin.status === 'ANULADA') {
        throw Object.assign(new Error('No se puede emitir nota sobre documento anulado'), { status: 400 });
      }
      const anteriores = kind === 'NC' ? await CreditDebitNote.find({ refModel, refDoc: origin._id, kind, estado: { $ne: 'ANULADA' } }).select('total').session(session).lean() : [];
      const disponible = Number(origin.total || origin.importeTotal || 0) - notasDeFactura.totalDeNotas(anteriores);
      if (kind === 'NC' && noteTotal > disponible + 0.01) {
        throw Object.assign(new Error(`La nota no puede exceder el total del documento afectado (quedan $${disponible.toFixed(2)}).`), { status: 400 });
      }
      if (direction === 'RECIBIDA' && secuencial && await CreditDebitNote.exists({
        clinic: clinicId, refModel, refDoc: origin._id, kind, direction, estab, ptoEmi, secuencial, estado: { $ne: 'ANULADA' },
      }).session(session)) {
        throw Object.assign(new Error('Esa nota ya está registrada para esta compra.'), { status: 409 });
      }

      const serie = `${estab || '001'}-${ptoEmi || '001'}-${secuencial || ''}`;
      const [note] = await CreditDebitNote.create([{
        clinic: clinicId,
        kind,
        direction,
        refModel,
        refDoc,
        serieAfecta: affectedSerie(origin),
        fechaEmisionAfecta: origin.fechaEmision,
        estab,
        ptoEmi,
        secuencial,
        serie,
        fechaEmision: noteDate,
        autorizacion: autorizacion || undefined,
        motivo,
        items: items || [],
        subtotal: noteSubtotal,
        iva: noteIva,
        total: noteTotal,
        ivaRate: noteRate,
        taxBreakdown: noteTb,
        createdBy: req.user._id,
      }], { session });

      const lines = [];
      if (kind === 'NC' && direction === 'EMITIDA') {
        const ingreso = await getAccount(clinicId, 'ingresoProductos', { session });
        const ivaV = await getAccount(clinicId, 'ivaVentas', { session });
        const clientes = await getAccount(clinicId, 'clientes', { session });
        lines.push({ account: ingreso._id, debit: noteSubtotal, credit: 0, description: motivo });
        if (noteIva) lines.push({ account: ivaV._id, debit: noteIva, credit: 0, description: 'IVA NC' });
        lines.push({ account: clientes._id, debit: 0, credit: noteTotal, description: 'NC clientes' });
        if (refModel === 'Invoice') {
          origin.balance = Math.max(0, Number(origin.balance ?? origin.importeTotal ?? origin.total ?? 0) - noteTotal);
          origin.paid = origin.balance <= 0.005;
          await origin.save({ session });
        }
      } else if (kind === 'NC' && direction === 'RECIBIDA') {
        const gasto = await getAccount(clinicId, 'otrosGastos', { session });
        const ivaC = await getAccount(clinicId, 'ivaCompras', { session });
        const prov = await getAccount(clinicId, 'proveedores', { session });
        lines.push({ account: prov._id, debit: noteTotal, credit: 0, description: 'NC recibida' });
        lines.push({ account: gasto._id, debit: 0, credit: noteSubtotal, description: motivo });
        if (noteIva) lines.push({ account: ivaC._id, debit: 0, credit: noteIva, description: 'IVA NC' });
        if (refModel === 'PurchaseInvoice') {
          const saldo = Number(origin.balance ?? origin.total ?? 0);
          note.appliedToBalance = +Math.min(saldo, noteTotal).toFixed(2);
          const cartera = await require('../models/Payable').findOne({
            clinic: clinicId, sourceModel: 'PurchaseInvoice', sourceRef: origin._id, status: { $ne: 'ANULADO' },
          }).session(session);
          const amount = Math.min(note.appliedToBalance, Number(cartera?.balance || 0));
          if (amount > 0) {
            await applyToPayable({ clinicId, sourceModel: 'PurchaseInvoice', sourceRef: origin._id, amount }, { session });
            note.receivables = [{ sourceModel: 'PurchaseInvoice', sourceRef: origin._id, amount }];
          }
          origin.balance = +(saldo - note.appliedToBalance).toFixed(2);
          origin.paid = origin.balance <= 0.005;
          if (origin.paid && origin.status !== 'ANULADA') origin.status = 'PAGADA';
          await origin.save({ session });
        }
      } else if (kind === 'ND' && direction === 'EMITIDA') {
        const ingreso = await getAccount(clinicId, 'otrosIngresos', { session });
        const ivaV = await getAccount(clinicId, 'ivaVentas', { session });
        const clientes = await getAccount(clinicId, 'clientes', { session });
        lines.push({ account: clientes._id, debit: noteTotal, credit: 0, description: 'ND clientes' });
        lines.push({ account: ingreso._id, debit: 0, credit: noteSubtotal, description: motivo });
        if (noteIva) lines.push({ account: ivaV._id, debit: 0, credit: noteIva, description: 'IVA ND' });
        if (refModel === 'Invoice') {
          origin.balance = +(Number(origin.balance || 0) + noteTotal).toFixed(2);
          origin.paid = false;
          await origin.save({ session });
        }
      } else {
        const gasto = await getAccount(clinicId, 'otrosGastos', { session });
        const ivaC = await getAccount(clinicId, 'ivaCompras', { session });
        const prov = await getAccount(clinicId, 'proveedores', { session });
        lines.push({ account: gasto._id, debit: noteSubtotal, credit: 0, description: motivo });
        if (noteIva) lines.push({ account: ivaC._id, debit: noteIva, credit: 0, description: 'IVA ND' });
        lines.push({ account: prov._id, debit: 0, credit: noteTotal, description: 'ND recibida' });
        if (refModel === 'PurchaseInvoice') {
          origin.balance = +(Number(origin.balance || 0) + noteTotal).toFixed(2);
          origin.paid = false;
          if (origin.status === 'PAGADA') origin.status = 'REGISTRADA';
          await origin.save({ session });
        }
      }

      const entry = await createEntry({
        clinicId,
        date: note.fechaEmision,
        description: `${kind} ${direction} ${note.serie} - ${motivo || ''}`,
        source: kind,
        sourceRef: note._id,
        sourceModel: 'CreditDebitNote',
        sourceAction: 'POST',
        lines,
        userId: req.user._id,
        session,
      });
      note.journalEntry = entry._id;
      await note.save({ session });
      return note._id;
    });
    const note = await CreditDebitNote.findById(noteId);
    res.status(201).json(note);
  } catch (e) {
    responder(res, e);
  }
};

/** Envía al SRI una nota registrada, o reintenta una que falló o quedó pendiente. */
exports.emit = async (req, res) => {
  try {
    const note = await documentoDeLaEmpresa(CreditDebitNote, req, req.params.id);
    if (!note) return res.status(404).json({ message: 'Nota no encontrada' });
    const enviada = await emision.emitir(note, req.user._id);
    res.json({ note: sinXml(enviada), message: emision.mensajeDe(enviada) });
  } catch (e) { responder(res, e); }
};

exports.void = async (req, res) => {
  try {
    const result = await runInTransaction(async (session) => {
      const propia = await documentoDeLaEmpresa(CreditDebitNote, req, req.params.id);
      const note = propia && await CreditDebitNote.findById(propia._id).session(session);
      if (!note) throw Object.assign(new Error('No encontrada'), { status: 404 });
      emision.exigirAnulable(note, req.body);
      const clinicId = note.clinic;
      const reversalDate = req.body.date ? new Date(req.body.date) : new Date();
      await assertPeriodOpen(clinicId, reversalDate, { session });
      note.anuladaAt = new Date();
      note.anuladaBy = req.user._id;
      note.motivoAnulacion = String(req.body.motivo || '').trim() || null;

      // Hecha desde la factura: se deshace todo lo que movió, no solo el asiento.
      if (note.sale) {
        await notasDeFactura.deshacer(note, { userId: req.user._id, date: reversalDate, session });
        note.estado = 'ANULADA';
        await note.save({ session });
        return { message: 'Nota de crédito anulada' };
      }

      if (note.journalEntry) {
        await reverseEntry({
          clinicId,
          entryId: note.journalEntry,
          userId: req.user._id,
          reason: 'Anulacion NC/ND',
          date: reversalDate,
          session,
        });
      }

      const origin = await getOrigin(note.refModel, note.refDoc, clinicId, session);
      if (origin) {
        const amount = Number(note.appliedToBalance ?? note.total ?? 0);
        for (const r of note.receivables || []) {
          await unapplyFromPayable({ clinicId, sourceModel: r.sourceModel, sourceRef: r.sourceRef, amount: r.amount }, { session });
        }
        if (note.kind === 'NC') {
          origin.balance = +(Number(origin.balance || 0) + amount).toFixed(2);
          origin.paid = origin.balance <= 0.005;
          if (!origin.paid && origin.status === 'PAGADA') origin.status = 'REGISTRADA';
        } else {
          origin.balance = Math.max(0, Number(origin.balance || 0) - amount);
          origin.paid = origin.balance <= 0.005;
          if (origin.paid && origin.status && origin.status !== 'ANULADA') origin.status = 'PAGADA';
        }
        await origin.save({ session });
      }

      note.estado = 'ANULADA';
      await note.save({ session });
      return { message: 'Anulada' };
    });
    res.json(result);
  } catch (e) {
    responder(res, e);
  }
};
