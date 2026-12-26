/**
 * LA INFORMACIÓN DEL PACIENTE ES DE TODAS LAS EMPRESAS (dic-2026).
 *
 * Su historia clínica ya era una sola; ahora también su facturación se ve desde
 * cualquier empresa: ventas, saldo a favor y sesiones prepagadas. Lo que es de otra
 * empresa lleva su nombre, porque solo allí se cobra o se usa: el saldo que se
 * puede usar al cobrar sigue siendo el de la empresa activa (otro RUC, otra
 * contabilidad).
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const H = require('./_integrationHelpers');

const Clinic = require('../models/Clinic');
const Company = require('../models/Company');
const Patient = require('../models/Patient');
const PatientCredit = require('../models/PatientCredit');
const patients = require('../controllers/patientController');
const invoices = require('../controllers/invoiceController');
const companies = require('../utils/companies');

test.before(async () => { await H.startDb(); });
test.after(async () => { await H.stopDb(); });
test.beforeEach(async () => { await H.resetDb(); companies.invalidateCompanyCache(); });

const ok = (r) => { assert.ok(r.statusCode < 400, JSON.stringify(r.payload)); return r.payload; };

async function seed() {
  const { clinicId: central, userId } = await H.seedClinic();
  const shiluv = await Company.create({ name: 'Shiluv', isDefault: true });
  const dermazenCo = await Company.create({ name: 'Dermazen' });
  await Clinic.create({ _id: central, name: 'Central', company: shiluv._id });
  const dermazen = (await Clinic.create({ name: 'Dermazen', company: dermazenCo._id }))._id;
  await companies.refreshCompanyCache();
  const patient = await Patient.create({ clinic: central, firstName: 'MARIA', lastName: 'DIAZ' });
  const otro = await Patient.create({ clinic: central, firstName: 'JUAN', lastName: 'PEREZ' });

  const sales = mongoose.connection.collection('sales');
  const venta = async (clinic, numero, total, paciente = patient._id) => (await sales.insertOne({
    clinic, patient: paciente, saleNumber: numero, total, status: 'pagada', items: [], payments: [],
    createdAt: new Date(), updatedAt: new Date(),
  })).insertedId;
  const ventaCentral = await venta(central, 'V-001', 30);
  const ventaDermazen = await venta(dermazen, 'D-001', 50);
  const ventaAjena = await venta(dermazen, 'D-002', 80, otro._id);

  await PatientCredit.create([
    { clinic: central, patient: patient._id, type: 'ANTICIPO', amount: 10, description: 'Pagó de más' },
    { clinic: dermazen, patient: patient._id, type: 'ANTICIPO', amount: 25, description: 'Anticipo' },
  ]);
  return { central, dermazen, userId, patient, ventaCentral, ventaDermazen, ventaAjena };
}

const pedir = (handler, clinicId, userId, patientId, extra = {}) =>
  H.runController(handler, H.mockReq(clinicId, userId, {}, { role: 'admin', params: { id: String(patientId) }, ...extra }));

test('F1) las facturas del paciente salen de todas las empresas, cada una con la suya', async () => {
  const { central, userId, patient } = await seed();
  const ventas = ok(await pedir(patients.getPatientInvoices, central, userId, patient._id));
  const porNumero = Object.fromEntries(ventas.map((v) => [v.saleNumber, v]));
  assert.deepEqual(Object.keys(porNumero).sort(), ['D-001', 'V-001'], 'las dos suyas, no la de otro paciente');
  assert.equal(porNumero['V-001'].otraEmpresa, false);
  assert.equal(porNumero['V-001'].company, 'Shiluv');
  assert.equal(porNumero['D-001'].otraEmpresa, true);
  assert.equal(porNumero['D-001'].company, 'Dermazen');
  assert.equal(porNumero['D-001'].clinic, 'Dermazen');
});

test('F2) el saldo a favor se ve por empresa, pero al cobrar solo cuenta el de la activa', async () => {
  const { central, dermazen, userId, patient } = await seed();
  const todo = ok(await pedir(patients.getSaldoAFavor, central, userId, patient._id, { query: { todas: '1' } }));
  assert.equal(todo.saldo, 10, 'disponible en Shiluv');
  assert.deepEqual(todo.porEmpresa.map((e) => [e.company, e.saldo, e.actual]), [['Shiluv', 10, true], ['Dermazen', 25, false]]);
  assert.equal(todo.movimientos.length, 2);
  assert.ok(todo.movimientos.some((m) => m.company === 'Dermazen' && m.otraEmpresa));

  // Sin `todas` (el cobro): solo lo de la empresa activa, como antes.
  const cobro = ok(await pedir(patients.getSaldoAFavor, central, userId, patient._id, { query: {} }));
  assert.equal(cobro.saldo, 10);
  assert.equal(cobro.movimientos.length, 1);
  assert.equal(cobro.porEmpresa, undefined);

  const desdeDermazen = ok(await pedir(patients.getSaldoAFavor, dermazen, userId, patient._id, { query: { todas: '1' } }));
  assert.equal(desdeDermazen.saldo, 25);
  assert.equal(desdeDermazen.porEmpresa[0].company, 'Dermazen');
});

test('F3) el PDF de una factura de otra empresa se abre desde la ficha del paciente, y solo si es suya', async () => {
  const { central, dermazen, userId, patient, ventaDermazen, ventaAjena } = await seed();
  const facturas = mongoose.connection.collection('invoices');
  const factura = async (sale) => (await facturas.insertOne({
    clinic: dermazen, sale, estab: '001', ptoEmi: '001', secuencial: 1, estado: 'AUTORIZADO', createdAt: new Date(),
  })).insertedId;
  const suya = await factura(ventaDermazen);
  const ajena = await factura(ventaAjena);
  const pdf = (invoiceId, query) => H.runController(invoices.getRidePdf,
    H.mockReq(central, userId, {}, { role: 'admin', params: { id: String(invoiceId) }, query }));

  // Desde Shiluv, sin decir de qué paciente: no la alcanza (como antes).
  assert.equal((await pdf(suya, {})).statusCode, 404);
  // Desde la ficha de MARIA: la suya sí pasa el control (luego se arma el PDF)…
  assert.notEqual((await pdf(suya, { patient: String(patient._id) })).statusCode, 404);
  // …pero no abre la de otro paciente por llevar su id en la consulta.
  assert.equal((await pdf(ajena, { patient: String(patient._id) })).statusCode, 404);
});
