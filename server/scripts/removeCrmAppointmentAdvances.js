/**
 * Retira únicamente anticipos AC de citas CRM que siguen disponibles y sin
 * movimientos posteriores. Conserva pagos aplicados, ventas y cobros manuales.
 * Respalda los documentos en crm_advance_cleanup_backup, dentro de la misma
 * transacción que elimina cobros/saldo/asientos y corrige cierres afectados.
 *
 * node scripts/removeCrmAppointmentAdvances.js                   (solo revisar)
 * node scripts/removeCrmAppointmentAdvances.js --commit          (aplicar)
 * Opcional: --expect-count=8 --expect-total=101.25
 */
process.env.TZ = 'America/Guayaquil';
const { connect, disconnect } = require('./_common');
const { removeCrmAdvances } = require('../services/removeCrmAppointmentAdvances');
const numberArg = name => {
  const arg = process.argv.find(a => a.startsWith(`--${name}=`));
  if (!arg) return undefined;
  const value = Number(arg.slice(arg.indexOf('=') + 1));
  if (!Number.isFinite(value) || value < 0) throw new Error(`Valor inválido: ${name}`);
  return value;
};
async function main() {
  await connect();
  console.log(JSON.stringify(await removeCrmAdvances({ commit: process.argv.includes('--commit'),
    expectedCount: numberArg('expect-count'), expectedAmount: numberArg('expect-total') })));
}
main().catch(e => { console.error(e.message); process.exitCode = 1; }).finally(disconnect);
