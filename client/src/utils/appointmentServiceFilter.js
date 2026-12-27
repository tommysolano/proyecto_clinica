const idOf = (value) => String(value?._id || value || '');

export function matchesAppointmentServices(appointment, serviceIds, catalog = []) {
  const ids = new Set(serviceIds.map(idOf));
  const names = new Set(catalog.filter((service) => ids.has(idOf(service))).map((service) => service.name));
  // Cada empresa tiene su copia del servicio con otro id: con el catálogo de todas
  // cargado (agenda de call center y marketing), el mismo nombre es el mismo servicio.
  catalog.forEach((service) => { if (names.has(service.name)) ids.add(idOf(service)); });
  return ids.has(idOf(appointment.serviceItem)) || names.has(appointment.serviceName)
    || (appointment.additionalServices || []).some((service) => ids.has(idOf(service.serviceItem)))
    || (appointment.services || []).some((service) => ids.has(idOf(service.product)));
}
