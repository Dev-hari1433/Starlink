import { useEffect, useRef, useState } from 'react';
import { Scanner, type IDetectedBarcode, type IScannerError } from '@yudiel/react-qr-scanner';
import { AnimatePresence, motion } from 'motion/react';
import { CameraOff, Keyboard, RefreshCw, X } from 'lucide-react';
import { parsePairingInput, type ParsedPairing } from '../lib/pairing.js';

interface QrScannerModalProps {
  open: boolean;
  onClose: () => void;
  onDetected: (pairing: ParsedPairing) => void;
  onEnterCodeInstead?: () => void;
}

function getDefaultFacingMode(): 'environment' | 'user' {
  if (typeof navigator === 'undefined') return 'environment';
  const ua = navigator.userAgent || '';
  const isMobile = /Android|iPhone|iPad|iPod|Mobile/i.test(ua);
  return isMobile ? 'environment' : 'user';
}

export function QrScannerModal({
  open,
  onClose,
  onDetected,
  onEnterCodeInstead,
}: QrScannerModalProps) {
  const [facingMode, setFacingMode] = useState<'environment' | 'user'>(getDefaultFacingMode);
  const [triedFallback, setTriedFallback] = useState(false);
  const [scanError, setScanError] = useState<string | null>(null);
  const [invalidCodeNotice, setInvalidCodeNotice] = useState(false);
  const detectedRef = useRef(false);

  useEffect(() => {
    if (open) {
      detectedRef.current = false;
      setTriedFallback(false);
      setScanError(null);
      setInvalidCodeNotice(false);
      setFacingMode(getDefaultFacingMode());
    }
  }, [open]);

  const handleScan = (codes: IDetectedBarcode[]) => {
    if (detectedRef.current) return;
    for (const code of codes) {
      const parsed = parsePairingInput(code.rawValue);
      if (parsed) {
        detectedRef.current = true;
        setInvalidCodeNotice(false);
        onDetected(parsed);
        return;
      }
    }
    if (codes.length > 0) {
      setInvalidCodeNotice(true);
    }
  };

  const handleError = (error: IScannerError) => {
    // Automatically fall back to the other camera once (e.g., laptops without a rear camera).
    if (!triedFallback && (error.kind === 'no-camera' || error.kind === 'unknown')) {
      setTriedFallback(true);
      setFacingMode((prev) => (prev === 'environment' ? 'user' : 'environment'));
      return;
    }
    if (error.kind === 'permission-denied') {
      setScanError(
        'Camera access was blocked. Allow camera permission in your browser settings, or enter the 6-character code instead.',
      );
      return;
    }
    if (error.kind === 'no-camera') {
      setScanError(
        'No camera was detected on this device. Enter the 6-character code or paste the share link instead.',
      );
      return;
    }
    if (error.kind === 'insecure-context') {
      setScanError(
        'Camera scanning requires HTTPS. Open Starlink over an HTTPS link, or enter the 6-character code instead.',
      );
      return;
    }
    setScanError(
      'Unable to start the camera right now. Enter the 6-character code or paste the share link instead.',
    );
  };

  const handleClose = () => {
    setScanError(null);
    setInvalidCodeNotice(false);
    onClose();
  };

  const handleEnterCode = () => {
    handleClose();
    onEnterCodeInstead?.();
  };

  return (
    <AnimatePresence>
      {open && (
        <motion.div
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          transition={{ duration: 0.18 }}
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/65 p-4 backdrop-blur-sm"
          role="dialog"
          aria-modal="true"
          aria-label="Scan QR code"
        >
          <motion.div
            initial={{ opacity: 0, scale: 0.96, y: 10 }}
            animate={{ opacity: 1, scale: 1, y: 0 }}
            exit={{ opacity: 0, scale: 0.97, y: 6 }}
            transition={{ duration: 0.2, ease: 'easeOut' }}
            className="fd-float-shadow w-full max-w-md overflow-hidden rounded-3xl border border-line bg-surface"
          >
            <div className="flex items-center justify-between border-b border-line px-6 py-4">
              <div>
                <h2 className="text-base font-semibold text-ink">Scan QR Code</h2>
                <p className="text-xs text-ink-muted">
                  Hold the QR code steady inside the frame
                </p>
              </div>
              <button
                type="button"
                onClick={handleClose}
                aria-label="Close scanner"
                className="flex h-11 w-11 cursor-pointer items-center justify-center rounded-full text-ink-muted transition-colors hover:bg-surface-subtle hover:text-ink"
              >
                <X className="h-5 w-5" />
              </button>
            </div>

            <div className="p-6">
              {scanError ? (
                <div className="flex flex-col items-center rounded-2xl bg-surface-inset px-5 py-8 text-center">
                  <span className="flex h-12 w-12 items-center justify-center rounded-2xl bg-warn-soft text-warn">
                    <CameraOff className="h-6 w-6" />
                  </span>
                  <h3 className="mt-4 text-base font-semibold text-ink">
                    Camera unavailable
                  </h3>
                  <p className="mt-1.5 text-sm leading-relaxed text-ink-secondary">
                    {scanError}
                  </p>
                  <button
                    type="button"
                    onClick={handleEnterCode}
                    className="fd-btn-cobalt mt-6 inline-flex min-h-[50px] w-full cursor-pointer items-center justify-center gap-2 px-5 text-sm font-medium"
                  >
                    <Keyboard className="h-4 w-4" />
                    Enter 6-character code instead
                  </button>
                </div>
              ) : (
                <div className="space-y-4">
                  <div className="relative aspect-square w-full overflow-hidden rounded-2xl bg-black">
                    <Scanner
                      key={facingMode}
                      onScan={handleScan}
                      onError={handleError}
                      formats={['qr_code']}
                      constraints={{
                        facingMode,
                        width: { ideal: 1280 },
                        height: { ideal: 720 },
                      }}
                      components={{ finder: false, torch: true, zoom: false, onOff: false }}
                      styles={{
                        container: { width: '100%', height: '100%' },
                        video: { width: '100%', height: '100%', objectFit: 'cover' },
                      }}
                    />

                    <div
                      aria-hidden="true"
                      className="pointer-events-none absolute inset-0 flex items-center justify-center"
                    >
                      <svg
                        viewBox="0 0 220 220"
                        fill="none"
                        className="h-56 w-56 stroke-white"
                        strokeWidth="4"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                      >
                        <path d="M12 46V24a12 12 0 0 1 12-12h22" />
                        <path d="M174 12h22a12 12 0 0 1 12 12v22" />
                        <path d="M208 174v22a12 12 0 0 1-12 12h-22" />
                        <path d="M46 208H24a12 12 0 0 1-12-12v-22" />
                      </svg>
                    </div>
                  </div>

                  {invalidCodeNotice && (
                    <div className="rounded-xl bg-warn-soft px-3.5 py-2.5 text-xs font-medium text-warn">
                      That QR code isn&apos;t a Starlink share link. Try scanning the code on the Send screen.
                    </div>
                  )}

                  <div className="flex items-center gap-2.5">
                    <button
                      type="button"
                      onClick={() =>
                        setFacingMode((prev) => (prev === 'environment' ? 'user' : 'environment'))
                      }
                      className="inline-flex min-h-[46px] flex-1 cursor-pointer items-center justify-center gap-2 rounded-full border border-line bg-surface-inset px-4 text-sm font-medium text-ink transition-colors hover:border-ink/40 hover:bg-surface-subtle"
                    >
                      <RefreshCw className="h-4 w-4" />
                      {facingMode === 'environment' ? 'Front Camera' : 'Back Camera'}
                    </button>
                    <button
                      type="button"
                      onClick={handleClose}
                      className="inline-flex min-h-[46px] cursor-pointer items-center justify-center rounded-full border border-line bg-surface px-5 text-sm font-medium text-ink-secondary transition-colors hover:border-ink/40 hover:bg-surface-subtle hover:text-ink"
                    >
                      Cancel
                    </button>
                  </div>

                  <button
                    type="button"
                    onClick={handleEnterCode}
                    className="flex min-h-[46px] w-full cursor-pointer items-center justify-center gap-2 rounded-full bg-surface-inset px-4 text-xs font-semibold text-accent transition-colors hover:bg-accent-soft"
                  >
                    <Keyboard className="h-4 w-4" />
                    Enter 6-character code instead
                  </button>
                </div>
              )}
            </div>
          </motion.div>
        </motion.div>
      )}
    </AnimatePresence>
  );
}
