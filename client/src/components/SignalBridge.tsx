import { Monitor, Smartphone } from 'lucide-react';
import { formatRouteLabel } from '../lib/telemetry.js';
import type { RouteKind, TransferState, TransportEngine } from '../types/transfer.js';

interface SignalBridgeProps {
  routeKind: RouteKind;
  transportEngine?: TransportEngine;
  transferState?: TransferState;
  active?: boolean;
  paused?: boolean;
  completed?: boolean;
  role: 'sender' | 'receiver';
}

const ROUTE_COLOR: Record<RouteKind, { stroke: string; badge: string }> = {
  'lan-direct': {
    stroke: 'stroke-[var(--fd-ok)]',
    badge: 'bg-ok-soft text-ok',
  },
  'p2p-direct': {
    stroke: 'stroke-[var(--fd-accent)]',
    badge: 'bg-accent-soft text-accent-text',
  },
  'cloud-pipe': {
    stroke: 'stroke-[var(--fd-accent)]',
    badge: 'bg-accent-soft text-accent-text',
  },
  'turn-relay': {
    stroke: 'stroke-[var(--fd-warn)]',
    badge: 'bg-warn-soft text-warn',
  },
  unknown: {
    stroke: 'stroke-[var(--fd-line-strong)]',
    badge: 'bg-surface-subtle text-ink-secondary',
  },
};

export function SignalBridge({
  routeKind,
  transportEngine,
  transferState,
  active = false,
  paused = false,
  completed = false,
  role,
}: SignalBridgeProps) {
  const effectiveState: TransferState | null = transferState ?? null;
  const isCompleted = effectiveState ? effectiveState === 'completed' : completed;
  const isPaused = effectiveState ? effectiveState === 'paused' : paused;
  const isReconnecting = effectiveState === 'reconnecting';
  const isVerifying = effectiveState === 'verifying';
  const isOffering = effectiveState === 'offering';
  const isCancelled = effectiveState === 'cancelled';
  const isError = effectiveState === 'error';
  const isBeamActive = effectiveState
    ? effectiveState === 'transferring' || effectiveState === 'verifying'
    : active && !isPaused && !isCompleted;

  const palette = isCompleted
    ? { stroke: 'stroke-[var(--fd-ok)]', badge: 'bg-ok-soft text-ok' }
    : isPaused || isReconnecting
      ? { stroke: 'stroke-[var(--fd-warn)]', badge: 'bg-warn-soft text-warn' }
      : isError
        ? { stroke: 'stroke-[var(--fd-danger)]', badge: 'bg-danger-soft text-danger' }
        : isCancelled
          ? {
              stroke: 'stroke-[var(--fd-line-strong)]',
              badge: 'bg-surface-subtle text-ink-secondary',
            }
          : isVerifying || isOffering
            ? { stroke: 'stroke-[var(--fd-accent)]', badge: 'bg-accent-soft text-accent-text' }
            : ROUTE_COLOR[routeKind];

  const pillLabel = isCompleted
    ? 'Delivered intact'
    : isPaused
      ? 'Paused'
      : isReconnecting
        ? 'Reconnecting…'
        : isVerifying
          ? 'Verifying integrity…'
          : isOffering
            ? 'Waiting approval'
            : isCancelled
              ? 'Cancelled'
              : isError
                ? 'Connection issue'
                : formatRouteLabel(routeKind, transportEngine);

  const leftLabel = role === 'sender' ? 'This device' : 'Sender';
  const rightLabel = role === 'sender' ? 'Receiver' : 'This device';

  return (
    <div
      data-testid="signal-bridge"
      data-transfer-state={effectiveState ?? (isCompleted ? 'completed' : isPaused ? 'paused' : 'active')}
      className="flex scroll-mt-24 items-center gap-2.5 pt-0.5 sm:gap-4"
    >
      <div className="flex shrink-0 flex-col items-center gap-1.5">
        <span
          aria-hidden="true"
          className="fd-sticker-icon flex h-11 w-11 -rotate-3 items-center justify-center rounded-2xl bg-surface-subtle text-ink sm:h-12 sm:w-12"
        >
          <Monitor className="h-5 w-5" strokeWidth={1.85} />
        </span>
        <span className="text-[11px] font-medium text-ink-muted">{leftLabel}</span>
      </div>

      <div className="relative flex min-w-0 flex-1 flex-col items-center gap-2 pb-4">
        <span
          role="status"
          aria-live="polite"
          data-testid="signal-bridge-pill"
          className={`inline-flex max-w-full items-center justify-center rounded-full px-2.5 py-0.5 text-center text-[11px] font-semibold leading-tight ${palette.badge}`}
        >
          {pillLabel}
        </span>
        <svg
          aria-hidden="true"
          viewBox="0 0 180 12"
          className="h-3 w-full overflow-hidden"
          preserveAspectRatio="none"
        >
          <line
            x1="0"
            y1="6"
            x2="180"
            y2="6"
            strokeWidth="2"
            strokeLinecap="round"
            className="stroke-[var(--fd-line)]"
          />
          <line
            x1="0"
            y1="6"
            x2="180"
            y2="6"
            strokeWidth="2.5"
            strokeLinecap="round"
            strokeDasharray={isCompleted ? undefined : '5 7'}
            className={`${palette.stroke} ${isBeamActive ? 'fd-beam-active' : ''}`}
          />
        </svg>
      </div>

      <div className="flex shrink-0 flex-col items-center gap-1.5">
        <span
          aria-hidden="true"
          className="fd-sticker-icon flex h-11 w-11 rotate-3 items-center justify-center rounded-2xl bg-ink text-canvas sm:h-12 sm:w-12"
        >
          <Smartphone className="h-5 w-5" strokeWidth={1.85} />
        </span>
        <span className="text-[11px] font-medium text-ink-muted">{rightLabel}</span>
      </div>
    </div>
  );
}
