'use strict';

/**
 * LO QUE EL DOCTOR INDICÓ Y AÚN NO SE USÓ (nov-2026).
 *
 * Mostrador no busca la cita vieja donde el doctor recetó o derivó: crea una cita nueva o un
 * cobro nuevo. Para que la receta y la derivación no se pierdan, se ofrecen POR PACIENTE:
 *
 *   · derivacionesPendientes(patient): servicios que el doctor derivó (recetaItems con
 *     `isService` + `serviceItem`) que todavía no tienen cita. Al agendar con una de ellas,
 *     la cita nueva queda enlazada a la cita de origen (`derivationOf` → `derivationSource`)
 *     y la derivación acredita al doctor, igual que agendarla desde la cita vieja.
 *
 *   · recetasPendientes(patient): recetas con productos (medicamentos/insumos) aún no
 *     cobradas. Al cobrar con una, la venta guarda `receta` (seguimiento, doctor, fecha) y
 *     esa receta deja de ofrecerse.
 *
 * La historia clínica es ÚNICA por paciente (nunca se filtra por sucursal).
 */
const mongoose = require('mongoose');
const ClinicalRecord = require('../models/ClinicalRecord');
const Appointment = require('../models/Appointment');

// Una receta vieja que nunca se cobró no debe quedarse para siempre en el cobro.
const DIAS_RECETA = 60;

const esProductoDeReceta = (it) => !it.isService && !it.isSerum && !it.fromDerivacion && String(it.name || '').trim();

/** Cita donde se escribió cada seguimiento (`turns[].followUp`; respaldo: mismo día y quien atendió). */
async function citasDeSeguimientos(patientId, followUps) {
  const ids = followUps.map((f) => f._id);
  const citas = await Appointment.find({ patient: patientId, 'turns.followUp': { $in: ids } })
    .select('turns.followUp doctor clinic date').lean();
  const porFu = new Map();
  for (const c of citas) for (const t of c.turns || []) if (t.followUp) porFu.set(String(t.followUp), c);
  // Respaldo para seguimientos sin cita sellada: misma fecha (día Ecuador) y mismo doctor.
  const sinCita = followUps.filter((f) => !porFu.has(String(f._id)));
  if (sinCita.length) {
    const dia = (d) => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Guayaquil' }).format(new Date(d));
    const delPaciente = await Appointment.find({ patient: patientId, status: { $ne: 'cancelada' } })
      .select('date doctor turns.user clinic').lean();
    for (const f of sinCita) {
      const c = delPaciente.find((a) => dia(a.date) === dia(f.fecha || f.createdAt)
        && f.createdBy && (String(a.doctor) === String(f.createdBy) || (a.turns || []).some((t) => String(t.user) === String(f.createdBy))));
      if (c) porFu.set(String(f._id), c);
    }
  }
  return porFu;
}

async function nombresDeUsuarios(ids) {
  const User = require('../models/User');
  const us = await User.find({ _id: { $in: [...new Set(ids.filter(Boolean).map(String))] } }).select('name').lean();
  return new Map(us.map((u) => [String(u._id), u.name]));
}

/** Derivaciones del doctor que el paciente todavía no agendó. */
async function derivacionesPendientes(patientId) {
  if (!mongoose.isValidObjectId(patientId)) return [];
  const record = await ClinicalRecord.findOne({ patient: patientId }).select('followUps').lean();
  const fus = (record?.followUps || []).filter((f) => (f.recetaItems || []).some((it) => it.isService && it.serviceItem));
  if (!fus.length) return [];
  const porFu = await citasDeSeguimientos(patientId, fus);
  const nombres = await nombresDeUsuarios(fus.map((f) => f.createdBy));

  // Citas del paciente con servicio, para saber qué derivación ya se usó.
  const citas = await Appointment.find({ patient: patientId, status: { $ne: 'cancelada' }, serviceItem: { $ne: null } })
    .select('serviceItem derivationSource createdAt').lean();

  const out = [];
  const vistas = new Set();
  for (const fu of fus) {
    const origen = porFu.get(String(fu._id));
    if (!origen) continue; // sin cita de origen no hay a qué enlazar la derivación
    const desde = new Date(fu.fecha || fu.createdAt || 0);
    for (const it of fu.recetaItems || []) {
      if (!it.isService || !it.serviceItem) continue;
      const clave = `${origen._id}:${it.serviceItem}`;
      if (vistas.has(clave)) continue;
      vistas.add(clave);
      // Usada: hay una cita enlazada a esta derivación o, para lo agendado antes de que
      // existiera este selector (cita nueva sin enlace), una cita del mismo servicio creada
      // después de la derivación.
      const usada = citas.some((c) => String(c.serviceItem) === String(it.serviceItem)
        && (String(c.derivationSource) === String(origen._id) || new Date(c.createdAt) >= desde));
      if (usada) continue;
      out.push({
        key: clave,
        derivationOf: origen._id,
        serviceItem: it.serviceItem,
        name: it.name || '',
        instructions: it.instructions || '',
        doctor: fu.createdBy || origen.doctor || null,
        doctorName: nombres.get(String(fu.createdBy)) || '',
        fecha: fu.fecha || fu.createdAt || null,
      });
    }
  }
  return out.sort((a, b) => new Date(b.fecha) - new Date(a.fecha));
}

/** Recetas con productos del paciente aún no cobradas (últimos DIAS_RECETA días). */
async function recetasPendientes(patientId, { dias = DIAS_RECETA } = {}) {
  if (!mongoose.isValidObjectId(patientId)) return [];
  const Sale = require('../models/Sale');
  const record = await ClinicalRecord.findOne({ patient: patientId }).select('followUps').lean();
  const limite = new Date(Date.now() - dias * 86400000);
  const fus = (record?.followUps || []).filter((f) => new Date(f.fecha || f.createdAt || 0) >= limite
    && (f.recetaItems || []).some(esProductoDeReceta));
  if (!fus.length) return [];
  // Una venta puede cobrar varias recetas a la vez (dic-2026): cuentan todas las suyas.
  const { filtroRecetas, recetasDeVenta } = require('../utils/recomendadoPor');
  const cobradas = new Set((await Sale.find({ ...filtroRecetas(fus.map((f) => f._id)), status: { $ne: 'anulada' } })
    .select('receta.followUp recetas.followUp').lean())
    .flatMap((s) => recetasDeVenta(s).map((r) => String(r.followUp))));
  const nombres = await nombresDeUsuarios(fus.map((f) => f.createdBy));
  return fus
    .filter((f) => !cobradas.has(String(f._id)))
    .map((f) => ({
      followUp: f._id,
      fecha: f.fecha || f.createdAt || null,
      doctor: f.createdBy || null,
      doctorName: nombres.get(String(f.createdBy)) || '',
      items: (f.recetaItems || []).filter(esProductoDeReceta).map((it) => ({
        product: it.product || null,
        name: it.name,
        quantity: Number(it.quantity) > 0 ? Number(it.quantity) : 1,
        dose: it.dose || '',
        frequency: it.frequency || '',
      })),
    }))
    .sort((a, b) => new Date(b.fecha) - new Date(a.fecha));
}

/** La receta (seguimiento) que se cobra en una venta: { followUp, doctor, fecha } o null. */
async function recetaParaVenta(patientId, followUpId) {
  if (!patientId || !mongoose.isValidObjectId(followUpId)) return null;
  const record = await ClinicalRecord.findOne(
    { patient: patientId, 'followUps._id': followUpId },
    { 'followUps.$': 1 }
  ).lean();
  const fu = record?.followUps?.[0];
  if (!fu) return null;
  return { followUp: fu._id, doctor: fu.createdBy || null, fecha: fu.fecha || fu.createdAt || null };
}

module.exports = { derivacionesPendientes, recetasPendientes, recetaParaVenta, DIAS_RECETA };
