/**
 * SALDO A FAVOR DEL PACIENTE (oct-2026). Ver models/PatientCredit.js.
 *
 * Lo usan la venta (deja excedente / paga con saldo), el cobro con anticipo, sus
 * anulaciones y la ficha del paciente. Todo dentro de la MISMA sesión de la
 * transacción contable: el asiento y el movimiento del saldo nacen o se caen
 * juntos.
 */
const mongoose = require('mongoose');
const PatientCredit = require('../models/PatientCredit');

const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

/**
 * Sucursales en las que vale el saldo: las de la EMPRESA de `clinicId` (nov-2026). Antes el
 * saldo era de la sede donde se cobró y en las demás el paciente aparecía con $0: pagó de más
 * en Extensión y en Central nadie lo veía ni se lo descontaba. El plan de cuentas es de la
 * empresa, así que el anticipo (2.1.01.03) se puede consumir desde cualquier sede.
 */
async function sucursalesDelSaldo(clinicId) {
  const { sucursalesDeLaEmpresa } = require('./sesionesPrepagadas');
  const empresa = await sucursalesDeLaEmpresa(clinicId);
  const ids = empresa && empresa.length ? empresa.map(String) : [String(clinicId)];
  if (!ids.includes(String(clinicId))) ids.push(String(clinicId));
  return ids.map((id) => new mongoose.Types.ObjectId(id));
}

/**
 * SEPARA el saldo en lo que pagó de más (`libre`) y lo que dejó cada NOTA DE CRÉDITO
 * (`notas`: Map nota → saldo). Dic-2026: al cobrar se ofrecen aparte.
 *
 * Cada movimiento lleva su nota en `creditNote`. Los usos anteriores a la separación no la
 * dicen: se toman de lo libre que hubiera en ese momento y, lo que no alcance, de las notas
 * más antiguas. Por eso se recorren en el orden en que se registraron.
 */
function desglosar(movs) {
  const notas = new Map();
  let libre = 0;
  const partes = new Map(); // movimiento → [[nota | null, monto]], para deshacerlo igual
  const mover = (nota, monto) => {
    if (nota) notas.set(nota, r2((notas.get(nota) || 0) + monto));
    else libre = r2(libre + monto);
  };
  for (const m of [...movs].sort((a, b) => String(a._id).localeCompare(String(b._id)))) {
    const nota = m.creditNote ? String(m.creditNote) : null;
    let reparto = [[nota, r2(m.amount)]];
    const deshecho = m.reverses && partes.get(String(m.reverses));
    if (deshecho) reparto = deshecho.map(([n, monto]) => [n, -monto]);
    else if (!nota && m.type === 'APLICACION') {
      let falta = r2(-m.amount);
      reparto = [];
      const tomar = (de, hay) => {
        const toma = Math.min(falta, Math.max(0, hay));
        if (toma > 0) { reparto.push([de, -toma]); falta = r2(falta - toma); }
      };
      tomar(null, libre);
      for (const [n, hay] of notas) tomar(n, hay);
      if (falta > 0) reparto.push([null, -falta]);
    }
    partes.set(String(m._id), reparto);
    for (const [n, monto] of reparto) mover(n, monto);
  }
  return { libre, notas, total: r2([...notas.values()].reduce((s, v) => s + v, libre)) };
}

/** Lo que el paciente tiene a favor en la empresa de la sucursal: { libre, notas, total }. */
async function saldosDelPaciente(clinicId, patientId, { session = null } = {}) {
  if (!clinicId || !patientId) return desglosar([]);
  return desglosar(await PatientCredit.find({ clinic: { $in: await sucursalesDelSaldo(clinicId) }, patient: patientId })
    .select('type amount creditNote reverses').session(session).lean());
}

/** Las notas de crédito con saldo, con lo que hace falta para reconocerlas al cobrar. */
async function notasConSaldo(notas, { session = null } = {}) {
  const ids = [...notas].filter(([, saldo]) => saldo > 0.005).map(([id]) => id);
  if (!ids.length) return [];
  const docs = await require('../models/CreditDebitNote').find({ _id: { $in: ids } })
    .select('serie serieAfecta estado motivo fechaEmision').sort({ createdAt: 1 }).session(session).lean();
  return docs.map((d) => ({
    _id: d._id, numero: d.serie || '', factura: d.serieAfecta || '', motivo: d.motivo || '', fecha: d.fechaEmision,
    autorizada: d.estado === 'AUTORIZADO', disponible: notas.get(String(d._id)),
  }));
}

/** Todo lo que tiene a favor (pagos de más y notas de crédito) en la empresa de la sucursal. */
async function saldoDisponible(clinicId, patientId, opts) {
  return (await saldosDelPaciente(clinicId, patientId, opts)).total;
}

/**
 * Pacientes con saldo a favor en la empresa de `clinicId`: [{ patient, saldo, ultimo }],
 * de mayor a menor. Para el reporte del contador.
 */
async function saldosPorPaciente(clinicId) {
  return PatientCredit.aggregate([
    { $match: { clinic: { $in: await sucursalesDelSaldo(clinicId) } } },
    { $group: { _id: '$patient', saldo: { $sum: '$amount' }, ultimo: { $max: '$date' }, movimientos: { $sum: 1 } } },
    { $match: { saldo: { $gt: 0.005 } } },
    { $sort: { saldo: -1 } },
  ]);
}

async function registrar(datos, { session = null } = {}) {
  // Serializa aplicaciones y correcciones concurrentes del mismo saldo.
  // Una transacción con una lectura anterior debe reintentarse, no sobregirarlo.
  await require('../models/Patient').updateOne({ _id: datos.patient }, { $inc: { creditRevision: 1 } }, { session });
  const [mov] = await PatientCredit.create([{ ...datos, amount: r2(datos.amount) }], { session });
  return mov;
}

/**
 * Deshace los movimientos de un documento (venta o cobro) anulado. Si deshacer
 * un ANTICIPO dejaría el saldo en negativo —ya se usó en otra venta—, no se
 * permite: primero hay que anular la venta que lo consumió.
 */
async function revertirDe({ clinicId, filtro, userId, date = new Date(), session = null }) {
  const movs = await PatientCredit.find({ clinic: clinicId, type: { $ne: 'REVERSO' }, ...filtro }).session(session);
  if (!movs.length) return [];
  const yaRevertidos = new Set(
    (await PatientCredit.find({ reverses: { $in: movs.map((m) => m._id) } }).select('reverses').session(session))
      .map((m) => String(m.reverses))
  );
  const pendientes = movs.filter((m) => !yaRevertidos.has(String(m._id)));
  // Por paciente y por origen (lo pagado de más o cada nota de crédito): lo que se quita no
  // puede superar lo que queda ahí.
  const cambios = new Map();
  for (const m of pendientes) {
    const k = `${m.patient}|${m.creditNote || ''}`;
    cambios.set(k, r2((cambios.get(k) || 0) - m.amount));
  }
  for (const [k, cambio] of cambios) {
    if (cambio >= 0) continue;
    const [patient, nota] = k.split('|');
    const saldos = await saldosDelPaciente(clinicId, patient, { session });
    const saldo = nota ? saldos.notas.get(nota) || 0 : saldos.libre;
    if (saldo + cambio < -0.005) {
      throw Object.assign(
        new Error(
          `No se puede anular: ${nota ? 'el saldo de la nota de crédito' : 'el saldo a favor que dejó'} ($${(-cambio).toFixed(2)}) ya se usó en otra venta `
          + `(le quedan $${saldo.toFixed(2)}). Anula primero la venta que lo consumió.`
        ),
        { status: 400, code: 'SALDO_A_FAVOR_USADO' }
      );
    }
  }
  const creados = [];
  for (const m of pendientes) {
    creados.push(await registrar({
      clinic: m.clinic,
      patient: m.patient,
      type: 'REVERSO',
      amount: -m.amount,
      date,
      sale: m.sale,
      payment: m.payment,
      creditNote: m.creditNote,
      reverses: m._id,
      description: `Anulación: ${m.description || m.type}`,
      createdBy: userId || null,
    }, { session }));
  }
  return creados;
}

module.exports = {
  saldoDisponible, saldosDelPaciente, notasConSaldo, desglosar,
  saldosPorPaciente, sucursalesDelSaldo, registrar, revertirDe, r2,
};
