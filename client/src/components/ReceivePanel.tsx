import { lazy, Suspense, useEffect, useRef, useState, type FormEvent } from 'react';
import { motion } from 'motion/react';
import {
  AlertTriangle,
  Camera,
  Check,
  Clock,
  FileText,
  HardDrive,
  Link2,
  RefreshCw,
  ShieldCheck,
  ShieldOff,
  X,
  XCircle,
  Zap,
} from 'lucide-react';
import { inferItemKind, summarizeOfferByKind } from '../lib/clipboard.js';
import { formatBytes } from '../lib/format.js';
import {
  isValidRoomId,
  normalizeRoomId,
  parsePairingInput,
  type ParsedPairing,
} from '../lib/pairing.js';
import {
  SAFE_MEMORY_LIMIT_BYTES,
  hasFileSystemAccessApi,
  hasServiceWorkerStreamApi,
  isBrowserSecureContext,
} from '../lib/storage/detect.js';
import { useTransferStore } from '../store/useTransferStore.js';
import { CompletionCard } from './CompletionCard.js';
import { ErrorBanner } from './ErrorBanner.js';
import { FileTypeIcon } from './FileTypeIcon.js';
import { ModeToggle } from './ModeToggle.js';
import { TelemetryBar } from './TelemetryBar.js';
import { TransferList } from './TransferList.js';

const QrScannerModal = lazy(() =>
  import('./QrScannerModal.js').then((m) => ({ default: m.QrScannerModal })),
);

interface ReceivePanelProps {
  initialPairing: ParsedPairing | null;
}

export function ReceivePanel({ initialPairing }: ReceivePanelProps) {
  const inputRef = useRef<HTMLInputElement | null>(null);
  const [scannerOpen, setScannerOpen] = useState(false);
  const [quickInput, setQuickInput] = useState(initialPairing?.roomId ?? '');
  const [localError, setLocalError] = useState<string | null>(null);

  const mode = useTransferStore((s) => s.mode);
  const transferState = useTransferStore((s) => s.transferState);
  const lastBatchOutcome = useTransferStore((s) => s.lastBatchOutcome);
  const canPause = useTransferStore((s) => s.canPause);
  const canResume = useTransferStore((s) => s.canResume);
  const canRetry = useTransferStore((s) => s.canRetry);
  const canCancel = useTransferStore((s) => s.canCancel);
  const canEndSession = useTransferStore((s) => s.canEndSession);
  const isBatchInFlight = useTransferStore((s) => s.isBatchInFlight);
  const role = useTransferStore((s) => s.role);
  const localSasCode = useTransferStore((s) => s.localSasCode);
  const senderAway = useTransferStore((s) => s.senderAway);
  const storageBackend = useTransferStore((s) => s.storageBackend);
  const tempStorageBytes = useTransferStore((s) => s.tempStorageBytes);
  const storageStatusNote = useTransferStore((s) => s.storageStatusNote);
  const security = useTransferStore((s) => s.security);
  const telemetry = useTransferStore((s) => s.telemetry);
  const benchmark = useTransferStore((s) => s.benchmark);
  const pendingOffer = useTransferStore((s) => s.pendingOffer);
  const transfers = useTransferStore((s) => s.transfers);
  const receivedClearedAll = useTransferStore((s) => s.receivedClearedAll);
  const pausedBy = useTransferStore((s) => s.pausedBy);
  const speedUnit = useTransferStore((s) => s.speedUnit);
  const reconnectCountdownSec = useTransferStore((s) => s.reconnectCountdownSec);
  const lastCompletedSummary = useTransferStore((s) => s.lastCompletedSummary);
  const error = useTransferStore((s) => s.error);
  const errorKind = useTransferStore((s) => s.errorKind);
  const notice = useTransferStore((s) => s.notice);

  const setMode = useTransferStore((s) => s.setMode);
  const toggleSpeedUnit = useTransferStore((s) => s.toggleSpeedUnit);
  const connectWithPairingTarget = useTransferStore((s) => s.connectWithPairingTarget);
  const switchToInternetMode = useTransferStore((s) => s.switchToInternetMode);
  const acceptOffer = useTransferStore((s) => s.acceptOffer);
  const declineOffer = useTransferStore((s) => s.declineOffer);
  const pauseTransfer = useTransferStore((s) => s.pauseTransfer);
  const resumeTransfer = useTransferStore((s) => s.resumeTransfer);
  const retryReconnect = useTransferStore((s) => s.retryReconnect);
  const cancelTransfer = useTransferStore((s) => s.cancelTransfer);
  const markFileSaved = useTransferStore((s) => s.markFileSaved);
  const saveAllFiles = useTransferStore((s) => s.saveAllFiles);
  const saveAllAsZip = useTransferStore((s) => s.saveAllAsZip);
  const deleteReceivedItem = useTransferStore((s) => s.deleteReceivedItem);
  const disconnect = useTransferStore((s) => s.disconnect);
  const reset = useTransferStore((s) => s.reset);

  useEffect(() => {
    if (!initialPairing) return;
    setQuickInput(initialPairing.roomId);
    if (initialPairing.modeExplicit) {
      setMode(initialPairing.mode);
    }
  }, [initialPairing, setMode]);

  const isReceiverActive = role === 'receiver' && canEndSession && transferState !== 'error';
  const isDone = Boolean(
    role === 'receiver' && transferState === 'completed' && lastCompletedSummary,
  );
  const showOffer = Boolean(
    role === 'receiver' && pendingOffer && transferState === 'offering',
  );
  const offerSummary = showOffer && pendingOffer ? summarizeOfferByKind(pendingOffer.files) : null;
  const showDashboard = Boolean(
    role === 'receiver' &&
      !showOffer &&
      (isBatchInFlight || (transferState === 'ready' && benchmark.status !== 'idle')),
  );
  const showReconnectingBanner = Boolean(
    role === 'receiver' && transferState === 'reconnecting' && canRetry,
  );
  const showErrorBanner = Boolean(
    error && (transferState === 'error' || (errorKind === 'save-failed' && transferState === 'ready')),
  );
  const visibleTransfers = transfers.filter((item) => {
    if (
      (transferState === 'paused' ||
        transferState === 'reconnecting' ||
        transferState === 'transferring' ||
        transferState === 'ready' ||
        transferState === 'cancelled') &&
      (item.status === 'cancelled' || item.status === 'declined')
    ) {
      return false;
    }
    return true;
  });
  const cancelledReadyState =
    role === 'receiver' &&
    lastBatchOutcome === 'cancelled' &&
    (transferState === 'ready' || transferState === 'cancelled');
  const displayNotice =
    !showErrorBanner && !showReconnectingBanner && !isDone
      ? notice ?? (cancelledReadyState ? 'Transfer cancelled — waiting for sender.' : null)
      : null;

  const isInsecure = typeof window !== 'undefined' && !isBrowserSecureContext();
  const canStreamToDisk =
    hasFileSystemAccessApi() ||
    storageBackend === 'fsa' ||
    storageBackend === 'opfs' ||
    storageBackend === 'sw-stream' ||
    hasServiceWorkerStreamApi();
  const exceedsSafeMemoryLimit =
    pendingOffer !== null &&
    pendingOffer.totalSize > SAFE_MEMORY_LIMIT_BYTES &&
    (isInsecure || (!canStreamToDisk && storageBackend === 'memory'));
  const showOfferBlockReason = pendingOffer?.storageBlockedReason ?? null;
  const hideDuplicateErrorBanner =
    Boolean(showOfferBlockReason && (!error || error === showOfferBlockReason)) ||
    Boolean(exceedsSafeMemoryLimit && error && /HTTPS|disk streaming|temp storage/i.test(error));

  const launchPairing = (pairing: ParsedPairing) => {
    setLocalError(null);
    setQuickInput(pairing.roomId);
    const effectiveMode = pairing.modeExplicit ? pairing.mode : mode;
    if (pairing.modeExplicit) {
      setMode(pairing.mode);
    }
    void connectWithPairingTarget({
      roomId: pairing.roomId,
      secret: pairing.secret,
      mode: effectiveMode,
    });
  };

  const handleQrDetected = (pairing: ParsedPairing) => {
    setScannerOpen(false);
    launchPairing(pairing);
  };

  const handleQuickInputChange = (value: string) => {
    setLocalError(null);
    setQuickInput(value);
    const parsed = parsePairingInput(value);
    // Auto-connect immediately when a full share link (with or without #secret) is pasted.
    if (parsed && parsed.secret) {
      launchPairing(parsed);
    }
  };

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault();
    setLocalError(null);

    const parsed = parsePairingInput(quickInput);
    if (parsed) {
      launchPairing(parsed);
      return;
    }

    const normalized = normalizeRoomId(quickInput);
    if (!normalized) {
      setLocalError('Paste a share link or enter the 6-character code from the sender.');
      return;
    }
    if (!isValidRoomId(normalized)) {
      setLocalError(
        'Enter a valid 6-character room code (no 0/O or 1/I/l), or paste the full share link.',
      );
      return;
    }
    void connectWithPairingTarget({ roomId: normalized, secret: null, mode });
  };

  return (
    <motion.div
      data-testid="receive-panel"
      data-transfer-state={transferState}
      initial={{ opacity: 0, y: 8 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.22, ease: 'easeOut' }}
      className="grid grid-cols-1 items-start gap-6 lg:grid-cols-[minmax(0,1.32fr)_minmax(340px,0.68fr)] lg:gap-8"
    >
      {/* Left Primary Stage */}
      <div className="min-w-0 space-y-5">
        {isDone && lastCompletedSummary ? (
          <CompletionCard
            role="receiver"
            summary={lastCompletedSummary}
            routeKind={security.routeKind}
            speedUnit={speedUnit}
            onToggleSpeedUnit={toggleSpeedUnit}
            onSendMore={reset}
          />
        ) : showOffer && pendingOffer ? (
          <motion.div
            initial={{ opacity: 0, y: 10 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ duration: 0.22, ease: 'easeOut' }}
            className="fd-stage-shadow overflow-hidden rounded-[28px] border border-line bg-surface"
          >
            <div className="p-6 sm:p-8">
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div>
                  <h2 className="text-2xl font-semibold tracking-[-0.025em] text-ink">
                    Accept {offerSummary?.label ?? `${pendingOffer.files.length} item${pendingOffer.files.length === 1 ? '' : 's'}`}?
                  </h2>
                  <p className="mt-1.5 text-sm text-ink-secondary">
                    {formatBytes(pendingOffer.totalSize)} total —{' '}
                    {storageBackend === 'fsa'
                      ? 'you will pick where to save directly on your device'
                      : storageBackend === 'opfs'
                        ? 'streams directly to your device storage'
                        : storageBackend === 'sw-stream'
                          ? 'streams directly to your Downloads folder'
                          : isInsecure && pendingOffer.totalSize > SAFE_MEMORY_LIMIT_BYTES
                            ? 'open over HTTPS to stream files over 500 MB directly to disk'
                            : 'stored temporarily in your browser memory'}
                    {pendingOffer.verifyIntegrity === false ? ' without integrity check.' : '.'}
                  </p>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  {pendingOffer.turboLanes > 1 && (
                    <span className="inline-flex items-center gap-1 rounded-full bg-accent-soft px-3 py-1 text-xs font-semibold text-accent-text">
                      <Zap className="h-3.5 w-3.5" />
                      {pendingOffer.turboLanes} lanes
                    </span>
                  )}
                  {pendingOffer.verifyIntegrity === false && (
                    <span className="inline-flex items-center gap-1 rounded-full bg-surface-subtle px-3 py-1 text-xs font-medium text-ink-secondary">
                      <ShieldOff className="h-3.5 w-3.5" />
                      Integrity skipped
                    </span>
                  )}
                </div>
              </div>

              {pendingOffer.storageWarning && (
                <div
                  role="alert"
                  className="mt-5 flex items-start gap-2.5 rounded-xl border border-danger/25 bg-danger-soft px-4 py-3 text-xs leading-relaxed text-ink"
                >
                  <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-danger" />
                  <span>{pendingOffer.storageWarning}</span>
                </div>
              )}

              {(showOfferBlockReason || exceedsSafeMemoryLimit) && (
                <div
                  role="alert"
                  className="mt-5 flex items-start gap-2.5 rounded-xl border border-danger/30 bg-danger-soft px-4 py-3 text-xs leading-relaxed text-ink"
                >
                  <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-danger" />
                  <span>
                    {showOfferBlockReason ??
                      (isInsecure
                        ? `This page is open over insecure HTTP (${typeof window !== 'undefined' ? `http://${window.location.host}` : 'plain HTTP'}), which disables browser disk streaming. Open the https:// link (via npm run dev:https or your HTTPS domain) to receive files over 500 MB.`
                        : 'Private/Incognito browsing or strict site-storage settings blocked browser temp storage.')}
                  </span>
                </div>
              )}

              <ul className="mt-6 max-h-60 divide-y divide-line overflow-y-auto rounded-2xl border border-line bg-surface-inset">
                {pendingOffer.files.map((file) => {
                  const kind = inferItemKind(file.type, file.name, file.kind);
                  return (
                    <li
                      key={file.id}
                      className="flex items-center justify-between gap-3 px-4 py-3 text-sm"
                    >
                      <div className="flex min-w-0 items-center gap-3">
                        {kind === 'text' ? (
                          <FileText className="h-4 w-4 shrink-0 text-accent" />
                        ) : (
                          <FileTypeIcon name={file.name} mimeType={file.type} className="h-4 w-4 shrink-0" />
                        )}
                        <span className="truncate font-medium text-ink">
                          {kind === 'text' ? 'Text note' : kind === 'image' ? file.name : file.name}
                        </span>
                      </div>
                      <span className="tabular-nums shrink-0 font-mono text-xs text-ink-muted">
                        {kind === 'text' ? 'Text' : kind === 'image' ? 'Image' : ''}
                        {kind !== 'file' ? ' · ' : ''}
                        {formatBytes(file.size)}
                      </span>
                    </li>
                  );
                })}
              </ul>

              <div className="mt-6 flex flex-col gap-2.5 sm:flex-row">
                <button
                  type="button"
                  disabled={Boolean(pendingOffer.storageBlockedReason || exceedsSafeMemoryLimit)}
                  onClick={() => void acceptOffer()}
                  className="fd-btn-cobalt group flex min-h-[54px] flex-1 cursor-pointer items-center justify-between gap-2 pl-6 pr-2.5 text-[15px] font-medium disabled:cursor-not-allowed disabled:opacity-45 disabled:shadow-none"
                >
                  <span>Accept &amp; Save</span>
                  <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-white text-accent">
                    <Check className="h-4 w-4" strokeWidth={2.4} />
                  </span>
                </button>
                <button
                  type="button"
                  onClick={declineOffer}
                  className="flex min-h-[54px] flex-1 cursor-pointer items-center justify-center gap-2 rounded-full border border-line bg-surface-inset px-5 text-sm font-medium text-ink transition-colors hover:border-danger/40 hover:bg-danger-soft hover:text-danger"
                >
                  <X className="h-4 w-4" />
                  Decline
                </button>
              </div>
            </div>
          </motion.div>
        ) : showDashboard ? (
          <TelemetryBar
            telemetry={telemetry}
            routeKind={security.routeKind}
            role="receiver"
            mode={mode}
            transferState={transferState}
            pausedBy={pausedBy}
            canPause={canPause}
            canResume={canResume}
            canCancel={canCancel}
            onPause={pauseTransfer}
            onResume={() => void resumeTransfer()}
            onCancel={cancelTransfer}
            speedUnit={speedUnit}
            onToggleSpeedUnit={toggleSpeedUnit}
            storageBackend={storageBackend}
            showStorage
            benchmark={benchmark}
            canRunBenchmark={false}
          />
        ) : !isReceiverActive ? (
          <div className="fd-stage-shadow flex min-h-[380px] flex-col overflow-hidden rounded-[30px] border border-line bg-surface lg:min-h-[504px]">
            <div className="flex flex-1 flex-col items-center justify-center p-8 text-center sm:p-12">
              {/* Tactile viewfinder sticker motif */}
              <div className="fd-sticker-icon relative flex h-24 w-24 -rotate-3 items-center justify-center rounded-[26px] bg-ink text-canvas">
                <svg
                  aria-hidden="true"
                  viewBox="0 0 96 96"
                  fill="none"
                  className="pointer-events-none absolute inset-0 h-full w-full stroke-current opacity-60"
                  strokeWidth="2.4"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                >
                  <path d="M18 32V22a4 4 0 0 1 4-4h10" />
                  <path d="M64 18h10a4 4 0 0 1 4 4v10" />
                  <path d="M78 64v10a4 4 0 0 1-4 4H64" />
                  <path d="M32 78H22a4 4 0 0 1-4-4V64" />
                </svg>
                <Camera className="h-9 w-9 text-canvas" strokeWidth={1.8} />
              </div>

              <h2 className="mt-7 text-[28px] font-medium tracking-[-0.035em] text-ink sm:text-[32px]">
                Scan the sender&apos;s QR code
              </h2>
              <p className="mt-2.5 max-w-sm text-[15px] leading-relaxed text-ink-secondary">
                Point your camera at the screen to connect automatically — no typing required.
              </p>

              <button
                type="button"
                onClick={() => setScannerOpen(true)}
                className="fd-btn-cobalt group mt-8 inline-flex min-h-[54px] w-full cursor-pointer items-center justify-center gap-3 pl-7 pr-2.5 text-[15px] font-medium sm:w-auto"
              >
                <span>Scan QR Code</span>
                <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-white text-accent transition-transform duration-200 group-hover:scale-105">
                  <Camera className="h-4 w-4" strokeWidth={2.2} />
                </span>
              </button>
            </div>

            <div className="grid grid-cols-3 divide-x divide-line border-t border-line bg-surface-inset text-center text-[11px] font-medium text-ink-muted sm:text-xs">
              <div className="px-3 py-3.5">Camera or link</div>
              <div className="px-3 py-3.5">Ask before saving</div>
              <div className="px-3 py-3.5">No app install</div>
            </div>
          </div>
        ) : (
          <div className="fd-stage-shadow flex min-h-[260px] flex-col items-center justify-center rounded-3xl border border-line bg-surface p-8 text-center">
            <span className="inline-flex items-center gap-2 rounded-full bg-accent-soft px-3.5 py-1.5 text-xs font-semibold text-accent-text">
              {senderAway ? (
                <Clock className="h-3.5 w-3.5 text-warn" />
              ) : (
                <span className="relative flex h-2 w-2">
                  <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-accent opacity-65" />
                  <span className="relative inline-flex h-2 w-2 rounded-full bg-accent" />
                </span>
              )}
              {senderAway
                ? 'Waiting for sender to return…'
                : localSasCode && (transferState === 'pairing' || transferState === 'connecting')
                  ? 'Confirm code on sender screen'
                  : transferState === 'ready' || transferState === 'cancelled'
                    ? 'Connected — waiting for files'
                    : 'Connecting securely…'}
            </span>
            {localSasCode && (transferState === 'pairing' || transferState === 'connecting') ? (
              <>
                <p className="tabular-nums mt-5 font-mono text-5xl font-semibold tracking-[0.22em] text-ink">
                  {localSasCode}
                </p>
                <p className="mt-3 max-w-sm text-sm text-ink-secondary">
                  Ask the sender to tap <strong className="font-semibold text-ink">Approve Connection</strong> if their screen shows this exact 4-digit code.
                </p>
              </>
            ) : (
              <>
                <p className="tabular-nums mt-4 font-mono text-2xl font-semibold tracking-[0.2em] text-ink">
                  {quickInput.toUpperCase()}
                </p>
                <p className="mt-2 max-w-sm text-sm text-ink-secondary">
                  {senderAway
                    ? 'The sender temporarily switched apps or lost signal. Keeping this room open for up to 60 seconds.'
                    : transferState === 'ready' || transferState === 'cancelled'
                      ? 'As soon as the sender starts the transfer, you will confirm before anything saves.'
                      : 'Establishing your private device-to-device link.'}
                </p>
              </>
            )}
          </div>
        )}

        {showErrorBanner && error && !hideDuplicateErrorBanner && (
          <ErrorBanner
            message={error}
            errorKind={errorKind}
            onSwitchToInternet={() => void switchToInternetMode()}
            onStartOver={reset}
          />
        )}

        {showReconnectingBanner && (
          <div
            data-testid="reconnecting-banner"
            role="status"
            className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-warn/30 bg-warn-soft px-5 py-4 text-sm text-ink"
          >
            <span className="font-medium">
              Connection interrupted — attempting to resume automatically
              {reconnectCountdownSec !== null ? ` (${reconnectCountdownSec}s)` : '…'}
            </span>
            <button
              type="button"
              data-testid="retry-now-btn"
              onClick={retryReconnect}
              className="inline-flex min-h-[44px] cursor-pointer items-center gap-1.5 rounded-xl bg-warn px-4 text-xs font-semibold text-white transition-opacity hover:opacity-90 dark:text-canvas"
            >
              <RefreshCw className="h-3.5 w-3.5" />
              Retry Now
            </button>
          </div>
        )}

        {displayNotice && (
          <div
            role="status"
            className="rounded-xl border border-line bg-surface-inset px-4 py-3 text-sm text-ink-secondary"
          >
            {displayNotice}
          </div>
        )}

        {(storageStatusNote || tempStorageBytes > 0) && (
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-line bg-surface-inset px-4 py-2.5 text-xs text-ink-secondary">
            <span>{storageStatusNote ?? 'Temporary disk buffer active'}</span>
            {tempStorageBytes > 0 && (
              <span className="tabular-nums font-mono text-[11px] text-ink-muted">
                Temp space in use: {formatBytes(tempStorageBytes)}
              </span>
            )}
          </div>
        )}

        {role === 'receiver' && (visibleTransfers.length > 0 || receivedClearedAll) && (
          <TransferList
            items={visibleTransfers}
            role="receiver"
            showClearedEmpty={receivedClearedAll}
            transferState={transferState}
            batchActive={isBatchInFlight}
            canPause={canPause}
            canResume={canResume}
            canCancel={canCancel}
            showBatchControls={!showDashboard}
            speedUnit={speedUnit}
            onPause={pauseTransfer}
            onResume={() => void resumeTransfer()}
            onCancel={cancelTransfer}
            onDownload={markFileSaved}
            onSaveAll={saveAllFiles}
            onSaveAllAsZip={saveAllAsZip}
            onDeleteItem={deleteReceivedItem}
          />
        )}
      </div>

      {/* Right Companion Pairing Rail */}
      <aside className="fd-stage-shadow space-y-5 rounded-[28px] border border-line bg-surface p-5 sm:p-6 lg:sticky lg:top-24">
        {!isReceiverActive ? (
          <form onSubmit={handleSubmit} className="space-y-5">
            <div>
              <h3 className="text-base font-semibold tracking-[-0.015em] text-ink">
                Or enter 6-character code / paste link
              </h3>
              <p className="mt-1 text-xs leading-relaxed text-ink-muted">
                No long passcode needed — just type the 6-character room code or paste the link.
              </p>
            </div>

            <div className="space-y-3">
              <label className="block space-y-1.5">
                <span className="sr-only">Share link or 6-character code</span>
                <input
                  ref={inputRef}
                  type="text"
                  autoComplete="off"
                  spellCheck={false}
                  placeholder="7WJLK9 or paste share link"
                  value={quickInput}
                  onChange={(e) => handleQuickInputChange(e.target.value)}
                  className="min-h-[48px] w-full rounded-xl border border-line bg-surface-inset px-4 font-mono text-sm text-ink placeholder:font-sans placeholder:text-ink-muted focus:border-accent focus:bg-surface focus:outline-none"
                  required
                />
              </label>

              {localError && (
                <p className="text-xs font-medium text-danger">{localError}</p>
              )}
            </div>

            <ModeToggle mode={mode} onChange={setMode} />

            <button
              type="submit"
              className="fd-btn-ink flex min-h-[52px] w-full cursor-pointer items-center justify-center gap-2 px-5 text-[15px] font-medium"
            >
              <Link2 className="h-4 w-4" />
              Connect to Sender
            </button>

            <div className="space-y-2.5 border-t border-line pt-5 text-xs text-ink-secondary">
              <div className="flex items-start gap-2.5">
                <ShieldCheck className="mt-0.5 h-4 w-4 shrink-0 text-ok" />
                <span>Files are checked byte-for-byte on arrival when enabled by the sender.</span>
              </div>
              <div className="flex items-start gap-2.5">
                <HardDrive className="mt-0.5 h-4 w-4 shrink-0 text-accent" />
                <span>
                  {storageBackend === 'fsa'
                    ? 'Large files stream straight to disk on this browser.'
                    : storageBackend === 'opfs'
                      ? 'Large files stream directly to device storage.'
                      : storageBackend === 'sw-stream'
                        ? 'Large files stream straight to your Downloads folder.'
                        : 'Files buffer temporarily in browser memory.'}
                </span>
              </div>
            </div>
          </form>
        ) : (
          <div className="space-y-5">
            <div>
              <div className="text-xs font-medium text-ink-muted">Active session</div>
              <div className="tabular-nums mt-1 font-mono text-2xl font-semibold tracking-[0.18em] text-ink">
                {quickInput.toUpperCase()}
              </div>
            </div>

            <div className="space-y-2.5 border-t border-line pt-5 text-[13px] text-ink-secondary">
              <div className="flex items-start gap-2.5">
                <ShieldCheck className="mt-0.5 h-4 w-4 shrink-0 text-ok" />
                <span>End-to-end encrypted directly between devices.</span>
              </div>
              <div className="flex items-start gap-2.5">
                <HardDrive className="mt-0.5 h-4 w-4 shrink-0 text-accent" />
                <span>
                  {storageBackend === 'fsa'
                    ? 'Saving directly to your chosen folder or file.'
                    : storageBackend === 'opfs'
                      ? 'Buffering safely to disk with automatic cleanup.'
                      : storageBackend === 'sw-stream'
                        ? 'Streaming straight to your Downloads folder.'
                        : 'Using browser memory fallback.'}
                </span>
              </div>
            </div>

            <button
              type="button"
              data-testid="end-session-btn"
              onClick={disconnect}
              className="flex min-h-[46px] w-full cursor-pointer items-center justify-center gap-1.5 rounded-full border border-line bg-surface-inset px-4 text-sm font-medium text-ink-secondary transition-colors hover:border-danger/40 hover:bg-danger-soft hover:text-danger"
            >
              <XCircle className="h-4 w-4" />
              End Session
            </button>
          </div>
        )}

        {!isReceiverActive && transfers.some((t) => Boolean(t.downloadUrl)) && (
          <button
            type="button"
            onClick={reset}
            className="min-h-[44px] w-full cursor-pointer rounded-xl border border-line bg-surface-inset px-4 text-xs font-semibold text-ink-secondary transition-colors hover:bg-surface-subtle hover:text-ink"
          >
            Clear Completed Downloads
          </button>
        )}
      </aside>

      {scannerOpen && (
        <Suspense fallback={null}>
          <QrScannerModal
            open={scannerOpen}
            onClose={() => setScannerOpen(false)}
            onDetected={handleQrDetected}
            onEnterCodeInstead={() => {
              window.setTimeout(() => inputRef.current?.focus(), 60);
            }}
          />
        </Suspense>
      )}
    </motion.div>
  );
}
