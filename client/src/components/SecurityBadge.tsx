import { Lock, Network, ShieldCheck } from 'lucide-react';
import { formatRouteLabel } from '../lib/telemetry.js';
import type { SecurityTelemetry, TransportEngine } from '../types/transfer.js';

interface SecurityBadgeProps {
  security: SecurityTelemetry;
  transportEngine?: TransportEngine;
}

export function SecurityBadge({ security, transportEngine }: SecurityBadgeProps) {
  const encryptedLabel =
    security.dtlsState === 'connected' ? 'End-to-End Encrypted' : 'Securing connection…';

  return (
    <div className="flex flex-wrap items-center gap-2 text-xs">
      <span
        className={`inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 font-semibold ${
          security.hmacVerified
            ? 'bg-ok-soft text-ok'
            : 'bg-surface-subtle text-ink-muted'
        }`}
      >
        <ShieldCheck className="h-3.5 w-3.5" />
        {security.hmacVerified ? 'Device Verified' : 'Verifying device…'}
      </span>

      <span
        className={`inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 font-semibold ${
          security.dtlsState === 'connected'
            ? 'bg-ok-soft text-ok'
            : 'bg-surface-subtle text-ink-muted'
        }`}
      >
        <Lock className="h-3.5 w-3.5" />
        {encryptedLabel}
      </span>

      <span className="inline-flex items-center gap-1.5 rounded-full bg-surface-subtle px-2.5 py-1 font-semibold text-ink-secondary">
        <Network className="h-3.5 w-3.5 text-accent" />
        {formatRouteLabel(security.routeKind, transportEngine)}
      </span>
    </div>
  );
}
