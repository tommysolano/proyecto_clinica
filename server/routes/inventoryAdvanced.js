const router = require('express').Router();
const { auth, requireClinic, requireRole } = require('../middleware/auth');
const { requireCap } = require('../utils/permissions');
const c = require('../controllers/inventoryAdvancedController');

router.use(auth, requireClinic);
router.use(require('../middleware/accountingScope')({ skip: ['/warehouses'] }));

// Quién puede ASOMARSE al inventario (cantidades). Los COSTOS se filtran dentro, en el
// controlador: sin `inventory.costs` los importes no salen del servidor.
const verInventario = requireRole('admin', 'contabilidad', 'cajero', 'enfermeria');

// Bodegas
router.get('/warehouses', verInventario, requireCap('warehouse.view'), c.listWarehouses);
router.get('/warehouses/:id/products', requireRole('admin', 'contabilidad'), requireCap('warehouse.manage'), c.warehouseProducts);
router.post('/warehouses', requireRole('admin', 'contabilidad'), requireCap('warehouse.manage'), c.createWarehouse);
router.put('/warehouses/:id', requireRole('admin', 'contabilidad'), requireCap('warehouse.manage'), c.updateWarehouse);
// Inactivar / reactivar (nov-2026): no se inactiva con stock, si es la principal o si la usan puntos.
router.post('/warehouses/:id/active', requireRole('admin', 'contabilidad'), requireCap('warehouse.manage'), c.setWarehouseActive);
router.delete('/warehouses/:id', requireRole('admin'), c.deleteWarehouse);

// Categorías
router.get('/categories', verInventario, c.listCategories);
router.get('/categories/:id/items.xlsx', verInventario, requireCap('inventory.export'), c.exportCategoryItems);
router.get('/categories/product-counts', verInventario, c.categoryProductCounts);
// Inhabilitar / habilitar todos los productos de una categoría (y sus subcategorías).
router.post('/categories/:id/products-disabled', requireRole('admin', 'contabilidad'), c.setCategoryProductsDisabled);
router.post('/categories', requireRole('admin', 'contabilidad'), c.createCategory);
router.put('/categories/:id', requireRole('admin', 'contabilidad'), c.updateCategory);
router.delete('/categories/:id', requireRole('admin'), c.deleteCategory);

// Kardex: las CANTIDADES las ve quien trabaja con el inventario; los COSTOS solo quien puede.
router.get('/kardex', verInventario, requireCap('inventory.view'), c.getKardex);
router.get('/kardex.xlsx', verInventario, requireCap('inventory.export'), c.kardexExcel);
router.get('/warehouse-stock', verInventario, requireCap('inventory.view'), c.warehouseStock);
// Lo último contado en toma física por producto y bodega (se ve junto al stock del sistema).
router.get('/physical-stock', verInventario, requireCap('inventory.view'), c.physicalStock);
// Movimiento por fechas: sistema vs. toma física por corte, y rotación (nov-2026).
router.get('/stock-history', verInventario, requireCap('inventory.view'), c.stockHistory);
router.get('/transfers', verInventario, requireCap('inventory.view'), c.listTransfers);
router.post('/transfer', requireRole('admin', 'contabilidad'), c.transferStock);

// Toma física: contar la puede hacer quien está en la bodega; CONFIRMAR (que genera el asiento
// de ajuste) es una decisión contable.
router.get('/counts', verInventario, requireCap('inventory.view'), c.listCounts);
router.get('/counts/:id', verInventario, requireCap('inventory.view'), c.getCount);
router.post('/counts', verInventario, requireCap('count.start'), c.startCount);
router.put('/counts/:id', verInventario, requireCap('count.edit'), c.updateCount);
// Toma por Excel: se descarga lo que dice el sistema y se sube lo contado.
router.post('/counts/:id/refresh', verInventario, requireCap('inventory.view'), c.refreshCount);
router.get('/counts/:id/sheet.xlsx',verInventario, requireCap('inventory.view'), c.downloadCountSheet);
// Resultado de la toma: sistema, contado, faltantes y sobrantes (los costos, solo si el rol los ve).
router.get('/counts/:id/report.xlsx', verInventario, requireCap('inventory.view'), c.countReport);
router.post('/counts/:id/sheet', verInventario, requireCap('count.edit'), c.uploadMiddleware, c.uploadCountSheet);
router.post('/counts/:id/confirm', verInventario, requireCap('count.confirm'), c.confirmCount);
// Eliminar un BORRADOR (no movió nada todavía). Quien puede confirmar tomas, puede descartarlas.
router.delete('/counts/:id', verInventario, requireCap('count.confirm'), c.deleteCount);

// Activos fijos
router.get('/assets', requireRole('admin', 'contabilidad'), c.listAssets);
router.get('/assets/depreciation-preview', requireRole('admin', 'contabilidad'), c.previewDepreciation);
router.get('/assets/:id', requireRole('admin', 'contabilidad'), c.getAsset);
router.post('/assets', requireRole('admin', 'contabilidad'), c.createAsset);
router.put('/assets/:id', requireRole('admin', 'contabilidad'), c.updateAsset);
router.post('/assets/:id/dispose', requireRole('admin', 'contabilidad'), c.disposeAsset);
router.delete('/assets/:id', requireRole('admin'), c.deleteAsset);
router.post('/assets/run-depreciation', requireRole('admin', 'contabilidad'), c.runDepreciation);

// Importación
router.post('/import/products', requireRole('admin', 'contabilidad'), c.importProducts);
router.post('/import/assets', requireRole('admin', 'contabilidad'), c.importAssets);
// Carga masiva por plantilla Excel
router.get('/template/products', requireRole('admin', 'contabilidad'), c.downloadProductTemplate);
router.post('/import/products-excel', requireRole('admin', 'contabilidad'), c.uploadMiddleware, c.importProductsExcel);

module.exports = router;
