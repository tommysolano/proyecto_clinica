const test = require('node:test');
const assert = require('node:assert/strict');
const { startDb, stopDb, resetDb, mockReq, runController, mongoose } = require('./_integrationHelpers');
const PurchaseInvoice = require('../models/PurchaseInvoice');
const Supplier = require('../models/Supplier');
const controller = require('../controllers/purchaseInvoiceController');

test.before(startDb);
test.after(stopDb);
test.beforeEach(resetDb);

async function fixture() {
  const clinicId = new mongoose.Types.ObjectId();
  const otherClinic = new mongoose.Types.ObjectId();
  const center = new mongoose.Types.ObjectId();
  const otherCenter = new mongoose.Types.ObjectId();
  const supplier = await Supplier.create({ clinic: clinicId, ruc: '0993404676001', razonSocial: 'ROCAB PHARMA' });
  const otherSupplier = await Supplier.create({ clinic: clinicId, ruc: '0999999999001', razonSocial: 'Otro proveedor' });
  const make = (changes) => PurchaseInvoice.create({
    clinic: clinicId, supplier: supplier._id, fechaEmision: new Date('2026-01-15T17:00:00Z'),
    total: 10.10, status: 'REGISTRADA', balance: 10.10,
    items: [{ description: 'Insumos', subtotal: 10.10, costCenter: center }], ...changes,
  });
  await make({ serie: '001-001-000000001' });
  await make({ total: 20.20, status: 'PAGADA', balance: 0, serie: '001-001-000000002' });
  await make({ total: 900, status: 'ANULADA' });
  await make({ total: 100, supplier: otherSupplier._id });
  await make({ total: 200, fechaEmision: new Date('2026-02-15T17:00:00Z') });
  await make({ total: 300, clinic: otherClinic });
  await make({ total: 40, items: [{ description: 'Otro centro', subtotal: 40, costCenter: otherCenter }] });
  const query = { supplier: String(supplier._id), startDate: '2026-01-01', endDate: '2026-01-31', limit: '1' };
  const list = async (changes = {}, scope = {}) => {
    const req = { ...mockReq(String(clinicId), null, {}, { query: { ...query, ...changes } }), ...scope };
    return (await runController(controller.list, req)).payload;
  };
  return { list, clinicId, otherClinic, center };
}

test('totaliza el proveedor y período completos, independiente de la página y excluyendo anuladas', async () => {
  const { list } = await fixture();
  for (const page of ['1', '2']) {
    const result = await list({ page });
    assert.equal(result.items.length, 1);
    assert.equal(result.total, 4);
    assert.deepEqual(result.resumen, { totalComprado: 70.30, documentos: 3 });
  }
  assert.deepEqual((await list({ status: 'PAGADA' })).resumen, { totalComprado: 20.20, documentos: 1 });
  assert.deepEqual((await list({ status: 'ANULADA' })).resumen, { totalComprado: 0, documentos: 0 });
  assert.deepEqual((await list({ startDate: '2026-03-01', endDate: '2026-03-31' })).resumen, { totalComprado: 0, documentos: 0 });
});

test('respeta centro de costo y alcance de toda la empresa con ids recibidos como texto', async () => {
  const { list, clinicId, otherClinic, center } = await fixture();
  assert.deepEqual((await list({}, { costCenterScope: String(center) })).resumen, { totalComprado: 30.30, documentos: 2 });
  assert.deepEqual((await list({}, { companyClinicIds: [String(clinicId), String(otherClinic)] })).resumen,
    { totalComprado: 370.30, documentos: 4 });
});

test('respeta búsqueda, número y estado de pago en el total', async () => {
  const { list } = await fixture();
  assert.deepEqual((await list({ q: 'ROCAB', numero: '2' })).resumen, { totalComprado: 20.20, documentos: 1 });
  assert.deepEqual((await list({ pago: 'POR_PAGAR' })).resumen, { totalComprado: 50.10, documentos: 2 });
  assert.deepEqual((await list({ q: 'sin coincidencias' })).resumen, { totalComprado: 0, documentos: 0 });
});
