const ExcelJS = require('exceljs');
const { invoiceListFilter } = require('../utils/invoiceListFilter');
const Sale = require('../models/Sale');
const Appointment = require('../models/Appointment');
const Invoice = require('../models/Invoice');
const Patient = require('../models/Patient');
const Product = require('../models/Product');
const InventoryMovement = require('../models/InventoryMovement');
const Treatment = require('../models/Treatment');
const { canReq } = require('../utils/permissions');
// Hoja «Ventas» del Excel contable (una fila por venta, con el desglose por forma de pago).
// Es la MISMA que baja Reportes de Ventas: el formato del contador vive en un solo sitio.
const { addSalesSheet, findSalesForSheet } = require('../services/salesWorkbook');
const { desgloseVenta, COLUMNAS_DESGLOSE, CLAVES_DESGLOSE } = require('../utils/desgloseVenta');
const { invoiceTaxBreakdown } = require('../utils/invoiceTaxBreakdown');
const { normalizeSalePayments } = require('../services/salePayments');

/**
 * Reporte de atenciones por proveedor (doctor/enfermero) en un rango de fechas.
 * Cuenta pacientes atendidos (citas completadas) por cada doctor/enfermero.
 */
exports.attentionReport = async (req, res) => {
  try {
    const { start, end, doctor } = req.query;
    const startDate = start ? new Date(start) : new Date(Date.now() - 30 * 86400000);
    startDate.setHours(0, 0, 0, 0);
    const endDate = end ? new Date(end) : new Date();
    endDate.setHours(23, 59, 59, 999);

    // CRM/marketing global: atenciones de TODA la organización (no por sucursal).
    const query = {
      status: 'completada',
      date: { $gte: startDate, $lte: endDate },
    };
    if (doctor) query.doctor = doctor;

    const appts = await Appointment.find(query)
      .select('date doctor attendedByNurse patient services')
      .populate('doctor', 'name')
      .populate('attendedByNurse', 'name')
      .populate('patient', 'firstName lastName')
      .populate('services.product', 'name')
      .lean();

    const providers = {};
    const addAttention = (id, name, type, apt) => {
      if (!id) return;
      const key = String(id);
      if (!providers[key]) {
        providers[key] = {
          id: key,
          name,
          type,
          count: 0,
          patients: new Set(),
          list: [],
          treatments: {},
        };
      }
      providers[key].count += 1;
      if (apt.patient) providers[key].patients.add(String(apt.patient._id));
      const services = (apt.services || []).map((s) => s.name || s.product?.name).filter(Boolean);
      providers[key].list.push({
        date: apt.date,
        patient: apt.patient ? `${apt.patient.firstName} ${apt.patient.lastName}` : '—',
        patientId: apt.patient?._id || null,
        services,
      });
      services.forEach((sname) => {
        providers[key].treatments[sname] = (providers[key].treatments[sname] || 0) + 1;
      });
    };

    for (const apt of appts) {
      if (apt.doctor) addAttention(apt.doctor._id, apt.doctor.name, 'doctor', apt);
      if (apt.attendedByNurse) addAttention(apt.attendedByNurse._id, apt.attendedByNurse.name, 'enfermero', apt);
    }

    const result = Object.values(providers)
      .map((p) => ({
        id: p.id,
        name: p.name,
        type: p.type,
        attentions: p.count,
        uniquePatients: p.patients.size,
        list: p.list,
        treatments: Object.entries(p.treatments)
          .map(([name, count]) => ({ name, count }))
          .sort((a, b) => b.count - a.count),
      }))
      .sort((a, b) => b.attentions - a.attentions);

    res.json({ providers: result, total: appts.length });
  } catch (e) {
    res.status(500).json({ message: 'Error al generar reporte de atenciones', error: e.message });
  }
};

/**
 * Adherencia de un paciente: tratamientos recetados y su progreso (si los siguió).
 */
exports.patientAdherence = async (req, res) => {
  try {
    const treatments = await Treatment.find({ patient: req.params.patientId })
      .populate('prescribedBy', 'name')
      .sort({ createdAt: -1 });
    const data = treatments.map((t) => ({
      id: t._id,
      name: t.name,
      status: t.status,
      progress: t.progress ?? 0,
      prescribedBy: t.prescribedBy?.name || '—',
      startDate: t.startDate,
      items: (t.items || []).map((it) => ({ name: it.name, quantity: it.quantity, completed: it.completed || 0 })),
    }));
    res.json({ treatments: data });
  } catch (e) {
    res.status(500).json({ message: 'Error al obtener adherencia', error: e.message });
  }
};

const sendWorkbook = async (res, workbook, filename) => {
  res.setHeader(
    'Content-Type',
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
  );
  res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
  await workbook.xlsx.write(res);
  res.end();
};

const buildDateRange = (req) => {
  const { startDate, endDate } = req.query;
  if (startDate && endDate) {
    return { $gte: new Date(startDate), $lte: new Date(endDate + 'T23:59:59.999') };
  }
  return null;
};

const styleHeader = (worksheet) => {
  worksheet.getRow(1).font = { bold: true, color: { argb: 'FFFFFFFF' } };
  worksheet.getRow(1).fill = {
    type: 'pattern',
    pattern: 'solid',
    fgColor: { argb: 'FF047857' },
  };
  worksheet.getRow(1).alignment = { vertical: 'middle', horizontal: 'left' };
};

/* ============================== VENTAS ============================== */
exports.exportSales = async (req, res) => {
  try {
    const range = buildDateRange(req);
    const sales = await findSalesForSheet(req.clinicId, { range, status: req.query.status,
      costCenter: req.costCenterScope, branchClinicId: req.userClinicId,
      companyClinicIds: req.companyClinicIds });

    // La hoja la arma `services/salesWorkbook`: es el MISMO archivo que se descarga desde
    // Reportes de Ventas (el contador trabaja con este formato y no puede haber dos).
    const wb = new ExcelJS.Workbook();
    addSalesSheet(wb, sales);

    await sendWorkbook(res, wb, `ventas_${Date.now()}.xlsx`);
  } catch (error) {
    res.status(500).json({ message: 'Error al exportar ventas', error: error.message });
  }
};

/* ============================== CITAS ============================== */

/**
 * A qué hora se atendió de verdad, como 'HH:MM'. Vacío si no llegó a atenderse.
 *
 * No hay un campo único: el reloj de la cita solo se escribe si alguien pulsa
 * «iniciar consulta» o si enfermería reclama el turno, mientras que los turnos
 * llevan el suyo propio. Se coge la primera marca que haya de cualquiera de los
 * dos, y si no hubo ninguna se cae al cierre —que sí se escribe siempre—, que es
 * peor dato pero mejor que una celda vacía.
 *
 * El proceso corre con TZ=America/Guayaquil, así que sale en hora de Ecuador,
 * la misma escala que `startTime` (texto plano 'HH:MM').
 */
function horaAtendido(a) {
  const marcas = [a.consultationStartedAt, a.nurseClaimedAt, ...(a.turns || []).map((t) => t.startedAt)]
    .map((v) => (v ? new Date(v) : null))
    .filter((d) => d && !Number.isNaN(d.getTime()));
  const d = marcas.length
    ? new Date(Math.min(...marcas))
    : a.consultationEndedAt && new Date(a.consultationEndedAt);
  if (!d || Number.isNaN(d.getTime())) return '';
  return d.toLocaleTimeString('es-EC', {
    timeZone: 'America/Guayaquil',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
}

/**
 * Todos los servicios de la visita: el de la cita y los que se añadieron además.
 *
 * Antes esta columna leía solo `services[]`, el arreglo del INVENTARIO, que dejó
 * de llenarse al separar la parte operativa de la contable: el Excel salía con
 * la columna en blanco para todas las citas nuevas. Ese arreglo se sigue mirando
 * al final, porque las citas antiguas es lo único que tienen.
 */
function serviciosDeLaCita(a) {
  const nombres = [
    a.serviceName || a.serviceItem?.name,
    ...(a.additionalServices || []).map((s) => s.name),
  ].filter(Boolean);
  if (nombres.length) return nombres.join(', ');
  return (a.services || []).map((s) => s.name).filter(Boolean).join(', ');
}

exports.exportAppointments = async (req, res) => {
  try {
    const query = { clinic: req.clinicId };
    const range = buildDateRange(req);
    if (range) query.date = range;
    if (req.query.status) query.status = req.query.status;
    if (req.query.doctor) query.doctor = req.query.doctor;
    if (req.query.createdBy) query.createdBy = req.query.createdBy;

    const appointments = await Appointment.find(query)
      .populate('patient', 'firstName lastName cedula phone')
      .populate('doctor', 'name specialty')
      .populate('createdBy', 'name email')
      .sort({ date: 1, startTime: 1 });

    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet('Citas');
    // El Excel de citas NO debe incluir teléfono, correo, cédula ni dirección del paciente.
    ws.columns = [
      { header: 'Fecha', key: 'date', width: 12 },
      { header: 'Hora inicio', key: 'start', width: 11 },
      { header: 'Hora fin', key: 'end', width: 11 },
      // La agendada y la real, una al lado de la otra: es lo que deja medir
      // cuánto se espera de verdad en sala.
      { header: 'Hora atendido', key: 'attended', width: 13 },
      { header: 'Paciente', key: 'patient', width: 28 },
      { header: 'Paciente nuevo', key: 'isFirst', width: 14 },
      { header: 'Doctor', key: 'doctor', width: 24 },
      { header: 'Especialidad', key: 'specialty', width: 18 },
      { header: 'Estado', key: 'status', width: 12 },
      { header: 'Motivo', key: 'reason', width: 30 },
      { header: 'Servicios', key: 'services', width: 36 },
      { header: 'Total servicios', key: 'totalServ', width: 14 },
      { header: 'Abonó adelanto', key: 'paid', width: 14 },
      { header: 'Registrado por', key: 'createdBy', width: 22 },
      { header: 'Rol creador', key: 'createdRole', width: 14 },
    ];

    appointments.forEach((a) => {
      const totalServ = (a.services || []).reduce((s, x) => s + Number(x.price || 0), 0);
      ws.addRow({
        date: new Date(a.date).toLocaleDateString('es-EC'),
        start: a.startTime,
        end: a.endTime,
        attended: horaAtendido(a),
        patient: `${a.patient?.firstName || ''} ${a.patient?.lastName || ''}`.trim(),
        isFirst: a.isFirstVisit ? 'SÍ' : '',
        doctor: a.doctor?.name || '',
        specialty: a.doctor?.specialty || '',
        status: a.status,
        reason: a.reason || '',
        services: serviciosDeLaCita(a),
        totalServ,
        paid: a.paidInAdvance ? 'SÍ' : '',
        createdBy: a.createdBy?.name || '',
        createdRole: a.createdByRole || '',
      });
    });
    ws.getColumn('totalServ').numFmt = '"$"#,##0.00';
    require('../utils/excelReport').agregarFilaTotales(ws, ['totalServ']);
    styleHeader(ws);

    // Hoja de comisiones agrupadas
    const wsCom = wb.addWorksheet('Comisiones');
    wsCom.columns = [
      { header: 'Persona', key: 'person', width: 28 },
      { header: 'Rol', key: 'role', width: 14 },
      { header: 'Total citas', key: 'count', width: 14 },
      { header: 'Pacientes nuevos', key: 'news', width: 18 },
      { header: 'Total servicios ($)', key: 'amount', width: 18 },
    ];
    const commissionsByDoctor = new Map();
    const commissionsByCallCenter = new Map();

    appointments.forEach((a) => {
      const doctorName = a.doctor?.name || '—';
      const dKey = String(a.doctor?._id || doctorName);
      const dCur = commissionsByDoctor.get(dKey) || {
        person: doctorName,
        role: 'doctor',
        count: 0,
        news: 0,
        amount: 0,
      };
      dCur.count += 1;
      if (a.isFirstVisit) dCur.news += 1;
      dCur.amount += (a.services || []).reduce((s, x) => s + Number(x.price || 0), 0);
      commissionsByDoctor.set(dKey, dCur);

      if (a.createdByRole === 'call_center' && a.createdBy) {
        const ccName = a.createdBy?.name || '—';
        const cKey = String(a.createdBy?._id || ccName);
        const cCur = commissionsByCallCenter.get(cKey) || {
          person: ccName,
          role: 'call_center',
          count: 0,
          news: 0,
          amount: 0,
        };
        cCur.count += 1;
        if (a.isFirstVisit) cCur.news += 1;
        cCur.amount += (a.services || []).reduce((s, x) => s + Number(x.price || 0), 0);
        commissionsByCallCenter.set(cKey, cCur);
      }
    });

    [...commissionsByDoctor.values(), ...commissionsByCallCenter.values()].forEach((row) =>
      wsCom.addRow(row)
    );
    wsCom.getColumn('amount').numFmt = '"$"#,##0.00';
    // Cada cita cuenta para su doctor Y para el call center que la agendó: el total es el de doctores.
    require('../utils/excelReport').agregarFilaTotales(wsCom, ['count', 'news', 'amount'], {
      label: 'TOTAL (doctores)',
      excluir: (row) => row.getCell('role').value === 'call_center',
    });
    styleHeader(wsCom);

    await sendWorkbook(res, wb, `citas_${Date.now()}.xlsx`);
  } catch (error) {
    res.status(500).json({ message: 'Error al exportar citas', error: error.message });
  }
};

/* ============================== FACTURAS ============================== */
exports.exportInvoices = async (req, res) => {
  try {
    // Mismos filtros que la pantalla de Facturación (fechas, estado, caja y buscador).
    const query = { clinic: req.clinicId, ...(await invoiceListFilter(req.query)) };
    // Sucursal ligada a un centro (middleware/accountingScope): las facturas de sus ventas.
    if (req.costCenterScope) query.costCenter = req.costCenterScope;

    const invoices = await Invoice.find(query)
      .populate({
        path: 'sale',
        populate: { path: 'patient', select: 'firstName lastName cedula' },
      })
      .sort({ createdAt: -1 });

    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet('Facturas');
    ws.columns = [
      { header: 'N° Factura', key: 'num', width: 18 },
      { header: 'Clave de acceso', key: 'clave', width: 50 },
      { header: 'Fecha', key: 'date', width: 14 },
      { header: 'Cliente', key: 'client', width: 30 },
      { header: 'Identificación', key: 'cedula', width: 16 },
      { header: 'Paciente registrado', key: 'patient', width: 28 },
      // Nov-2026 (contadora): bases por tarifa, descuento y forma de pago con el tipo de tarjeta.
      ...COLUMNAS_DESGLOSE,
      { header: 'Forma de pago', key: 'pago', width: 26 },
      { header: 'Estado', key: 'estado', width: 14 },
      { header: 'Ambiente', key: 'amb', width: 12 },
    ];
    const METODO = { tarjeta_credito: 'Tarjeta crédito', tarjeta_debito: 'Tarjeta débito', tarjeta_sin_tipo: 'Tarjeta (sin tipo)' };
    invoices.forEach((inv) => {
      const num = `${inv.estab}-${inv.ptoEmi}-${String(inv.secuencial).padStart(9, '0')}`;
      // Con la venta a mano el desglose sale de sus líneas (cada una con su tarifa); si no,
      // del desglose guardado en la factura.
      let dv;
      if (inv.sale?.items?.length) dv = desgloseVenta(inv.sale);
      else {
        const tb = invoiceTaxBreakdown(inv);
        const tarifa = (t) => (tb.rates || []).filter((r) => Number(r.rate) === t).reduce((s, r) => s + r.base, 0);
        const base15 = +tarifa(15).toFixed(2);
        const base5 = +tarifa(5).toFixed(2);
        dv = {
          base0: tb.base0, base15, base5, baseOtraTarifa: +(tb.baseGravada - base15 - base5).toFixed(2),
          exento: tb.baseExento, noObjeto: tb.baseNoObjeto, descuento: Number(inv.totalDescuento || 0),
          subtotal: Number(inv.totalSinImpuestos || 0), iva: Number(inv.totalImpuesto || 0), total: Number(inv.importeTotal || 0),
        };
      }
      const pago = inv.sale
        ? [...new Set(normalizeSalePayments(inv.sale).rows.map((r) => METODO[r.method] || r.method))].join(' + ')
        : '';
      ws.addRow({
        ...dv,
        pago,
        num,
        clave: inv.claveAcceso,
        date: inv.fechaEmision,
        client: inv.razonSocialComprador,
        cedula: inv.identificacionComprador,
        patient: inv.sale?.patient
          ? `${inv.sale.patient.firstName} ${inv.sale.patient.lastName}`
          : '—',
        estado: inv.estado,
        amb: inv.ambiente === '2' ? 'Producción' : 'Pruebas',
      });
    });
    CLAVES_DESGLOSE.forEach((k) => {
      ws.getColumn(k).numFmt = '"$"#,##0.00';
    });
    // Nov-2026 (contador): totales sin las facturas sin validez (anuladas, no autorizadas, devueltas).
    require('../utils/excelReport').agregarFilaTotales(ws, CLAVES_DESGLOSE, {
      label: 'TOTALES (válidas)',
      excluir: (row) => /ANULAD|NO_AUTORIZ|DEVUELT/i.test(String(row.getCell('estado').value || '')),
    });
    styleHeader(ws);

    await sendWorkbook(res, wb, `facturas_${Date.now()}.xlsx`);
  } catch (error) {
    res.status(500).json({ message: 'Error al exportar facturas', error: error.message });
  }
};

/* ============================== PACIENTES ============================== */
exports.exportPatients = async (req, res) => {
  try {
    const patients = await Patient.find({ clinic: req.clinicId, active: true }).sort({
      lastName: 1,
    });
    // Los datos de contacto son solo del admin (ver CONTACT_FIELDS en
    // patientController). Un Excel descargable es justo por donde se escaparían
    // en bloque, así que para el resto del personal esas columnas ni se crean.
    const showContact = canReq(req, 'patients.contactData');
    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet('Pacientes');
    ws.columns = [
      ...(showContact ? [{ header: 'Cédula', key: 'cedula', width: 14 }] : []),
      { header: 'Nombres', key: 'first', width: 18 },
      { header: 'Apellidos', key: 'last', width: 18 },
      { header: 'Edad', key: 'age', width: 8 },
      { header: 'Género', key: 'gender', width: 12 },
      ...(showContact
        ? [
            { header: 'Email', key: 'email', width: 26 },
            { header: 'Teléfono', key: 'phone', width: 14 },
            { header: 'WhatsApp', key: 'wa', width: 14 },
            { header: 'Dirección', key: 'address', width: 28 },
          ]
        : []),
      { header: 'Registrado', key: 'created', width: 14 },
    ];
    patients.forEach((p) => {
      const obj = p.toObject({ virtuals: true });
      ws.addRow({
        first: p.firstName,
        last: p.lastName,
        age: obj.computedAge ?? '',
        gender: p.gender || '',
        created: new Date(p.createdAt).toLocaleDateString('es-EC'),
        ...(showContact
          ? {
              cedula: p.cedula,
              email: p.email || '',
              phone: p.phone || '',
              wa: p.whatsapp || '',
              address: p.address || '',
            }
          : {}),
      });
    });
    styleHeader(ws);
    await sendWorkbook(res, wb, `pacientes_${Date.now()}.xlsx`);
  } catch (error) {
    res.status(500).json({ message: 'Error al exportar pacientes', error: error.message });
  }
};

/* ============================== INVENTARIO ============================== */
exports.exportInventory = async (req, res) => {
  try {
    const products = await Product.find({ clinic: require('../utils/catalogoEmpresa').filtroCatalogo(req.clinicId), active: true }).sort({
      name: 1,
    });
    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet('Productos');
    ws.columns = [
      { header: 'Código', key: 'code', width: 14 },
      { header: 'Nombre', key: 'name', width: 30 },
      { header: 'Categoría', key: 'cat', width: 14 },
      { header: 'Precio compra', key: 'pp', width: 14 },
      { header: 'Precio venta', key: 'sp', width: 14 },
      { header: 'Stock', key: 'stock', width: 10 },
      { header: 'Stock mínimo', key: 'minStock', width: 12 },
      { header: 'Ilimitado', key: 'unlimited', width: 12 },
      { header: 'Unidad', key: 'unit', width: 12 },
      { header: 'IVA %', key: 'tax', width: 8 },
    ];
    products.forEach((p) => {
      ws.addRow({
        code: p.code,
        name: p.name,
        cat: p.category,
        pp: Number(p.purchasePrice || 0),
        sp: Number(p.salePrice || 0),
        stock: p.unlimited ? '∞' : p.stock,
        minStock: p.minStock,
        unlimited: p.unlimited ? 'SÍ' : '',
        unit: p.unit,
        tax: p.taxRate,
      });
    });
    ['pp', 'sp'].forEach((k) => {
      ws.getColumn(k).numFmt = '"$"#,##0.00';
    });
    styleHeader(ws);
    await sendWorkbook(res, wb, `inventario_${Date.now()}.xlsx`);
  } catch (error) {
    res.status(500).json({ message: 'Error al exportar inventario', error: error.message });
  }
};

/* ============================== VENTAS POR ÍTEM ============================== */
exports.exportSalesByItem = async (req, res) => {
  try {
    const mongoose = require('mongoose');
    const clinicObjId = new mongoose.Types.ObjectId(req.clinicId);
    const match = { clinic: clinicObjId, status: 'completada' };
    if (req.costCenterScope) match.costCenter = req.costCenterScope?.$in
      ? { $in: req.costCenterScope.$in.map((id) => new mongoose.Types.ObjectId(String(id))) }
      : new mongoose.Types.ObjectId(String(req.costCenterScope));
    const range = buildDateRange(req);
    if (range) match.createdAt = range;

    const rows = await Sale.aggregate([
      { $match: match },
      { $unwind: '$items' },
      {
        $group: {
          _id: '$items.product',
          name: { $first: '$items.productName' },
          code: { $first: '$items.productCode' },
          category: { $first: '$items.category' },
          quantity: { $sum: '$items.quantity' },
          revenue: { $sum: '$items.subtotal' },
          salesCount: { $sum: 1 },
        },
      },
      { $sort: { revenue: -1 } },
    ]);

    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet('Ventas por ítem');
    ws.columns = [
      { header: 'Código', key: 'code', width: 14 },
      { header: 'Producto / Servicio', key: 'name', width: 36 },
      { header: 'Categoría', key: 'category', width: 14 },
      { header: 'Cantidad vendida', key: 'qty', width: 16 },
      { header: 'Veces en ventas', key: 'count', width: 16 },
      { header: 'Total facturado', key: 'rev', width: 16 },
    ];
    rows.forEach((r) =>
      ws.addRow({
        code: r.code || '',
        name: r.name || '',
        category: r.category || '',
        qty: r.quantity,
        count: r.salesCount,
        rev: Number(r.revenue || 0),
      })
    );
    ws.getColumn('rev').numFmt = '"$"#,##0.00';
    require('../utils/excelReport').agregarFilaTotales(ws, ['qty', 'count', 'rev']);
    styleHeader(ws);
    await sendWorkbook(res, wb, `ventas_por_item_${Date.now()}.xlsx`);
  } catch (error) {
    res.status(500).json({ message: 'Error al exportar reporte por ítem', error: error.message });
  }
};



/**
 * TIEMPOS DE LOS DOCTORES (oct-2026, Fénix → «Tiempos de Doctores»).
 *
 * Por doctor: cuánto tardó cada atención del rango, el promedio, y qué está
 * haciendo AHORA (en consulta, con pacientes esperando, en cola detrás de otro
 * profesional, citas agendadas de hoy). El cálculo vive en
 * `utils/tiemposDoctores.js`; aquí solo se leen las citas.
 *
 * Alcance: las sucursales que la persona ve (`sucursalesVisibles`), o una sola
 * con `?clinic=<id>`. El rango por defecto es HOY y se limita a 92 días: es una
 * pantalla, no una exportación.
 */
exports.doctorTimes = async (req, res) => {
  try {
    const mongoose = require('mongoose');
    const User = require('../models/User');
    const { DOCTOR_LIKE_ROLES } = require('../constants/roles');
    const { sucursalesVisibles, alcanzaSucursal } = require('../utils/clinicScope');
    const { parseLocalDate } = require('../utils/appointmentDate');
    const { construirTiempos } = require('../utils/tiemposDoctores');

    // Sucursales: las visibles, o la pedida si llega a ella.
    let sedes = sucursalesVisibles(req); // null = todas
    const pedida = req.query.clinic;
    if (pedida && pedida !== 'all' && mongoose.Types.ObjectId.isValid(String(pedida))) {
      if (!alcanzaSucursal(req, pedida)) return res.status(403).json({ message: 'No tienes acceso a esa sucursal' });
      sedes = [new mongoose.Types.ObjectId(String(pedida))];
    }
    const filtroSede = sedes === null ? {} : { clinic: { $in: sedes } };

    const hoy = new Date();
    const ymdHoy = `${hoy.getFullYear()}-${String(hoy.getMonth() + 1).padStart(2, '0')}-${String(hoy.getDate()).padStart(2, '0')}`;
    const dia = (ymd, fin) => {
      const d = parseLocalDate(ymd);
      if (!d || Number.isNaN(d.getTime())) return null;
      if (fin) d.setHours(23, 59, 59, 999);
      else d.setHours(0, 0, 0, 0);
      return d;
    };
    const desde = dia(req.query.startDate || ymdHoy, false);
    const hasta = dia(req.query.endDate || req.query.startDate || ymdHoy, true);
    if (!desde || !hasta) return res.status(400).json({ message: 'Fechas inválidas' });
    if (desde > hasta) return res.status(400).json({ message: 'La fecha inicial es posterior a la final' });
    if ((hasta - desde) / 86400000 > 92) {
      return res.status(400).json({ message: 'El rango no puede pasar de 92 días' });
    }

    const CAMPOS = 'date startTime status serviceName patient clinic doctor turns consultationStartedAt consultationEndedAt attentionAssignedAt';
    const leer = (query) =>
      Appointment.find({ ...query, ...filtroSede })
        .select(CAMPOS)
        .populate('patient', 'firstName lastName')
        .populate('clinic', 'name nombreComercial')
        .populate('doctor', 'name')
        .populate('turns.user', 'name')
        .lean();

    const [historial, deHoy] = await Promise.all([
      leer({
        date: { $gte: desde, $lte: hasta },
        status: { $nin: ['cancelada', 'no_asistio'] },
        $or: [{ 'turns.kind': 'doctor' }, { doctor: { $ne: null } }],
      }),
      leer({
        date: { $gte: dia(ymdHoy, false), $lte: dia(ymdHoy, true) },
        status: { $nin: ['cancelada', 'no_asistio', 'completada'] },
      }),
    ]);

    // Todos los doctores de esas sucursales, aunque hoy no tengan nada: «libre»
    // también es una respuesta.
    const rol = { $in: DOCTOR_LIKE_ROLES };
    const filtroDoctores = sedes === null
      ? { clinics: { $elemMatch: { role: rol } } }
      : { $or: sedes.flatMap((c) => User.enSucursal(c, DOCTOR_LIKE_ROLES).$or) };
    const doctores = await User.find({ active: true, ...filtroDoctores })
      .select('name specialty')
      .lean();

    res.json(construirTiempos({ doctores, historial, deHoy, ahora: new Date() }));
  } catch (error) {
    console.error('[doctorTimes] ERROR:', error);
    res.status(500).json({ message: 'Error al calcular los tiempos de los doctores', error: error.message });
  }
};

/**
 * MÉTRICAS POR DOCTOR Y POR SERVICIO (dic-2026). Cada servicio de la cita cuenta
 * para el doctor que lo atendió; un servicio de varios doctores se le cuenta a
 * cada uno con su valor completo y dice con quién lo trabajó. Ver
 * utils/metricasDoctores.js y utils/valorAtendido.js.
 */
async function datosDoctorServicios(req) {
  const mongoose = require('mongoose');
  const { anotarValorAtendido } = require('../utils/valorAtendido');
  const { construirMetricas } = require('../utils/metricasDoctores');
  const { filtroCitasConDoctor } = require('../utils/appointmentTurns');
  const { clinics: sedes, start: desde, end: hasta, professional: doctor, area } = await require('../services/professionalMetrics').scope(req);

  const query = {
    date: { $gte: desde, $lte: hasta },
    status: { $in: ['asistida', 'completada'] },
    ...(sedes === null ? {} : { clinic: { $in: sedes } }),
  };
  if (doctor) {
    const oid = new mongoose.Types.ObjectId(doctor);
    query.$or = area === 'enfermeria'
      ? [{ attendedByNurse: oid }, { turns: { $elemMatch: { kind: 'enfermeria', user: oid, status: 'completado' } } }]
      : [{ 'serviceAttendants.doctors': oid }, filtroCitasConDoctor([oid])];
  }
  const citas = await Appointment.find(query)
    .select('date startTime status clinic patient doctor attendedByNurse turns serviceItem serviceName additionalServices serviceAttendants agreedValue advancePayment advanceAmount isCanje isCortesia noChargeServices')
    .populate('patient', 'firstName lastName')
    .populate('doctor', 'name')
    .populate('attendedByNurse', 'name')
    .populate('turns.user', 'name')
    .populate('serviceAttendants.doctors', 'name')
    .lean();
  await anotarValorAtendido(citas, { reconcileUnlinkedSales: true });
  const out = construirMetricas(citas, { doctor, area });
  return { ...out, desde, hasta, doctor };
}

exports.doctorServices = async (req, res) => {
  try {
    res.json(await datosDoctorServicios(req));
  } catch (e) {
    res.status(e.status || 500).json({ message: e.status ? e.message : 'Error al armar las métricas por doctor' });
  }
};

exports.doctorServicesExcel = async (req, res) => {
  try {
    const XL = require('../utils/excelReport');
    const d = await datosDoctorServicios(req);
    const fecha = (x) => new Date(x).toLocaleDateString('es-EC', { timeZone: 'America/Guayaquil' });
    const dinero = (n) => `$${(Number(n) || 0).toFixed(2)}`;
    const wb = XL.newWorkbook();
    const meta = [['Reporte', 'Métricas por profesional y servicio'], ['Período', `${fecha(d.desde)} – ${fecha(d.hasta)}`]];
    XL.addSheet(wb, {
      title: 'Por profesional',
      meta,
      autoTotals: false,
      columns: [
        { header: 'Profesional', key: 'doctor', width: 30 },
        { header: 'Citas', key: 'citas', number: true },
        { header: 'Servicios atendidos', key: 'servicios', number: true },
        { header: 'Atenciones compartidas', key: 'compartidos', number: true },
        { header: 'Valor identificado', key: 'valor', money: true },
        { header: 'Citas sin valor identificado', key: 'sinValor', number: true },
      ],
      rows: d.doctores.map((doc) => ({ ...doc, valor: doc.sinValor === doc.citas ? null : doc.valor })),
      notes: [
        'Un servicio atendido por varios profesionales se le cuenta a CADA uno con su valor completo: la suma por profesional puede superar el total del filtro.',
        `Total de la clínica (cada servicio una vez): ${d.totales.citas} citas, ${d.totales.servicios} servicios, ${dinero(d.totales.valor)}.`,
        'Valor atendido: lo facturado en la cita; las sesiones prepagadas valen en la cita donde se usan. Los cobros sin enlace solo se concilian si coinciden de forma única paciente y servicio, hasta 7 días antes o después y dentro de la misma empresa.',
        `${d.totales.sinValor} citas sin valor identificado quedan fuera de la suma; no equivalen a servicios gratuitos.`,
      ],
    });
    XL.addSheet(wb, {
      title: 'Por servicio',
      meta,
      autoTotals: false,
      columns: [
        { header: 'Profesional', key: 'doctor', width: 30 },
        { header: 'Servicio', key: 'servicio', width: 40 },
        { header: 'Cantidad', key: 'cantidad', number: true },
        { header: 'Valor', key: 'valor', money: true },
        { header: 'Servicios sin valor identificado', key: 'sinValor', number: true },
        { header: 'Atenciones compartidas', key: 'compartidos', number: true },
        { header: 'Con quién', key: 'conQuienTxt', width: 40 },
      ],
      rows: d.doctores.flatMap((doc) => doc.porServicio.map((p) => ({ doctor: doc.doctor, ...p, valor: p.sinValor === p.cantidad ? null : p.valor, conQuienTxt: p.conQuien.join(', ') }))),
    });
    XL.addSheet(wb, {
      title: 'Detalle',
      meta,
      autoTotals: false,
      columns: [
        { header: 'Profesional', key: 'doctor', width: 30 },
        { header: 'Fecha', key: 'fechaTxt', width: 12 },
        { header: 'Hora', key: 'hora', width: 8 },
        { header: 'Paciente', key: 'paciente', width: 32 },
        { header: 'Servicio', key: 'servicio', width: 40 },
        { header: 'Valor', key: 'valor', money: true },
        { header: 'Trabajado con', key: 'conOtrosTxt', width: 36 },
        { header: 'Prepagado', key: 'prepagoTxt', width: 44 },
        { header: 'Facturas', key: 'facturasTxt', width: 40 },
        { header: 'Identificación del valor', key: 'valorFuente', width: 60 },
      ],
      rows: d.doctores.flatMap((doc) => doc.detalle.map((x) => ({
        doctor: doc.doctor,
        ...x,
        fechaTxt: fecha(x.fecha),
        facturasTxt: x.sales.map((v) => v.invoiceNumber || 'Sin factura emitida').join('; '),
        valorFuente: x.valor == null ? 'Sin valor identificado' : x.sales.map((v) => v.reconciliation || 'Venta vinculada').join('; ') || 'Valor acordado o sesión prepagada',
        conOtrosTxt: x.sinDetalle ? '(cita anterior: sin detalle por servicio)' : x.conOtros.join(', '),
        prepagoTxt: [
          ...x.prepagoDejado.map((p) => `Dejó prepagado ${p.sesiones} sesiones de ${p.producto} = ${dinero(p.total)}`),
          ...x.sesionesPrepagadas.map((p) => `${p.n ? `Sesión ${p.n} de ${p.de}` : 'Sesión'} prepagada`),
        ].join(' · '),
      }))),
    });
    await XL.sendWorkbook(res, wb, 'metricas_profesionales_atenciones.xlsx');
  } catch (e) {
    if (res.headersSent) return res.end();
    res.status(e.status || 500).json({ message: e.status ? e.message : 'Error al exportar las métricas por doctor' });
  }
};
