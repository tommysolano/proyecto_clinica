'use strict';

/**
 * Datos de la empresa para el encabezado de los documentos (estado de cuenta, rol de
 * pagos): la sucursal pone logo, dirección y contacto; la configuración SRI de la EMPRESA
 * pone razón social, nombre comercial y RUC (ver services/puntoEmision.configDeEmpresa).
 */
async function datosEmpresa(clinicId) {
  const Clinic = require('../models/Clinic');
  const { configDeEmpresa } = require('./puntoEmision');
  const [clinic, cfg] = await Promise.all([Clinic.findById(clinicId).lean(), configDeEmpresa(clinicId)]);
  return {
    clinic,
    nombre: cfg?.nombreComercial || clinic?.name || '',
    razonSocial: cfg?.razonSocial || clinic?.razonSocial || clinic?.name || '',
    ruc: cfg?.ruc || clinic?.ruc || '',
    direccion: clinic?.address || cfg?.direccionEstablecimiento || cfg?.direccionMatriz || '',
    telefono: clinic?.phone || '',
    email: clinic?.email || '',
  };
}

module.exports = { datosEmpresa };
