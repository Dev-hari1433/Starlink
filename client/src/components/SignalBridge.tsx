import { Monitor, Smartphone } from 'lucide-react';
import { formatRouteLabel } from '../lib/telemetry.js';
import type { RouteKind, TransportEngine } from '../types/transfer.js';

interface SignalBridgeProps {
  routeKind: RouteKind;
  transportEngine?: TransportEngine;
  active: boolean;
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
    badge: 'bg-accent-soft text-accent',
  },
  'cloud-pipe': {
    stroke: 'stroke-[var(--fd-accent)]',
    badge: 'bg-accent-soft text-accent',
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
  active,
  paused = false,
  completed = false,
  role,
}: SignalBridgeProps) {
  const palette = completed
    ? { stroke: 'stroke-[var(--fd-ok)]', badge: 'bg-ok-soft text-ok' }
    : paused
      ? { stroke: 'stroke-[var(--fd-warn)]', badge: 'bg-warn-soft text-warn' }
      : ROUTE_COLOR[routeKind];

  const leftLabel = role === 'sender' ? 'This device' : 'Sender';
  const rightLabel = role === 'sender' ? 'Receiver' : 'This device';

  return (
    <div className="flex items-center gap-3 sm:gap-4" aria-hidden="true">
      <div className="flex flex-col items-center gap-1.5">
        <span className="fd-sticker-icon flex h-12 w-12 -rotate-3 items-center justify-center rounded-2xl bg-surface-subtle text-ink">
          <Monitor className="h-5 w-5" strokeWidth={1.85} />
        </span>
        <span className="text-[11px] font-medium text-ink-muted">{leftLabel}</span>
      </div>

      <div className="relative flex min-w-0 flex-1 flex-col items-center gap-2 pb-4">
        <span className={`inline-flex items-center rounded-full px-2.5 py-0.5 text-[11px] font-semibold ${palette.badge}`}>
          {completed ? 'Delivered intact' : paused ? 'Paused' : formatRouteLabel(routeKind, transportEngine)}
        </span>
        <svg viewBox="0 0 180 12" className="h-3 w-full overflow-visible" preserveAspectRatio="none">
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
            strokeDasharray={completed ? undefined : '5 7'}
            className={`${palette.stroke} ${active && !paused && !completed ? 'fd-beam-active' : ''}`}
          />
        </svg>
      </div>

      <div className="flex flex-col items-center gap-1.5">
        <span className="fd-sticker-icon flex h-12 w-12 rotate-3 items-center justify-center rounded-2xl bg-ink text-canvas">
          <Smartphone className="h-5 w-5" strokeWidth={1.85} />
        </span>
        <span className="text-[11px] font-medium text-ink-muted">{rightLabel}</span>
      </div>
    </div>
  );
}
