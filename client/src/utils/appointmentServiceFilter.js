const idOf = (value) => String(value?._id || value || '');

export function matchesAppointmentServices(appointment, serviceIds, catalog = []) {
  const ids = new Set(serviceIds.map(idOf));
  const names = new Set(catalog.filter((service) => ids.has(idOf(service))).map((service) => service.name));
  return ids.has(idOf(appointment.serviceItem)) || names.has(appointment.serviceName)
    || (appointment.additionalServices || []).some((service) => ids.has(idOf(service.serviceItem)))
    || (appointment.services || []).some((service) => ids.has(idOf(service.product)));
}
