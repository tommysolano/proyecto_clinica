/**
 * FICHA DEL PROVEEDOR (nov-2026): el RUC en Personas abre todo lo que hay del proveedor.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const H = require('./_integrationHelpers');

const Supplier = require('../models/Supplier');
const PurchaseInvoice = require('../models/PurchaseInvoice');
const Payable = require('../models/Payable');
const Payment = require('../models/Payment');
const suppliers = require('../controllers/supplierController');

test.before(async () => { await H.startDb(); });
test.after(async () => { await H.stopDb(); });
test.beforeEach(async () => { await H.resetDb(); });

test('la ficha junta datos, compras, saldo por pagar y pagos del proveedor', async () => {
  const { clinicId, userId } = await H.seedClinic();
  const s = await Supplier.create({
    clinic: clinicId, ruc: '0951048271001', razonSocial: 'TOMMY SOLANO', roles: ['PROVEEDOR', 'CLIENTE'],
    email: 'tommy@example.com', phone: '0988', creditDays: 30, rimpe: 'EMPRENDEDOR',
  });
  const otro = await Supplier.create({ clinic: clinicId, ruc: '0999999999001', razonSocial: 'OTRO' });
  const hace = (d) => new Date(Date.now() - d * 86400000);
  const c1 = await PurchaseInvoice.create({ clinic: clinicId, supplier: s._id, serie: '001-001-000000010', fechaEmision: hace(40), total: 100, balance: 60 });
  await PurchaseInvoice.create({ clinic: clinicId, supplier: s._id, serie: '001-001-000000011', fechaEmision: hace(5), total: 50, balance: 0, status: 'ANULADA' });
  await PurchaseInvoice.create({ clinic: clinicId, supplier: otro._id, serie: '001-001-000000099', fechaEmision: hace(5), total: 999 });
  await Payable.create({
    clinic: clinicId, party: { model: 'Supplier', ref: s._id, name: 'TOMMY SOLANO' }, sourceModel: 'PurchaseInvoice', sourceRef: c1._id,
    docType: 'COMPRA', number: '001-001-000000010', issueDate: hace(40), dueDate: hace(10), total: 100, applied: 40,
  });
  await Payment.create({
    clinic: clinicId, type: 'PAGO', number: 'P-1', date: hace(20), partyModel: 'Supplier', partyRef: s._id, method: 'TRANSFERENCIA', total: 40,
    applications: [{ docModel: 'PurchaseInvoice', docRef: c1._id, docNumber: '001-001-000000010', amount: 40 }],
  });

  const r = await H.runController(suppliers.ficha, H.mockReq(clinicId, userId, {}, { params: { id: String(s._id) } }));
  assert.equal(r.statusCode, 200, JSON.stringify(r.payload));
  const f = r.payload;
  assert.equal(f.supplier.rimpe, 'EMPRENDEDOR');
  assert.equal(f.compras.length, 2, 'solo las suyas (incluida la anulada, para verla)');
  assert.equal(f.resumen.compras, 1, 'el resumen no cuenta la anulada');
  assert.equal(f.resumen.totalComprado, 100);
  assert.equal(f.resumen.porPagar, 60);
  assert.equal(f.resumen.vencido, 60);
  assert.equal(f.resumen.totalPagado, 40);
  assert.equal(f.pagos.length, 1);

  const no = await H.runController(suppliers.ficha, H.mockReq(clinicId, userId, {}, { params: { id: String(userId) } }));
  assert.equal(no.statusCode, 404);
});
