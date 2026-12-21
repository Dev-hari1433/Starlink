import { useEffect, useState } from 'react';
import { Check, Clock, Copy } from 'lucide-react';
import { QRCodeSVG } from 'qrcode.react';
import { formatCountdown } from '../lib/format.js';
import { isPlainHttpLocalhost } from '../lib/pairing.js';

interface PairingCardProps {
  roomId: string;
  shareUrl: string;
  expiresAt: number | null;
}

export function PairingCard({ roomId, shareUrl, expiresAt }: PairingCardProps) {
  const [copiedField, setCopiedField] = useState<'link' | 'code' | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const showHttpsDevHint =
    typeof window !== 'undefined' && isPlainHttpLocalhost(window.location);

  useEffect(() => {
    if (!expiresAt) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [expiresAt]);

  const copyText = async (field: 'link' | 'code', value: string) => {
    try {
      await navigator.clipboard.writeText(value);
      setCopiedField(field);
      window.setTimeout(() => {
        setCopiedField((prev) => (prev === field ? null : prev));
      }, 2000);
    } catch {
      // Clipboard API may be unavailable on non-HTTPS origins.
    }
  };

  return (
    <div className="fd-stage-shadow relative overflow-hidden rounded-[28px] border border-line bg-surface">
      {copiedField === 'link' && (
        <div
          role="status"
          className="absolute right-4 top-4 z-10 inline-flex items-center gap-1.5 rounded-full bg-ink px-3.5 py-1.5 text-xs font-medium text-canvas"
        >
          <Check className="h-3.5 w-3.5" />
          Link copied
        </div>
      )}

      {/* Top pairing section — crisp static QR frame (>= 240px, generous white quiet zone) */}
      <div className="flex flex-col items-center gap-7 p-6 sm:flex-row sm:items-center sm:p-8">
        <div className="shrink-0 rounded-[24px] bg-white p-5 ring-1 ring-black/8">
          <QRCodeSVG
            value={shareUrl}
            size={240}
            level="M"
            includeMargin={false}
            bgColor="#ffffff"
            fgColor="#000000"
          />
        </div>

        <div className="flex w-full min-w-0 flex-1 flex-col gap-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="inline-flex items-center gap-2 rounded-full bg-accent-soft px-3.5 py-1.5 text-xs font-semibold text-accent">
              <span className="h-2 w-2 rounded-full bg-accent" />
              Waiting for receiver…
            </span>
            {expiresAt && (
              <span className="tabular-nums inline-flex items-center gap-1.5 font-mono text-xs text-ink-muted">
                <Clock className="h-3.5 w-3.5 text-warn" />
                {formatCountdown(expiresAt, now)}
              </span>
            )}
          </div>

          <div>
            <h2 className="text-2xl font-medium tracking-[-0.03em] text-ink">
              Scan to connect instantly
            </h2>
            <p className="mt-1.5 text-sm leading-relaxed text-ink-secondary">
              Scan with your phone camera, inside the Receive tab, or share the 6-character code below.
            </p>
          </div>

          <button
            type="button"
            onClick={() => void copyText('link', shareUrl)}
            className="fd-btn-cobalt group flex min-h-[54px] w-full cursor-pointer items-center justify-between gap-3 pl-6 pr-2.5 text-[15px] font-medium"
          >
            <span>{copiedField === 'link' ? 'Share Link Copied' : 'Copy Link'}</span>
            <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-white text-accent transition-transform duration-200 group-hover:translate-x-0.5">
              {copiedField === 'link' ? <Check className="h-4 w-4" strokeWidth={2.4} /> : <Copy className="h-4 w-4" strokeWidth={2.2} />}
            </span>
          </button>

          {showHttpsDevHint && (
            <p className="text-[11px] leading-relaxed text-ink-muted">
              Run <code className="rounded bg-surface-subtle px-1 py-0.5 font-mono text-ink-secondary">npm run dev:https</code> for HTTPS LAN &amp; mobile testing.
            </p>
          )}
        </div>
      </div>

      {/* Perforated ticket divider */}
      <div className="relative flex items-center">
        <span
          aria-hidden="true"
          className="absolute -left-2.5 h-5 w-5 rounded-full border border-line bg-canvas"
        />
        <div className="fd-ticket-perforation mx-4 w-full" />
        <span
          aria-hidden="true"
          className="absolute -right-2.5 h-5 w-5 rounded-full border border-line bg-canvas"
        />
      </div>

      {/* Standalone 6-character code — no long passcode required */}
      <div className="bg-surface-inset px-6 py-5 sm:px-8">
        <div className="flex flex-wrap items-center justify-between gap-4">
          <div>
            <div className="text-xs font-medium text-ink-muted">
              6-character room code
            </div>
            <div className="tabular-nums mt-1 font-mono text-3xl font-semibold tracking-[0.22em] text-ink">
              {roomId}
            </div>
            <p className="mt-1 text-xs text-ink-muted">
              You&apos;ll confirm a 4-digit match code on this screen before they connect.
            </p>
          </div>

          <button
            type="button"
            onClick={() => void copyText('code', roomId)}
            className="inline-flex min-h-[44px] cursor-pointer items-center gap-2 rounded-full border border-line bg-surface px-5 text-xs font-semibold text-ink transition-colors hover:border-ink/50 hover:bg-surface-subtle"
          >
            {copiedField === 'code' ? (
              <>
                <Check className="h-3.5 w-3.5 text-ok" />
                Copied
              </>
            ) : (
              <>
                <Copy className="h-3.5 w-3.5" />
                Copy code
              </>
            )}
          </button>
        </div>
      </div>
    </div>
  );
}
