/**
 * EMITIR UNA FACTURA DE VERDAD (firma incluida) con el ambiente del PUNTO (oct-2026).
 *
 * El SRI se simula (recepción + autorización), todo lo demás es real: configuración,
 * certificado .p12 autofirmado, serie del punto, clave de acceso, XML y firma XAdES.
 * Fija que la emisión no se rompe con el ambiente por punto y que usa:
 *   · sin puntos en la sucursal → el ambiente de la configuración;
 *   · con punto → el del punto (aunque la configuración diga otro);
 *   · punto creado antes del cambio, sin ambiente → el de la configuración.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const forge = require('node-forge');
const H = require('./_integrationHelpers');

process.env.INVOICE_ENCRYPTION_KEY = process.env.INVOICE_ENCRYPTION_KEY || 'clave-de-pruebas-muy-larga-123456';

// SRI simulado: recibe y autoriza. Se registra el ambiente con que se llamó.
const llamadas = [];
const rutaSri = require.resolve('../modules/invoicing/ec/sriClient');
const sriReal = require(rutaSri);
require.cache[rutaSri].exports = {
  ...sriReal,
  enviarComprobante: async (_xml, ambiente) => { llamadas.push(['envio', ambiente]); return { estado: 'RECIBIDA' }; },
  autorizarComprobante: async (clave, ambiente) => {
    llamadas.push(['autorizacion', ambiente]);
    return { autorizaciones: { autorizacion: { estado: 'AUTORIZADO', numeroAutorizacion: clave, fechaAutorizacion: new Date().toISOString(), comprobante: '<x/>' } } };
  },
};

const invoices = require('../controllers/invoiceController');
const sales = require('../controllers/saleController');
const InvoicingConfig = require('../models/InvoicingConfig');
const CashClosing = require('../models/CashClosing');
const PuntoEmision = require('../models/PuntoEmision');
const User = require('../models/User');
const { encrypt } = require('../modules/invoicing/ec/crypto');

const CERTS_DIR = path.join(__dirname, '..', 'storage', 'certs');
const certificados = [];

// `ruc`: el RUC del titular en la extensión .3.11 de la entidad certificadora (Banco Central).
function hacerP12(password, ruc = '0999999999001', vence = new Date(Date.now() + 365 * 86400000)) {
  const keys = forge.pki.rsa.generateKeyPair(2048);
  const cert = forge.pki.createCertificate();
  cert.publicKey = keys.publicKey;
  cert.serialNumber = '0103';
  cert.validity.notBefore = new Date(Date.now() - 2 * 86400000);
  cert.validity.notAfter = vence;
  const attrs = [{ name: 'commonName', value: 'CLINICA PRUEBA' }, { name: 'countryName', value: 'EC' }];
  cert.setSubject(attrs);
  cert.setIssuer(attrs);
  cert.setExtensions([{
    id: '1.3.6.1.4.1.37947.3.11',
    value: forge.asn1.toDer(forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.UTF8, false, ruc)).getBytes(),
  }]);
  cert.sign(keys.privateKey, forge.md.sha256.create());
  const asn1 = forge.pkcs12.toPkcs12Asn1(keys.privateKey, [cert], password, { algorithm: '3des' });
  return Buffer.from(forge.asn1.toDer(asn1).getBytes(), 'binary');
}

test.before(async () => { await H.startDb(); });
test.after(async () => {
  await H.stopDb();
  for (const f of certificados) { try { fs.unlinkSync(f); } catch { /* ya no está */ } }
});
test.beforeEach(async () => { await H.resetDb(); llamadas.length = 0; });

async function preparar(ambienteConfig, rucCertificado, venceCertificado) {
  const { clinicId, userId } = await H.seedClinic();
  fs.mkdirSync(CERTS_DIR, { recursive: true });
  const nombre = `test-emision-${Date.now()}-${Math.random().toString(36).slice(2)}.p12`;
  const ruta = path.join(CERTS_DIR, nombre);
  fs.writeFileSync(ruta, hacerP12('secreto', rucCertificado, venceCertificado));
  certificados.push(ruta);
  await InvoicingConfig.create({
    clinic: clinicId, ruc: '0999999999001', razonSocial: 'Clinica Prueba', direccionMatriz: 'Av. Siempre Viva',
    establecimiento: '001', puntoEmision: '001', ambiente: ambienteConfig,
    certificateFilename: nombre, certificatePassword: encrypt('secreto'),
  });
  const prod = await H.makeProduct(clinicId, { name: 'Consulta', category: 'servicio', salePrice: 20, taxCategory: 'IVA_0', taxRate: 0 });
  const vender = async (uid) => {
    // Con punto de emisión se cobra y factura solo con la caja abierta (CAJA_CERRADA).
    await CashClosing.updateOne(
      { clinic: clinicId, openedBy: uid, status: 'ABIERTA' },
      { $setOnInsert: { date: new Date(), openedAt: new Date(), openingBalance: 0 } },
      { upsert: true },
    );
    const r = await H.runController(sales.createSale, H.mockReq(clinicId, uid, {
      clientName: 'Consumidor Final', clientCedula: '9999999999999',
      items: [{ product: String(prod._id), quantity: 1, unitPrice: 20 }], paymentMethod: 'efectivo',
    }));
    assert.ok(r.statusCode < 400, JSON.stringify(r.payload));
    return r.payload;
  };
  const emitir = (uid, saleId) => H.runController(invoices.emitFromSale, H.mockReq(clinicId, uid, {}, { params: { saleId: String(saleId) } }));
  return { clinicId, userId, vender, emitir };
}

test('sin puntos: emite con el ambiente de la configuración', async () => {
  const { userId, vender, emitir } = await preparar('2');
  const venta = await vender(userId);
  const r = await emitir(userId, venta._id);
  assert.equal(r.statusCode, 201, JSON.stringify(r.payload));
  assert.equal(r.payload.estado, 'AUTORIZADO');
  assert.equal(r.payload.ambiente, '2');
  assert.equal(r.payload.claveAcceso.charAt(23), '2', 'el ambiente va en la clave de acceso (posición 24)');
  assert.deepEqual(llamadas, [['envio', '2'], ['autorizacion', '2']]);
});

test('con punto: emite con el ambiente del punto aunque la configuración diga otro', async () => {
  const { clinicId, vender, emitir } = await preparar('2');
  const cajero = await User.create({ name: 'Caja', email: `c${Date.now()}@t.local`, password: 'secreto123', clinics: [{ clinic: clinicId, role: 'cajero' }] });
  await PuntoEmision.create({ clinic: clinicId, establecimiento: '001', codigo: '002', usuario: cajero._id, ambiente: '1' });
  const venta = await vender(cajero._id);
  const r = await emitir(cajero._id, venta._id);
  assert.equal(r.statusCode, 201, JSON.stringify(r.payload));
  assert.equal(r.payload.ambiente, '1');
  assert.equal(r.payload.ptoEmi, '002');
  assert.deepEqual(llamadas, [['envio', '1'], ['autorizacion', '1']]);
});

test('punto sin ambiente propio (creado antes): emite con el de la configuración', async () => {
  const { clinicId, vender, emitir } = await preparar('2');
  const cajero = await User.create({ name: 'Caja', email: `v${Date.now()}@t.local`, password: 'secreto123', clinics: [{ clinic: clinicId, role: 'cajero' }] });
  await PuntoEmision.create({ clinic: clinicId, establecimiento: '001', codigo: '003', usuario: cajero._id });
  const venta = await vender(cajero._id);
  const r = await emitir(cajero._id, venta._id);
  assert.equal(r.statusCode, 201, JSON.stringify(r.payload));
  assert.equal(r.payload.ambiente, '2');
});

test('el reintento vuelve a firmar la factura sin XML o devuelta por la firma anterior', async () => {
  const { clinicId, userId, vender, emitir } = await preparar('1');
  const Invoice = require('../models/Invoice');
  const reintentar = (id) => H.runController(invoices.retry, H.mockReq(clinicId, userId, {}, { params: { id: String(id) } }));

  // 1) Quedó en ERROR y SIN XML (la firma reventó antes de guardarlo).
  const v1 = await vender(userId);
  const f1 = (await emitir(userId, v1._id)).payload;
  await Invoice.updateOne({ _id: f1._id }, { $set: { estado: 'ERROR', xmlFirmado: null } });
  llamadas.length = 0;
  const r1 = await reintentar(f1._id);
  assert.equal(r1.statusCode, 200, JSON.stringify(r1.payload));
  assert.equal(r1.payload.invoice.estado, 'AUTORIZADO');
  assert.equal(r1.payload.invoice.claveAcceso, f1.claveAcceso, 'misma clave de acceso');
  assert.equal(r1.payload.invoice.secuencial, f1.secuencial, 'mismo número');
  assert.ok(r1.payload.invoice.xmlFirmado.includes('<ds:Signature'));

  // 2) DEVUELTA con «FIRMA INVALIDA», firmada por el firmador anterior.
  const v2 = await vender(userId);
  const f2 = (await emitir(userId, v2._id)).payload;
  await Invoice.updateOne({ _id: f2._id }, {
    $set: { estado: 'DEVUELTA', errorUltimo: 'FIRMA INVALIDA', xmlFirmado: '<factura id="comprobante"><ds:Reference Id="Reference-ID-Cert-1"/></factura>' },
  });
  const r2 = await reintentar(f2._id);
  assert.equal(r2.payload.invoice.estado, 'AUTORIZADO', JSON.stringify(r2.payload));
  assert.ok(!r2.payload.invoice.xmlFirmado.includes('Reference-ID-Cert-'), 'firmada con el firmador nuevo');
  assert.equal(r2.payload.invoice.claveAcceso, f2.claveAcceso);
});

test('certificado de OTRO RUC: no se emite ni se gasta número, con el motivo claro', async () => {
  const { clinicId, userId, vender, emitir } = await preparar('1', '0952737070001');
  const Invoice = require('../models/Invoice');
  const antes = (await InvoicingConfig.findOne({ clinic: clinicId })).secuencial;
  const venta = await vender(userId);
  const r = await emitir(userId, venta._id);
  assert.equal(r.statusCode, 400, JSON.stringify(r.payload));
  assert.equal(r.payload.code, 'CERTIFICADO_DE_OTRO_RUC');
  assert.match(r.payload.message, /0952737070001/);
  assert.match(r.payload.message, /0999999999001/);
  assert.equal(await Invoice.countDocuments({ clinic: clinicId, sale: venta._id, estado: 'PENDIENTE_EMISION' }), 1, 'la factura local se conserva sin emitir ni firmar con otro RUC');
  assert.equal((await InvoicingConfig.findOne({ clinic: clinicId })).secuencial, antes, 'no se gastó número');
  assert.equal(llamadas.length, 0, 'no se llamó al SRI');
});

test('una venta con factura NO AUTORIZADA se vuelve a facturar con otro número', async () => {
  const { clinicId, userId, vender, emitir } = await preparar('1');
  const Invoice = require('../models/Invoice');
  const venta = await vender(userId);
  const f1 = (await emitir(userId, venta._id)).payload;
  await Invoice.updateOne({ _id: f1._id }, { $set: { estado: 'NO_AUTORIZADO', errorUltimo: 'FIRMA INVALIDA' } });
  const r = await H.runController(invoices.emitFromSale, H.mockReq(clinicId, userId, { reemitir: true }, { params: { saleId: String(venta._id) } }));
  assert.equal(r.statusCode, 201, JSON.stringify(r.payload));
  assert.notEqual(r.payload.secuencial, f1.secuencial, 'número nuevo');
  assert.notEqual(r.payload.claveAcceso, f1.claveAcceso);
  assert.equal(await Invoice.countDocuments({ clinic: clinicId }), 2, 'la rechazada queda como constancia');
  // Con una factura vigente (no rechazada) sigue sin dejar facturar dos veces.
  const otra = await emitir(userId, venta._id);
  assert.equal(otra.statusCode, 201);
  assert.equal(String(otra.payload._id), String(r.payload._id), 'repetir la petición devuelve la misma factura');
});

test('certificado VENCIDO: no se emite ni se gasta número, con el motivo claro', async () => {
  const { clinicId, userId, vender, emitir } = await preparar('1', undefined, new Date(Date.now() - 86400000));
  const Invoice = require('../models/Invoice');
  const antes = (await InvoicingConfig.findOne({ clinic: clinicId })).secuencial;
  const venta = await vender(userId);
  const r = await emitir(userId, venta._id);
  assert.equal(r.statusCode, 400, JSON.stringify(r.payload));
  assert.equal(r.payload.code, 'CERTIFICADO_VENCIDO');
  assert.match(r.payload.message, /venció/);
  assert.equal(await Invoice.countDocuments({ clinic: clinicId, sale: venta._id, estado: 'PENDIENTE_EMISION' }), 1, 'se conserva la factura local hasta renovar el certificado');
  assert.equal((await InvoicingConfig.findOne({ clinic: clinicId })).secuencial, antes, 'no se gastó número');
  assert.equal(llamadas.length, 0, 'no se llamó al SRI');
});

test('volver a facturar una NO AUTORIZADA: misma caja, número siguiente, fecha de hoy y enlazada', async () => {
  const { clinicId, userId, vender, emitir } = await preparar('1');
  const Invoice = require('../models/Invoice');
  const Sale = require('../models/Sale');
  const cajero = await User.create({ name: 'Caja', email: `r${Date.now()}@t.local`, password: 'secreto123', clinics: [{ clinic: clinicId, role: 'cajero' }] });
  await PuntoEmision.create({ clinic: clinicId, establecimiento: '001', codigo: '002', usuario: cajero._id });
  const venta = await vender(cajero._id);
  const f1 = (await emitir(cajero._id, venta._id)).payload;
  await Invoice.updateOne({ _id: f1._id }, { $set: { estado: 'NO_AUTORIZADO', errorUltimo: 'FIRMA INVALIDA', fechaEmision: '19/12/2026' } });
  const refacturar = (id) => H.runController(invoices.reissue, H.mockReq(clinicId, userId, {}, { params: { id: String(id) } }));

  // La emite el administrador, que no tiene caja: sale por la caja de la factura original.
  const r = await refacturar(f1._id);
  assert.equal(r.statusCode, 201, JSON.stringify(r.payload));
  assert.equal(r.payload.estado, 'AUTORIZADO');
  assert.equal(r.payload.ptoEmi, '002', 'misma caja');
  assert.equal(Number(r.payload.secuencial), Number(f1.secuencial) + 1, 'el número siguiente de esa caja');
  const hoy = new Date();
  assert.equal(r.payload.fechaEmision, `${String(hoy.getDate()).padStart(2, '0')}/${String(hoy.getMonth() + 1).padStart(2, '0')}/${hoy.getFullYear()}`);
  assert.equal(String(r.payload.reemplazaA), String(f1._id));
  assert.equal(String((await Invoice.findById(f1._id)).reemplazadaPor), String(r.payload._id), 'la rechazada queda enlazada');
  assert.equal(String((await Sale.findById(venta._id)).invoice), String(r.payload._id), 'la venta apunta a la nueva');

  // No se refactura dos veces, ni una factura que no esté rechazada.
  const otraVez = await refacturar(f1._id);
  assert.equal(otraVez.statusCode, 409);
  assert.equal(otraVez.payload.code, 'YA_REFACTURADA');
  const autorizada = await refacturar(r.payload._id);
  assert.equal(autorizada.statusCode, 400);
  assert.equal(await Invoice.countDocuments({ clinic: clinicId }), 2);
});
