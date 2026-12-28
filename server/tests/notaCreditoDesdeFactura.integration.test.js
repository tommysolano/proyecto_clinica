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

/** Ampolla con precio normal y con descuento, vendida al normal. */
async function conDosPrecios(s, quantity = 2) {
  const p = await conStock(s, 10, 4);
  await M('Product').updateOne({ _id: p._id }, { $set: { salePrices: [
    { name: 'Normal', price: 11.5, active: true }, { name: 'Con descuento', price: 9.2, active: false }, { name: 'Corporativo', price: 20, active: false },
  ] } });
  const v = await s.vender([{ product: String(p._id), quantity, priceName: 'Normal' }], { warehouse: String(s.warehouse._id) });
  return { p, ...v };
}

test('corregir precio: acredita la diferencia, no da nada de baja y la devolución posterior no pasa de lo cobrado', async () => {
  const s = await preparar();
  const { p, sale, invoice } = await conDosPrecios(s);
  const v = await s.ver(invoice);
  assert.deepEqual(v.lineas[0].precios.map((x) => [x.nombre, x.precio]), [['Facturado', 11.5], ['Normal', 11.5], ['Con descuento', 9.2], ['Corporativo', 20]]);
  const pedir = (extra) => H.runController(c.crearDesdeFactura, s.req({
    tipo: 'PRECIO', motivo: 'Correspondía el precio con descuento', lineas: [{ index: 0, cantidad: 2, alInventario: true, ...extra }],
  }, { invoiceId: String(invoice._id) }));

  assert.equal((await pedir({})).statusCode, 400, 'sin precio nuevo la nota queda en $0');
  assert.match((await pedir({ precio: { nombre: 'Corporativo', precio: 20 } })).payload.message, /mayor que lo cobrado/);
  assert.match((await pedir({ precio: { nombre: 'Inventado', precio: 1 } })).payload.message, /ya no está en la lista/);
  assert.equal((await pedir({ precio: { nombre: 'Facturado', precio: 11.5, descuento: 101 } })).statusCode, 400);

  const costo = await s.cuenta('5.1.01');
  const r = await pedir({ precio: { nombre: 'Con descuento', precio: 9.2 } });
  assert.equal(r.statusCode, 201, JSON.stringify(r.payload));
  assert.deepEqual([r.payload.note.tipo, r.payload.note.subtotal, r.payload.note.iva, r.payload.note.total], ['PRECIO', 4, 0.6, 4.6]);
  assert.match(sri.envios[0], /Corrección de precio/);
  assert.match(sri.envios[0], /<precioUnitario>2\.000000<\/precioUnitario>/);
  assert.equal(await stock(p), 8, 'el paciente conserva lo que compró');
  assert.equal(await s.cuenta('5.1.01'), costo);
  assert.equal(await saldo.saldoDisponible(s.clinicId, s.patient._id), 4.6);

  // Después devuelve las dos, de una en una: vale lo que terminó pagando.
  const w = await s.ver(invoice);
  assert.deepEqual([w.lineas[0].disponible, w.lineas[0].total, w.lineas[0].precios[0].precio], [2, 18.4, 9.2]);
  const d1 = await s.acreditar(invoice, [{ index: 0, cantidad: 1, alInventario: true }]);
  const d2 = await s.acreditar(invoice, [{ index: 0, cantidad: 1, alInventario: true }]);
  assert.deepEqual([d1.payload.note.total, d2.payload.note.total], [9.2, 9.2]);
  assert.equal(await stock(p), 10);
  assert.equal(+(r.payload.note.total + 18.4).toFixed(2), sale.total);
  assert.equal(await s.cuenta('4.1.02'), 0);
  assert.ok((await H.assertLedgerBalanced(s.clinicId)).balanced);
});

test('devolución a un precio menor: el resto queda cobrado y no se suma a la otra unidad', async () => {
  const s = await preparar();
  const { p, invoice } = await conDosPrecios(s);
  const uno = (precio) => s.acreditar(invoice, [{ index: 0, cantidad: 1, alInventario: true, precio }]);
  const r = await uno({ nombre: 'Con descuento', precio: 9.2, descuento: 0 });
  assert.equal(r.statusCode, 201, JSON.stringify(r.payload));
  assert.equal(r.payload.note.total, 9.2);
  assert.equal(await stock(p), 9);
  const v = await s.ver(invoice);
  assert.deepEqual([v.lineas[0].disponible, v.lineas[0].total], [1, 11.5]);
  // Con un porcentaje sobre el precio facturado.
  const r2 = await uno({ nombre: 'Facturado', precio: 11.5, descuento: 50 });
  assert.equal(r2.payload.note.total, 5.75);
  assert.equal((await s.ver(invoice)).bloqueo, 'Ya se devolvió todo lo de esta factura.');
  await s.anular(r.payload.note._id, { anuladaEnSri: true, motivo: 'Se hizo por error' });
  assert.equal((await s.ver(invoice)).lineas[0].total, 11.5);
  assert.equal(await stock(p), 9);
  assert.ok((await H.assertLedgerBalanced(s.clinicId)).balanced);
});

test('corregir el precio de un servicio prepagado que se debe: baja la deuda y no quita sesiones', async () => {
  const s = await preparar();
  const serv = await H.makeProduct(s.clinicId, { name: 'Suero', category: 'servicio', unlimited: true, salePrice: 50, taxCategory: 'IVA_0', taxRate: 0 });
  const { sale, invoice } = await s.vender([{ product: String(serv._id), quantity: 5, prepaid: true }], { paymentMethod: 'credito', creditDays: 30 });
  const r = await H.runController(c.crearDesdeFactura, s.req({
    tipo: 'PRECIO', motivo: 'Tenía 10 % de descuento', lineas: [{ index: 0, cantidad: 5, precio: { nombre: 'Facturado', precio: 50, descuento: 10 } }],
  }, { invoiceId: String(invoice._id) }));
  assert.equal(r.statusCode, 201, JSON.stringify(r.payload));
  assert.deepEqual([r.payload.note.total, r.payload.note.creditedToPatient], [25, 0]);
  assert.equal((await M('Sale').findById(sale._id)).balance, 225);
  assert.equal((await M('PrepaidService').findOne({ sale: sale._id })).quantity, 5);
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
  await s.vender([{ product: String(serv._id), quantity: 1 }], { paymentMethod: undefined, payments: [{ method: 'anticipo', amount: 29 }] });
  const no = await s.anular(r.payload.note._id, { anuladaEnSri: true, motivo: 'Se hizo por error' });
  assert.equal(no.payload.code, 'SALDO_A_FAVOR_USADO');
  assert.equal((await M('CreditDebitNote').findById(r.payload.note._id)).estado, 'AUTORIZADO');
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
