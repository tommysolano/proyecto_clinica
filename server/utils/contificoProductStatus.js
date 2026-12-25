'use strict';

// Contífico I = inhabilitado; active:false se reserva para eliminar en nuestro catálogo.
function contificoProductStatus(row = {}) {
  return { active: true, disabled: String(row.estado || 'A').trim().toUpperCase() !== 'A' };
}

module.exports = { contificoProductStatus };
