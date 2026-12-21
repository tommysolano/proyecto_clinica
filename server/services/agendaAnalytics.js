const { agendaServiceFilter } = require('../utils/agendaServiceFilter');
const idOf = (value) => String(value?._id || value || '');
const cents = (value) => Math.max(0, Math.round((Number(value) || 0) * 100));

function programServiceFilters(programs, catalog) {
  return programs.map((p) => ({
    id: idOf(p),
    services: (p.servicios || []).map((s) => ({
      filter: agendaServiceFilter([s.serviceItem], catalog),
      generatesRevenue: s.generaIngresos !== false,
    })),
  }));
}

// Distribuir centavos enteros conserva el importe incluso en divisiones entre tres.
function distribute(total, weights) {
  const sum = weights.reduce((a, b) => a + b, 0);
  if (!weights.length) return [];
  const effective = sum ? weights : weights.map(() => 1);
  const denominator = sum || weights.length;
  const raw = effective.map((w) => total * w / denominator);
  const result = raw.map(Math.floor);
  const order = raw.map((value, i) => ({ i, remainder: value - result[i] }))
    .sort((a, b) => b.remainder - a.remainder || a.i - b.i);
  const remainder = total - result.reduce((a, b) => a + b, 0);
  for (let i = 0; i < remainder; i++) result[order[i].i]++;
  return result;
}

function appointmentContributions(c, filters, totalValue) {
  const entries = new Map();
  const add = (id, name, selector) => {
    const key = id ? `id:${idOf(id)}` : name ? `name:${name}` : '';
    if (!key) return;
    const old = entries.get(key);
    if (old) Object.assign(old.selector, selector);
    else entries.set(key, { id: idOf(id), name, selector });
  };
  add(c.serviceItem, c.serviceName, { serviceItem: c.serviceItem, serviceName: c.serviceName });
  for (const s of c.additionalServices || []) add(s.serviceItem, s.name, { additionalServices: [s] });
  for (const s of c.services || []) add(s.product, s.name, { services: [s] });
  if (!entries.size) entries.set('unassigned', { id: '', selector: {} });
  const services = [...entries.values()];
  const total = cents(totalValue);
  const products = Math.min(total, cents(c._atendido?.productos));
  const serviceTotal = total - products;
  const known = services.map((s) => {
    const value = c._atendido?.porServicio?.[s.id];
    return value == null ? null : cents(value);
  });
  let amounts = known.map((value) => value || 0);
  const assigned = amounts.reduce((a, b) => a + b, 0);
  if (assigned > serviceTotal) amounts = distribute(serviceTotal, amounts);
  else {
    const missing = known.map((value, i) => value === null ? i : -1).filter((i) => i >= 0);
    const recipients = missing.length ? missing : [0];
    const rest = distribute(serviceTotal - assigned, recipients.map(() => 1));
    recipients.forEach((index, i) => { amounts[index] += rest[i]; });
  }
  const buckets = new Map();
  services.forEach((s, index) => {
    const memberships = filters.flatMap((p) => {
      const matches = p.services.filter((rule) => rule.filter.matches(s.selector));
      return matches.length ? [{ id: p.id, generatesRevenue: matches.some((m) => m.generatesRevenue) }] : [];
    });
    if (!memberships.length) memberships.push({ id: null, generatesRevenue: true });
    // Un servicio compartido cuenta en cada programa; su ingreso se reparte.
    const shares = distribute(amounts[index], memberships.map(() => 1));
    // Un servicio gratuito no elimina los productos que sí se vendieron.
    // Se asignan al principal y se contabilizan una sola vez.
    const productShares = distribute(index === 0 ? products : 0, memberships.map(() => 1));
    memberships.forEach((m, i) => {
      if (!buckets.has(m.id)) buckets.set(m.id, { programaId: m.id, amount: 0, generaIngresos: false });
      const bucket = buckets.get(m.id);
      bucket.generaIngresos ||= m.generatesRevenue || productShares[i] > 0;
      if (m.generatesRevenue) bucket.amount += shares[i];
      bucket.amount += productShares[i];
    });
  });
  return [...buckets.values()].map(({ amount, ...bucket }) => ({
    ...bucket, valor: amount / 100, valorCita: totalValue === null ? null : amount / 100,
  }));
}

module.exports = { programServiceFilters, appointmentContributions };
