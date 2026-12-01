/**
 * ROL DE PAGOS POR CORREO AL EMPLEADO (nov-2026).
 * Al cerrar el rol, cada empleado lo recibe en PDF por el correo de facturación, en el correo
 * con el que se registró (el de su usuario; si no tiene, el de su ficha).
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const H = require('./_integrationHelpers');

const payroll = require('../controllers/payrollController');
const ChartOfAccount = require('../models/ChartOfAccount');
const PayrollDepartment = require('../models/PayrollDepartment');
const PayrollIncomeTaxTable = require('../models/PayrollIncomeTaxTable');
const Employee = require('../models/Employee');
const User = require('../models/User');
const PayslipEmail = require('../models/PayslipEmail');
const { DEFAULT_IR_RANGES_2024 } = require('../utils/payrollTax');
const svc = require('../services/payslipEmail');
const { lineasDelRol } = require('../utils/rolPagoPdf');

test.before(async () => { await H.startDb(); });
test.after(async () => { await H.stopDb(); });
test.beforeEach(async () => { await H.resetDb(); });

const run = (h, req) => H.runController(h, req);
const ok = (r) => { if (r.statusCode >= 400) throw new Error(`${r.statusCode}: ${JSON.stringify(r.payload)}`); return r.payload; };
const acc = (clinicId, code) => ChartOfAccount.findOne({ clinic: clinicId, code });

async function makeEmployee(clinicId, overrides = {}) {
  const n = Math.random().toString(36).slice(2, 7);
  const dept = await PayrollDepartment.create({
    clinic: clinicId, name: `Admin ${n}`, type: 'ADMINISTRATIVO',
    accounts: {
      sueldos: (await acc(clinicId, '6.1.01'))._id,
      beneficios: (await acc(clinicId, '6.1.02'))._id,
      iessPatronal: (await acc(clinicId, '6.1.03'))._id,
    },
  });
  return Employee.create({
    clinic: clinicId, code: `EMP-${n}`, identificacion: `17${Math.floor(Math.random() * 1e8)}`,
    firstName: 'Juan', lastName: 'Pérez', hireDate: new Date('2024-01-01'), baseSalary: 900,
    departmentRef: dept._id, position: 'Enfermero',
    decimoTerceroAcumulado: 'MENSUALIZADO', decimoCuartoAcumulado: 'MENSUALIZADO', fondosReservaAcumulado: 'MENSUALIZADO',
    ...overrides,
  });
}

async function rolCerrado(clinicId, userId) {
  const ahora = new Date();
  const rol = ok(await run(payroll.generatePayroll, H.mockReq(clinicId, userId, { year: ahora.getFullYear(), month: ahora.getMonth() + 1 })));
  await PayrollIncomeTaxTable.create({ clinic: clinicId, year: ahora.getFullYear(), periodType: 'ANNUAL', active: true, ranges: DEFAULT_IR_RANGES_2024 });
  ok(await run(payroll.closePayroll, H.mockReq(clinicId, userId, {}, { params: { id: String(rol._id) } })));
  return rol;
}

/** Transporte de correo falso: guarda lo que se «envió». */
function transporteFalso() {
  const enviados = [];
  return { enviados, transport: { sendMail: async (m) => { enviados.push(m); return { accepted: [m.to] }; }, close() {} } };
}

test('al cerrar el rol se encola; llega al correo del USUARIO con el PDF adjunto', async () => {
  const { clinicId, userId } = await H.seedClinic();
  const usuario = await User.collection.insertOne({ name: 'Juan Pérez', email: 'juan.usuario@example.com', clinic: clinicId, role: 'enfermeria' });
  const conUsuario = await makeEmployee(clinicId, { email: 'juan.ficha@example.com', user: usuario.insertedId });
  const soloFicha = await makeEmployee(clinicId, { firstName: 'Ana', email: 'ana.ficha@example.com' });
  const sinCorreo = await makeEmployee(clinicId, { firstName: 'Luis' });

  const rol = await rolCerrado(clinicId, userId);
  assert.equal(await PayslipEmail.countDocuments({ payroll: rol._id, status: 'PENDIENTE' }), 3, 'cerrar encola a todos');

  const { enviados, transport } = transporteFalso();
  const config = { emailRemitente: 'facturacion@example.com', nombreComercial: 'Shiluv', smtpEnabled: true };
  await svc.processPayslipEmails({
    getConfig: async () => config,
    deliver: (envio, cfg) => svc.enviarRol(envio, cfg, { transport }),
  });

  const destinos = enviados.map((m) => m.to).sort();
  assert.deepEqual(destinos, ['ana.ficha@example.com', 'juan.usuario@example.com'], 'el del usuario manda sobre el de la ficha');
  const msg = enviados.find((m) => m.to === 'juan.usuario@example.com');
  assert.equal(msg.from.address, 'facturacion@example.com', 'sale por el correo de facturación');
  assert.match(msg.subject, /Rol de pagos/);
  assert.equal(msg.attachments[0].content.subarray(0, 4).toString(), '%PDF');

  const estados = Object.fromEntries((await PayslipEmail.find({ payroll: rol._id }).lean()).map((e) => [String(e.employee), e]));
  assert.equal(estados[String(conUsuario._id)].status, 'ENVIADO');
  assert.equal(estados[String(soloFicha._id)].status, 'ENVIADO');
  assert.equal(estados[String(sinCorreo._id)].status, 'ERROR', 'sin correo no se reintenta');
  assert.match(estados[String(sinCorreo._id)].error, /no tiene correo/i);

  // Le ponen correo y se REENVÍA solo a él.
  await Employee.updateOne({ _id: sinCorreo._id }, { $set: { email: 'luis@example.com' } });
  const r = ok(await run(payroll.sendPayslipEmails, H.mockReq(clinicId, userId, { employees: [String(sinCorreo._id)] }, { params: { id: String(rol._id) } })));
  assert.equal(r.encolados, 1);
  await svc.processPayslipEmails({ getConfig: async () => config, deliver: (envio, cfg) => svc.enviarRol(envio, cfg, { transport }) });
  assert.equal(enviados.at(-1).to, 'luis@example.com');
  assert.equal(enviados.length, 3);
});

test('reabrir cancela lo pendiente; el PDF cuadra con el neto del rol', async () => {
  const { clinicId, userId } = await H.seedClinic();
  await makeEmployee(clinicId, { email: 'juan@example.com' });
  const rol = await rolCerrado(clinicId, userId);
  ok(await run(payroll.reopenPayroll, H.mockReq(clinicId, userId, {}, { params: { id: String(rol._id) } })));
  assert.equal(await PayslipEmail.countDocuments({ payroll: rol._id, status: 'CANCELADO' }), 1);
  // Borrador: no se puede enviar.
  const r = await run(payroll.sendPayslipEmails, H.mockReq(clinicId, userId, {}, { params: { id: String(rol._id) } }));
  assert.equal(r.statusCode, 400);

  // Las líneas del PDF suman el total del ítem.
  const Payroll = require('../models/Payroll');
  const p = await Payroll.findById(rol._id).lean();
  const item = p.items[0];
  const l = lineasDelRol(item, p.periodType);
  const suma = (xs) => Math.round(xs.reduce((s, x) => s + x.monto, 0) * 100) / 100;
  assert.equal(suma(l.ingresos), item.totalIngresos);
  assert.equal(suma(l.egresos), item.totalEgresos);
  assert.equal(l.neto, item.netoPagar);

  // Descarga del PDF.
  const pdf = await run(payroll.payslipPdf, H.mockReq(clinicId, userId, {}, { params: { id: String(rol._id), employee: String(item.employee) } }));
  assert.equal(pdf.statusCode, 200);
});
