/**
 * ESTADO DE CUENTA Y CARTERA POR CONTRAPARTE (nov-2026, pedido del contador).
 * Solo saldos pendientes: si la deuda era 100 y abonó 40, aparece 60.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { PassThrough } = require('stream');
const H = require('./_integrationHelpers');

const Patient = require('../models/Patient');
const Sale = require('../models/Sale');
const User = require('../models/User');
const sales = require('../controllers/saleController');
const subledger = require('../controllers/subledgerController');
const { carteraPorContraparte } = require('../services/estadoCuenta');
const { construirEstadoCuentaPdf } = require('../utils/estadoCuentaPdf');

test.before(async () => { await H.startDb(); });
test.after(async () => { await H.stopDb(); });
test.beforeEach(async () => { await H.resetDb(); });

async function seed() {
  const { clinicId, userId } = await H.seedClinic();
  const ana = await Patient.create({ clinic: clinicId, firstName: 'Ana', lastName: 'Pérez', cedula: '0102030405', phone: '0991234567' });
  const luis = await Patient.create({ clinic: clinicId, firstName: 'Luis', lastName: 'Mora', cedula: '0912345678' });
  const servicio = await H.makeProduct(clinicId, {
    name: 'Sesión de terapia', category: 'servicio', unlimited: true, salePrice: 100, taxCategory: 'IVA_0', taxRate: 0,
  });
  return { clinicId, userId, ana, luis, servicio };
}

const venderACredito = (clinicId, userId, patient, nombre, cedula, monto, extra = {}) => H.runController(
  sales.createSale,
  H.mockReq(clinicId, userId, {
    date: H.docDate(), patient: String(patient._id), clientName: nombre, clientCedula: cedula,
    items: [{ product: extra.product, quantity: monto / 100, unitPrice: 100 }],
    paymentMethod: 'credito', creditDays: extra.creditDays ?? 30,
  }, { role: 'admin' })
);

test('agrupa por cliente, muestra SALDOS (no totales) y nombra al cajero', async () => {
  const { clinicId, userId, ana, luis, servicio } = await seed();
  const v1 = await venderACredito(clinicId, userId, ana, 'Ana Pérez', '0102030405', 100, { product: String(servicio._id) });
  assert.equal(v1.statusCode, 201, JSON.stringify(v1.payload));
  const v2 = await venderACredito(clinicId, userId, ana, 'Ana Pérez', '0102030405', 200, { product: String(servicio._id) });
  assert.equal(v2.statusCode, 201, JSON.stringify(v2.payload));
  const v3 = await venderACredito(clinicId, userId, luis, 'Luis Mora', '0912345678', 100, { product: String(servicio._id) });
  assert.equal(v3.statusCode, 201, JSON.stringify(v3.payload));

  // Ana abona 40 a la primera: debe 60 + 200.
  const abono = await H.runController(sales.collectSale, H.mockReq(clinicId, userId, { amount: 40, paymentMethod: 'efectivo' }, { params: { id: String(v1.payload._id) } }));
  assert.ok(abono.statusCode < 300, JSON.stringify(abono.payload));

  const req = H.mockReq(clinicId, userId, {}, { role: 'admin' });
  const { kpis, partes } = await carteraPorContraparte(req, { side: 'AR', asOf: new Date() });
  assert.equal(kpis.total, 360);
  assert.equal(kpis.contrapartes, 2);
  const pAna = partes.find((p) => String(p.partyRef) === String(ana._id));
  assert.equal(pAna.total, 260);
  assert.equal(pAna.identificacion, '0102030405');
  const primera = pAna.documentos.find((d) => String(d.sourceRef) === String(v1.payload._id));
  assert.equal(primera.total, 100);
  assert.equal(primera.abonado, 40);
  assert.equal(primera.saldo, 60, 'si debía 100 y abonó 40, aparece 60');
  assert.equal(pAna.condicion, 'crédito a 30 días');
  assert.equal(pAna.vencido, 0, 'a 30 días todavía no vence');
  const venta = await Sale.findById(v1.payload._id).lean();
  assert.equal(String(venta.cashier || venta.createdBy), String(userId));
  await User.collection.insertOne({ _id: userId, name: 'Carla Cajera', email: 'carla@example.com' });
  const conNombre = await carteraPorContraparte(req, { side: 'AR', partyRef: ana._id });
  assert.deepEqual(conNombre.partes[0].responsables, ['Carla Cajera']);

  // Dentro de 45 días todo está vencido (15 días, tramo 1–30).
  const futuro = new Date(Date.now() + 45 * 86400000);
  const v = await carteraPorContraparte(req, { side: 'AR', asOf: futuro, q: 'ana' });
  assert.equal(v.partes.length, 1, 'el buscador filtra por nombre');
  assert.equal(v.partes[0].vencido, 260);
  assert.equal(v.partes[0].tramos['1-30'].documentos, 2);
  assert.equal(v.kpis.pctVencido, 100);

  // Pagada del todo: sale de la cartera.
  await H.runController(sales.collectSale, H.mockReq(clinicId, userId, { amount: 100, paymentMethod: 'efectivo' }, { params: { id: String(v3.payload._id) } }));
  const despues = await carteraPorContraparte(req, { side: 'AR' });
  assert.equal(despues.partes.length, 1);
  assert.equal(await Sale.countDocuments({}), 3);
});

test('genera el PDF del estado de cuenta y el endpoint valida la contraparte', async () => {
  const { clinicId, userId, ana, servicio } = await seed();
  await venderACredito(clinicId, userId, ana, 'Ana Pérez', '0102030405', 100, { product: String(servicio._id), creditDays: 0 });
  const req = H.mockReq(clinicId, userId, {}, { role: 'admin' });
  const { partes } = await carteraPorContraparte(req, { side: 'AR', partyRef: ana._id, asOf: new Date(Date.now() + 3 * 86400000) });
  assert.equal(partes[0].condicion, 'contado (vence a la emisión)');

  const out = new PassThrough();
  const trozos = [];
  out.on('data', (c) => trozos.push(c));
  const fin = new Promise((ok) => out.on('end', ok));
  construirEstadoCuentaPdf(out, {
    empresa: { nombre: 'Shiluv', razonSocial: 'Shiluv Medicina Integral SAS', ruc: '0999999999001', direccion: 'Guayaquil', telefono: '042000000', email: 'info@example.com' },
    parte: partes[0], side: 'AR', corte: new Date(),
  });
  await fin;
  const pdf = Buffer.concat(trozos);
  assert.equal(pdf.subarray(0, 4).toString(), '%PDF');
  assert.ok(pdf.length > 2000);

  const sinParte = await H.runController(subledger.estadoCuentaPdf, H.mockReq(clinicId, userId, {}, { role: 'admin', query: { side: 'AR' } }));
  assert.equal(sinParte.statusCode, 400);
  const sinSaldo = await H.runController(subledger.estadoCuentaPdf, H.mockReq(clinicId, userId, {}, { role: 'admin', query: { side: 'AR', partyRef: String(userId) } }));
  assert.equal(sinSaldo.statusCode, 404);
});
