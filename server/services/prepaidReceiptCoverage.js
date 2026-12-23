const Sale = require('../models/Sale');
const PrepaidService = require('../models/PrepaidService');
const { id } = require('./saleAppointmentLinks');

function receipt(sale) {
  return {
    sale: sale._id, saleNumber: sale.saleNumber, clientName: sale.clientName,
    balance: Number(sale.balance || 0), saleStatus: sale.status,
    paymentStatus: sale.status === 'anulada' ? 'Anulada' : sale.paymentEvidenceStatus === 'INCOMPLETA' ? 'Por verificar'
      : sale.paid === false || Number(sale.balance || 0) > 0.01 ? 'Pendiente de pago' : 'Pagada',
    invoice: sale.invoice ? {
      _id: sale.invoice._id,
      number: sale.invoice.estab && sale.invoice.ptoEmi && sale.invoice.secuencial
        ? `${sale.invoice.estab}-${sale.invoice.ptoEmi}-${String(sale.invoice.secuencial).padStart(9, '0')}` : 'Pendiente de emisión',
      status: sale.invoice.estado,
    } : null,
  };
}

async function packagesForPatient(patient, clinics) {
  return PrepaidService.find({ patient, ...(clinics ? { clinic: { $in: clinics } } : {}) })
    .select('sale productName programName quantity status transferredFrom transfers')
    .populate('transferredFrom.patient', 'firstName lastName').lean();
}

function sessionReference(p) {
  const from = p.transferredFrom?.patient;
  return { packageId: p._id, productName: p.productName, programName: p.programName,
    quantity: p.quantity, status: p.status,
    cedidoPor: from ? { patient: id(from), nombre: [from.firstName, from.lastName].filter(Boolean).join(' '),
      motivo: p.transferredFrom.reason, at: p.transferredFrom.at } : null,
  };
}

// A receipt backing a prepaid session is not another charge to the appointment.
async function attachPrepaidReceipts(req, appointments) {
  const clinics = await require('../utils/sesionesPrepagadas').sucursalesDeLaEmpresa(req.clinicId);
  const visible = require('../utils/clinicScope').sucursalesVisibles(req);
  const scope = clinics ? clinics.filter((c) => !visible || visible.some((v) => id(v) === id(c))) : visible;
  const pendingPatients = appointments.filter((a) => ['pendiente', 'confirmada'].includes(a.status)).map((a) => id(a.patient));
  const packages = await PrepaidService.find({ status: 'activo', $or: [
    { 'uses.appointment': { $in: appointments.map((a) => a._id) } }, { patient: { $in: pendingPatients } },
  ],
    ...(scope ? { clinic: { $in: scope } } : {}),
  }).select('sale patient product productName programName quantity status transferredFrom uses applicationUses applicationPolicy')
    .populate('transferredFrom.patient', 'firstName lastName').sort({ createdAt: 1, _id: 1 }).lean();
  if (!packages.length) return appointments;
  const sales = await Sale.find({ _id: { $in: packages.map((p) => p.sale) }, status: 'completada',
    ...(scope ? { clinic: { $in: scope } } : {}),
  }).select('saleNumber clientName invoice balance paid paymentEvidenceStatus status')
    .populate('invoice', 'estab ptoEmi secuencial estado').lean();
  const bySale = new Map(sales.map((s) => [id(s), s]));
  const uses = await require('../utils/sesionesPrepagadas').clasificarUsos(packages);
  const products = await require('../utils/sesionesPrepagadas').productosDeCitas(appointments);
  for (const a of appointments) {
    const references = [];
    const needed = new Map();
    for (const product of products.get(id(a)) || []) needed.set(id(product), (needed.get(id(product)) || 0) + 1);
    for (const p of packages) {
      if (id(p.patient) !== id(a.patient) || !bySale.has(id(p.sale))) continue;
      const classified = uses.get(id(p));
      const occupied = [...classified.usadas, ...classified.apartadas].filter((u) => id(u.appointment) === id(a));
      if (!occupied.length) continue;
      needed.set(id(p.product), Math.max(0, (needed.get(id(p.product)) || 0) - occupied.length));
      references.push({ ...sessionReference(p), ...receipt(bySale.get(id(p.sale))),
        sessions: occupied.length, reserved: !classified.usadas.some((u) => id(u.appointment) === id(a)),
      });
    }
    if (references.length) a.coberturaSesiones = references;
    if (!['pendiente', 'confirmada'].includes(a.status) || a.cobro?.cubreTodo) continue;
    for (const v of a.cobro?.ventas || []) for (const item of v.items || []) {
      needed.set(id(item.product), Math.max(0, (needed.get(id(item.product)) || 0) - Number(item.quantity || 0)));
    }
    const available = [];
    for (const p of packages) {
      if (id(p.patient) !== id(a.patient) || !bySale.has(id(p.sale))) continue;
      const classified = uses.get(id(p));
      const free = Math.max(0, p.quantity - classified.usadas.length - classified.apartadas.length);
      const count = Math.min(needed.get(id(p.product)) || 0, free);
      if (!count) continue;
      available.push({ ...sessionReference(p), ...receipt(bySale.get(id(p.sale))), sessions: count, available: true });
      needed.set(id(p.product), needed.get(id(p.product)) - count);
    }
    if (available.length) a.coberturaDisponible = available;
  }
  return appointments;
}

module.exports = { receipt, packagesForPatient, sessionReference, attachPrepaidReceipts };
