import test from 'node:test';
import assert from 'node:assert/strict';
import { matchesAppointmentServices } from '../src/utils/appointmentServiceFilter.js';

test('la exclusión múltiple funciona con identificadores poblados, servicios adicionales y datos históricos', () => {
  const catalog = [{ _id: 'a', name: 'Servicio A' }, { _id: 'b', name: 'Servicio B' }];
  const selected = ['a', 'b'];
  for (const appointment of [
    { serviceItem: { _id: 'a' } },
    { serviceItem: 'otro', additionalServices: [{ serviceItem: { _id: 'b' } }] },
    { serviceName: 'Servicio A' },
    { services: [{ product: { _id: 'b' } }] },
  ]) assert.equal(matchesAppointmentServices(appointment, selected, catalog), true);
  assert.equal(matchesAppointmentServices({ serviceItem: 'otro' }, selected, catalog), false);
  assert.equal(matchesAppointmentServices({}, selected, catalog), false);
  assert.equal(matchesAppointmentServices({ serviceItem: 'a' }, [], catalog), false);
});

test('una cita que contiene un servicio permitido y otro excluido permanece oculta', () => {
  const appointment = { serviceItem: 'incluido', additionalServices: [{ serviceItem: 'excluido' }] };
  const included = matchesAppointmentServices(appointment, ['incluido']);
  const excluded = matchesAppointmentServices(appointment, ['excluido']);
  assert.equal(included && !excluded, false);
});
