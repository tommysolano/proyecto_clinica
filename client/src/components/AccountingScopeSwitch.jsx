import { useEffect, useState } from 'react';
import api from '../api/axios';
import { COMPANY_SCOPE, getAccountingScope, setAccountingScope } from '../utils/accountingScope';

/**
 * Selector de la cabecera en las pantallas contables (dic-2026): «Toda la empresa», lo
 * predeterminado, y el centro de costo de CADA sucursal ligada de la empresa (CC CENTRAL,
 * CC EXTENSIÓN, CC LABORATORIO…), sin tener que cambiar de sucursal. Solo aparece si la
 * sucursal activa está ligada a un centro.
 */
export default function AccountingScopeSwitch({ clinicId }) {
  // La respuesta guarda de qué sucursal es: al cambiar de sucursal no se muestra la anterior.
  const [loaded, setLoaded] = useState({ clinicId: null, scope: null });

  useEffect(() => {
    let alive = true;
    api.get('/cost-centers/scope')
      .then((r) => { if (alive) setLoaded({ clinicId, scope: r.data }); })
      .catch(() => { if (alive) setLoaded({ clinicId, scope: null }); });
    return () => { alive = false; };
  }, [clinicId]);

  const scope = loaded.clinicId === clinicId ? loaded.scope : null;
  if (!scope?.linked) return null;
  const options = scope.options || [];
  const stored = getAccountingScope();
  // Un centro que ya no se ofrece (otra empresa, sucursal desligada) se ve como la empresa,
  // igual que lo resuelve el servidor.
  const value = options.some((o) => o.value === stored) ? stored : COMPANY_SCOPE;
  const company = value === COMPANY_SCOPE;
  return (
    <label
      className="flex items-center gap-2 text-xs text-slate-500 min-w-0"
      title="Datos de toda la empresa o del centro de costo de una sucursal"
    >
      <span className="hidden lg:inline">Contabilidad</span>
      <select
        value={value}
        onChange={(e) => setAccountingScope(e.target.value)}
        className={`max-w-[9.5rem] sm:max-w-none px-2.5 sm:px-3 py-2 rounded-xl border text-xs font-medium cursor-pointer ${
          company ? 'bg-slate-50 border-slate-200 text-slate-700' : 'bg-emerald-50 border-emerald-100 text-emerald-700'
        }`}
      >
        <option value={COMPANY_SCOPE}>Toda la empresa</option>
        {options.map((o) => (
          <option key={o.value} value={o.value}>{o.costCenter?.name || o.clinicName}</option>
        ))}
      </select>
    </label>
  );
}
