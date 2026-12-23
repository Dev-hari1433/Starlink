import { motion } from 'motion/react';
import { ArrowLeftRight, RotateCcw, ShieldCheck, ShieldOff } from 'lucide-react';
import { formatBytes, formatSpeed } from '../lib/format.js';
import { formatEta, formatMbps, formatRouteLabel } from '../lib/telemetry.js';
import type { SpeedUnit } from '../store/useTransferStore.js';
import type { BatchSummary, RouteKind } from '../types/transfer.js';
import { SignalBridge } from './SignalBridge.js';

interface CompletionCardProps {
  role: 'sender' | 'receiver';
  summary: BatchSummary;
  routeKind?: RouteKind;
  speedUnit: SpeedUnit;
  onToggleSpeedUnit: () => void;
  onSendMore: () => void;
  secondaryLabel?: string;
}

export function CompletionCard({
  role,
  summary,
  routeKind,
  speedUnit,
  onToggleSpeedUnit,
  onSendMore,
  secondaryLabel,
}: CompletionCardProps) {
  const effectiveRoute = summary.routeKind ?? routeKind ?? 'unknown';
  const effectiveEngine = summary.transportEngine ?? 'webrtc';

  return (
    <motion.div
      initial={{ opacity: 0, y: 10 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.26, ease: 'easeOut' }}
      className="fd-stage-shadow overflow-hidden rounded-3xl border border-line bg-surface"
    >
      <div className="p-6 text-center sm:p-9">
        <div className="mx-auto max-w-sm pb-6">
          <SignalBridge
            routeKind={effectiveRoute}
            transportEngine={effectiveEngine}
            active={false}
            completed
            role={role}
          />
        </div>

        <div className="mx-auto flex h-16 w-16 items-center justify-center rounded-full bg-ok-soft">
          <svg viewBox="0 0 36 36" className="h-9 w-9 text-ok" aria-hidden="true">
            <motion.path
              d="M9 18.5L15 24.5L27 12"
              fill="none"
              stroke="currentColor"
              strokeWidth="3.2"
              strokeLinecap="round"
              strokeLinejoin="round"
              initial={{ pathLength: 0 }}
              animate={{ pathLength: 1 }}
              transition={{ duration: 0.42, ease: 'easeOut', delay: 0.08 }}
            />
          </svg>
        </div>

        <h2 className="mt-5 text-2xl font-semibold tracking-[-0.025em] text-ink">
          {role === 'sender'
            ? `${summary.totalFiles} file${summary.totalFiles === 1 ? '' : 's'} sent`
            : `${summary.totalFiles} file${summary.totalFiles === 1 ? '' : 's'} received`}
        </h2>
        <p className="mx-auto mt-1.5 max-w-md text-sm leading-relaxed text-ink-secondary">
          {summary.savedDirectly
            ? summary.allVerified
              ? 'Saved straight to your chosen folder with verified integrity.'
              : 'Saved straight to your chosen folder. Integrity check was skipped.'
            : role === 'receiver'
              ? summary.allVerified
                ? 'Every byte matched its integrity check. Use the Save buttons to keep your files.'
                : 'Transfer finished. Integrity check was skipped — use the Save buttons to keep your files.'
              : summary.allVerified
                ? 'Delivered directly and confirmed intact on the receiving device.'
                : 'Delivered directly to the receiving device. Integrity check was skipped.'}
        </p>

        <div className="mt-4 flex flex-wrap items-center justify-center gap-2">
          {effectiveRoute !== 'unknown' && (
            <span className="inline-flex items-center rounded-full bg-surface-subtle px-3 py-1.5 text-xs font-medium text-ink-secondary">
              {formatRouteLabel(effectiveRoute, effectiveEngine)}
            </span>
          )}
          {summary.allVerified ? (
            <div
              data-testid="verified-badge"
              data-verify-ms={summary.verifyMs}
              className="inline-flex items-center gap-1.5 rounded-full bg-ok-soft px-3.5 py-1.5 text-xs font-semibold text-ok"
            >
              <ShieldCheck className="h-3.5 w-3.5" />
              {summary.transportVerifiedOnly
                ? 'Verified (Encrypted Transport)'
                : 'SHA-256 Verified'}
              {summary.verifyMs !== undefined && (
                <span className="tabular-nums font-normal">in {summary.verifyMs} ms</span>
              )}
            </div>
          ) : (
            <div className="inline-flex items-center gap-1.5 rounded-full bg-surface-subtle px-3.5 py-1.5 text-xs font-medium text-ink-secondary">
              <ShieldOff className="h-3.5 w-3.5" />
              Integrity skipped
            </div>
          )}
        </div>

        <div className="mt-7">
          <button
            type="button"
            onClick={onSendMore}
            className="fd-btn-cobalt group inline-flex min-h-[54px] cursor-pointer items-center justify-center gap-3 pl-7 pr-2.5 text-[15px] font-medium"
          >
            <span>{secondaryLabel ?? (role === 'sender' ? 'Send More Files' : 'Receive Another Transfer')}</span>
            <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-white text-accent transition-transform duration-200 group-hover:rotate-[-18deg]">
              <RotateCcw className="h-4 w-4" strokeWidth={2.2} />
            </span>
          </button>
        </div>
      </div>

      {/* Perforated flat 3-column summary ledger */}
      <div className="grid grid-cols-3 divide-x divide-line border-t border-line bg-surface-inset">
        <div className="px-4 py-4 text-center sm:px-6">
          <div className="text-[11px] font-medium text-ink-muted">Total size</div>
          <div className="tabular-nums mt-1 font-mono text-base font-semibold text-ink">
            {formatBytes(summary.totalBytes)}
          </div>
        </div>

        <button
          type="button"
          onClick={onToggleSpeedUnit}
          title="Click to switch between MB/s and Mbps"
          className="cursor-pointer px-4 py-4 text-center transition-colors hover:bg-surface-subtle sm:px-6"
        >
          <div className="inline-flex items-center justify-center gap-1 text-[11px] font-medium text-ink-muted">
            Avg speed
            <ArrowLeftRight className="h-3 w-3 opacity-70" />
          </div>
          <div className="tabular-nums mt-1 font-mono text-base font-semibold text-ink">
            {speedUnit === 'MBps'
              ? formatSpeed(summary.avgSpeedBytesPerSec)
              : formatMbps(summary.avgSpeedMbps)}
          </div>
        </button>

        <div className="px-4 py-4 text-center sm:px-6">
          <div className="text-[11px] font-medium text-ink-muted">Elapsed</div>
          <div className="tabular-nums mt-1 font-mono text-base font-semibold text-ink">
            {formatEta(summary.elapsedSec)}
          </div>
        </div>
      </div>
    </motion.div>
  );
}
