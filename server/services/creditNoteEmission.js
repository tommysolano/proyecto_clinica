/**
 * ENVÍO AL SRI DE LAS NOTAS DE CRÉDITO (dic-2026). La nota ya está registrada
 * (services/creditNotes); aquí toma número, se firma y se envía. Usa la misma máquina de
 * estados y la misma cola de reintentos que las facturas (utils/invoiceRetry).
 */
const Invoice = require('../models/Invoice');
const Clinic = require('../models/Clinic');
const CreditDebitNote = require('../models/CreditDebitNote');
const { sriVatCode } = require('../utils/tax');
const { processInvoice } = require('../utils/invoiceRetry');
const { serieParaNotaCredito, reservarSecuencial } = require('./puntoEmision');
const { generarClaveAcceso } = require('../modules/invoicing/ec/accessKey');
const { buildNotaCreditoXml } = require('../modules/invoicing/ec/xmlBuilder');
const { numeroDe } = require('./creditNotes');

const r2 = (n) => Math.round((Number(n) || 0) * 100 + 1e-7) / 100;
const err = (status, message, code) => Object.assign(new Error(message), { status, code });

// Sustituibles en las pruebas: nada de los tests llega al SRI.
const deps = {
  client: undefined,
  loadForSigning: (...a) => require('../controllers/invoicingConfigController').loadForSigning(...a),
  signXml: (...a) => require('../modules/invoicing/ec/xadesSigner').signXml(...a),
};

const numeroYaUsado = (note) => (note.mensajesSri || [])
  .some((m) => String(m.identificador) === '45' || /secuencial\s+registrado/i.test(m.mensaje || ''));
/** El SRI ya tiene el comprobante (aunque la consulta posterior haya fallado). */
const llegoAlSri = (note) => ['RECIBIDA', 'EN_PROCESO'].includes(note.estado)
  || (note.estado === 'ERROR' && (note.intentos || []).some((i) => ['RECIBIDA', 'YA_REGISTRADA'].includes(i.estado)));

/** El objeto que se convierte en XML: siempre sale de la nota guardada. */
function armarNota({ note, invoice, config, clinic }) {
  const { _fmtFechaEmision: fmtFecha } = require('../controllers/invoiceController');
  const tb = note.taxBreakdown || {};
  // Notas registradas sin detalle por línea: una sola línea con los totales.
  const items = note.items.length && note.items.every((i) => i.codigoPorcentaje != null) ? note.items : [{
    codigoInterno: 'NC', descripcion: note.motivo || 'Nota de crédito', cantidad: 1, base: note.subtotal, iva: note.iva,
    tarifa: Number(note.ivaRate || 0),
    codigoPorcentaje: sriVatCode(tb.baseExento > 0 ? 'EXENTO' : tb.baseNoObjeto > 0 ? 'NO_OBJETO' : '', Number(note.ivaRate || 0)),
  }];
  const totales = new Map();
  for (const i of items) {
    const t = totales.get(i.codigoPorcentaje) || { codigo: '2', codigoPorcentaje: i.codigoPorcentaje, baseImponible: 0, valor: 0 };
    t.baseImponible = r2(t.baseImponible + i.base);
    t.valor = r2(t.valor + i.iva);
    totales.set(i.codigoPorcentaje, t);
  }
  return {
    infoTributaria: {
      ambiente: note.ambiente, tipoEmision: '1', razonSocial: config.razonSocial,
      nombreComercial: config.nombreComercial || undefined, ruc: config.ruc, claveAcceso: note.claveAcceso,
      estab: note.estab, ptoEmi: note.ptoEmi, secuencial: note.secuencial, dirMatriz: config.direccionMatriz,
    },
    infoNotaCredito: {
      fechaEmision: fmtFecha(note.fechaEmision), dirEstablecimiento: note.dirEstablecimiento || undefined,
      tipoIdentificacionComprador: note.tipoIdentificacionComprador || invoice.tipoIdentificacionComprador,
      razonSocialComprador: note.razonSocialComprador || invoice.razonSocialComprador,
      identificacionComprador: note.identificacionComprador || invoice.identificacionComprador,
      contribuyenteEspecial: config.contribuyenteEspecial || undefined,
      obligadoContabilidad: config.obligadoContabilidad || 'NO',
      codDocModificado: '01', numDocModificado: numeroDe(invoice), fechaEmisionDocSustento: invoice.fechaEmision,
      totalSinImpuestos: note.subtotal, valorModificacion: note.total, moneda: 'DOLAR',
      totalConImpuestos: [...totales.values()], motivo: String(note.motivo || 'Nota de crédito').slice(0, 300),
    },
    detalles: items.map((i) => ({
      codigoInterno: String(i.codigoInterno || 'NC').slice(0, 25),
      descripcion: String(i.descripcion || 'Ítem').slice(0, 300),
      cantidad: i.cantidad, precioUnitario: +((i.base + (i.descuentoNota || 0)) / i.cantidad).toFixed(6),
      descuento: i.descuentoNota || 0, precioTotalSinImpuesto: i.base,
      impuestos: [{ codigo: '2', codigoPorcentaje: i.codigoPorcentaje, tarifa: i.tarifa, baseImponible: i.base, valor: i.iva }],
    })),
    infoAdicional: [
      note.emailComprador ? { nombre: 'Email', valor: note.emailComprador } : null,
      note.telefonoComprador ? { nombre: 'Telefono', valor: note.telefonoComprador } : null,
      clinic ? { nombre: 'Establecimiento', valor: clinic.name } : null,
    ].filter(Boolean),
  };
}

/** Comprueba, ANTES de registrar nada, que se va a poder firmar y con qué serie. */
async function prepararEmision({ invoice, userId }) {
  const firma = await deps.loadForSigning(invoice.clinic);
  const serie = await serieParaNotaCredito(invoice.clinic, userId, firma.config, invoice);
  if (invoice.ambiente && serie.ambiente !== invoice.ambiente) {
    const nombre = (a) => (a === '2' ? 'producción' : 'pruebas');
    throw err(400, `La factura se emitió en ${nombre(invoice.ambiente)} y el punto de emisión ${serie.estab}-${serie.ptoEmi} está en ${nombre(serie.ambiente)}.`);
  }
  return { ...firma, serie };
}

/**
 * ENVÍA la nota al SRI, o la reintenta. El número y la clave se conservan mientras el SRI no
 * los haya rechazado; solo una nota nueva, NO AUTORIZADA o con número repetido toma otro.
 */
async function emitir(note, userId, preparada = null) {
  if (note.kind !== 'NC' || note.direction !== 'EMITIDA' || note.refModel !== 'Invoice' || note.sourceModel) {
    throw err(400, 'Solo se envían al SRI las notas de crédito hechas a una factura electrónica.');
  }
  if (['AUTORIZADO', 'ANULADA'].includes(note.estado)) throw err(400, `La nota ya está ${note.estado.toLowerCase()}.`);
  const opciones = { client: deps.client, force: true, authAttempts: 3, authDelayMs: deps.client ? 0 : 1500 };
  if (llegoAlSri(note)) return processInvoice(note, opciones);

  const invoice = await Invoice.findById(note.refDoc);
  if (!invoice) throw err(400, 'La factura de esta nota ya no está en el sistema.');
  const { config, p12Buffer, password, serie } = preparada || await prepararEmision({ invoice, userId });
  const clinic = await Clinic.findById(note.clinic).select('name').lean();
  const antes = { _id: note._id, estado: note.estado, claveAcceso: note.claveAcceso || null };
  if (!note.claveAcceso || note.estado === 'NO_AUTORIZADO' || numeroYaUsado(note)) {
    const secuencial = await reservarSecuencial(serie, 'notaCredito', config);
    note.fechaEmision = new Date();
    Object.assign(note, {
      estab: serie.estab, ptoEmi: serie.ptoEmi, secuencial, serie: `${serie.estab}-${serie.ptoEmi}-${secuencial}`,
      puntoEmision: serie.punto?._id || null, dirEstablecimiento: serie.dirEstablecimiento, ambiente: serie.ambiente,
      claveAcceso: generarClaveAcceso({
        fechaEmision: note.fechaEmision, tipoComprobante: 'notaCredito', ruc: config.ruc, ambiente: serie.ambiente,
        estab: serie.estab, puntoEmision: serie.ptoEmi, secuencial,
      }),
    });
  }
  const xmlFirmado = await deps.signXml(buildNotaCreditoXml(armarNota({ note, invoice, config, clinic })), p12Buffer, password);
  const campos = ['estab', 'ptoEmi', 'secuencial', 'serie', 'puntoEmision', 'dirEstablecimiento', 'ambiente', 'claveAcceso', 'fechaEmision'];
  // Condicional: un doble clic no puede enviar la misma nota con dos números.
  const lista = await CreditDebitNote.findOneAndUpdate(antes, {
    $set: {
      ...Object.fromEntries(campos.map((c) => [c, note[c]])),
      xmlFirmado, estado: 'EN_COLA', mensajesSri: [], errorUltimo: null, proximoReintento: null,
    },
  }, { new: true });
  if (!lista) throw err(409, 'Esta nota ya se está enviando al SRI.');
  return processInvoice(lista, opciones);
}

const MENSAJE = {
  AUTORIZADO: 'Nota de crédito autorizada por el SRI.',
  RECIBIDA: 'El SRI recibió la nota y todavía no la autoriza. El sistema lo consulta solo.',
  EN_PROCESO: 'El SRI está procesando la nota. El sistema lo consulta solo.',
  EN_COLA: 'El SRI no responde ahora. La nota quedó en cola y el sistema la enviará solo.',
  REGISTRADA: 'La nota quedó registrada, sin enviar al SRI.',
};
const mensajeDe = (note) => MENSAJE[note.estado] || `El SRI no aceptó la nota: ${note.errorUltimo || 'sin detalle'}`;

/** El sistema no puede dar de baja en el SRI una nota que el SRI ya tiene: eso se hace en su portal. */
function exigirAnulable(note, { anuladaEnSri, motivo } = {}) {
  if (note.estado === 'ANULADA') throw err(400, 'La nota ya está anulada.');
  if (note.direction !== 'EMITIDA' || note.kind !== 'NC') return;
  if (llegoAlSri(note) || (note.estado === 'EN_COLA' && note.claveAcceso)) {
    throw err(409, 'La nota está pendiente de respuesta del SRI. Espera el resultado antes de anularla.');
  }
  if (note.estado === 'AUTORIZADO' && (!anuladaEnSri || String(motivo || '').trim().length < 5)) {
    throw err(400, 'Esta nota está autorizada. Anúlala primero en el portal del SRI y luego confírmalo aquí con el motivo.', 'CONFIRMAR_ANULACION_SRI');
  }
}

module.exports = { prepararEmision, emitir, mensajeDe, exigirAnulable, armarNota, deps };
