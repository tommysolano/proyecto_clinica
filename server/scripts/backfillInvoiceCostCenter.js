/**
 * Completa el CENTRO DE COSTO de las facturas emitidas por el sistema (dic-2026).
 *
 * Hasta el 21-12-2026 `emitFromSale` no copiaba `Sale.costCenter` a la factura. Con un
 * centro elegido en el selector «Contabilidad», Facturación filtra por `Invoice.costCenter`
 * (services/scopedDocuments). Así, las facturas de Central (la sucursal donde viven los
 * datos de Contífico) no aparecían con «CC CENTRAL». Caso real: las 76 NO AUTORIZADAS por el
 * certificado vencido no salían en la pantalla.
 *
 * Solo toca facturas con venta y sin centro, cuya venta sí tiene centro. No cambia
 * asientos ni importes. Es idempotente.
 *
 * Dry-run por defecto; usa --commit para aplicar. --clinic=<id> opcional.
 */
const { parseArgs, connect, disconnect, banner } = require('./_common');
const Invoice = require('../models/Invoice');
const Sale = require('../models/Sale');

async function run() {
  const opts = parseArgs();
  banner('Centro de costo de las facturas, desde su venta', opts);
  await connect();
  try {
    const filter = { costCenter: null, sale: { $ne: null } };
    if (opts.clinic) filter.clinic = opts.clinic;
    const invoices = await Invoice.find(filter).select('_id sale estado').lean();
    const sales = await Sale.find({ _id: { $in: invoices.map((i) => i.sale) }, costCenter: { $ne: null } })
      .select('costCenter').lean();
    const centroDeVenta = new Map(sales.map((s) => [String(s._id), s.costCenter]));
    const updates = invoices.filter((i) => centroDeVenta.has(String(i.sale)))
      .map((i) => ({ _id: i._id, estado: i.estado, costCenter: centroDeVenta.get(String(i.sale)) }));

    console.log(`Facturas con venta y sin centro: ${invoices.length}`);
    console.log(`Con centro en su venta (se completan): ${updates.length}`);
    console.log(`Sin centro tampoco en la venta (se quedan igual): ${invoices.length - updates.length}`);
    const porEstado = updates.reduce((m, u) => ({ ...m, [u.estado]: (m[u.estado] || 0) + 1 }), {});
    console.log('Por estado:', porEstado);

    if (opts.dryRun) {
      console.log('\nDRY-RUN: no se escribió nada. Ejecuta con --commit para aplicar.');
      return;
    }
    let modificadas = 0;
    for (let i = 0; i < updates.length; i += 500) {
      const lote = updates.slice(i, i + 500);
      // eslint-disable-next-line no-await-in-loop
      const r = await Invoice.bulkWrite(lote.map((u) => ({
        updateOne: { filter: { _id: u._id, costCenter: null }, update: { $set: { costCenter: u.costCenter } } },
      })));
      modificadas += r.modifiedCount || 0;
    }
    console.log(`\nListo: ${modificadas} factura(s) con su centro de costo.`);
  } finally {
    await disconnect();
  }
}

run().catch((e) => { console.error(e); process.exit(1); });
