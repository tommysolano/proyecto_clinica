import { useEffect, useRef, useState } from 'react';
import toast from 'react-hot-toast';
import { HiOutlineChevronLeft, HiOutlineChevronRight } from 'react-icons/hi2';
import Modal from '../Modal';

const PASO = 0.1;

function fmtSeg(s) {
  const total = Math.max(0, s || 0);
  const m = Math.floor(total / 60);
  const r = (total - m * 60).toFixed(1).padStart(4, '0');
  return `${m}:${r}`;
}

/**
 * Elegir un FOTOGRAMA del video como portada (reel de Instagram, miniatura de
 * YouTube). Se mueve el deslizador, se ve el cuadro y se captura en un canvas:
 * sale un JPG que el editor sube como cualquier portada. Por eso sirve igual
 * para todas las redes (Instagram recibe `cover_url`, YouTube la miniatura).
 *
 * El video se pide con `crossOrigin="anonymous"`: sin eso el canvas queda
 * «contaminado» y el navegador no deja sacar la imagen.
 */
export default function CoverFramePicker({ isOpen, video, onClose, onPicked }) {
  const ref = useRef(null);
  const [dur, setDur] = useState(0);
  const [t, setT] = useState(0);
  const [listo, setListo] = useState(false);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!isOpen) return;
    setDur(video?.duration || 0);
    setT(0);
    setListo(false);
    setError('');
    setBusy(false);
  }, [isOpen, video?.url, video?.duration]);

  const seek = (v) => {
    const max = Math.max(0, (dur || 0) - 0.05);
    const nt = Math.min(max, Math.max(0, Number(v) || 0));
    setT(nt);
    if (ref.current) ref.current.currentTime = nt;
  };

  const capturar = async () => {
    const v = ref.current;
    if (!v || !v.videoWidth) return;
    setBusy(true);
    try {
      const canvas = document.createElement('canvas');
      canvas.width = v.videoWidth;
      canvas.height = v.videoHeight;
      canvas.getContext('2d').drawImage(v, 0, 0, canvas.width, canvas.height);
      const blob = await new Promise((resolve, reject) => {
        try {
          canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('vacío'))), 'image/jpeg', 0.9);
        } catch (e) {
          reject(e);
        }
      });
      const file = new File([blob], `portada-${t.toFixed(1)}s.jpg`, { type: 'image/jpeg' });
      await onPicked(file);
    } catch {
      toast.error('El navegador no dejó sacar el fotograma. Sube la portada como imagen.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal isOpen={isOpen} onClose={onClose} title="Elegir fotograma de portada" size="lg">
      {video && (
        <div className="space-y-3">
          <div className="bg-black rounded-xl overflow-hidden flex items-center justify-center">
            <video
              key={video.url}
              ref={ref}
              src={video.url}
              crossOrigin="anonymous"
              muted
              playsInline
              preload="auto"
              className="max-h-[55vh] w-full object-contain"
              onLoadedMetadata={(e) => {
                setDur(e.currentTarget.duration || video.duration || 0);
                e.currentTarget.currentTime = 0.1;
              }}
              onLoadedData={() => setListo(true)}
              onError={() => setError('No se pudo cargar el video para elegir el fotograma. Sube la portada como imagen.')}
            />
          </div>
          {error ? (
            <p className="text-xs text-rose-600">{error}</p>
          ) : (
            <>
              <div className="flex items-center gap-2">
                <button type="button" onClick={() => seek(t - PASO)} className="btn-ghost !p-1.5" aria-label="Fotograma anterior"><HiOutlineChevronLeft className="w-4 h-4" /></button>
                <input
                  type="range"
                  min={0}
                  max={Math.max(0.1, dur)}
                  step={PASO}
                  value={t}
                  onChange={(e) => seek(e.target.value)}
                  className="flex-1 accent-emerald-600"
                  aria-label="Momento del video"
                />
                <button type="button" onClick={() => seek(t + PASO)} className="btn-ghost !p-1.5" aria-label="Fotograma siguiente"><HiOutlineChevronRight className="w-4 h-4" /></button>
                <span className="text-xs tabular-nums text-slate-500 w-20 text-right">{fmtSeg(t)} / {fmtSeg(dur)}</span>
              </div>
              <p className="text-[11px] text-slate-400">Mueve el deslizador hasta el cuadro que quieras de portada. Las flechas avanzan de a 0,1 s.</p>
            </>
          )}
          <div className="flex justify-end gap-2 pt-1">
            <button type="button" onClick={onClose} className="btn-secondary">Cancelar</button>
            <button type="button" onClick={capturar} disabled={!listo || busy || Boolean(error)} className="btn-primary">
              {busy ? 'Guardando…' : 'Usar este fotograma'}
            </button>
          </div>
        </div>
      )}
    </Modal>
  );
}
