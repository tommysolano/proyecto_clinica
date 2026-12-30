/**
 * LOTES DE TARJETA (RECAP) ARMADOS DESDE LOS COBROS (dic-2026).
 *
 * El cajero ya digita el N° de lote del voucher al cobrar, pero la página de Lotes solo
 * mostraba los lotes que alguien volvía a crear a mano: con más de 1.300 cobros con tarjeta
 * registrados, la lista estaba vacía. Aquí el lote NO se guarda: se calcula agrupando los
 * renglones de pago con tarjeta de las ventas. Así no hay nada que sincronizar — si una venta
 * se anula o se corrige el lote de un cobro, la lista queda bien sola.
 *
 * Un lote = sucursal + red (adquirente) + POS + N° de lote. El número se compara sin los ceros
 * de la izquierda («0457» = «457»), igual que el buscador de liquidaciones. Un número que
 * reaparece después de más de 30 días es OTRO lote: la numeración del POS da la vuelta.
 *
 * Lo LIQUIDADO sale de las liquidaciones contabilizadas (`CardSettlement`): por las ventas que
 * incluyen y, si se digitó a mano sin cargar ventas, por el # de recap de sus transacciones.
 */
const Sale = require('../models/Sale');
const CreditCard = require('../models/CreditCard');
const CardSettlement = require('../models/CardSettlement');
const Invoice = require('../models/Invoice');
const voucherIdentity = require('../utils/cardVoucherIdentity');

const DIA = 86400000;
const HUECO_MAXIMO = 30; // días sin cobros para considerar que el número se reutilizó
const PLAZO_LIQUIDACION = 60; // días en que se espera la liquidación digitada a mano
const TOL = 0.005;
const r2 = (n) => +(Number(n) || 0).toFixed(2);

const ESTADOS = {
  LIQUIDADO: 'Liquidado',
  FALTANTE: 'Pendiente (Faltante)',
  SOBRANTE: 'Pendiente (Sobrante)',
  CONTIFICO: 'Gestionado en Contífico',
};

/** N° de lote comparable: sin ceros a la izquierda y sin distinguir mayúsculas. */
function normalizarLote(lote) {
  const raw = String(lote ?? '').trim();
  return /^\d+$/.test(raw) ? raw.replace(/^0+/, '') || '0' : raw.toUpperCase();
}

/** Como lo imprime el recap (y Contífico): seis dígitos. */
const etiquetaLote = (norm) => (/^\d+$/.test(norm) ? norm.padStart(6, '0') : norm);

/** Día calendario en Ecuador, 'YYYY-MM-DD'. Las fechas se comparan así, sin zona horaria. */
const formatoDia = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'America/Guayaquil', year: 'numeric', month: '2-digit', day: '2-digit',
});
const dia = (d) => (d ? formatoDia.format(new Date(d)) : '');

const esImportada = (sale) => /^contifico:/.test(String(sale.idempotencyKey || ''));

/** Un renglón por cada cobro con tarjeta de las ventas. */
function cobrosDeVentas(ventas, tarjetas) {
  const cobros = [];
  for (const sale of ventas) {
    const partes = (sale.payments || []).map((p, index) => ({ p, index })).filter(({ p }) => p.method === 'tarjeta');
    // Venta antigua sin desglose: la tarjeta es la venta entera (index null = legado).
    if (!partes.length && !(sale.payments || []).length && sale.paymentMethod === 'tarjeta') {
      partes.push({ p: { ...sale, amount: sale.total, date: sale.createdAt }, index: null });
    }
    for (const { p, index } of partes) {
      const monto = r2(p.amount);
      if (monto <= 0) continue;
      // La cabecera repite los datos de la primera tarjeta: solo respalda si es la única.
      const dato = (campo) => p[campo] || (partes.length === 1 ? sale[campo] : '') || '';
      const tarjeta = tarjetas.get(String(dato('creditCard')));
      const codigoPos = String(dato('cardPos'));
      const pos = (tarjeta?.pos || []).find((x) => [String(x._id), x.code].includes(codigoPos));
      // Desglose de la factura en proporción a lo que se pagó con esta tarjeta.
      const parte = Number(sale.total) > 0 ? monto / Number(sale.total) : 0;
      cobros.push({
        sale: sale._id,
        paymentIndex: index,
        saleNumber: sale.saleNumber || '',
        invoice: sale.invoice || null,
        clientName: sale.clientName || '',
        fecha: new Date(p.date || sale.createdAt),
        lote: normalizarLote(dato('cardLote')),
        voucher: dato('cardVoucher'),
        tipo: p.cardTypeSnapshot || '',
        red: tarjeta?.acquirer || tarjeta?.name || '',
        pos: pos?.name || pos?.code || codigoPos || tarjeta?.name || '',
        monto,
        baseConIva: r2((Number(sale.taxableSubtotal) || 0) * parte),
        baseSinIva: r2(((Number(sale.subtotal0) || 0) + (Number(sale.subtotalExento) || 0)
          + (Number(sale.subtotalNoObjeto) || 0)) * parte),
        importado: esImportada(sale),
      });
    }
  }
  return cobros;
}

/** Agrupa los cobros en lotes. */
function agruparEnLotes(cobros) {
  // Un cobro sin tarjeta/red elegida se une al lote del mismo número que sí la tiene.
  const conRed = new Map();
  for (const c of cobros) if (c.red && !conRed.has(c.lote)) conRed.set(c.lote, c);
  const grupos = new Map();
  for (const c of cobros) {
    const ref = c.red ? c : conRed.get(c.lote) || c;
    const clave = [c.lote, ref.red, ref.pos].join('|');
    if (!grupos.has(clave)) grupos.set(clave, { red: ref.red, pos: ref.pos, lista: [] });
    grupos.get(clave).lista.push(c);
  }

  const lotes = [];
  for (const { red, pos, lista } of grupos.values()) {
    lista.sort((a, b) => a.fecha - b.fecha);
    let actual = null;
    for (const c of lista) {
      if (!actual || c.fecha - actual.cobros[actual.cobros.length - 1].fecha > HUECO_MAXIMO * DIA) {
        actual = { lote: c.lote, red, pos, cobros: [] };
        lotes.push(actual);
      }
      actual.cobros.push(c);
    }
  }
  return lotes.map((l) => {
    const desde = dia(l.cobros[0].fecha);
    return {
      ...l,
      key: [l.lote, l.red, l.pos, desde].join('|'),
      recap: etiquetaLote(l.lote),
      desde,
      hasta: dia(l.cobros[l.cobros.length - 1].fecha),
      totalCobrado: r2(l.cobros.reduce((s, c) => s + c.monto, 0)),
      totalLiquidado: 0,
      borradores: [],
      importado: l.cobros.every((c) => c.importado),
    };
  });
}

/** Reparte lo que acreditó cada liquidación entre los lotes que cubre. */
function aplicarLiquidaciones(lotes, liquidaciones) {
  const porVenta = new Map();
  for (const lote of lotes) {
    for (const cobro of lote.cobros) {
      const k = String(cobro.sale);
      if (!porVenta.has(k)) porVenta.set(k, []);
      porVenta.get(k).push({ lote, cobro });
    }
  }
  for (const s of liquidaciones) {
    const cubiertos = new Map(); // lote → suma de sus vouchers en esta liquidación
    for (const src of s.sourceSales || []) {
      const hit = (porVenta.get(String(src.sale)) || []).find(({ cobro }) => voucherIdentity.conflicts(src, cobro));
      if (!hit) continue;
      if (s.status === 'CONTABILIZADO') hit.cobro.liquidacion = s.code;
      cubiertos.set(hit.lote, (cubiertos.get(hit.lote) || 0) + (Number(src.amount) || 0));
    }
    if (s.status !== 'CONTABILIZADO') {
      for (const lote of cubiertos.keys()) lote.borradores.push(s.code);
      continue;
    }

    // Manda el depósito que reportó el adquirente (puede diferir en centavos de lo cobrado).
    const depositoDe = (lote) => (s.transactions || [])
      .filter((t) => lote.lote && normalizarLote(t.recap) === lote.lote)
      .reduce((sum, t) => sum + (Number(t.deposit) || 0), 0);
    const numeros = new Set([...cubiertos.keys()].map((l) => l.lote));
    const identificados = numeros.size === cubiertos.size && [...cubiertos.keys()].every((l) => depositoDe(l) > 0);
    if (cubiertos.size && !identificados) {
      if (cubiertos.size === 1) {
        const [lote] = cubiertos.keys();
        lote.totalLiquidado += Number(s.totalDeposit) || 0;
      } else {
        for (const [lote, monto] of cubiertos) lote.totalLiquidado += monto;
      }
      continue;
    }
    for (const lote of cubiertos.keys()) lote.totalLiquidado += depositoDe(lote);

    // Transacciones digitadas a mano, sin ventas cargadas: se reconocen por su # de recap.
    for (const t of s.transactions || []) {
      const numero = normalizarLote(t.recap);
      if (!numero || numeros.has(numero)) continue;
      const fecha = new Date(t.date || s.issueDate);
      const candidatos = lotes.filter((l) => l.lote === numero).map((lote) => ({
        lote, dias: (fecha - lote.cobros[lote.cobros.length - 1].fecha) / DIA,
      })).filter(({ lote, dias }) => dias <= PLAZO_LIQUIDACION && fecha - lote.cobros[0].fecha >= -DIA)
        .sort((a, b) => Math.abs(a.dias) - Math.abs(b.dias));
      if (candidatos.length) candidatos[0].lote.totalLiquidado += Number(t.deposit) || 0;
    }
  }
  for (const lote of lotes) {
    lote.totalLiquidado = r2(lote.totalLiquidado);
    lote.diferencia = r2(lote.totalCobrado - lote.totalLiquidado);
    // Lo cobrado en Contífico se liquidó allá y esa liquidación no se importó: decir que
    // está «pendiente» sería falso.
    lote.estado = lote.importado && !lote.totalLiquidado ? 'CONTIFICO'
      : Math.abs(lote.diferencia) <= TOL ? 'LIQUIDADO'
        : lote.diferencia > 0 ? 'FALTANTE' : 'SOBRANTE';
  }
  return lotes;
}

/** Lotes de la sucursal, el más reciente primero. */
async function lotesDeTarjeta(clinicId, { importadas = false } = {}) {
  const filtro = {
    clinic: clinicId,
    status: 'completada',
    $or: [{ 'payments.method': 'tarjeta' }, { paymentMethod: 'tarjeta' }],
  };
  if (!importadas) filtro.idempotencyKey = { $not: /^contifico:/ };
  const [ventas, tarjetas, liquidaciones] = await Promise.all([
    Sale.find(filtro)
      .select('saleNumber invoice clientName createdAt idempotencyKey total taxableSubtotal subtotal0 subtotalExento subtotalNoObjeto paymentMethod payments creditCard cardPos cardLote cardVoucher')
      .lean(),
    CreditCard.find({ clinic: clinicId }).select('name acquirer pos').lean(),
    CardSettlement.find({ clinic: clinicId, status: { $ne: 'ANULADO' } })
      .select('code status issueDate totalDeposit transactions.recap transactions.date transactions.deposit sourceSales')
      .lean(),
  ]);
  const lotes = agruparEnLotes(cobrosDeVentas(ventas, new Map(tarjetas.map((t) => [String(t._id), t]))));
  return aplicarLiquidaciones(lotes, liquidaciones)
    .sort((a, b) => b.hasta.localeCompare(a.hasta) || b.desde.localeCompare(a.desde)
      || b.recap.localeCompare(a.recap) || a.key.localeCompare(b.key));
}

/** Pone el número de factura a los cobros de estos lotes. */
async function ponerFacturas(lotes) {
  const cobros = lotes.flatMap((l) => l.cobros).filter((c) => c.invoice);
  if (!cobros.length) return;
  const facturas = await Invoice.find({ _id: { $in: cobros.map((c) => c.invoice) } })
    .select('estab ptoEmi secuencial').lean();
  const numero = new Map(facturas.filter((f) => f.secuencial)
    .map((f) => [String(f._id), `${f.estab}-${f.ptoEmi}-${f.secuencial}`]));
  for (const c of cobros) c.factura = numero.get(String(c.invoice)) || '';
}

/** Los filtros de la pantalla (los mismos de Contífico). */
async function filtrarLotes(lotes, { recap, documento, pos, red, desde, hasta, estado } = {}) {
  let out = lotes;
  const texto = (v) => String(v || '').trim();
  if (texto(recap)) {
    const n = normalizarLote(recap);
    out = out.filter((l) => (/^\d+$/.test(n) ? l.lote === n : l.lote.includes(n)));
  }
  if (texto(pos)) out = out.filter((l) => l.pos === pos);
  if (texto(red)) out = out.filter((l) => l.red === red);
  // El lote entra si alguno de sus días cae en el rango.
  if (texto(desde)) out = out.filter((l) => l.hasta >= desde);
  if (texto(hasta)) out = out.filter((l) => l.desde <= hasta);
  if (estado === 'PENDIENTE') out = out.filter((l) => ['FALTANTE', 'SOBRANTE'].includes(l.estado));
  else if (texto(estado)) out = out.filter((l) => l.estado === estado);
  if (texto(documento)) {
    await ponerFacturas(out);
    const limpio = (v) => String(v || '').replace(/[\s-]/g, '').toUpperCase();
    const buscado = limpio(documento);
    out = out.filter((l) => l.cobros.some((c) => limpio(c.saleNumber).includes(buscado) || limpio(c.factura).includes(buscado)));
  }
  return out;
}

module.exports = { ESTADOS, normalizarLote, lotesDeTarjeta, filtrarLotes, ponerFacturas, dia };
