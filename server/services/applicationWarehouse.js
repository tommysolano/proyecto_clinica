const Warehouse = require('../models/Warehouse');
const { puntoDelUsuario, sucursalUsaPuntos } = require('./puntoEmision');
const { sucursalesDelSaldo } = require('../utils/saldoAFavor');

async function cashierWarehouse(req, { required = false } = {}) {
  const point = await puntoDelUsuario(req.clinicId, req.user._id);
  const warehouse = point?.bodega && await Warehouse.findOne({
    _id: point.bodega, clinic: { $in: await sucursalesDelSaldo(req.clinicId) }, active: { $ne: false },
  }).select('name code clinic').lean();
  if (!warehouse && required && await sucursalUsaPuntos(req.clinicId)) {
    throw Object.assign(new Error('Para asignar una aplicación necesitas un punto de emisión con una bodega activa. Configura la bodega de tu caja antes de asignar enfermería.'), { status: 400 });
  }
  return warehouse ? { warehouse, point: point._id } : null;
}

function assignWarehouse(appointment, resolved, userId) {
  if (!resolved) {
    // Una reasignación sin bodega válida no hereda la del creador ni la de
    // otro cajero. La aplicación exigirá que caja complete la asignación.
    appointment.applicationWarehouse = null;
    appointment.applicationWarehouseName = '';
    appointment.applicationPoint = null;
    appointment.applicationWarehouseAssignedBy = null;
    appointment.applicationWarehouseAssignedAt = null;
    return;
  }
  appointment.applicationWarehouse = resolved.warehouse._id;
  appointment.applicationWarehouseName = resolved.warehouse.name;
  appointment.applicationPoint = resolved.point;
  appointment.applicationWarehouseAssignedBy = userId;
  appointment.applicationWarehouseAssignedAt = new Date();
}

module.exports = { cashierWarehouse, assignWarehouse };
