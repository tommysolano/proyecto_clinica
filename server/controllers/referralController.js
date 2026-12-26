const Referral = require('../models/Referral');
const { isDoctorRole } = require('../constants/roles');

const POPULATE = [
  { path: 'patient', select: 'firstName lastName cedula' },
  { path: 'fromDoctor', select: 'name specialty' },
  { path: 'toDoctor', select: 'name specialty' },
  { path: 'appointment' },
];

exports.list = async (req, res) => {
  try {
    const { patient, fromDoctor, toDoctor, specialty, status, startDate, endDate, q } = req.query;
    // Las derivaciones DE UN PACIENTE salen de todas las sucursales y empresas (dic-2026):
    // son parte de su historia. El listado general sigue siendo de la sucursal.
    const query = patient ? { patient } : { clinic: req.clinicId };
    if (fromDoctor) query.fromDoctor = fromDoctor;
    if (toDoctor) query.toDoctor = toDoctor;
    if (specialty) query.specialty = new RegExp(String(specialty).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
    if (status) query.status = status;
    if (startDate && endDate) {
      query.date = { $gte: new Date(startDate), $lte: new Date(endDate + 'T23:59:59.999') };
    }

    // Si el rol es doctor (o una de sus especialidades), solo ve las que él emitió o recibió
    if (isDoctorRole(req.role)) {
      query.$or = [{ fromDoctor: req.user._id }, { toDoctor: req.user._id }];
    }

    // Buscar antes de paginar: no recortar la búsqueda a los pacientes de una página.
    if (q && String(q).trim()) {
      const rx = new RegExp(String(q).trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
      const patients = await require('../models/Patient').find({ $or: [{ firstName: rx }, { lastName: rx }, { cedula: rx }] }).distinct('_id');
      query.$and = [{ patient: { $in: patients } }];
    }
    const { listPage, pageResult } = require('../utils/listPage');
    const paging = listPage(req.query);
    const request = Referral.find(query).populate(POPULATE).sort({ date: -1, _id: -1 });
    if (paging) request.skip(paging.skip).limit(paging.limit);
    const [referrals, total] = await Promise.all([request, paging ? Referral.countDocuments(query) : null]);
    res.json(paging ? pageResult(referrals, total, paging) : referrals);
  } catch (error) {
    res.status(500).json({ message: 'Error al obtener derivaciones', error: error.message });
  }
};

exports.create = async (req, res) => {
  try {
    const referral = await Referral.create({
      ...req.body,
      clinic: req.clinicId,
      fromDoctor: req.body.fromDoctor || (isDoctorRole(req.role) ? req.user._id : undefined),
    });
    const populated = await Referral.findById(referral._id).populate(POPULATE);
    res.status(201).json(populated);
  } catch (error) {
    res.status(500).json({ message: 'Error al crear derivación', error: error.message });
  }
};

exports.update = async (req, res) => {
  try {
    const update = { ...req.body };
    // Solo cajero/admin pueden cambiar el estado manualmente.
    // El doctor puede actualizar otros campos pero no el status.
    if (update.status !== undefined) {
      const isAdmin = req.user.isSuperAdmin || ['admin', 'administrador'].includes(req.role);
      const isCajero = req.role === 'cajero';
      if (!isAdmin && !isCajero) {
        delete update.status;
      }
    }
    const r = await Referral.findOneAndUpdate(
      { _id: req.params.id, clinic: req.clinicId },
      update,
      { new: true }
    ).populate(POPULATE);
    if (!r) return res.status(404).json({ message: 'Derivación no encontrada' });
    res.json(r);
  } catch (error) {
    res.status(500).json({ message: 'Error al actualizar derivación' });
  }
};

exports.remove = async (req, res) => {
  try {
    const r = await Referral.findOneAndDelete({
      _id: req.params.id,
      clinic: req.clinicId,
    });
    if (!r) return res.status(404).json({ message: 'Derivación no encontrada' });
    res.json({ message: 'Derivación eliminada' });
  } catch (error) {
    res.status(500).json({ message: 'Error al eliminar derivación' });
  }
};

/**
 * Estadísticas: derivaciones por doctor por día.
 */
exports.stats = async (req, res) => {
  try {
    const mongoose = require('mongoose');
    const clinicObjId = new mongoose.Types.ObjectId(req.clinicId);
    const { startDate, endDate } = req.query;
    const match = { clinic: clinicObjId };
    if (startDate && endDate) {
      match.date = { $gte: new Date(startDate), $lte: new Date(endDate + 'T23:59:59.999') };
    }
    const byDoctor = await Referral.aggregate([
      { $match: match },
      { $group: { _id: '$fromDoctor', count: { $sum: 1 } } },
      { $lookup: { from: 'users', localField: '_id', foreignField: '_id', as: 'doctor' } },
      { $unwind: '$doctor' },
      { $project: { _id: 1, count: 1, name: '$doctor.name', specialty: '$doctor.specialty' } },
      { $sort: { count: -1 } },
    ]);
    const byDay = await Referral.aggregate([
      { $match: match },
      {
        $group: {
          _id: {
            doctor: '$fromDoctor',
            day: { $dateToString: { format: '%Y-%m-%d', date: '$date' } },
          },
          count: { $sum: 1 },
        },
      },
      { $sort: { '_id.day': 1 } },
    ]);
    res.json({ byDoctor, byDay });
  } catch (error) {
    res.status(500).json({ message: 'Error al obtener estadísticas', error: error.message });
  }
};
