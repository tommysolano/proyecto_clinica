const idOf = (value) => String(value?._id || value || '');

// El filtro Mongo de la agenda y el lector de Analíticas se construyen de
// los mismos identificadores y nombres actuales del catálogo.
function agendaServiceFilter(serviceIds, catalog) {
  const ids = new Set(serviceIds.map(idOf).filter(Boolean));
  const names = new Set(catalog.filter((s) => ids.has(idOf(s))).map((s) => s.name));
  return {
    query: { $or: [
      { serviceItem: { $in: [...ids] } },
      { 'additionalServices.serviceItem': { $in: [...ids] } },
      { serviceName: { $in: [...names] } },
      { 'services.product': { $in: [...ids] } },
    ] },
    matches: (c) => ids.has(idOf(c.serviceItem)) || names.has(c.serviceName)
      || (c.additionalServices || []).some((s) => ids.has(idOf(s.serviceItem)))
      || (c.services || []).some((s) => ids.has(idOf(s.product))),
  };
}

module.exports = { agendaServiceFilter };
