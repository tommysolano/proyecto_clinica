import NumericInput from './NumericInput';

/**
 * NOTAS DE CRÉDITO A FAVOR DEL PACIENTE al cobrar (dic-2026). Van aparte del saldo a favor
 * (lo que pagó de más): el aviso sale solo y quien cobra decide si usa cada nota y cuánto.
 *
 * `notas`: [{ _id, numero, factura, disponible, autorizada, maximo, valido }].
 * `usar`: { [notaId]: monto escrito }.
 */
export default function NotasCreditoAFavor({ notas, usar, onUsar }) {
  if (!notas.length) return null;
  return (
    <section aria-label="Notas de crédito a favor" className="rounded-xl border border-violet-200 bg-violet-50 px-3 py-3 text-xs text-violet-950 space-y-3">
      <p className="font-semibold">
        {notas.length === 1 ? 'El paciente tiene una nota de crédito a favor.' : `El paciente tiene ${notas.length} notas de crédito a favor.`}
      </p>
      {notas.map((n) => {
        const valor = usar[n._id] ?? '';
        const nombre = n.numero ? `N.º ${n.numero}` : 'sin número';
        return (
          <div key={n._id} className="space-y-1.5">
            <p>
              Nota de crédito <span className="font-mono">{nombre}</span>
              {n.factura && <> de la factura <span className="font-mono">{n.factura}</span></>}: <b>${n.disponible.toFixed(2)}</b> disponibles.
              {!n.autorizada && <span className="block text-amber-800">El SRI todavía no la autoriza.</span>}
            </p>
            <div className="flex flex-wrap items-end gap-2">
              <label className="block font-semibold">
                <span className="block">Usar en este cobro</span>
                <NumericInput
                  value={valor} onChange={(e) => onUsar(n._id, e.target.value)} placeholder="0.00"
                  aria-label={`Monto a usar de la nota de crédito ${nombre}`} aria-invalid={!n.valido}
                  className="input mt-1 max-w-36"
                />
              </label>
              <button type="button" disabled={n.maximo <= 0} onClick={() => onUsar(n._id, n.maximo.toFixed(2))}
                className="rounded-lg border border-violet-300 bg-white px-3 py-2 font-semibold text-violet-900 hover:bg-violet-100 disabled:opacity-50">
                Usar nota (${n.maximo.toFixed(2)})
              </button>
              {valor !== '' && (
                <button type="button" onClick={() => onUsar(n._id, '')}
                  className="rounded-lg border border-violet-300 bg-white px-3 py-2 font-semibold text-violet-900 hover:bg-violet-100">
                  No usar
                </button>
              )}
            </div>
            {!n.valido
              ? <p role="alert" className="font-semibold text-red-700">Ingresa un monto entre $0.00 y ${n.maximo.toFixed(2)}.</p>
              : Number(valor) > 0 && <p>Le quedarán ${(n.disponible - Number(valor)).toFixed(2)} en esta nota.</p>}
          </div>
        );
      })}
    </section>
  );
}
