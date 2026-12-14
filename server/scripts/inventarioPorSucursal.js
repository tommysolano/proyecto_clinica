/**
 * CADA BODEGA Y SUS MOVIMIENTOS, A NOMBRE DE SU SUCURSAL (14-12-2026).
 *
 * Las 6 bodegas se crearon desde Central y quedaron todas «de Central». Cada capa y movimiento
 * llevaba la sucursal de quien lo hacía, así que dentro de una misma bodega había registros de
 * Central y de Extensión mezclados, y la toma física (hecha desde Central) solo vio los de
 * Central: los faltantes vendidos desde Extensión y Laboratorio quedaron fuera.
 *
 * Tres pasos, EN ESTE ORDEN (por eso es un solo script):
 *   1. TOMA FÍSICA. En cada bodega, con su última toma confirmada: los faltantes (capas negativas)
 *      de un producto CONTADO, creados ANTES del snapshot y con otra sucursal que la de la toma, no
 *      los vio la toma. Se absorben (capa a 0) con una entrada «Ajuste complementario toma física»
 *      y su asiento (Inventario contra la cuenta de ajustes de inventario). Así el sistema queda
 *      igual a lo contado más lo que se movió después. Solo mientras la bodega siga siendo de la
 *      sucursal que hizo la toma: después del paso 3 ya no se distinguen y no se repite.
 *   2. BODEGAS. BOD004 → Extensión, BOD005 → Laboratorio. BOD001 (Matriz) y BOD006 (Centro de
 *      Distribución) siguen de Central (Matriz).
 *   3. ETIQUETAS. Cada capa y movimiento con bodega toma la sucursal de su bodega. No cambia
 *      cantidades ni costos. Después se recalcula el stock por sucursal de los productos.
 * Informa además los productos que la última toma NO contó y tienen stock en el sistema.
 *
 * Uso: node scripts/inventarioPorSucursal.js                   (solo muestra, no escribe)
 *      node scripts/inventarioPorSucursal.js --commit          (aplica)
 *      node scripts/inventarioPorSucursal.js --commit --once   (deploy.sh: una sola vez, con marca
 *                                                               en `onetimetasks`)
 * Idempotente: se puede volver a correr; lo hecho no se repite.
 *
 * Va DESPUÉS de desplegar el código nuevo: con el viejo, una bodega de Extensión no podría
 * recibir traslados del Centro de Distribución. El backend recuerda 60 s la sucursal de cada
 * bodega: por eso, al final, se repite el paso 3 pasado ese minuto.
 */
const os = require('os');
const { parseArgs, connect, disconnect, banner } = require('./_common');
const r4 = (n) => Math.round(n * 1e4) / 1e4;
const r2 = (n) => Math.round(n * 100) / 100;

const DUENA = { BOD004: 'Extensión', BOD005: 'Laboratorio' };

const TASK_KEY = 'inventario-por-sucursal-2026-12-14';
const esperar = (ms) => new Promise((r) => setTimeout(r, ms));

/** Reintenta lo que Atlas rechace por estar ocupado (hasta 6 veces, esperando cada vez más). */
async function conReintento(fn, intentos = 6) {
  for (let i = 1; ; i += 1) {
    try { return await fn(); } catch (e) {
      if (i >= intentos) throw e;
      console.log(`    … la base respondió ocupada (${String(e.message).slice(0, 60)}); reintento ${i}/${intentos - 1}`);
      await esperar(3000 * i);
    }
  }
}

/** Pone `clinic: duena` a los documentos del filtro, de 500 en 500. Devuelve cuántos cambió. */
async function enTandas(Model, filtro, duena) {
  const ids = await conReintento(() => Model.find(filtro).distinct('_id'));
  let n = 0;
  for (let i = 0; i < ids.length; i += 500) {
    const tanda = ids.slice(i, i + 500);
    const r = await conReintento(() => Model.updateMany({ _id: { $in: tanda }, clinic: { $ne: duena } }, { $set: { clinic: duena } }));
    n += r.modifiedCount;
    await esperar(200);
  }
  return n;
}

(async () => {
  const opts = parseArgs();
  const once = process.argv.includes('--once');
  banner('Inventario a nombre de la sucursal de cada bodega', opts);
  await connect();
  const OneTimeTask = require('../models/OneTimeTask');
  if (once && !opts.dryRun) {
    const previa = await OneTimeTask.findById(TASK_KEY).lean();
    if (previa?.status === 'DONE') { console.log(`⏭️  "${TASK_KEY}" ya ejecutada.`); await disconnect(); return; }
    const marca = { status: 'RUNNING', host: os.hostname(), pid: process.pid, startedAt: new Date(), finishedAt: null, error: '', result: null };
    if (previa) await OneTimeTask.updateOne({ _id: TASK_KEY }, { $set: marca, $inc: { attempts: 1 } });
    else await OneTimeTask.create({ _id: TASK_KEY, ...marca, attempts: 1 });
  }
  try {
  const Clinic = require('../models/Clinic');
  const PhysicalCount = require('../models/PhysicalCount');
  const Warehouse = require('../models/Warehouse');
  const InventoryLayer = require('../models/InventoryLayer');
  const InventoryMovement = require('../models/InventoryMovement');
  const ChartOfAccount = require('../models/ChartOfAccount');
  const { createEntry, runInTransaction } = require('../utils/accounting');
  const { getAccount } = require('../utils/accountMap');
  const { syncProductStock } = require('../utils/inventoryStock');
  const { olvidar } = require('../utils/sucursalDeBodega');

  const clinicas = await Clinic.find({}).select('name company').lean();
  const nombre = new Map(clinicas.map((c) => [String(c._id), c.name]));
  const bodegas = await Warehouse.find({}).sort({ code: 1 }).lean();

  // ── 1. Toma física ──────────────────────────────────────────────────────────────────────────
  console.log('1. FALTANTES QUE LA TOMA FÍSICA NO VIO');
  for (const wh of bodegas) {
    const pc = await PhysicalCount.findOne({ warehouse: wh._id, status: 'CONFIRMADO' }).sort({ snapshotAt: -1, createdAt: -1 }).lean();
    if (!pc) continue;
    const noContados = (pc.items || []).filter((i) => !i.counted && Math.abs(i.systemQty || 0) > 1e-6);
    const encabezado = `\n  ${wh.code} ${wh.name} · última toma ${pc.code} (${pc.snapshotAt?.toISOString().slice(0, 16)})`;
    if (String(wh.clinic) !== String(pc.clinic)) {
      console.log(`${encabezado}\n    ya corregida (la bodega ya es de ${nombre.get(String(wh.clinic))})`);
      continue;
    }
    const contados = new Map((pc.items || []).filter((i) => i.counted).map((i) => [String(i.product), i]));
    const invisibles = await InventoryLayer.find({ warehouse: wh._id, clinic: { $ne: pc.clinic }, qtyRemaining: { $lt: 0 },
      createdAt: { $lt: pc.snapshotAt } }).lean();
    const absorber = invisibles.filter((l) => contados.has(String(l.product)));
    if (!absorber.length && !noContados.length) continue;
    console.log(encabezado);

    const porProducto = new Map();
    for (const l of absorber) {
      const k = String(l.product);
      const p = porProducto.get(k) || { item: contados.get(k), qty: 0, value: 0 };
      p.qty = r4(p.qty - l.qtyRemaining); p.value = r2(p.value - l.qtyRemaining * (l.unitCost || 0));
      porProducto.set(k, p);
    }
    for (const p of porProducto.values()) console.log(`    +${p.qty} ${p.item.productCode} ${p.item.productName} (contado ${p.item.countedQty}) $${p.value}`);
    const valor = r2([...porProducto.values()].reduce((s, p) => s + p.value, 0));
    if (absorber.length) console.log(`    → ${porProducto.size} productos, $${valor}`);
    if (noContados.length) {
      console.log(`    ⚠ ${noContados.length} productos NO contados con stock en el sistema (no se tocan):`);
      noContados.slice(0, 40).forEach((i) => console.log(`       ${i.productCode} ${i.productName}: sistema ${i.systemQty}`));
      if (noContados.length > 40) console.log(`       … y ${noContados.length - 40} más`);
    }
    if (opts.dryRun || !absorber.length) continue;

    await runInTransaction(async (session) => {
      const date = pc.date || pc.snapshotAt;
      await InventoryLayer.updateMany({ _id: { $in: absorber.map((l) => l._id) } }, { $set: { qtyRemaining: 0, exhausted: true } }, { session });
      const movs = [...porProducto.entries()].map(([product, p]) => ({
        clinic: pc.clinic, product, type: 'entrada', warehouse: wh._id, costCenter: wh.costCenter || null,
        movementDate: date, dateSource: 'DOCUMENTO', quantity: p.qty,
        unitCost: p.qty > 0 ? r4(p.value / p.qty) : 0, totalCost: p.value, balanceAfter: p.item.countedQty,
        reason: `Ajuste complementario toma física ${pc.code} (faltantes vendidos desde otra sucursal)`,
        reference: pc.code, sourceModel: 'PhysicalCount', sourceRef: pc._id,
      }));
      const creados = await InventoryMovement.insertMany(movs, { session });
      if (valor > 0.005) {
        const invAcc = wh.chartAccount
          ? await ChartOfAccount.findOne({ _id: wh.chartAccount }).session(session)
          : await getAccount(pc.clinic, 'inventario', { session });
        const gasto = await getAccount(pc.clinic, 'mermaInventario', { session });
        const entry = await createEntry({
          clinicId: pc.clinic, date, description: `Ajuste complementario toma física ${pc.code} · ${wh.name}`,
          source: 'AJUSTE', sourceModel: 'PhysicalCount', sourceRef: pc._id, sourceAction: 'CONFIRM-DEFICITS',
          lines: [
            { account: invAcc._id, debit: valor, credit: 0, description: 'Sobrante (faltantes de otra sucursal)', costCenter: wh.costCenter || null },
            { account: gasto._id, debit: 0, credit: valor, description: `Ajuste complementario ${pc.code}`, costCenter: wh.costCenter || null },
          ],
          session,
        });
        await InventoryMovement.updateMany({ _id: { $in: creados.map((m) => m._id) } }, { $set: { journalEntry: entry._id } }, { session });
      }
      for (const product of porProducto.keys()) await syncProductStock(product, session);
    });
    console.log('    ✔ aplicado');
  }

  // ── 2. Bodegas ──────────────────────────────────────────────────────────────────────────────
  console.log('\n2. CADA BODEGA A NOMBRE DE SU SUCURSAL');
  const duenaDe = new Map(); // bodega → sucursal que le corresponde
  for (const wh of bodegas) {
    let destino = wh.clinic;
    if (DUENA[wh.code]) {
      const c = clinicas.find((x) => x.name === DUENA[wh.code] && String(x.company) === String(clinicas.find((y) => String(y._id) === String(wh.clinic))?.company));
      if (!c) throw new Error(`No encuentro la sucursal «${DUENA[wh.code]}» de la misma empresa para ${wh.code}`);
      destino = c._id;
    }
    duenaDe.set(String(wh._id), destino);
    const cambia = String(destino) !== String(wh.clinic);
    console.log(`  ${wh.code} ${wh.name}: ${nombre.get(String(wh.clinic))}${cambia ? ` → ${nombre.get(String(destino))}` : ' (sin cambio)'}`);
    if (cambia && !opts.dryRun) {
      await Warehouse.updateOne({ _id: wh._id }, { $set: { clinic: destino } });
      olvidar(wh._id);
    }
  }

  // ── 3. Etiquetas ────────────────────────────────────────────────────────────────────────────
  const resumen = {};
  const reetiquetar = async (titulo) => {
  console.log(`\n${titulo}`);
  const productos = new Set();
  for (const wh of bodegas) {
    const duena = duenaDe.get(String(wh._id));
    const filtro = { warehouse: wh._id, clinic: { $ne: duena } };
    const [capas, movs] = await Promise.all([
      InventoryLayer.aggregate([{ $match: filtro }, { $group: { _id: '$clinic', n: { $sum: 1 } } }]),
      InventoryMovement.aggregate([{ $match: filtro }, { $group: { _id: '$clinic', n: { $sum: 1 } } }]),
    ]);
    if (!capas.length && !movs.length) { console.log(`  ${wh.code}: ya está todo a nombre de ${nombre.get(String(duena))}`); continue; }
    const txt = (rows) => rows.map((r) => `${r.n} de ${nombre.get(String(r._id)) || 'otra'}`).join(', ') || '0';
    console.log(`  ${wh.code} → ${nombre.get(String(duena))}: capas ${txt(capas)} · movimientos ${txt(movs)}`);
    (await InventoryLayer.distinct('product', filtro)).forEach((p) => productos.add(String(p)));
    if (opts.dryRun) continue;
    // En tandas de 500 y con reintentos: un solo updateMany de ~8.000 documentos hizo que
    // Atlas (M0) respondiera «ocupado o sobrecargado» en el primer despliegue (14-12-2026).
    const capasN = await enTandas(InventoryLayer, filtro, duena);
    const movsN = await enTandas(InventoryMovement, filtro, duena);
    resumen[wh.code] = { capas: (resumen[wh.code]?.capas || 0) + capasN, movimientos: (resumen[wh.code]?.movimientos || 0) + movsN };
    console.log(`    ✔ ${capasN} capas y ${movsN} movimientos`);
  }
  console.log(`  stock por sucursal a recalcular: ${productos.size} productos`);
  if (!opts.dryRun) {
    for (const p of productos) await conReintento(() => syncProductStock(p));
    console.log('  ✔ aplicado');
  }
  };
  await reetiquetar('3. CAPAS Y MOVIMIENTOS CON LA SUCURSAL DE SU BODEGA');
  if (!opts.dryRun) {
    console.log('\n  (esperando 65 s: lo que el backend haya grabado con su memoria de la sucursal anterior)');
    await esperar(65 * 1000);
    await reetiquetar('3b. SEGUNDA PASADA');
  }

  if (once && !opts.dryRun) {
    await OneTimeTask.updateOne({ _id: TASK_KEY }, { $set: { status: 'DONE', finishedAt: new Date(), result: resumen } });
    console.log(`🔒  marca "${TASK_KEY}" = DONE.`);
  }
  } catch (e) {
    if (once && !opts.dryRun) await OneTimeTask.updateOne({ _id: TASK_KEY }, { $set: { status: 'FAILED', finishedAt: new Date(), error: e.message } }).catch(() => {});
    throw e;
  }
  await disconnect();
})().catch(async (e) => { console.error(e); await disconnect().catch(() => {}); process.exit(1); });
