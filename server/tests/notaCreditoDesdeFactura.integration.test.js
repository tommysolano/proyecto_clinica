/**
 * NOTA DE CRÉDITO ELECTRÓNICA DESDE LA FACTURA (dic-2026).
 * Ventas reales (createSale) con su factura; la firma y el SRI están simulados.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const H = require('./_integrationHelpers');
const c = require('../controllers/creditDebitNoteController');
const sales = require('../controllers/saleController');
const purchases = require('../controllers/purchaseInvoiceController');
const { deps } = require('../services/creditNoteEmission');
const { runInvoiceRetryQueue } = require('../utils/invoiceRetry');
const { buildRideHtml } = require('../modules/invoicing/ec/ride');
const kardex = require('../utils/kardex');
const saldo = require('../utils/saldoAFavor');
const patients = require('../controllers/patientController');
const M = (n) => require(`../models/${n}`);

const sri = { envios: [], recepcion: null, caido: false };
deps.client = {
  enviarComprobante: async (xml) => {
    if (sri.caido) throw Object.assign(new Error('connect ETIMEDOUT'), { code: 'ETIMEDOUT' });
    sri.envios.push(xml);
    return sri.recepcion || { estado: 'RECIBIDA' };
  },
  autorizarComprobante: async (clave) => ({ autorizaciones: { autorizacion: {
    estado: 'AUTORIZADO', numeroAutorizacion: clave, fechaAutorizacion: new Date().toISOString(), comprobante: sri.envios.at(-1),
  } } }),
};
deps.signXml = async (xml) => xml;
deps.loadForSigning = async (clinicId) => ({ config: await M('InvoicingConfig').findOne({ clinic: clinicId }), p12Buffer: null, password: '' });

test.before(async () => { await H.startDb(); });
test.after(async () => { await H.stopDb(); });
test.beforeEach(async () => { await H.resetDb(); Object.assign(sri, { envios: [], recepcion: null, caido: false }); });

let n = 0;
async function preparar() {
  const { clinicId, userId } = await H.seedClinic();
  await M('InvoicingConfig').create({
    clinic: clinicId, ruc: '0999999999001', razonSocial: 'Clinica Prueba', direccionMatriz: 'Av. 1',
    establecimiento: '001', puntoEmision: '001', ambiente: '2',
  });
  // Contabilidad no tiene punto: la nota sale con el de la factura.
  await M('PuntoEmision').create({ clinic: clinicId, establecimiento: '001', codigo: '002', usuario: new mongoose.Types.ObjectId(), ambiente: '2', secuencialNotaCredito: 7 });
  const patient = await M('Patient').create({ clinic: clinicId, firstName: 'Ana', lastName: 'Paz', cedula: '0912345678', phone: '0990000001' });
  const warehouse = await H.defaultWarehouse(clinicId);
  const vender = async (items, extra = {}) => {
    const r = await H.runController(sales.createSale, H.mockReq(clinicId, userId, {
      patient: patient._id, clientName: 'Ana Paz', clientCedula: '0912345678', clientEmail: 'ana@test.com',
      items, paymentMethod: 'efectivo', recommendedByNoAplica: true, ...extra,
    }));
    assert.equal(r.statusCode, 201, JSON.stringify(r.payload));
    const sale = await M('Sale').findById(r.payload._id);
    n += 1;
    const invoice = await M('Invoice').create({
      clinic: clinicId, sale: sale._id, claveAcceso: `CLV-${n}`, secuencial: String(n).padStart(9, '0'), estab: '001', ptoEmi: '002', ambiente: '2',
      fechaEmision: '15/12/2026', estado: 'AUTORIZADO', tipoIdentificacionComprador: '05', identificacionComprador: '0912345678',
      razonSocialComprador: 'Ana Paz', emailComprador: 'ana@test.com',
      totalSinImpuestos: sale.items.reduce((s, i) => s + i.taxBase, 0), totalImpuesto: sale.taxAmount, importeTotal: sale.total,
      balance: sale.balance, paid: sale.paid,
    });
    sale.invoice = invoice._id;
    await sale.save();
    return { sale, invoice };
  };
  const req = (body, params, query) => H.mockReq(clinicId, userId, body, { params, query });
  const ver = async (inv) => (await H.runController(c.datosDeFactura, req({}, { invoiceId: String(inv._id) }))).payload;
  const acreditar = (inv, lineas, motivo = 'Devolución del paciente') => H.runController(c.crearDesdeFactura, req({ lineas, motivo }, { invoiceId: String(inv._id) }));
  const anular = (id, body = {}) => H.runController(c.void, req(body, { id: String(id) }));
  const emitir = (id) => H.runController(c.emit, req({}, { id: String(id) }));
  const cuenta = (code) => H.accountBalanceByCode(clinicId, code);
  return { clinicId, userId, patient, warehouse, vender, ver, acreditar, anular, emitir, cuenta, req };
}

async function conStock(s, cantidad, costo, extra = {}) {
  const p = await H.makeProduct(s.clinicId, { name: 'Ampolla', salePrice: 11.5, ...extra });
  await mongoose.connection.transaction((session) => kardex.receiveStock({ clinicId: s.clinicId, product: p._id, warehouse: s.warehouse._id, quantity: cantidad, unitCost: costo, sourceModel: 'Test' }, session));
  await require('../utils/inventoryStock').syncProductStock(p._id);
  return p;
}
const stock = async (p) => (await M('Product').findById(p._id)).stock;

test('servicio ya pagado: se llena sola, toma el número del punto de la factura y deja saldo a favor', async () => {
  const s = await preparar();
  const serv = await H.makeProduct(s.clinicId, { name: 'Consulta', category: 'servicio', unlimited: true, salePrice: 29, taxCategory: 'IVA_0', taxRate: 0 });
  const { sale, invoice } = await s.vender([{ product: String(serv._id), quantity: 1 }]);

  const hallada = await H.runController(c.buscarFacturas, s.req({}, {}, { q: `001002${invoice.secuencial}` }));
  assert.equal(hallada.payload[0].numero, `001-002-${invoice.secuencial}`);
  const v = await s.ver(invoice);
  assert.equal(v.comprador.nombre, 'Ana Paz');
  assert.equal(v.lineas[0].total, 29);
  assert.equal(v.bloqueo, '');

  const r = await s.acreditar(invoice, [{ index: 0, cantidad: 1 }]);
  assert.equal(r.statusCode, 201, JSON.stringify(r.payload));
  assert.equal(r.payload.note.estado, 'AUTORIZADO');
  assert.equal(r.payload.note.serie, '001-002-000000007');
  assert.equal(r.payload.note.autorizacion, r.payload.note.claveAcceso);
  assert.equal(r.payload.note.xmlFirmado, undefined);
  assert.match(sri.envios[0], /<codDoc>04<\/codDoc>/);
  assert.match(sri.envios[0], new RegExp(`<numDocModificado>001-002-${invoice.secuencial}</numDocModificado>`));
  assert.match(sri.envios[0], /<valorModificacion>29\.00<\/valorModificacion>/);
  assert.equal(await saldo.saldoDisponible(s.clinicId, s.patient._id), 29);
  assert.equal(await s.cuenta('2.1.01.03'), -29);
  assert.ok((await H.assertLedgerBalanced(s.clinicId)).balanced);

  assert.equal((await s.ver(invoice)).bloqueo, 'Esta factura ya está acreditada por completo.');
  assert.equal((await s.acreditar(invoice, [{ index: 0, cantidad: 1 }])).statusCode, 400);
  // La venta no se puede anular encima de la nota.
  const anulada = await H.runController(sales.cancelSale, s.req({}, { id: String(sale._id) }));
  assert.notEqual(anulada.statusCode, 200);

  const html = buildRideHtml({ invoice: await M('CreditDebitNote').findById(r.payload.note._id), config: {}, clinic: {} });
  assert.match(html, /NOTA DE CRÉDITO/);
  assert.match(html, /Devolución del paciente/);
  assert.match(html, />29\.00</);
  assert.doesNotMatch(html, /Forma de pago/);

  // Autorizada: solo se anula confirmando que ya se anuló en el SRI.
  assert.equal((await s.anular(r.payload.note._id)).payload.code, 'CONFIRMAR_ANULACION_SRI');
  const ok = await s.anular(r.payload.note._id, { anuladaEnSri: true, motivo: 'Se hizo por error' });
  assert.equal(ok.statusCode, 200, JSON.stringify(ok.payload));
  assert.equal(await saldo.saldoDisponible(s.clinicId, s.patient._id), 0);
  assert.equal(await s.cuenta('2.1.01.03'), 0);
});

test('producto a crédito, en dos notas: baja la deuda, vuelve al inventario y el último centavo cuadra', async () => {
  const s = await preparar();
  const p = await conStock(s, 10, 4);
  const { sale, invoice } = await s.vender([{ product: String(p._id), quantity: 3, warehouse: String(s.warehouse._id) }], {
    paymentMethod: 'credito', creditDays: 30, warehouse: String(s.warehouse._id),
  });
  assert.equal(sale.balance, 34.5);
  assert.equal(await stock(p), 7);
  const costo = await s.cuenta('5.1.01');

  const v = await s.ver(invoice);
  assert.equal(v.lineas[0].inventario.porDefecto, true);
  const r1 = await s.acreditar(invoice, [{ index: 0, cantidad: 1, alInventario: true }]);
  assert.equal(r1.statusCode, 201, JSON.stringify(r1.payload));
  assert.equal(r1.payload.note.total, 11.5);
  assert.equal(r1.payload.note.creditedToPatient, 0);
  assert.equal(await stock(p), 8);
  assert.equal(+(costo - await s.cuenta('5.1.01')).toFixed(2), 4);
  assert.equal((await M('Sale').findById(sale._id)).balance, 23);
  assert.equal((await M('Receivable').findOne({ sourceRef: sale._id })).balance, 23);

  // No se puede acreditar más de lo que queda; el resto sale exacto.
  assert.equal((await s.acreditar(invoice, [{ index: 0, cantidad: 3 }])).statusCode, 400);
  const r2 = await s.acreditar(invoice, [{ index: 0, cantidad: 2, alInventario: false }]);
  assert.equal(r2.statusCode, 201, JSON.stringify(r2.payload));
  assert.equal(+(r1.payload.note.subtotal + r2.payload.note.subtotal).toFixed(2), +sale.items[0].taxBase.toFixed(2));
  assert.equal(+(r1.payload.note.iva + r2.payload.note.iva).toFixed(2), sale.taxAmount);
  assert.equal(await stock(p), 8, 'sin marcar, no vuelve al inventario');
  const pagada = await M('Sale').findById(sale._id);
  assert.deepEqual([pagada.balance, pagada.paid], [0, true]);
  assert.equal(await s.cuenta('1.1.02.01'), 0, 'clientes en cero');

  // Anular la primera deja todo como estaba.
  const ok = await s.anular(r1.payload.note._id, { anuladaEnSri: true, motivo: 'Se hizo por error' });
  assert.equal(ok.statusCode, 200, JSON.stringify(ok.payload));
  assert.equal(await stock(p), 7);
  assert.equal(await s.cuenta('5.1.01'), costo);
  assert.equal((await M('Sale').findById(sale._id)).balance, 11.5);
  assert.equal((await M('Receivable').findOne({ sourceRef: sale._id })).balance, 11.5);
  assert.equal((await s.ver(invoice)).lineas[0].disponible, 1);
  assert.ok((await H.assertLedgerBalanced(s.clinicId)).balanced);
});

test('vendido sin stock, o lo devuelto ya salió otra vez: la nota igual se puede anular', async () => {
  const s = await preparar();
  const capas = async (p) => (await M('InventoryLayer').find({ product: p._id }).sort({ createdAt: 1 })).map((l) => l.qtyRemaining);
  const vende = (p) => s.vender([{ product: String(p._id), quantity: 1 }], { warehouse: String(s.warehouse._id) });
  const devuelve = async (invoice) => {
    const r = await s.acreditar(invoice, [{ index: 0, cantidad: 1, alInventario: true }]);
    assert.equal(r.statusCode, 201, JSON.stringify(r.payload));
    return r.payload.note._id;
  };
  const anula = async (id) => {
    const r = await s.anular(id, { anuladaEnSri: true, motivo: 'Se hizo por error' });
    assert.equal(r.statusCode, 200, JSON.stringify(r.payload));
  };

  // El caso del usuario: la venta dejó la capa en -1, la nota la llevó a 0 y no había «1» que quitar.
  const p = await conStock(s, 1, 4);
  await vende(p);
  const { invoice } = await vende(p);
  assert.deepEqual(await capas(p), [0, -1]);
  const costo = await s.cuenta('5.1.01');
  const nota = await devuelve(invoice);
  assert.deepEqual(await capas(p), [0, 0]);
  await anula(nota);
  assert.deepEqual(await capas(p), [0, -1], 'queda como antes de la nota');
  assert.equal(await stock(p), -1);
  assert.equal(await s.cuenta('5.1.01'), costo);
  assert.equal(await saldo.saldoDisponible(s.clinicId, s.patient._id), 0);

  // Lo devuelto se vendió a otra persona: al anular falta de verdad en la bodega.
  const q = await conStock(s, 1, 4);
  const primera = await vende(q);
  const notaQ = await devuelve(primera.invoice);
  await vende(q);
  assert.equal(await stock(q), 0);
  await anula(notaQ);
  assert.equal(await stock(q), -1);
  assert.ok((await H.assertLedgerBalanced(s.clinicId)).balanced);
});

test('con descuento y dos tarifas de IVA en la misma nota', async () => {
  const s = await preparar();
  const p = await conStock(s, 5, 2);
  const serv = await H.makeProduct(s.clinicId, { name: 'Consulta', category: 'servicio', unlimited: true, salePrice: 50, taxCategory: 'IVA_0', taxRate: 0 });
  const { sale, invoice } = await s.vender([
    { product: String(p._id), quantity: 2, discount: 2.3 }, { product: String(serv._id), quantity: 1 },
  ], { discountReason: 'Cortesía', warehouse: String(s.warehouse._id) });
  const r = await s.acreditar(invoice, [{ index: 0, cantidad: 2, alInventario: true }, { index: 1, cantidad: 1 }]);
  assert.equal(r.statusCode, 201, JSON.stringify(r.payload));
  assert.equal(r.payload.note.total, sale.total);
  assert.equal(r.payload.note.taxBreakdown.base0, 50);
  assert.equal((sri.envios[0].match(/<totalImpuesto>/g) || []).length, 2);
  assert.equal(await s.cuenta('4.1.03'), 0, 'el descuento también se deshace');
  assert.equal(await s.cuenta('4.1.02'), 0);
  assert.equal(await stock(p), 5);
});

/** Lo que mostraría la pantalla para ese pedido (client/.../notaCreditoValores.js). */
async function enPantalla(linea, cambio, cantidad) {
  const { valores } = await import('../../client/src/pages/accounting/notaCreditoValores.js');
  return valores(linea, { cantidad, precio: linea.precio, descuento: linea.descuento, tarifa: linea.taxRate, ...cambio });
}

test('precio, descuento e IVA de la línea: vienen de la factura y salen en el XML y el PDF', async () => {
  const s = await preparar();
  const p = await conStock(s, 5, 2);
  await M('Product').updateOne({ _id: p._id }, { $set: { salePrices: [{ name: 'Normal', price: 11.5, active: true }, { name: 'Corporativo', price: 9.2, active: false }] } });
  const { invoice } = await s.vender([{ product: String(p._id), quantity: 2, discount: 2.3 }], { discountReason: 'Cortesía', warehouse: String(s.warehouse._id) });
  const l = (await s.ver(invoice)).lineas[0];
  assert.deepEqual([l.precio, l.descuento, l.taxRate, l.base, l.iva], [10, 10, 15, 18, 2.7]);
  assert.deepEqual(l.precios, [{ nombre: 'Normal', precio: 10 }, { nombre: 'Corporativo', precio: 8 }]);
  const r = await s.acreditar(invoice, [{ index: 0, cantidad: 2, alInventario: true }]);
  assert.deepEqual([r.payload.note.subtotal, r.payload.note.iva], [18, 2.7]);
  assert.match(sri.envios[0], /<precioUnitario>10\.000000<\/precioUnitario><descuento>2\.00<\/descuento><precioTotalSinImpuesto>18\.00</);
  const html = buildRideHtml({ invoice: await M('CreditDebitNote').findById(r.payload.note._id), config: {}, clinic: {} });
  assert.match(html, /TOTAL DESCUENTO<\/td>\s*<td[^>]*>2\.00</);
  assert.equal(await s.cuenta('4.1.03'), 0);
});

test('la pantalla calcula lo mismo que el servidor', async () => {
  const s = await preparar();
  const p = await conStock(s, 60, 2, { salePrice: 29.99 });
  const casos = [
    [3, {}], [2, {}], [3, { precio: 20 }], [1, { precio: 13.3333, descuento: 7.5 }], [3, { descuento: 33.33 }],
    [2, { tarifa: 0 }], [3, { precio: 26.0783, tarifa: 5 }], [3, { precio: 26.0783, descuento: 0 }], [3, { precio: 26.08 }],
    [2, { precio: 30 }],
  ];
  for (const [cantidad, cambio] of casos) {
    const { invoice } = await s.vender([{ product: String(p._id), quantity: 3 }], { warehouse: String(s.warehouse._id) });
    const l = (await s.ver(invoice)).lineas[0];
    const v = await enPantalla(l, cambio, cantidad);
    const caso = JSON.stringify([cantidad, cambio]);
    const pedido = { index: 0, cantidad, alInventario: true };
    if (Object.keys(cambio).length) pedido.cambio = { precio: l.precio, descuento: l.descuento, tarifa: l.taxRate, ...cambio };
    const r = await s.acreditar(invoice, [pedido]);
    assert.equal(r.statusCode, 201, caso + JSON.stringify(r.payload));
    assert.deepEqual([r.payload.note.subtotal, r.payload.note.iva], [v.base, v.iva], caso);
  }
  assert.ok((await H.assertLedgerBalanced(s.clinicId)).balanced);
});

test('por menos de lo cobrado y lo conserva: no se da nada de baja y después se devuelve lo que quedó', async () => {
  const s = await preparar();
  const p = await conStock(s, 10, 4);
  const { sale, invoice } = await s.vender([{ product: String(p._id), quantity: 2 }], { warehouse: String(s.warehouse._id) });
  const costo = await s.cuenta('5.1.01');
  const r = await s.acreditar(invoice, [{ index: 0, cantidad: 2, alInventario: true, conserva: true, cambio: { precio: 2, descuento: 0, tarifa: 15 } }]);
  assert.equal(r.statusCode, 201, JSON.stringify(r.payload));
  assert.equal(r.payload.note.total, 4.6);
  assert.equal(await stock(p), 8);
  assert.equal(await s.cuenta('5.1.01'), costo);
  assert.equal(await saldo.saldoDisponible(s.clinicId, s.patient._id), 4.6);
  const l = (await s.ver(invoice)).lineas[0];
  assert.deepEqual([l.disponible, l.total, l.precio], [2, 18.4, 8]);
  const d = [];
  for (let i = 0; i < 2; i += 1) d.push((await s.acreditar(invoice, [{ index: 0, cantidad: 1, alInventario: true }])).payload.note.total);
  assert.deepEqual(d, [9.2, 9.2]);
  assert.equal(+(4.6 + 18.4).toFixed(2), sale.total);
  assert.equal(await stock(p), 10);
  assert.equal(await s.cuenta('4.1.02'), 0);
  assert.ok((await H.assertLedgerBalanced(s.clinicId)).balanced);
});

test('por menos de lo cobrado y se da de baja: lo no reconocido no pasa a la otra unidad', async () => {
  const s = await preparar();
  const p = await conStock(s, 10, 4);
  const { invoice } = await s.vender([{ product: String(p._id), quantity: 2 }], { warehouse: String(s.warehouse._id) });
  const uno = (cambio) => s.acreditar(invoice, [{ index: 0, cantidad: 1, alInventario: true, cambio }]);
  const r = await uno({ precio: 8, descuento: 0, tarifa: 15 });
  assert.equal(r.payload.note.total, 9.2);
  assert.equal(await stock(p), 9);
  const l = (await s.ver(invoice)).lineas[0];
  assert.deepEqual([l.disponible, l.total], [1, 11.5]);
  assert.equal((await uno({ precio: 10, descuento: 50, tarifa: 15 })).payload.note.total, 5.75);
  assert.equal((await s.ver(invoice)).bloqueo, 'Ya se devolvió todo lo de esta factura.');
  const ok = await s.anular(r.payload.note._id, { anuladaEnSri: true, motivo: 'Se hizo por error' });
  assert.equal(ok.statusCode, 200, JSON.stringify(ok.payload));
  assert.equal((await s.ver(invoice)).lineas[0].total, 11.5);
  assert.ok((await H.assertLedgerBalanced(s.clinicId)).balanced);
});

test('sesiones prepagadas por menos de lo cobrado: se conservan o se quitan según se elija', async () => {
  const s = await preparar();
  const serv = await H.makeProduct(s.clinicId, { name: 'Suero', category: 'servicio', unlimited: true, salePrice: 50, taxCategory: 'IVA_0', taxRate: 0 });
  for (const [conserva, quedan] of [[true, 4], [false, 0]]) {
    const { sale, invoice } = await s.vender([{ product: String(serv._id), quantity: 4, prepaid: true }]);
    const r = await s.acreditar(invoice, [{ index: 0, cantidad: 4, conserva, cambio: { precio: 50, descuento: 40, tarifa: 0 } }]);
    assert.equal(r.payload.note.total, 120, JSON.stringify(r.payload));
    assert.equal((await M('PrepaidService').findOne({ sale: sale._id })).quantity, quedan);
  }
});

test('otro IVA: cambia el código del SRI y nunca se acredita más de lo facturado', async () => {
  const s = await preparar();
  const p = await conStock(s, 10, 4);
  const { invoice } = await s.vender([{ product: String(p._id), quantity: 2 }], { warehouse: String(s.warehouse._id) });
  const pedir = (cambio, extra = {}) => s.acreditar(invoice, [{ index: 0, cantidad: 2, alInventario: true, cambio: { precio: 10, descuento: 0, tarifa: 15, ...cambio }, ...extra }]);
  assert.match((await pedir({ precio: 12 })).payload.message, /supera lo que queda por acreditar de la factura \(\$23\.00\)/);
  assert.match((await pedir({ tarifa: 12 })).payload.message, /no está vigente/);
  assert.equal((await pedir({ descuento: 101 })).statusCode, 400);
  assert.equal((await pedir({ precio: -1 })).statusCode, 400);
  assert.equal(sri.envios.length, 0);

  // Todo el valor pasa a la base: después no puede quedar base negativa por acreditar.
  const r = await pedir({ precio: 11, tarifa: 0 }, { conserva: true });
  assert.deepEqual([r.payload.note.total, r.payload.note.iva, r.payload.note.taxBreakdown.base0, r.payload.note.ivaRate], [22, 0, 22, 0]);
  assert.match(sri.envios[0], /<codigoPorcentaje>0<\/codigoPorcentaje><tarifa>0\.00</);
  const l = (await s.ver(invoice)).lineas[0];
  assert.deepEqual([l.disponible, l.total, l.base, l.iva], [2, 1, 0.87, 0.13]);
  const resto = await s.acreditar(invoice, [{ index: 0, cantidad: 2, alInventario: true }]);
  assert.equal(resto.payload.note.total, 1, JSON.stringify(resto.payload));

  // Factura al 0 %: con 15 % solo cabe bajando el precio.
  const serv = await H.makeProduct(s.clinicId, { name: 'Consulta', category: 'servicio', unlimited: true, salePrice: 39, taxCategory: 'IVA_0', taxRate: 0 });
  const otra = await s.vender([{ product: String(serv._id), quantity: 1 }]);
  const con15 = (precio) => s.acreditar(otra.invoice, [{ index: 0, cantidad: 1, cambio: { precio, descuento: 0, tarifa: 15 } }]);
  assert.match((await con15(39)).payload.message, /44\.85/);
  const n15 = await con15(30);
  assert.deepEqual([n15.payload.note.subtotal, n15.payload.note.iva], [30, 4.5]);
  assert.match(sri.envios.at(-1), /<codigoPorcentaje>4<\/codigoPorcentaje><tarifa>15\.00</);
  assert.ok((await H.assertLedgerBalanced(s.clinicId)).balanced);
});

test('una línea puede pasar de lo que se cobró por ella; la nota no pasa de la factura', async () => {
  const s = await preparar();
  // El caso del usuario: 5 sesiones a $65 con 20 % de descuento ($52 cada una) y se acredita una a $65.
  const serv = await H.makeProduct(s.clinicId, { name: 'Plasma', category: 'servicio', unlimited: true, salePrice: 65, taxCategory: 'IVA_0', taxRate: 0 });
  const { sale, invoice } = await s.vender([{ product: String(serv._id), quantity: 5, prepaid: true, discount: 65 }], { discountReason: 'Paquete' });
  const antes = (await s.ver(invoice)).lineas[0];
  assert.deepEqual([antes.precio, antes.descuento, antes.total], [65, 20, 260]);
  const descuentoVenta = await s.cuenta('4.1.03');
  const una = (precio) => s.acreditar(invoice, [{ index: 0, cantidad: 1, cambio: { precio, descuento: 0, tarifa: 0 } }]);
  const r = await una(65);
  assert.equal(r.statusCode, 201, JSON.stringify(r.payload));
  assert.equal(r.payload.note.total, 65);
  assert.match(sri.envios[0], /<precioUnitario>65\.000000<\/precioUnitario><descuento>0\.00<\/descuento><precioTotalSinImpuesto>65\.00</);
  assert.equal((await M('PrepaidService').findOne({ sale: sale._id })).quantity, 4);
  assert.equal(await saldo.saldoDisponible(s.clinicId, s.patient._id), 65);
  // Baja el ingreso de una sesión a precio completo; su descuento no se deshace otra vez.
  assert.equal((await M('JournalEntry').findById(r.payload.note.journalEntry).lean()).totalDebit, 65);
  assert.equal(await s.cuenta('4.1.03'), descuentoVenta);

  // Las otras cuatro valen lo que queda de la factura, y de ahí la nota no pasa.
  const l = (await s.ver(invoice)).lineas[0];
  assert.deepEqual([l.disponible, l.precio, l.total], [4, 65, 195]);
  assert.match((await una(195.02)).payload.message, /supera lo que queda por acreditar de la factura \(\$195\.00\)/);
  const resto = await s.acreditar(invoice, [{ index: 0, cantidad: 4 }]);
  assert.equal(resto.payload.note.total, 195, JSON.stringify(resto.payload));
  assert.equal(await s.cuenta('4.1.03'), 0, 'acreditada toda la factura, no queda descuento');
  assert.equal(await s.cuenta('4.1.01'), 0, 'ni ingreso');
  assert.ok((await H.assertLedgerBalanced(s.clinicId)).balanced);

  // Con dos líneas, una puede tomar más de su parte si el total cabe en la factura.
  const otro = await H.makeProduct(s.clinicId, { name: 'Ozono', category: 'servicio', unlimited: true, salePrice: 65, taxCategory: 'IVA_0', taxRate: 0 });
  const otra = await s.vender([{ product: String(serv._id), quantity: 1 }, { product: String(otro._id), quantity: 1 }]);
  const linea = (index, precio) => ({ index, cantidad: 1, cambio: { precio, descuento: 0, tarifa: 0 } });
  assert.equal((await s.acreditar(otra.invoice, [linea(0, 100)])).payload.note.total, 100);
  assert.equal((await s.ver(otra.invoice)).disponible, 30);
  assert.match((await s.acreditar(otra.invoice, [{ index: 1, cantidad: 1 }])).payload.message, /supera lo que queda/);
  assert.equal((await s.acreditar(otra.invoice, [linea(1, 30)])).payload.note.total, 30);
});

test('SRI caído: queda en cola y la cola la envía con el MISMO número', async () => {
  const s = await preparar();
  const serv = await H.makeProduct(s.clinicId, { name: 'Consulta', category: 'servicio', unlimited: true, salePrice: 29, taxCategory: 'IVA_0', taxRate: 0 });
  const { invoice } = await s.vender([{ product: String(serv._id), quantity: 1 }]);
  sri.caido = true;
  const r = await s.acreditar(invoice, [{ index: 0, cantidad: 1 }]);
  assert.equal(r.payload.note.estado, 'EN_COLA');
  assert.equal((await s.anular(r.payload.note._id)).statusCode, 409);
  sri.caido = false;
  await runInvoiceRetryQueue({ clinicId: s.clinicId, force: true, client: deps.client });
  const note = await M('CreditDebitNote').findById(r.payload.note._id);
  assert.deepEqual([note.estado, note.serie], ['AUTORIZADO', '001-002-000000007']);
});

test('rechazada por número repetido: al reintentar toma el siguiente; rechazada también se puede anular', async () => {
  const s = await preparar();
  const serv = await H.makeProduct(s.clinicId, { name: 'Consulta', category: 'servicio', unlimited: true, salePrice: 29, taxCategory: 'IVA_0', taxRate: 0 });
  const { invoice } = await s.vender([{ product: String(serv._id), quantity: 2 }]);
  sri.recepcion = { estado: 'DEVUELTA', comprobantes: { comprobante: { mensajes: { mensaje: { identificador: '45', mensaje: 'ERROR SECUENCIAL REGISTRADO' } } } } };
  const a = await s.acreditar(invoice, [{ index: 0, cantidad: 1 }]);
  assert.equal(a.payload.note.estado, 'DEVUELTA');
  assert.match(a.payload.message, /SECUENCIAL REGISTRADO/);
  const b = await s.acreditar(invoice, [{ index: 0, cantidad: 1 }]);
  sri.recepcion = null;
  const r = await s.emitir(a.payload.note._id);
  assert.deepEqual([r.payload.note.estado, r.payload.note.serie], ['AUTORIZADO', '001-002-000000009']);
  assert.equal((await s.anular(b.payload.note._id)).statusCode, 200);
  assert.equal(await saldo.saldoDisponible(s.clinicId, s.patient._id), 29);
});

test('sesiones prepagadas: se quitan las que no usó y vuelven si se anula la nota', async () => {
  const s = await preparar();
  const serv = await H.makeProduct(s.clinicId, { name: 'Suero', category: 'servicio', unlimited: true, salePrice: 50, taxCategory: 'IVA_0', taxRate: 0 });
  const { sale, invoice } = await s.vender([{ product: String(serv._id), quantity: 5, prepaid: true }]);
  assert.deepEqual((await s.ver(invoice)).lineas[0].sesiones, { libres: 5, total: 5 });
  const r = await s.acreditar(invoice, [{ index: 0, cantidad: 3 }]);
  assert.equal(r.statusCode, 201, JSON.stringify(r.payload));
  assert.equal((await M('PrepaidService').findOne({ sale: sale._id })).quantity, 2);
  await s.anular(r.payload.note._id, { anuladaEnSri: true, motivo: 'Se hizo por error' });
  assert.equal((await M('PrepaidService').findOne({ sale: sale._id })).quantity, 5);
});

test('lo que dejó en la clínica: se le quita del saldo sin mover inventario', async () => {
  const s = await preparar();
  const p = await conStock(s, 10, 4);
  const { sale, invoice } = await s.vender([{ product: String(p._id), quantity: 3, delivery: 'en_clinica' }], { warehouse: String(s.warehouse._id) });
  assert.equal(await stock(p), 10);
  assert.deepEqual((await s.ver(invoice)).lineas[0].guardado, { quedan: 3 });
  const r = await s.acreditar(invoice, [{ index: 0, cantidad: 2 }]);
  assert.equal(r.statusCode, 201, JSON.stringify(r.payload));
  assert.equal((await M('PatientItem').findOne({ sale: sale._id })).remaining, 1);
  assert.equal(await stock(p), 10);
  await s.anular(r.payload.note._id, { anuladaEnSri: true, motivo: 'Se hizo por error' });
  const h = await M('PatientItem').findOne({ sale: sale._id });
  assert.deepEqual([h.remaining, h.uses.length], [3, 0]);
});

test('doble clic: dos notas a la vez no acreditan dos veces la misma factura', async () => {
  const s = await preparar();
  const serv = await H.makeProduct(s.clinicId, { name: 'Consulta', category: 'servicio', unlimited: true, salePrice: 29, taxCategory: 'IVA_0', taxRate: 0 });
  const { invoice } = await s.vender([{ product: String(serv._id), quantity: 1 }]);
  const rs = await Promise.all([1, 2].map(() => s.acreditar(invoice, [{ index: 0, cantidad: 1 }])));
  assert.deepEqual(rs.map((r) => r.statusCode).sort(), [201, 400]);
  assert.equal(await saldo.saldoDisponible(s.clinicId, s.patient._id), 29);
});

test('saldo a favor ya gastado: la nota no se puede anular', async () => {
  const s = await preparar();
  const serv = await H.makeProduct(s.clinicId, { name: 'Consulta', category: 'servicio', unlimited: true, salePrice: 29, taxCategory: 'IVA_0', taxRate: 0 });
  const { invoice } = await s.vender([{ product: String(serv._id), quantity: 1 }]);
  const r = await s.acreditar(invoice, [{ index: 0, cantidad: 1 }]);
  await s.vender([{ product: String(serv._id), quantity: 1 }], { paymentMethod: undefined, payments: [{ method: 'anticipo', creditNote: r.payload.note._id, amount: 29 }] });
  const no = await s.anular(r.payload.note._id, { anuladaEnSri: true, motivo: 'Se hizo por error' });
  assert.equal(no.payload.code, 'SALDO_A_FAVOR_USADO');
  assert.equal((await M('CreditDebitNote').findById(r.payload.note._id)).estado, 'AUTORIZADO');
});

/** Venta de $100 que se acredita entera (nota de $100) y otra pagada con $50 de más. */
async function conNotaYSaldo(s) {
  const serv = await H.makeProduct(s.clinicId, { name: 'Consulta', category: 'servicio', unlimited: true, salePrice: 100, taxCategory: 'IVA_0', taxRate: 0 });
  const { invoice } = await s.vender([{ product: String(serv._id), quantity: 1 }]);
  const note = (await s.acreditar(invoice, [{ index: 0, cantidad: 1 }])).payload.note;
  const item = [{ product: String(serv._id), quantity: 1 }];
  const excedente = await s.vender(item, { paymentMethod: undefined, payments: [{ method: 'efectivo', amount: 150 }] });
  const cobrar = (payments, extra = {}) => H.runController(sales.createSale, H.mockReq(s.clinicId, s.userId, {
    patient: s.patient._id, clientName: 'Ana Paz', clientCedula: '0912345678', items: item, payments, recommendedByNoAplica: true, ...extra,
  }));
  const aFavor = async () => {
    const d = (await H.runController(patients.getSaldoAFavor, s.req({}, { id: String(s.patient._id) }, {}))).payload;
    return { saldo: d.saldo, notas: d.notasCredito.map((n) => [n.numero, n.disponible]) };
  };
  return { note, excedente, cobrar, aFavor };
}

test('al cobrar, la nota de crédito va aparte del saldo a favor y se usa por partes', async () => {
  const s = await preparar();
  const { note, excedente, cobrar, aFavor } = await conNotaYSaldo(s);
  assert.deepEqual(await aFavor(), { saldo: 50, notas: [[note.serie, 100]] });

  // El saldo a favor no toca la nota, ni al revés.
  const demas = await cobrar([{ method: 'anticipo', amount: 60 }, { method: 'efectivo', amount: 40 }]);
  assert.equal(demas.statusCode, 400);
  assert.match(demas.payload.message, /\$50\.00 de saldo a favor.*\$100\.00 en notas de crédito/);

  const v = await cobrar([{ method: 'anticipo', creditNote: note._id, amount: 30 }, { method: 'anticipo', amount: 20 }, { method: 'efectivo', amount: 50 }]);
  assert.equal(v.statusCode, 201, JSON.stringify(v.payload));
  assert.deepEqual(await aFavor(), { saldo: 30, notas: [[note.serie, 70]] });
  const venta = await M('Sale').findById(v.payload._id);
  assert.deepEqual(venta.payments.map((p) => [p.method, p.creditNote ? p.reference : '', p.amount]), [['anticipo', note.serie, 30], ['anticipo', '', 20], ['efectivo', '', 50]]);
  assert.equal(await s.cuenta('2.1.01.03'), -100);
  assert.ok((await H.assertLedgerBalanced(s.clinicId)).balanced);

  const muchos = await cobrar([{ method: 'anticipo', creditNote: note._id, amount: 80 }, { method: 'efectivo', amount: 20 }]);
  assert.match(muchos.payload.message, /tiene \$70\.00 disponibles/);
  assert.equal((await cobrar([{ method: 'anticipo', creditNote: 'inventada', amount: 100 }])).statusCode, 400);
  // La nota de un paciente no paga la venta de otro.
  const otro = await M('Patient').create({ clinic: s.clinicId, firstName: 'Luis', lastName: 'Rey', cedula: '0912345679' });
  assert.equal((await cobrar([{ method: 'anticipo', creditNote: note._id, amount: 10 }, { method: 'efectivo', amount: 90 }], { patient: otro._id })).statusCode, 400);

  // Usada en parte: no se anula, aunque el paciente tenga otro saldo. Al anular la venta vuelve a SU nota.
  assert.equal((await s.anular(note._id, { anuladaEnSri: true, motivo: 'Se hizo por error' })).payload.code, 'SALDO_A_FAVOR_USADO');
  // Lo pagado de más ya se usó en parte: tampoco lo cubre la nota.
  const cancelar = (id) => H.runController(sales.cancelSale, H.mockReq(s.clinicId, s.userId, {}, { role: 'admin', params: { id: String(id) } }));
  assert.equal((await cancelar(excedente.sale._id)).statusCode, 400);
  const a = await cancelar(v.payload._id);
  assert.equal(a.statusCode, 200, JSON.stringify(a.payload));
  assert.deepEqual(await aFavor(), { saldo: 50, notas: [[note.serie, 100]] });
  const ok = await s.anular(note._id, { anuladaEnSri: true, motivo: 'Se hizo por error' });
  assert.equal(ok.statusCode, 200, JSON.stringify(ok.payload));
  assert.deepEqual(await aFavor(), { saldo: 50, notas: [] });
  assert.equal(await s.cuenta('2.1.01.03'), -50);
});

test('la nota usada como saldo a favor ANTES de separarlos se descuenta de la nota', () => {
  const id = (i) => String(i).padStart(24, '0');
  const mov = (i, type, amount, extra = {}) => ({ _id: id(i), type, amount, ...extra });
  const ver = (movs) => { const d = saldo.desglosar(movs); return [d.libre, [...d.notas.values()], d.total]; };
  const nota = { creditNote: id(900) };
  // El caso real: nota de 158,10 y 21 usados sin decir de dónde.
  const base = [mov(1, 'ANTICIPO', 158.1, nota), mov(2, 'APLICACION', -21)];
  assert.deepEqual(ver(base), [0, [137.1], 137.1]);
  // Lo que pague de más después no tapa ese uso, y anularlo lo devuelve a la nota.
  assert.deepEqual(ver([...base, mov(3, 'ANTICIPO', 10)]), [10, [137.1], 147.1]);
  assert.deepEqual(ver([...base, mov(3, 'REVERSO', 21, { reverses: id(2) })]), [0, [158.1], 158.1]);
  // Con saldo libre primero se gasta ese.
  assert.deepEqual(ver([mov(1, 'ANTICIPO', 100, nota), mov(2, 'ANTICIPO', 15), mov(3, 'APLICACION', -20)]), [0, [95], 95]);
});

test('nota recibida de un proveedor: baja lo que se le debe y al anularla vuelve', async () => {
  const s = await preparar();
  const supplier = await H.makeSupplier(s.clinicId);
  const gasto = await M('ChartOfAccount').findOne({ clinic: s.clinicId, type: 'GASTO', allowsMovement: true });
  const compra = await H.runController(purchases.create, s.req({
    supplier: supplier._id, fechaEmision: H.docDate(), serie: '001-001-000000992', paymentMethod: 'CREDITO',
    items: [{ description: 'Gasto', lineType: 'GASTO', account: gasto._id, quantity: 1, unitPrice: 100, ivaRate: 0, subtotal: 100 }],
  }));
  assert.equal(compra.statusCode, 201, JSON.stringify(compra.payload));
  const body = { kind: 'NC', direction: 'RECIBIDA', refModel: 'PurchaseInvoice', refDoc: compra.payload._id, motivo: 'Descuento', subtotal: 40, iva: 0, total: 40, ivaRate: 0, estab: '001', ptoEmi: '001', secuencial: '000000055', fechaEmision: '2026-12-16' };
  const r = await H.runController(c.create, s.req(body));
  assert.equal(r.statusCode, 201, JSON.stringify(r.payload));
  assert.equal(r.payload.fechaEmision.toISOString(), '2026-12-16T17:00:00.000Z');
  const deuda = async () => (await M('Payable').findOne({ sourceRef: compra.payload._id })).balance;
  assert.equal(await deuda(), 60);
  assert.equal((await H.runController(c.create, s.req(body))).statusCode, 409, 'la misma nota no entra dos veces');
  assert.equal((await H.runController(c.create, s.req({ ...body, secuencial: '000000056', subtotal: 70, total: 70 }))).statusCode, 400);

  // Filtros del listado: fecha (días de Ecuador), cliente o proveedor y número de la nota.
  const serv = await H.makeProduct(s.clinicId, { name: 'Consulta', category: 'servicio', unlimited: true, salePrice: 29, taxCategory: 'IVA_0', taxRate: 0 });
  const { invoice } = await s.vender([{ product: String(serv._id), quantity: 1 }]);
  const nc = (await s.acreditar(invoice, [{ index: 0, cantidad: 1 }])).payload.note;
  await M('Supplier').updateOne({ _id: supplier._id }, { razonSocial: 'ROCA PEÑAFIEL PHARMA' });
  const listar = async (query) => (await H.runController(c.list, s.req({}, {}, query))).payload.items.map((x) => x.serie).sort();
  const deProveedor = ['001-001-000000055'];
  const aCliente = [nc.serie];
  assert.deepEqual(await listar({}), [...deProveedor, ...aCliente].sort());
  assert.deepEqual(await listar({ contraparte: 'pharma penafiel' }), deProveedor);
  assert.deepEqual(await listar({ contraparte: 'paz ana' }), aCliente);
  assert.deepEqual(await listar({ contraparte: '0912345678' }), aCliente);
  assert.deepEqual(await listar({ contraparte: 'paz ana', direction: 'RECIBIDA' }), []);
  for (const numero of ['55', '001-001-55', '001001000000055']) assert.deepEqual(await listar({ numero }), deProveedor, numero);
  assert.deepEqual(await listar({ numero: '001-002-55' }), []);
  assert.deepEqual(await listar({ numero: 'abc' }), []);
  await M('CreditDebitNote').updateOne({ _id: nc._id }, { fechaEmision: new Date('2026-12-19T03:00:00Z') }); // 18-12, 22:00 en Ecuador
  assert.deepEqual(await listar({ startDate: '2026-12-18', endDate: '2026-12-18' }), aCliente);
  assert.deepEqual(await listar({ startDate: '2026-12-16', endDate: '2026-12-16' }), deProveedor);
  // Al elegir la compra también se busca por proveedor, aunque sea de la sucursal activa.
  const comprasDe = async (q, extra) => (await H.runController(purchases.list, { ...s.req({}, {}, { q }), ...extra })).payload.total;
  assert.equal(await comprasDe('penafiel roca'), 1);
  const otra = new mongoose.Types.ObjectId();
  assert.equal(await comprasDe('penafiel roca', { clinicId: String(otra), userClinicId: String(s.clinicId) }), 1);

  assert.equal((await s.anular(r.payload._id)).statusCode, 200);
  assert.equal(await deuda(), 100);
});
