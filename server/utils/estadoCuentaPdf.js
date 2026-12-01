'use strict';

/**
 * PDF «ESTADO DE CUENTA» de un cliente o proveedor (nov-2026, pedido del contador).
 *
 * Diseño tomado del modelo que pasó el contador: cabecera con logo y datos de la empresa,
 * bloque del cliente/proveedor y del cajero, RESUMEN con el saldo pendiente destacado,
 * tramos de lo vencido, tabla de facturas pendientes (solo SALDOS: si debía 100 y abonó
 * 50, sale 50) y pie con razón social, RUC y la hora del corte.
 *
 * Los datos los arma services/estadoCuenta.carteraPorContraparte (una sola fuente con la
 * pantalla de cartera).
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
const AMBER = '#b45309';
const RED = '#b91c1c';

const TZ = 'America/Guayaquil';
const money = (n) => `$${new Intl.NumberFormat('es-EC', { minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(Number(n) || 0)}`;
const fecha = (d) => (d ? new Intl.DateTimeFormat('es-EC', { timeZone: TZ, day: '2-digit', month: '2-digit', year: 'numeric' }).format(new Date(d)) : '');
const fechaHora = (d) => {
  const f = new Intl.DateTimeFormat('es-EC', { timeZone: TZ, day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false })
    .formatToParts(new Date(d));
  const v = (t) => f.find((p) => p.type === t)?.value || '';
  return `${v('day')}/${v('month')}/${v('year')}, ${v('hour') === '24' ? '00' : v('hour')}:${v('minute')}`;
};

/** Logo de la sucursal (data URL) o, si no tiene, el del sistema. */
function logoDe(clinic) {
  const m = typeof clinic?.logoUrl === 'string' && clinic.logoUrl.match(/^data:image\/(png|jpe?g);base64,(.+)$/i);
  if (m) { try { return Buffer.from(m[2], 'base64'); } catch { /* sigue */ } }
  const porDefecto = path.join(__dirname, '..', 'assets', 'Shiluv-logo-4.png');
  return fs.existsSync(porDefecto) ? fs.readFileSync(porDefecto) : null;
}

/**
 * @param out      stream de salida (res)
 * @param empresa  { nombre, razonSocial, ruc, direccion, telefono, email, clinic }
 * @param parte    una entrada de `partes` de carteraPorContraparte
 * @param opts     { side: 'AR'|'AP', corte: Date }
 */
function construirEstadoCuentaPdf(out, { empresa, parte, side, corte = new Date() }) {
  const esProveedor = side === 'AP';
  const doc = new PDFDocument({ size: 'A4', margin: 40, bufferPages: true });
  doc.pipe(out);
  const W = doc.page.width;
  const M = 40;
  const CW = W - M * 2;
  const BOTTOM = doc.page.height - 70; // reserva para el pie

  // ── Cabecera: logo + empresa | título + fecha de corte ──────────────────────
  const logo = logoDe(empresa.clinic);
  let x = M;
  if (logo) {
    try { doc.image(logo, M, 36, { fit: [64, 64] }); x = M + 76; } catch { /* sin logo */ }
  }
  doc.fillColor(SLATE).font('Helvetica-Bold').fontSize(13)
    .text(empresa.nombre || empresa.razonSocial || '', x, 38, { width: 260 });
  doc.font('Helvetica').fontSize(8).fillColor(MUTED);
  const lineasEmpresa = [
    empresa.razonSocial && empresa.razonSocial !== empresa.nombre ? empresa.razonSocial : '',
    empresa.ruc ? `RUC: ${empresa.ruc}` : '',
    empresa.direccion,
    [empresa.telefono, empresa.email].filter(Boolean).join(' · '),
  ].filter(Boolean);
  for (const l of lineasEmpresa) doc.text(l, x, doc.y + 1, { width: 260 });

  doc.fillColor(GREEN).font('Helvetica-Bold').fontSize(20)
    .text('ESTADO DE CUENTA', M, 40, { width: CW, align: 'right' });
  doc.fillColor(MUTED).font('Helvetica').fontSize(8)
    .text('Fecha de corte', M, 66, { width: CW, align: 'right' });
  doc.fillColor(SLATE).font('Helvetica-Bold').fontSize(11)
    .text(fechaHora(corte), M, 78, { width: CW, align: 'right' });

  let y = Math.max(doc.y, 112) + 8;
  doc.moveTo(M, y).lineTo(W - M, y).lineWidth(2).strokeColor(GREEN).stroke();
  y += 14;

  // ── Cliente/Proveedor | Cajero ───────────────────────────────────────────────
  const colB = M + CW * 0.55;
  doc.fillColor(GREEN).font('Helvetica-Bold').fontSize(7.5)
    .text(esProveedor ? 'PROVEEDOR' : 'CLIENTE', M, y, { characterSpacing: 0.6 });
  doc.text(esProveedor ? 'REGISTRADO POR' : 'CAJERO', colB, y, { characterSpacing: 0.6 });
  y += 12;
  doc.fillColor(SLATE).font('Helvetica-Bold').fontSize(11)
    .text(parte.partyName || '—', M, y, { width: CW * 0.52 });
  let yIzq = doc.y + 2;
  doc.font('Helvetica').fontSize(8.5).fillColor(SLATE_SOFT);
  for (const l of [
    parte.identificacion ? `${esProveedor ? 'RUC' : 'Cédula/RUC'}: ${parte.identificacion}` : '',
    parte.direccion,
    [parte.telefono, parte.email].filter(Boolean).join(' · '),
  ].filter(Boolean)) {
    doc.text(l, M, yIzq, { width: CW * 0.52 });
    yIzq = doc.y + 1;
  }
  doc.fillColor(SLATE).font('Helvetica-Bold').fontSize(10)
    .text(parte.responsables?.length ? parte.responsables.join(', ') : '—', colB, y, { width: CW * 0.45 });
  y = Math.max(yIzq, doc.y) + 10;
  doc.moveTo(M, y).lineTo(W - M, y).lineWidth(0.6).strokeColor(LINE).stroke();
  y += 14;

  // ── Resumen ──────────────────────────────────────────────────────────────────
  const nDocs = parte.documentos.length;
  const nVenc = parte.documentosVencidos || 0;
  const palabra = (n) => (n === 1 ? 'factura' : 'facturas');
  const linea1 = `${nDocs} ${palabra(nDocs)} con saldo pendiente`
    + (nVenc ? ` · ${nVenc} ${nVenc === 1 ? 'vencida' : 'vencidas'} por ${money(parte.vencido)}` : ' · ninguna vencida');
  const RH = 62;
  doc.roundedRect(M, y, CW, RH, 6).fill(GREEN_SOFT);
  doc.rect(M, y, 3, RH).fill(GREEN);
  doc.fillColor(GREEN).font('Helvetica-Bold').fontSize(7.5).text('RESUMEN', M + 16, y + 12, { characterSpacing: 0.6 });
  doc.fillColor(SLATE_SOFT).font('Helvetica').fontSize(9)
    .text(linea1, M + 16, y + 26, { width: CW * 0.62 })
    .text(`Condición: ${parte.condicion}`, M + 16, doc.y + 2, { width: CW * 0.62 });
  doc.fillColor(MUTED).font('Helvetica-Bold').fontSize(7)
    .text('SALDO PENDIENTE', M, y + 12, { width: CW - 16, align: 'right', characterSpacing: 0.6 });
  doc.fillColor(GREEN).font('Helvetica-Bold').fontSize(20)
    .text(money(parte.total), M, y + 26, { width: CW - 16, align: 'right' });
  y += RH + 10;

  // ── Tramos de lo vencido ─────────────────────────────────────────────────────
  const tramos = Object.entries(parte.tramos || {}).filter(([, t]) => t.documentos > 0);
  const TH = 36;
  doc.roundedRect(M, y, CW, TH, 5).lineWidth(0.6).strokeColor(LINE).stroke();
  if (!tramos.length) {
    doc.fillColor(MUTED).font('Helvetica').fontSize(8.5).text('Sin facturas vencidas a la fecha de corte.', M + 12, y + 13);
  } else {
    const ancho = Math.min(120, (CW - 24) / tramos.length);
    tramos.forEach(([nombre, t], i) => {
      const tx = M + 12 + i * ancho;
      doc.fillColor(MUTED).font('Helvetica').fontSize(7.5).text(`${nombre.replace('-', '–')} días · ${t.documentos}`, tx, y + 7, { width: ancho - 6 });
      doc.fillColor(nombre === '+90' || nombre === '61-90' ? RED : AMBER).font('Helvetica-Bold').fontSize(10)
        .text(money(t.monto), tx, y + 18, { width: ancho - 6 });
    });
  }
  y += TH + 18;

  // ── Tabla de facturas pendientes ─────────────────────────────────────────────
  const cols = [
    { k: 'numero', t: 'FACTURA', w: 0.22, a: 'left' },
    { k: 'emision', t: 'EMISIÓN', w: 0.12, a: 'left' },
    { k: 'vence', t: 'VENCE', w: 0.12, a: 'left' },
    { k: 'dias', t: 'DÍAS', w: 0.12, a: 'right' },
    { k: 'total', t: 'TOTAL', w: 0.14, a: 'right' },
    { k: 'abonado', t: 'ABONADO', w: 0.14, a: 'right' },
    { k: 'saldo', t: 'SALDO', w: 0.14, a: 'right' },
  ];
  let cx = M;
  for (const c of cols) { c.x = cx; c.px = c.w * CW; cx += c.px; }
  const cabecera = () => {
    doc.fillColor(GREEN).font('Helvetica-Bold').fontSize(7.5);
    for (const c of cols) doc.text(c.t, c.x + (c.a === 'right' ? 0 : 2), y, { width: c.px - 4, align: c.a, characterSpacing: 0.4 });
    y += 12;
    doc.moveTo(M, y).lineTo(W - M, y).lineWidth(1.2).strokeColor(GREEN).stroke();
    y += 6;
  };
  cabecera();
  for (const d of parte.documentos) {
    if (y > BOTTOM - 20) { doc.addPage(); y = 50; cabecera(); }
    const vencido = d.dias > 0;
    const diasTxt = d.dias > 0 ? `${d.dias} venc.` : d.dias < 0 ? `${-d.dias} faltan` : 'vence hoy';
    const valores = {
      numero: d.numero || d.docType,
      emision: fecha(d.emision),
      vence: fecha(d.vence),
      dias: diasTxt,
      total: money(d.total),
      abonado: d.abonado > 0.005 ? money(d.abonado) : '—',
      saldo: money(d.saldo),
    };
    for (const c of cols) {
      let color = SLATE_SOFT;
      let font = 'Helvetica';
      if ((c.k === 'vence' || c.k === 'dias') && vencido) color = d.dias > 60 ? RED : AMBER;
      if (c.k === 'total' || c.k === 'abonado') color = MUTED;
      if (c.k === 'saldo') { color = SLATE; font = 'Helvetica-Bold'; }
      doc.fillColor(color).font(font).fontSize(8.5)
        .text(valores[c.k], c.x + (c.a === 'right' ? 0 : 2), y, { width: c.px - 4, align: c.a, lineBreak: false, ellipsis: true });
    }
    y += 14;
    doc.moveTo(M, y - 3).lineTo(W - M, y - 3).lineWidth(0.4).strokeColor(LINE).stroke();
  }

  // ── Total ────────────────────────────────────────────────────────────────────
  if (y > BOTTOM - 90) { doc.addPage(); y = 50; }
  y += 10;
  const tx = M + CW * 0.55;
  doc.moveTo(tx, y).lineTo(W - M, y).lineWidth(1.5).strokeColor(GREEN).stroke();
  y += 10;
  doc.fillColor(SLATE).font('Helvetica-Bold').fontSize(8.5).text('SALDO PENDIENTE', tx, y + 4, { characterSpacing: 0.5 });
  doc.fillColor(GREEN).font('Helvetica-Bold').fontSize(15).text(money(parte.total), tx, y, { width: W - M - tx, align: 'right' });
  y += 36;

  // ── Notas ────────────────────────────────────────────────────────────────────
  doc.fillColor(SLATE_SOFT).font('Helvetica').fontSize(8)
    .text('Días: «venc.» son días de atraso; «faltan» son días que quedan para el vencimiento.', M, y, { width: CW });
  doc.text(esProveedor
    ? 'Si alguno de estos saldos no coincide con sus registros, por favor comuníquese con nosotros para conciliarlo.'
    : 'Si ya realizó el pago de alguna de estas facturas, por favor envíenos el comprobante y le actualizamos el estado de cuenta. Para cualquier consulta, comuníquese con nosotros.',
  M, doc.y + 2, { width: CW });

  // ── Pie y numeración en todas las páginas ────────────────────────────────────
  const rango = doc.bufferedPageRange();
  const pie = [empresa.razonSocial || empresa.nombre, empresa.ruc ? `RUC ${empresa.ruc}` : ''].filter(Boolean).join(' · ');
  for (let i = 0; i < rango.count; i += 1) {
    doc.switchToPage(rango.start + i);
    const H = doc.page.height;
    doc.page.margins.bottom = 0; // escribir en el pie sin que pdfkit abra otra página
    doc.moveTo(M, H - 52).lineTo(W - M, H - 52).lineWidth(1.5).strokeColor(GREEN).stroke();
    doc.fillColor(SLATE_SOFT).font('Helvetica-Bold').fontSize(8).text(pie, M, H - 44, { width: CW * 0.5, lineBreak: false, ellipsis: true });
    doc.fillColor(MUTED).font('Helvetica').fontSize(7.5)
      .text(`Saldos según nuestro sistema contable al ${fechaHora(corte)}`, M + CW * 0.45, H - 44, { width: CW * 0.55, align: 'right', lineBreak: false });
    doc.fillColor(MUTED).fontSize(7).text(`Página ${i + 1} de ${rango.count}`, M, 18, { width: CW, align: 'center', lineBreak: false });
  }
  doc.end();
}

module.exports = { construirEstadoCuentaPdf };
