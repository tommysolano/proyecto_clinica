import toast from 'react-hot-toast';
import api from '../api/axios';

export default function PrepaidReceipt({ reference, onOpen }) {
  const open = async () => {
    if (onOpen) return onOpen(reference.invoice._id);
    try {
      const { data } = await api.get(`/invoices/${reference.invoice._id}/pdf`, { responseType: 'blob' });
      const url = URL.createObjectURL(data);
      window.open(url, '_blank', 'noopener,noreferrer');
      setTimeout(() => URL.revokeObjectURL(url), 60000);
    } catch { toast.error('No se pudo abrir la factura de origen'); }
  };
  return <div className="rounded-lg border border-indigo-100 bg-indigo-50 p-2 text-xs space-y-1">
    {reference.productName && <p className="font-medium">{reference.productName}{reference.sessions ? ` · ${reference.sessions} sesión(es) ${reference.available ? 'disponible(s), sin reservar' : reference.reserved ? 'reservada(s)' : 'utilizada(s)'}` : ''}</p>}
    <p>Comprobante de origen: {reference.invoice?.number || reference.saleNumber || 'Venta sin factura'}</p>
    <p>A nombre de {reference.clientName || 'Consumidor final'} · {reference.paymentStatus}</p>
    {reference.cedidoPor && <p>Cedida por {reference.cedidoPor.nombre}{reference.cedidoPor.motivo ? ` · ${reference.cedidoPor.motivo}` : ''}</p>}
    {reference.balance > 0.01 && <p className="text-amber-800">Saldo de la factura: ${Number(reference.balance).toFixed(2)}</p>}
    {reference.invoice && <button type="button" className="text-indigo-700 underline" onClick={open}>Ver factura de origen</button>}
  </div>;
}
