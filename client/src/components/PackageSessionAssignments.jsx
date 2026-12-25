import ServiceAppointmentPicker from './ServiceAppointmentPicker';

export default function PackageSessionAssignments({ item, product, products, disabled, onChange }) {
  const assignments = item.sessionAssignments || [];
  const set = (rows) => onChange({ sessionAssignments: rows });
  return <div className="mt-2 rounded-lg border border-indigo-200 p-2 space-y-2 text-xs">
    <p className="font-semibold text-indigo-800">Distribuir sesiones entre pacientes</p>
    <p>Cada sesión incluye el servicio completo. Las sesiones sin otra asignación quedan para el paciente principal.</p>
    {assignments.map((a, index) => <div key={index}>
      <ServiceAppointmentPicker disabled={disabled} item={{ ...a, product: a.product }} onChange={(patch) => {
        if (!patch.appointment) return set(assignments.filter((_, i) => i !== index));
        set(assignments.map((row, i) => i === index ? { product: row.product, quantity: 1, ...patch } : row));
      }} />
    </div>)}
    {(product.packageSessions || []).map((child) => {
      const id = String(child.product?._id || child.product);
      const total = Number(child.quantity) * Number(item.quantity);
      const assigned = assignments.filter((a) => String(a.product) === id).reduce((sum, a) => sum + Number(a.quantity), 0);
      const name = products.find((p) => String(p._id) === id)?.name || 'servicio';
      return <div key={id}>
        <p>{total} sesión(es) de {name} · {assigned} asignada(s) a otras citas</p>
        {assigned < total && <ServiceAppointmentPicker disabled={disabled} item={{ product: id }} onChange={(patch) => {
          if (patch.appointment) set([...assignments, { product: id, quantity: 1, ...patch }]);
        }} />}
      </div>;
    })}
  </div>;
}
