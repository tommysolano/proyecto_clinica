import { useEffect, useState } from 'react';
import api from '../api/axios';
import { useAuth } from '../context/AuthContext';

export default function ApplicationWarehouseNotice() {
  const { activeClinic } = useAuth();
  const [state, setState] = useState({ loading: true });
  useEffect(() => {
    let alive = true;
    api.get('/appointments/application-warehouse').then(({ data }) => {
      if (alive) setState({ warehouse: data.warehouse });
    }).catch(() => { if (alive) setState({ error: true }); });
    return () => { alive = false; };
  }, [activeClinic?._id]);
  return <p role="status" className="text-xs rounded-lg border border-sky-200 bg-sky-50 px-3 py-2 text-sky-900">
    {state.loading ? 'Consultando la bodega de tu caja…' : state.warehouse
      ? <>Las ampollas, moléculas y materiales utilizados se descontarán de la bodega <strong>{state.warehouse.name}</strong>, asignada a tu caja, cuando enfermería confirme la aplicación. Esta bodega se guardará en la atención, aunque el paciente haya comprado en otra sucursal.</>
      : state.error ? 'No se pudo consultar la bodega de tu caja. Vuelve a abrir la asignación antes de confirmar una aplicación.'
        : 'Tu caja no tiene una bodega activa asignada. Para descontar los materiales al aplicar, configura el punto de emisión y vuelve a asignar esta atención.'}
  </p>;
}
