const CommissionRule = require('../models/CommissionRule');
const mongoose = require('mongoose');
const Appointment = require('../models/Appointment');
const User = require('../models/User');
const { coversClinic, roleForCoveredClinic } = require('../utils/companies');
const { recomendadorDeLinea } = require('../utils/recomendadoPor');
const CommissionPosting = require('../models/CommissionPosting');
const CommissionAdjustment = require('../models/CommissionAdjustment');
const CommissionPayout = require('../models/CommissionPayout');
const CallCenterRate = require('../models/CallCenterRate');
const AppointmentServiceItem = require('../models/AppointmentServiceItem');
const Clinic = require('../models/Clinic');
const ClinicalRecord = require('../models/ClinicalRecord');
const Sale = require('../models/Sale');
const PrepaidService = require('../models/PrepaidService');
const CommissionPrepaidAllocation = require('../models/CommissionPrepaidAllocation');
const CommissionBaseOverride = require('../models/CommissionBaseOverride');
const Product = require('../models/Product');
const { inventoryBase, serviceInstant, servicesForDoctor, legacyServiceAllowed } = require('../utils/commissionInventory');
const Referral = require('../models/Referral');
const Conversation = require('../models/Conversation');
const Patient = require('../models/Patient');
const { normalizePhone } = require('../utils/phoneNormalize');
const { citasConHistoriaPrevia } = require('../utils/firstVisit');
const { tipoSinCobroDelServicio } = require('../utils/appointmentValue');
const { anotarFacturado, valorDeCita, valorDeCitaSinIva } = require('../utils/valorFacturado');
const reconcileAppointmentSales = require('../services/reconcileAppointmentSales');
async function anotarFacturadoComisiones(appts, options = {}) {
  const extraSales = await reconcileAppointmentSales(appts);
  return anotarFacturado(appts, { ...options, extraSales });
}
const {
  doctoresDeLaCita, filtroCitasConDoctor, enfermerosQueAtienden, filtroCitasConEnfermero,
  seguimientosDeSueroDelTurno,
} = require('../utils/appointmentTurns');
const { createEntry, reverseEntry } = require('../utils/accounting');
const { getAccount } = require('../utils/accountMap');
const { DOCTOR_SPECIALTY_ROLES, DOCTOR_LIKE_ROLES, NURSE_ROLE } = require('../constants/roles');
const ExcelJS = require('exceljs');

exports.nursingRecommendations = async (req, res) => {
  try { res.json(await require('../services/nursingRecommendations')(req)); }
  catch (e) { res.status(e.status || 500).json({ message: e.status ? e.message : 'Error al cargar los servicios recomendados' }); }
};

const ROLE_LABELS = { admin: 'Director general', administrador: 'Administrador', doctor: 'Médico', optica: 'Óptica', ginecologia: 'Ginecología', podologia: 'Podología', odontologia: 'Odontología', odontologia_neurofocal: 'Odontología Neurofocal', cosmetologia: 'Cosmetología', cardiologia: 'Cardiología', terapeuta: 'Terapeuta', nurse: 'Enfermero/a', enfermero: 'Enfermero/a', call_center: 'Call center', marketing: 'Marketing', contabilidad: 'Contabilidad', asistente_contable: 'Asistente contable' };

// Especialidades que heredan una regla escrita para el rol 'doctor' (ver matchTarget).
//
// Sale de la lista central de especialidades para que una nueva herede sola: esta
// lista estaba escrita a mano y 'cardiologia' se quedó fuera al crearse, así que
// una regla "para los doctores" no le pagaba. 'optica' se descuenta a propósito
// (ver matchTarget).
const DOCTOR_RULE_HEIRS = DOCTOR_SPECIALTY_ROLES.filter((r) => r !== 'optica');

// ─────────── CRUD de reglas ───────────

/**
 * Deja coherentes los campos que admiten VARIOS valores con su versión singular.
 *
 * Una regla puede nombrar varias personas (`users`), varias condiciones (`triggers`) y
 * varios servicios (`services`). El campo singular se conserva porque lo leen las reglas
 * antiguas, los listados y los reportes; aquí se sincroniza con el PRIMER elemento para
 * que nunca digan cosas distintas (una regla con `users: [A, B]` y `user: C` sería una
 * trampa esperando a que alguien lea el campo equivocado).
 */
const normalizeRuleBody = (body = {}) => {
  const out = { ...body };
  const lista = (v) => (Array.isArray(v) ? v.filter(Boolean).map(String) : []);
  const unicos = (arr) => [...new Set(arr)];

  if (out.targetType === 'role') {
    out.users = [];
    out.user = null;
  } else if ('users' in out || 'user' in out) {
    const users = unicos(lista(out.users).length ? lista(out.users) : lista([out.user]));
    out.users = users;
    out.user = users[0] || null;
  }

  if ('triggers' in out || 'trigger' in out) {
    const triggers = unicos(lista(out.triggers).length ? lista(out.triggers) : lista([out.trigger]));
    out.triggers = triggers;
    out.trigger = triggers[0] || 'appointment_performed';
  }

  if ('services' in out || 'service' in out) {
    const services = unicos(lista(out.services).length ? lista(out.services) : lista([out.service]));
    out.services = services;
    out.service = services[0] || null;
  }
  return out;
};

exports.listRules = async (req, res) => {
  try {
    // Las reglas doctor-servicio se editan en Comisiones > Doctores. Ocultarlas
    // aquí evita que aparezcan duplicadas en los dos editores.
    const rules = await CommissionRule.find({
      clinic: req.clinicId,
      managedFromDoctorCommissions: { $ne: true },
    })
      .populate('user users', 'name')
      .populate('service services', 'name')
      .populate('linkedCallCenter', 'name')
      .sort({ createdAt: -1 });
    res.json(rules);
  } catch (e) {
    res.status(500).json({ message: 'Error al obtener reglas', error: e.message });
  }
};

exports.createRule = async (req, res) => {
  try {
    const rule = await CommissionRule.create({
      ...normalizeRuleBody(req.body),
      clinic: req.clinicId,
      createdBy: req.user._id,
    });
    res.status(201).json(rule);
  } catch (e) {
    res.status(500).json({ message: 'Error al crear regla', error: e.message });
  }
};

exports.updateRule = async (req, res) => {
  try {
    const rule = await CommissionRule.findOneAndUpdate(
      { _id: req.params.id, clinic: req.clinicId },
      normalizeRuleBody(req.body),
      { new: true, runValidators: true }
    );
    if (!rule) return res.status(404).json({ message: 'Regla no encontrada' });
    res.json(rule);
  } catch (e) {
    res.status(500).json({ message: 'Error al actualizar regla', error: e.message });
  }
};

exports.deleteRule = async (req, res) => {
  try {
    const rule = await CommissionRule.findOneAndDelete({ _id: req.params.id, clinic: req.clinicId });
    if (!rule) return res.status(404).json({ message: 'Regla no encontrada' });
    res.json({ message: 'Regla eliminada' });
  } catch (e) {
    res.status(500).json({ message: 'Error al eliminar regla', error: e.message });
  }
};

exports.listDoctorExcludedServices = async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.query.doctor)) return res.status(400).json({ message: 'Doctor no válido' });
    const items = await AppointmentServiceItem.find({}).select('name company active excludedCommissionDoctors').sort({ name: 1 }).lean();
    res.json(items.map(({ excludedCommissionDoctors, ...item }) => ({ ...item, excluded: (excludedCommissionDoctors || []).some((id) => String(id) === String(req.query.doctor)) })));
  } catch (e) { res.status(500).json({ message: 'Error al cargar los servicios', error: e.message }); }
};

exports.setDoctorExcludedService = async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id) || !mongoose.isValidObjectId(req.body?.doctor) || typeof req.body?.excluded !== 'boolean')
      return res.status(400).json({ message: 'Servicio o estado no válido' });
    if (!await User.exists({ _id: req.body.doctor })) return res.status(404).json({ message: 'Doctor no encontrado' });
    const service = await AppointmentServiceItem.findByIdAndUpdate(req.params.id,
      req.body.excluded ? { $addToSet: { excludedCommissionDoctors: req.body.doctor } } : { $pull: { excludedCommissionDoctors: req.body.doctor } },
      { new: true }).select('name company active').lean();
    if (!service) return res.status(404).json({ message: 'Servicio no encontrado' });
    res.json({ ...service, excluded: req.body.excluded });
  } catch (e) { res.status(500).json({ message: 'Error al actualizar el servicio', error: e.message }); }
};

/** Guarda una regla administrada desde Comisiones > Doctores. */
const saveManagedDoctorRule = async (req, res, scope) => {
  try {
    const { doctor, amountType = 'fixed', active = true } = req.body || {};
    const isPatientRule = scope === 'patient';
    const isReferralRule = scope === 'referral';
    const isRecommendationRule = scope === 'recommendation';
    // La derivación admite tarifa por servicio derivado o base (sin servicio).
    const service = isPatientRule ? null : (req.body?.service || null);
    const sinServicio = isPatientRule || (isReferralRule && !service);
    if (isReferralRule && !service && active !== false) {
      return res.status(400).json({ message: 'Selecciona el servicio derivado que genera la comisión.' });
    }
    // «Solo la primera vez» es de las tarifas por servicio atendido.
    const firstTimeOnly = scope === 'service' && req.body?.firstTimeOnly === true;
    const legacyAbsentDoctor = scope === 'service' ? req.body?.legacyAbsentDoctor || null : null;
    if (legacyAbsentDoctor && (!mongoose.isValidObjectId(legacyAbsentDoctor) || String(legacyAbsentDoctor) === String(doctor))) {
      return res.status(400).json({ message: 'Selecciona otro doctor para la condición de ausencia.' });
    }
    if (legacyAbsentDoctor && !await User.exists({ _id: legacyAbsentDoctor, 'clinics.role': { $in: DOCTOR_LIKE_ROLES } })) {
      return res.status(400).json({ message: 'El doctor de la condición de ausencia no existe.' });
    }
    // Porcentaje sobre el valor SIN IVA (solo cambia algo en las tarifas por porcentaje).
    const percentWithoutVat = req.body?.percentWithoutVat === true;
    const rawValue = req.body?.value;
    const value = Number(rawValue);
    // Recomendar no depende de la sede: la tarifa vale en todas.
    const clinicIds = [...new Set(
      (isRecommendationRule ? await Clinic.find({ active: { $ne: false } }).distinct('_id')
        : Array.isArray(req.body?.clinics) && req.body.clinics.length
          ? req.body.clinics
          : [req.body?.clinic || req.clinicId])
        .map(String)
        .filter((id) => mongoose.isValidObjectId(id))
    )];

    if (!mongoose.isValidObjectId(doctor) || (!sinServicio && !mongoose.isValidObjectId(service))) {
      return res.status(400).json({ message: 'Doctor o servicio no válido' });
    }
    if (!clinicIds.length) return res.status(400).json({ message: 'Selecciona al menos una sucursal' });
    if (!['fixed', 'percent'].includes(amountType)) {
      return res.status(400).json({ message: 'El tipo de comisión no es válido' });
    }
    if (active !== false && (!Number.isFinite(value) || value < 0 || (amountType === 'percent' && value > 100))) {
      return res.status(400).json({ message: amountType === 'percent' ? 'El porcentaje debe estar entre 0 y 100' : 'El monto debe ser mayor o igual a cero' });
    }

    // Tarifas por horario: el mismo servicio paga distinto en la mañana y en la
    // tarde. Se validan aquí para que el cálculo nunca dude qué tarifa aplica.
    const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;
    const timeBands = [];
    for (const b of Array.isArray(req.body?.timeBands) && !isRecommendationRule ? req.body.timeBands : []) {
      const startTime = String(b?.startTime || '').slice(0, 5);
      const endTime = String(b?.endTime || '').slice(0, 5);
      const bType = b?.amountType === 'percent' ? 'percent' : 'fixed';
      const bValue = Number(b?.value);
      if (!HHMM.test(startTime) || !HHMM.test(endTime)) {
        return res.status(400).json({ message: 'Cada horario necesita hora de inicio y de fin (HH:MM)' });
      }
      if (startTime >= endTime) {
        return res.status(400).json({ message: `El horario ${startTime}–${endTime} termina antes de empezar` });
      }
      if (!Number.isFinite(bValue) || bValue < 0 || (bType === 'percent' && bValue > 100)) {
        return res.status(400).json({ message: `El valor del horario ${startTime}–${endTime} no es válido` });
      }
      timeBands.push({
        startTime, endTime, amountType: bType,
        amount: bType === 'fixed' ? bValue : 0,
        percent: bType === 'percent' ? bValue : 0,
      });
    }
    timeBands.sort((a, b) => a.startTime.localeCompare(b.startTime));
    // «Gana desde»: hora a partir de la cual se gana (vacío = todo el día).
    const minStartTime = isRecommendationRule ? '' : String(req.body?.minStartTime || '').slice(0, 5);
    if (minStartTime && !HHMM.test(minStartTime)) {
      return res.status(400).json({ message: 'La hora «gana desde» no es válida (HH:MM)' });
    }
    for (let i = 1; i < timeBands.length; i += 1) {
      if (timeBands[i].startTime < timeBands[i - 1].endTime) {
        return res.status(400).json({
          message: `Los horarios ${timeBands[i - 1].startTime}–${timeBands[i - 1].endTime} y ${timeBands[i].startTime}–${timeBands[i].endTime} se cruzan`,
        });
      }
    }

    const [doctorDoc, serviceDoc] = await Promise.all([
      User.findById(doctor).select('name clinics').lean(),
      sinServicio ? null : AppointmentServiceItem.findById(service).select('name').lean(),
    ]);
    if (!doctorDoc) return res.status(404).json({ message: 'Doctor no encontrado' });
    if (isRecommendationRule && !(doctorDoc.clinics || []).some((c) => c.role === NURSE_ROLE)) {
      return res.status(400).json({ message: 'La comisión por recomendar es solo de enfermería.' });
    }
    const legacyPolicy = esRosiEcheverria(doctorDoc) || (doctorDoc.clinics || []).some((c) => c.role === NURSE_ROLE);
    if (!legacyPolicy && isPatientRule && (amountType !== 'fixed' || (req.body.timeBands || []).some((b) => b.amountType === 'percent'))) {
      return res.status(400).json({ message: 'La comisión por paciente admite solo valores fijos. Configura los porcentajes por servicio.' });
    }
    if (!sinServicio && !serviceDoc) return res.status(404).json({ message: 'Servicio no encontrado' });

    // El ALCANCE es parte de la identidad: la base por paciente y la base por
    // derivación comparten `appointmentService: null` y no deben pisarse.
    const identity = {
      doctorServiceDoctor: doctor,
      appointmentService: sinServicio ? null : service,
      managedFromDoctorCommissions: true,
      doctorCommissionScope: scope,
    };
    const compatibleIdentity = scope === 'service' ? {
      doctorServiceDoctor: doctor, appointmentService: service, managedFromDoctorCommissions: true,
      $or: [{ doctorCommissionScope: 'service' }, { doctorCommissionScope: { $exists: false } }, { doctorCommissionScope: null }],
    } : identity;
    const trigger = isReferralRule ? 'referral' : isRecommendationRule ? 'recommendation' : 'appointment_performed';
    let nombre = `${doctorDoc.name} · ${serviceDoc?.name || ''}`;
    if (isPatientRule) nombre = `${doctorDoc.name} · Paciente atendido`;
    else if (isReferralRule) nombre = `${doctorDoc.name} · Derivación${serviceDoc ? ` a ${serviceDoc.name}` : ''}`;
    else if (isRecommendationRule) nombre = `${doctorDoc.name} · Recomendar ${serviceDoc.name}`;
    /**
     * LA TARIFA ES DEL DOCTOR, NO DE LA SEDE QUE SE ESTABA MIRANDO (oct-2026).
     * Una sede sin tarifa propia usa la de otra (ver `reglaServicioParaCita`),
     * así que eliminar o cambiar la tarifa tiene que alcanzar también a las
     * sedes donde ya existía, aunque no tengan citas en el período en pantalla:
     * si no, la de la otra sede seguiría pagando con el valor viejo.
     */
    if (active === false) {
      await CommissionRule.deleteMany(compatibleIdentity);
      return res.json({ active: false, clinics: clinicIds });
    }
    const yaExistian = await CommissionRule.find(compatibleIdentity).distinct('clinic');
    for (const c of yaExistian) if (!clinicIds.includes(String(c))) clinicIds.push(String(c));

    const saved = [];
    for (const clinicId of clinicIds) {
      const current = await CommissionRule.findOne({ ...identity, clinic: clinicId }).select('_id').lean()
        || await CommissionRule.findOne({ ...compatibleIdentity, clinic: clinicId }).select('_id').lean();
      const rule = await CommissionRule.findOneAndUpdate(
        current ? { _id: current._id, clinic: clinicId } : { ...identity, clinic: clinicId },
        {
          $set: {
            clinic: clinicId,
            name: nombre,
            active: true,
            targetType: 'user',
            user: doctor,
            users: [doctor],
            role: '',
            trigger,
            triggers: [trigger],
            service: null,
            services: [],
            serviceAmounts: [],
            appointmentService: sinServicio ? null : service,
            doctorServiceDoctor: doctor,
            managedFromDoctorCommissions: true,
            doctorCommissionScope: scope,
            firstTimeOnly,
            legacyAbsentDoctor,
            timeBands,
            minStartTime,
            percentWithoutVat,
            amountType,
            amount: amountType === 'fixed' ? value : 0,
            percent: amountType === 'percent' ? value : 0,
            patientScope: 'all',
            scheduleEnabled: false,
            daysOfWeek: [],
            startTime: '',
            endTime: '',
            createdBy: req.user._id,
          },
        },
        { new: true, upsert: true, runValidators: true, setDefaultsOnInsert: true }
      ).lean();
      await CommissionRule.deleteMany({ ...compatibleIdentity, clinic: clinicId, _id: { $ne: rule._id } });
      saved.push(rule);
    }
    res.json({ active: true, amountType, value, firstTimeOnly, legacyAbsentDoctor, timeBands, minStartTime, percentWithoutVat, clinics: clinicIds, rules: saved });
  } catch (e) {
    const status = e?.code === 11000 ? 409 : 500;
    res.status(status).json({
      message: status === 409
        ? 'Ya existe una configuración para este doctor'
        : 'Error al guardar la comisión',
      error: e.message,
    });
  }
};

/** Comisión prioritaria por servicio de Agenda. */
exports.saveDoctorServiceRule = (req, res) => saveManagedDoctorRule(req, res, 'service');

/** Comisión base por paciente, usada solo cuando la cita no comisiona por servicio. */
exports.saveDoctorPatientRule = (req, res) => saveManagedDoctorRule(req, res, 'patient');

exports.saveDoctorBase = async (req, res) => {
  try {
    const { appointment, doctor, base, reason } = req.body || {};
    if (!mongoose.isValidObjectId(appointment) || !mongoose.isValidObjectId(doctor)
      || base == null || base === '' || !Number.isFinite(Number(base)) || Number(base) < 0 || !String(reason || '').trim()) {
      return res.status(400).json({ message: 'Indica la cita, el profesional, una base válida y el motivo de la corrección.' });
    }
    const apt = await Appointment.findById(appointment).populate('doctor', 'name clinics').populate('turns.user', 'name clinics').populate('attendedByNurse', 'name clinics');
    if (!apt || ![...doctoresDeLaCita(apt), ...enfermerosQueAtienden(apt)].some((d) => idDe(d) === String(doctor))) {
      return res.status(404).json({ message: 'La cita no corresponde al profesional.' });
    }
    const professional = [...doctoresDeLaCita(apt), ...enfermerosQueAtienden(apt)].find((d) => idDe(d) === String(doctor));
    if (!esRosiEcheverria(professional) && !(professional?.clinics || []).some((c) => c.role === NURSE_ROLE)) {
      return res.status(400).json({ message: 'La base de esta comisión procede del precio histórico de inventario, no de una corrección por paciente.' });
    }
    const paid = await CommissionPayout.exists({ doctor, start: { $lte: apt.date }, end: { $gte: apt.date },
      $or: [{ clinics: { $size: 0 } }, { clinics: apt.clinic }] });
    if (paid) return res.status(409).json({ message: 'El período ya está pagado. Revisa ese pago antes de corregir la base.' });
    const saved = await CommissionBaseOverride.findOneAndUpdate({ appointment, doctor }, {
      $set: { base: Number(base), reason: String(reason).trim(), updatedBy: req.user._id },
    }, { upsert: true, new: true, runValidators: true });
    res.json(saved);
  } catch (e) { res.status(400).json({ message: e.message }); }
};

/**
 * Comisión por DERIVACIÓN: el doctor gana cuando el paciente SE REALIZA la cita
 * a la que lo derivó. Con `service`, solo por las derivaciones a ese servicio;
 * sin él, la base para cualquier derivación sin tarifa propia.
 */
exports.saveDoctorReferralRule = (req, res) => saveManagedDoctorRule(req, res, 'referral');

/** Comisión de un enfermero por cada servicio VENDIDO con él en «Recomendado por». */
exports.saveNurseRecommendationRule = (req, res) => saveManagedDoctorRule(req, res, 'recommendation');

// ─────────── Cálculo de comisiones devengadas ───────────
const num = (v) => Number(v) || 0;

// Una regla puede tener VARIAS condiciones, VARIAS personas y VARIOS servicios. Los
// lectores viven en el modelo para que exista una sola interpretación del dato.
const { ruleTriggers, ruleUsers, ruleServices } = CommissionRule;
/** ¿La regla se devenga por este evento? */
const hasTrigger = (rule, trigger) => ruleTriggers(rule).includes(trigger);

const inSchedule = (rule, appt) => {
  if (!rule.scheduleEnabled) return true;
  const d = new Date(appt.date);
  const weekday = d.getDay();
  if (rule.daysOfWeek?.length && !rule.daysOfWeek.includes(weekday)) return false;
  if (rule.startTime && appt.startTime < rule.startTime) return false;
  if (rule.endTime && appt.startTime > rule.endTime) return false;
  return true;
};

/**
 * Resuelve la configuración de monto (fijo/porcentaje) que aplica a un producto
 * dentro de una regla.
 *   - Regla multi-servicio (serviceAmounts): devuelve la entrada del servicio, o
 *     null si el producto no está en la lista (la regla NO aplica).
 *   - Regla simple: devuelve la config global de la regla (respetando el filtro
 *     `service` que se valida aparte por quien llama).
 */
const amountConfigFor = (rule, productId) => {
  if (rule.serviceAmounts?.length) {
    const m = rule.serviceAmounts.find((sa) => String(sa.service) === String(productId));
    if (!m) return null;
    return { amountType: m.amountType || 'fixed', amount: num(m.amount), percent: num(m.percent) };
  }
  return { amountType: rule.amountType || 'fixed', amount: num(rule.amount), percent: num(rule.percent) };
};

/**
 * Valor de la comisión a partir de la config y el precio que paga el paciente.
 *   - percent: porcentaje sobre `paidPrice` (que ya incluye la cantidad).
 *   - fixed:   monto fijo × cantidad.
 */
const calcAmount = (cfg, paidPrice, qty = 1) => {
  if (!cfg) return 0;
  if (cfg.amountType === 'percent') return +((cfg.percent / 100) * num(paidPrice)).toFixed(2);
  return +(cfg.amount * qty).toFixed(2);
};

const normalizeServiceName = (value) => String(value || '')
  .normalize('NFD')
  .replace(/[\u0300-\u036f]/g, '')
  .toLowerCase()
  .replace(/\s+/g, ' ')
  .trim();
// La excepción solicitada corresponde únicamente a esta profesional.
const esRosiEcheverria = (user) => normalizeServiceName(user?.name) === 'rosi echeverria';

/**
 * Importe monetario representado por la columna Pago de una cita: lo FACTURADO (servicios)
 * si la cita tiene ventas y, si no, el valor escrito de siempre. La cita tiene que haber
 * pasado antes por `anotarFacturado` (ver utils/valorFacturado). El adelanto solo cuenta
 * cuando no hay valor acordado: si no, se contaría dos veces una parte del mismo cobro.
 */
const appointmentPaymentValue = (appt) => num(valorDeCita(appt));

/**
 * Base sobre la que una tarifa de Comisiones > Doctores calcula su PORCENTAJE: lo pagado
 * o, si la tarifa dice «sin IVA», lo pagado sin el IVA real de la factura (nov-2026).
 */
const baseDeRegla = (rule, appt) => (rule?.percentWithoutVat
  ? num(valorDeCitaSinIva(appt))
  : appointmentPaymentValue(appt));

// La tarifa por paciente también debe reconocer cada sesión usada, en vez del
// importe total vendido en la primera cita o cero en las siguientes.
const basePacienteConPrepago = (rule, appt, servicios = [], catalogo = null) => {
  if (catalogo && servicios.length) {
    const bases = basesPorServicio(appt, servicios, catalogo, { sinIva: !!rule?.percentWithoutVat });
    return Math.max(0, servicios.reduce((sum, s) => sum + num(bases.get(s.key)), 0));
  }
  let base = baseDeRegla(rule, appt);
  for (const p of Object.values(appt._basesPrepagadas || {})) {
    base += (rule?.percentWithoutVat ? p.sinIva : p.importe)
      - (rule?.percentWithoutVat ? p.ventaEnCitaSinIva : p.ventaEnCita);
  }
  return Math.max(0, base);
};

/**
 * Calcula, sobre la marcha, las comisiones devengadas en un rango de fechas a
 * partir de las citas (asistidas/completadas), ventas y derivaciones, según las
 * reglas activas. Devuelve la lista completa de detalles (sin filtrar) y las
 * reglas. Cada detalle incluye la cuenta contable de la regla (ruleAccount).
 */
async function computeCommissions(clinicId, startDate, endDate, { recommendationsOnly = false } = {}) {
  const rules = await CommissionRule.find({ clinic: clinicId, active: true });
  if (!rules.length) return { rules: [], detail: [] };
  const catalogoExclusiones = await catalogoServicios();

  const appointmentServiceIds = [...new Set(
    rules.filter((r) => r.appointmentService).map((r) => String(r.appointmentService))
  )];
  const appointmentServiceDocs = appointmentServiceIds.length
    ? await AppointmentServiceItem.find({ _id: { $in: appointmentServiceIds } }).select('name').lean()
    : [];
  const appointmentServiceNameById = new Map(
    appointmentServiceDocs.map((s) => [String(s._id), normalizeServiceName(s.name)])
  );
  const matchesAppointmentService = (rule, svc) => {
    if (!rule.appointmentService || svc?.sourceType !== 'appointment') return false;
    const ruleServiceId = String(rule.appointmentService);
    if (svc.appointmentService && String(svc.appointmentService) === ruleServiceId) return true;
    return !svc.appointmentService
      && !!svc.normalizedName
      && svc.normalizedName === appointmentServiceNameById.get(ruleServiceId);
  };

  // Citas asistidas o completadas. El call center devenga al ASISTIR; el doctor /
  // enfermero / admin sólo cuando la cita se COMPLETA (fue atendida).
  const appts = recommendationsOnly ? [] : await Appointment.find({
    clinic: clinicId,
    status: { $in: ['asistida', 'completada'] },
    date: { $gte: startDate, $lte: endDate },
  })
    .populate('doctor', 'name clinics')
    .populate('attendedByNurse', 'name clinics')
    // Los turnos, para pagar a TODOS los que atendieron. `attendedByNurse` es un
    // espejo del último turno de enfermería: con dos enfermeras en un mismo
    // detox, pagar solo por el espejo dejaba a una sin cobrar lo que hizo.
    .populate('turns.user', 'name clinics')
    .populate('createdBy', 'name clinics')
    .populate('patient', 'firstName lastName')
    .populate({ path: 'referral', populate: { path: 'fromDoctor', select: 'name clinics' } });
  // Lo facturado de cada cita (valor de la cita desde la facturación electrónica).
  // Con el IVA del catálogo si alguna tarifa calcula su porcentaje sin IVA.
  await anotarFacturadoComisiones(appts, { ivaCatalogo: rules.some((r) => r.percentWithoutVat) });
  await anotarBasesPrepagadas(appts);

  // Usuarios de la clínica (para targets por rol: admin / marketing).
  const clinicUsers = await User.find({ 'clinics.clinic': clinicId }).select('name clinics');
  const clinicUsersById = new Map(clinicUsers.map((u) => [String(u._id), u]));
  const usersWithRole = (role) =>
    clinicUsers.filter((u) => (u.clinics || []).some((c) => String(c.clinic) === String(clinicId) && c.role === role));
  const adminUsers = usersWithRole('admin');
  const marketingUsers = usersWithRole('marketing');

  // Resolver rol de un usuario en esta clínica
  const roleFor = (u) => {
    if (!u?.clinics) return null;
    const f = u.clinics.find((c) => String(c.clinic) === String(clinicId));
    return f ? f.role : null;
  };

  // Coincidencia de target (personas o rol) entre una regla y un performer.
  const matchTarget = (rule, performer, performerRole) => {
    if (!performer) return false;
    if (rule.targetType === 'user') return ruleUsers(rule).includes(String(performer._id));
    if (rule.role === performerRole) return true;
    // Las especialidades médicas heredan las reglas por rol 'doctor'.
    // 'optica' queda FUERA a propósito: siempre tuvo sus propias reglas y
    // meterla aquí cambiaría lo que ya se está pagando hoy.
    if (rule.role === 'doctor' && DOCTOR_RULE_HEIRS.includes(performerRole)) return true;
    return false;
  };

  /** ¿Este producto entra en la lista de servicios de la regla? (lista vacía = cualquiera). */
  const matchService = (rule, productId) => {
    const svcs = ruleServices(rule);
    return !svcs.length || svcs.includes(String(productId));
  };

  // ¿La cita incluye un servicio que la regla exige? (filtro a nivel de cita).
  const apptHasRuleService = (rule, appt) => {
    const svcs = appt.services || [];
    if (rule.serviceAmounts?.length) {
      return svcs.some((s) => rule.serviceAmounts.some((sa) => String(sa.service) === String(s.product)));
    }
    const permitidos = ruleServices(rule);
    if (permitidos.length) return svcs.some((s) => permitidos.includes(String(s.product)));
    return true;
  };

  // «Solo la primera vez»: se consulta el historial del paciente solo si alguna
  // regla lo pide (ver detectorPrimeraVez).
  const esPrimeraVez = rules.some((r) => r.firstTimeOnly)
    ? await detectorPrimeraVez(appts.filter((a) => a.status === 'completada'), await catalogoServicios())
    : () => true;
  const esAlcance = (rule, scope) => rule.managedFromDoctorCommissions && (rule.doctorCommissionScope || 'service') === scope;

  const detail = [];
  for (const appt of appts) {
    // Una cita de CANJE no genera comisión para nadie (sep-2026): el paciente no
    // pagó, se cambió por otra cosa. Ver también calcularComisionesDoctores.
    if (appt.isCanje || appt.isCortesia) continue;
    const isCompleted = appt.status === 'completada';
    const isAttended = appt.status === 'asistida' || isCompleted;
    const legacyServices = appt.services?.length
      ? appt.services.map((s) => ({
          product: s.product,
          name: s.name,
          price: s.price,
          sourceType: 'product',
        }))
      : [{ product: null, name: '—', price: 0, sourceType: 'product' }];
    const paidValue = appointmentPaymentValue(appt);
    const agendaServices = [];
    const agendaSeen = new Set();
    const addAgendaService = (serviceId, name) => {
      const id = serviceId ? String(serviceId) : '';
      const normalizedName = normalizeServiceName(name);
      const key = id || normalizedName;
      if (!key || agendaSeen.has(key)) return;
      agendaSeen.add(key);
      agendaServices.push({
        appointmentService: id || null,
        normalizedName,
        name: name || '—',
        price: paidValue,
        sourceType: 'appointment',
      });
    };
    if (!tipoSinCobroDelServicio(appt, appt.serviceItem)) addAgendaService(appt.serviceItem, appt.serviceName);
    for (const extra of appt.additionalServices || []) {
      if (!tipoSinCobroDelServicio(appt, extra.serviceItem)) addAgendaService(extra.serviceItem, extra.name);
    }
    const services = [...legacyServices, ...agendaServices];
    const serviciosCita = serviciosDeCita(appt, catalogoExclusiones, { soloCobrables: true });
    const serviciosRosi = serviciosCita;
    // Cada servicio de agenda vale lo pagado por ÉL, no toda la visita (nov-2026, ver basesPorServicio).
    const basesCon = basesPorServicio(appt, serviciosCita, catalogoExclusiones);
    const basesSin = basesPorServicio(appt, serviciosCita, catalogoExclusiones, { sinIva: true });
    for (const svc of agendaServices) {
      const key = normalizeServiceName(svc.name !== '—' ? svc.name : catalogoExclusiones.nombrePorId.get(svc.appointmentService || ''));
      svc.price = basesCon.has(key) ? basesCon.get(key) : paidValue;
      svc.priceSinIva = basesSin.has(key) ? basesSin.get(key) : num(valorDeCitaSinIva(appt));
    }
    const soloExcluidos = (doctor) => !esRosiEcheverria(doctor) && serviciosCita.length > 0 && serviciosCita.every((svc) => servicioExcluido(svc, catalogoExclusiones, doctor?._id));
    const excluidoEnReporte = (svc, doctor) => servicioExcluido({
      id: svc.appointmentService || catalogoExclusiones.idPorNombre.get(svc.normalizedName || normalizeServiceName(svc.name)),
    }, catalogoExclusiones, doctor?._id);
    const esDoctor = (performer) => DOCTOR_LIKE_ROLES.includes(roleFor(performer));
    /**
     * Quién atendió, para pagarle. Se recorren los TURNOS de enfermería y no
     * solo `attendedByNurse`: ese campo es un espejo del último turno, así que
     * en un detox atendido por dos enfermeras la primera se quedaba sin cobrar
     * su parte. Con `Set` por id para no pagar dos veces a quien tuvo dos turnos.
     */
    const enfermeros = (appt.turns || [])
      .filter((t) => t.kind === 'enfermeria' && t.user && t.status === 'completado')
      .map((t) => t.user);
    // Lo mismo con los DOCTORES (oct-2026): `doctor` es el espejo del último, y
    // en una cita «ginecología → medicina general» la primera no cobraba nada.
    const doctoresTurno = (appt.turns || [])
      .filter((t) => t.kind === 'doctor' && t.user && t.status === 'completado')
      .map((t) => t.user);
    const performers = [];
    const vistos = new Set();
    for (const p of [appt.doctor, ...doctoresTurno, appt.attendedByNurse, ...enfermeros]) {
      const id = p && String(p._id || p);
      if (!id || vistos.has(id)) continue;
      vistos.add(id);
      performers.push(p);
    }
    const creator = appt.createdBy;
    const patientName = appt.patient ? `${appt.patient.firstName} ${appt.patient.lastName}` : '—';
    const apptTotal = (appt.services || []).reduce((a, s) => a + num(s.price), 0);

    // ── Comisiones por SERVICIO de la cita (doctor/enfermero atiende; admin) ──
    for (const svc of services) {
      for (const rule of rules) {

        // La regla base por paciente se evalúa una sola vez después de los
        // servicios, donde también se aplica la prioridad anti-doble-pago. Las
        // de derivación, en el bloque de derivaciones.
        if (esAlcance(rule, 'patient') || esAlcance(rule, 'referral')) continue;

        // Filtro de servicio + config de monto.
        let cfg;
        if (rule.appointmentService) {
          if (!matchesAppointmentService(rule, svc)) continue;
          // Tarifa de Comisiones > Doctores: puede cambiar según el horario de la cita.
          cfg = cfgDeRegla(rule, appt);
        } else if (svc.sourceType === 'appointment') {
          // Las reglas generales apuntan a productos de inventario, no al
          // catálogo operativo de Agenda.
          continue;
        } else if (rule.serviceAmounts?.length) {
          cfg = amountConfigFor(rule, svc.product);
          if (!cfg) continue;
        } else {
          if (!matchService(rule, svc.product)) continue;
          cfg = { amountType: rule.amountType || 'fixed', amount: num(rule.amount), percent: num(rule.percent) };
        }

        if (hasTrigger(rule, 'admin_service')) {
          if (rule.patientScope === 'new' && !appt.isFirstVisit) continue;
          if (!inSchedule(rule, appt)) continue;
          if (appt.isCortesia || (svc.appointmentService && tipoSinCobroDelServicio(appt, svc.appointmentService) === 'cortesia')) continue;
          if (!isCompleted) continue;
          const targets =
            rule.targetType === 'user'
              ? ruleUsers(rule).map((id) => clinicUsersById.get(id)).filter(Boolean)
              : adminUsers;
          for (const adm of targets) {
            detail.push({
              userId: String(adm._id), userName: adm.name, userRole: roleFor(adm) || 'admin',
              ruleName: rule.name, ruleId: String(rule._id), ruleAccount: rule.account || null,
              amount: calcAmount(cfg, svc.price), date: appt.date,
              service: svc.name || '—', patient: patientName, source: 'servicio atendido', apptId: String(appt._id),
            });
          }
        }
        // `if` aparte, no `else if`: una regla puede llevar VARIAS condiciones y pagar
        // por las dos (p. ej. al admin por servicio atendido y al doctor que lo atiende).
        if (hasTrigger(rule, 'appointment_performed')) {
          for (const performer of performers) {
            const rosi = esRosiEcheverria(performer);
            if (!isCompleted && !rosi) continue;
            if (!rosi && rule.patientScope === 'new' && !appt.isFirstVisit) continue;
            if (!legacyServiceAllowed(appt, rule)) continue;
            if (appt.isCortesia || (svc.appointmentService && tipoSinCobroDelServicio(appt, svc.appointmentService) === 'cortesia')) continue;
            if (!rosi && (!inSchedule(rule, appt) || (rule.firstTimeOnly && !esPrimeraVez(appt, svc.normalizedName || normalizeServiceName(svc.name))))) continue;
            const performerRole = roleFor(performer);
            if (!matchTarget(rule, performer, performerRole)) continue;
            if (!rosi && esDoctor(performer) && excluidoEnReporte(svc, performer)) continue;
            const key = normalizeServiceName(svc.name !== '—' ? svc.name : catalogoExclusiones.nombrePorId.get(svc.appointmentService || ''));
            const baseRosi = rosi && svc.sourceType === 'appointment'
              ? basesPorServicio(appt, serviciosRosi, catalogoExclusiones, { sinIva: !!rule.percentWithoutVat, paraRosi: true }).get(key) : null;
            detail.push({
              userId: String(performer._id), userName: performer.name, userRole: performerRole,
              ruleName: rule.name, ruleId: String(rule._id), ruleAccount: rule.account || null,
              // Servicio de agenda con tarifa «sin IVA»: el porcentaje va sobre lo pagado sin IVA.
              amount: calcAmount(cfg, baseRosi != null ? baseRosi : (svc.sourceType === 'appointment' && rule.percentWithoutVat ? svc.priceSinIva : svc.price)), date: appt.date,
              service: svc.name || '—', patient: patientName, source: 'cita atendida', apptId: String(appt._id),
            });
          }
        }
      }
    }

    // Comisión BASE POR PACIENTE: se paga una sola vez por cita completada y
    // solamente si para ese doctor no aplica ninguna comisión de servicio en
    // esta misma cita. Así una configuración de servicio reemplaza a la base en
    // vez de sumarse a ella.
    if (isAttended) {
      const patientRules = rules.filter((r) =>
        r.managedFromDoctorCommissions && r.doctorCommissionScope === 'patient'
      );
      for (const performer of performers) {
        const rosi = esRosiEcheverria(performer);
        if (!isCompleted && !rosi) continue;
        const performerRole = roleFor(performer);
        if (esDoctor(performer) && soloExcluidos(performer)) continue;
        const hasSpecificServiceCommission = rules.some((r) =>
          esAlcance(r, 'service')
          && !!r.appointmentService
          && matchTarget(r, performer, performerRole)
          && (rosi || inSchedule(r, appt))
          && agendaServices.some((svc) => (rosi || (!appt.isCortesia && tipoSinCobroDelServicio(appt, svc.appointmentService) !== 'cortesia')) && (rosi || !esDoctor(performer) || !excluidoEnReporte(svc, performer)) && matchesAppointmentService(r, svc))
        );
        if (hasSpecificServiceCommission) continue;

        for (const rule of patientRules) {
          if (!rosi && rule.patientScope === 'new' && !appt.isFirstVisit) continue;
          if ((!rosi && !inSchedule(rule, appt)) || !matchTarget(rule, performer, performerRole)) continue;
          const cfg = cfgDeRegla(rule, appt);
          const base = baseDeRegla(rule, appt);
          detail.push({
            userId: String(performer._id), userName: performer.name, userRole: performerRole,
            ruleName: rule.name, ruleId: String(rule._id), ruleAccount: rule.account || null,
            amount: calcAmount(cfg, base), date: appt.date,
            service: 'Paciente atendido', patient: patientName, source: 'paciente atendido', apptId: String(appt._id),
          });
        }
      }
    }

    // ── Comisión del CALL CENTER: una vez por cita (no por servicio) ──
    if (isAttended && !appt.isCortesia) {
      for (const rule of rules) {
        if (!hasTrigger(rule, 'appointment_created')) continue;
        if (rule.patientScope === 'new' && !appt.isFirstVisit) continue;
        if (!inSchedule(rule, appt)) continue;
        const creatorRole = roleFor(creator);
        if (!matchTarget(rule, creator, creatorRole)) continue;
        if (!apptHasRuleService(rule, appt)) continue;
        // Para % en call center se toma el total de servicios de la cita.
        const cfg = rule.serviceAmounts?.length
          ? amountConfigFor(rule, (appt.services || []).find((s) => rule.serviceAmounts.some((sa) => String(sa.service) === String(s.product)))?.product)
          : { amountType: rule.amountType || 'fixed', amount: num(rule.amount), percent: num(rule.percent) };
        detail.push({
          userId: String(creator._id), userName: creator.name, userRole: creatorRole,
          ruleName: rule.name, ruleId: String(rule._id), ruleAccount: rule.account || null,
          amount: calcAmount(cfg, apptTotal), date: appt.date,
          service: appt.services?.[0]?.name || '—', patient: patientName, source: 'cita agendada', apptId: String(appt._id),
        });
      }
    }

    // ── Tarifa de DERIVACIÓN de Comisiones > Doctores: la del servicio derivado
    // si existe, si no la base del doctor. Sobre lo que pagó el paciente. ──
    if (isAttended && appt.referral?.fromDoctor && (isCompleted || esRosiEcheverria(appt.referral.fromDoctor)) && !soloExcluidos(appt.referral.fromDoctor)) {
      const fromDoc = appt.referral.fromDoctor;
      const rosi = esRosiEcheverria(fromDoc);
      const propias = rules.filter((r) => esAlcance(r, 'referral')
        && String(r.doctorServiceDoctor) === String(fromDoc._id));
      const rule = propias.find((r) => r.appointmentService && agendaServices.some((svc) => (rosi || !excluidoEnReporte(svc, fromDoc)) && matchesAppointmentService(r, svc)))
        || propias.find((r) => !r.appointmentService);
      if (rule) {
        const servicio = rosi && rule.appointmentService && serviciosRosi.find((s) => s.id === String(rule.appointmentService)
          || s.key === appointmentServiceNameById.get(String(rule.appointmentService)));
        const base = servicio ? baseDeServicio(rule, appt, servicio, serviciosRosi, catalogoExclusiones, true) : baseDeRegla(rule, appt);
        detail.push({
          userId: String(fromDoc._id), userName: fromDoc.name, userRole: roleFor(fromDoc),
          ruleName: rule.name, ruleId: String(rule._id), ruleAccount: rule.account || null,
          amount: calcAmount(cfgDeRegla(rule, appt), base), date: appt.date,
          service: appt.serviceName || appt.services?.[0]?.name || '—', patient: patientName, source: 'derivación', apptId: String(appt._id),
        });
      }
    }

    // ── Comisión por DERIVACIÓN: una vez por cita derivada completada ──
    if (isCompleted && !appt.isCortesia && appt.origin === 'referral' && appt.referral?.fromDoctor && !soloExcluidos(appt.referral.fromDoctor)) {
      const fromDoc = appt.referral.fromDoctor;
      const fromRole = roleFor(fromDoc);
      for (const rule of rules) {
        if (!hasTrigger(rule, 'referral') || rule.managedFromDoctorCommissions) continue;
        if (rule.patientScope === 'new' && !appt.isFirstVisit) continue;
        if (!inSchedule(rule, appt)) continue;
        if (!matchTarget(rule, fromDoc, fromRole)) continue;
        if (!apptHasRuleService(rule, appt)) continue;
        const cfg = { amountType: rule.amountType || 'fixed', amount: num(rule.amount), percent: num(rule.percent) };
        detail.push({
          userId: String(fromDoc._id), userName: fromDoc.name, userRole: fromRole,
          ruleName: rule.name, ruleId: String(rule._id), ruleAccount: rule.account || null,
          amount: calcAmount(cfg, apptTotal), date: appt.date,
          service: appt.services?.[0]?.name || '—', patient: patientName, source: 'derivación', apptId: String(appt._id),
        });
      }
    }
  }

  // ─── Comisiones sobre ventas ───
  // trigger 'sale'           -> performer = quien registró la venta (cajero)
  // trigger 'recommendation' -> performer = recomendado por (doctor/enfermero/otro)
  const sales = await Sale.find({
    clinic: clinicId,
    status: { $ne: 'anulada' },
    createdAt: { $gte: startDate, $lte: endDate },
  })
    .populate('createdBy', 'name clinics')
    .populate('recommendedBy', 'name clinics')
    .populate('items.recommendedBy', 'name clinics')
    .populate('patient', 'firstName lastName');
  for (const sale of sales) {
    const patientName = sale.patient
      ? `${sale.patient.firstName || ''} ${sale.patient.lastName || ''}`.trim()
      : sale.clientName || '—';
    for (const it of sale.items || []) {
      for (const rule of rules) {
        // Las tarifas de Comisiones > Enfermería se calculan más abajo, con su propio servicio.
        if (rule.managedFromDoctorCommissions) continue;
        // Una regla puede pagar por vender Y por recomendar: se evalúan las dos.
        const porVenta = hasTrigger(rule, 'sale');
        const porRecomendacion = hasTrigger(rule, 'recommendation');
        if (!porVenta && !porRecomendacion) continue;
        // Filtro de servicio + config de monto.
        let cfg;
        if (rule.serviceAmounts?.length) {
          cfg = amountConfigFor(rule, it.product);
          if (!cfg) continue;
        } else {
          if (!matchService(rule, it.product)) continue;
          cfg = { amountType: rule.amountType || 'fixed', amount: num(rule.amount), percent: num(rule.percent) };
        }
        const qty = num(it.quantity) || 1;
        // Precio que paga el paciente por la línea (incluye impuestos y cantidad).
        const linePaid = num(it.lineTotal) || num(it.subtotal);
        const candidatos = [
          !recommendationsOnly && porVenta && { performer: sale.createdBy, source: 'venta' },
          // Cada línea paga a quien la recomendó (recetas de varios doctores, dic-2026).
          porRecomendacion && { performer: recomendadorDeLinea(sale, it), source: 'recomendación' },
        ].filter(Boolean);
        for (const { performer, source } of candidatos) {
          const performerRole = roleFor(performer);
          if (!matchTarget(rule, performer, performerRole)) continue;
          detail.push({
            userId: String(performer._id), userName: performer.name, userRole: performerRole,
            ruleName: rule.name, ruleId: String(rule._id), ruleAccount: rule.account || null,
            amount: calcAmount(cfg, linePaid, qty),
            date: sale.createdAt, service: it.productName || '—',
            patient: patientName, source, invoiceNumber: sale.saleNumber || '', saleId: String(sale._id), productId: String(it.product),
          });
        }
      }
    }
  }

  // ─── Comisión del MARKETING ligado a un call center ───
  // Depende de las comisiones del call center ya calculadas arriba (source
  // 'cita agendada'). El marketing gana % sobre lo que devengó su agente, o un
  // monto fijo por cada comisión generada por ese agente.
  for (const rule of rules) {
    if (!hasTrigger(rule, 'call_center_commission') || !rule.linkedCallCenter) continue;
    const agentId = String(rule.linkedCallCenter);
    const agentDetails = detail.filter((d) => d.userId === agentId && d.source === 'cita agendada');
    if (!agentDetails.length) continue;
    const base = agentDetails.reduce((a, d) => a + num(d.amount), 0);
    const count = agentDetails.length;
    const amount =
      (rule.amountType || 'fixed') === 'percent'
        ? +((num(rule.percent) / 100) * base).toFixed(2)
        : +(num(rule.amount) * count).toFixed(2);
    if (amount <= 0 && count === 0) continue;
    const agentName = clinicUsersById.get(agentId)?.name || 'Call center';
    const targets =
      rule.targetType === 'user'
        ? ruleUsers(rule).map((id) => clinicUsersById.get(id)).filter(Boolean)
        : marketingUsers;
    for (const t of targets) {
      detail.push({
        userId: String(t._id), userName: t.name, userRole: roleFor(t) || 'marketing',
        ruleName: rule.name, ruleId: String(rule._id), ruleAccount: rule.account || null,
        amount, date: endDate, service: '—',
        patient: `Agente: ${agentName} (${count} comis.)`, source: 'comisión call center',
      });
    }
  }

  // Las tarifas gestionadas de doctores/enfermería usan el mismo cálculo que
  // el resumen, el PDF y los pagos. Contabilizar no puede volver a aplicar la
  // tarifa sobre toda la factura ni perder los servicios complementarios.
  if (rules.some((r) => r.managedFromDoctorCommissions && (!recommendationsOnly || r.doctorCommissionScope === 'recommendation'))) {
    const managedIds = new Set(rules.filter((r) => r.managedFromDoctorCommissions).map((r) => String(r._id)));
    for (let i = detail.length - 1; i >= 0; i -= 1) {
      if (managedIds.has(String(detail[i].ruleId))) detail.splice(i, 1);
    }
    for (const area of recommendationsOnly ? [AREA_ENFERMERIA] : [AREA_DOCTOR, AREA_ENFERMERIA]) {
      const calc = await calcularComisionesDoctores(clinicId, { start: startDate, end: endDate, area, soloRecomendaciones: recommendationsOnly });
      const reglaDe = new Map(calc.reglas.map((r) => [String(r._id), r]));
      for (const l of calc.lineas) {
        const rule = reglaDe.get(l.ruleId);
        const user = calc.doctores.get(l.doctorId);
        detail.push({
          userId: l.doctorId, userName: user?.name || '', userRole: roleFor(user) || (area === AREA_ENFERMERIA ? 'enfermeria' : 'doctor'),
          ruleName: rule?.name || '', ruleId: l.ruleId, ruleAccount: rule?.account || null,
          amount: l.amount, pendingBase: l.pendingBase, date: l.date, service: l.serviceName, patient: l.patient,
          source: l.kind === 'recomendacion' ? 'recomendación' : l.kind === 'derivacion' ? 'derivación realizada' : l.kind === 'paciente' ? 'paciente atendido' : 'cita atendida', apptId: l.apptId,
          ...(l.kind === 'recomendacion' ? { saleId: l.saleId, invoiceNumber: l.saleNumber || '', productId: l.productId } : {}),
        });
      }
    }
  }

  // Nº de factura/venta de las comisiones por cita: se busca la venta ligada a la cita.
  const apptIds = [...new Set(detail.filter((d) => d.apptId && !d.invoiceNumber).map((d) => d.apptId))];
  if (apptIds.length) {
    const apptSales = await Sale.find({ clinic: clinicId, status: { $ne: 'anulada' }, appointment: { $in: apptIds } })
      .select('appointment saleNumber');
    const numByAppt = new Map(apptSales.map((s) => [String(s.appointment), s.saleNumber || '']));
    for (const d of detail) {
      if (d.apptId && !d.invoiceNumber) d.invoiceNumber = numByAppt.get(d.apptId) || '';
    }
  }

  return { rules, detail };
}

/** Agrupa el detalle por usuario y calcula el total. */
function summarize(detail) {
  const byUserMap = {};
  for (const d of detail) {
    if (!byUserMap[d.userId]) byUserMap[d.userId] = { userId: d.userId, userName: d.userName, count: 0, total: 0 };
    byUserMap[d.userId].count += 1;
    byUserMap[d.userId].total += d.amount;
  }
  const byUser = Object.values(byUserMap).sort((a, b) => b.total - a.total);
  const total = detail.reduce((a, d) => a + d.amount, 0);
  return { byUser, total: +total.toFixed(2) };
}

const parseRange = (start, end) => {
  /**
   * 'YYYY-MM-DD' SE LEE EN HORA LOCAL, no con `new Date(v)` a secas.
   *
   * Ese constructor parsea la fecha como medianoche UTC, y en Ecuador (UTC-5)
   * eso cae el DÍA ANTERIOR a las 19:00: al pedir del 7 al 12, el extremo
   * terminaba siendo el 11 a las 19:00 y el día 12 quedaba fuera del filtro.
   * Aquí se construye la fecha por PARTES en el calendario local, y luego se
   * lleva a los extremos del día local (00:00 / 23:59:59.999).
   */
  const dia = (v) => {
    if (!v) return null;
    const m = String(v).match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
    if (m) return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
    return new Date(v);
  };
  const startDate = dia(start) || new Date(Date.now() - 30 * 86400000);
  startDate.setHours(0, 0, 0, 0);
  const endDate = dia(end) || new Date();
  endDate.setHours(23, 59, 59, 999);
  return { startDate, endDate };
};

// ─────────── Reporte de comisiones devengadas ───────────
exports.report = async (req, res) => {
  try {
    const { start, end, user, role: roleFilter } = req.query;
    const { startDate, endDate } = parseRange(start, end);

    const { rules, detail } = await computeCommissions(req.clinicId, startDate, endDate);
    if (!rules.length) return res.json({ rules: 0, byUser: [], detail: [], total: 0 });

    const filtered = user
      ? detail.filter((d) => d.userId === String(user))
      : roleFilter
      ? detail.filter((d) => d.userRole === roleFilter)
      : detail;

    const { byUser, total } = summarize(filtered);

    res.json({
      rules: rules.length,
      byUser,
      pendingBaseCount: new Set(filtered.filter((d) => d.pendingBase).map((d) => d.apptId)).size,
      detail: filtered.sort((a, b) => new Date(b.date) - new Date(a.date)),
      total,
    });
  } catch (e) {
    res.status(500).json({ message: 'Error al calcular comisiones', error: e.message });
  }
};

/**
 * Exporta el detalle de comisiones a Excel con formato (dos hojas: resumen por usuario y
 * detalle con Nº de factura asociada). Mismos filtros que `report` (start/end/user/role).
 */
exports.reportExcel = async (req, res) => {
  try {
    const { start, end, user, role: roleFilter } = req.query;
    const { startDate, endDate } = parseRange(start, end);
    const { detail } = await computeCommissions(req.clinicId, startDate, endDate);
    const filtered = user
      ? detail.filter((d) => d.userId === String(user))
      : roleFilter
      ? detail.filter((d) => d.userRole === roleFilter)
      : detail;
    const { byUser, total } = summarize(filtered);

    const wb = new ExcelJS.Workbook();
    wb.creator = 'Sistema clínica';
    wb.created = new Date();
    const headerFill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF065F46' } };
    const headerFont = { bold: true, color: { argb: 'FFFFFFFF' } };
    const money = '"$"#,##0.00';
    const styleHeader = (ws) => ws.getRow(1).eachCell((c) => {
      c.fill = headerFill; c.font = headerFont;
      c.alignment = { horizontal: 'center', vertical: 'middle' };
      c.border = { bottom: { style: 'thin', color: { argb: 'FFD1D5DB' } } };
    });

    // Hoja 1 — Resumen por usuario
    const s1 = wb.addWorksheet('Resumen por usuario', { views: [{ state: 'frozen', ySplit: 1 }] });
    s1.columns = [
      { header: 'Usuario', key: 'userName', width: 34 },
      { header: 'Comisiones', key: 'count', width: 14 },
      { header: 'Valor ($)', key: 'total', width: 16, style: { numFmt: money } },
    ];
    byUser.forEach((u) => s1.addRow({ userName: u.userName, count: u.count, total: +Number(u.total).toFixed(2) }));
    const t1 = s1.addRow({ userName: 'TOTAL', count: filtered.length, total: +Number(total).toFixed(2) });
    t1.eachCell((c) => { c.font = { bold: true }; });
    styleHeader(s1);

    // Hoja 2 — Detalle (con Nº de factura)
    const s2 = wb.addWorksheet('Detalle', { views: [{ state: 'frozen', ySplit: 1 }] });
    s2.columns = [
      { header: 'Fecha', key: 'date', width: 12, style: { numFmt: 'dd/mm/yyyy' } },
      { header: 'Factura', key: 'invoiceNumber', width: 16 },
      { header: 'Usuario', key: 'userName', width: 28 },
      { header: 'Rol', key: 'role', width: 16 },
      { header: 'Regla', key: 'ruleName', width: 26 },
      { header: 'Servicio', key: 'service', width: 26 },
      { header: 'Paciente', key: 'patient', width: 26 },
      { header: 'Origen', key: 'source', width: 16 },
      { header: 'Valor ($)', key: 'amount', width: 14, style: { numFmt: money } },
    ];
    [...filtered].sort((a, b) => new Date(b.date) - new Date(a.date)).forEach((d) => s2.addRow({
      date: d.date ? new Date(d.date) : null,
      invoiceNumber: d.invoiceNumber || '',
      userName: d.userName,
      role: ROLE_LABELS[d.userRole] || d.userRole || '',
      ruleName: d.ruleName, service: d.service, patient: d.patient, source: d.source,
      amount: +Number(d.amount || 0).toFixed(2),
    }));
    const t2 = s2.addRow({ patient: 'TOTAL', amount: +Number(total).toFixed(2) });
    t2.eachCell((c) => { c.font = { bold: true }; });
    styleHeader(s2);

    const fname = `comisiones_${start || ''}_${end || ''}.xlsx`;
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="${fname}"`);
    await wb.xlsx.write(res);
    res.end();
  } catch (e) {
    res.status(500).json({ message: 'Error al exportar comisiones', error: e.message });
  }
};

// ─────────── Resumen de atenciones por doctor (solo super-admin) ───────────

/** 'a,b,c' → ['a','b','c'] (trim, sin vacíos). */
const parseList = (v) =>
  String(v || '').split(',').map((s) => s.trim()).filter(Boolean);

const ESTADOS_CITA = ['pendiente', 'confirmada', 'asistida', 'no_asistio', 'cancelada', 'completada'];

/**
 * ÁREAS de Comisiones (oct-2026): DOCTORES y ENFERMERÍA. Enfermería es el mismo
 * módulo —tarifas por servicio o por paciente, horarios, «solo la primera vez»,
 * ajustes, pagos por período y PDF— con otra gente: cuenta a los enfermeros por
 * sus turnos de enfermería (`enfermerosQueAtienden`) en vez de a los doctores, y
 * no tiene derivaciones. Las tarifas son las mismas reglas gestionadas, con el
 * enfermero en `doctorServiceDoctor`, así que la contabilización
 * (`computeCommissions`, que ya paga a los enfermeros de los turnos) las lee igual.
 * Las rutas son las de doctores con `area=enfermeria`.
 */
const AREA_DOCTOR = 'doctor';
const AREA_ENFERMERIA = 'enfermeria';
const esEnfermeria = (area) => area === AREA_ENFERMERIA;
const areaDe = (v) => (esEnfermeria(v) ? AREA_ENFERMERIA : AREA_DOCTOR);

/**
 * Query compartida por el resumen por doctor y su detalle de citas.
 *
 * EL DOCTOR SE BUSCA POR SUS TURNOS (oct-2026), no solo por el espejo
 * `doctor`, que es el ÚLTIMO que atendió: en las citas de dos médicos la
 * primera se quedaba sin ninguna cita en Comisiones. Va en `$and` porque trae
 * su propio `$or` (el del servicio también lo usa). `sinDoctor` lo deja fuera:
 * las derivaciones se filtran por QUIEN DERIVÓ, no por quien atendió.
 */
async function construirQueryResumen(req, { sinDoctor = false } = {}) {
  const { start, end, doctor, status, service, clinic } = req.query;
  const { startDate, endDate } = parseRange(start, end);

  const query = { date: { $gte: startDate, $lte: endDate } };
  if (clinic === 'all') {
    // 'all' = todas las sucursales
  } else {
    query.clinic = clinic || req.clinicId;
  }

  // `doctor` es la persona del filtro en las dos áreas. En enfermería siempre se
  // exige un enfermero: sin él, se leerían todas las citas para descartarlas.
  const doctores = parseList(doctor);
  if (esEnfermeria(req.query.area)) query.$and = [filtroCitasConEnfermero(doctores)];
  else if (doctores.length && !sinDoctor) query.$and = [filtroCitasConDoctor(doctores)];

  const estados = parseList(status);
  query.status = { $in: estados.length ? estados : ['asistida', 'completada'] };

  const servicios = parseList(service);
  if (servicios.length) {
    const items = await AppointmentServiceItem.find({ _id: { $in: servicios } }).select('name').lean();
    const nombreDe = new Map(items.map((n) => [String(n._id), n.name]));
    query.$or = servicios.flatMap((id) => [
      { serviceItem: id },
      ...(nombreDe.has(id) ? [{ serviceName: nombreDe.get(id) }] : []),
      { 'services.product': id },
      { 'additionalServices.serviceItem': id },
    ]);
  }

  return { query, estados, startDate, endDate };
}

// ─────────── Núcleo de Comisiones > Doctores ───────────
//
// FUENTE ÚNICA (sep-2026) de lo que gana cada doctor en el módulo del
// superadministrador: el resumen por doctor, el PDF y el registro de pagos
// salen de `calcularComisionesDoctores`. Antes el resumen y el PDF llevaban cada
// uno su propia copia del cálculo, y cualquier regla nueva (primera vez,
// derivaciones, pagado) habría tenido que escribirse dos veces.

const ESTADOS_ATENDIDA = ['asistida', 'completada'];
const esAtendida = (a) => ESTADOS_ATENDIDA.includes(a?.status);
const idDe = (v) => (v ? String(v._id || v) : '');
/**
 * Los doctores a los que se les cuenta esta cita: TODOS los que la atendieron
 * por turno (ver `doctoresDeLaCita`), o solo los del filtro si lo hay. Una cita
 * «ginecología → medicina general» suma una atención a cada una, cada una con
 * sus propias tarifas.
 */
const doctoresQueCuentan = (appt, filtro = [], area = AREA_DOCTOR) =>
  (esEnfermeria(area) ? enfermerosQueAtienden(appt) : doctoresDeLaCita(appt))
    .filter((d) => idDe(d) && (!filtro.length || filtro.includes(idDe(d))));
const nombrePaciente = (p) => (p ? `${p.firstName || ''} ${p.lastName || ''}`.trim() || '—' : '—');
/**
 * El HORARIO de la regla en el que empieza la cita, o null (ver timeBands en el
 * modelo). Rango [inicio, fin): una cita de las 13:00 cae en «13:00–19:00», no en
 * «07:00–13:00». Si dos se solapan manda la primera (al guardar no se permite).
 */
const franjaDeRegla = (rule, appt) => {
  const hora = String(appt?.startTime || '').slice(0, 5);
  if (!hora || !rule?.timeBands?.length) return null;
  return rule.timeBands.find((b) => b.startTime && b.endTime && hora >= b.startTime && hora < b.endTime) || null;
};
const etiquetaFranja = (b) => (b ? `${b.startTime}–${b.endTime}` : '');

/** 'HH:MM' de Ecuador de una fecha. */
const horaEcuador = (d) => new Date(d).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', hour12: false, timeZone: 'America/Guayaquil' });

/**
 * Hora en que ESTE doctor atendió la cita: el inicio de su turno (o su cierre) y, si la cita
 * no tiene turnos con hora, la hora agendada. Es lo que compara «gana desde».
 */
const horaDeAtencion = (appt, doctorId) => {
  const turno = (appt?.turns || []).find((t) => String(t.user?._id || t.user) === String(doctorId) && (t.startedAt || t.completedAt));
  if (turno) return horaEcuador(turno.startedAt || turno.completedAt);
  return String(appt?.startTime || '').slice(0, 5);
};

/** ¿Atendió antes de la hora desde la que la regla paga? (sin hora configurada, nunca). */
const antesDeHora = (rule, appt, doctorId) => {
  if (!rule?.minStartTime) return false;
  const hora = horaDeAtencion(appt, doctorId);
  return !!hora && hora < rule.minStartTime;
};

/** Tarifa que aplica: la del horario de la cita si cae en uno, si no la general. */
const cfgDeRegla = (rule, appt = null) => {
  const src = franjaDeRegla(rule, appt) || rule;
  return { amountType: src.amountType || 'fixed', amount: num(src.amount), percent: num(src.percent) };
};
const ordenCita = (x, y) =>
  (new Date(x.date) - new Date(y.date))
  || String(x.startTime || '').localeCompare(String(y.startTime || ''))
  || String(x._id).localeCompare(String(y._id));

/** Catálogo de servicios de agenda: nombre por id e id por nombre normalizado. */
async function catalogoServicios(selection = null) {
  const filter = selection ? { $or: [
    { _id: { $in: [...new Set(selection.ids.filter(Boolean).map(idDe))] } },
    { name: { $in: [...new Set(selection.names.filter(Boolean))] } },
  ] } : {};
  const items = await AppointmentServiceItem.find(filter).select('name company excludedCommissionDoctors product nursingService').lean();
  const prodIds = [...new Set(items.map((s) => s.product && String(s.product)).filter(Boolean))];
  const prods = prodIds.length ? await Product.find({ _id: { $in: prodIds } }).select('salePrice taxRate taxCategory priceIncludesVat commissionPriceHistory createdAt updatedAt').lean() : [];
  const precioProducto = new Map(prods.filter((p) => p.salePrice != null).map((p) => [String(p._id), p]));
  const precioPorId = new Map(items.filter((s) => s.product && precioProducto.has(String(s.product))).map((s) => [String(s._id), precioProducto.get(String(s.product))]));
  // «Vital Femenino» es el nombre antiguo de agenda del plan. Se usa el precio
  // del producto de su propia empresa solo cuando existe una única coincidencia.
  for (const s of items) {
    if (s.product || !s.company || normalizeServiceName(s.name) !== 'vital femenino') continue;
    const candidatos = items.filter((otro) => String(otro.company || '') === String(s.company)
      && /^plan vital femenino(?:\s*\(|$)/.test(normalizeServiceName(otro.name))
      && otro.product && precioProducto.has(String(otro.product)));
    const productos = new Set(candidatos.map((otro) => String(otro.product)));
    if (productos.size === 1) precioPorId.set(String(s._id), precioProducto.get([...productos][0]));
  }
  return {
    nombrePorId: new Map(items.map((s) => [String(s._id), s.name])),
    nursingById: new Map(items.map((s) => [String(s._id), !!s.nursingService])),
    // Producto de inventario de cada servicio de agenda y su precio de lista: con ellos se
    // reparte el valor de una visita de varios servicios (ver basesPorServicio).
    productoPorId: new Map(items.filter((s) => s.product).map((s) => [String(s._id), String(s.product)])),
    precioPorId,
    idPorNombre: new Map(items.map((s) => [normalizeServiceName(s.name), String(s._id)])),
    excludedDoctorsById: new Map(items.map((s) => [String(s._id), new Set((s.excludedCommissionDoctors || []).map(String))])),
  };
}

/**
 * BASE DE CADA SERVICIO DE UNA VISITA (nov-2026).
 *
 * El porcentaje de una tarifa POR SERVICIO va sobre lo que se pagó por ESE servicio, no
 * sobre toda la visita. Antes se usaba el valor completo de la cita: una visita «ECO 360 +
 * Consulta por seguimiento» de $23 pagaba el 30 % de la consulta sobre los $23 ($6,90), y
 * «Mujer sana 360 + Plan vital femenino» de $58 pagaba el 20 % del plan sobre $58 ($11,60
 * en vez de $5,80). Con un solo servicio no cambia nada.
 *
 * Para Rosi, antes de la facturación electrónica y en citas posteriores sin venta ni valor,
 * se usa el precio de inventario de cada servicio. Después, con factura, se usa la línea
 * facturada del producto de cada servicio; lo que no se
 * puede emparejar con una línea (y las citas sin factura, con el valor escrito) se reparte
 * por el precio de lista de cada servicio o, si alguno no tiene precio, a partes iguales.
 *
 * Devuelve Map<svc.key, base> sobre la base de la regla (con o sin IVA).
 */
const basesPorServicio = (appt, servicios, catalogo, { sinIva = false, paraRosi = false } = {}) => {
  const total = num(sinIva ? valorDeCitaSinIva(appt) : valorDeCita(appt));
  const out = new Map();
  // Las fechas de la agenda son fechas de calendario almacenadas en UTC.
  const dia = new Date(appt.date).toISOString().slice(0, 10);
  const historica = paraRosi && (dia <= '2026-10-29'
    || (!(appt?._facturado?.ventas > 0) && valorDeCita(appt) == null));
  const todos = serviciosDeCita(appt, catalogo);
  const tienePlan = todos.some((s) => /\bplan vital (?:femenino|masculino)\b/.test(s.key));
  const precioDe = (s) => {
    const p = s.id && catalogo.precioPorId?.get(s.id);
    const bioConPlan = paraRosi && tienePlan && /\bbio[\s-]*scan+er\b/.test(s.key);
    if (!p && !bioConPlan) return null;
    const precio = bioConPlan ? 15 : Number(p.salePrice);
    const tasa = p && !['IVA_0', 'EXENTO', 'NO_OBJETO'].includes(p.taxCategory) ? Number(p.taxRate) || 0 : 0;
    return sinIva && p?.priceIncludesVat !== false && tasa > 0
      ? +(precio / (1 + tasa / 100)).toFixed(2) : precio;
  };
  // Una sesión usada tiene su propia parte de la venta original, incluso cuando
  // esa venta se hizo en esta misma cita. No volver a atribuirle el paquete entero.
  for (const s of servicios) {
    const producto = s.id && catalogo.productoPorId.get(s.id);
    const prepago = producto && appt._basesPrepagadas?.[producto];
    if (prepago) out.set(s.key, sinIva ? prepago.sinIva : prepago.importe);
  }
  if (historica) {
    const precios = servicios.map(precioDe);
    // Una cita antigua sin vínculo con inventario conserva el cálculo anterior.
    if (historica && precios.every((p) => p != null)) {
      servicios.forEach((s, i) => { if (!out.has(s.key)) out.set(s.key, precios[i]); });
      return out;
    }
    // No se pierde el precio conocido si otro servicio antiguo carece de vínculo.
    servicios.forEach((s, i) => {
      if (precios[i] != null && !out.has(s.key)) out.set(s.key, precios[i]);
    });
  }
  // Aun con un solo servicio, la factura puede incluir otros procedimientos o
  // exámenes. Su porcentaje usa únicamente su línea, no el total de la factura.
  if (servicios.length === 1 && appt._facturado?.ventas > 0) {
    const s = servicios[0];
    const producto = s.id && catalogo.productoPorId.get(s.id);
    const linea = producto && appt._facturado.porProducto?.[producto];
    if (linea && !out.has(s.key)) out.set(s.key, sinIva ? linea.sinIva : linea.importe);
  }
  if (servicios.length <= 1) {
    for (const s of servicios) if (!out.has(s.key)) out.set(s.key, paraRosi && precioDe(s) != null && tienePlan && /\bbio[\s-]*scan+er\b/.test(s.key) ? precioDe(s) : total);
    return out;
  }
  const fact = appt?._facturado;
  const lineas = fact?.ventas > 0 ? (fact.porProducto || {}) : null;
  let restante = total;
  const sinLinea = [];
  const usados = new Set();
  for (const s of servicios) {
    const prod = s.id && catalogo.productoPorId?.get(s.id);
    if (out.has(s.key)) {
      // Una venta del paquete en esta cita ya está incluida íntegra en total.
      const original = prod && appt._basesPrepagadas?.[prod];
      restante -= (sinIva ? original?.ventaEnCitaSinIva : original?.ventaEnCita) || 0;
      continue;
    }
    const linea = lineas && prod && !usados.has(prod) ? lineas[prod] : null;
    if (paraRosi && tienePlan && /\bbio[\s-]*scan+er\b/.test(s.key)) {
      const v = precioDe(s);
      out.set(s.key, v);
      restante -= v;
      if (prod && linea) usados.add(prod);
      continue;
    }
    if (linea) {
      usados.add(prod);
      const v = num(sinIva ? linea.sinIva : linea.importe);
      out.set(s.key, v);
      restante -= v;
    } else sinLinea.push(s);
  }
  restante = Math.max(0, restante);
  if (sinLinea.length) {
    const pesos = sinLinea.map((s) => Number(s.id && catalogo.precioPorId?.get(s.id)?.salePrice) || 0);
    const suma = pesos.reduce((a, b) => a + b, 0);
    const conPrecio = pesos.every((p) => p > 0);
    sinLinea.forEach((s, i) => {
      const parte = conPrecio && suma > 0 ? pesos[i] / suma : 1 / sinLinea.length;
      out.set(s.key, +(restante * parte).toFixed(2));
    });
  }
  return out;
};

/** Vincula usos registrados con el importe unitario realmente vendido. */
async function anotarBasesPrepagadas(appts) {
  const ids = appts.map((a) => a._id);
  if (!ids.length) return;
  const paquetes = await PrepaidService.find({ status: 'activo', 'uses.appointment': { $in: ids } }).lean();
  const conciliaciones = await CommissionPrepaidAllocation.find({ appointment: { $in: ids } }).lean();
  if (!paquetes.length && !conciliaciones.length) return;
  const ventas = await Sale.find({ _id: { $in: [...paquetes.map((p) => p.sale), ...conciliaciones.map((p) => p.sale)] }, status: 'completada' }).lean();
  const ventaPorId = new Map(ventas.map((v) => [idDe(v), v]));
  const porCita = new Map(appts.map((a) => [idDe(a), a]));
  for (const p of paquetes) {
    const venta = ventaPorId.get(idDe(p.sale));
    // Los programas con varios servicios no tienen un reparto monetario guardado.
    // No se inventa un precio para ellos.
    if (!venta || p.program) continue;
    const items = (venta.items || []).filter((i) => idDe(i.product) === idDe(p.product) && i.prepaid);
    const cantidad = items.reduce((n, i) => n + num(i.quantity), 0);
    if (!cantidad) continue;
    const importe = items.reduce((n, i) => n + (i.lineTotal != null ? num(i.lineTotal) : num(i.unitPrice) * num(i.quantity) - num(i.discount)), 0);
    const iva = items.reduce((n, i) => n + num(i.taxAmount), 0);
    for (const uso of p.uses || []) {
      const a = porCita.get(idDe(uso.appointment));
      if (!a) continue;
      a._basesPrepagadas ||= {};
      const anterior = a._basesPrepagadas[idDe(p.product)] || { importe: 0, sinIva: 0, ventaEnCita: 0, ventaEnCitaSinIva: 0 };
      anterior.importe += importe / cantidad;
      anterior.sinIva += Math.max(0, importe - iva) / cantidad;
      if (idDe(venta.appointment) === idDe(a)) {
        anterior.ventaEnCita = importe;
        anterior.ventaEnCitaSinIva = Math.max(0, importe - iva);
      }
      a._basesPrepagadas[idDe(p.product)] = anterior;
    }
  }
  for (const c of conciliaciones) {
    const a = porCita.get(idDe(c.appointment));
    const venta = ventaPorId.get(idDe(c.sale));
    if (!a || !venta || idDe(venta.patient) !== idDe(a.patient)) continue;
    const productos = (venta.items || []).filter((i) => idDe(i.product) === idDe(c.product));
    const cantidad = productos.reduce((n, i) => n + num(i.quantity), 0);
    if (!cantidad || !productos.length) continue;
    const importe = productos.reduce((n, i) => n + (i.lineTotal != null ? num(i.lineTotal) : num(i.unitPrice) * num(i.quantity) - num(i.discount)), 0);
    const iva = productos.reduce((n, i) => n + num(i.taxAmount), 0);
    a._basesPrepagadas ||= {};
    // Un uso operativo ya vinculado tiene prioridad; no contar la sesión dos veces.
    if (!a._basesPrepagadas[idDe(c.product)]) a._basesPrepagadas[idDe(c.product)] = {
      importe: importe / cantidad, sinIva: Math.max(0, importe - iva) / cantidad,
      ventaEnCita: 0, ventaEnCitaSinIva: 0,
    };
  }
}

/** Base del porcentaje de la tarifa `rule` para el servicio `svc` de la cita. */
const baseDeServicio = (rule, appt, svc, servicios, catalogo, paraRosi = false) => {
  return num(basesPorServicio(appt, servicios, catalogo, { sinIva: !!rule?.percentWithoutVat, paraRosi }).get(svc.key));
};

const servicioExcluido = (svc, catalogo, doctorId) => !!svc.id && !!doctorId && !!catalogo.excludedDoctorsById.get(String(svc.id))?.has(String(doctorId));

/**
 * Servicios de agenda de una cita, sin repetir: el principal, los adicionales y
 * los productos antiguos (por nombre). `key` es el nombre normalizado —con él se
 * compara entre sucursales, donde el mismo servicio tiene ids distintos— e `id`
 * el del catálogo cuando se puede saber (las citas viejas solo guardaron el
 * nombre y se vinculan por él).
 */
const serviciosDeCita = (appt, catalogo, { soloCobrables = false } = {}) => {
  /**
   * `soloCobrables` (oct-2026): para PAGAR comisiones se saltan los servicios
   * que fueron canje/cortesía por su cuenta en una visita que sí se cobró. Para
   * saber si es la primera vez del paciente NO: el servicio se recibió igual.
   */
  const cobra = (id) => !soloCobrables || !tipoSinCobroDelServicio(appt, id);
  const lista = [
    ...(cobra(appt.serviceItem) ? [{ id: appt.serviceItem ? idDe(appt.serviceItem) : null, name: appt.serviceName }] : []),
    ...(appt.additionalServices || [])
      .filter((s) => cobra(s.serviceItem))
      .map((s) => ({ id: s.serviceItem ? idDe(s.serviceItem) : null, name: s.name })),
    ...(appt.services || []).map((s) => ({ id: catalogo.idPorNombre.get(normalizeServiceName(s.name)) || null, name: s.name }))
      .filter((s) => cobra(s.id)),
  ];
  const out = [];
  const vistos = new Set();
  for (const s of lista) {
    const name = s.name || (s.id && catalogo.nombrePorId.get(s.id)) || '';
    const key = normalizeServiceName(name);
    if (!key || vistos.has(key)) continue;
    vistos.add(key);
    out.push({ id: s.id || catalogo.idPorNombre.get(key) || null, name, key });
  }
  return out;
};

/**
 * ¿Es la PRIMERA VEZ que el paciente recibe este servicio en esta cita?
 *
 * Se mira TODO su historial atendido (asistida/completada) hasta la cita más
 * reciente que se consulta, en cualquier sucursal y con cualquier doctor: si ya
 * se hizo el servicio antes, esta cita no es la primera aunque cambie de sede o
 * de profesional. Las citas canceladas o a las que no vino no cuentan: no
 * recibió el tratamiento.
 */
async function detectorPrimeraVez(citas, catalogo) {
  const pacientes = [...new Set(citas.map((a) => idDe(a.patient)).filter(Boolean))];
  if (!pacientes.length) return () => true;
  const hasta = new Date(Math.max(...citas.map((a) => new Date(a.date).getTime())));
  const historial = await Appointment.find({
    patient: { $in: pacientes },
    status: { $in: ESTADOS_ATENDIDA },
    date: { $lte: hasta },
  })
    .select('patient date startTime serviceItem serviceName additionalServices services')
    .lean();
  historial.sort(ordenCita);
  const primera = new Map();
  for (const a of historial) {
    const pid = idDe(a.patient);
    for (const s of serviciosDeCita(a, catalogo)) {
      const k = `${pid}|${s.key}`;
      if (!primera.has(k)) primera.set(k, String(a._id));
    }
  }
  return (appt, key) => {
    const first = primera.get(`${idDe(appt.patient)}|${key}`);
    return !first || first === String(appt._id);
  };
}

const RANGO_DERIVADA = { completada: 5, asistida: 5, confirmada: 4, pendiente: 4, no_asistio: 2, cancelada: 1 };
const estadoDerivada = (cita) => {
  if (!cita) return 'sin_agendar';
  if (esAtendida(cita)) return 'realizada';
  if (cita.status === 'no_asistio') return 'no_asistio';
  if (cita.status === 'cancelada') return 'cancelada';
  return 'agendada';
};
// El vocabulario de la colección Referral, para las pantallas que ya lo usan.
const ESTADO_REFERRAL = { realizada: 'atendida', agendada: 'agendada', sin_agendar: 'pendiente', cancelada: 'cancelada', no_asistio: 'cancelada' };

/**
 * DERIVACIONES QUE INDICARON LOS DOCTORES en estas citas, y si el paciente se
 * las realizó.
 *
 * El doctor deriva desde su seguimiento escogiendo un servicio de la agenda
 * (recetaItems con `isService` + `serviceItem`); mostrador agenda después la cita
 * derivada, que guarda `derivationSource` = la cita donde se indicó. Hasta que
 * mostrador la agenda NO existe registro en Referral, así que la lista sale de
 * los seguimientos: es la única forma de ver las derivaciones que el paciente
 * nunca se hizo.
 *
 * Una fila por (cita de origen, servicio derivado) con la mejor cita derivada
 * encontrada: realizada > agendada > no asistió > cancelada.
 */
async function derivacionesIndicadas(appts, catalogo) {
  if (!appts.length) return [];
  const origenDe = new Map(); // followUp → { appt, user }
  for (const a of appts) {
    for (const t of a.turns || []) {
      if (t.followUp) origenDe.set(String(t.followUp), { appt: a, user: t.user || a.doctor });
    }
  }
  const followUpIds = [...origenDe.keys()].map((id) => new mongoose.Types.ObjectId(id));
  const [partes, derivadas] = await Promise.all([
    followUpIds.length
      ? ClinicalRecord.aggregate([
          { $match: { 'followUps._id': { $in: followUpIds } } },
          { $unwind: '$followUps' },
          { $match: { 'followUps._id': { $in: followUpIds } } },
          {
            $project: {
              id: '$followUps._id',
              fecha: { $ifNull: ['$followUps.fecha', '$followUps.createdAt'] },
              items: {
                $filter: {
                  input: { $ifNull: ['$followUps.recetaItems', []] },
                  as: 'it',
                  cond: { $and: [{ $eq: ['$$it.isService', true] }, { $ne: [{ $ifNull: ['$$it.serviceItem', null] }, null] }] },
                },
              },
            },
          },
        ])
      : [],
    Appointment.find({ derivationSource: { $in: appts.map((a) => a._id) } })
      .select('derivationSource serviceItem serviceName status date startTime clinic doctor')
      .populate('doctor', 'name')
      .populate('clinic', 'name nombreComercial')
      .lean(),
  ]);

  const derivadasDe = new Map();
  for (const d of derivadas) {
    const k = String(d.derivationSource);
    if (!derivadasDe.has(k)) derivadasDe.set(k, []);
    derivadasDe.get(k).push(d);
  }
  const resumenCita = (c) => (c ? {
    id: String(c._id),
    date: c.date,
    startTime: c.startTime || '',
    status: c.status,
    doctor: c.doctor?.name || '',
    clinic: c.clinic?.nombreComercial || c.clinic?.name || '',
  } : null);

  const filas = [];
  const usadas = new Set();
  const fila = (origen, user, name, serviceItem, fecha, cita) => {
    const estado = estadoDerivada(cita);
    filas.push({
      id: `${origen._id}|${serviceItem || normalizeServiceName(name)}`,
      originAppointment: String(origen._id),
      originDate: origen.date,
      fromDoctorId: idDe(user),
      fromDoctor: user?.name || origen.doctor?.name || '',
      patientId: idDe(origen.patient),
      patient: nombrePaciente(origen.patient),
      serviceItem: serviceItem || null,
      service: name || '—',
      date: fecha || origen.date,
      estado,
      status: ESTADO_REFERRAL[estado],
      cita: resumenCita(cita),
    });
  };

  for (const p of partes) {
    const origen = origenDe.get(String(p.id));
    if (!origen) continue;
    const candidatas = derivadasDe.get(String(origen.appt._id)) || [];
    const vistos = new Set();
    for (const it of p.items || []) {
      const sid = String(it.serviceItem);
      if (vistos.has(sid)) continue;
      vistos.add(sid);
      const name = it.name || catalogo.nombrePorId.get(sid) || '';
      const key = normalizeServiceName(name);
      const mejor = candidatas
        .filter((c) => idDe(c.serviceItem) === sid || normalizeServiceName(c.serviceName) === key)
        .sort((a, b) => (RANGO_DERIVADA[b.status] || 0) - (RANGO_DERIVADA[a.status] || 0))[0] || null;
      candidatas
        .filter((c) => idDe(c.serviceItem) === sid || normalizeServiceName(c.serviceName) === key)
        .forEach((c) => usadas.add(String(c._id)));
      fila(origen.appt, origen.user, name, sid, p.fecha, mejor);
    }
  }
  // Citas derivadas cuya indicación no está en un seguimiento (o se borró de él):
  // también son derivaciones de esa cita y se enseñan.
  const apptPorId = new Map(appts.map((a) => [String(a._id), a]));
  for (const d of derivadas) {
    if (usadas.has(String(d._id))) continue;
    const origen = apptPorId.get(String(d.derivationSource));
    if (!origen) continue;
    fila(origen, origen.doctor, d.serviceName || catalogo.nombrePorId.get(idDe(d.serviceItem)) || '', idDe(d.serviceItem) || null, origen.date, d);
  }
  return filas;
}

/**
 * Calcula lo que ganó cada doctor con los filtros de la pantalla (`params` =
 * start/end/clinic/doctor/status/service, como en la query del resumen).
 *
 * Una LÍNEA por comisión:
 *   · servicio   → tarifa del doctor por un servicio de su cita (prioritaria);
 *                  con «solo primera vez», vale 0 cuando el paciente ya lo había
 *                  recibido antes (`repetida`).
 *   · paciente   → tarifa base por paciente, solo si la cita no pagó por servicio.
 *   · derivacion → el doctor DERIVÓ y la cita derivada se REALIZÓ en el período
 *                  (la fecha es la de la cita derivada: se gana cuando el
 *                  paciente se la hace, no cuando se indica).
 * Cada línea dice si ya está PAGADA (cae dentro de un pago del doctor).
 *
 * Con `params.area = 'enfermeria'` calcula lo de los ENFERMEROS (ver AREA_ENFERMERIA):
 * las mismas líneas por servicio y por paciente, sin derivaciones.
 */
async function calcularComisionesDoctores(clinicIdSesion, params = {}) {
  const { query, estados, startDate, endDate } = await construirQueryResumen({ query: params, clinicId: clinicIdSesion });
  const doctoresFiltro = parseList(params.doctor);
  const area = areaDe(params.area);

  // `soloRecomendaciones`: sin las citas, que son lo caro (listado de servicios recomendados).
  const POP_DOCTOR = 'name specialty clinics worksInAllClinics companies active';
  const appts = params.soloRecomendaciones ? [] : await Appointment.find(query)
    .select('date startTime status clinic patient doctor turns attendedByNurse serviceItem serviceName additionalServices services serviceAttendants agreedValue advancePayment advanceAmount isCanje isCortesia noChargeServices')
    .populate('doctor', POP_DOCTOR)
    .populate('clinic', 'name nombreComercial')
    .populate('patient', 'firstName lastName')
    // Con los mismos campos que el espejo: el doctor de un turno es una fila
    // del resumen igual que él (nombre, rol en la sede, activo).
    .populate('turns.user', POP_DOCTOR)
    .populate('attendedByNurse', POP_DOCTOR)
    .sort({ date: 1, startTime: 1 })
    .lean();

  // Citas DERIVADAS realizadas en el período. No se filtran por su doctor (el que
  // atendió es otro) sino por QUIEN DERIVÓ; los estados son siempre los de una
  // cita realizada, que es lo único que devenga una derivación.
  const { query: qSinDoctor } = await construirQueryResumen({ query: params, clinicId: clinicIdSesion }, { sinDoctor: true });
  const qDerivadas = { ...qSinDoctor, status: { $in: ESTADOS_ATENDIDA }, referral: { $ne: null } };
  // Restrict referrals at the database rather than loading every doctor's referrals.
  if (doctoresFiltro.length && !esEnfermeria(area)) {
    qDerivadas.referral = { $in: await Referral.find({ fromDoctor: { $in: doctoresFiltro } }).distinct('_id') };
  }
  const derivadas = esEnfermeria(area) ? [] : (await Appointment.find(qDerivadas)
    .select('date startTime status clinic patient doctor turns referral serviceItem serviceName additionalServices services serviceAttendants agreedValue advancePayment advanceAmount isCanje isCortesia noChargeServices')
    .populate({ path: 'referral', select: 'fromDoctor', populate: { path: 'fromDoctor', select: POP_DOCTOR } })
    .populate('doctor', 'name')
    .populate('clinic', 'name nombreComercial')
    .populate('patient', 'firstName lastName')
    .sort({ date: 1, startTime: 1 })
    .lean())
    .filter((a) => a.referral?.fromDoctor?._id
      && (!doctoresFiltro.length || doctoresFiltro.includes(String(a.referral.fromDoctor._id))));
  // Valor de cada cita = lo facturado (o lo escrito en las anteriores a la facturación).
  // `ivaCatalogo`: las tarifas «sin IVA» necesitan el IVA de las citas sin factura.
  // Billing reconciliation is only needed by nursing and the pending Rosi policy.
  const legacyAppointments = esEnfermeria(area) ? [...appts, ...derivadas]
    : [...appts, ...derivadas].filter((a) => doctoresQueCuentan(a, [], area).some(esRosiEcheverria) || esRosiEcheverria(a.referral?.fromDoctor));
  if (legacyAppointments.length) {
    await anotarFacturadoComisiones(legacyAppointments, { ivaCatalogo: true });
    await anotarBasesPrepagadas(legacyAppointments);
  }

  const doctores = new Map();
  for (const a of appts) {
    for (const d of doctoresQueCuentan(a, doctoresFiltro, area)) if (d?._id) doctores.set(String(d._id), d);
  }
  for (const a of derivadas) {
    const d = a.referral.fromDoctor;
    if (!doctores.has(String(d._id))) doctores.set(String(d._id), d);
  }
  // Lo que vendió cada enfermero («Recomendado por»), aunque no atendiera ninguna cita.
  const { lineasRecomendadas, esElServicio } = require('../services/nursingRecommendations');
  const recomendadas = !esEnfermeria(area) ? [] : await lineasRecomendadas({
    clinicFilter: query.clinic ? { clinic: query.clinic } : {}, start: startDate, end: endDate,
    selected: doctoresFiltro, services: parseList(params.service),
  });
  for (const r of recomendadas) if (!doctores.has(r.nurseId)) doctores.set(r.nurseId, r.user);
  // Configuration must be editable even when a doctor had no appointments.
  if (doctoresFiltro.length) {
    const selected = await User.find({ _id: { $in: doctoresFiltro } }).select(POP_DOCTOR).lean();
    for (const d of selected) doctores.set(String(d._id), d);
  }
  const doctorIds = [...doctores.keys()];
  const clinicIds = [...new Set([...appts, ...derivadas].map((a) => idDe(a.clinic)).filter(Boolean))];

  const [reglas, ajustes, pagos, correccionesBase] = await Promise.all([
    /**
     * TODAS las tarifas del doctor, no solo las de las sucursales con citas en
     * el período (oct-2026): si una sede no tiene tarifa para un servicio, se
     * usa la que el doctor tiene para ese servicio en otra (ver `reglaParaCita`).
     */
    doctorIds.length
      ? CommissionRule.find({
          managedFromDoctorCommissions: true,
          active: true,
          doctorServiceDoctor: { $in: doctorIds },
        }).lean()
      : [],
    // Ajustes manuales del período: comisiones que el sistema no contabilizó
    // correctamente y se corrigen a mano (valor + observación).
    CommissionAdjustment.find({ clinic: clinicIdSesion, start: { $lte: endDate }, end: { $gte: startDate } })
      .populate('createdBy', 'name')
      .sort({ createdAt: -1 })
      .lean(),
    doctorIds.length
      ? CommissionPayout.find({ doctor: { $in: doctorIds }, start: { $lte: endDate }, end: { $gte: startDate } })
          .populate('createdBy', 'name')
          .sort({ start: 1 })
          .lean()
      : [],
    doctorIds.length ? CommissionBaseOverride.find({ appointment: { $in: appts.map((a) => a._id) }, doctor: { $in: doctorIds } }).lean() : [],
  ]);
  const relevantAppointments = [...appts, ...derivadas];
  const catalogo = await catalogoServicios(legacyAppointments.length ? null : {
    ids: [...reglas.map((r) => r.appointmentService), ...relevantAppointments.flatMap((a) => [a.serviceItem, ...(a.additionalServices || []).map((s) => s.serviceItem)])],
    names: relevantAppointments.flatMap((a) => [a.serviceName, ...(a.additionalServices || []).map((s) => s.name), ...(a.services || []).map((s) => s.name)]),
  });
  const baseCorregida = new Map(correccionesBase.map((c) => [`${idDe(c.appointment)}|${idDe(c.doctor)}`, c.base]));

  const reglasDe = (doctorId, scope, clinicId) => reglas.filter((r) =>
    String(r.doctorServiceDoctor) === doctorId
    && (r.doctorCommissionScope || 'service') === scope
    && (!clinicId || String(r.clinic) === clinicId));
  // La tarifa de un servicio: por id exacto, o por nombre (el mismo servicio
  // tiene otro id en otra sucursal y las citas viejas solo guardaron el nombre).
  const reglaDeServicio = (lista, svc) =>
    lista.find((r) => r.appointmentService && svc.id && String(r.appointmentService) === svc.id)
    || lista.find((r) => r.appointmentService
      && normalizeServiceName(catalogo.nombrePorId.get(String(r.appointmentService))) === svc.key);
  /**
   * LA TARIFA DEL DOCTOR NO SE QUEDA EN UNA SUCURSAL (oct-2026).
   *
   * Las tarifas se guardaban solo en las sedes donde el servicio tuvo citas el
   * período en que se definieron. Cuando el doctor empezaba a atender ese
   * servicio en otra sede, ahí no había tarifa y esas citas sumaban $0 en
   * silencio (Dr. Orces: 9 de 13 «Consulta y terapia neurofocal» en
   * Laboratorio). Ahora: la tarifa de ESA sucursal si la tiene; si no, la que
   * el doctor tenga para el mismo servicio en otra.
   */
  const reglaServicioParaCita = (doctorId, clinicId, svc) =>
    reglaDeServicio(reglasDe(doctorId, 'service', clinicId), svc)
    || reglaDeServicio(reglasDe(doctorId, 'service'), svc);
  const reglaBaseParaCita = (doctorId, scope, clinicId) =>
    reglasDe(doctorId, scope, clinicId).find((r) => !r.appointmentService)
    || reglasDe(doctorId, scope).find((r) => !r.appointmentService)
    || null;

  const pagosPorDoctor = new Map();
  for (const p of pagos) {
    const did = String(p.doctor);
    if (!pagosPorDoctor.has(did)) pagosPorDoctor.set(did, []);
    pagosPorDoctor.get(did).push(p);
  }
  const pagoQueCubre = (doctorId, clinicId, date) => {
    const t = new Date(date).getTime();
    return (pagosPorDoctor.get(doctorId) || []).find((p) =>
      t >= new Date(p.start).getTime() && t <= new Date(p.end).getTime()
      && (!(p.clinics || []).length || p.clinics.map(String).includes(clinicId))) || null;
  };

  const hayPrimeraVez = reglas.some((r) => r.firstTimeOnly);
  const esPrimeraVez = hayPrimeraVez
    ? await detectorPrimeraVez(appts.filter(esAtendida), catalogo)
    : () => true;

  const lineas = [];
  const apptDe = new Map([...appts, ...derivadas].map((a) => [String(a._id), a]));
  const ruleDe = new Map(reglas.map((r) => [String(r._id), r]));
  const usedPaidLines = new Set();
  const agregar = (l) => {
    const pago = pagoQueCubre(l.doctorId, l.clinicId, l.date);
    const apt = apptDe.get(l.apptId);
    const cfg = cfgDeRegla(ruleDe.get(l.ruleId) || {}, apt);
    const services = apt ? serviciosDeCita(apt, catalogo, { soloCobrables: true }) : [];
    const gratuitas = services.length && services.every((s) => catalogo.precioPorId.get(s.id)?.salePrice === 0);
    const corregida = l.kind === 'paciente' && baseCorregida.has(`${l.apptId}|${l.doctorId}`);
    const pendingBase = l.calculationSource === 'inventory' ? !!l.priceIssue : !corregida && !gratuitas && cfg.amountType === 'percent' && cfg.percent > 0
      && !l.repetida && !l.antesDeHora && apt
      && !Object.keys(apt._basesPrepagadas || {}).length
      && (valorDeCita(apt) == null || (!(apt._facturado?.ventas > 0) && apt.agreedValue == null && apt.advancePayment === 'abono'));
    const candidates = (pago?.lines || []).map((v, index) => ({ v, index })).filter(({ v, index }) =>
      (l.saleId ? idDe(v.sale) === l.saleId : idDe(v.appointment) === l.apptId) && v.kind === l.kind && !usedPaidLines.has(`${pago._id}|${index}`));
    const frozen = candidates.find(({ v }) => v.ruleId && idDe(v.ruleId) === l.ruleId)
      || candidates.find(({ v }) => v.serviceName === l.serviceName || v.concept?.endsWith(` · ${l.serviceName}`))
      || (l.kind === 'paciente' && candidates.length === 1 ? candidates[0] : null);
    // A payment freezes its lines; later configuration must not create new
    // supposedly-paid commissions inside an already liquidated period.
    if (pago && !frozen) return null;
    if (frozen) usedPaidLines.add(`${pago._id}|${frozen.index}`);
    const linea = { ...l, percent: l.percent ?? (cfg.amountType === 'percent' ? cfg.percent : null), ...(frozen ? {
      base: frozen.v.base ?? l.base, percent: frozen.v.percent ?? l.percent ?? (cfg.amountType === 'percent' ? cfg.percent : null),
      inventoryPrice: frozen.v.inventoryPrice, priceValidFrom: frozen.v.priceValidFrom, priceIssue: '',
    } : {}), pendingBase: frozen ? false : !!pendingBase, amount: +num(frozen ? frozen.v.amount : l.amount).toFixed(2),
    pagada: !!pago, payoutId: pago ? String(pago._id) : null };
    lineas.push(linea);
    return linea;
  };

  for (const appt of appts) {
    // Canje: no genera comisión, ni por servicio ni por paciente (un valor fijo
    // la habría pagado igual aunque la cita valga $0).
    if (!esAtendida(appt) || appt.isCanje || appt.isCortesia) continue;
    const clinicId = idDe(appt.clinic);
    const pagado = appointmentPaymentValue(appt);
    // Cada doctor que atendió la cita cobra con SUS tarifas (no solo el último).
    for (const doc of doctoresQueCuentan(appt, doctoresFiltro, area)) {
      const rosi = area === 'doctor' && esRosiEcheverria(doc);
      const doctorId = idDe(doc);
      const comun = {
        doctorId, apptId: String(appt._id), date: appt.date, clinicId,
        patient: nombrePaciente(appt.patient), base: pagado,
      };
      let cubierta = false;
      const sinTarifa = [];
      const servicios = serviciosDeCita(appt, catalogo, { soloCobrables: true });
      const propios = area === 'doctor' && !rosi ? servicesForDoctor(appt, doctorId, servicios, {
        catalog: catalogo, hasServiceRule: (svc) => !!reglaServicioParaCita(doctorId, clinicId, svc),
      }) : servicios;
      const permitidos = area === 'doctor' && !rosi ? propios.filter((svc) => !servicioExcluido(svc, catalogo, doctorId)) : propios;
      for (const svc of permitidos) {
        const rule = reglaServicioParaCita(doctorId, clinicId, svc);
        if (!rule) { sinTarifa.push(svc); continue; }
        cubierta = true;
        if (!legacyServiceAllowed(appt, rule)) continue;
        const repetida = !rosi && !!rule.firstTimeOnly && !esPrimeraVez(appt, svc.key);
        // «Gana desde»: atendido antes de esa hora, la tarifa no paga (y la cita sigue
        // cubierta: la base por paciente no la reemplaza).
        const antes = !rosi && antesDeHora(rule, appt, doctorId);
        // Lo pagado por ESTE servicio, no por toda la visita (ver basesPorServicio).
        const useInventory = area === 'doctor' && !rosi;
        const cfg = cfgDeRegla(rule, appt);
        const price = useInventory && cfg.amountType === 'percent' && cfg.percent > 0 && !repetida && !antes
          ? inventoryBase(catalogo.precioPorId.get(svc.id), serviceInstant(appt, doctorId), rule.percentWithoutVat) : null;
        const base = useInventory ? (price?.base ?? 0) : baseDeServicio(rule, appt, svc, servicios, catalogo, rosi);
        agregar({
          ...comun, kind: 'servicio', ruleId: String(rule._id), serviceKey: svc.key, serviceName: svc.name,
          base,
          calculationSource: useInventory ? 'inventory' : 'legacy',
          priceIssue: price?.reason || '', percent: cfg.amountType === 'percent' ? cfg.percent : null,
          inventoryPrice: price?.price, priceValidFrom: price?.priceValidFrom,
          amount: repetida || antes ? 0 : calcAmount(cfgDeRegla(rule, appt), base), repetida,
          antesDeHora: antes ? rule.minStartTime : '',
          franja: etiquetaFranja(franjaDeRegla(rule, appt)),
        });
      }
      // La base por paciente solo cuando ningún servicio de la cita paga por sí
      // mismo: una tarifa de servicio REEMPLAZA a la base, no se suma. Un servicio
      // de «solo primera vez» repetido también cubre la cita (paga cero): si no,
      // la base pagaría justo lo que la regla dice que ya no se paga.
      const candidatePatientRule = reglaBaseParaCita(doctorId, 'patient', clinicId);
      // Old global percentages cannot silently become a whitelist of services.
      const reglaPaciente = area === 'doctor' && !rosi && candidatePatientRule?.amountType === 'percent' ? null : candidatePatientRule;
      const complementar = cubierta && sinTarifa.length && reglaPaciente?.patientRateForUnconfiguredServices
        && cfgDeRegla(reglaPaciente, appt).amountType === 'percent';
      const patientEligible = !servicios.length || permitidos.length || (!appt.serviceAttendants?.length
        && servicios.some((svc) => !servicioExcluido(svc, catalogo, doctorId)));
      if ((!cubierta && patientEligible) || complementar) {
        const rule = reglaPaciente;
        if (rule) {
          const antes = !rosi && antesDeHora(rule, appt, doctorId);
          const bases = complementar ? basesPorServicio(appt, servicios, catalogo, { sinIva: !!rule.percentWithoutVat, paraRosi: rosi }) : null;
          let basePaciente = cfgDeRegla(rule, appt).amountType === 'fixed' ? 0 : complementar
            ? sinTarifa.reduce((total, svc) => total + num(bases.get(svc.key)), 0)
            : basePacienteConPrepago(rule, appt, servicios, catalogo);
          const correccion = baseCorregida.get(`${idDe(appt)}|${doctorId}`);
          if (correccion != null) basePaciente = correccion;
          agregar({
            ...comun, kind: 'paciente', ruleId: String(rule._id), serviceKey: '', serviceName: area === 'doctor' && !rosi ? 'Atención por paciente' : (complementar ? sinTarifa : serviciosDeCita(appt, catalogo)).map((svc) => svc.name).join(', ') || '—',
            base: basePaciente,
            amount: antes ? 0 : calcAmount(cfgDeRegla(rule, appt), basePaciente),
            antesDeHora: antes ? rule.minStartTime : '',
            franja: etiquetaFranja(franjaDeRegla(rule, appt)),
          });
        }
      }
    }
  }

  for (const cita of derivadas) {
    // Tampoco paga la derivación cuya cita derivada fue de canje.
    const rosi = esRosiEcheverria(cita.referral.fromDoctor);
    if (cita.isCanje || cita.isCortesia) continue;
    const doctorId = String(cita.referral.fromDoctor._id);
    const clinicId = idDe(cita.clinic);
    const todosServicios = serviciosDeCita(cita, catalogo, { soloCobrables: true });
    const svcs = rosi ? todosServicios : todosServicios.filter((svc) => !servicioExcluido(svc, catalogo, doctorId));
    if (todosServicios.length && !svcs.length) continue;
    const reglasDeriva = reglasDe(doctorId, 'referral', clinicId);
    if (!rosi) {
      // Every configured referred service earns its own commission, once per
      // performed appointment. The referring doctor is not the attending doctor.
      for (const svc of svcs) {
        const rule = reglaDeServicio(reglasDeriva, svc) || reglaDeServicio(reglasDe(doctorId, 'referral'), svc);
        if (!rule) continue;
        const cfg = cfgDeRegla(rule, cita);
        const price = cfg.amountType === 'percent' && cfg.percent > 0
          ? inventoryBase(catalogo.precioPorId.get(svc.id), serviceInstant(cita, cita.doctor), rule.percentWithoutVat) : null;
        agregar({ doctorId, apptId: String(cita._id), date: cita.date, clinicId,
          patient: nombrePaciente(cita.patient), base: price?.base ?? 0,
          kind: 'derivacion', ruleId: String(rule._id), porServicio: true,
          serviceKey: svc.key, serviceName: svc.name, atendidaPor: cita.doctor?.name || '',
          calculationSource: 'inventory', priceIssue: price?.reason || '',
          percent: cfg.amountType === 'percent' ? cfg.percent : null,
          inventoryPrice: price?.price, priceValidFrom: price?.priceValidFrom,
          amount: calcAmount(cfg, price?.base ?? 0), franja: etiquetaFranja(franjaDeRegla(rule, cita)) });
      }
      continue;
    }
    let rule = null;
    let svc = svcs[0] || { key: '', name: cita.serviceName || '—' };
    for (const s of svcs) {
      // La de esta sucursal y, si no tiene, la del doctor en otra (ver arriba).
      const r = reglaDeServicio(reglasDeriva, s) || reglaDeServicio(reglasDe(doctorId, 'referral'), s);
      if (r) { rule = r; svc = s; break; }
    }
    if (!rule) rule = reglaBaseParaCita(doctorId, 'referral', clinicId);
    if (!rule) continue;
    // Tarifa por servicio derivado: sobre lo pagado por ese servicio, no por toda la visita.
    const base = rule.appointmentService ? baseDeServicio(rule, cita, svc, todosServicios, catalogo, rosi) : baseDeRegla(rule, cita);
    agregar({
      doctorId, apptId: String(cita._id), date: cita.date, clinicId,
      patient: nombrePaciente(cita.patient), base,
      kind: 'derivacion', ruleId: String(rule._id), porServicio: !!rule.appointmentService,
      serviceKey: svc.key, serviceName: svc.name, atendidaPor: cita.doctor?.name || '',
      amount: calcAmount(cfgDeRegla(rule, cita), base),
      franja: etiquetaFranja(franjaDeRegla(rule, cita)),
    });
  }

  /**
   * COMISIÓN POR RECOMENDAR (28-12-2026): por cada unidad vendida con el enfermero en
   * «Recomendado por», según SU tarifa para ese servicio (la de la sede o la de otra). El
   * porcentaje va sobre lo facturado en esa línea.
   */
  const reglasRecomendar = reglas.filter((r) => r.doctorCommissionScope === 'recommendation' && r.appointmentService);
  const serviciosDeRecomendados = recomendadas.length || reglasRecomendar.length ? await AppointmentServiceItem.find({ $or: [
    { _id: { $in: reglasRecomendar.map((r) => r.appointmentService) } },
    { product: { $in: recomendadas.map((r) => r.productId).filter((v) => mongoose.isValidObjectId(v)) } },
    { name: { $in: recomendadas.map((r) => r.service).filter(Boolean) } },
  ] }).select('name product').lean() : [];
  const servicioRecomendado = new Map(serviciosDeRecomendados.map((s) => [String(s._id), s]));
  const reglasDeRecomendada = (r) => reglasRecomendar.filter((x) => String(x.doctorServiceDoctor) === r.nurseId
    && servicioRecomendado.has(String(x.appointmentService)) && esElServicio(servicioRecomendado.get(String(x.appointmentService)), r));
  for (const r of recomendadas) {
    const suyas = reglasDeRecomendada(r);
    const rule = suyas.find((x) => String(x.clinic) === r.clinicId) || suyas[0];
    if (!rule) continue;
    const cfg = cfgDeRegla(rule);
    const base = rule.percentWithoutVat ? r.sinIva : r.total;
    const linea = agregar({ doctorId: r.nurseId, apptId: '', saleId: r.saleId, saleNumber: r.number, productId: r.productId,
      date: r.date, clinicId: r.clinicId, patient: r.patient, kind: 'recomendacion', ruleId: String(rule._id),
      serviceKey: r.key, serviceName: r.service, quantity: r.quantity, base, amount: calcAmount(cfg, base, r.quantity) });
    if (linea) { r.commission = linea.amount; r.paid = linea.pagada; }
  }
  /** Lo que vendió un enfermero, por servicio, con su tarifa; también lo configurado sin ventas. */
  const serviciosRecomendados = (nurseId) => {
    const porServicio = new Map();
    for (const r of recomendadas.filter((x) => x.nurseId === nurseId)) {
      if (!porServicio.has(r.key)) porServicio.set(r.key, { name: r.service, muestra: r, quantity: 0, total: 0, earned: 0, reglas: reglasDeRecomendada(r) });
      const s = porServicio.get(r.key);
      s.quantity += r.quantity;
      s.total += r.total;
      s.earned += num(r.commission);
    }
    for (const rule of reglasRecomendar.filter((x) => String(x.doctorServiceDoctor) === nurseId)) {
      const ya = [...porServicio.values()].find((s) => s.reglas.some((x) => String(x.appointmentService) === String(rule.appointmentService)));
      if (ya) { if (!ya.reglas.includes(rule)) ya.reglas.push(rule); continue; }
      porServicio.set(`regla:${rule.appointmentService}`, { name: servicioRecomendado.get(String(rule.appointmentService))?.name || 'Servicio antiguo',
        quantity: 0, total: 0, earned: 0, reglas: [rule] });
    }
    return [...porServicio.values()].map((s) => ({
      name: s.name, quantity: s.quantity, total: +s.total.toFixed(2),
      serviceId: idDe(s.reglas[0]?.appointmentService || serviciosDeRecomendados.find((x) => esElServicio(x, s.muestra))) || null,
      commission: resumenTarifa(s.reglas, s.earned, s.reglas.length),
    })).sort((a, b) => b.quantity - a.quantity || a.name.localeCompare(b.name));
  };

  // A paid line survives removal of a rate: the payment is a frozen historical record.
  for (const payment of pagos) {
    for (const [index, paid] of (payment.lines || []).entries()) {
      if (usedPaidLines.has(`${payment._id}|${index}`) || paid.kind === 'ajuste') continue;
      if (paid.kind === 'recomendacion') {
        const r = recomendadas.find((x) => x.saleId === idDe(paid.sale) && x.nurseId === idDe(payment.doctor)
          && x.service === paid.serviceName && x.commission == null);
        if (!r) continue;
        r.commission = num(paid.amount);
        r.paid = true;
        lineas.push({ doctorId: r.nurseId, apptId: '', saleId: r.saleId, saleNumber: r.number, productId: r.productId, date: r.date,
          clinicId: r.clinicId, patient: r.patient, kind: paid.kind, ruleId: idDe(paid.ruleId), serviceKey: r.key, serviceName: r.service,
          quantity: r.quantity, amount: r.commission, base: paid.base, percent: paid.percent, pagada: true, payoutId: idDe(payment), pendingBase: false });
        continue;
      }
      const appointment = apptDe.get(idDe(paid.appointment));
      if (!appointment) continue;
      const serviceName = paid.serviceName || String(paid.concept || '').split(' · ').slice(2).join(' · ') || 'Comisión pagada';
      lineas.push({ doctorId: idDe(payment.doctor), apptId: idDe(paid.appointment), date: appointment.date,
        clinicId: idDe(appointment.clinic), patient: nombrePaciente(appointment.patient), kind: paid.kind,
        ruleId: idDe(paid.ruleId), serviceKey: normalizeServiceName(serviceName), serviceName,
        amount: num(paid.amount), base: paid.base, percent: paid.percent, calculationSource: paid.calculationSource,
        pagada: true, payoutId: idDe(payment), pendingBase: false, porServicio: paid.kind === 'derivacion' });
    }
  }

  // Un ajuste está pagado si su rango entero cae dentro de un pago del doctor.
  const ajustesPorDoctor = new Map();
  for (const aj of ajustes) {
    const did = idDe(aj.doctor);
    const inicio = new Date(aj.start).getTime();
    const fin = new Date(aj.end).getTime();
    const pago = (pagosPorDoctor.get(did) || []).find((p) =>
      inicio >= new Date(p.start).getTime() && fin <= new Date(p.end).getTime()) || null;
    if (!ajustesPorDoctor.has(did)) ajustesPorDoctor.set(did, []);
    ajustesPorDoctor.get(did).push({
      id: String(aj._id),
      amount: num(aj.amount),
      note: aj.note || '',
      start: aj.start,
      end: aj.end,
      createdBy: aj.createdBy?.name || '',
      createdAt: aj.createdAt,
      pagado: !!pago,
    });
  }

  return {
    area, query, estados, startDate, endDate, catalogo, doctoresFiltro,
    appts, derivadas, doctores, reglas, reglasDe, reglaDeServicio, reglaServicioParaCita,
    lineas, ajustesPorDoctor, pagosPorDoctor, recomendadas, serviciosRecomendados,
  };
}

/** Resumen de una tarifa configurada (igual en todas las sucursales o mezclada). */
const resumenTarifa = (configs, earned, totalClinics, extra = {}) => {
  if (!configs.length) return null;
  const bandas = (r) => (r.timeBands || []).map((b) => ({
    startTime: b.startTime,
    endTime: b.endTime,
    amountType: b.amountType || 'fixed',
    value: b.amountType === 'percent' ? num(b.percent) : num(b.amount),
  }));
  const firma = (r) => `${r.amountType}:${r.amountType === 'percent' ? num(r.percent) : num(r.amount)}:${!!r.firstTimeOnly}:${r.legacyAbsentDoctor || ''}:${r.minStartTime || ''}:${!!r.percentWithoutVat}:${JSON.stringify(bandas(r))}`;
  const base = { earned: +num(earned).toFixed(2), configuredClinics: configs.length, totalClinics, ...extra };
  if (new Set(configs.map(firma)).size > 1) return { mixed: true, ...base };
  const first = configs[0];
  return {
    mixed: false,
    amountType: first.amountType || 'fixed',
    value: first.amountType === 'percent' ? num(first.percent) : num(first.amount),
    firstTimeOnly: !!first.firstTimeOnly,
    legacyAbsentDoctor: idDe(first.legacyAbsentDoctor) || null,
    minStartTime: first.minStartTime || '',
    percentWithoutVat: !!first.percentWithoutVat,
    timeBands: bandas(first),
    partial: configs.length < totalClinics,
    ...base,
  };
};

const sumar = (lista) => +lista.reduce((t, l) => t + num(l.amount), 0).toFixed(2);

async function pageProfessionals(req) {
  if (String(req.query.paged) !== '1') return null;
  const { listPage } = require('../utils/listPage');
  const paging = listPage({ ...req.query, limit: Math.min(10, Number(req.query.limit) || 5) });
  const filter = parseList(req.query.doctor);
  const roles = esEnfermeria(req.query.area) ? [NURSE_ROLE] : DOCTOR_LIKE_ROLES;
  const clinic = req.query.clinic && req.query.clinic !== 'all' ? req.query.clinic : null;
  const scope = clinic ? User.enSucursal(clinic, roles) : { 'clinics.role': { $in: roles } };
  const roster = await User.find({ ...scope, ...(filter.length ? { _id: { $in: filter } } : { active: { $ne: false } }) })
    .select('name').sort({ name: 1, _id: 1 }).lean();
  return { ...paging, total: roster.length, pages: Math.ceil(roster.length / paging.limit), ids: roster.slice(paging.skip, paging.skip + paging.limit).map(idDe) };
}

/**
 * LO QUE GENERÓ CADA DOCTOR POR LOS SERVICIOS QUE ATENDIÓ (28-12-2026): Map(idDoctor →
 * { valor, sinValor }). Es el mismo cálculo de Métricas por profesional, para que las dos
 * páginas digan lo mismo. Trabaja sobre COPIAS de las citas: anotar las originales con lo
 * facturado cambiaría la base de las comisiones.
 */
async function generadoPorServicios(appts) {
  const atendidas = appts.filter(esAtendida).map((a) => ({ ...a }));
  await require('../utils/valorAtendido').anotarValorAtendido(atendidas, { reconcileUnlinkedSales: true });
  const { doctores } = require('../utils/metricasDoctores').construirMetricas(atendidas);
  return new Map(doctores.map((d) => [d.doctorId, { valor: d.valor, sinValor: d.sinValor }]));
}

exports.doctorSummary = async (req, res) => {
  try {
    const page = await pageProfessionals(req);
    // Una página sin profesionales no debe activar el filtro vacío (= todos).
    if (page && !page.ids.length) return res.json({ doctors: [], totals: { total: 0, byStatus: {}, generated: 0, commissions: 0, paid: 0, pending: 0 },
      pagination: { page: page.page, limit: page.limit, total: page.total, pages: page.pages }, appointmentsTotals: [], totalsScope: 'page' });
    const calc = await calcularComisionesDoctores(req.clinicId, page ? { ...req.query, doctor: page.ids.join(',') } : req.query);
    const { area, appts, derivadas, doctores, reglas, reglaServicioParaCita, lineas, ajustesPorDoctor, pagosPorDoctor, catalogo, estados, doctoresFiltro } = calc;
    const ESTADOS = ESTADOS_CITA;
    const generadoServicios = esEnfermeria(area) ? new Map() : await generadoPorServicios(appts);

    const byDoctor = new Map();
    const filaDe = (doc) => {
      const id = String(doc._id);
      if (!byDoctor.has(id)) {
        byDoctor.set(id, {
          doctorId: id,
          name: doc.name,
          specialty: doc.specialty || '',
          active: doc.active !== false,
          roles: new Set(),
          clinics: new Set(),
          clinicIds: new Set(),
          referralClinicIds: new Set(),
          total: 0,
          byStatus: Object.fromEntries(ESTADOS.map((s) => [s, 0])),
          services: [],
          referralServices: [],
          // Pacientes DISTINTOS que atendió (un paciente con tres citas es uno).
          patientIds: new Set(),
          generated: 0,
          referralRealizadas: 0,
        });
      }
      return byDoctor.get(id);
    };
    const rolDe = (doc, clinicId) => (doc.clinics || []).find((c) => String(c.clinic?._id || c.clinic) === clinicId)?.role
      || (coversClinic(doc, clinicId) ? roleForCoveredClinic(doc, clinicId) : null);
    for (const doc of doctores.values()) {
      const fila = filaDe(doc);
      // La tarifa por recomendar vale en todas las sedes: no dice en cuáles trabaja.
      const scoped = reglas.filter((r) => String(r.doctorServiceDoctor) === String(doc._id) && r.doctorCommissionScope !== 'recommendation'
        && (!req.query.clinic || req.query.clinic === 'all' || String(r.clinic) === String(req.query.clinic)));
      const clinics = scoped.length ? scoped.map((r) => String(r.clinic))
        : (doc.clinics || []).filter((c) => !req.query.clinic || req.query.clinic === 'all' || String(c.clinic) === String(req.query.clinic)).map((c) => String(c.clinic));
      for (const c of clinics) { fila.clinicIds.add(c); fila.referralClinicIds.add(c); const role = rolDe(doc, c); if (role) fila.roles.add(role); }
    }

    // Los totales de arriba cuentan cada CITA una vez: con dos doctores en la
    // misma cita, sumar las filas de los doctores la contaría dos veces.
    const totals = Object.fromEntries(ESTADOS.map((s) => [s, 0]));
    let generadoTotal = 0;
    for (const appt of appts) {
      const docs = doctoresQueCuentan(appt, doctoresFiltro, area).filter((d) => d?.name);
      if (!docs.length) continue;
      if (totals[appt.status] != null) totals[appt.status] += 1;
      if (esAtendida(appt)) generadoTotal += appointmentPaymentValue(appt);
      // Una fila por cada doctor que atendió la cita, no solo el último (espejo).
      for (const doc of docs) {
        const fila = filaDe(doc);
        fila.total += 1;
        const clinicId = idDe(appt.clinic);
        const nombreSucursal = appt.clinic?.nombreComercial || appt.clinic?.name;
        if (nombreSucursal) fila.clinics.add(nombreSucursal);
        if (clinicId) { fila.clinicIds.add(clinicId); fila.referralClinicIds.add(clinicId); }
        const roleInClinic = rolDe(doc, clinicId);
        if (roleInClinic) fila.roles.add(roleInClinic);
        if (fila.byStatus[appt.status] != null) fila.byStatus[appt.status] += 1;
        if (idDe(appt.patient)) fila.patientIds.add(idDe(appt.patient));
        // GENERADO: lo que pagaron los pacientes por las citas que el doctor atendió.
        if (esAtendida(appt)) fila.generated += appointmentPaymentValue(appt);

        const allServices = serviciosDeCita(appt, catalogo);
        const ownServices = area === 'doctor' && !esRosiEcheverria(doc)
          ? servicesForDoctor(appt, String(doc._id), allServices, {
            catalog: catalogo, hasServiceRule: (svc) => !!reglaServicioParaCita(String(doc._id), clinicId, svc),
          }) : allServices;
        for (const s of ownServices) {
          // Match the same rule as the calculator: old catalog ids can resolve
          // to a configured service by name, and equal names can have distinct ids.
          const matchedRule = reglaServicioParaCita(String(doc._id), clinicId, s);
          if (!legacyServiceAllowed(appt, matchedRule)) continue;
          const serviceId = matchedRule?.appointmentService ? String(matchedRule.appointmentService) : s.id;
          let svc = fila.services.find((x) => serviceId ? x.serviceId === serviceId : !x.serviceId && x.key === s.key);
          if (!svc) {
            svc = { name: catalogo.nombrePorId.get(serviceId) || s.name, key: s.key, serviceId, count: 0, byStatus: {}, clinicIds: new Set() };
            fila.services.push(svc);
          }
          if (!svc.serviceId && s.id) svc.serviceId = s.id;
          if (clinicId) svc.clinicIds.add(clinicId);
          svc.count += 1;
          svc.byStatus[appt.status] = (svc.byStatus[appt.status] || 0) + 1;
        }
      }
    }

    // Derivaciones REALIZADAS en el período, agrupadas por el servicio derivado.
    for (const cita of derivadas) {
      const fila = filaDe(cita.referral.fromDoctor);
      const clinicId = idDe(cita.clinic);
      if (clinicId) fila.referralClinicIds.add(clinicId);
      fila.referralRealizadas += 1;
      const s = serviciosDeCita(cita, catalogo)[0];
      if (!s) continue;
      let svc = fila.referralServices.find((x) => x.key === s.key);
      if (!svc) {
        svc = { name: s.name, key: s.key, serviceId: s.id, realizadas: 0, clinicIds: new Set() };
        fila.referralServices.push(svc);
      }
      if (!svc.serviceId && s.id) svc.serviceId = s.id;
      if (clinicId) svc.clinicIds.add(clinicId);
      svc.realizadas += 1;
    }

    // Derivaciones INDICADAS en las citas del filtro y si se realizaron.
    // Enfermería no deriva: sin esta pregunta, sus citas con derivaciones del
    // doctor le saldrían como suyas.
    // Clinical histories and indications are loaded by the detail screen only.
    const indicadas = [];
    const indicadasPorDoctor = new Map();
    for (const d of indicadas) {
      if (!indicadasPorDoctor.has(d.fromDoctorId)) indicadasPorDoctor.set(d.fromDoctorId, []);
      indicadasPorDoctor.get(d.fromDoctorId).push(d);
    }
    // Un servicio que el doctor derivó aparece para poder ponerle tarifa aunque
    // la derivación aún no se haya realizado.
    for (const d of indicadas) {
      const fila = byDoctor.get(d.fromDoctorId);
      if (!fila) continue;
      const key = normalizeServiceName(d.service);
      if (!key || fila.referralServices.some((x) => x.key === key)) continue;
      fila.referralServices.push({
        name: d.service, key, serviceId: d.serviceItem || catalogo.idPorNombre.get(key) || null,
        realizadas: 0, clinicIds: new Set([...fila.clinicIds]),
      });
    }

    const doctors = [...byDoctor.values()].map((f) => {
      const doctorId = f.doctorId;
      const misLineas = lineas.filter((l) => l.doctorId === doctorId);
      const misReglas = reglas.filter((r) => String(r.doctorServiceDoctor) === doctorId);
      // Configured services drive the editor, including services with zero activity.
      const configured = (scope) => {
        const seen = new Set();
        return misReglas.filter((r) => (r.doctorCommissionScope || 'service') === scope && r.appointmentService)
          .map((r) => {
            const serviceId = String(r.appointmentService);
            if (seen.has(serviceId)) return null;
            seen.add(serviceId);
            const name = catalogo.nombrePorId.get(serviceId) || 'Servicio antiguo';
            const key = normalizeServiceName(name);
            const observed = (scope === 'service' ? f.services : f.referralServices).find((s) => s.serviceId === serviceId);
            return { name, key, serviceId, count: observed?.count || 0, byStatus: observed?.byStatus || {},
              realizadas: new Set(misLineas.filter((l) => l.kind === 'derivacion' && l.serviceKey === key).map((l) => l.apptId)).size,
              clinicIds: new Set(misReglas.filter((x) => (x.doctorCommissionScope || 'service') === scope && String(x.appointmentService) === serviceId).map((x) => String(x.clinic))) };
          }).filter(Boolean);
      };
      f.services = configured('service');
      f.referralServices = configured('referral');
      /**
       * La tarifa que RIGE en cada sucursal del conjunto: la suya o, si no
       * tiene, la del doctor en otra sede (igual que el cálculo, ver
       * `reglaServicioParaCita`). Así «(parcial)» solo sale cuando de verdad
       * hay una sede donde ese servicio no paga nada.
       */
      const efectivas = (scope, clinicSet, coincide) => {
        const delAlcance = misReglas.filter((r) => (r.doctorCommissionScope || 'service') === scope && coincide(r));
        const out = [];
        for (const c of clinicSet) {
          const r = delAlcance.find((x) => String(x.clinic) === c) || delAlcance[0];
          if (r) out.push(r);
        }
        return out;
      };

      const services = f.services.map((s) => {
        const clinicSet = new Set(s.clinicIds);
        const configs = efectivas('service', clinicSet, (r) => String(r.appointmentService) === s.serviceId);
        const ruleIds = new Set(configs.map((r) => String(r._id)));
        const suyas = misLineas.filter((l) => l.kind === 'servicio' && ruleIds.has(l.ruleId));
        return {
          name: s.name,
          serviceId: s.serviceId,
          count: s.count,
          byStatus: s.byStatus,
          clinicIds: [...s.clinicIds],
          commission: s.serviceId
            ? resumenTarifa(configs, sumar(suyas), clinicSet.size, {
              repeated: suyas.filter((l) => l.repetida).length,
              beforeTime: suyas.filter((l) => l.antesDeHora).length,
              pendingCount: suyas.filter((l) => l.pendingBase).length,
            })
            : null,
        };
      });

      const clinicSet = new Set(f.clinicIds);
      const patientCommission = resumenTarifa(
        efectivas('patient', clinicSet, (r) => !r.appointmentService),
        sumar(misLineas.filter((l) => l.kind === 'paciente')),
        clinicSet.size,
        { beforeTime: misLineas.filter((l) => l.kind === 'paciente' && l.antesDeHora).length }
      );

      const referralClinicSet = new Set(f.referralClinicIds);
      const derivLineas = misLineas.filter((l) => l.kind === 'derivacion');
      const referralCommission = resumenTarifa(
        efectivas('referral', referralClinicSet, (r) => !r.appointmentService),
        sumar(derivLineas.filter((l) => !l.porServicio)),
        referralClinicSet.size
      );
      const referralServices = f.referralServices.map((s) => {
        const set = new Set(s.clinicIds.size ? s.clinicIds : f.referralClinicIds);
        const configs = efectivas('referral', set, (r) => String(r.appointmentService) === s.serviceId);
        return {
          name: s.name,
          serviceId: s.serviceId,
          realizadas: s.realizadas,
          clinicIds: [...set],
          commission: s.serviceId
            ? resumenTarifa(configs, sumar(derivLineas.filter((l) => l.porServicio && configs.some((r) => String(r._id) === l.ruleId))), set.size, {
              pendingCount: derivLineas.filter((l) => l.pendingBase && configs.some((r) => String(r._id) === l.ruleId)).length,
            })
            : null,
        };
      });
      const misIndicadas = indicadasPorDoctor.get(doctorId) || [];
      const cuenta = (estado) => misIndicadas.filter((d) => d.estado === estado).length;

      const recommendationServices = calc.serviciosRecomendados(doctorId);
      const adjustments = ajustesPorDoctor.get(doctorId) || [];
      const adjustmentTotal = sumar(adjustments);
      const commissionTotal = sumar(misLineas);
      const commissionTotalWithAdjustments = +(commissionTotal + adjustmentTotal).toFixed(2);
      const paidTotal = +(sumar(misLineas.filter((l) => l.pagada)) + sumar(adjustments.filter((a) => a.pagado))).toFixed(2);
      const payouts = (pagosPorDoctor.get(doctorId) || []).map((p) => ({
        id: String(p._id),
        start: p.start,
        end: p.end,
        amount: num(p.amount),
        count: p.count || 0,
        note: p.note || '',
        allClinics: !(p.clinics || []).length,
        createdBy: p.createdBy?.name || '',
        createdAt: p.createdAt,
      }));

      return {
        doctorId,
        name: f.name,
        specialty: f.specialty,
        active: f.active,
        clinics: [...f.clinics],
        clinicIds: [...f.clinicIds],
        referralClinicIds: [...f.referralClinicIds],
        roles: [...f.roles],
        roleInClinic: [...f.roles][0] || null,
        total: f.total,
        patients: f.patientIds.size,
        byStatus: f.byStatus,
        services,
        patientCommission,
        needsServiceConfiguration: area === 'doctor' && !esRosiEcheverria(doctores.get(doctorId))
          && misReglas.some((r) => r.doctorCommissionScope === 'patient' && r.amountType === 'percent'),
        legacyCalculation: esRosiEcheverria(doctores.get(doctorId)) || esEnfermeria(area),
        priceIssues: [...new Set(misLineas.filter((l) => l.priceIssue).map((l) => `${l.serviceName}: ${l.priceIssue}`))],
        referralCommission,
        referralServices,
        recommendationServices,
        referrals: {
          realizadasEnPeriodo: f.referralRealizadas,
          earned: sumar(derivLineas),
          indicadas: misIndicadas.length,
          realizadas: cuenta('realizada'),
          agendadas: cuenta('agendada'),
          sinAgendar: cuenta('sin_agendar'),
          noRealizadas: cuenta('no_asistio') + cuenta('cancelada'),
        },
        generated: +f.generated.toFixed(2),
        servicesGenerated: generadoServicios.get(doctorId)?.valor || 0,
        servicesWithoutValue: generadoServicios.get(doctorId)?.sinValor || 0,
        adjustments,
        adjustmentTotal,
        commissionTotal,
        pendingBaseCount: new Set(misLineas.filter((l) => l.pendingBase).map((l) => l.apptId)).size,
        commissionTotalWithAdjustments,
        paidTotal,
        pendingTotal: +(commissionTotalWithAdjustments - paidTotal).toFixed(2),
        payouts,
        hasConfiguredCommissions: services.some((s) => !!s.commission) || !!patientCommission
          || !!referralCommission || referralServices.some((s) => !!s.commission)
          || recommendationServices.some((s) => !!s.commission),
      };
    }).sort((a, b) => b.total - a.total || b.commissionTotal - a.commissionTotal);

    const suma = (k) => +doctors.reduce((t, d) => t + num(d[k]), 0).toFixed(2);

    res.json({
      area,
      start: calc.startDate,
      end: calc.endDate,
      statuses: estados.length ? estados : ESTADOS,
      doctors,
      ...(page ? {
        pagination: { page: page.page, limit: page.limit, total: page.total, pages: page.pages },
        totalsScope: 'page',
        appointmentsTotals: appts.map((a) => ({ id: String(a._id), status: a.status, generated: appointmentPaymentValue(a) })),
      } : {}),
      totals: {
        total: appts.length,
        byStatus: totals,
        generated: +generadoTotal.toFixed(2),
        commissions: suma('commissionTotalWithAdjustments'),
        paid: suma('paidTotal'),
        pending: suma('pendingTotal'),
      },
    });
  } catch (e) {
    res.status(500).json({ message: 'Error al calcular el resumen por doctor', error: e.message });
  }
};

/**
 * Doctores para los filtros de Comisiones: todos los que tienen rol de doctor
 * (general o especialidad) en la sucursal pedida, o en cualquiera con
 * `clinic=all`. Incluye a los inactivos —sus comisiones pasadas siguen
 * existiendo— y dice el rol de cada uno para que el filtro lo enseñe.
 * Con `area=enfermeria`, los enfermeros.
 */
exports.doctorOptions = async (req, res) => {
  try {
    const { clinic } = req.query;
    const roles = esEnfermeria(req.query.area) ? [NURSE_ROLE] : DOCTOR_LIKE_ROLES;
    const porSucursal = clinic && clinic !== 'all' && mongoose.isValidObjectId(clinic);
    const users = await User.find(porSucursal
      ? User.enSucursal(clinic, roles)
      : { 'clinics.role': { $in: roles } })
      .select('name specialty clinics worksInAllClinics companies active')
      .sort({ name: 1 })
      .lean();
    res.json(users.map((u) => {
      const filas = (u.clinics || []).filter((c) => roles.includes(c.role));
      const propias = porSucursal && !coversClinic(u, clinic)
        ? filas.filter((c) => String(c.clinic) === String(clinic))
        : filas;
      const suyos = [...new Set((propias.length ? propias : filas).map((c) => c.role))];
      return {
        _id: String(u._id),
        name: u.name,
        specialty: u.specialty || '',
        active: u.active !== false,
        roles: suyos,
        roleInClinic: suyos[0] || null,
      };
    }));
  } catch (e) {
    res.status(500).json({ message: 'Error al obtener los doctores', error: e.message });
  }
};

exports.commissionServices = async (req, res) => {
  try {
    await require('../utils/serviciosInventario').sincronizarServiciosInventario();
    const q = String(req.query.q || '').trim().slice(0, 100);
    const words = q.split(/\s+/).filter(Boolean).map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
    // Validate against inventory before limiting results: cached agenda links can
    // still point to supplies after an inventory category change.
    const productIds = await Product.find({ category: 'servicio', active: true,
      $or: [{ disabled: { $ne: true } }, { bookableWhenDisabled: true }],
    }).distinct('_id');
    const items = await AppointmentServiceItem.find({ active: { $ne: false }, product: { $in: productIds },
      ...(words.length ? { $and: words.map((w) => ({ $or: [
        { name: { $regex: w, $options: 'i' } },
        { slug: { $regex: w.normalize('NFD').replace(/[\u0300-\u036f]/g, ''), $options: 'i' } },
      ] })) } : {}) })
      .select('name product company').sort({ name: 1, _id: 1 }).limit(50)
      .populate('company', 'name')
      .populate('product', 'name salePrice taxRate taxCategory priceIncludesVat active disabled bookableWhenDisabled').lean();
    res.json(items.filter((s) => s.product && s.product.active !== false && (!s.product.disabled || s.product.bookableWhenDisabled)).map((s) => ({
      serviceId: String(s._id), name: s.name, productId: String(s.product._id),
      companyName: s.company?.name || '',
      salePrice: s.product.salePrice, taxRate: s.product.taxRate, priceIncludesVat: s.product.priceIncludesVat !== false,
    })));
  } catch (e) { res.status(500).json({ message: 'Error al buscar servicios', error: e.message }); }
};

/**
 * DETALLE de las citas del resumen: una fila por cita con paciente, quién atendió
 * (turnos: puede ser más de un doctor), valor/pago (canje, abono, venta), lo que
 * el doctor escribió en seguimientos (sueros y demás receta) y las DERIVACIONES
 * que indicó en esa cita con su estado (realizada, agendada, sin agendar…).
 * Mismos filtros que `doctorSummary` (start/end/clinic/doctor/status/service).
 */
exports.doctorAppointments = async (req, res) => {
  try {
    const area = areaDe(req.query.area);
    const { query, startDate, endDate } = await construirQueryResumen(req);
    const catalogo = await catalogoServicios();

    /**
     * PAGINADO (sep-2026): con todos los doctores de un mes salían miles de
     * filas y la página tardaba en cargar. Primero se leen TODAS las citas del
     * filtro con los campos justos para el total de pagos y el nº de visita
     * (que deben contar el filtro entero, no la página); después solo las de la
     * página cargan paciente, turnos, ventas, seguimientos y derivaciones, que
     * es lo caro. `limit` 0 (o ausente) = todas, como antes.
     */
    const ORDEN = { date: 1, startTime: 1, _id: 1 };
    const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 0, 0), 1000);
    const todas = await Appointment.find(query)
      .select('patient doctor attendedByNurse date startTime agreedValue isCanje isCortesia advancePayment advanceAmount turns.user turns.kind turns.status turns.order')
      .sort(ORDEN)
      .lean();
    // El total de pagos cuenta lo facturado de cada cita (ver utils/valorFacturado).
    await anotarFacturadoComisiones(todas);
    const facturadoDe = new Map(todas.map((a) => [String(a._id), a._facturado]));
    /**
     * El doctor de cada FILA. Filtrando por un doctor es ÉL, aunque la cita la
     * cerrara otro después (el espejo `doctor` es el último que atendió); en el
     * detalle general, el espejo, como siempre.
     */
    const filtroDoc = parseList(req.query.doctor);
    // En enfermería, el primer enfermero que la atendió (no hay espejo único).
    const doctorDeFila = (a) => (filtroDoc.length || esEnfermeria(area)
      ? doctoresQueCuentan(a, filtroDoc, area)[0]
      : a.doctor) || null;
    const total = todas.length;
    const pages = limit ? Math.max(Math.ceil(total / limit), 1) : 1;
    const page = limit ? Math.min(Math.max(parseInt(req.query.page, 10) || 1, 1), pages) : 1;
    const idsPagina = limit ? todas.slice((page - 1) * limit, page * limit).map((a) => a._id) : null;

    const appts = await Appointment.find(idsPagina ? { _id: { $in: idsPagina } } : query)
      .populate('patient', 'firstName lastName')
      .populate('doctor', 'name')
      .populate('turns.user', 'name')
      .populate('attendedByNurse', 'name')
      .populate('clinic', 'name nombreComercial')
      .sort(ORDEN)
      .lean();
    for (const a of appts) a._facturado = facturadoDe.get(String(a._id)) || null;

    // Ventas ligadas: para decir CUÁNDO se pagó la cita y con qué número.
    const ids = appts.map((a) => a._id);
    const ventas = ids.length
      ? await Sale.find({ appointment: { $in: ids }, status: { $ne: 'anulada' } })
          .select('appointment saleNumber total createdAt')
          .lean()
      : [];
    const ventaDe = new Map(ventas.map((v) => [String(v.appointment), v]));

    // Seguimientos de los turnos (ahí vive la receta y los sueros recetados).
    const followUpIds = [];
    for (const a of appts) {
      for (const t of a.turns || []) if (t.followUp) followUpIds.push(t.followUp);
      if (a.autoSerumFollowUp) followUpIds.push(a.autoSerumFollowUp);
    }
    let parteDe = new Map();
    if (followUpIds.length) {
      const partes = await ClinicalRecord.aggregate([
        { $match: { 'followUps._id': { $in: followUpIds } } },
        { $unwind: '$followUps' },
        { $match: { 'followUps._id': { $in: followUpIds } } },
        {
          $project: {
            parte: {
              id: '$followUps._id',
              kind: '$followUps.kind',
              motivoConsulta: '$followUps.motivoConsulta',
              sueros: {
                $size: {
                  $filter: {
                    input: { $ifNull: ['$followUps.recetaItems', []] },
                    as: 'it',
                    cond: { $eq: ['$$it.isSerum', true] },
                  },
                },
              },
              otros: {
                $map: {
                  input: {
                    $filter: {
                      input: { $ifNull: ['$followUps.recetaItems', []] },
                      as: 'it',
                      // Las derivaciones van en su propia columna.
                      cond: { $and: [{ $ne: ['$$it.isSerum', true] }, { $ne: ['$$it.isService', true] }] },
                    },
                  },
                  as: 'it',
                  in: '$$it.name',
                },
              },
            },
          },
        },
      ]);
      parteDe = new Map(partes.map((p) => [String(p.parte.id), p.parte]));
    }

    // Visitas repetidas: cuántas veces atendió este doctor AL MISMO paciente.
    // Se cuenta DENTRO del resultado (las citas que pasaron los filtros, todas
    // las páginas: la visita 3/5 lo es aunque las otras estén en otra página).
    const visitasPaciente = new Map();
    for (const a of todas) {
      const pid = a.patient ? String(a.patient) : null;
      const did = idDe(doctorDeFila(a)) || null;
      if (!pid || !did) continue;
      const key = `${pid}|${did}`;
      if (!visitasPaciente.has(key)) visitasPaciente.set(key, []);
      visitasPaciente.get(key).push(a);
    }
    const visitaDe = new Map();
    for (const citas of visitasPaciente.values()) {
      citas.sort((x, y) => new Date(x.date) - new Date(y.date));
      citas.forEach((a, i) => { visitaDe.set(String(a._id), { numero: i + 1, total: citas.length }); });
    }

    // DERIVACIONES que los doctores indicaron en estas citas (desde su
    // seguimiento), con su estado. Es lo que dice si el paciente se la hizo.
    const indicadas = esEnfermeria(area) ? [] : await derivacionesIndicadas(appts, catalogo);
    const indicadasDeCita = new Map();
    for (const d of indicadas) {
      if (!indicadasDeCita.has(d.originAppointment)) indicadasDeCita.set(d.originAppointment, []);
      indicadasDeCita.get(d.originAppointment).push(d);
    }

    // Más las derivaciones registradas a mano (página Derivaciones) por los
    // doctores del resultado en el rango, que no vienen de un seguimiento. No
    // cuelgan de una cita de la página, así que van solo en la PRIMERA página
    // (en las demás se repetirían).
    const doctorIds = [...new Set(todas.flatMap((a) => doctoresQueCuentan(a, filtroDoc, area).map(idDe)))];
    let manuales = [];
    if (doctorIds.length && page === 1 && !esEnfermeria(area)) {
      const filtroDeriva = { fromDoctor: { $in: doctorIds }, date: { $gte: startDate, $lte: endDate } };
      if (query.clinic) filtroDeriva.clinic = query.clinic;
      manuales = await Referral.find(filtroDeriva)
        .populate('patient', 'firstName lastName')
        .populate('fromDoctor', 'name')
        .populate('toDoctor', 'name')
        .populate({ path: 'appointment', select: 'date startTime status doctor clinic derivationSource', populate: [{ path: 'doctor', select: 'name' }, { path: 'clinic', select: 'name nombreComercial' }] })
        .select('fromDoctor patient toDoctor specialty status date reason appointment')
        .lean();
    }
    const citasYaListadas = new Set(indicadas.map((d) => d.cita?.id).filter(Boolean));
    const derivacionesPorDoctor = new Map();
    const agregarDeriva = (did, fila) => {
      if (!derivacionesPorDoctor.has(did)) derivacionesPorDoctor.set(did, []);
      derivacionesPorDoctor.get(did).push(fila);
    };
    for (const d of indicadas) {
      agregarDeriva(d.fromDoctorId, {
        id: d.id,
        patient: d.patient,
        fromDoctor: d.fromDoctor,
        toDoctor: d.cita?.doctor || '',
        specialty: d.service,
        service: d.service,
        status: d.status,
        estado: d.estado,
        date: d.date,
        reason: '',
        cita: d.cita,
        source: 'seguimiento',
      });
    }
    for (const r of manuales) {
      if (r.appointment?._id && citasYaListadas.has(String(r.appointment._id))) continue;
      const cita = r.appointment?._id ? r.appointment : null;
      const estado = cita ? estadoDerivada(cita)
        : r.status === 'atendida' ? 'realizada'
        : r.status === 'agendada' ? 'agendada'
        : r.status === 'cancelada' ? 'cancelada'
        : 'sin_agendar';
      agregarDeriva(String(r.fromDoctor?._id || r.fromDoctor), {
        id: String(r._id),
        patient: nombrePaciente(r.patient),
        // Quien derivó: en el detalle GENERAL —de todos los doctores— la tabla
        // tiene que decir de qué doctor fue cada derivación.
        fromDoctor: r.fromDoctor?.name || '',
        toDoctor: r.toDoctor?.name || cita?.doctor?.name || '',
        specialty: r.specialty || '',
        service: r.specialty || '',
        status: r.status,
        estado,
        date: r.date,
        reason: r.reason || '',
        cita: cita ? {
          id: String(cita._id), date: cita.date, startTime: cita.startTime || '', status: cita.status,
          doctor: cita.doctor?.name || '', clinic: cita.clinic?.nombreComercial || cita.clinic?.name || '',
        } : null,
        source: 'manual',
      });
    }

    const appointments = appts.map((a) => {
      const pid = a.patient?._id ? String(a.patient._id) : null;
      const docFila = doctorDeFila(a);
      const did = idDe(docFila) || null;
      const visit = pid && did ? visitaDe.get(String(a._id)) : null;
      const atendientes = (a.turns || [])
        .filter((t) => t.user)
        .map((t) => ({
          kind: t.kind,
          name: t.user?.name || '—',
          status: t.status,
          serviceName: t.serviceName || '',
        }));
      if (a.attendedByNurse && !(a.turns || []).some((t) => String(t.user?._id) === String(a.attendedByNurse._id))) {
        atendientes.push({ kind: 'enfermeria', name: a.attendedByNurse.name, status: '', serviceName: '' });
      }
      const doctoresTurno = (a.turns || []).filter((t) => t.kind === 'doctor' && t.user);
      const seguimientos = (a.turns || [])
        .filter((t) => t.followUp && parteDe.has(String(t.followUp)))
        .map((t) => parteDe.get(String(t.followUp)));
      const venta = ventaDe.get(String(a._id));
      return {
        id: String(a._id),
        date: a.date,
        startTime: a.startTime,
        patientId: pid,
        patient: nombrePaciente(a.patient),
        status: a.status,
        clinic: a.clinic?.nombreComercial || a.clinic?.name || '',
        // El doctor de la FILA (ver doctorDeFila). En el detalle general —todas
        // las citas de todos los doctores— es lo que dice de quién era cada fila.
        doctorId: did,
        doctorName: docFila?.name || '',
        services: [
          a.serviceName,
          ...(a.additionalServices || []).map((s) => s.name),
          ...(a.services || []).map((s) => s.name),
        ].filter(Boolean),
        atendientes,
        multiprofesional: doctoresTurno.length > 1,
        visitNumber: visit?.numero || null,
        visitsTotal: visit?.total || null,
        payment: {
          agreedValue: a.agreedValue,
          isCanje: a.isCanje,
          isCortesia: !!a.isCortesia,
          advancePayment: a.advancePayment || '',
          advanceAmount: a.advanceAmount,
          advanceMethod: a.advanceMethod || '',
          valueSetAt: a.valueSetAt,
          // Lo facturado de la cita (servicios), cuando se cobró con factura.
          invoicedValue: a._facturado?.ventas ? a._facturado.servicios : null,
          totalValue: appointmentPaymentValue(a),
        },
        venta: venta
          ? { number: venta.saleNumber || '', total: venta.total, date: venta.createdAt }
          : null,
        seguimientos,
        derivaciones: (indicadasDeCita.get(String(a._id)) || []).map((d) => ({
          id: d.id, service: d.service, estado: d.estado, fromDoctor: d.fromDoctor, cita: d.cita,
        })),
      };
    });

    const doctorNames = {};
    for (const a of appts) {
      for (const d of doctoresQueCuentan(a, [], area)) if (d?._id && d.name) doctorNames[String(d._id)] = d.name;
    }

    res.json({
      area,
      start: startDate,
      end: endDate,
      appointments,
      totals: {
        // Del filtro ENTERO, no de la página.
        appointments: total,
        payments: +todas.reduce((sum, a) => sum + num(appointmentPaymentValue(a)), 0).toFixed(2),
        pagePayments: +appointments.reduce((sum, a) => sum + num(a.payment?.totalValue), 0).toFixed(2),
      },
      pagination: { page, limit, total, pages },
      doctorNames,
      referralsByDoctor: Object.fromEntries(derivacionesPorDoctor),
    });
  } catch (e) {
    res.status(500).json({ message: 'Error al obtener el detalle de citas', error: e.message });
  }
};

/**
 * Por qué fecha se filtra el apartado de marketing: la de la CITA (lo de
 * siempre, y lo que usa el resumen por doctor) o el día en que se AGENDÓ.
 */
const FECHA_CALLCENTER = { cita: 'date', agendada: 'createdAt' };

/**
 * LAS CITAS QUE AGENDÓ EL CALL CENTER, incluidas las de agentes DESACTIVADOS.
 *
 * El resumen buscaba a los agentes con `active: true` y después sus citas. Al
 * desactivar a una asesora que se iba, sus agendamientos desaparecían de la
 * pantalla justo cuando hacía falta calcular lo que se le quedaba debiendo. Lo
 * que agendó no deja de haber ocurrido porque se le cierre la cuenta.
 *
 * Cuenta como del call center la cita que:
 *   · creó (o se le acreditó a) un usuario con rol call_center en alguna sede,
 *     esté activo o no; o
 *   · lleva el sello `createdByRole: 'call_center'`, aunque esa persona haya
 *     cambiado de rol después.
 *
 * La sucursal filtra las CITAS, no a los agentes: el call center es único para
 * toda la organización y agenda en sedes en las que no figura.
 */
async function agendamientosCallCenter(req, { select, extra = {} }) {
  const { start, end, clinic } = req.query;
  const { startDate, endDate } = parseRange(start, end);
  const campo = FECHA_CALLCENTER[req.query.fecha] || 'date';

  const usuariosCC = await User.find({ 'clinics.role': 'call_center' })
    .select('name active clinics worksInAllClinics')
    .lean();

  const query = {
    [campo]: { $gte: startDate, $lte: endDate },
    $or: [
      { createdBy: { $in: usuariosCC.map((u) => u._id) } },
      { createdByRole: 'call_center' },
    ],
    ...extra,
  };
  if (clinic !== 'all') query.clinic = clinic || req.clinicId;

  const appts = await Appointment.find(query)
    .populate('clinic', 'name nombreComercial')
    .select(select)
    .lean();

  // Quien agendó por el sello de rol y ya no es call center no está en la
  // lista: se le busca aparte para tener su nombre y si sigue activo.
  const conocidos = new Set(usuariosCC.map((u) => String(u._id)));
  const faltan = [...new Set(appts.map((a) => String(a.createdBy || '')).filter((id) => id && !conocidos.has(id)))];
  const otros = faltan.length
    ? await User.find({ _id: { $in: faltan } }).select('name active').lean()
    : [];
  const usuarios = new Map([...usuariosCC, ...otros].map((u) => [String(u._id), u]));

  /**
   * SOLO AGENTES CON EL PERFIL ACTIVO (nov-2026, a pedido). Antes los desactivados
   * seguían saliendo si habían agendado en el período (para liquidarles lo
   * pendiente); ahora no aparecen ni ellos ni sus citas, en el resumen ni en el
   * listado. Las citas sin usuario identificable tampoco.
   */
  const activo = (a) => usuarios.get(String(a.createdBy || ''))?.active === true;
  return { startDate, endDate, campo, appts: appts.filter(activo), usuariosCC, usuarios };
}

/**
 * ¿NUEVO, NUEVO SIN ASISTIR O RECURRENTE? Lo que cuenta para marketing.
 *
 * Lo que cuenta es la PRIMERA CITA ATENDIDA del paciente. Es nuevo cuando:
 *   · era nuevo al agendarse por primera vez: su cita más antigua (por fecha de
 *     creación) quedó marcada `isFirstVisit`;
 *   · ESTA cita quedó ASISTIDA o COMPLETADA y es la primera suya que se atendió
 *     (de cualquier sucursal). Si faltó a la primera y en vez de reagendarla se
 *     le creó otra, esa otra lleva `isFirstVisit: false` —ya existía una cita—,
 *     pero es la que cuenta en cuanto asiste;
 *   · en su historia no había ya una consulta ANTERIOR ni ficha física escaneada.
 *     La marca se tomó al agendar y la ficha de papel puede haberse subido
 *     después: se vuelve a mirar aquí (ver `citasConHistoriaPrevia`).
 *
 * Las citas no atendidas de un paciente que todavía puede ser nuevo salen como
 * «nuevo sin asistir» (no suman). Si ese paciente ya asistió a una cita
 * POSTERIOR, la que faltó queda como «reemplazada»: ni nuevo ni recurrente, para
 * no contar dos veces a la misma persona. Todo lo demás es recurrente.
 */
const CAMPOS_CLASIFICACION = 'patient date status arrivedAt completedAt';
const CAMPOS_CITA_PACIENTE = 'patient date startTime createdAt status isFirstVisit turns.followUp turns.serumFollowUp turns.extraSerums.serumFollowUp autoSerumFollowUp';
const idPaciente = (a) => String(a.patient?._id || a.patient || '');
/** Orden cronológico de las citas: día, hora y, si empatan, cuál se creó antes. */
const ordenCitas = (a, b) => (new Date(a.date) - new Date(b.date))
  || String(a.startTime || '').localeCompare(String(b.startTime || ''))
  || (new Date(a.createdAt) - new Date(b.createdAt))
  || String(a._id).localeCompare(String(b._id));

async function clasificarAgendamientos(appts) {
  const pacienteIds = [...new Set(appts.map(idPaciente).filter(Boolean))];
  // Solo puede ser nuevo quien alguna vez se agendó como primera vez: el resto
  // (la mayoría) no hace falta ni mirarlo.
  const posibles = pacienteIds.length
    ? await Appointment.distinct('patient', { patient: { $in: pacienteIds }, isFirstVisit: true })
    : [];
  const citasDe = new Map();
  if (posibles.length) {
    for (const c of await Appointment.find({ patient: { $in: posibles } }).select(CAMPOS_CITA_PACIENTE).lean()) {
      const k = String(c.patient);
      if (!citasDe.has(k)) citasDe.set(k, []);
      citasDe.get(k).push(c);
    }
  }

  const porId = new Map();
  const info = new Map();
  const seguimientosDeSusCitas = new Map();
  for (const [k, citas] of citasDe) {
    for (const c of citas) porId.set(String(c._id), c);
    const primeraCreada = citas.reduce(
      (m, c) => (!m || new Date(c.createdAt) < new Date(m.createdAt) ? c : m),
      null
    );
    info.set(k, {
      nuevoAlAgendar: Boolean(primeraCreada?.isFirstVisit),
      primeraAtendida: citas.filter(esAtendida).sort(ordenCitas)[0] || null,
    });
    // Lo que escribieron sus propias citas (la consulta, los sueros de serie)
    // no es historia previa: si faltó a la primera, su suero de serie ya está
    // fechado antes de la segunda.
    seguimientosDeSusCitas.set(k, new Set(
      citas.flatMap((c) => [
        c.autoSerumFollowUp,
        ...(c.turns || []).flatMap((t) => [t.followUp, ...seguimientosDeSueroDelTurno(t)]),
      ])
        .filter(Boolean)
        .map(String)
    ));
  }

  const conHistoria = await citasConHistoriaPrevia(
    appts.filter((a) => info.get(idPaciente(a))?.nuevoAlAgendar),
    { ignorar: seguimientosDeSusCitas }
  );

  const tipo = new Map();
  for (const a of appts) {
    const id = String(a._id);
    const p = info.get(idPaciente(a));
    if (!p?.nuevoAlAgendar || conHistoria.has(id)) { tipo.set(id, 'recurrente'); continue; }
    const primera = p.primeraAtendida;
    if (esAtendida(a)) tipo.set(id, String(primera?._id) === id ? 'nuevo' : 'recurrente');
    else if (!primera) tipo.set(id, 'nuevoSinAsistir');
    else if (ordenCitas(primera, porId.get(id) || a) < 0) tipo.set(id, 'recurrente');
    else tipo.set(id, 'reemplazada');
  }
  return tipo;
}

/**
 * El chat de cada paciente, para el botón «Chat» del listado. Primero el que
 * está vinculado al paciente; si no hay, el de su teléfono (la conversación se
 * identifica por el número). El teléfono NO sale en la respuesta: marketing no
 * lo ve, solo recibe el id del chat al que saltar.
 */
async function chatsDePacientes(patientIds) {
  const ids = [...new Set(patientIds.filter(Boolean).map(String))];
  const out = new Map();
  if (!ids.length) return out;
  const vinculados = await Conversation.find({ patient: { $in: ids } })
    .select('_id patient lastMessageAt')
    .sort({ lastMessageAt: -1 })
    .lean();
  for (const c of vinculados) {
    const pid = String(c.patient);
    if (!out.has(pid)) out.set(pid, String(c._id));
  }
  const faltan = ids.filter((id) => !out.has(id));
  if (!faltan.length) return out;
  const pacientes = await Patient.find({ _id: { $in: faltan } }).select('phone whatsapp').lean();
  const telDe = new Map();
  for (const pac of pacientes) {
    for (const t of [pac.whatsapp, pac.phone]) {
      const n = normalizePhone(t);
      if (n.ok && !telDe.has(n.phone)) telDe.set(n.phone, String(pac._id));
    }
  }
  if (!telDe.size) return out;
  const porTelefono = await Conversation.find({ phone: { $in: [...telDe.keys()] } })
    .select('_id phone lastMessageAt')
    .sort({ lastMessageAt: -1 })
    .lean();
  for (const c of porTelefono) {
    const pid = telDe.get(String(c.phone));
    if (pid && !out.has(pid)) out.set(pid, String(c._id));
  }
  return out;
}

/**
 * TARIFA POR PACIENTE NUEVO (nov-2026, ver models/CallCenterRate). Vale la última
 * vigente el día en que el paciente contó como nuevo (cuando asistió): primero la
 * del agente y, si no tiene, la general.
 */
const fechaNuevo = (a) => a.arrivedAt || a.completedAt || a.date;
const cargarTarifasCC = () => CallCenterRate.find().sort({ validFrom: -1, createdAt: -1 }).lean();
function tarifaCC(tarifas, agentId, fecha) {
  const dia = new Date(fecha);
  const vigentes = tarifas.filter((t) => new Date(t.validFrom) <= dia);
  return vigentes.find((t) => t.user && String(t.user) === String(agentId || ''))
    || vigentes.find((t) => !t.user)
    || null;
}
const porSucursalOrdenado = (mapa) => [...mapa.values()]
  .map((p) => ({ ...p, ganado: r2cc(p.ganado) }))
  .sort((x, y) => y.nuevos - x.nuevos || x.clinic.localeCompare(y.clinic));
const sucursalDeCita = (a) => a.clinic?.nombreComercial || a.clinic?.name || 'Sin sucursal';
const r2cc = (n) => Math.round((Number(n) || 0) * 100) / 100;

/** Nombre del agente de una cita: el usuario, o el nombre sellado si ya no existe. */
const nombreAgente = (usuarios, a) =>
  usuarios.get(String(a.createdBy || ''))?.name || a.createdByName || 'Sin agente';

/**
 * Resumen de AGENDAMIENTOS por agente de call center: cuántas citas agendó cada
 * uno y de esas cuántas fueron para pacientes NUEVOS (ya asistidos), NUEVOS SIN
 * ASISTIR (no suman) y RECURRENTES —ver `clasificarAgendamientos`—. Mismo
 * alcance de fechas/sucursal que el resumen por doctor.
 *
 * Los agentes ACTIVOS salen siempre (aunque no agendaran nada, para ver quién
 * está en cero); los desactivados solo si agendaron en el período.
 */
exports.callCenterSummary = async (req, res) => {
  try {
    const { clinic } = req.query;
    const {
      startDate, endDate, campo, appts, usuariosCC, usuarios,
    } = await agendamientosCallCenter(req, { select: `createdBy createdByName clinic ${CAMPOS_CLASIFICACION}` });
    const [tipo, tarifas] = await Promise.all([clasificarAgendamientos(appts), cargarTarifasCC()]);

    const filaVacia = (name) => ({
      name, total: 0, nuevos: 0, nuevosSinAsistir: 0, recurrentes: 0, ganado: 0, sinTarifa: 0,
      clinics: new Set(), porSucursal: new Map(),
    });
    // Nuevos y lo ganado por sucursal, de todo el call center.
    const sucursales = new Map();
    const sumar = (mapa, suc, monto) => {
      const p = mapa.get(suc) || { clinic: suc, nuevos: 0, ganado: 0 };
      p.nuevos += 1;
      p.ganado += monto;
      mapa.set(suc, p);
    };
    const porAgente = new Map();
    for (const a of appts) {
      const id = String(a.createdBy || `nombre:${a.createdByName || ''}`);
      let fila = porAgente.get(id);
      if (!fila) {
        fila = filaVacia(nombreAgente(usuarios, a));
        porAgente.set(id, fila);
      }
      fila.total += 1;
      const t = tipo.get(String(a._id));
      if (t === 'nuevo') {
        fila.nuevos += 1;
        const tarifa = tarifaCC(tarifas, a.createdBy, fechaNuevo(a));
        const monto = tarifa ? tarifa.amount : 0;
        fila.ganado += monto;
        if (!tarifa) fila.sinTarifa += 1;
        sumar(fila.porSucursal, sucursalDeCita(a), monto);
        sumar(sucursales, sucursalDeCita(a), monto);
      } else if (t === 'nuevoSinAsistir') fila.nuevosSinAsistir += 1;
      // La que faltó y se reemplazó por otra ya atendida: solo suma a «Agendadas».
      else if (t === 'recurrente') fila.recurrentes += 1;
      const nombreSucursal = a.clinic?.nombreComercial || a.clinic?.name;
      if (nombreSucursal) fila.clinics.add(nombreSucursal);
    }

    // Activos de la sede elegida (o de todas) que no agendaron: van en cero.
    const sede = clinic === 'all' ? null : String(clinic || req.clinicId);
    for (const u of usuariosCC) {
      const id = String(u._id);
      if (!u.active || porAgente.has(id)) continue;
      const trabajaAqui = !sede || u.worksInAllClinics ||
        (u.clinics || []).some((c) => c.role === 'call_center' && String(c.clinic) === sede);
      if (trabajaAqui) porAgente.set(id, filaVacia(u.name));
    }

    const agents = [...porAgente.entries()]
      .map(([id, f]) => {
        const usuario = usuarios.get(id);
        return {
          userId: id,
          name: f.name,
          // Desactivado = su cuenta está cerrada; sus agendamientos siguen contando.
          inactive: usuario ? usuario.active === false : true,
          clinics: [...f.clinics],
          total: f.total,
          nuevos: f.nuevos,
          nuevosSinAsistir: f.nuevosSinAsistir,
          recurrentes: f.recurrentes,
          ganado: r2cc(f.ganado),
          // Nuevos que no tenían tarifa vigente ese día (ganan $0).
          sinTarifa: f.sinTarifa,
          porSucursal: porSucursalOrdenado(f.porSucursal),
        };
      })
      .sort((a, b) => b.total - a.total || a.name.localeCompare(b.name));

    res.json({
      start: startDate,
      end: endDate,
      fecha: campo === 'createdAt' ? 'agendada' : 'cita',
      agents,
      totals: {
        total: appts.length,
        nuevos: agents.reduce((t, a) => t + a.nuevos, 0),
        nuevosSinAsistir: agents.reduce((t, a) => t + a.nuevosSinAsistir, 0),
        recurrentes: agents.reduce((t, a) => t + a.recurrentes, 0),
        ganado: r2cc(agents.reduce((t, a) => t + a.ganado, 0)),
        sinTarifa: agents.reduce((t, a) => t + a.sinTarifa, 0),
      },
      porSucursal: porSucursalOrdenado(sucursales),
    });
  } catch (e) {
    res.status(500).json({ message: 'Error al calcular el resumen de call center', error: e.message });
  }
};

/**
 * LOS PACIENTES NUEVOS QUE AGENDÓ EL CALL CENTER, uno por uno.
 *
 * El resumen decía «Nuevos 12» y nada más: para pagar la captación había que
 * saber QUIÉNES eran, cuándo se agendaron y cuándo los dio el sistema por
 * nuevos. Solo salen los que cuentan como nuevos para la comisión (ver
 * `clasificarAgendamientos`): su PRIMERA cita ATENDIDA —aunque antes faltara a
 * otra—, sin consulta previa ni ficha física. Se da por nuevo cuando asistió.
 *
 * Filtros: los mismos del resumen (fechas, sucursal, `fecha=cita|agendada`) y
 * `agent` para ver los de una sola persona.
 *
 * PAGINADO DE 200 EN 200 (`page`, `limit`): con un mes entero de call center
 * salían cientos de filas de golpe y la pantalla tardaba en cargar. La historia
 * previa no se puede preguntar en la consulta a Mongo, así que se filtra sobre
 * las candidatas (livianas) y se pide completa solo la página que se enseña.
 */
const NUEVOS_POR_PAGINA = 200;
exports.callCenterNewPatients = async (req, res) => {
  try {
    // Sin filtrar por `isFirstVisit`: la cita que se creó tras una falta no la
    // lleva y aun así puede ser la primera atendida.
    const extra = { status: { $in: ESTADOS_ATENDIDA } };
    if (req.query.agent) {
      if (!mongoose.Types.ObjectId.isValid(req.query.agent)) {
        return res.status(400).json({ message: 'Agente no válido' });
      }
      extra.createdBy = new mongoose.Types.ObjectId(req.query.agent);
    }
    const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || NUEVOS_POR_PAGINA, 1), 500);
    const page = Math.max(parseInt(req.query.page, 10) || 1, 1);
    const { appts: candidatas, usuarios } = await agendamientosCallCenter(req, {
      select: `createdAt createdBy ${CAMPOS_CLASIFICACION}`,
      extra,
    });
    const tipo = await clasificarAgendamientos(candidatas);
    // Lo último agendado primero.
    const nuevas = candidatas
      .filter((a) => tipo.get(String(a._id)) === 'nuevo')
      .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt) || String(b._id).localeCompare(String(a._id)));
    const total = nuevas.length;
    const idsPagina = nuevas.slice((page - 1) * limit, page * limit).map((a) => a._id);
    const orden = new Map(idsPagina.map((id, i) => [String(id), i]));
    const appts = (await Appointment.find({ _id: { $in: idsPagina } })
      .populate('clinic', 'name nombreComercial')
      .populate('patient', 'firstName lastName createdAt')
      .select('patient date startTime createdAt createdBy createdByName status clinic serviceName services arrivedAt completedAt')
      .lean())
      .sort((a, b) => orden.get(String(a._id)) - orden.get(String(b._id)));
    const [chatDe, tarifas, ventas] = await Promise.all([
      chatsDePacientes(appts.map((a) => a.patient?._id)),
      cargarTarifasCC(),
      // Lo que se le hizo/vendió en esa primera cita: sus ventas vigentes.
      Sale.find({ appointment: { $in: idsPagina }, status: 'completada' })
        .select('appointment saleNumber total items.productName items.quantity')
        .lean(),
    ]);
    const ventasDe = new Map();
    for (const v of ventas) {
      const k = String(v.appointment);
      if (!ventasDe.has(k)) ventasDe.set(k, []);
      ventasDe.get(k).push(v);
    }

    const patients = appts
      .map((a) => {
        const agente = usuarios.get(String(a.createdBy || ''));
        const tarifa = tarifaCC(tarifas, a.createdBy, fechaNuevo(a));
        const susVentas = ventasDe.get(String(a._id)) || [];
        return {
          appointmentId: String(a._id),
          patientId: a.patient?._id ? String(a.patient._id) : null,
          patient: nombrePaciente(a.patient),
          patientRegisteredAt: a.patient?.createdAt || null,
          // Para los botones de la fila: su chat (si tiene) y la cita.
          chatId: a.patient?._id ? chatDe.get(String(a.patient._id)) || null : null,
          agentId: a.createdBy ? String(a.createdBy) : null,
          agent: nombreAgente(usuarios, a),
          agentInactive: agente ? agente.active === false : true,
          scheduledAt: a.createdAt,
          // Cuenta como nuevo desde que asistió a esa primera cita.
          markedNewAt: a.arrivedAt || a.completedAt || a.date,
          appointmentDate: a.date,
          startTime: a.startTime || '',
          status: a.status,
          attendedAt: a.completedAt || a.arrivedAt || null,
          clinic: a.clinic?.nombreComercial || a.clinic?.name || '',
          services: [a.serviceName, ...(a.services || []).map((s) => s.name)].filter(Boolean),
          // Lo facturado en esa cita: qué se le hizo y por cuánto.
          billedItems: susVentas.flatMap((v) => (v.items || []).map((it) => (
            Number(it.quantity) > 1 ? `${it.productName} ×${it.quantity}` : it.productName
          ))).filter(Boolean),
          billedTotal: susVentas.length ? r2cc(susVentas.reduce((t, v) => t + (Number(v.total) || 0), 0)) : null,
          saleNumbers: susVentas.map((v) => v.saleNumber).filter(Boolean),
          // Lo que gana el agente por este paciente (null = no había tarifa vigente).
          commission: tarifa ? tarifa.amount : null,
        };
      });

    res.json({
      patients,
      total,
      pagination: { page, limit, total, pages: Math.max(Math.ceil(total / limit), 1) },
    });
  } catch (e) {
    res.status(500).json({ message: 'Error al listar los pacientes nuevos del call center', error: e.message });
  }
};

/**
 * DETALLE DEL CALL CENTER (nov-2026): todas las citas que agendó un agente (o
 * todos, `agent` vacío o 'todos'), cada una con su TIPO —nuevo, recurrente, nuevo
 * sin asistir o reemplazada (ver `clasificarAgendamientos`)—, lo que se le
 * facturó en esa cita, lo que gana el agente si es nuevo y los enlaces de la fila.
 * Es el equivalente de «Ver citas» de los doctores, en su propia pestaña.
 *
 * Filtros: los del resumen (fechas, sucursal, `fecha=cita|agendada`), `status`
 * (lista de estados; vacío = todos), `tipo` (lista; vacío = todos), `page`/`limit`.
 * `counts` cuenta por tipo con los demás filtros pero SIN el de tipo, para que
 * los botones del filtro digan cuántos hay de cada uno.
 */
const TIPOS_CC = ['nuevo', 'recurrente', 'nuevoSinAsistir', 'reemplazada'];
exports.callCenterAppointments = async (req, res) => {
  try {
    const extra = {};
    const agente = req.query.agent && req.query.agent !== 'todos' ? req.query.agent : null;
    if (agente) {
      if (!mongoose.Types.ObjectId.isValid(agente)) return res.status(400).json({ message: 'Agente no válido' });
      extra.createdBy = new mongoose.Types.ObjectId(agente);
    }
    const estados = String(req.query.status || '').split(',').map((x) => x.trim()).filter(Boolean);
    if (estados.length) extra.status = { $in: estados };
    const tipos = String(req.query.tipo || '').split(',').map((x) => x.trim()).filter((x) => TIPOS_CC.includes(x));
    const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || NUEVOS_POR_PAGINA, 1), 500);
    const page = Math.max(parseInt(req.query.page, 10) || 1, 1);

    const { startDate, endDate, appts: candidatas, usuarios } = await agendamientosCallCenter(req, {
      select: `createdAt createdBy startTime ${CAMPOS_CLASIFICACION}`,
      extra,
    });
    const [tipo, tarifas] = await Promise.all([clasificarAgendamientos(candidatas), cargarTarifasCC()]);
    const counts = Object.fromEntries(TIPOS_CC.map((t) => [t, 0]));
    let ganado = 0;
    for (const a of candidatas) {
      const t = tipo.get(String(a._id));
      counts[t] = (counts[t] || 0) + 1;
      if (t === 'nuevo') ganado += tarifaCC(tarifas, a.createdBy, fechaNuevo(a))?.amount || 0;
    }
    // La cita más reciente primero.
    const filtradas = candidatas
      .filter((a) => !tipos.length || tipos.includes(tipo.get(String(a._id))))
      .sort((a, b) => ordenCitas(b, a));
    const total = filtradas.length;
    const idsPagina = filtradas.slice((page - 1) * limit, page * limit).map((a) => a._id);
    const orden = new Map(idsPagina.map((id, i) => [String(id), i]));
    const appts = (await Appointment.find({ _id: { $in: idsPagina } })
      .populate('clinic', 'name nombreComercial')
      .populate('patient', 'firstName lastName createdAt')
      .select('patient date startTime createdAt createdBy createdByName status clinic serviceName services arrivedAt completedAt')
      .lean())
      .sort((a, b) => orden.get(String(a._id)) - orden.get(String(b._id)));
    const [chatDe, ventas] = await Promise.all([
      chatsDePacientes(appts.map((a) => a.patient?._id)),
      Sale.find({ appointment: { $in: idsPagina }, status: 'completada' })
        .select('appointment saleNumber total items.productName items.quantity')
        .lean(),
    ]);
    const ventasDe = new Map();
    for (const v of ventas) {
      const k = String(v.appointment);
      if (!ventasDe.has(k)) ventasDe.set(k, []);
      ventasDe.get(k).push(v);
    }

    const rows = appts.map((a) => {
      const t = tipo.get(String(a._id));
      const susVentas = ventasDe.get(String(a._id)) || [];
      const tarifa = t === 'nuevo' ? tarifaCC(tarifas, a.createdBy, fechaNuevo(a)) : null;
      return {
        appointmentId: String(a._id),
        tipo: t,
        patientId: a.patient?._id ? String(a.patient._id) : null,
        patient: nombrePaciente(a.patient),
        patientRegisteredAt: a.patient?.createdAt || null,
        chatId: a.patient?._id ? chatDe.get(String(a.patient._id)) || null : null,
        agentId: a.createdBy ? String(a.createdBy) : null,
        agent: nombreAgente(usuarios, a),
        scheduledAt: a.createdAt,
        markedNewAt: t === 'nuevo' ? fechaNuevo(a) : null,
        appointmentDate: a.date,
        startTime: a.startTime || '',
        status: a.status,
        attendedAt: a.completedAt || a.arrivedAt || null,
        clinic: a.clinic?.nombreComercial || a.clinic?.name || '',
        services: [a.serviceName, ...(a.services || []).map((x) => x.name)].filter(Boolean),
        billedItems: susVentas.flatMap((v) => (v.items || []).map((it) => (
          Number(it.quantity) > 1 ? `${it.productName} ×${it.quantity}` : it.productName
        ))).filter(Boolean),
        billedTotal: susVentas.length ? r2cc(susVentas.reduce((x, v) => x + (Number(v.total) || 0), 0)) : null,
        saleNumbers: susVentas.map((v) => v.saleNumber).filter(Boolean),
        // Solo los nuevos pagan; null en un nuevo = sin tarifa vigente ese día.
        commission: tarifa ? tarifa.amount : null,
      };
    });

    res.json({
      start: startDate,
      end: endDate,
      agentName: agente ? usuarios.get(agente)?.name || null : null,
      rows,
      counts,
      totals: { appointments: candidatas.length, ganado: r2cc(ganado) },
      pagination: { page, limit, total, pages: Math.max(Math.ceil(total / limit), 1) },
    });
  } catch (e) {
    res.status(500).json({ message: 'Error al cargar los agendamientos del call center', error: e.message });
  }
};

/**
 * PDF DEL CALL CENTER POR AGENTE (dic-2026, pedido de marketing). Igual que el PDF de los
 * doctores, pero ordenado POR SUCURSAL: solo los pacientes nuevos que generan comisión,
 * con su tarifa y el total a pagar. Mismos filtros que el resumen (fechas,
 * sucursal, `fecha=cita|agendada`) y `agent`. Sale de las mismas funciones que el resumen
 * (`agendamientosCallCenter`, `clasificarAgendamientos`, `tarifaCC`): no puede decir otra cifra.
 */
exports.callCenterReportPdf = async (req, res) => {
  try {
    const agente = req.query.agent;
    if (!agente || !mongoose.Types.ObjectId.isValid(agente)) return res.status(400).json({ message: 'Agente no válido' });
    const { startDate, endDate, campo, appts, usuarios } = await agendamientosCallCenter(req, {
      select: `createdAt createdBy createdByName clinic startTime serviceName services ${CAMPOS_CLASIFICACION}`,
      extra: { createdBy: new mongoose.Types.ObjectId(agente) },
    });
    const [tipo, tarifas] = await Promise.all([clasificarAgendamientos(appts), cargarTarifasCC()]);
    const nombre = usuarios.get(String(agente))?.name || 'Call center';

    // El PDF de liquidación solo incluye atenciones que generan comisión.
    const sucursales = new Map();
    const deSucursal = (suc) => {
      if (!sucursales.has(suc)) sucursales.set(suc, { clinic: suc, nuevos: 0, ganado: 0, filas: [] });
      return sucursales.get(suc);
    };
    const nuevosIds = [];
    for (const a of appts) {
      if (tipo.get(String(a._id)) !== 'nuevo') continue;
      const tarifa = tarifaCC(tarifas, a.createdBy, fechaNuevo(a));
      if (!tarifa || !(tarifa.amount > 0)) continue;
      const s = deSucursal(sucursalDeCita(a));
      s.nuevos += 1;
      s.ganado += tarifa.amount;
      nuevosIds.push(a._id);
      s.filas.push({ id: String(a._id), cita: a, comision: tarifa.amount });
    }
    // El nombre del paciente solo hace falta para los nuevos (los que van en el detalle).
    const pacientes = new Map((await Appointment.find({ _id: { $in: nuevosIds } })
      .populate('patient', 'firstName lastName').select('patient').lean())
      .map((a) => [String(a._id), nombrePaciente(a.patient)]));

    const lista = [...sucursales.values()]
      .map((s) => ({ ...s, ganado: r2cc(s.ganado) }))
      .sort((x, y) => y.nuevos - x.nuevos || x.clinic.localeCompare(y.clinic));
    const tot = lista.reduce((t, s) => ({
      nuevos: t.nuevos + s.nuevos, ganado: r2cc(t.ganado + s.ganado),
    }), { nuevos: 0, ganado: 0 });

    const fmtMoney = (v) => `$${Number(v || 0).toFixed(2)}`;
    // La fecha de la cita es un día (medianoche UTC, como en el PDF de doctores); la de
    // agendado es un instante: se lee en hora de Ecuador.
    const diaCita = (d) => (d ? new Date(d).toISOString().slice(0, 10).split('-').reverse().join('/') : '—');
    const fechaCorta = (d) => (d ? new Date(d).toLocaleDateString('es-EC', { timeZone: 'America/Guayaquil', day: '2-digit', month: '2-digit', year: 'numeric' }) : '—');
    const diaFiltro = (v, d) => (/^\d{4}-\d{2}-\d{2}/.test(String(v || '')) ? String(v).slice(0, 10).split('-').reverse().join('/') : fechaCorta(d));
    const rango = `${diaFiltro(req.query.start, startDate)} — ${diaFiltro(req.query.end, endDate)}`;
    const sedeFiltro = req.query.clinic === 'all' ? null
      : await require('../models/Clinic').findById(req.query.clinic || req.clinicId).select('name nombreComercial').lean().catch(() => null);
    const sucursalFiltro = req.query.clinic === 'all' ? 'Todas' : (sedeFiltro?.nombreComercial || sedeFiltro?.name || 'La sucursal activa');

    const filasResumen = lista.length
      ? lista.map((s) => `
            <tr>
              <td>${escapeHtml(s.clinic)}</td>
              <td class="num">${s.nuevos}</td>
              <td class="num">${fmtMoney(s.ganado)}</td>
            </tr>`).join('')
      : '<tr><td colspan="3" class="vacio">Sin comisiones en el período.</td></tr>';

    const bloques = lista.filter((s) => s.filas.length).map((s) => {
      const filas = s.filas
        .sort((x, y) => new Date(fechaNuevo(x.cita)) - new Date(fechaNuevo(y.cita)))
        .map(({ id, cita, comision }) => `
            <tr>
              <td>${escapeHtml(fechaCorta(cita.createdAt))}</td>
              <td>${escapeHtml(diaCita(cita.date))}${cita.startTime ? ` ${escapeHtml(cita.startTime)}` : ''}</td>
              <td>${escapeHtml(pacientes.get(id) || '—')}</td>
              <td>${escapeHtml([cita.serviceName, ...(cita.services || []).map((x) => x.name)].filter(Boolean).join(', ') || '—')}</td>
              <td class="num">${fmtMoney(comision)}</td>
            </tr>`).join('');
      return `
  <div class="sucursal">
    <div class="subtitulo">${escapeHtml(s.clinic)} <span class="resumen">· ${s.nuevos} nuevo${s.nuevos === 1 ? '' : 's'} · ${fmtMoney(s.ganado)}</span></div>
    <table>
      <thead><tr><th>Agendada</th><th>Cita</th><th>Paciente nuevo</th><th>Servicio</th><th class="num">Comisión</th></tr></thead>
      <tbody>${filas}</tbody>
      <tfoot><tr><td colspan="4" class="lbl">Total ${escapeHtml(s.clinic)}</td><td class="num"><b>${fmtMoney(s.ganado)}</b></td></tr></tfoot>
    </table>
  </div>`;
    }).join('');

    const html = `
<!DOCTYPE html>
<html><head><meta charset="utf-8"/>
<title>Reporte de call center - ${escapeHtml(nombre)}</title>
<style>
  body { font-family: Arial, sans-serif; color: #1e293b; padding: 26px; font-size: 12px; }
  h1 { color: #047857; margin: 0 0 4px 0; font-size: 20px; }
  .header { border-bottom: 2px solid #10b981; padding-bottom: 10px; margin-bottom: 14px; }
  .meta { margin-bottom: 14px; color: #475569; }
  table { width: 100%; border-collapse: collapse; margin-top: 6px; }
  th { background: #ecfdf5; text-align: left; padding: 6px 8px; border: 1px solid #e2e8f0; font-size: 11px; }
  td { padding: 5px 8px; border: 1px solid #e2e8f0; }
  tfoot td { background: #f8fafc; }
  tfoot .lbl { text-align: right; color: #475569; }
  .num { text-align: right; white-space: nowrap; }
  .vacio { text-align: center; color: #94a3b8; padding: 14px; }
  .cero td { color: #94a3b8; }
  .sucursal { page-break-inside: auto; margin-top: 6px; }
  .subtitulo { font-size: 13px; font-weight: bold; color: #047857; margin-top: 16px; text-transform: uppercase; letter-spacing: 0.4px; }
  .subtitulo .resumen { text-transform: none; color: #475569; font-weight: normal; letter-spacing: 0; }
  .totales { margin-top: 14px; width: 50%; margin-left: auto; }
  .totales td { border: none; padding: 3px 8px; }
  .totales .lbl { text-align: right; color: #475569; }
  .totales .val { text-align: right; font-weight: bold; white-space: nowrap; }
  .totales .final .lbl, .totales .final .val { font-size: 13px; color: #047857; border-top: 2px solid #10b981; padding-top: 6px; }
  .nota { font-size: 10px; color: #64748b; margin-top: 6px; }
  .footer { margin-top: 26px; font-size: 10px; color: #64748b; border-top: 1px dashed #cbd5e1; padding-top: 8px; }
</style>
</head>
<body>
  <div class="header">
    <h1>Reporte de comisiones · Call center</h1>
    <div>Agente: <b>${escapeHtml(nombre)}</b></div>
  </div>

  <div class="meta">
    Período: <b>${rango}</b> (por fecha ${campo === 'createdAt' ? 'en que se agendó' : 'de la cita'})
    &nbsp;·&nbsp; Sucursal: ${escapeHtml(sucursalFiltro)}
  </div>

  <div class="subtitulo">Resumen por sucursal</div>
  <table>
    <thead><tr><th>Sucursal</th><th class="num">Pacientes nuevos</th><th class="num">A pagar</th></tr></thead>
    <tbody>${filasResumen}</tbody>
    ${lista.length > 1 ? `<tfoot><tr><td class="lbl">Total</td><td class="num">${tot.nuevos}</td><td class="num"><b>${fmtMoney(tot.ganado)}</b></td></tr></tfoot>` : ''}
  </table>
  <p class="nota">Pacientes nuevos con comisión por su primera cita asistida o completada, según la tarifa vigente el día en que asistieron.</p>

  ${bloques ? `<div class="subtitulo" style="margin-top:20px">Pacientes nuevos por sucursal</div>${bloques}` : ''}

  <table class="totales">
    <tr><td class="lbl">Pacientes nuevos:</td><td class="val">${tot.nuevos}</td></tr>
    <tr class="final"><td class="lbl">Total a pagar:</td><td class="val">${fmtMoney(tot.ganado)}</td></tr>
  </table>

  <div class="footer">
    Generado el ${new Date().toLocaleString('es-EC', { timeZone: 'America/Guayaquil' })} · Sistema de gestión clínica
  </div>
</body></html>`;

    const puppeteer = require('puppeteer');
    const browser = await puppeteer.launch({ headless: 'new', args: ['--no-sandbox', '--disable-setuid-sandbox'] });
    let pdfBuffer;
    try {
      const page = await browser.newPage();
      await page.setContent(html, { waitUntil: 'networkidle0' });
      pdfBuffer = await page.pdf({ format: 'A4', margin: { top: '15mm', bottom: '15mm', left: '12mm', right: '12mm' } });
    } finally {
      await browser.close();
    }

    const slug = nombre.toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '') || 'call_center';
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition',
      `attachment; filename="call_center_${slug}_${startDate.toISOString().slice(0, 10)}_${endDate.toISOString().slice(0, 10)}.pdf"`);
    res.end(pdfBuffer);
  } catch (e) {
    console.error('Error generando PDF del call center:', e);
    res.status(500).json({ message: 'Error al generar el PDF del call center', error: e.message });
  }
};

/** Tarifas del call center por paciente nuevo, la más reciente primero. */
exports.listCallCenterRates = async (req, res) => {
  try {
    const rates = await CallCenterRate.find()
      .populate('user', 'name active')
      .populate('createdBy', 'name')
      .sort({ validFrom: -1, createdAt: -1 })
      .lean();
    res.json(rates.map((r) => ({
      _id: r._id,
      userId: r.user?._id ? String(r.user._id) : null,
      userName: r.user?.name || null,
      amount: r.amount,
      validFrom: r.validFrom,
      note: r.note || '',
      createdBy: r.createdBy?.name || '',
      createdAt: r.createdAt,
    })));
  } catch (e) {
    res.status(500).json({ message: 'Error al cargar las tarifas del call center', error: e.message });
  }
};

/** Agentes de call center ACTIVOS, para escoger a quién va una tarifa. */
exports.callCenterAgents = async (req, res) => {
  try {
    const agentes = await User.find({ 'clinics.role': 'call_center', active: true })
      .select('name')
      .sort({ name: 1 })
      .lean();
    res.json(agentes.map((u) => ({ _id: String(u._id), name: u.name })));
  } catch (e) {
    res.status(500).json({ message: 'Error al cargar los agentes', error: e.message });
  }
};

/** Nueva tarifa: { user (vacío = todos los agentes), amount, validFrom 'AAAA-MM-DD', note }. */
exports.createCallCenterRate = async (req, res) => {
  try {
    const { user, amount, validFrom, note } = req.body || {};
    const monto = Number(amount);
    if (amount === '' || amount == null || !Number.isFinite(monto) || monto < 0) {
      return res.status(400).json({ message: 'Escribe un valor válido (0 o más)' });
    }
    if (!validFrom || !/^\d{4}-\d{1,2}-\d{1,2}/.test(String(validFrom))) {
      return res.status(400).json({ message: 'Escoge desde qué fecha rige la tarifa' });
    }
    let userId = null;
    if (user) {
      if (!mongoose.Types.ObjectId.isValid(user)) return res.status(400).json({ message: 'Agente no válido' });
      if (!(await User.exists({ _id: user }))) return res.status(400).json({ message: 'El agente no existe' });
      userId = user;
    }
    const rate = await CallCenterRate.create({
      user: userId,
      amount: r2cc(monto),
      validFrom: parseRange(validFrom, validFrom).startDate,
      note: String(note || '').trim(),
      createdBy: req.user?._id || req.user?.id,
    });
    res.status(201).json(rate);
  } catch (e) {
    res.status(500).json({ message: 'No se pudo guardar la tarifa', error: e.message });
  }
};

exports.deleteCallCenterRate = async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) return res.status(400).json({ message: 'Tarifa no válida' });
    const r = await CallCenterRate.findByIdAndDelete(req.params.id);
    if (!r) return res.status(404).json({ message: 'Tarifa no encontrada' });
    res.json({ message: 'Tarifa eliminada' });
  } catch (e) {
    res.status(500).json({ message: 'No se pudo eliminar la tarifa', error: e.message });
  }
};

// ─────────── Contabilización de comisiones ───────────

/** Lista las contabilizaciones de comisiones registradas. */
exports.listPostings = async (req, res) => {
  try {
    const items = await CommissionPosting.find({ clinic: req.clinicId })
      .populate('journalEntry', 'number date status')
      .populate('createdBy', 'name')
      .sort({ createdAt: -1 })
      .limit(200);
    res.json(items);
  } catch (e) {
    res.status(500).json({ message: 'Error al obtener contabilizaciones', error: e.message });
  }
};

/**
 * Genera el asiento contable de las comisiones devengadas en un rango:
 *   Débito  gasto de comisiones (por la cuenta de cada regla, o "Comisiones al
 *           personal" si la regla no tiene cuenta asignada)
 *   Crédito comisiones por pagar al personal (pasivo)
 * Es idempotente: bloquea si ya existe una contabilización vigente que se
 * solape con el rango indicado.
 */
exports.postCommissions = async (req, res) => {
  try {
    const { start, end, notes } = req.body;
    const { startDate, endDate } = parseRange(start, end);

    // Evitar doble contabilización de rangos solapados.
    const overlap = await CommissionPosting.findOne({
      clinic: req.clinicId,
      status: 'CONTABILIZADO',
      start: { $lte: endDate },
      end: { $gte: startDate },
    });
    if (overlap) {
      return res.status(400).json({
        message: `Ya existe una contabilización de comisiones (${overlap.start.toISOString().slice(0, 10)} a ${overlap.end.toISOString().slice(0, 10)}) que se solapa con este período. Anúlala antes de volver a contabilizar.`,
      });
    }

    const { rules, detail } = await computeCommissions(req.clinicId, startDate, endDate);
    if (!rules.length) return res.status(400).json({ message: 'No hay reglas de comisión activas' });
    const oldPatientRules = rules.filter((r) => r.managedFromDoctorCommissions && r.doctorCommissionScope === 'patient' && r.amountType === 'percent'
      && !rules.some((s) => s.managedFromDoctorCommissions && (s.doctorCommissionScope || 'service') === 'service'
        && s.appointmentService && idDe(s.doctorServiceDoctor) === idDe(r.doctorServiceDoctor)));
    if (oldPatientRules.length) {
      const professionals = await User.find({ _id: { $in: oldPatientRules.map((r) => r.doctorServiceDoctor) } }).select('name clinics').lean();
      if (professionals.some((u) => !esRosiEcheverria(u) && !(u.clinics || []).some((c) => c.role === NURSE_ROLE))) {
        return res.status(409).json({ message: 'Configura los servicios de las antiguas bases porcentuales antes de contabilizar.', code: 'COMMISSION_SERVICE_CONFIGURATION_REQUIRED' });
      }
    }
    if (detail.some((d) => d.pendingBase)) return res.status(409).json({
      message: 'Hay citas sin una base completa para la comisión. Verifica sus cobros o corrige la base antes de contabilizar el período.',
      code: 'COMMISSION_BASE_PENDING',
    });

    const { byUser, total } = summarize(detail);
    if (total <= 0) {
      return res.status(400).json({ message: 'No hay comisiones con monto ($) para contabilizar en este período' });
    }

    // Agrupar el débito por cuenta de gasto: cada regla puede tener su cuenta.
    // Si no la tiene, se usa el rol configurable "Comisiones al personal".
    const defaultExpense = await getAccount(req.clinicId, 'comisionesPersonal');
    const byAccount = new Map(); // accountId -> { account, amount }
    for (const d of detail) {
      if (!d.amount) continue;
      const accId = d.ruleAccount ? String(d.ruleAccount) : String(defaultExpense._id);
      const prev = byAccount.get(accId) || { accountId: d.ruleAccount || defaultExpense._id, amount: 0 };
      prev.amount += d.amount;
      byAccount.set(accId, prev);
    }

    const lines = [];
    for (const { accountId, amount } of byAccount.values()) {
      const amt = +amount.toFixed(2);
      if (amt <= 0) continue;
      lines.push({ account: accountId, debit: amt, credit: 0, description: 'Comisiones devengadas' });
    }
    const porPagar = await getAccount(req.clinicId, 'comisionesPorPagar');
    lines.push({ account: porPagar._id, debit: 0, credit: +total.toFixed(2), description: 'Comisiones por pagar al personal' });

    const periodLabel = `${startDate.toISOString().slice(0, 10)} a ${endDate.toISOString().slice(0, 10)}`;
    const entry = await createEntry({
      clinicId: req.clinicId, date: endDate,
      description: `Comisiones devengadas ${periodLabel}`,
      source: 'NOMINA', sourceModel: 'CommissionPosting',
      lines, userId: req.user._id,
    });

    const posting = await CommissionPosting.create({
      clinic: req.clinicId, start: startDate, end: endDate,
      total: +total.toFixed(2), byUser, journalEntry: entry._id,
      notes: notes || '', createdBy: req.user._id,
    });
    // Enlazar el asiento con su origen.
    entry.sourceRef = posting._id;
    await entry.save();

    res.status(201).json({ posting, journalEntry: { _id: entry._id, number: entry.number } });
  } catch (e) {
    res.status(e.status || 400).json({ message: e.message });
  }
};

/** Anula una contabilización: reversa el asiento y marca el registro como ANULADO. */
exports.cancelPosting = async (req, res) => {
  try {
    const p = await CommissionPosting.findOne({ _id: req.params.id, clinic: req.clinicId });
    if (!p) return res.status(404).json({ message: 'Contabilización no encontrada' });
    if (p.status === 'ANULADO') return res.status(400).json({ message: 'Ya está anulada' });
    if (p.journalEntry) {
      await reverseEntry({ clinicId: req.clinicId, entryId: p.journalEntry, userId: req.user._id, reason: 'Anulación contabilización de comisiones' });
    }
    p.status = 'ANULADO';
    await p.save();
    res.json(p);
  } catch (e) {
    res.status(400).json({ message: e.message });
  }
};

// ─────────── Ajustes manuales de comisión por doctor ───────────

/**
 * Agrega un ajuste al total de comisiones de un doctor: valor (positivo o
 * negativo) + observación de por qué no se contabilizó correctamente.
 */
exports.saveDoctorAdjustment = async (req, res) => {
  try {
    const { doctor, amount, note = '', start, end } = req.body || {};
    const value = Number(amount);
    if (!mongoose.isValidObjectId(doctor)) return res.status(400).json({ message: 'Doctor no válido' });
    if (!Number.isFinite(value) || value === 0) {
      return res.status(400).json({ message: 'Ingresa un valor distinto de cero' });
    }
    const { startDate, endDate } = parseRange(start, end);
    const doctorDoc = await User.findById(doctor).select('name').lean();
    if (!doctorDoc) return res.status(404).json({ message: 'Doctor no encontrado' });

    const adj = await CommissionAdjustment.create({
      clinic: req.clinicId,
      doctor,
      start: startDate,
      end: endDate,
      amount: +value.toFixed(2),
      note: String(note || '').trim(),
      createdBy: req.user._id,
    });
    res.status(201).json(adj);
  } catch (e) {
    res.status(500).json({ message: 'Error al guardar el ajuste', error: e.message });
  }
};

/** Elimina un ajuste manual. */
exports.deleteDoctorAdjustment = async (req, res) => {
  try {
    const adj = await CommissionAdjustment.findOneAndDelete({
      _id: req.params.id,
      clinic: req.clinicId,
    });
    if (!adj) return res.status(404).json({ message: 'Ajuste no encontrado' });
    res.json({ message: 'Ajuste eliminado' });
  } catch (e) {
    res.status(500).json({ message: 'Error al eliminar el ajuste', error: e.message });
  }
};

// ─────────── Pagos de comisiones por período (solo super-admin) ───────────

const fmtDia = (d) => new Date(d).toLocaleDateString('es-EC', { timeZone: 'America/Guayaquil' });

/**
 * MARCA COMO PAGADO lo que ganaron uno o varios doctores en un período.
 *
 * Por cada doctor se toma lo PENDIENTE del período (comisiones cuya cita cae
 * dentro, en las sucursales del pago, más los ajustes cuyo rango entero cae
 * dentro) y se registra un CommissionPayout con esa foto. Desde ese momento esas
 * comisiones salen de «Por pagar». Un pago que se solape con otro del mismo
 * doctor en la misma sucursal se rechaza: una cita no puede pagarse dos veces.
 */
exports.createPayouts = async (req, res) => {
  try {
    const { start, end, clinic = 'all', note = '' } = req.body || {};
    const doctors = [...new Set((Array.isArray(req.body?.doctors) ? req.body.doctors : [req.body?.doctor])
      .filter((d) => mongoose.isValidObjectId(d)).map(String))];
    if (!doctors.length) return res.status(400).json({ message: 'Selecciona al menos un doctor' });
    if (!start || !end) return res.status(400).json({ message: 'Indica el período (desde y hasta)' });
    const { startDate, endDate } = parseRange(start, end);
    if (startDate > endDate) return res.status(400).json({ message: 'La fecha «desde» es posterior a «hasta»' });
    const porSucursal = clinic && clinic !== 'all' && mongoose.isValidObjectId(clinic);
    const clinics = porSucursal ? [String(clinic)] : [];

    const solapes = await CommissionPayout.find({
      doctor: { $in: doctors },
      start: { $lte: endDate },
      end: { $gte: startDate },
      ...(porSucursal ? { $or: [{ clinics: { $size: 0 } }, { clinics: clinic }] } : {}),
    }).populate('doctor', 'name').lean();
    if (solapes.length) {
      const s = solapes[0];
      return res.status(409).json({
        message: `${s.doctor?.name || 'El doctor'} ya tiene un pago registrado del ${fmtDia(s.start)} al ${fmtDia(s.end)} que se cruza con este período. Elimínalo o ajusta las fechas.`,
      });
    }

    const calc = await calcularComisionesDoctores(req.clinicId, {
      start, end, clinic: porSucursal ? String(clinic) : 'all', doctor: doctors.join(','), area: areaDe(req.body?.area),
    });
    const globalPercentages = calc.reglas.filter((r) => r.doctorCommissionScope === 'patient' && r.amountType === 'percent'
      && !esRosiEcheverria(calc.doctores.get(String(r.doctorServiceDoctor))) && calc.area === AREA_DOCTOR
      && !calc.reglas.some((s) => (s.doctorCommissionScope || 'service') === 'service' && s.appointmentService
        && idDe(s.doctorServiceDoctor) === idDe(r.doctorServiceDoctor)));
    if (globalPercentages.length) return res.status(409).json({
      message: 'Configura los servicios de la antigua comisión porcentual y reemplaza o elimina la base porcentual antes de pagar.',
      code: 'COMMISSION_SERVICE_CONFIGURATION_REQUIRED',
    });
    const unresolved = calc.lineas.filter((l) => l.pendingBase && !l.pagada);
    if (unresolved.length) return res.status(409).json({
      message: `Hay ${new Set(unresolved.map((l) => l.apptId)).size} citas pendientes de revisar. Verifica sus asignaciones y precios históricos de inventario antes de pagar.`,
      code: 'COMMISSION_BASE_PENDING',
    });

    const creados = [];
    const sinPendiente = [];
    for (const doctorId of doctors) {
      const lineas = calc.lineas.filter((l) => l.doctorId === doctorId && !l.pagada && l.amount);
      const ajustes = (calc.ajustesPorDoctor.get(doctorId) || []).filter((a) =>
        !a.pagado && new Date(a.start) >= startDate && new Date(a.end) <= endDate);
      const nombre = calc.doctores.get(doctorId)?.name
        || (await User.findById(doctorId).select('name').lean())?.name || 'Doctor';
      if (!lineas.length && !ajustes.length) {
        sinPendiente.push(nombre);
        continue;
      }
      const amount = +(sumar(lineas) + sumar(ajustes)).toFixed(2);
      // eslint-disable-next-line no-await-in-loop
      const payout = await CommissionPayout.create({
        clinic: req.clinicId,
        doctor: doctorId,
        clinics,
        start: startDate,
        end: endDate,
        amount,
        count: lineas.length,
        lines: [
          ...lineas.map((l) => ({
            appointment: l.apptId || null,
            sale: l.saleId || null,
            kind: l.kind,
            concept: `${fmtDia(l.date)} · ${l.patient} · ${l.serviceName}`,
            amount: l.amount,
            ruleId: l.ruleId || null, serviceName: l.serviceName, base: l.base, percent: l.percent,
            inventoryPrice: l.inventoryPrice, priceValidFrom: l.priceValidFrom, calculationSource: l.calculationSource,
          })),
          ...ajustes.map((a) => ({ appointment: null, kind: 'ajuste', concept: a.note || 'Ajuste manual', amount: a.amount })),
        ],
        note: String(note || '').trim(),
        createdBy: req.user._id,
      });
      creados.push({ id: String(payout._id), doctorId, name: nombre, amount, count: lineas.length });
    }

    if (!creados.length) {
      return res.status(400).json({ message: 'No hay comisiones pendientes de pago en ese período', sinPendiente });
    }
    res.status(201).json({ created: creados, sinPendiente });
  } catch (e) {
    res.status(500).json({ message: 'Error al registrar el pago', error: e.message });
  }
};

/** Deshace un pago: sus comisiones vuelven a «Por pagar». */
exports.deletePayout = async (req, res) => {
  try {
    const p = await CommissionPayout.findByIdAndDelete(req.params.id);
    if (!p) return res.status(404).json({ message: 'Pago no encontrado' });
    res.json({ message: 'Pago eliminado' });
  } catch (e) {
    res.status(500).json({ message: 'Error al eliminar el pago', error: e.message });
  }
};

// ─────────── PDF por doctor (solo super-admin) ───────────

const escapeHtml = (v) => String(v ?? '')
  .replace(/&/g, '&amp;')
  .replace(/</g, '&lt;')
  .replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;');

/**
 * Lo que vendió un enfermero y su comisión por cada venta, para sus PDF. Solo eso, a petición
 * del usuario (28-12-2026): sin paciente, sucursal ni valor facturado.
 */
const tablaRecomendados = (lines) => `
  <table>
    <thead>
      <tr><th>Fecha</th><th>Venta</th><th>Servicio</th><th class="num">Cantidad</th><th class="num">Comisión</th></tr>
    </thead>
    <tbody>
      ${[...lines].sort((a, b) => new Date(a.date) - new Date(b.date)).map((l) => `<tr>
        <td>${new Date(l.date).toLocaleDateString('es-EC', { timeZone: 'America/Guayaquil', day: '2-digit', month: '2-digit', year: 'numeric' })}</td>
        <td>${escapeHtml(l.number || '—')}</td>
        <td>${escapeHtml(l.service)}</td>
        <td class="num">${l.quantity}</td>
        <td class="num">${l.commission == null ? 'Sin definir' : `$${l.commission.toFixed(2)}`}</td>
      </tr>`).join('')}
      <tr><td colspan="3"><b>Total</b></td><td class="num"><b>${lines.reduce((t, l) => t + l.quantity, 0)}</b></td><td class="num"><b>$${lines.reduce((t, l) => t + num(l.commission), 0).toFixed(2)}</b></td></tr>
    </tbody>
  </table>`;

/** PDF de los servicios recomendados por enfermería, con los filtros de la pantalla. */
exports.nursingRecommendationsPdf = async (req, res) => {
  try {
    const { nurses, summary } = await require('../services/nursingRecommendations')(req);
    const dia = (ymd) => String(ymd).split('-').reverse().join('/');
    const html = `<!DOCTYPE html>
<html><head><meta charset="utf-8"/><title>Servicios recomendados por enfermería</title>
<style>
  body { font-family: Arial, sans-serif; color: #1e293b; padding: 26px; font-size: 11px; }
  h1 { color: #047857; margin: 0 0 4px 0; font-size: 20px; }
  .header { border-bottom: 2px solid #10b981; padding-bottom: 10px; margin-bottom: 14px; }
  table { width: 100%; border-collapse: collapse; margin-top: 6px; }
  tr { page-break-inside: avoid; }
  th { background: #ecfdf5; text-align: left; padding: 6px 8px; border: 1px solid #e2e8f0; }
  td { padding: 5px 8px; border: 1px solid #e2e8f0; }
  .num { text-align: right; white-space: nowrap; }
  .subtitulo { font-size: 13px; font-weight: bold; color: #047857; margin-top: 18px; page-break-after: avoid; }
  .footer { margin-top: 26px; font-size: 10px; color: #64748b; border-top: 1px dashed #cbd5e1; padding-top: 8px; }
</style></head><body>
  <div class="header">
    <h1>Servicios recomendados por enfermería</h1>
    <div>Período: <b>${escapeHtml(dia(req.query.start))} — ${escapeHtml(dia(req.query.end || req.query.start))}</b> &nbsp;·&nbsp; Servicios vendidos: <b>${summary.quantity}</b> &nbsp;·&nbsp; Comisión: <b>$${summary.commission.toFixed(2)}</b></div>
  </div>
  ${nurses.length ? nurses.map((n) => `<div class="subtitulo">${escapeHtml(n.name)}</div>${tablaRecomendados(n.lines)}`).join('') : '<p>Sin servicios recomendados en el período.</p>'}
  <div class="footer">Generado el ${new Date().toLocaleString('es-EC', { timeZone: 'America/Guayaquil' })} · Sistema de gestión clínica</div>
</body></html>`;
    const browser = await require('puppeteer').launch({ headless: 'new', args: ['--no-sandbox', '--disable-setuid-sandbox'] });
    let pdfBuffer;
    try {
      const page = await browser.newPage();
      await page.setContent(html, { waitUntil: 'networkidle0' });
      pdfBuffer = await page.pdf({ format: 'A4', margin: { top: '15mm', bottom: '15mm', left: '12mm', right: '12mm' } });
    } finally {
      await browser.close();
    }
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', 'attachment; filename="servicios_recomendados_enfermeria.pdf"');
    res.end(pdfBuffer);
  } catch (e) {
    if (!e.status) console.error('Error generando PDF de servicios recomendados:', e);
    res.status(e.status || 500).json({ message: e.status ? e.message : 'Error al generar el PDF de servicios recomendados' });
  }
};

const CONCEPTO_LINEA = { servicio: 'Servicio', paciente: 'Paciente atendido', derivacion: 'Derivación' };

/**
 * Reporte PDF de comisiones de un doctor en el período: una fila por comisión
 * (servicio, paciente atendido o derivación realizada) con fecha, paciente,
 * concepto, valor y si ya está pagada; los ajustes manuales y los totales
 * (ganado, ya pagado y pendiente por pagar). Sale del mismo cálculo que el
 * resumen, así que el PDF y la pantalla no pueden decir cifras distintas.
 */
exports.doctorReportPdf = async (req, res) => {
  try {
    const calc = await calcularComisionesDoctores(req.clinicId, req.query);
    const { area, estados, startDate, endDate, appts } = calc;
    const rotulo = esEnfermeria(area) ? 'Enfermero/a' : 'Doctor';
    const doctorId = parseList(req.query.doctor)[0] || '';
    const doctorName = calc.doctores.get(doctorId)?.name
      || (esEnfermeria(area) ? '' : appts.find((a) => a.doctor?.name)?.doctor?.name) || rotulo;

    const lineasConComision = calc.lineas.filter((l) => (!doctorId || l.doctorId === doctorId) && l.amount !== 0 && !l.pendingBase);
    // Only actual commission lines belong in the liquidation PDF.
    const lineas = [...lineasConComision]
      .sort((a, b) => new Date(a.date) - new Date(b.date));
    const lineasAtencion = lineas.filter((l) => l.kind !== 'recomendacion');
    const ajustes = [...calc.ajustesPorDoctor.entries()]
      .filter(([did]) => !doctorId || did === doctorId)
      .flatMap(([, lista]) => lista);

    const totalComisiones = sumar(lineas);
    const totalAjustes = sumar(ajustes);
    const totalGanado = +(totalComisiones + totalAjustes).toFixed(2);
    const totalPagado = +(sumar(lineas.filter((l) => l.pagada)) + sumar(ajustes.filter((a) => a.pagado))).toFixed(2);
    const totalPendiente = +(totalGanado - totalPagado).toFixed(2);
    const citasDoctor = appts.filter((a) => !doctorId || doctoresQueCuentan(a, [doctorId], area).length).length;

    // Lo que recomendó al facturar («Recomendado por»), con el mismo período y filtros.
    const ymdLocal = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    const recomendados = calc.recomendadas.filter((r) => !doctorId || r.nurseId === doctorId);
    // El de enfermería son sus ventas; el detalle de atenciones y los totales, solo si los hay.
    const conDetalle = !esEnfermeria(area) || lineasAtencion.length > 0;
    const conTotales = conDetalle || ajustes.length > 0 || totalPagado > 0;

    const fmtMoney = (v) => `$${Number(v || 0).toFixed(2)}`;
    const fechaCorta = (d) => new Date(d).toISOString().slice(0, 10).split('-').reverse().join('/');
    const filasDetalle = lineasAtencion.length
      ? lineasAtencion.map((l) => {
          const base = l.kind === 'derivacion'
            ? `Derivación: ${l.serviceName}${l.atendidaPor ? ` (atendió ${l.atendidaPor})` : ''}`
            : l.kind === 'paciente' ? `Paciente atendido: ${l.serviceName}`
            : `${l.serviceName}${l.repetida ? ' — ya lo había recibido (solo paga la primera vez)' : ''}`;
          const conHora = l.antesDeHora ? `${base} — atendido antes de las ${l.antesDeHora} (sin comisión)` : base;
          const concepto = l.franja ? `${conHora} · horario ${l.franja}` : conHora;
          return `
            <tr${l.kind === 'sin_comision' ? ' class="cero"' : ''}>
              <td>${escapeHtml(fechaCorta(l.date))}</td>
              <td>${escapeHtml(l.patient)}</td>
              <td>${escapeHtml(concepto)}</td>
              <td class="num">${l.percent != null ? fmtMoney(l.base) : '—'}</td>
              <td class="num">${l.percent != null ? `${l.percent}%` : 'Fija'}</td>
              <td class="num">${fmtMoney(l.amount)}</td>
            </tr>`;
        }).join('')
      : '<tr><td colspan="6" class="vacio">Sin comisiones en el período.</td></tr>';

    const filasAjustes = ajustes.map((a) => `
            <tr>
              <td>${fechaCorta(a.start)} — ${fechaCorta(a.end)}</td>
              <td>${escapeHtml(a.note || '—')}</td>
              <td class="num">${fmtMoney(a.amount)}</td>
            </tr>`).join('');

    // En hora local: las 23:59 de Ecuador ya son el día siguiente en UTC.
    const rango = [startDate, endDate].map((d) => ymdLocal(d).split('-').reverse().join('/')).join(' — ');
    const estadosLabel = (estados.length ? estados : ESTADOS_ATENDIDA).join(', ');

    const html = `
<!DOCTYPE html>
<html><head><meta charset="utf-8"/>
<title>Reporte de comisiones - ${escapeHtml(doctorName)}</title>
<style>
  body { font-family: Arial, sans-serif; color: #1e293b; padding: 26px; font-size: 12px; }
  h1 { color: #047857; margin: 0 0 4px 0; font-size: 20px; }
  .header { border-bottom: 2px solid #10b981; padding-bottom: 10px; margin-bottom: 14px; }
  .meta { margin-bottom: 14px; color: #475569; }
  table { width: 100%; border-collapse: collapse; margin-top: 6px; }
  th { background: #ecfdf5; text-align: left; padding: 6px 8px; border: 1px solid #e2e8f0; font-size: 11px; }
  td { padding: 5px 8px; border: 1px solid #e2e8f0; }
  .num { text-align: right; white-space: nowrap; }
  .vacio { text-align: center; color: #94a3b8; padding: 14px; }
  .cero td { color: #94a3b8; }
  .totales { margin-top: 14px; width: 50%; margin-left: auto; }
  .totales td { border: none; padding: 3px 8px; }
  .totales .lbl { text-align: right; color: #475569; }
  .totales .val { text-align: right; font-weight: bold; white-space: nowrap; }
  .totales .final .lbl, .totales .final .val { font-size: 13px; color: #047857; border-top: 2px solid #10b981; padding-top: 6px; }
  .subtitulo { font-size: 13px; font-weight: bold; color: #047857; margin-top: 16px; text-transform: uppercase; letter-spacing: 0.4px; }
  .footer { margin-top: 26px; font-size: 10px; color: #64748b; border-top: 1px dashed #cbd5e1; padding-top: 8px; }
</style>
</head>
<body>
  <div class="header">
    <h1>Reporte de comisiones</h1>
    <div>${rotulo}: <b>${escapeHtml(doctorName)}</b></div>
  </div>

  <div class="meta">
    Período: <b>${rango}</b>${esEnfermeria(area)
    ? ` &nbsp;·&nbsp; Servicios vendidos: <b>${recomendados.reduce((t, r) => t + r.quantity, 0)}</b>`
    : ` &nbsp;·&nbsp; Estados considerados: ${escapeHtml(estadosLabel)} &nbsp;·&nbsp; Citas en el filtro: ${citasDoctor}`}
  </div>

  ${esEnfermeria(area) ? `<div class="subtitulo">Servicios vendidos (recomendados)</div>
  ${recomendados.length ? tablaRecomendados(recomendados) : '<p>Sin ventas recomendadas en el período.</p>'}` : ''}

  ${conDetalle ? `<div class="subtitulo">${esEnfermeria(area) ? 'Comisiones por atención' : 'Detalle de comisiones'}</div>` : ''}
  ${calc.lineas.some((l) => (!doctorId || l.doctorId === doctorId) && l.pendingBase) ? '<p><b>Liquidación parcial:</b> hay precios históricos pendientes de verificar. Esas filas no se incluyen en el importe liquidable.</p>' : ''}
  ${conDetalle ? `<table>
    <thead>
      <tr>
        <th>Fecha</th>
        <th>Paciente</th>
        <th>Concepto</th>
        <th class="num">Base</th>
        <th class="num">Tarifa</th>
        <th class="num">Comisión</th>
      </tr>
    </thead>
    <tbody>${filasDetalle}</tbody>
  </table>` : ''}

  ${ajustes.length ? `
  <div class="subtitulo">Ajustes manuales</div>
  <table>
    <thead>
      <tr>
        <th>Período</th>
        <th>Observación</th>
        <th class="num">Valor</th>
      </tr>
    </thead>
    <tbody>${filasAjustes}</tbody>
  </table>` : ''}

  ${conTotales ? `<table class="totales">
    <tr><td class="lbl">Comisiones del período:</td><td class="val">${fmtMoney(totalComisiones)}</td></tr>
    ${ajustes.length ? `<tr><td class="lbl">Ajustes manuales:</td><td class="val">${fmtMoney(totalAjustes)}</td></tr>` : ''}
    <tr><td class="lbl">Total ganado:</td><td class="val">${fmtMoney(totalGanado)}</td></tr>
    <tr><td class="lbl">Ya pagado:</td><td class="val">${fmtMoney(totalPagado)}</td></tr>
    <tr class="final"><td class="lbl">Pendiente por pagar:</td><td class="val">${fmtMoney(totalPendiente)}</td></tr>
  </table>` : ''}

  <div class="footer">
    Generado el ${new Date().toLocaleString('es-EC', { timeZone: 'America/Guayaquil' })} · Sistema de gestión clínica
  </div>
</body></html>`;

    const puppeteer = require('puppeteer');
    const browser = await puppeteer.launch({
      headless: 'new',
      args: ['--no-sandbox', '--disable-setuid-sandbox'],
    });
    const page = await browser.newPage();
    await page.setContent(html, { waitUntil: 'networkidle0' });
    const pdfBuffer = await page.pdf({
      format: 'A4',
      margin: { top: '15mm', bottom: '15mm', left: '12mm', right: '12mm' },
    });
    await browser.close();

    const slug = doctorName.toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '') || 'doctor';
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="comisiones_${slug}_${startDate.toISOString().slice(0, 10)}_${endDate.toISOString().slice(0, 10)}.pdf"`
    );
    res.end(pdfBuffer);
  } catch (error) {
    console.error('Error generando PDF de comisiones:', error);
    res.status(500).json({ message: 'Error al generar el PDF de comisiones', error: error.message });
  }
};

// Para auditorías y tests: el núcleo del cálculo de Comisiones > Doctores.
exports._calcularComisionesDoctores = (...args) => calcularComisionesDoctores(...args);
// El reporte de profesionales usa el mismo cálculo de recomendaciones que Comisiones.
exports.computeRecommendationCommissions = (...args) => computeCommissions(...args, { recommendationsOnly: true });
