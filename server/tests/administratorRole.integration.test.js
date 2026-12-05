const test = require('node:test');
const assert = require('node:assert/strict');
const H = require('./_integrationHelpers');
const User = require('../models/User');
const Clinic = require('../models/Clinic');
const { auth, requireRole } = require('../middleware/auth');
const { can } = require('../utils/permissions');
const { restrictedAdministratorApi } = require('../middleware/restrictedAdministrator');
const { invalidateCompanyCache } = require('../utils/companies');
const { pathToFileURL } = require('node:url');
const path = require('node:path');
test.before(async () => H.startDb());
test.after(async () => { await H.stopDb(); invalidateCompanyCache(); });
test.beforeEach(async () => { await H.resetDb(); invalidateCompanyCache(); });

const blocked = [
  ['/api/products', 'POST'], ['/api/products/123', 'PUT'], ['/api/products/123/disabled', 'PATCH'],
  ['/api/products/123', 'DELETE'], ['/api/inventory', 'POST'],
  ['/api/inventory-advanced/warehouses', 'POST'], ['/api/inventory-advanced/counts/123', 'PUT'],
  ['/api/inventory-advanced/counts/123/sheet', 'POST'], ['/api/inventory-advanced/counts/123/confirm', 'POST'],
  ['/api/inventory-advanced/categories', 'POST'], ['/api/inventory-advanced/import/products-excel', 'POST'],
  ['/api/inventory-advanced/transfer', 'POST'], ['/api/transfer-requests/123/approve', 'POST'],
  ['/api/transfer-requests/123/dispatch', 'PUT'], ['/api/data-import/categorias', 'POST'],
  ['/api/data-import/activos', 'POST'], ['/api/invoices/123/anular', 'POST'], ['/api/sales/123/cancel', 'PUT'],
  ['/api/purchase-invoices/123/void', 'POST'], ['/api/purchase-invoices/wipe', 'POST'],
  ['/api/accounting-reports/income-statement.xlsx', 'GET'], ['/api/accounting-reports/general', 'GET'],
  ['/api/sales-reports', 'GET'], ['/api/sri-annexes/rdep', 'GET'], ['/api/tax-declarations', 'GET'],
  ['/api/journal-entries/ledger.xlsx', 'GET'], ['/api/journal-entries/trial-balance', 'GET'],
  ['/api/accounting-health', 'GET'], ['/api/cash-flow/projection.xlsx', 'GET'],
];

test('el nuevo rol se asigna sin cambiar los administradores actuales y hereda permisos operativos', async () => {
  const { clinicId, userId } = await H.seedClinic();
  const response = await H.runController(require('../controllers/userController').createUser, H.mockReq(clinicId, userId,
    { name: 'Administrador', email: 'new@example.com', password: 'clave123', role: 'administrador' }));
  assert.equal(response.statusCode, 201, JSON.stringify(response.payload));
  const user = await User.findById(response.payload._id);
  assert.equal(user.getRoleForClinic(clinicId), 'administrador');
  let allowed = false;
  requireRole('admin')({ role: 'administrador', user }, {}, () => { allowed = true; });
  assert.equal(allowed, true);
  for (const cap of ['patients.contactData', 'inventory.view', 'inventory.costs', 'sales.report', 'warehouse.view']) assert.equal(can('administrador', cap), true, cap);
  for (const cap of ['inventory.modify', 'warehouse.manage', 'count.start', 'count.edit', 'count.confirm', 'invoices.cancel', 'accounting.reports']) {
    assert.equal(can('administrador', cap), false, cap);
    assert.equal(can('admin', cap), true, `director: ${cap}`);
    assert.equal(can('administrador', cap, { isSuperAdmin: true }), true, `super: ${cap}`);
  }
});

test('la sesión bloquea escrituras, anulaciones y reportes por URL directa, conservando al director y superadministrador', async () => {
  const express = require('express');
  const jwt = require('jsonwebtoken');
  const { clinicId } = await H.seedClinic();
  await Clinic.create({ _id: clinicId, name: 'Central' });
  const create = (role, extra = {}) => User.create({ name: role, email: `${role}${extra.isSuperAdmin || ''}@example.com`, password: 'clave123', clinics: [{ clinic: clinicId, role }], ...extra });
  const admin = await create('administrador');
  const director = await create('admin');
  const owner = await create('administrador', { isSuperAdmin: true });
  const previous = process.env.JWT_SECRET;
  process.env.JWT_SECRET = 'test-roles-administracion';
  const app = express();
  app.use(express.json(), auth, requireRole('admin'));
  app.use((req, res) => res.json({ role: req.role }));
  const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  const call = (user, url, method = 'GET', body) => fetch(`http://127.0.0.1:${server.address().port}${url}`, {
    method, headers: { Authorization: `Bearer ${jwt.sign({ id: user._id, clinicId: String(clinicId) }, process.env.JWT_SECRET)}`, 'Content-Type': 'application/json' },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  try {
    for (const [url, method] of blocked) {
      assert.equal((await call(admin, url, method)).status, 403, `${method} ${url}`);
      assert.equal((await call(director, url, method)).status, 200, `director ${url}`);
    }
    assert.equal((await call(owner, '/api/products', 'POST')).status, 200);
    for (const [url, method] of [['/api/products', 'GET'], ['/api/inventory-advanced/warehouses', 'GET'], ['/api/appointments', 'POST'], ['/api/sales', 'POST'], ['/api/patients', 'POST'], ['/api/invoices/from-sale/123', 'POST']]) {
      assert.equal((await call(admin, url, method)).status, 200, `operativo ${url}`);
    }
    assert.equal((await call(admin, '/api/users', 'POST', { role: 'admin' })).status, 403);
    assert.equal((await call(admin, '/api/users', 'POST', { role: 'contabilidad' })).status, 403);
    assert.equal((await call(admin, '/api/users', 'POST', { role: 'administrador' })).status, 200);
    assert.equal((await call(admin, `/api/users/${director._id}`, 'PUT', { password: 'otraClave' })).status, 403);
    const encodedId = `%${String(director._id).charCodeAt(0).toString(16)}${String(director._id).slice(1)}`;
    assert.equal((await call(admin, `/api/users/${encodedId}`, 'PUT', { password: 'otraClave' })).status, 403);
    assert.equal((await call(admin, `/api/users/${admin._id}/assignments`, 'PUT', { assignments: [{ clinic: clinicId, role: 'admin' }] })).status, 403);
    assert.equal((await call(admin, '/api/purchase-invoices', 'POST', { items: [{ lineType: 'INVENTARIO' }] })).status, 403);
    assert.equal((await call(admin, '/api/purchase-invoices', 'POST', { items: [{ product: String(director._id) }] })).status, 403, 'tipo heredado inferido por producto');
    assert.equal((await call(admin, '/api/purchase-invoices', 'POST', { items: [{ fixedAsset: { name: 'Equipo' } }] })).status, 403);
    assert.equal((await call(admin, '/api/purchase-invoices', 'POST', { items: [{ lineType: 'GASTO' }] })).status, 200);
    assert.equal((await call(admin, '/api/subledger')).status, 200, 'selector operativo de pagos');
  } finally {
    await new Promise((resolve) => server.close(resolve));
    if (previous === undefined) delete process.env.JWT_SECRET; else process.env.JWT_SECRET = previous;
  }
});

test('los nombres y restricciones del cliente coinciden con el servidor', async () => {
  const roles = await import(pathToFileURL(path.resolve(__dirname, '../../client/src/utils/roles.js')).href);
  assert.equal(roles.ROLE_LABELS.admin, 'Director general');
  assert.equal(roles.ROLE_LABELS.administrador, 'Administrador');
  assert.equal(roles.roleSatisfies('administrador', ['admin']), true);
  for (const page of ['/accounting/financial-reports', '/accounting/management-reports', '/accounting/sales-reports', '/accounting/ledger', '/accounting/sri-reports']) {
    assert.equal(roles.isRestrictedAdministratorPage('administrador', page), true);
    assert.equal(roles.isRestrictedAdministratorPage('admin', page), false);
  }
  assert.equal(roles.isRestrictedAdministratorPage('administrador', '/inventory'), false);
  assert.equal(roles.canAssignRole('admin', 'administrador', {}), false);
  assert.equal(roles.canAssignRole('enfermero', 'administrador', {}), true);
  assert.equal(roles.canManageStaff({ clinics: [{ role: 'contabilidad' }] }, 'administrador', {}), false);
  for (const [url, method] of blocked) assert.equal(restrictedAdministratorApi(url, method), true, url);
});
