const mongoose = require('mongoose');
const PatientItem = require('../models/PatientItem');
const PatientCredit = require('../models/PatientCredit');
const PrepaidService = require('../models/PrepaidService');
const Patient = require('../models/Patient');
const Sale = require('../models/Sale');
const Clinic = require('../models/Clinic');
const { sucursalesDelSaldo, desglosar } = require('../utils/saldoAFavor');
const { clasificarUsos } = require('../utils/sesionesPrepagadas');
const { canReq } = require('../utils/permissions');

async function collect(req) {
  const clinics = await sucursalesDelSaldo(req.clinicId);
  const clinic = { $in: clinics };
  if (req.query.clinic) {
    if (!clinics.some((id) => String(id) === req.query.clinic)) throw Object.assign(new Error('Sucursal fuera de la empresa.'), { status: 403 });
    clinic.$in = [new mongoose.Types.ObjectId(req.query.clinic)];
  }
  const type = req.query.type || 'items';
  if (!['items', 'money', 'services'].includes(type)) throw Object.assign(new Error('Tipo de saldo inválido.'), { status: 400 });
  let rows;
  if (type === 'items') {
    rows = await PatientItem.find({ clinic, mode: 'en_clinica', status: 'activo',
      ...(req.query.status === 'all' ? {} : { remaining: { $gt: 0 } }),
    }).sort({ date: 1, _id: 1 }).lean();
    rows = rows.map((r) => ({ ...r, used: +((r.quantity || 0) - r.remaining).toFixed(4),
      delivered: (r.uses || []).filter((u) => !u.voidedAt && u.action === 'entregar').reduce((n, u) => n + u.quantity, 0),
      transferred: (r.uses || []).filter((u) => u.action === 'ceder' || /^Cedido a /.test(u.detail)).reduce((n, u) => n + u.quantity, 0),
      // Reservado para sesiones prepagadas: sale solo cuando el paciente acude (no se entrega).
      reservadoPara: r.prepaid ? (r.forServiceName || 'sus sesiones') : null,
    }));
  } else if (type === 'money') {
    // El dinero es utilizable en toda la empresa: no presentar un subtotal de
    // sucursal como si fuera el saldo que el paciente puede gastar.
    rows = await PatientCredit.aggregate([
      { $match: { clinic: { $in: clinics } } },
      { $sort: { date: 1 } },
      { $group: { _id: '$patient', patient: { $first: '$patient' }, remaining: { $sum: '$amount' },
        date: { $max: '$date' }, movs: { $push: { _id: '$_id', type: '$type', amount: '$amount', creditNote: '$creditNote', reverses: '$reverses' } },
        uses: { $push: { at: '$date', quantity: '$amount', detail: '$description', sale: '$sale', clinic: '$clinic', by: '$createdBy' } } } },
      { $match: { remaining: { $gt: 0.005 } } }, { $sort: { remaining: -1, _id: 1 } },
    ]);
    // Cuánto de ese saldo es de notas de crédito (al cobrar se eligen aparte).
    rows = rows.map(({ movs, ...r }) => ({ ...r, creditNotes: +[...desglosar(movs).notas.values()].reduce((n, v) => n + v, 0).toFixed(2) }));
  } else {
    const packages = await PrepaidService.find({ clinic, status: 'activo' }).sort({ createdAt: 1, _id: 1 }).lean();
    const classified = await clasificarUsos(packages);
    rows = packages.map((p) => {
      const c = classified.get(String(p._id));
      const transferred = (p.transfers || []).reduce((n, t) => n + Number(t.quantity || 0), 0);
      return { ...p, date: p.createdAt, used: c.usadas.length, scheduled: c.apartadas.length,
        transferred, remaining: Math.max(0, p.quantity - c.usadas.length - c.apartadas.length),
        uses: [...c.usadas.map((u) => ({ at: u.usedAt, detail: 'Sesión utilizada', appointment: u.appointment })),
          ...c.apartadas.map((u) => ({ at: u.usedAt, detail: 'Sesión agendada', appointment: u.appointment }))],
      };
    }).filter((p) => req.query.status === 'all' || p.remaining > 0 || p.scheduled > 0);
  }
  const applicationProducts = type === 'items' ? await require('../utils/applicationConfig').applicationProducts(rows.map((r) => r.product), clinics) : new Set();
  const [patients, sales, branches] = await Promise.all([
    Patient.find({ _id: { $in: rows.map((r) => r.patient) } }).select('firstName lastName cedula').lean(),
    Sale.find({ _id: { $in: rows.map((r) => r.sale).filter(Boolean) }, clinic: { $in: clinics } }).select('saleNumber balance total paid').lean(),
    Clinic.find({ _id: { $in: clinics } }).select('name').lean(),
  ]);
  const patientMap = new Map(patients.map((p) => [String(p._id), p]));
  const saleMap = new Map(sales.map((s) => [String(s._id), s]));
  const branchMap = new Map(branches.map((c) => [String(c._id), c.name]));
  rows = rows.map((r) => {
    const p = patientMap.get(String(r.patient)); const s = saleMap.get(String(r.sale));
    return { _id: r._id, patient: r.patient, patientName: [p?.firstName, p?.lastName].filter(Boolean).join(' ') || 'Paciente',
      cedula: canReq(req, 'patients.cedula') || canReq(req, 'patients.billingData') || canReq(req, 'patients.contactData') ? p?.cedula || '' : '',
      requiresApplication: applicationProducts.has(String(r.product)),
      productName: r.productName || '', productCode: r.productCode || '', product: r.product,
      clinic: r.clinic, clinicName: branchMap.get(String(r.clinic)) || '', date: r.date,
      sale: r.sale, saleNumber: s?.saleNumber || r.saleNumber || '', saleBalance: Number(s?.balance || 0),
      quantity: r.quantity, remaining: +Number(r.remaining).toFixed(type === 'money' ? 2 : 4), used: r.used || 0,
      creditNotes: r.creditNotes || 0, delivered: r.delivered || 0, scheduled: r.scheduled || 0, transferred: r.transferred || 0,
      uses: r.uses || [], status: r.remaining > 0 ? 'pendiente' : r.scheduled ? 'agendado' : 'completado',
    };
  });
  const search = String(req.query.search || '').trim().toLocaleLowerCase('es');
  if (search) rows = rows.filter((r) => [r.patientName, r.cedula, r.productName, r.productCode, r.saleNumber].some((v) => v.toLocaleLowerCase('es').includes(search)));
  if (req.query.patient) rows = rows.filter((r) => String(r.patient) === req.query.patient);
  const age = Math.max(0, Number(req.query.minAge) || 0);
  if (age) rows = rows.filter((r) => (Date.now() - new Date(r.date)) / 86400000 >= age);
  return { type, rows, clinics: branches };
}

exports.list = async (req, res) => {
  try {
    const data = await collect(req);
    if (req.query.format === 'xlsx') {
      const ExcelJS = require('exceljs'); const wb = new ExcelJS.Workbook(); const ws = wb.addWorksheet('Saldos y pendientes');
      ws.columns = [{ header: 'Paciente', key: 'patientName', width: 32 }, { header: 'Identificación', key: 'cedula', width: 18 },
        { header: 'Producto / Servicio', key: 'productName', width: 35 }, { header: 'Sucursal de origen', key: 'clinicName', width: 22 },
        { header: 'Venta', key: 'saleNumber', width: 23 }, { header: 'Fecha', key: 'date', width: 20 },
        { header: data.type === 'money' ? 'Saldo ($)' : 'Pendiente (unidades)', key: 'remaining', width: 24 },
        ...(data.type === 'money' ? [{ header: 'De notas de crédito ($)', key: 'creditNotes', width: 24 }] : []),
        { header: 'Entregado', key: 'delivered', width: 15 }, { header: 'Agendado', key: 'scheduled', width: 15 },
        { header: 'Comprado', key: 'quantity', width: 15 }, { header: 'Aplicado / utilizado', key: 'applied', width: 22 },
        { header: 'Cedido', key: 'transferred', width: 15 },
        { header: 'Saldo por cobrar de la venta ($)', key: 'saleBalance', width: 32 }];
      ws.addRows(data.rows.map((row) => ({ ...row, applied: Math.max(0, row.used - row.delivered - row.transferred) }))); ws.getColumn('date').numFmt = 'dd/mm/yyyy';
      res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
      res.setHeader('Content-Disposition', 'attachment; filename="saldos-y-pendientes.xlsx"');
      await wb.xlsx.write(res); return res.end();
    }
    const page = Math.max(1, parseInt(req.query.page, 10) || 1); const limit = Math.min(100, Math.max(1, parseInt(req.query.limit, 10) || 30));
    res.json({ type: data.type, rows: data.rows.slice((page - 1) * limit, page * limit), total: data.rows.length,
      page, limit, totalRemaining: +data.rows.reduce((n, r) => n + r.remaining, 0).toFixed(4), clinics: data.clinics,
      canFulfill: req.user?.isSuperAdmin || ['admin', 'administrador', 'cajero'].includes(req.role) });
  } catch (e) { res.status(e.status || 500).json({ message: e.status ? e.message : 'No se pudieron consultar los saldos y pendientes.' }); }
};

exports.warehouses = async (req, res) => {
  try {
    const clinics = await sucursalesDelSaldo(req.clinicId);
    const rows = await require('../models/Warehouse').find({ clinic: { $in: clinics }, active: { $ne: false } })
      .select('name code clinic').sort({ name: 1 }).lean();
    res.json(rows);
  } catch { res.status(500).json({ message: 'No se pudieron consultar las bodegas.' }); }
};
