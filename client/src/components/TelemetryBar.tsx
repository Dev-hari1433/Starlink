import { useId, useState } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import {
  Activity,
  ArrowLeftRight,
  ChevronDown,
  Gauge,
  HardDrive,
  Layers,
  Pause,
  Play,
  Square,
  X,
} from 'lucide-react';
import { formatBytes, formatSpeed } from '../lib/format.js';
import { formatEta, formatMbps, formatRouteLabel } from '../lib/telemetry.js';
import {
  CHUNK_SIZE_OPTIONS,
  type ChunkSizeOption,
  type ChunkSizePreference,
} from '../lib/transfer-protocol.js';
import type { SpeedUnit } from '../store/useTransferStore.js';
import type { NetworkMode } from '../types/protocol.js';
import type {
  BenchmarkState,
  LaneTelemetry,
  LiveTelemetry,
  PauseOrigin,
  RouteKind,
  StorageBackendKind,
  TransferState,
} from '../types/transfer.js';
import { ProgressRing } from './ProgressRing.js';
import { SignalBridge } from './SignalBridge.js';

interface TelemetryBarProps {
  telemetry: LiveTelemetry;
  routeKind: RouteKind;
  role: 'sender' | 'receiver';
  mode?: NetworkMode;
  transferState?: TransferState;
  pausedBy?: PauseOrigin | null;
  paused?: boolean;
  completed?: boolean;
  canPause?: boolean;
  canResume?: boolean;
  canCancel?: boolean;
  onPause?: () => void;
  onResume?: () => void;
  onCancel?: () => void;
  speedUnit: SpeedUnit;
  onToggleSpeedUnit: () => void;
  storageBackend?: StorageBackendKind;
  showStorage?: boolean;
  benchmark?: BenchmarkState;
  canRunBenchmark?: boolean;
  onRunBenchmark?: (engine?: 'webrtc' | 'cloud-pipe') => void;
  onStopBenchmark?: () => void;
  cloudPipeSuggested?: boolean;
  cloudPipeAvailable?: boolean;
  onBoostToCloudPipe?: () => void;
  chunkSizePreference?: ChunkSizePreference;
  preferredChunkSize?: ChunkSizeOption;
  adaptiveChunkNotice?: string | null;
  onChangeChunkSize?: (pref: ChunkSizePreference) => void;
  chunkSizeDisabled?: boolean;
  orderedChannels?: boolean;
  onToggleOrderedChannels?: (ordered: boolean) => void;
  orderedDisabled?: boolean;
}

const ROUTE_PILL_STYLES: Record<RouteKind, string> = {
  'lan-direct': 'bg-ok-soft text-ok',
  'p2p-direct': 'bg-accent-soft text-accent-text',
  'cloud-pipe': 'bg-accent-soft text-accent-text',
  'turn-relay': 'bg-warn-soft text-warn',
  unknown: 'bg-surface-subtle text-ink-secondary',
};

const HIGH_WATER_BYTES = 4 * 1024 * 1024;

function getLaneStateStyle(state: string): string {
  switch (state) {
    case 'open':
      return 'bg-ok-soft text-ok';
    case 'connecting':
      return 'bg-accent-soft text-accent-text';
    case 'closing':
      return 'bg-warn-soft text-warn';
    case 'failed':
      return 'bg-danger-soft text-danger';
    default:
      return 'bg-surface-subtle text-ink-muted';
  }
}

function friendlyStorageLabel(kind: StorageBackendKind): string {
  switch (kind) {
    case 'fsa':
      return 'Saving direct to disk';
    case 'opfs':
      return 'Safe disk buffer';
    case 'sw-stream':
      return 'Streaming to Downloads';
    case 'memory':
      return 'Browser memory';
  }
}

function formatActiveLanesLabel(activeLanes: number): string {
  const count = Math.max(0, activeLanes);
  return `${count} lane${count === 1 ? '' : 's'} active`;
}

function formatChunkSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '—';
  if (bytes >= 250 * 1024) return '256 KB';
  return `${Math.round((bytes + 12) / 1024)} KB`;
}

function buildDisplayLanes(telemetry: LiveTelemetry): LaneTelemetry[] {
  const byId = new Map<number, LaneTelemetry>();
  for (const lane of telemetry.lanes) {
    byId.set(lane.laneId, lane);
  }
  const targetCount = Math.max(telemetry.targetLanes, telemetry.lanes.length);
  if (byId.size >= targetCount) {
    return [...telemetry.lanes].sort((a, b) => a.laneId - b.laneId);
  }
  const rows: LaneTelemetry[] = [];
  for (let laneId = 0; laneId < targetCount; laneId += 1) {
    rows.push(
      byId.get(laneId) ?? {
        laneId,
        state: 'connecting',
        bufferedAmount: 0,
        speedBytesPerSec: 0,
        speedMbps: 0,
        bytesTransferred: 0,
      },
    );
  }
  return rows;
}

export function TelemetryBar({
  telemetry,
  routeKind,
  role,
  mode,
  transferState,
  pausedBy = null,
  paused = false,
  completed = false,
  canPause = false,
  canResume = false,
  canCancel = false,
  onPause,
  onResume,
  onCancel,
  speedUnit,
  onToggleSpeedUnit,
  storageBackend,
  showStorage = false,
  benchmark,
  canRunBenchmark = false,
  onRunBenchmark,
  onStopBenchmark,
  cloudPipeSuggested = false,
  cloudPipeAvailable = false,
  onBoostToCloudPipe,
  chunkSizePreference = 'auto',
  preferredChunkSize,
  adaptiveChunkNotice = null,
  onChangeChunkSize,
  chunkSizeDisabled = false,
  orderedChannels,
  onToggleOrderedChannels,
  orderedDisabled = false,
}: TelemetryBarProps) {
  const [statsOpen, setStatsOpen] = useState(
    () => benchmark?.status === 'running',
  );
  const statsPanelId = useId();

  const effectiveState: TransferState =
    transferState ?? (completed ? 'completed' : paused ? 'paused' : 'transferring');
  const isCompleted = effectiveState === 'completed';
  const isPaused = effectiveState === 'paused';
  const isReconnecting = effectiveState === 'reconnecting';
  const isVerifying = effectiveState === 'verifying';
  const isOffering = effectiveState === 'offering';
  const isCancelled = effectiveState === 'cancelled';
  const isTransferring = effectiveState === 'transferring';
  const zeroSpeedState =
    isPaused || isReconnecting || isOffering || isCancelled || isCompleted;

  const displayedSpeedBytesPerSec = zeroSpeedState ? 0 : telemetry.speedBytesPerSec;
  const displayedSpeedMbps = zeroSpeedState ? 0 : telemetry.speedMbps;

  const showControlBar = Boolean(
    (canPause && onPause) || (canResume && onResume) || (canCancel && onCancel),
  );

  const percent =
    telemetry.totalBytes === 0
      ? isCompleted
        ? 100
        : 0
      : Math.min(100, (telemetry.bytesTransferred / telemetry.totalBytes) * 100);

  const activeLanesLabel = formatActiveLanesLabel(telemetry.activeLanes);
  const chunkSizeLabel = formatChunkSize(telemetry.chunkSizeBytes);
  const displayLanes = buildDisplayLanes(telemetry);
  const showBenchmarkSection = Boolean(
    canRunBenchmark || (benchmark && benchmark.status !== 'idle'),
  );
  const benchmarkRunning = benchmark?.status === 'running';
  const benchmarkPercent =
    benchmark && benchmark.totalBytes > 0
      ? Math.min(100, (benchmark.bytesTransferred / benchmark.totalBytes) * 100)
      : 0;

  const statusText = isPaused
    ? pausedBy === 'remote'
      ? 'Paused by other device'
      : 'Transfer paused'
    : isReconnecting
      ? 'Waiting to resume…'
      : isVerifying
        ? 'Verifying integrity…'
        : isOffering
          ? 'Waiting for approval…'
          : isCancelled
            ? 'Transfer cancelled'
            : isCompleted
              ? 'Transfer complete'
              : 'Transfer in progress';

  const workerStateLabel =
    role === 'sender'
      ? `Sender: ${telemetry.senderWorkerState}`
      : `Receiver: ${telemetry.receiverWorkerState}`;

  return (
    <div
      data-testid="telemetry-bar"
      data-transfer-state={effectiveState}
      className="fd-stage-shadow scroll-mt-24 overflow-hidden rounded-[28px] border border-line bg-surface"
    >
      <div className="p-5 sm:p-8">
        <SignalBridge
          routeKind={routeKind}
          transportEngine={telemetry.transportEngine}
          transferState={effectiveState}
          active={isTransferring || isVerifying}
          paused={isPaused}
          completed={isCompleted}
          role={role}
        />

        <div className="mt-6 flex flex-col items-center gap-5 sm:mt-7 sm:flex-row sm:items-center sm:justify-between sm:gap-6">
          <div className="flex items-center gap-4 sm:gap-5">
            <ProgressRing
              percent={percent}
              size={96}
              strokeWidth={6}
              paused={isPaused || isReconnecting}
              completed={isCompleted}
            />
            <div className="min-w-0">
              <button
                type="button"
                onClick={onToggleSpeedUnit}
                title="Click to switch between MB/s and Mbps"
                data-testid="telemetry-speed-btn"
                className="group flex min-h-[44px] cursor-pointer items-center gap-2 rounded-xl py-1 text-left transition-opacity hover:opacity-80"
              >
                <span className="tabular-nums font-mono text-3xl font-semibold tracking-[-0.03em] text-ink sm:text-4xl">
                  {speedUnit === 'MBps'
                    ? formatSpeed(displayedSpeedBytesPerSec)
                    : formatMbps(displayedSpeedMbps)}
                </span>
                <ArrowLeftRight className="h-4 w-4 shrink-0 text-ink-muted transition-transform group-hover:scale-110" />
              </button>
              <p className="tabular-nums mt-0.5 font-mono text-xs text-ink-muted">
                {formatBytes(telemetry.bytesTransferred)} of {formatBytes(telemetry.totalBytes)}
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center justify-center gap-2 sm:flex-col sm:items-end">
            <span
              data-testid="telemetry-route-pill"
              className={`inline-flex items-center rounded-full px-3 py-1 text-xs font-semibold ${ROUTE_PILL_STYLES[routeKind]}`}
            >
              {formatRouteLabel(routeKind, telemetry.transportEngine)}
            </span>
            <span
              data-testid="telemetry-lanes-pill"
              className={`tabular-nums inline-flex items-center gap-1 rounded-full px-3 py-1 text-xs font-semibold ${
                telemetry.activeLanes > 1
                  ? 'bg-accent-soft text-accent-text'
                  : 'bg-surface-subtle text-ink-secondary'
              }`}
            >
              <Layers className="h-3.5 w-3.5" />
              {activeLanesLabel}
            </span>
          </div>
        </div>

        {showControlBar && (
          <div className="mt-5 flex flex-wrap items-center justify-between gap-3 border-t border-line pt-4">
            <span
              className={`text-xs font-medium ${
                isPaused || isReconnecting
                  ? 'text-warn'
                  : isVerifying
                    ? 'text-accent-text'
                    : 'text-ink-secondary'
              }`}
            >
              {statusText}
            </span>
            <div className="flex flex-wrap items-center gap-2">
              {canResume && onResume && (
                <button
                  type="button"
                  data-testid="resume-transfer-btn"
                  onClick={onResume}
                  className="inline-flex min-h-[44px] cursor-pointer items-center gap-1.5 rounded-full bg-ok-soft px-4 text-xs font-semibold text-ok transition-opacity hover:opacity-85"
                >
                  <Play className="h-3.5 w-3.5" />
                  Resume
                </button>
              )}
              {canPause && onPause && (
                <button
                  type="button"
                  data-testid="pause-transfer-btn"
                  onClick={onPause}
                  className="inline-flex min-h-[44px] cursor-pointer items-center gap-1.5 rounded-full bg-warn-soft px-4 text-xs font-semibold text-warn transition-opacity hover:opacity-85"
                >
                  <Pause className="h-3.5 w-3.5" />
                  Pause
                </button>
              )}
              {canCancel && onCancel && (
                <button
                  type="button"
                  data-testid="cancel-transfer-btn"
                  onClick={onCancel}
                  className="inline-flex min-h-[44px] cursor-pointer items-center gap-1.5 rounded-full border border-line bg-surface px-4 text-xs font-semibold text-ink-secondary transition-colors hover:border-danger/40 hover:bg-danger-soft hover:text-danger"
                >
                  <X className="h-3.5 w-3.5" />
                  Cancel
                </button>
              )}
            </div>
          </div>
        )}
      </div>

      {/* Flat hairline-divided footer readout — zero nested boxes */}
      <div className="grid grid-cols-2 divide-x divide-line border-t border-line bg-surface-inset sm:grid-cols-3">
        <div className="px-5 py-3.5">
          <div className="text-[11px] font-medium text-ink-muted">Time left</div>
          <div className="tabular-nums mt-0.5 font-mono text-sm font-semibold text-ink">
            {isCompleted
              ? '0s'
              : isPaused
                ? 'Paused'
                : isReconnecting
                  ? 'Reconnecting…'
                  : isOffering
                    ? 'Waiting…'
                    : isCancelled
                      ? '—'
                      : isVerifying || telemetry.finalizing
                        ? 'Finalizing…'
                        : formatEta(telemetry.etaSec)}
          </div>
        </div>

        <button
          type="button"
          onClick={onToggleSpeedUnit}
          className="min-h-[44px] cursor-pointer px-5 py-3.5 text-left transition-colors hover:bg-surface-subtle"
        >
          <div className="text-[11px] font-medium text-ink-muted">Speed unit</div>
          <div className="mt-0.5 font-mono text-sm font-semibold text-ink">
            {speedUnit === 'MBps' ? 'MB/s' : 'Mbps'}
          </div>
        </button>

        <div className="col-span-2 border-t border-line px-5 py-3.5 sm:col-span-1 sm:border-t-0">
          <div className="text-[11px] font-medium text-ink-muted">
            {showStorage ? 'Save mode' : 'Stream'}
          </div>
          <div className="mt-0.5 flex items-center gap-1.5 text-sm font-semibold text-ink">
            {showStorage && storageBackend ? (
              <>
                <HardDrive className="h-3.5 w-3.5 text-ink-muted" />
                <span className="truncate">{friendlyStorageLabel(storageBackend)}</span>
              </>
            ) : (
              <span className="tabular-nums font-mono">{activeLanesLabel}</span>
            )}
          </div>
        </div>
      </div>

      {/* Collapsible Transfer stats diagnostics drawer (collapsed by default) */}
      <div className="border-t border-line bg-surface">
        <button
          type="button"
          data-testid="transfer-stats-toggle"
          aria-expanded={statsOpen}
          aria-controls={statsPanelId}
          onClick={() => setStatsOpen((prev) => !prev)}
          className="flex min-h-[44px] w-full cursor-pointer items-center justify-between gap-3 px-5 py-2.5 text-left text-xs font-medium text-ink-secondary transition-colors hover:bg-surface-inset hover:text-ink"
        >
          <span className="flex items-center gap-2">
            <Activity className="h-3.5 w-3.5 text-ink-muted" />
            <span>Transfer stats</span>
          </span>
          <span className="flex items-center gap-2">
            <span className="tabular-nums font-mono text-[11px] text-ink-muted">
              {chunkSizeLabel} · {telemetry.activeLanes} / {telemetry.targetLanes}
            </span>
            <ChevronDown
              className={`h-4 w-4 text-ink-muted transition-transform duration-200 motion-reduce:transition-none ${
                statsOpen ? 'rotate-180' : ''
              }`}
            />
          </span>
        </button>

        <AnimatePresence initial={false}>
          {statsOpen && (
            <motion.div
              id={statsPanelId}
              data-testid="transfer-stats-drawer"
              initial={{ height: 0, opacity: 0 }}
              animate={{ height: 'auto', opacity: 1 }}
              exit={{ height: 0, opacity: 0 }}
              transition={{ duration: 0.2, ease: 'easeOut' }}
              className="overflow-hidden"
            >
              <div className="space-y-4 border-t border-line bg-surface-inset px-5 py-4">
                <dl className="grid grid-cols-2 gap-x-4 gap-y-3.5 sm:grid-cols-3">
                  <div>
                    <dt className="text-[11px] font-medium text-ink-muted">Active lanes</dt>
                    <dd className="tabular-nums mt-0.5 font-mono text-xs font-semibold text-ink">
                      {telemetry.activeLanes} / {telemetry.targetLanes}
                    </dd>
                  </div>

                  <div>
                    <dt className="text-[11px] font-medium text-ink-muted">Chunk size</dt>
                    <dd className="tabular-nums mt-0.5 font-mono text-xs font-semibold text-ink">
                      {chunkSizeLabel}
                    </dd>
                  </div>

                  <div>
                    <dt className="text-[11px] font-medium text-ink-muted">Channel mode</dt>
                    <dd className="mt-0.5 text-xs font-semibold text-ink">
                      {telemetry.channelMode || 'Unordered Reliable'}
                    </dd>
                  </div>

                  <div>
                    <dt className="text-[11px] font-medium text-ink-muted">Transport engine</dt>
                    <dd className="mt-0.5 text-xs font-semibold text-ink">
                      {telemetry.transportEngine === 'lan-tcp'
                        ? 'LAN TCP Turbo'
                        : telemetry.transportEngine === 'cloud-pipe'
                          ? 'E2EE Cloud Pipe (Port 443)'
                          : `WebRTC ${telemetry.targetLanes}-Lane`}
                    </dd>
                  </div>

                  <div>
                    <dt className="text-[11px] font-medium text-ink-muted">Route</dt>
                    <dd className="mt-0.5 text-xs font-semibold text-ink">
                      {formatRouteLabel(routeKind, telemetry.transportEngine)}
                    </dd>
                  </div>

                  <div>
                    <dt className="text-[11px] font-medium text-ink-muted">RTT</dt>
                    <dd className="tabular-nums mt-0.5 font-mono text-xs font-semibold text-ink">
                      {telemetry.rttMs !== null
                        ? `${telemetry.rttMs.toFixed(1)} ms`
                        : telemetry.transportEngine === 'lan-tcp'
                          ? 'TCP LAN'
                          : '—'}
                    </dd>
                  </div>

                  <div>
                    <dt className="text-[11px] font-medium text-ink-muted">ICE state</dt>
                    <dd className="mt-0.5 font-mono text-xs font-semibold text-ink">
                      {telemetry.iceConnectionState || '—'}
                      {telemetry.connectionState &&
                      telemetry.connectionState !== 'n/a' &&
                      telemetry.connectionState !== telemetry.iceConnectionState
                        ? ` (${telemetry.connectionState})`
                        : ''}
                    </dd>
                  </div>

                  <div>
                    <dt className="text-[11px] font-medium text-ink-muted">Candidate pair</dt>
                    <dd className="mt-0.5 break-words font-mono text-xs font-semibold text-ink">
                      {telemetry.candidatePairSummary ?? '—'}
                    </dd>
                  </div>

                  <div>
                    <dt className="text-[11px] font-medium text-ink-muted">Worker state</dt>
                    <dd
                      title={`Sender: ${telemetry.senderWorkerState} · Receiver: ${telemetry.receiverWorkerState}`}
                      className="mt-0.5 font-mono text-xs font-semibold text-ink"
                    >
                      {workerStateLabel}
                    </dd>
                  </div>

                  <div>
                    <dt className="text-[11px] font-medium text-ink-muted">Storage backend</dt>
                    <dd className="mt-0.5 text-xs font-semibold text-ink">
                      {storageBackend
                        ? `${friendlyStorageLabel(storageBackend)} (${storageBackend})`
                        : '—'}
                    </dd>
                  </div>

                  {telemetry.packetLossPct !== null && telemetry.packetLossPct !== undefined && (
                    <div>
                      <dt className="text-[11px] font-medium text-ink-muted">Packet loss</dt>
                      <dd className="tabular-nums mt-0.5 font-mono text-xs font-semibold text-ink">
                        {telemetry.packetLossPct.toFixed(1)}%
                        {telemetry.retransmits ? ` (${telemetry.retransmits} retx)` : ''}
                      </dd>
                    </div>
                  )}

                  {telemetry.senderReadRateBytesPerSec !== null &&
                    telemetry.senderReadRateBytesPerSec !== undefined && (
                      <div>
                        <dt className="text-[11px] font-medium text-ink-muted">
                          Sender read vs wire
                        </dt>
                        <dd className="tabular-nums mt-0.5 font-mono text-xs font-semibold text-ink">
                          {formatSpeed(telemetry.senderReadRateBytesPerSec)} /{' '}
                          {formatSpeed(telemetry.speedBytesPerSec)}
                        </dd>
                      </div>
                    )}

                  {telemetry.compressionSavingsBytes !== undefined &&
                    telemetry.compressionSavingsBytes > 0 && (
                      <div>
                        <dt className="text-[11px] font-medium text-ink-muted">
                          Compression saved
                        </dt>
                        <dd className="tabular-nums mt-0.5 font-mono text-xs font-semibold text-ok">
                          {formatBytes(telemetry.compressionSavingsBytes)}
                          {telemetry.compressionRatio
                            ? ` (${Math.round((1 - telemetry.compressionRatio) * 100)}%)`
                            : ''}
                        </dd>
                      </div>
                    )}

                  {telemetry.recycledLanesCount !== undefined &&
                    telemetry.recycledLanesCount > 0 && (
                      <div>
                        <dt className="text-[11px] font-medium text-ink-muted">Recycled lanes</dt>
                        <dd className="tabular-nums mt-0.5 font-mono text-xs font-semibold text-accent-text">
                          {telemetry.recycledLanesCount}
                        </dd>
                      </div>
                    )}

                  <div>
                    <dt className="text-[11px] font-medium text-ink-muted">Main-thread lag</dt>
                    <dd className="tabular-nums mt-0.5 flex items-center gap-1.5 font-mono text-xs font-semibold">
                      <span className={telemetry.mainThreadLagMs > 50 ? 'text-warn' : 'text-ink'}>
                        {telemetry.mainThreadLagMs} ms
                      </span>
                      {telemetry.mainThreadLagMs > 50 && (
                        <span className="rounded-full bg-warn-soft px-1.5 py-0.5 font-sans text-[10px] font-semibold text-warn">
                          Busy
                        </span>
                      )}
                    </dd>
                  </div>

                  {telemetry.receiverSpeedBytesPerSec !== null && (
                    <div>
                      <dt className="text-[11px] font-medium text-ink-muted">Receiver speed</dt>
                      <dd className="tabular-nums mt-0.5 font-mono text-xs font-semibold text-ink">
                        {formatMbps(telemetry.receiverSpeedMbps ?? 0)}{' '}
                        <span className="font-normal text-ink-muted">
                          ({formatSpeed(telemetry.receiverSpeedBytesPerSec)})
                        </span>
                      </dd>
                    </div>
                  )}

                  <div>
                    <dt className="text-[11px] font-medium text-ink-muted">Peak speed</dt>
                    <dd className="tabular-nums mt-0.5 font-mono text-xs font-semibold text-ink">
                      {formatMbps(telemetry.peakSpeedMbps)}{' '}
                      <span className="font-normal text-ink-muted">
                        ({formatSpeed(telemetry.peakSpeedBytesPerSec)})
                      </span>
                    </dd>
                  </div>

                  <div>
                    <dt className="text-[11px] font-medium text-ink-muted">Average speed</dt>
                    <dd className="tabular-nums mt-0.5 font-mono text-xs font-semibold text-ink">
                      {formatMbps(telemetry.avgSpeedMbps)}{' '}
                      <span className="font-normal text-ink-muted">
                        ({formatSpeed(telemetry.avgSpeedBytesPerSec)})
                      </span>
                    </dd>
                  </div>

                  {(telemetry.finalizing ||
                    (telemetry.finalizeElapsedMs !== null &&
                      telemetry.finalizeElapsedMs !== undefined)) && (
                    <div>
                      <dt className="text-[11px] font-medium text-ink-muted">Finalization</dt>
                      <dd className="tabular-nums mt-0.5 font-mono text-xs font-semibold text-ink">
                        {telemetry.finalizing
                          ? 'Finalizing…'
                          : `${telemetry.finalizeElapsedMs} ms`}
                      </dd>
                    </div>
                  )}

                  {telemetry.storageFallbackReason &&
                    storageBackend !== 'fsa' &&
                    storageBackend !== 'sw-stream' && (
                      <div className="col-span-2 sm:col-span-3">
                        <dt className="text-[11px] font-medium text-ink-muted">
                          Storage fallback reason
                        </dt>
                        <dd className="mt-0.5 text-xs font-medium text-warn">
                          {telemetry.storageFallbackReason}
                        </dd>
                      </div>
                    )}

                  {telemetry.lastErrorReason && (
                    <div className="col-span-2 sm:col-span-3">
                      <dt className="text-[11px] font-medium text-ink-muted">Last error</dt>
                      <dd className="mt-0.5 break-words text-xs font-medium text-danger">
                        {telemetry.lastErrorReason}
                      </dd>
                    </div>
                  )}
                </dl>

                {telemetry.bottleneckStatus && (
                  <div
                    role="status"
                    className={`rounded-xl border px-3 py-2 text-xs leading-relaxed ${
                      telemetry.bottleneckLevel === 'warn'
                        ? 'border-warn/30 bg-warn-soft text-ink'
                        : telemetry.bottleneckLevel === 'ok'
                          ? 'border-ok/25 bg-ok-soft text-ink'
                          : 'border-line bg-surface text-ink-secondary'
                    }`}
                  >
                    {telemetry.bottleneckStatus}
                  </div>
                )}

                {cloudPipeSuggested && onBoostToCloudPipe && (
                  <button
                    type="button"
                    onClick={onBoostToCloudPipe}
                    className="fd-btn-cobalt inline-flex min-h-[46px] w-full cursor-pointer items-center justify-center gap-2 px-5 text-xs font-medium"
                  >
                    <Gauge className="h-4 w-4" />
                    Boost Speed (E2EE Cloud Pipe · Port 443)
                  </button>
                )}

                {mode === 'lan' && telemetry.transportEngine === 'webrtc' && (
                  <p className="rounded-xl border border-accent/25 bg-accent-soft px-3 py-2 text-[11px] leading-relaxed text-ink-secondary">
                    Using Direct LAN WebRTC (open <code className="font-mono text-ink">https://&lt;local-ip&gt;:5173</code> for LAN TCP Turbo)
                  </p>
                )}

                {preferredChunkSize !== undefined && onChangeChunkSize && (
                  <div className="space-y-2 border-t border-line pt-3">
                    <div className="flex items-baseline justify-between gap-2">
                      <span className="text-[11px] font-medium text-ink-muted">
                        Preferred chunk size
                      </span>
                      <span className="tabular-nums font-mono text-[11px] text-ink-muted">
                        {chunkSizePreference === 'auto'
                          ? `Auto · ${Math.round(preferredChunkSize / 1024)} KB`
                          : `${Math.round(preferredChunkSize / 1024)} KB`}
                      </span>
                    </div>
                    <div
                      role="group"
                      aria-label="Preferred chunk size"
                      className="grid grid-cols-3 gap-1 rounded-xl bg-surface-subtle p-1 sm:grid-cols-6"
                    >
                      {(['auto', ...CHUNK_SIZE_OPTIONS] as const).map((pref) => {
                        const active = chunkSizePreference === pref;
                        return (
                          <button
                            key={String(pref)}
                            type="button"
                            disabled={chunkSizeDisabled}
                            aria-pressed={active}
                            onClick={() => onChangeChunkSize(pref)}
                            className={`tabular-nums min-h-[44px] cursor-pointer whitespace-nowrap rounded-lg px-2 font-mono text-xs font-semibold transition-colors disabled:cursor-not-allowed disabled:opacity-50 ${
                              active
                                ? 'bg-surface text-accent-text shadow-xs'
                                : 'text-ink-muted hover:text-ink'
                            }`}
                          >
                            {pref === 'auto' ? 'Auto' : `${Math.round(pref / 1024)} KB`}
                          </button>
                        );
                      })}
                    </div>
                    {adaptiveChunkNotice && (
                      <p className="text-[11px] text-warn">{adaptiveChunkNotice}</p>
                    )}
                  </div>
                )}

                {telemetry.transportEngine === 'webrtc' &&
                  orderedChannels !== undefined &&
                  onToggleOrderedChannels && (
                    <div className="space-y-2 border-t border-line pt-3">
                      <div className="flex items-baseline justify-between gap-2">
                        <span className="text-[11px] font-medium text-ink-muted">
                          WebRTC lane ordering
                        </span>
                        <span className="font-mono text-[11px] text-ink-muted">
                          {orderedChannels ? 'Ordered' : 'Unordered'}
                        </span>
                      </div>
                      <div
                        role="group"
                        aria-label="WebRTC lane ordering"
                        className="grid grid-cols-2 gap-1 rounded-xl bg-surface-subtle p-1"
                      >
                        {[
                          { value: true, label: 'Ordered (default)' },
                          { value: false, label: 'Unordered' },
                        ].map((option) => {
                          const active = orderedChannels === option.value;
                          return (
                            <button
                              key={String(option.value)}
                              type="button"
                              disabled={orderedDisabled}
                              aria-pressed={active}
                              onClick={() => onToggleOrderedChannels(option.value)}
                              className={`min-h-[44px] cursor-pointer whitespace-nowrap rounded-lg px-2 text-xs font-semibold transition-colors disabled:cursor-not-allowed disabled:opacity-50 ${
                                active
                                  ? 'bg-surface text-accent-text shadow-xs'
                                  : 'text-ink-muted hover:text-ink'
                              }`}
                            >
                              {option.label}
                            </button>
                          );
                        })}
                      </div>
                    </div>
                  )}

                {routeKind === 'unknown' && telemetry.transportEngine === 'webrtc' && (
                  <p className="border-t border-line pt-3 text-[11px] leading-relaxed text-ink-muted">
                    If a mobile carrier (4G/5G CGNAT) blocks direct peer-to-peer routing, configure <code className="font-mono">VITE_TURN_URL</code> in <code className="font-mono">client/.env</code> to enable an encrypted TURN relay.
                  </p>
                )}

                <div className="border-t border-line pt-3">
                  <div className="mb-2 flex items-baseline justify-between gap-2">
                    <span className="text-[11px] font-medium text-ink-muted">
                      Lane status & buffers
                    </span>
                    <span className="tabular-nums font-mono text-[11px] text-ink-muted">
                      Drained {formatBytes(telemetry.drainedBytes)}
                    </span>
                  </div>
                  {displayLanes.length === 0 ? (
                    <p className="text-xs text-ink-muted">Waiting for data channels…</p>
                  ) : (
                    <ul className="divide-y divide-line">
                      {displayLanes.map((lane) => {
                        const fillRatio = Math.min(
                          1,
                          Math.max(0, lane.bufferedAmount / HIGH_WATER_BYTES),
                        );
                        return (
                          <li key={lane.laneId} className="space-y-1 py-1.5 text-xs">
                            <div className="flex flex-wrap items-center justify-between gap-2">
                              <div className="flex items-center gap-2">
                                <span className="tabular-nums font-mono font-medium text-ink">
                                  Lane {lane.laneId}
                                </span>
                                <span
                                  className={`inline-flex items-center rounded-full px-2 py-0.5 text-[10px] font-semibold capitalize ${getLaneStateStyle(lane.state)}`}
                                >
                                  {lane.state}
                                </span>
                              </div>

                              <div className="flex items-center gap-2.5">
                                <span className="tabular-nums font-mono text-[11px] text-ink-secondary">
                                  {formatSpeed(lane.speedBytesPerSec)}
                                </span>
                                <div
                                  aria-hidden="true"
                                  className="hidden h-1 w-14 overflow-hidden rounded-full bg-surface-subtle sm:block"
                                >
                                  <div
                                    style={{
                                      transform: `scaleX(${fillRatio})`,
                                      transformOrigin: 'left',
                                    }}
                                    className="h-full w-full rounded-full bg-accent transition-transform duration-200 motion-reduce:transition-none"
                                  />
                                </div>
                                <span className="tabular-nums min-w-[3.75rem] text-right font-mono text-ink-secondary">
                                  {formatBytes(lane.bufferedAmount)}
                                </span>
                              </div>
                            </div>
                            {lane.error && (
                              <p className="text-[11px] text-danger">{lane.error}</p>
                            )}
                          </li>
                        );
                      })}
                    </ul>
                  )}
                </div>

                {showBenchmarkSection && (
                  <div className="space-y-3 border-t border-line pt-3">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div>
                        <div className="text-[11px] font-medium text-ink-muted">
                          Link speed test
                        </div>
                        <p className="mt-0.5 text-xs text-ink-secondary">
                          {benchmarkRunning
                            ? 'Streaming 256 MB synthetic data across active lanes…'
                            : 'Measures raw link speed with no disk reads or writes.'}
                        </p>
                      </div>

                      {benchmarkRunning && onStopBenchmark ? (
                        <button
                          type="button"
                          onClick={onStopBenchmark}
                          className="inline-flex min-h-[44px] cursor-pointer items-center gap-1.5 rounded-full border border-danger/30 bg-danger-soft px-4 text-xs font-semibold text-danger transition-opacity hover:opacity-90"
                        >
                          <Square className="h-3.5 w-3.5 fill-current" />
                          Stop Test
                        </button>
                      ) : canRunBenchmark && onRunBenchmark ? (
                        <div className="flex flex-wrap gap-2">
                          <button
                            type="button"
                            onClick={() => onRunBenchmark('webrtc')}
                            className="fd-btn-cobalt inline-flex min-h-[44px] cursor-pointer items-center gap-1.5 px-4 text-xs font-medium"
                          >
                            <Gauge className="h-3.5 w-3.5" />
                            Test WebRTC (256 MB)
                          </button>
                          {cloudPipeAvailable && telemetry.transportEngine !== 'lan-tcp' && (
                            <button
                              type="button"
                              onClick={() => onRunBenchmark('cloud-pipe')}
                              className="inline-flex min-h-[44px] cursor-pointer items-center gap-1.5 rounded-full border border-line bg-surface px-4 text-xs font-semibold text-ink transition-colors hover:border-ink/40 hover:bg-surface-subtle"
                            >
                              <Gauge className="h-3.5 w-3.5" />
                              Test Cloud Pipe (256 MB)
                            </button>
                          )}
                        </div>
                      ) : null}
                    </div>

                    {benchmark && benchmark.status !== 'idle' && (
                      <div className="space-y-2.5">
                        <div className="h-1.5 w-full overflow-hidden rounded-full bg-surface-subtle">
                          <div
                            style={{
                              transform: `scaleX(${benchmarkPercent / 100})`,
                              transformOrigin: 'left',
                            }}
                            className={`h-full w-full rounded-full transition-transform duration-200 motion-reduce:transition-none ${
                              benchmark.status === 'completed'
                                ? 'bg-ok'
                                : benchmark.status === 'error'
                                  ? 'bg-danger'
                                  : 'bg-accent'
                            }`}
                          />
                        </div>

                        <div className="flex flex-wrap items-baseline justify-between gap-2 text-xs">
                          <span className="tabular-nums font-mono font-semibold text-ink">
                            {formatMbps(benchmark.speedMbps)}{' '}
                            <span className="font-normal text-ink-muted">
                              ({formatSpeed(benchmark.speedBytesPerSec)})
                            </span>
                          </span>
                          <span className="tabular-nums font-mono text-[11px] text-ink-muted">
                            {formatBytes(benchmark.bytesTransferred)} /{' '}
                            {formatBytes(benchmark.totalBytes)} ·{' '}
                            {(benchmark.elapsedMs / 1000).toFixed(1)}s
                          </span>
                        </div>

                        {benchmark.laneBreakdown.length > 0 && (
                          <div className="flex flex-wrap gap-1.5">
                            {benchmark.laneBreakdown.map((entry) => (
                              <span
                                key={entry.laneId}
                                className="tabular-nums rounded-full border border-line bg-surface px-2.5 py-0.5 font-mono text-[11px] text-ink-secondary"
                              >
                                Lane {entry.laneId}: {formatBytes(entry.bytes)} ·{' '}
                                {formatMbps(entry.mbps)}
                              </span>
                            ))}
                          </div>
                        )}

                        {benchmark.status === 'error' && benchmark.error && (
                          <p className="text-xs font-medium text-danger">{benchmark.error}</p>
                        )}
                      </div>
                    )}
                  </div>
                )}
              </div>
            </motion.div>
          )}
        </AnimatePresence>
      </div>
    </div>
  );
}
