/**
 * ALCANCE CONTABLE: toda la empresa o el centro de costo de una sucursal.
 *
 * Central, Extensión y Laboratorio están ligadas a su centro de costo de Contífico
 * (server/middleware/accountingScope). Desde dic-2026 el selector «Contabilidad» de la
 * cabecera ofrece «Toda la empresa» (lo predeterminado) y el centro de CADA sucursal
 * ligada, sin tener que cambiar de sucursal. La elección se recuerda en este navegador y
 * viaja en cada petición como `X-Accounting-Scope` (ver api/axios.js):
 *   - 'company'      → toda la empresa;
 *   - 'clinic:<id>'  → el centro de costo de esa sucursal.
 */
const KEY = 'accountingScope';
export const COMPANY_SCOPE = 'company';
const listeners = new Set();

/** Valor elegido: 'company' (también si no hay nada guardado) o 'clinic:<id>'. */
export function getAccountingScope() {
  try {
    const value = localStorage.getItem(KEY);
    return value && value.startsWith('clinic:') ? value : COMPANY_SCOPE;
  } catch {
    return COMPANY_SCOPE;
  }
}

export function isCompanyScope() {
  return getAccountingScope() === COMPANY_SCOPE;
}

export function setAccountingScope(value) {
  const next = value && String(value).startsWith('clinic:') ? String(value) : COMPANY_SCOPE;
  try {
    localStorage.setItem(KEY, next);
  } catch {
    /* sin almacenamiento: la elección dura lo que la pestaña */
  }
  listeners.forEach((fn) => fn(next));
}

export function subscribeAccountingScope(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

// Pantallas que leen la contabilidad de la empresa. Caja, depósitos y tarjetas son de la
// sucursal (el cajero opera la suya) y no llevan selector.
const OWN_SUCURSAL = ['/accounting/cash', '/accounting/cash-deposits', '/accounting/cash-closing',
  '/accounting/credit-card-batches', '/accounting/card-settlements'];

export function isAccountingPath(pathname) {
  if (pathname === '/sales' || pathname === '/invoices' || pathname.startsWith('/ventas/')) return true;
  if (!pathname.startsWith('/accounting/')) return false;
  return !OWN_SUCURSAL.includes(pathname);
}
