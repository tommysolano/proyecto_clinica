'use strict';

/**
 * ROL DE PAGOS POR CORREO AL EMPLEADO (nov-2026).
 *
 * Sale por el MISMO correo con el que se envían las facturas a los clientes (la
 * configuración SMTP/Gmail de facturación de la empresa, services/invoiceEmail) y llega
 * al correo con el que el empleado se registró: el de su usuario del sistema y, si no
 * tiene usuario, el de su ficha de empleado.
 *
 * Funciona como el correo de facturas: una cola (models/PayslipEmail) que procesa un job
 * en el servidor líder, con reintentos. Al CERRAR el rol se encola a todos; desde la
 * pantalla se puede reenviar. Reabrir o anular el rol cancela lo que aún no salió.
 */
const PayslipEmail = require('../models/PayslipEmail');
const Payroll = require('../models/Payroll');
const Employee = require('../models/Employee');
const { configDeEmpresa } = require('./puntoEmision');
const { validEmail, transportFor } = require('./invoiceEmail');
const { datosEmpresa } = require('./datosEmpresa');
const { construirRolPagoPdf, periodoDe } = require('../utils/rolPagoPdf');

const ENVIABLE = ['CERRADO', 'PAGADO'];

/** Correo con el que se registró: el de su usuario; si no tiene, el de su ficha. */
function correoDe(employee) {
  const delUsuario = employee?.user?.email;
  if (validEmail(delUsuario)) return String(delUsuario).trim().toLowerCase();
  if (validEmail(employee?.email)) return String(employee.email).trim().toLowerCase();
  return '';
}

async function cargarEmpleados(clinicId, ids) {
  const emps = await Employee.find({ _id: { $in: ids } })
    .populate('user', 'email')
    .populate('positionRef', 'name')
    .populate('departmentRef', 'name')
    .lean();
  return new Map(emps.map((e) => [String(e._id), e]));
}

/** PDF del rol de un empleado (Buffer). */
async function pdfDelRol(payroll, employeeId, { empresa = null, empleado = null } = {}) {
  const item = (payroll.items || []).find((i) => String(i.employee) === String(employeeId));
  if (!item) throw Object.assign(new Error('El empleado no está en este rol'), { status: 404 });
  const emp = empleado || (await cargarEmpleados(payroll.clinic, [employeeId])).get(String(employeeId)) || {};
  return construirRolPagoPdf({
    empresa: empresa || await datosEmpresa(payroll.clinic),
    payroll,
    item,
    empleado: {
      cargo: emp.positionRef?.name || emp.position || '',
      departamento: emp.departmentRef?.name || emp.department || '',
    },
  });
}

/**
 * Encola el envío del rol a sus empleados (todos o `employeeIds`). Lo ya ENVIADO se vuelve
 * a mandar solo si se pide explícitamente (reenviar). Devuelve cuántos quedaron en cola.
 */
async function encolarRol(payroll, { employeeIds = null, userId = null, reenviar = false } = {}) {
  if (!ENVIABLE.includes(payroll.status)) {
    throw Object.assign(new Error('Solo se envía un rol cerrado o pagado'), { status: 400 });
  }
  const ids = (payroll.items || [])
    .map((i) => String(i.employee))
    .filter((id) => !employeeIds || employeeIds.map(String).includes(id));
  let encolados = 0;
  for (const employee of ids) {
    const filtro = { payroll: payroll._id, employee };
    if (!reenviar) filtro.status = { $nin: ['ENVIADO', 'ENVIANDO'] };
    const r = await PayslipEmail.updateOne(
      filtro,
      {
        $set: { clinic: payroll.clinic, status: 'PENDIENTE', attempts: 0, nextAttempt: null, lockedUntil: null, error: '', requestedBy: userId },
        $setOnInsert: { payroll: payroll._id, employee },
      },
      { upsert: true }
    ).catch((e) => {
      // Ya existe y está ENVIADO (el filtro no casó y el upsert chocó con el índice único): se respeta.
      if (e.code === 11000) return { modifiedCount: 0, upsertedCount: 0 };
      throw e;
    });
    if (r.modifiedCount || r.upsertedCount) encolados += 1;
  }
  return encolados;
}

/** Cancela lo que aún no salió (al reabrir o anular el rol). */
async function cancelarPendientes(payrollId) {
  await PayslipEmail.updateMany(
    { payroll: payrollId, status: { $in: ['PENDIENTE', 'ERROR'] } },
    { $set: { status: 'CANCELADO', nextAttempt: null, lockedUntil: null } }
  );
}

/** Envía UN rol. Lanza si no hay correo o falla el servidor de correo. */
async function enviarRol(envio, config, deps = {}) {
  const payroll = await Payroll.findById(envio.payroll).lean();
  if (!payroll || !ENVIABLE.includes(payroll.status)) {
    throw Object.assign(new Error('El rol ya no está cerrado'), { code: 'ROL_NO_ENVIABLE', final: true });
  }
  const emp = (await cargarEmpleados(payroll.clinic, [envio.employee])).get(String(envio.employee));
  const destino = correoDe(emp);
  if (!destino) throw Object.assign(new Error('El empleado no tiene un correo válido'), { code: 'SIN_CORREO', final: true });
  await PayslipEmail.updateOne({ _id: envio._id }, { $set: { recipient: destino } });

  const empresa = await datosEmpresa(payroll.clinic);
  const pdf = await (deps.buildPdf || pdfDelRol)(payroll, envio.employee, { empresa, empleado: emp });
  const { mes, tipo } = periodoDe(payroll);
  const item = payroll.items.find((i) => String(i.employee) === String(envio.employee)) || {};
  const remitente = config.nombreComercial || config.razonSocial || empresa.nombre || 'Nómina';
  const message = {
    from: { name: remitente, address: config.emailRemitente },
    to: destino,
    subject: `Rol de pagos ${mes}${payroll.periodType === 'MENSUAL' ? '' : ` (${tipo})`} – ${remitente}`,
    text: `Hola ${(item.employeeName || '').split(' ')[0] || ''},\n\n`
      + `Adjuntamos tu rol de pagos de ${mes}${payroll.periodType === 'MENSUAL' ? '' : ` (${tipo.toLowerCase()})`}.\n`
      + 'Si tienes alguna duda sobre los valores, comunícate con el área de contabilidad.\n\n'
      + `${remitente}`,
    attachments: [{
      filename: `rol_de_pagos_${payroll.period || `${payroll.year}-${payroll.month}`}${payroll.periodType === 'QUINCENA_1' ? '_quincena' : ''}.pdf`,
      content: pdf,
      contentType: 'application/pdf',
    }],
  };
  const gmail = !deps.transport && config.emailProvider === 'gmail';
  if (gmail && !config.smtpEnabled) throw Object.assign(new Error('El envío está desactivado.'), { code: 'GMAIL_CONFIG' });
  const transport = gmail ? null : (deps.transport || transportFor(config));
  try {
    if (gmail) await require('./gmailApi').send(config, message);
    else {
      const result = await transport.sendMail(message);
      if (!result.accepted?.length) throw new Error('El servidor de correo no aceptó el destinatario.');
    }
  } finally { if (transport && transport.close) transport.close(); }
}

const MENSAJE = {
  SIN_CORREO: 'El empleado no tiene correo: regístralo en su usuario o en su ficha y reenvía.',
  ROL_NO_ENVIABLE: 'El rol se reabrió o anuló: no se envió.',
  SMTP_CONFIG: 'El correo de facturación no está configurado o está desactivado.',
  GMAIL_CONFIG: 'El correo de facturación está desactivado.',
};

/** Job: procesa la cola (mismo patrón y reintentos que el correo de facturas). */
async function processPayslipEmails({ limit = 20, deliver = enviarRol, getConfig = configDeEmpresa } = {}) {
  for (let i = 0; i < limit; i += 1) {
    const now = new Date();
    const lockedUntil = new Date(now.getTime() + 5 * 60 * 1000);
    const envio = await PayslipEmail.findOneAndUpdate({
      $or: [
        { status: 'PENDIENTE', $or: [{ nextAttempt: null }, { nextAttempt: { $lte: now } }] },
        { status: 'ENVIANDO', lockedUntil: { $lte: now } },
      ],
    }, { $set: { status: 'ENVIANDO', lockedUntil }, $inc: { attempts: 1 } }, { new: true, sort: { createdAt: 1 } });
    if (!envio) break;
    const claim = { _id: envio._id, status: 'ENVIANDO', lockedUntil };
    try {
      const config = await getConfig(envio.clinic);
      if (!config) throw Object.assign(new Error('Sin configuración de correo'), { code: 'SMTP_CONFIG' });
      await deliver(envio, config);
      await PayslipEmail.updateOne(claim, { $set: { status: 'ENVIADO', sentAt: new Date(), error: '', lockedUntil: null } });
    } catch (error) {
      const final = error.final || envio.attempts >= 5;
      if (error.code === 'ROL_NO_ENVIABLE') {
        await PayslipEmail.updateOne(claim, { $set: { status: 'CANCELADO', error: MENSAJE.ROL_NO_ENVIABLE, lockedUntil: null } });
      } else {
        await PayslipEmail.updateOne(claim, { $set: {
          status: final ? 'ERROR' : 'PENDIENTE',
          error: MENSAJE[error.code] || 'No se pudo enviar. Revise el correo del empleado y la configuración de correo.',
          nextAttempt: final ? null : new Date(Date.now() + Math.min(60, 2 ** envio.attempts) * 60000),
          lockedUntil: null,
        } });
      }
      console.error('[payslipEmail] No se pudo enviar el rol', String(envio._id), error.code || error.name);
    }
  }
}

/** Estado del envío de cada empleado de un rol, con el correo al que iría. */
async function estadoDeEnvios(payroll) {
  const ids = (payroll.items || []).map((i) => i.employee);
  const [envios, emps] = await Promise.all([
    PayslipEmail.find({ payroll: payroll._id }).lean(),
    cargarEmpleados(payroll.clinic, ids),
  ]);
  const porEmp = new Map(envios.map((e) => [String(e.employee), e]));
  return ids.map((id) => {
    const e = porEmp.get(String(id));
    return {
      employee: id,
      correo: correoDe(emps.get(String(id))) || '',
      status: e?.status || 'NO_ENVIADO',
      recipient: e?.recipient || '',
      sentAt: e?.sentAt || null,
      attempts: e?.attempts || 0,
      error: e?.error || '',
    };
  });
}

module.exports = { correoDe, pdfDelRol, encolarRol, cancelarPendientes, enviarRol, processPayslipEmails, estadoDeEnvios };
