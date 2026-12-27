import { useId, useState } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import { ChevronDown, ShieldCheck, Wifi, Zap } from 'lucide-react';
import {
  CHUNK_SIZE_OPTIONS,
  WEBRTC_WAN_CHUNK_SIZE_OPTIONS,
  WEBRTC_WAN_MAX_LANES,
  WEBRTC_WAN_SPEED_LANE_OPTIONS,
  type ChunkSizeOption,
  type ChunkSizePreference,
} from '../lib/transfer-protocol.js';
import type { NetworkMode } from '../types/protocol.js';

export type WanRoute = 'auto' | 'direct' | 'relay';

const WAN_ROUTES: ReadonlyArray<{ route: WanRoute; label: string; hint: string }> = [
  {
    route: 'auto',
    label: 'Auto (Fastest)',
    hint: 'Starts device to device. Moves to the encrypted relay, without restarting, if that is blocked or stays under 25 Mbps.',
  },
  {
    route: 'direct',
    label: 'Direct P2P Only',
    hint: 'Never uses the relay. Some mobile carriers and firewalls block direct connections.',
  },
  {
    route: 'relay',
    label: 'Turbo Relay (QUIC/TCP)',
    hint: 'Always uses the encrypted relay. It only ever sees ciphertext.',
  },
];

interface TurboToggleProps {
  mode?: NetworkMode;
  lanes: number;
  chunkSizePreference?: ChunkSizePreference;
  chunkSize: ChunkSizeOption;
  lanTcpEnabled?: boolean;
  compressionEnabled?: boolean;
  cloudPipeAvailable?: boolean;
  wanRoute?: WanRoute;
  verifyIntegrity: boolean;
  maxLanes?: number;
  disabled?: boolean;
  sessionActive?: boolean;
  onChange: (lanes: number) => void;
  onChangeChunkSize: (pref: ChunkSizePreference) => void;
  onToggleLanTcp?: (enabled: boolean) => void;
  onToggleCompression?: (enabled: boolean) => void;
  onChangeWanRoute?: (route: WanRoute) => void;
  onToggleVerifyIntegrity: (enabled: boolean) => void;
}

const LAN_SPEED_LANE_OPTIONS = [1, 2, 4, 6, 8] as const;

function formatLaneLabel(
  count: number,
  mode: NetworkMode = 'wan',
  wanRoute: WanRoute = 'auto',
): string {
  if (mode === 'wan' && wanRoute !== 'relay') {
    return count === 4 ? 'Auto' : String(count);
  }
  return count === 6 ? 'Auto (6)' : String(count);
}

function formatChunkOptionLabel(pref: ChunkSizePreference): string {
  return pref === 'auto' ? 'Auto' : `${Math.round(pref / 1024)} KB`;
}

export function TurboToggle({
  mode = 'wan',
  lanes,
  chunkSizePreference = 'auto',
  chunkSize,
  lanTcpEnabled = true,
  compressionEnabled = true,
  cloudPipeAvailable = false,
  wanRoute = 'auto',
  verifyIntegrity,
  maxLanes,
  disabled = false,
  sessionActive = false,
  onChange,
  onChangeChunkSize,
  onToggleLanTcp,
  onToggleCompression,
  onChangeWanRoute,
  onToggleVerifyIntegrity,
}: TurboToggleProps) {
  const [expanded, setExpanded] = useState(false);
  const isWebRtcWan = mode === 'wan' && wanRoute !== 'relay';
  const effectiveMaxLanes = isWebRtcWan ? WEBRTC_WAN_MAX_LANES : (maxLanes ?? 8);
  const laneOptions = isWebRtcWan ? WEBRTC_WAN_SPEED_LANE_OPTIONS : LAN_SPEED_LANE_OPTIONS;
  const chunkOptions = isWebRtcWan ? WEBRTC_WAN_CHUNK_SIZE_OPTIONS : CHUNK_SIZE_OPTIONS;
  const panelId = useId();
  const integrityHintId = useId();
  const lanTcpHintId = useId();

  const summaryPill = `${formatLaneLabel(lanes, mode, wanRoute)} · ${
    chunkSizePreference === 'auto' ? `Auto (${Math.round(chunkSize / 1024)} KB)` : formatChunkOptionLabel(chunkSize)
  } · ${
    mode === 'lan' && lanTcpEnabled
      ? 'TCP Turbo'
      : mode === 'wan' && wanRoute === 'relay' && cloudPipeAvailable
        ? 'Turbo Relay'
        : verifyIntegrity
          ? 'SHA-256'
          : 'No check'
  }`;

  return (
    <div className="border-t border-line pt-4">
      <button
        type="button"
        aria-expanded={expanded}
        aria-controls={panelId}
        onClick={() => setExpanded((prev) => !prev)}
        className="flex min-h-[44px] w-full cursor-pointer items-center justify-between gap-2 rounded-xl px-1 py-1 text-left transition-colors hover:bg-surface-inset"
      >
        <span className="flex shrink-0 items-center gap-2 text-sm font-semibold text-ink">
          <Zap
            className={`h-4 w-4 shrink-0 ${lanes > 1 ? 'text-accent' : 'text-ink-muted'}`}
            strokeWidth={2}
          />
          <span>Performance</span>
        </span>

        <span className="flex min-w-0 items-center gap-1.5">
          <span className="tabular-nums truncate rounded-full bg-surface-subtle px-2 py-1 text-[11px] font-medium text-ink-secondary">
            {summaryPill}
          </span>
          <ChevronDown
            className={`h-4 w-4 shrink-0 text-ink-muted transition-transform duration-200 motion-reduce:transition-none ${
              expanded ? 'rotate-180' : ''
            }`}
          />
        </span>
      </button>

      <AnimatePresence initial={false}>
        {expanded && (
          <motion.div
            id={panelId}
            initial={{ height: 0, opacity: 0 }}
            animate={{ height: 'auto', opacity: 1 }}
            exit={{ height: 0, opacity: 0 }}
            transition={{ duration: 0.2, ease: 'easeOut' }}
            className="overflow-hidden"
          >
            <div className="space-y-4 px-1 pt-3 pb-1">
              <div className="space-y-2">
                <div className="flex items-baseline justify-between gap-2">
                  <span className="text-xs font-semibold text-ink">Speed Lanes</span>
                  <span className="tabular-nums font-mono text-[11px] text-ink-muted">
                    {formatLaneLabel(lanes, mode, wanRoute)}
                  </span>
                </div>

                <div
                  role="group"
                  aria-label="Speed Lanes"
                  className={`grid gap-1 rounded-full bg-surface-subtle p-1 ${
                    isWebRtcWan
                      ? 'grid-cols-[1fr_1fr_1fr_1.5fr_1fr]'
                      : 'grid-cols-[1fr_1fr_1fr_1.5fr_1fr]'
                  }`}
                >
                  {laneOptions.map((count) => {
                    const active = lanes === count;
                    const cappedOut = count > effectiveMaxLanes;
                    return (
                      <button
                        key={count}
                        type="button"
                        disabled={disabled || cappedOut}
                        aria-pressed={active}
                        title={
                          cappedOut
                            ? `Capped at ${effectiveMaxLanes} lanes on this device to prevent memory spikes`
                            : undefined
                        }
                        onClick={() => onChange(count)}
                        className={`tabular-nums min-h-[42px] cursor-pointer whitespace-nowrap rounded-full px-2 font-mono text-xs font-semibold transition-all disabled:cursor-not-allowed disabled:opacity-50 ${
                          active
                            ? count > 1
                              ? 'bg-surface text-accent shadow-xs'
                              : 'bg-surface text-ink shadow-xs'
                            : 'text-ink-muted hover:text-ink'
                        }`}
                      >
                        {formatLaneLabel(count, mode, wanRoute)}
                      </button>
                    );
                  })}
                </div>

                <p className="text-xs leading-relaxed text-ink-muted">
                  {isWebRtcWan
                    ? 'Auto starts with four connections nearby or more over the internet, and adds lanes while that makes the transfer faster.'
                    : 'Parallel connections boost speed for files over 2 MB.'}
                  {!isWebRtcWan && effectiveMaxLanes < 6
                    ? ` Capped at ${effectiveMaxLanes} lanes on this device to keep memory safe.`
                    : ''}
                </p>
              </div>

              <div className="space-y-2 border-t border-line pt-3.5">
                <div className="flex items-baseline justify-between gap-2">
                  <span className="text-xs font-semibold text-ink">Chunk size</span>
                  <span className="tabular-nums font-mono text-[11px] text-ink-muted">
                    {chunkSizePreference === 'auto'
                      ? `Auto · ${Math.round(chunkSize / 1024)} KB`
                      : formatChunkOptionLabel(chunkSize)}
                  </span>
                </div>

                <div
                  role="group"
                  aria-label="Chunk size"
                  className={`grid gap-1 rounded-xl bg-surface-subtle p-1 ${
                    isWebRtcWan ? 'grid-cols-4' : 'grid-cols-3'
                  }`}
                >
                  {(['auto', ...chunkOptions] as const).map((pref) => {
                    const active = chunkSizePreference === pref;
                    return (
                      <button
                        key={String(pref)}
                        type="button"
                        disabled={disabled}
                        aria-pressed={active}
                        onClick={() => onChangeChunkSize(pref)}
                        className={`tabular-nums min-h-[44px] cursor-pointer whitespace-nowrap rounded-lg px-2 font-mono text-xs font-semibold transition-colors disabled:cursor-not-allowed disabled:opacity-50 ${
                          active
                            ? 'bg-surface text-accent shadow-xs'
                            : 'text-ink-muted hover:text-ink'
                        }`}
                      >
                        {formatChunkOptionLabel(pref)}
                      </button>
                    );
                  })}
                </div>

                <p className="text-xs leading-relaxed text-ink-muted">
                  {isWebRtcWan
                    ? 'Auto uses 64 KB and steps the next transfer down on lossy or very slow links.'
                    : 'Applies when Wi-Fi transfers fall back to WebRTC. Auto uses 64 KB.'}
                </p>
              </div>

              {mode === 'lan' && onToggleLanTcp && (
                <div className="border-t border-line pt-3.5">
                  <button
                    type="button"
                    role="switch"
                    aria-checked={lanTcpEnabled}
                    aria-describedby={lanTcpHintId}
                    disabled={disabled || sessionActive}
                    onClick={() => onToggleLanTcp(!lanTcpEnabled)}
                    className="flex min-h-[44px] w-full cursor-pointer items-center justify-between gap-3 rounded-xl text-left transition-opacity disabled:cursor-not-allowed disabled:opacity-50"
                  >
                    <span className="flex min-w-0 items-center gap-2">
                      <Wifi
                        className={`h-4 w-4 shrink-0 ${
                          lanTcpEnabled ? 'text-ok' : 'text-ink-muted'
                        }`}
                        strokeWidth={2}
                      />
                      <span className="text-xs font-semibold text-ink">
                        Direct LAN TCP Turbo
                      </span>
                    </span>

                    <span
                      aria-hidden="true"
                      className={`relative inline-flex h-6 w-11 shrink-0 items-center rounded-full transition-colors duration-200 motion-reduce:transition-none ${
                        lanTcpEnabled ? 'bg-ok' : 'bg-line-strong'
                      }`}
                    >
                      <span
                        className={`inline-block h-5 w-5 rounded-full bg-white shadow-xs transition-transform duration-200 motion-reduce:transition-none ${
                          lanTcpEnabled ? 'translate-x-5.5' : 'translate-x-0.5'
                        }`}
                      />
                    </span>
                  </button>

                  <p
                    id={lanTcpHintId}
                    className="mt-1 text-xs leading-relaxed text-ink-muted"
                  >
                    Uses end-to-end AES-256-GCM encrypted TCP streams over local Wi-Fi when available (auto-falls back to WebRTC elsewhere).
                  </p>
                </div>
              )}

              {onToggleCompression && (
                <div className="border-t border-line pt-3.5">
                  <button
                    type="button"
                    role="switch"
                    aria-checked={compressionEnabled}
                    disabled={disabled}
                    onClick={() => onToggleCompression(!compressionEnabled)}
                    className="flex min-h-[44px] w-full cursor-pointer items-center justify-between gap-3 rounded-xl text-left transition-opacity disabled:cursor-not-allowed disabled:opacity-50"
                  >
                    <span className="flex min-w-0 items-center gap-2">
                      <Zap
                        className={`h-4 w-4 shrink-0 ${compressionEnabled ? 'text-accent' : 'text-ink-muted'}`}
                        strokeWidth={2}
                      />
                      <span className="text-xs font-semibold text-ink">
                        Smart Compression (Auto)
                      </span>
                    </span>
                    <span
                      aria-hidden="true"
                      className={`relative inline-flex h-6 w-11 shrink-0 items-center rounded-full transition-colors duration-200 motion-reduce:transition-none ${
                        compressionEnabled ? 'bg-accent' : 'bg-line-strong'
                      }`}
                    >
                      <span
                        className={`inline-block h-5 w-5 rounded-full bg-white shadow-xs transition-transform duration-200 motion-reduce:transition-none ${
                          compressionEnabled ? 'translate-x-5.5' : 'translate-x-0.5'
                        }`}
                      />
                    </span>
                  </button>
                  <p className="mt-1 text-xs leading-relaxed text-ink-muted">
                    Compresses text, code, and logs on the fly while automatically skipping videos, photos, and ZIP files.
                  </p>
                </div>
              )}

              {mode === 'wan' && cloudPipeAvailable && onChangeWanRoute && (
                <div className="space-y-2 border-t border-line pt-3.5">
                  <span className="text-xs font-semibold text-ink">Connection route</span>
                  <div
                    role="group"
                    aria-label="Connection route"
                    className="grid grid-cols-1 gap-1 rounded-2xl bg-surface-subtle p-1 sm:grid-cols-3"
                  >
                    {WAN_ROUTES.map(({ route, label }) => (
                      <button
                        key={route}
                        type="button"
                        disabled={disabled || sessionActive}
                        aria-pressed={wanRoute === route}
                        onClick={() => onChangeWanRoute(route)}
                        className={`min-h-[44px] cursor-pointer rounded-xl px-2 text-xs font-semibold leading-tight transition-all disabled:cursor-not-allowed disabled:opacity-50 ${
                          wanRoute === route
                            ? 'bg-surface text-accent shadow-xs'
                            : 'text-ink-muted hover:text-ink'
                        }`}
                      >
                        {label}
                      </button>
                    ))}
                  </div>
                  <p className="text-xs leading-relaxed text-ink-muted">
                    {WAN_ROUTES.find(({ route }) => route === wanRoute)?.hint}
                  </p>
                </div>
              )}

              <div className="border-t border-line pt-3.5">
                <button
                  type="button"
                  role="switch"
                  aria-checked={verifyIntegrity}
                  aria-describedby={integrityHintId}
                  disabled={disabled}
                  onClick={() => onToggleVerifyIntegrity(!verifyIntegrity)}
                  className="flex min-h-[44px] w-full cursor-pointer items-center justify-between gap-3 rounded-xl text-left transition-opacity disabled:cursor-not-allowed disabled:opacity-50"
                >
                  <span className="flex min-w-0 items-center gap-2">
                    <ShieldCheck
                      className={`h-4 w-4 shrink-0 ${
                        verifyIntegrity ? 'text-ok' : 'text-ink-muted'
                      }`}
                      strokeWidth={2}
                    />
                    <span className="text-xs font-semibold text-ink">
                      Verify integrity (SHA-256)
                    </span>
                  </span>

                  <span
                    aria-hidden="true"
                    className={`relative inline-flex h-6 w-11 shrink-0 items-center rounded-full transition-colors duration-200 motion-reduce:transition-none ${
                      verifyIntegrity ? 'bg-ok' : 'bg-line-strong'
                    }`}
                  >
                    <span
                      className={`inline-block h-5 w-5 rounded-full bg-white shadow-xs transition-transform duration-200 motion-reduce:transition-none ${
                        verifyIntegrity ? 'translate-x-5.5' : 'translate-x-0.5'
                      }`}
                    />
                  </span>
                </button>

                <p
                  id={integrityHintId}
                  className="mt-1 text-xs leading-relaxed text-ink-muted"
                >
                  Turn off only for huge 5 GB+ local files on slower phones.
                </p>
              </div>
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}
