'use strict';

/**
 * CARTERA POR CONTRAPARTE Y ESTADO DE CUENTA (nov-2026, pedido del contador).
 *
 * Una sola fuente para:
 *   · la pantalla «Cuentas por cobrar» / «Cuentas por pagar» (tarjeta por cliente o
 *     proveedor con sus documentos pendientes), y
 *   · el PDF «Estado de cuenta» de un cliente o proveedor.
 *
 * Solo saldos PENDIENTES (ABIERTO/PARCIAL): si la deuda era 100 y abonó 50, aparece 50.
 * El número que se muestra es el de la FACTURA electrónica cuando la venta la tiene
 * (001-002-000019948), y el «cajero» es quien cobró la venta (Sale.cashier) o, en una
 * compra, quien la registró.
 */
const Receivable = require('../models/Receivable');
const Payable = require('../models/Payable');
const { scopedDocuments } = require('./scopedDocuments');

const DIA = 86400000;
const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const escaparRegex = (v) => String(v).trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Días de atraso a la fecha de corte (negativo = faltan días para el vencimiento). */
function diasDeAtraso(doc, asOf) {
  const base = doc.dueDate || doc.issueDate;
  return Math.floor((asOf - new Date(base)) / DIA);
}

/** Tramo de antigüedad de lo VENCIDO (los mismos del reporte de antigüedad). */
function tramoDe(dias) {
  if (dias <= 0) return null;
  if (dias <= 30) return '1-30';
  if (dias <= 60) return '31-60';
  if (dias <= 90) return '61-90';
  return '+90';
}
const TRAMOS = ['1-30', '31-60', '61-90', '+90'];

/** Plazo de un documento en días (vencimiento − emisión). */
function plazoDe(doc) {
  if (!doc.dueDate) return 0;
  return Math.max(0, Math.round((new Date(doc.dueDate) - new Date(doc.issueDate)) / DIA));
}

/** «Condición» de la contraparte a partir de los plazos de sus documentos. */
function condicionDe(docs) {
  const plazos = [...new Set(docs.map(plazoDe))];
  if (!plazos.length || (plazos.length === 1 && plazos[0] === 0)) return 'contado (vence a la emisión)';
  if (plazos.length === 1) return `crédito a ${plazos[0]} días`;
  return 'crédito (plazos varios)';
}

/**
 * Número visible y responsable de cada documento. Una venta a crédito abre la CxC con su
 * número interno (V-000123); si después se facturó, se muestra el número de la factura.
 */
async function enriquecer(docs, side) {
  const User = require('../models/User');
  const porModelo = (m) => docs.filter((d) => d.sourceModel === m).map((d) => d.sourceRef);
  const info = new Map(); // sourceRef → { numero, usuario }
  const usuarios = new Set();

  if (side === 'AR') {
    const Sale = require('../models/Sale');
    const Invoice = require('../models/Invoice');
    const ventas = await Sale.find({ _id: { $in: porModelo('Sale') } })
      .select('cashier createdBy invoice saleNumber').lean();
    const facturaIds = ventas.map((v) => v.invoice).filter(Boolean);
    const facturasDirectas = porModelo('Invoice');
    const facturas = await Invoice.find({ _id: { $in: [...facturaIds, ...facturasDirectas] } })
      .select('estab ptoEmi secuencial estado createdBy sale').lean();
    const facturaPorId = new Map(facturas.map((f) => [String(f._id), f]));
    const numeroFactura = (f) => (f ? `${f.estab}-${f.ptoEmi}-${f.secuencial}` : '');
    for (const v of ventas) {
      const f = v.invoice ? facturaPorId.get(String(v.invoice)) : null;
      const usuario = v.cashier || v.createdBy || null;
      if (usuario) usuarios.add(String(usuario));
      info.set(String(v._id), { numero: numeroFactura(f), usuario });
    }
    for (const id of facturasDirectas) {
      const f = facturaPorId.get(String(id));
      if (!f) continue;
      if (f.createdBy) usuarios.add(String(f.createdBy));
      info.set(String(id), { numero: numeroFactura(f), usuario: f.createdBy || null });
    }
  } else {
    const PurchaseInvoice = require('../models/PurchaseInvoice');
    const compras = await PurchaseInvoice.find({ _id: { $in: porModelo('PurchaseInvoice') } })
      .select('createdBy').lean();
    for (const c of compras) {
      if (c.createdBy) usuarios.add(String(c.createdBy));
      info.set(String(c._id), { numero: '', usuario: c.createdBy || null });
    }
  }

  const nombres = new Map(
    (await User.find({ _id: { $in: [...usuarios] } }).select('name').lean()).map((u) => [String(u._id), u.name])
  );
  return (d) => {
    const i = info.get(String(d.sourceRef)) || {};
    return {
      numero: i.numero || d.number || '',
      responsable: i.usuario ? (nombres.get(String(i.usuario)) || '') : '',
    };
  };
}

/** Identificación y contacto de las contrapartes (paciente/cliente o proveedor). */
async function datosDeContrapartes(docs) {
  const porModelo = new Map();
  for (const d of docs) {
    if (!d.party?.ref) continue;
    const m = d.party.model || 'Patient';
    if (!porModelo.has(m)) porModelo.set(m, new Set());
    porModelo.get(m).add(String(d.party.ref));
  }
  const datos = new Map();
  for (const [modelo, ids] of porModelo) {
    let Model;
    try { Model = require(`../models/${modelo}`); } catch { continue; }
    const filas = await Model.find({ _id: { $in: [...ids] } }).select('cedula ruc identification idNumber phone telefono email address direccion').lean();
    for (const p of filas) {
      datos.set(String(p._id), {
        identificacion: p.cedula || p.ruc || p.identification || p.idNumber || '',
        telefono: p.phone || p.telefono || '',
        email: p.email || '',
        direccion: p.address || p.direccion || '',
      });
    }
  }
  return datos;
}

/**
 * Cartera pendiente agrupada por contraparte.
 * @param req      request (para el alcance de sucursal/empresa)
 * @param opts     { side: 'AR'|'AP', asOf: Date, q, partyRef, docId }
 * @returns { asOf, side, kpis, partes: [...] }
 */
async function carteraPorContraparte(req, { side = 'AR', asOf = new Date(), q = '', partyRef = null, docId = null, paging = null, filter = 'todos' } = {}) {
  const Model = side === 'AP' ? Payable : Receivable;
  const filtro = { ...scopedDocuments(req), status: { $in: ['ABIERTO', 'PARCIAL'] } };
  if (partyRef) filtro['party.ref'] = partyRef;
  if (docId) filtro._id = docId;
  if (q && String(q).trim()) {
    const rx = { $regex: escaparRegex(q), $options: 'i' };
    filtro.$and = [...(filtro.$and || []), { $or: [{ 'party.name': rx }, { number: rx }] }];
  }
  const docs = (await Model.find(filtro).sort({ issueDate: 1 }).lean()).filter((d) => r2(d.balance) > 0.005);

  const partes = new Map();
  for (const d of docs) {
    // Sin contraparte identificada (consumidor final): cada documento es su propia tarjeta.
    const anonimo = !d.party?.ref;
    const clave = anonimo ? `doc:${d._id}` : String(d.party.ref);
    if (!partes.has(clave)) {
      partes.set(clave, {
        clave,
        partyRef: d.party?.ref || null,
        partyModel: d.party?.model || (side === 'AP' ? 'Supplier' : 'Patient'),
        partyName: d.party?.name || '—',
        anonimo,
        docId: anonimo ? d._id : null,
        identificacion: '', telefono: '', email: '', direccion: '',
        total: 0,
        vencido: 0,
        porVencer: 0,
        maxAtraso: null,
        tramos: Object.fromEntries(TRAMOS.map((t) => [t, { monto: 0, documentos: 0 }])),
        documentos: [],
        _raw: [],
      });
    }
    const p = partes.get(clave);
    const dias = diasDeAtraso(d, asOf);
    const numero = d.number || '', responsable = '';
    const saldo = r2(d.balance);
    p.documentos.push({
      id: d._id,
      sourceModel: d.sourceModel,
      sourceRef: d.sourceRef,
      docType: d.docType,
      numero,
      emision: d.issueDate,
      vence: d.dueDate || d.issueDate,
      dias,
      total: r2(d.total),
      abonado: r2(d.applied),
      saldo,
      responsable,
    });
    p._raw.push(d);
    p.total = r2(p.total + saldo);
    if (dias > 0) {
      p.vencido = r2(p.vencido + saldo);
      const t = p.tramos[tramoDe(dias)];
      t.monto = r2(t.monto + saldo);
      t.documentos += 1;
    } else {
      p.porVencer = r2(p.porVencer + saldo);
    }
    p.maxAtraso = p.maxAtraso === null ? dias : Math.max(p.maxAtraso, dias);
  }

  const lista = [...partes.values()].map(({ _raw, ...p }) => ({
    ...p,
    condicion: condicionDe(_raw),
    responsables: [...new Set(p.documentos.map((x) => x.responsable).filter(Boolean))],
    documentosVencidos: p.documentos.filter((x) => x.dias > 0).length,
  }));
  // Primero quien más debe vencido; luego por total.
  lista.sort((a, b) => b.vencido - a.vencido || b.total - a.total);

  const total = r2(lista.reduce((s, p) => s + p.total, 0));
  const vencido = r2(lista.reduce((s, p) => s + p.vencido, 0));
  const vencido30 = r2(lista.reduce((s, p) => s + p.tramos['31-60'].monto + p.tramos['61-90'].monto + p.tramos['+90'].monto, 0));
  const kpis = {
    total,
    contrapartes: lista.length,
    documentos: lista.reduce((s, p) => s + p.documentos.length, 0),
    vencido,
    pctVencido: total > 0 ? Math.round((vencido / total) * 100) : 0,
    contrapartesVencidas: lista.filter((p) => p.vencido > 0.005).length,
    vencidoMas30: vencido30,
    contrapartesMas30: lista.filter((p) => (p.maxAtraso || 0) > 30).length,
    porVencer: r2(total - vencido),
  };
  let selected = lista;
  if (filter === 'vencidos') selected = selected.filter((p) => p.vencido > 0.005);
  if (filter === 'mas30') selected = selected.filter((p) => (p.maxAtraso || 0) > 30);
  if (filter === 'porVencer') selected = selected.filter((p) => p.vencido <= 0.005);
  const totalRows = selected.length;
  if (paging) selected = selected.slice(paging.skip, paging.skip + paging.limit);
  // Contactos, facturas y responsables solo se resuelven para las tarjetas solicitadas.
  const selectedDocs = selected.flatMap((p) => partes.get(p.clave)._raw);
  const ver = await enriquecer(selectedDocs, side);
  const contacts = await datosDeContrapartes(selectedDocs);
  const rawById = new Map(selectedDocs.map((d) => [String(d._id), d]));
  for (const p of selected) {
    Object.assign(p, contacts.get(String(p.partyRef)) || {});
    for (const d of p.documentos) Object.assign(d, ver(rawById.get(String(d.id))));
    p.responsables = [...new Set(p.documentos.map((d) => d.responsable).filter(Boolean))];
  }
  return { asOf, side, kpis, partes: selected,
    ...(paging ? { pagination: { page: paging.page, limit: paging.limit, total: totalRows, pages: Math.ceil(totalRows / paging.limit) } } : {}) };

}

module.exports = { carteraPorContraparte, diasDeAtraso, tramoDe, condicionDe, TRAMOS };
