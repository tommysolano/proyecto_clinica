const Sale = require('../models/Sale');
const Invoice = require('../models/Invoice');
const Patient = require('../models/Patient');
const Clinic = require('../models/Clinic');
const InvoicingConfig = require('../models/InvoicingConfig');
const { loadForSigning } = require('./invoicingConfigController');

const { breakdownFromSale } = require('../utils/invoiceTaxBreakdown');

const { generarClaveAcceso } = require('../modules/invoicing/ec/accessKey');
const { buildFacturaXml } = require('../modules/invoicing/ec/xmlBuilder');
const { signXml } = require('../modules/invoicing/ec/xadesSigner');
const { checkSriAvailability } = require('../modules/invoicing/ec/sriClient');
const { buildRidePdf } = require('../modules/invoicing/ec/ride');
const { buildAnulacionXml } = require('../modules/invoicing/ec/anular');
const {
  processInvoice,
  runInvoiceRetryQueue,
} = require('../utils/invoiceRetry');
const { isPastDocumentDate } = require('../utils/fiscalDocumentDate');
const { serieDelEmisor, serieDeFactura, reservarSecuencial, puntoDelUsuario, ambienteDelPunto, configDeEmpresa } = require('../services/puntoEmision');
const { scopedDocuments, documentoDeLaEmpresa } = require('../services/scopedDocuments');
const { invoiceListFilter } = require('../utils/invoiceListFilter');

exports.queueEmail = async (req, res) => {
  try {
    const recipient = String(req.body?.email || '').trim();
    if (!require('../services/invoiceEmail').validEmail(recipient)) return res.status(400).json({ message: 'Ingrese un correo válido.' });
    const invoice = await Invoice.findOne({ _id: req.params.id, ...scopedDocuments(req) });
    if (!invoice) return res.status(404).json({ message: 'Factura no encontrada' });
    if (invoice.estado !== 'AUTORIZADO') return res.status(400).json({ message: 'Solo se pueden enviar facturas autorizadas.' });
    const config = await configDeEmpresa(invoice.clinic);
    if (!config?.smtpEnabled) return res.status(400).json({ message: 'Active y configure el correo en Configuración SRI.' });
    const updated = await Invoice.findOneAndUpdate({ _id: invoice._id, estado: 'AUTORIZADO', 'emailDelivery.status': { $nin: ['PENDIENTE', 'ENVIANDO'] } },
      { $set: { emailDelivery: { status: 'PENDIENTE', recipient, attempts: 0, nextAttempt: null, lockedUntil: null, sentAt: null, error: '' } } }, { new: true });
    if (!updated) return res.status(409).json({ message: 'La factura ya está pendiente de envío.' });
    res.json(updated);
  } catch (error) { res.status(500).json({ message: 'No se pudo programar el envío.' }); }
};

function fmtFechaEmision(d) {
  const dt = d ? new Date(d) : new Date();
  const dd = String(dt.getDate()).padStart(2, '0');
  const mm = String(dt.getMonth() + 1).padStart(2, '0');
  return `${dd}/${mm}/${dt.getFullYear()}`;
}

function tipoIdentificacion(cedula) {
  const c = String(cedula || '').trim();
  if (!c || c === '9999999999999') return '07'; // consumidor final
  if (/^\d{13}$/.test(c)) return '04'; // RUC
  if (/^\d{10}$/.test(c)) return '05'; // cédula
  return '06'; // pasaporte / otros
}

/** Datos del comprador de una venta (paciente o cliente escrito a mano). */
function datosComprador(sale) {
  // Al facturar a un tercero no se completan sus datos vacíos con los del
  // paciente atendido: son personas distintas, aunque la venta sea del paciente.
  const normalize = (v) => String(v || '').replace(/\s+/g, '').trim();
  const { candidatas } = require('../utils/pacientePorCedula');
  const samePatient = !sale.clientCedula || normalize(sale.clientCedula) === normalize(sale.patient?.cedula)
    || candidatas(sale.clientCedula).includes(normalize(sale.patient?.cedula))
    || candidatas(sale.patient?.cedula).includes(normalize(sale.clientCedula));
  const patient = samePatient ? sale.patient : null;
  const compradorIdent =
    sale.clientCedula || (patient && patient.cedula) || '9999999999999';
  const compradorNombre =
    sale.clientName ||
    (patient && `${patient.firstName} ${patient.lastName}`.trim()) ||
    'CONSUMIDOR FINAL';
  const compradorEmail = sale.clientEmail || (patient && patient.email) || '';
  const compradorTel = sale.clientPhone || (patient && patient.phone) || '';
  const compradorDir =
    sale.clientAddress || (patient && patient.address) || '';

  return { compradorIdent, compradorNombre, compradorEmail, compradorTel, compradorDir };
}

/**
 * TOTAL DE DESCUENTO del comprobante = la suma del `descuento` de cada detalle, que va
 * SIN impuestos. Antes se mandaba `sale.discountTotal` (con el IVA dentro cuando el
 * precio lo incluye) y no cuadraba con la suma de las líneas.
 */
function totalDescuentoDe(sale) {
  return +(sale.items || [])
    .reduce((s, it) => s + +Number(it.discountTaxBase ?? it.discount ?? 0).toFixed(2), 0)
    .toFixed(2);
}

/**
 * ARMA LA FACTURA (el objeto que se convierte en XML) de una venta. La usan la emisión y
 * el reintento que vuelve a firmar (oct-2026): los dos tienen que producir el MISMO XML.
 * `serie`: { estab, ptoEmi, dirEstablecimiento, ambiente }.
 */
function armarFactura({ sale, config, clinic, serie, secuencial, claveAcceso, fechaEmision }) {
  const { compradorIdent, compradorNombre, compradorEmail, compradorTel, compradorDir } = datosComprador(sale);
  // Mapear ítems
  const detalles = sale.items.map((it) => {
    const cantidad = Number(it.quantity);
    const precioUnitario = +Number(it.unitPriceExcludingTax || it.unitPrice || 0).toFixed(2);
    const descuento = +Number(it.discountTaxBase ?? it.discount ?? 0).toFixed(2);
    const precioTotalSin = +Number(it.taxBase ?? (cantidad * precioUnitario - descuento)).toFixed(2);
    const tarifa = Number(it.taxRate || 0);
    const valorIva = +Number(it.taxAmount ?? (precioTotalSin * (tarifa / 100))).toFixed(2);
    // Códigos SRI IVA: 2 = IVA, codigoPorcentaje 0=0%, 2=12%, 3=14%, 4=15%
    let codigoPorcentaje = it.taxCodeSri || '0';
    if (!it.taxCodeSri) {
      if (tarifa === 12) codigoPorcentaje = '2';
      else if (tarifa === 14) codigoPorcentaje = '3';
      else if (tarifa === 15) codigoPorcentaje = '4';
    }
    return {
      codigoPrincipal: it.productCode || String(it.product),
      descripcion: it.productName,
      cantidad,
      precioUnitario,
      descuento,
      precioTotalSinImpuesto: precioTotalSin,
      impuestos: [
        {
          codigo: '2',
          codigoPorcentaje,
          tarifa,
          baseImponible: precioTotalSin,
          valor: valorIva,
        },
      ],
    };
  });

  // Totales por código de IVA (agrupados)
  const totalImpuestosMap = new Map();
  for (const d of detalles) {
    for (const imp of d.impuestos) {
      const key = `${imp.codigo}-${imp.codigoPorcentaje}`;
      const cur = totalImpuestosMap.get(key) || {
        codigo: imp.codigo,
        codigoPorcentaje: imp.codigoPorcentaje,
        baseImponible: 0,
        valor: 0,
      };
      cur.baseImponible += imp.baseImponible;
      cur.valor += imp.valor;
      totalImpuestosMap.set(key, cur);
    }
  }
  const totalConImpuestos = Array.from(totalImpuestosMap.values()).map((t) => ({
    ...t,
    baseImponible: +t.baseImponible.toFixed(2),
    valor: +t.valor.toFixed(2),
  }));

  // Forma de pago SRI: 01 sin sistema financiero | 16 débito | 19 crédito | 20 transferencia
  const FORMA_PAGO = {
    efectivo: '01',
    tarjeta: '19',
    tarjeta_debito: '16',
    tarjeta_credito: '19',
    transferencia: '20',
    credito: '20',
    // Pagada con el saldo a favor del paciente (anticipo): 15 = compensación de deudas.
    anticipo: '15',
  };

  const totalSinImpuestos = +(sale.items || [])
    .reduce((sum, item) => sum + Number(item.taxBase || item.subtotal || 0), 0)
    .toFixed(2);

  // Snapshot tributario por tarifa (0% / gravada 15% / exento / no objeto) para
  // que los reportes SRI separen ventas sin recalcular desde la venta origen.
  const tb = breakdownFromSale(sale);

  const factura = {
    infoTributaria: {
      ambiente: serie.ambiente,
      tipoEmision: '1',
      razonSocial: config.razonSocial,
      nombreComercial: config.nombreComercial,
      ruc: config.ruc,
      claveAcceso,
      codDoc: '01',
      estab: serie.estab,
      ptoEmi: serie.ptoEmi,
      secuencial,
      dirMatriz: config.direccionMatriz,
      agenteRetencion: config.agenteRetencion || undefined,
    },
    infoFactura: {
      fechaEmision: fmtFechaEmision(fechaEmision),
      dirEstablecimiento: serie.dirEstablecimiento,
      contribuyenteEspecial: config.contribuyenteEspecial || undefined,
      obligadoContabilidad: config.obligadoContabilidad,
      tipoIdentificacionComprador: tipoIdentificacion(compradorIdent),
      razonSocialComprador: compradorNombre,
      identificacionComprador: compradorIdent,
      direccionComprador: compradorDir || undefined,
      totalSinImpuestos,
      totalDescuento: totalDescuentoDe(sale),
      totalConImpuestos,
      propina: 0,
      importeTotal: sale.total,
      moneda: 'DOLAR',
      pagos: [
        {
          formaPago: FORMA_PAGO[sale.paymentMethod] || '01',
          total: sale.total,
          plazo: 0,
          unidadTiempo: 'dias',
        },
      ],
    },
    detalles,
    infoAdicional: [
      compradorEmail ? { nombre: 'Email', valor: compradorEmail } : null,
      compradorTel ? { nombre: 'Telefono', valor: compradorTel } : null,
      clinic ? { nombre: 'Establecimiento', valor: clinic.name } : null,
    ].filter(Boolean),
  };

  return { factura, totalSinImpuestos, tb };
}

exports._armarFactura = armarFactura;
exports._datosComprador = datosComprador;
exports._tipoIdentificacion = tipoIdentificacion;
exports._fmtFechaEmision = fmtFechaEmision;

/**
 * NÚCLEO DE LA EMISIÓN de una factura a partir de una venta (dic-2026: se separó para
 * volver a facturar en masa). Firma, guarda, envía al SRI y devuelve la factura con el
 * estado alcanzado. Si falla después de crear la factura, la deja en ERROR y el error lleva
 * `error.invoice`.
 *
 * - `serieDe(config)`: la serie (caja) con la que se emite.
 * - `fechaEmision`: por defecto, la de la venta o HOY si la venta es de un día anterior.
 * - `reemplazaA`: la factura NO_AUTORIZADO que esta reemplaza (refacturación).
 */
async function emitirFacturaDeVenta({ sale, clinicId, userId, serieDe, fechaEmision: fechaPedida = null, reemplazaA = null, localInvoice = null, prepareOnly = false }) {
  let invoice = localInvoice;
  try {
    const config = await configDeEmpresa(clinicId);
    if (!config?.ruc || !config.razonSocial) throw new Error('Configure los datos del emisor en Configuración SRI.');
    const signing = prepareOnly ? null : await loadForSigning(clinicId);
    const clinic = await Clinic.findById(clinicId);

    // Serie de la caja que emite. Sin punto se corta aquí, antes de gastar un número.
    const serie = await serieDe(config);
    // Reservar secuencial atómicamente
    const secuencial = await reservarSecuencial(serie, 'factura', config);

    const { compradorIdent, compradorNombre, compradorEmail, compradorTel, compradorDir } = datosComprador(sale);

    // FECHA DE EMISIÓN AUTOMÁTICA, nunca atrasada. Normalmente es el momento de la venta
    // (misma fecha que su asiento); si la venta es de un día anterior, la factura se emite HOY:
    // una factura electrónica no se emite con fecha pasada (y el SRI la rechazaría).
    // OJO: esto solo aplica al MOMENTO DE CREAR la factura. Un reintento por caída del SRI
    // reusa la fecha ya guardada (utils/invoiceRetry): jamás se regenera.
    const fechaEmision = fechaPedida || (isPastDocumentDate(sale.createdAt) ? new Date() : (sale.createdAt || new Date()));
    const claveAcceso = generarClaveAcceso({
      fechaEmision,
      tipoComprobante: 'factura',
      ruc: config.ruc,
      // El ambiente (pruebas/producción) es el del PUNTO que emite (oct-2026).
      ambiente: serie.ambiente,
      estab: serie.estab,
      puntoEmision: serie.ptoEmi,
      secuencial,
    });

    const { factura, totalSinImpuestos, tb } = armarFactura({
      sale, config, clinic, serie, secuencial, claveAcceso, fechaEmision,
    });

    // Construir Invoice en BD primero, en cola
    const invoiceData = {
      clinic: clinicId,
      sale: sale._id,
      // El centro de costo de la venta (dic-2026). Sin él, las facturas de Central no
      // salían en Facturación con «CC CENTRAL» elegido (middleware/accountingScope).
      costCenter: sale.costCenter || null,
      reemplazaA,
      claveAcceso,
      secuencial,
      estab: serie.estab,
      ptoEmi: serie.ptoEmi,
      puntoEmision: serie.punto?._id || null,
      dirEstablecimiento: serie.dirEstablecimiento,
      ambiente: serie.ambiente,
      fechaEmision: fmtFechaEmision(fechaEmision),
      estado: 'EN_COLA',
      // El reintento automático no la toma mientras esta petición la envía (dic-2026: los
      // dos guardaban a la vez y el cajero veía «No matching document found … version 0»).
      // processInvoice fija el próximo reintento real.
      proximoReintento: new Date(Date.now() + 5 * 60 * 1000),
      tipoIdentificacionComprador: tipoIdentificacion(compradorIdent),
      identificacionComprador: compradorIdent,
      razonSocialComprador: compradorNombre,
      direccionComprador: compradorDir,
      emailComprador: compradorEmail,
      emailDelivery: { status: config.smtpEnabled ? (compradorEmail ? 'PENDIENTE' : 'SIN_CORREO') : 'NO_CONFIGURADO', recipient: compradorEmail },
      telefonoComprador: compradorTel,
      totalSinImpuestos,
      totalDescuento: totalDescuentoDe(sale),
      totalImpuesto: sale.taxAmount,
      importeTotal: sale.total,
      taxBreakdown: {
        base0: tb.base0,
        baseGravada: tb.baseGravada,
        baseExento: tb.baseExento,
        baseNoObjeto: tb.baseNoObjeto,
        iva: tb.iva,
        rates: tb.rates,
        computed: true,
      },
      // Saldo/pagado según la venta (cubre crédito total y la parte a crédito de un pago dividido).
      balance: Number(sale.balance || 0),
      paid: !!sale.paid,
      createdBy: userId,
    };
    invoice = invoice ? Object.assign(invoice, invoiceData) : new Invoice(invoiceData);
    await invoice.save();

    sale.invoice = invoice._id;
    await Sale.updateOne({ _id: sale._id }, { $set: { invoice: invoice._id } });
    if (prepareOnly) return invoice;

    // Generar XML, firmar y guardar (queda "emitida localmente" en EN_COLA).
    const { p12Buffer, password } = signing;
    const xml = buildFacturaXml(factura);
    const xmlFirmado = signXml(xml, p12Buffer, password);
    invoice.xmlFirmado = xmlFirmado;
    await invoice.save();

    // Enviar al SRI y consultar autorización. Si el SRI está caído, processInvoice
    // deja la factura EN_COLA (no la pierde) para que el job la reintente solo.
    try {
      await processInvoice(invoice, { authAttempts: 3, authDelayMs: 1500 });
    } catch (e) {
      if (e.name !== 'VersionError') throw e;
      // Otro proceso guardó esta misma factura a la vez: vale lo que quedó guardado.
      invoice = await Invoice.findById(invoice._id);
    }
    return invoice;
  } catch (error) {
    if (invoice) {
      invoice.estado = invoice.secuencial ? 'ERROR' : 'PENDIENTE_EMISION';
      invoice.errorUltimo = error.message;
      invoice.proximoReintento = new Date(Date.now() + 5 * 60 * 1000);
      invoice.mensajesSri = [
        ...(invoice.mensajesSri || []),
        { identificador: 'EXCEPTION', mensaje: error.message },
      ];
      try {
        await invoice.save();
      } catch (_) { /* se informa el error original */ }
      error.invoice = invoice;
    }
    throw error;
  }
}

/** Código HTTP y cuerpo según el estado que alcanzó la factura. */
function respuestaDeEmision(invoice) {
  if (invoice.estado === 'IMPORTADA') return { status: 200, body: { message: 'Documento histórico importado; no se vuelve a emitir al SRI.', invoice } };
  if (invoice.estado === 'PENDIENTE_EMISION') return { status: 202, body: { message: invoice.errorUltimo || 'Factura local pendiente de preparar para emisión.', invoice } };
  if (invoice.estado === 'AUTORIZADO') return { status: 201, body: invoice };
  if (['RECIBIDA', 'EN_PROCESO', 'EN_COLA'].includes(invoice.estado)) {
    const message =
      invoice.estado === 'EN_COLA'
        ? 'El SRI no está disponible en este momento. La factura quedó emitida localmente y en cola; el sistema la enviará automáticamente cuando el SRI responda.'
        : 'Factura enviada al SRI; pendiente de autorización. El sistema consultará la autorización automáticamente.';
    return { status: 202, body: { message, invoice } };
  }
  if (['DEVUELTA', 'NO_AUTORIZADO'].includes(invoice.estado)) {
    return { status: 400, body: { message: invoice.errorUltimo || 'El SRI rechazó el comprobante', invoice } };
  }
  return { status: 500, body: { message: invoice.errorUltimo || 'Error al emitir la factura', invoice } };
}

// Completa siempre LA MISMA factura local de la venta. El arriendo impide que
// navegador, cola y recuperación reserven varios números para el mismo cobro.
async function processSaleInvoice(saleId, { prepareOnly = false } = {}) {
  const { ensureSaleInvoice, prepareSaleInvoiceStorage } = require('../services/saleInvoice');
  await prepareSaleInvoiceStorage();
  const sale = await Sale.findById(saleId).populate('patient', 'firstName lastName cedula address phone email');
  if (!sale || sale.status === 'anulada') throw Object.assign(new Error('La venta no existe o está anulada.'), { status: 400 });
  const local = await ensureSaleInvoice(sale);
  if (!['PENDIENTE_EMISION', 'EN_COLA', 'ERROR'].includes(local.estado) || local.xmlFirmado) return local;
  const until = new Date(Date.now() + 10 * 60 * 1000);
  let invoice = await Invoice.findOneAndUpdate({ _id: local._id,
    estado: { $in: ['PENDIENTE_EMISION', 'EN_COLA', 'ERROR'] },
    $or: [{ emitiendoHasta: null }, { emitiendoHasta: { $lte: new Date() } }],
  }, { $set: { emitiendoHasta: until } }, { new: true });
  if (!invoice) return Invoice.findById(local._id);
  try {
    if (!invoice.secuencial) {
      invoice = await emitirFacturaDeVenta({ sale, clinicId: sale.clinic, userId: sale.createdBy,
        localInvoice: invoice, prepareOnly,
        serieDe: (config) => sale.puntoEmision
          ? serieDeFactura(sale.clinic, config, { puntoEmision: sale.puntoEmision })
          : serieDelEmisor(sale.clinic, sale.createdBy, config),
      });
    } else if (!prepareOnly) {
      await refirmarFactura(invoice);
      await processInvoice(invoice, { authAttempts: 3, authDelayMs: 1500 });
    }
    return invoice;
  } catch (error) {
    await Invoice.updateOne({ _id: local._id, emitiendoHasta: until }, { $set: {
      errorUltimo: error.message, proximoReintento: new Date(Date.now() + 5 * 60 * 1000),
    } });
    if (invoice.secuencial) await Invoice.updateOne({ _id: local._id, emitiendoHasta: until,
      estado: { $in: ['EN_COLA', 'ERROR'] }, xmlFirmado: null }, { $set: { estado: 'ERROR' } });
    throw error;
  } finally {
    await Invoice.updateOne({ _id: local._id, emitiendoHasta: until }, { $set: { emitiendoHasta: null } });
  }
}
exports.processSaleInvoice = processSaleInvoice;

function responderErrorDeEmision(res, error) {
  // Errores de negocio (p. ej. sin punto de emisión asignado, certificado vencido): el motivo tal cual.
  if (error.status && error.status < 500) {
    return res.status(error.status).json({ message: error.message, code: error.code });
  }
  return res.status(500).json({ message: 'Error al emitir factura', error: error.message });
}

/**
 * Emite una factura electrónica a partir de una venta.
 * Roles permitidos: admin, cajero
 */
exports.emitFromSale = async (req, res) => {
  try {
    const { saleId } = req.params;
    const sale = await Sale.findOne({ _id: saleId, clinic: req.clinicId }).populate(
      'patient',
      'firstName lastName cedula address phone email'
    );
    if (!sale) return res.status(404).json({ message: 'Venta no encontrada' });
    if (sale.status === 'anulada') return res.status(400).json({ message: 'No se puede facturar una venta anulada' });
    await require('../services/saleInvoice').prepareSaleInvoiceStorage();
    const current = await require('../services/saleInvoice').ensureSaleInvoice(sale);
    if (current.estado === 'NO_AUTORIZADO' && !req.body?.reemitir) {
      const { status, body } = respuestaDeEmision(current);
      return res.status(status).json(body);
    }
    // La petición de un cliente antiguo es idempotente: la venta ya guardó su factura.
    if (current.estado !== 'NO_AUTORIZADO') {
      if (sale.status === 'anulada') return res.status(400).json({ message: 'No se puede facturar una venta anulada' });
      const invoice = await processSaleInvoice(sale._id);
      const { status, body } = respuestaDeEmision(invoice);
      return res.status(status).json(body);
    }
    // Reemisión explícita: usa también el candado y la serie original del
    // controlador de refacturación. Una petición repetida nunca crea otra.
    return exports.reissue({ ...req, params: { ...req.params, id: String(current._id) } }, res);
  } catch (error) {
    if (error.invoice && error.invoice.reemplazaA) {
      await Invoice.updateOne({ _id: error.invoice.reemplazaA, reemplazadaPor: null }, { $set: { reemplazadaPor: error.invoice._id } }).catch(() => {});
    }
    return responderErrorDeEmision(res, error);
  }
};

/**
 * VOLVER A FACTURAR una factura NO AUTORIZADA (dic-2026). Pedido del usuario: tras el
 * certificado vencido quedaron decenas de facturas rechazadas, y el SRI solo acepta la
 * facturación inmediata. Cambiarles la fecha no sirve (la fecha va en la clave de acceso y
 * en la firma, y esa clave ya quedó registrada como no autorizada): la venta se factura de
 * nuevo con fecha de HOY y el siguiente número de la MISMA caja, firmada con el certificado
 * vigente. La rechazada queda como constancia, enlazada a su reemplazo.
 *
 * Solo administración y contabilidad. No exige caja abierta: no mueve dinero (el cobro ya
 * está en la venta). La pantalla llama a esta ruta una factura a la vez (Facturación →
 * «Volver a facturar con fecha de hoy»).
 */
exports.reissue = async (req, res) => {
  let reclamada = null;
  try {
    const anterior = await documentoDeLaEmpresa(Invoice, req, req.params.id);
    if (!anterior) return res.status(404).json({ message: 'Factura no encontrada' });
    if (anterior.estado !== 'NO_AUTORIZADO') {
      return res.status(400).json({ message: 'Solo se vuelven a facturar las facturas no autorizadas por el SRI.', code: 'NO_ES_NO_AUTORIZADA' });
    }
    if (anterior.reemplazadaPor) {
      const nueva = await Invoice.findById(anterior.reemplazadaPor).select('estab ptoEmi secuencial estado').lean();
      return res.status(409).json({
        message: `Esta factura ya se volvió a facturar${nueva ? ` como ${nueva.estab}-${nueva.ptoEmi}-${nueva.secuencial} (${nueva.estado})` : ''}.`,
        code: 'YA_REFACTURADA',
      });
    }
    const sale = await Sale.findOne({ _id: anterior.sale, clinic: anterior.clinic }).populate(
      'patient',
      'firstName lastName cedula address phone email'
    );
    if (!sale) return res.status(400).json({ message: 'La venta de esta factura ya no existe.', code: 'SIN_VENTA' });
    if (sale.status === 'anulada') return res.status(400).json({ message: 'La venta está anulada: no se vuelve a facturar.', code: 'VENTA_ANULADA' });
    if (sale.invoice && String(sale.invoice) !== String(anterior._id)) {
      const actual = await Invoice.findById(sale.invoice).select('estab ptoEmi secuencial estado').lean();
      if (actual && actual.estado !== 'NO_AUTORIZADO') {
        return res.status(409).json({
          message: `La venta ya tiene la factura ${actual.estab}-${actual.ptoEmi}-${actual.secuencial} (${actual.estado}).`,
          code: 'VENTA_YA_FACTURADA',
        });
      }
    }

    // Reclamo atómico: dos clics o dos personas a la vez no sacan dos facturas.
    const ahora = new Date();
    reclamada = await Invoice.findOneAndUpdate(
      { _id: anterior._id, estado: 'NO_AUTORIZADO', reemplazadaPor: null,
        $or: [{ refacturandoHasta: null }, { refacturandoHasta: { $lt: ahora } }] },
      { $set: { refacturandoHasta: new Date(ahora.getTime() + 2 * 60 * 1000) } },
      { new: true }
    );
    if (!reclamada) return res.status(409).json({ message: 'Esta factura ya se está volviendo a facturar.', code: 'EN_CURSO' });

    sale.invoice = null;
    let invoice;
    try {
      invoice = await emitirFacturaDeVenta({
        sale, clinicId: anterior.clinic, userId: req.user._id, reemplazaA: anterior._id,
        fechaEmision: new Date(),
        serieDe: (config) => serieDeFactura(anterior.clinic, config, anterior),
      });
    } catch (error) {
      // Si llegó a crear la factura nueva (quedó en ERROR), ya es el reemplazo: se reintenta
      // con «Reintentar pendientes», no se vuelve a facturar.
      await Invoice.updateOne({ _id: anterior._id }, {
        $set: { refacturandoHasta: null, ...(error.invoice ? { reemplazadaPor: error.invoice._id } : {}) },
      });
      reclamada = null;
      throw error;
    }
    await Invoice.updateOne({ _id: anterior._id }, { $set: { reemplazadaPor: invoice._id, refacturandoHasta: null } });
    reclamada = null;
    const { status, body } = respuestaDeEmision(invoice);
    return res.status(status).json(body);
  } catch (error) {
    if (reclamada) await Invoice.updateOne({ _id: reclamada._id }, { $set: { refacturandoHasta: null } }).catch(() => {});
    return responderErrorDeEmision(res, error);
  }
};

/**
 * Lista de facturas PAGINADA (nov-2026). Los filtros —fechas, estado, caja y el
 * buscador por número/cliente— salen de `utils/invoiceListFilter`, los mismos del
 * Excel. Devuelve `pagination` (para el Paginador) y la suma del filtro entero.
 */
exports.list = async (req, res) => {
  try {
    const { patient } = req.query;
    const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 50, 1), 200);
    const page = Math.max(parseInt(req.query.page, 10) || 1, 1);
    const query = { ...scopedDocuments(req), ...(await invoiceListFilter(req.query)) };
    if (patient) {
      const saleIds = await Sale.find({ ...scopedDocuments(req), patient }).distinct('_id');
      query.sale = { $in: saleIds };
    }
    const listado = Invoice.find(query)
      // Los XML firmado y autorizado son el 90 % del peso y la lista no los usa.
      .select('-xmlFirmado -xmlAutorizado')
      .populate({
        path: 'sale',
        select: 'saleNumber total isFirstVisit patient',
        populate: {
          path: 'patient',
          select: 'firstName lastName cedula phone',
        },
      })
      .populate('puntoEmision', 'establecimiento codigo nombre')
      // Refacturación (dic-2026): la rechazada muestra su reemplazo y la nueva a cuál reemplaza.
      .populate('reemplazadaPor reemplazaA', 'estab ptoEmi secuencial estado')
      .sort({ createdAt: -1, _id: -1 })
      .skip((page - 1) * limit)
      .limit(limit);
    const [invoices, total, suma] = await Promise.all([
      listado.exec(),
      Invoice.countDocuments(query),
      // Lo facturado en el filtro, sin contar las anuladas.
      Invoice.aggregate([
        // aggregate no convierte ids de texto a ObjectId como find: se castea antes.
        { $match: Invoice.find().cast(Invoice, { $and: [query, { estado: { $ne: 'ANULADA' } }] }) },
        { $group: { _id: null, total: { $sum: '$importeTotal' } } },
      ]),
    ]);
    const pages = Math.max(Math.ceil(total / limit), 1);
    res.json({
      invoices,
      total,
      pages,
      currentPage: page,
      pagination: { page, limit, total, pages },
      sumTotal: Math.round((suma[0]?.total || 0) * 100) / 100,
    });
  } catch (error) {
    res.status(500).json({ message: 'Error al obtener facturas' });
  }
};

/**
 * Facturas NO AUTORIZADAS que aún no se volvieron a facturar, con los filtros de la lista
 * (dic-2026). La pantalla las selecciona todas y llama a `reissue` una por una.
 */
exports.reissuable = async (req, res) => {
  try {
    const query = { ...scopedDocuments(req), ...(await invoiceListFilter(req.query)), estado: 'NO_AUTORIZADO', reemplazadaPor: null };
    const candidatas = await Invoice.find(query)
      .select('sale estab ptoEmi secuencial razonSocialComprador importeTotal fechaEmision')
      .sort({ createdAt: 1, _id: 1 }).limit(1000).lean();
    // Fuera las de ventas anuladas (p. ej. pruebas de octubre) o que ya tienen otra factura:
    // `reissue` las rechazaría.
    const ventas = await Sale.find({ _id: { $in: candidatas.map((i) => i.sale).filter(Boolean) } }).select('status invoice').lean();
    const ventaPorId = new Map(ventas.map((v) => [String(v._id), v]));
    const items = candidatas.filter((i) => {
      const v = ventaPorId.get(String(i.sale));
      return v && v.status !== 'anulada' && (!v.invoice || String(v.invoice) === String(i._id));
    });
    res.json({ items: items.map((i) => ({ _id: i._id, numero: `${i.estab}-${i.ptoEmi}-${i.secuencial}`,
      cliente: i.razonSocialComprador, total: i.importeTotal, fechaEmision: i.fechaEmision })) });
  } catch (error) {
    res.status(500).json({ message: 'Error al obtener las facturas no autorizadas' });
  }
};

/**
 * Descarga masiva: genera los RIDE (PDF) de las facturas que cumplen el filtro
 * y los entrega en un único archivo ZIP. Por defecto solo facturas AUTORIZADO.
 */
exports.bulkPdf = async (req, res) => {
  try {
    const { startDate, endDate, estado, patient, client } = req.query;
    const query = { ...scopedDocuments(req), estado: estado || 'AUTORIZADO' };
    // Mismo buscador que la lista de Ventas: por palabras sueltas y sin tildes.
    if (client && String(client).trim()) {
      const porNombre = require('../utils/nameSearch').nameSearchFilter(client, ['razonSocialComprador', 'identificacionComprador']);
      query.$and = [...(query.$and || []), porNombre || { _id: null }];
    }
    if (patient) {
      const saleIds = await Sale.find({ ...scopedDocuments(req), patient }).distinct('_id');
      query.sale = { $in: saleIds };
    }
    // Desde la lista de Facturas (nov-2026): las mismas fechas (días completos en hora de
    // Ecuador, cada una por separado), buscador, caja y producto/servicio que se ven.
    const extra = await invoiceListFilter({
      startDate, endDate, q: req.query.q, puntoEmision: req.query.puntoEmision, product: req.query.product,
    });
    if (extra.$and) query.$and = [...(query.$and || []), ...extra.$and];
    // Desde Ventas el cajero descarga solo sus facturas (lo mismo que ve en la lista).
    const delCajero = await require('../utils/soloDelCajero').filtroFacturasDelCajero(req);
    if (delCajero) query.$and = [...(query.$and || []), delCajero];

    const invoices = await Invoice.find(query).populate('sale').sort({ createdAt: -1 }).limit(300);
    if (!invoices.length) return res.status(404).json({ message: 'No hay facturas para descargar con esos filtros' });

    const clinicIds = [...new Set(invoices.map((invoice) => String(invoice.clinic)))];
    const [configs, clinics] = await Promise.all([
      Promise.all(clinicIds.map((id) => configDeEmpresa(id))),
      Clinic.find({ _id: { $in: clinicIds } }),
    ]);
    // La configuración es de la empresa: cada sucursal toma la de su empresa.
    const configByClinic = new Map(clinicIds.map((id, i) => [id, configs[i]]));
    const clinicById = new Map(clinics.map((clinic) => [String(clinic._id), clinic]));
    const { createZip } = require('../utils/zip');

    const files = [];
    for (const inv of invoices) {
      try {
        const pdf = await buildRidePdf({
          invoice: inv,
          sale: inv.sale,
          config: configByClinic.get(String(inv.clinic)),
          clinic: clinicById.get(String(inv.clinic)),
          autorizacion: { fechaAutorizacion: inv.fechaAutorizacion },
        });
        const num = `${inv.estab}-${inv.ptoEmi}-${String(inv.secuencial).padStart(9, '0')}`;
        files.push({ name: `factura-${num}.pdf`, data: pdf });
      } catch (e) {
        // Saltar facturas cuyo PDF no se pueda generar; el resto continúa.
        console.warn('No se pudo generar RIDE de factura', inv._id, e.message);
      }
    }
    if (!files.length) return res.status(404).json({ message: 'No se pudo generar ningún PDF' });

    const zip = createZip(files);
    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Disposition', `attachment; filename="facturas-${Date.now()}.zip"`);
    res.send(zip);
  } catch (error) {
    res.status(500).json({ message: 'Error al generar descarga masiva', error: error.message });
  }
};

exports.get = async (req, res) => {
  try {
    const invoice = await Invoice.findOne({ _id: req.params.id, ...scopedDocuments(req) })
      .populate({
        path: 'sale',
        populate: [
          { path: 'items.product', select: 'name code' },
          { path: 'patient', select: 'firstName lastName cedula phone email address' },
        ],
      });
    if (!invoice) return res.status(404).json({ message: 'Factura no encontrada' });
    res.json(invoice);
  } catch (error) {
    res.status(500).json({ message: 'Error al obtener factura' });
  }
};

exports.getRidePdf = async (req, res) => {
  try {
    /**
     * La factura puede ser de OTRA sucursal que la persona alcanza (oct-2026): el perfil
     * del paciente lista sus facturas de toda la empresa y cada una se tiene que poder
     * abrir. El emisor (configuración y sucursal) es el de la factura, no el activo.
     */
    const { alcanzaSucursal } = require('../utils/clinicScope');
    const invoice = await Invoice.findOne({ _id: req.params.id }).populate('sale');
    // Desde la ficha del paciente (dic-2026, `?patient=<id>`): sus facturas de CUALQUIER
    // empresa se pueden abrir, porque la información de facturación del paciente es de todas;
    // solo las suyas (titular o beneficiario de una línea), no cualquier factura por id.
    const pid = String(req.query.patient || '');
    let delPaciente = Boolean(pid && invoice?.sale && (String(invoice.sale.patient) === pid
      || (invoice.sale.items || []).some((i) => String(i.patient || '') === pid)));
    // …o la venta de un paquete de sesiones que le cedieron.
    if (!delPaciente && pid && invoice?.sale && /^[a-f0-9]{24}$/i.test(pid)) {
      delPaciente = Boolean(await require('../models/PrepaidService').exists({ sale: invoice.sale._id, patient: pid }));
    }
    if (!invoice || (!delPaciente && String(invoice.clinic) !== String(req.clinicId) && !alcanzaSucursal(req, invoice.clinic))) {
      return res.status(404).json({ message: 'Factura no encontrada' });
    }

    const config = await configDeEmpresa(invoice.clinic);
    const clinic = await Clinic.findById(invoice.clinic);

    const pdf = await buildRidePdf({
      invoice,
      sale: invoice.sale,
      config,
      clinic,
      autorizacion: {
        fechaAutorizacion: invoice.fechaAutorizacion,
      },
    });

    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader(
      'Content-Disposition',
      `inline; filename="factura-${invoice.estab}-${invoice.ptoEmi}-${invoice.secuencial}.pdf"`
    );
    res.send(pdf);
  } catch (error) {
    res.status(500).json({ message: 'Error al generar PDF', error: error.message });
  }
};

/**
 * VOLVER A FIRMAR UNA FACTURA QUE NO LLEGÓ AL SRI (oct-2026).
 *
 * El firmador tuvo dos fallos: primero no firmaba (la factura quedaba en ERROR y SIN XML,
 * y la venta ya no se podía volver a facturar porque tenía esa factura asociada) y después
 * firmaba mal (el SRI la DEVOLVÍA con «FIRMA INVALIDA» y reenviar el mismo XML no sirve).
 * Para esas, el reintento rearma el XML desde la venta con LOS MISMOS datos —clave de
 * acceso, número, serie, fecha y ambiente— y lo firma de nuevo. El SRI no registró la clave
 * (la devolvió en la recepción), así que puede recibirla otra vez.
 */
/**
 * FACTURA SOBRE LA QUE SE ACTÚA (anular, reintentar) — nov-2026.
 *
 * El listado de Facturación se lee con `scopedDocuments` + accountingScope: la sucursal
 * de datos del centro de costo o, con «toda la empresa», todas sus sucursales. Las
 * escrituras (POST) no pasan por ese cambio y buscaban la factura solo en la sucursal
 * ACTIVA: contabilidad y su asistente veían una factura de otra sucursal y al anularla
 * recibían «Factura no encontrada». Ahora vale cualquier factura de la EMPRESA de la
 * sucursal activa (el super admin, cualquiera). La operación se hace luego en la
 * sucursal de la factura, no en la activa.
 */
async function facturaDeLaEmpresa(req, id) {
  return documentoDeLaEmpresa(Invoice, req, id);
}

const ESTADOS_REFIRMABLES = ['EN_COLA', 'ERROR', 'DEVUELTA'];
// Marca del firmador anterior: su referencia al certificado llevaba este Id.
const MARCA_FIRMADOR_ANTERIOR = 'Reference-ID-Cert-';

function necesitaRefirmar(invoice) {
  if (!ESTADOS_REFIRMABLES.includes(invoice.estado)) return false;
  return !invoice.xmlFirmado || invoice.xmlFirmado.includes(MARCA_FIRMADOR_ANTERIOR);
}

async function refirmarFactura(invoice) {
  const sale = await Sale.findOne({ _id: invoice.sale, clinic: invoice.clinic })
    .populate('patient', 'firstName lastName cedula address phone email');
  if (!sale) throw Object.assign(new Error('La venta de esta factura ya no existe: no se puede volver a firmar.'), { status: 400 });
  const { config, p12Buffer, password } = await loadForSigning(invoice.clinic);
  const clinic = await Clinic.findById(invoice.clinic);
  const [dd, mm, yyyy] = String(invoice.fechaEmision || '').split('/').map(Number);
  const fechaEmision = dd && mm && yyyy ? new Date(yyyy, mm - 1, dd, 12) : new Date();
  const { factura } = armarFactura({
    sale,
    config,
    clinic,
    serie: {
      estab: invoice.estab,
      ptoEmi: invoice.ptoEmi,
      dirEstablecimiento: invoice.dirEstablecimiento || config.direccionEstablecimiento || config.direccionMatriz || '',
      ambiente: invoice.ambiente,
    },
    secuencial: invoice.secuencial,
    claveAcceso: invoice.claveAcceso,
    fechaEmision,
  });
  invoice.xmlFirmado = signXml(buildFacturaXml(factura), p12Buffer, password);
  invoice.estado = 'EN_COLA';
  invoice.errorUltimo = null;
  invoice.proximoReintento = null;
  invoice.mensajesSri = [];
  await invoice.save();
  return invoice;
}

/**
 * Reintenta manualmente UNA factura. A diferencia del job, fuerza el reintento
 * ignorando el backoff, y cubre todo el ciclo: reenvía a recepción si quedó
 * EN_COLA/ERROR (SRI caído) y consulta autorización si ya fue recibida.
 */
exports.retry = async (req, res) => {
  try {
    let invoice = await facturaDeLaEmpresa(req, req.params.id);
    if (!invoice) return res.status(404).json({ message: 'Factura no encontrada' });
    if (['AUTORIZADO', 'ANULADA', 'IMPORTADA'].includes(invoice.estado)) {
      return res
        .status(400)
        .json({ message: `La factura ya está ${invoice.estado.toLowerCase()}` });
    }
    if (invoice.estado === 'PENDIENTE_EMISION' || (!invoice.xmlFirmado && invoice.sale)) {
      invoice = await processSaleInvoice(invoice.sale);
    } else {
      if (necesitaRefirmar(invoice)) await refirmarFactura(invoice);
      await processInvoice(invoice, { force: true, authAttempts: 2, authDelayMs: 1200 });
    }
    const messages = {
      AUTORIZADO: 'Factura autorizada por el SRI',
      RECIBIDA: 'Factura recibida por el SRI; pendiente de autorización',
      EN_PROCESO: 'El SRI aún la está procesando; se consultará de nuevo automáticamente',
      EN_COLA: 'El SRI sigue sin responder; la factura queda en cola para reintento',
      DEVUELTA: invoice.errorUltimo || 'El SRI devolvió el comprobante',
      NO_AUTORIZADO: invoice.errorUltimo || 'El SRI no autorizó el comprobante',
      ERROR: invoice.errorUltimo || 'Error al reintentar',
    };
    res.json({ message: messages[invoice.estado] || 'Reintento procesado', invoice });
  } catch (error) {
    res.status(500).json({ message: 'Error al reintentar', error: error.message });
  }
};

/**
 * Reintenta TODAS las facturas pendientes de la clínica (botón "Reintentar
 * autorización"). Fuerza el reintento ignorando el backoff.
 */
exports.retryPending = async (req, res) => {
  try {
    // Las que quedaron sin XML o con la firma del firmador anterior se vuelven a firmar
    // antes de reenviarlas (si no, el SRI las devolvería otra vez con «FIRMA INVALIDA»).
    const porRefirmar = await Invoice.find({
      clinic: req.clinicId, estado: { $in: ESTADOS_REFIRMABLES },
    }).limit(100);
    for (const inv of porRefirmar) {
      if (!necesitaRefirmar(inv)) continue;
      // eslint-disable-next-line no-await-in-loop
      await refirmarFactura(inv).catch((e) => {
        inv.errorUltimo = `No se pudo volver a firmar: ${e.message}`;
        return inv.save();
      });
    }
    const result = await runInvoiceRetryQueue({
      clinicId: req.clinicId,
      force: true,
      limit: 100,
    });
    res.json({
      message: result.found
        ? `Se procesaron ${result.processed} factura(s) pendiente(s); ${result.autorizadas} autorizada(s).`
        : 'No hay facturas pendientes por reintentar.',
      ...result,
    });
  } catch (error) {
    res
      .status(500)
      .json({ message: 'Error al reintentar pendientes', error: error.message });
  }
};

/**
 * Estado de disponibilidad del SRI + conteo de facturas pendientes de la clínica.
 * Alimenta el banner de la pantalla de facturación.
 */
exports.sriStatus = async (req, res) => {
  try {
    const config = await configDeEmpresa(req.clinicId);
    // El ambiente de quien mira: el de su punto de emisión (o el de la configuración).
    const miPunto = await puntoDelUsuario(req.clinicId, req.user?._id).catch(() => null);
    const ambiente = ambienteDelPunto(miPunto, config);
    const [disponible, pendientes] = await Promise.all([
      checkSriAvailability(ambiente),
      Invoice.countDocuments({
        clinic: req.clinicId,
        estado: { $in: ['PENDIENTE_EMISION', 'EN_COLA', 'RECIBIDA', 'EN_PROCESO', 'ERROR'] },
      }),
    ]);
    res.json({
      disponible,
      ambiente,
      pendientes,
      checkedAt: new Date(),
    });
  } catch (error) {
    res.json({ disponible: false, pendientes: 0, error: error.message, checkedAt: new Date() });
  }
};

exports.anular = async (req, res) => {
  try {
    const invoice = await facturaDeLaEmpresa(req, req.params.id);
    if (!invoice) return res.status(404).json({ message: 'Factura no encontrada' });
    const clinicaFactura = invoice.clinic;
    if (invoice.estado === 'ANULADA') {
      return res.status(400).json({ message: 'La factura ya está anulada' });
    }
    const { motivo } = req.body;
    if (!motivo || motivo.length < 5) {
      return res
        .status(400)
        .json({ message: 'El motivo de anulación es requerido (mínimo 5 caracteres)' });
    }

    const config = await configDeEmpresa(clinicaFactura);
    if (!config) return res.status(400).json({ message: 'Configura la facturación antes de anular la factura' });
    const xmlAnulacion = buildAnulacionXml({
      claveAcceso: invoice.claveAcceso,
      ruc: config.ruc,
      razonSocial: config.razonSocial,
      motivo,
      secuencial: invoice.secuencial,
      fecha: invoice.fechaEmision,
    });

    // La anulación local de factura y el reverso operativo de su venta deben
    // confirmarse juntos: si un cobro ya se depositó, se rechazan ambos cambios.
    let saleReversed = false;
    const anularVenta = req.body.anularVenta !== false; // default true
    const { runInTransaction } = require('../utils/accounting');
    await runInTransaction(async (session) => {
      const current = await Invoice.findOne({ _id: invoice._id, clinic: clinicaFactura }).session(session);
      if (!current || current.estado === 'ANULADA') throw Object.assign(new Error('Factura ya anulada'), { status: 409 });
      current.estado = 'ANULADA';
      current.anuladaAt = new Date();
      current.anuladaBy = req.user._id;
      current.motivoAnulacion = motivo;
      current.xmlAnulacion = xmlAnulacion;
      await current.save({ session });
      if (anularVenta && current.sale) {
        const { reverseSaleTx } = require('./saleController');
        await reverseSaleTx(session, { clinicId: clinicaFactura, saleId: current.sale,
          userId: req.user._id, reversalDate: new Date(), allowInvoiced: true });
        saleReversed = true;
      }
    });
    if (saleReversed) require('../utils/observacionesAutomaticas').registrarVenta(invoice.sale, req.user._id);
    const updatedInvoice = await Invoice.findById(invoice._id);

    res.json({
      message:
        'Factura marcada como anulada localmente. Recuerde que la anulación efectiva debe realizarse en el portal del SRI (https://srienlinea.sri.gob.ec).',
      invoice: updatedInvoice,
      saleReversed,
      saleWarning: null,
    });
  } catch (error) {
    res.status(error.status || 500).json({ message: 'Error al anular factura', error: error.message });
  }
};
