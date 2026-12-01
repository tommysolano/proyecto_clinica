'use strict';

/**
 * PDF del ROL DE PAGOS de UN empleado (nov-2026). Lo recibe el empleado por correo al
 * cerrarse el rol (services/payslipEmail) y lo puede descargar contabilidad.
 *
 * Los rubros salen de los MISMOS campos que suma utils/payrollPosting.recomputeItem para
 * `totalIngresos`/`totalEgresos`, así que el PDF siempre cuadra con el neto del rol.
 */
const fs = require('fs');
const path = require('path');
const PDFDocument = require('pdfkit');

const GREEN = '#15803d';
const GREEN_SOFT = '#ecfdf3';
const SLATE = '#0f172a';
const SLATE_SOFT = '#334155';
const MUTED = '#64748b';
const LINE = '#e2e8f0';
const RED = '#b91c1c';

const MESES = ['enero', 'febrero', 'marzo', 'abril', 'mayo', 'junio', 'julio', 'agosto', 'septiembre', 'octubre', 'noviembre', 'diciembre'];
const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const money = (n) => `$${new Intl.NumberFormat('es-EC', { minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(Number(n) || 0)}`;

/** «Noviembre 2026 · Rol mensual» (o quincena / cierre de mes). */
function periodoDe(payroll) {
  const mes = MESES[(Number(payroll.month) || 1) - 1] || '';
  const tipo = { QUINCENA_1: 'Anticipo 1ª quincena', CIERRE_MES: 'Cierre de mes', MENSUAL: 'Rol mensual' }[payroll.periodType] || 'Rol mensual';
  return { mes: `${mes.charAt(0).toUpperCase()}${mes.slice(1)} ${payroll.year}`, tipo };
}

/**
 * Ingresos y egresos del ítem como líneas { nombre, monto } (solo las que tienen valor).
 * La quincena es un anticipo: su único rubro es el anticipo, y el neto es ese anticipo.
 */
function lineasDelRol(item, periodType) {
  if (periodType === 'QUINCENA_1') {
    const neto = r2(item.netoPagar || item.anticipoQuincena);
    return { ingresos: [{ nombre: 'Anticipo de la 1ª quincena', monto: neto }], egresos: [], totalIngresos: neto, totalEgresos: 0, neto };
  }
  const L = (nombre, monto) => ({ nombre, monto: r2(monto) });
  const ingresos = [
    L(`Sueldo (${Number(item.daysWorked ?? 30)} días)`, item.baseSalary),
    L('Horas extra', item.overtime),
    L('Comisiones', item.commissions),
    L('Bonificaciones', item.bonuses),
    ...(item.fixedIncomes || []).map((f) => L(f.concepto || 'Ingreso fijo', f.monto)),
    ...(item.earnings || []).map((e) => L(e.name || e.code || 'Otro ingreso', e.amount)),
    L('Décimo tercero (mensualizado)', item.decimoTercero),
    L('Décimo cuarto (mensualizado)', item.decimoCuarto),
    L('Fondos de reserva', item.fondosReserva),
    L('Vacaciones', item.vacaciones),
    L('Otros ingresos', item.otherIncome),
  ].filter((l) => Math.abs(l.monto) > 0.004);
  const egresos = [
    L('Aporte personal IESS', item.iessPersonal),
    L('Impuesto a la renta', item.impuestoRenta),
    L('Préstamo IESS', item.prestamoIess),
    L('Préstamo de la empresa', item.prestamoEmpresa),
    L('Anticipos', item.anticipos),
    L('Anticipo 1ª quincena', item.anticipoQuincena),
    L('Multas', item.multas),
    ...(item.deductions || []).map((d) => L(d.name || d.code || 'Otro descuento', d.amount)),
    L('Otros descuentos', item.otherDeductions),
  ].filter((l) => Math.abs(l.monto) > 0.004);
  return {
    ingresos,
    egresos,
    totalIngresos: r2(item.totalIngresos),
    totalEgresos: r2(item.totalEgresos),
    neto: r2(item.netoPagar),
  };
}

function logoDe(clinic) {
  const m = typeof clinic?.logoUrl === 'string' && clinic.logoUrl.match(/^data:image\/(png|jpe?g);base64,(.+)$/i);
  if (m) { try { return Buffer.from(m[2], 'base64'); } catch { /* sigue */ } }
  const porDefecto = path.join(__dirname, '..', 'assets', 'Shiluv-logo-4.png');
  return fs.existsSync(porDefecto) ? fs.readFileSync(porDefecto) : null;
}

/**
 * @param empresa  { nombre, razonSocial, ruc, direccion, telefono, email, clinic }
 * @param payroll  el rol (year, month, periodType)
 * @param item     el ítem del empleado
 * @param empleado { cargo, departamento, fechaIngreso }
 * @returns Promise<Buffer>
 */
function construirRolPagoPdf({ empresa, payroll, item, empleado = {} }) {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ size: 'A4', margin: 40 });
    const trozos = [];
    doc.on('data', (c) => trozos.push(c));
    doc.on('end', () => resolve(Buffer.concat(trozos)));
    doc.on('error', reject);

    const W = doc.page.width;
    const M = 40;
    const CW = W - M * 2;
    const { mes, tipo } = periodoDe(payroll);
    const datos = lineasDelRol(item, payroll.periodType);

    // ── Cabecera ──
    const logo = logoDe(empresa.clinic);
    let x = M;
    if (logo) { try { doc.image(logo, M, 36, { fit: [60, 60] }); x = M + 72; } catch { /* sin logo */ } }
    doc.fillColor(SLATE).font('Helvetica-Bold').fontSize(13).text(empresa.nombre || empresa.razonSocial || '', x, 38, { width: 270 });
    doc.font('Helvetica').fontSize(8).fillColor(MUTED);
    for (const l of [
      empresa.razonSocial && empresa.razonSocial !== empresa.nombre ? empresa.razonSocial : '',
      empresa.ruc ? `RUC: ${empresa.ruc}` : '',
      empresa.direccion,
      [empresa.telefono, empresa.email].filter(Boolean).join(' · '),
    ].filter(Boolean)) doc.text(l, x, doc.y + 1, { width: 270 });
    doc.fillColor(GREEN).font('Helvetica-Bold').fontSize(20).text('ROL DE PAGOS', M, 40, { width: CW, align: 'right' });
    doc.fillColor(SLATE).font('Helvetica-Bold').fontSize(11).text(mes, M, 66, { width: CW, align: 'right' });
    doc.fillColor(MUTED).font('Helvetica').fontSize(8.5).text(tipo, M, 80, { width: CW, align: 'right' });

    let y = Math.max(doc.y, 108) + 8;
    doc.moveTo(M, y).lineTo(W - M, y).lineWidth(2).strokeColor(GREEN).stroke();
    y += 14;

    // ── Empleado ──
    const colB = M + CW * 0.55;
    doc.fillColor(GREEN).font('Helvetica-Bold').fontSize(7.5).text('EMPLEADO', M, y, { characterSpacing: 0.6 });
    doc.text('CARGO', colB, y, { characterSpacing: 0.6 });
    y += 12;
    doc.fillColor(SLATE).font('Helvetica-Bold').fontSize(11).text(item.employeeName || '—', M, y, { width: CW * 0.52 });
    doc.fillColor(SLATE).font('Helvetica-Bold').fontSize(10).text(empleado.cargo || '—', colB, y, { width: CW * 0.45 });
    const yNombre = doc.y;
    doc.font('Helvetica').fontSize(8.5).fillColor(SLATE_SOFT);
    doc.text(`Cédula: ${item.identificacion || '—'}`, M, Math.max(yNombre, y + 14) + 2, { width: CW * 0.52 });
    if (empleado.departamento) doc.text(`Departamento: ${empleado.departamento}`, colB, y + 16, { width: CW * 0.45 });
    y = doc.y + 12;
    doc.moveTo(M, y).lineTo(W - M, y).lineWidth(0.6).strokeColor(LINE).stroke();
    y += 16;

    // ── Ingresos | Egresos en dos columnas ──
    const gap = 20;
    const colW = (CW - gap) / 2;
    const columna = (titulo, lineas, total, cx, color) => {
      let cy = y;
      doc.fillColor(color).font('Helvetica-Bold').fontSize(8).text(titulo, cx, cy, { characterSpacing: 0.6 });
      cy += 12;
      doc.moveTo(cx, cy).lineTo(cx + colW, cy).lineWidth(1.2).strokeColor(color).stroke();
      cy += 7;
      if (!lineas.length) {
        doc.fillColor(MUTED).font('Helvetica').fontSize(8.5).text('—', cx, cy);
        cy += 15;
      }
      for (const l of lineas) {
        doc.fillColor(SLATE_SOFT).font('Helvetica').fontSize(9).text(l.nombre, cx, cy, { width: colW * 0.65, lineBreak: false, ellipsis: true });
        doc.text(money(l.monto), cx, cy, { width: colW, align: 'right' });
        cy += 15;
        doc.moveTo(cx, cy - 4).lineTo(cx + colW, cy - 4).lineWidth(0.4).strokeColor(LINE).stroke();
      }
      cy += 4;
      doc.fillColor(SLATE).font('Helvetica-Bold').fontSize(9).text(`Total ${titulo.toLowerCase()}`, cx, cy);
      doc.text(money(total), cx, cy, { width: colW, align: 'right' });
      return cy + 16;
    };
    const yI = columna('INGRESOS', datos.ingresos, datos.totalIngresos, M, GREEN);
    const yE = columna('DESCUENTOS', datos.egresos, datos.totalEgresos, M + colW + gap, RED);
    y = Math.max(yI, yE) + 14;

    // ── Neto a recibir ──
    doc.roundedRect(M, y, CW, 48, 6).fill(GREEN_SOFT);
    doc.rect(M, y, 3, 48).fill(GREEN);
    doc.fillColor(GREEN).font('Helvetica-Bold').fontSize(9).text('NETO A RECIBIR', M + 16, y + 19, { characterSpacing: 0.6 });
    doc.fillColor(GREEN).font('Helvetica-Bold').fontSize(20).text(money(datos.neto), M, y + 13, { width: CW - 16, align: 'right' });
    y += 48 + 60;

    // ── Firmas ──
    const fw = 180;
    doc.moveTo(M, y).lineTo(M + fw, y).lineWidth(0.8).strokeColor(SLATE_SOFT).stroke();
    doc.moveTo(W - M - fw, y).lineTo(W - M, y).stroke();
    doc.fillColor(SLATE_SOFT).font('Helvetica').fontSize(8.5)
      .text('Empleador', M, y + 5, { width: fw, align: 'center' })
      .text('Recibí conforme', W - M - fw, y + 5, { width: fw, align: 'center' });
    doc.fillColor(MUTED).fontSize(8).text(item.employeeName || '', W - M - fw, y + 17, { width: fw, align: 'center' });

    // ── Pie ──
    const H = doc.page.height;
    doc.page.margins.bottom = 0;
    doc.moveTo(M, H - 52).lineTo(W - M, H - 52).lineWidth(1.5).strokeColor(GREEN).stroke();
    doc.fillColor(SLATE_SOFT).font('Helvetica-Bold').fontSize(8)
      .text([empresa.razonSocial || empresa.nombre, empresa.ruc ? `RUC ${empresa.ruc}` : ''].filter(Boolean).join(' · '), M, H - 44, { width: CW * 0.6, lineBreak: false, ellipsis: true });
    doc.fillColor(MUTED).font('Helvetica').fontSize(7.5)
      .text('Documento generado por el sistema contable', M + CW * 0.5, H - 44, { width: CW * 0.5, align: 'right', lineBreak: false });
    doc.end();
  });
}

module.exports = { construirRolPagoPdf, lineasDelRol, periodoDe };
