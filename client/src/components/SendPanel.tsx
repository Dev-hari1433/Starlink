import { useEffect, useRef, useState, type ClipboardEvent, type MouseEvent } from 'react';
import { motion } from 'motion/react';
import {
  ArrowRight,
  Check,
  ClipboardPaste,
  FileText,
  FolderPlus,
  Gauge,
  Pencil,
  Plus,
  RefreshCw,
  Send,
  ShieldCheck,
  Trash2,
  Type,
  Upload,
  X,
  XCircle,
} from 'lucide-react';
import {
  formatTextMeta,
  parseClipboardData,
  readSystemClipboard,
} from '../lib/clipboard.js';
import {
  clearPickerOpened,
  didReloadDuringPicker,
  getDeviceProfile,
  markPickerOpened,
} from '../lib/device-profile.js';
import {
  releaseFileInputLock,
  tryAcquireFileInputLock,
} from '../lib/picker-guard.js';
import { extractDroppedFiles } from '../lib/files.js';
import { formatBytes } from '../lib/format.js';
import { useTransferStore } from '../store/useTransferStore.js';
import { CompletionCard } from './CompletionCard.js';
import { ErrorBanner } from './ErrorBanner.js';
import { FileTypeIcon } from './FileTypeIcon.js';
import { ModeToggle } from './ModeToggle.js';
import { PairingCard } from './PairingCard.js';
import { TelemetryBar } from './TelemetryBar.js';
import { TransferList } from './TransferList.js';
import { TurboToggle } from './TurboToggle.js';

function isEditableElement(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  return (
    tag === 'INPUT' ||
    tag === 'TEXTAREA' ||
    tag === 'SELECT' ||
    target.isContentEditable
  );
}

function stopIdleCameraStreams(): void {
  if (typeof document === 'undefined') return;
  const videos = document.querySelectorAll('video');
  videos.forEach((video) => {
    const stream = video.srcObject;
    if (stream && typeof (stream as MediaStream).getTracks === 'function') {
      for (const track of (stream as MediaStream).getTracks()) {
        try {
          track.stop();
        } catch {
          // Ignore already-stopped track.
        }
      }
      video.srcObject = null;
    }
  });
}

export function SendPanel() {
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const folderInputRef = useRef<HTMLInputElement | null>(null);
  const pasteFallbackRef = useRef<HTMLTextAreaElement | null>(null);
  const composerRef = useRef<HTMLTextAreaElement | null>(null);
  const deviceProfile = useRef(getDeviceProfile()).current;

  const [dragging, setDragging] = useState(false);
  const [composerOpen, setComposerOpen] = useState(false);
  const [composerText, setComposerText] = useState('');
  const [editingNoteId, setEditingNoteId] = useState<string | null>(null);
  const [pasteFallbackOpen, setPasteFallbackOpen] = useState(false);
  const [pasteToast, setPasteToast] = useState<string | null>(null);
  const [pickerReloadRecovered, setPickerReloadRecovered] = useState(() => {
    const reloaded = didReloadDuringPicker();
    if (reloaded) {
      clearPickerOpened();
    }
    return reloaded;
  });

  const mode = useTransferStore((s) => s.mode);
  const transferState = useTransferStore((s) => s.transferState);
  const lastBatchOutcome = useTransferStore((s) => s.lastBatchOutcome);
  const canSend = useTransferStore((s) => s.canSend);
  const canPause = useTransferStore((s) => s.canPause);
  const canResume = useTransferStore((s) => s.canResume);
  const canRetry = useTransferStore((s) => s.canRetry);
  const canCancel = useTransferStore((s) => s.canCancel);
  const canEndSession = useTransferStore((s) => s.canEndSession);
  const isBatchInFlight = useTransferStore((s) => s.isBatchInFlight);
  const role = useTransferStore((s) => s.role);
  const roomId = useTransferStore((s) => s.roomId);
  const shareUrl = useTransferStore((s) => s.shareUrl);
  const expiresAt = useTransferStore((s) => s.expiresAt);
  const pendingApproval = useTransferStore((s) => s.pendingApproval);
  const turboLanes = useTransferStore((s) => s.turboLanes);
  const chunkSizePreference = useTransferStore((s) => s.chunkSizePreference);
  const preferredChunkSize = useTransferStore((s) => s.preferredChunkSize);
  const adaptiveChunkNotice = useTransferStore((s) => s.adaptiveChunkNotice);
  const orderedChannels = useTransferStore((s) => s.orderedChannels);
  const lanTcpEnabled = useTransferStore((s) => s.lanTcpEnabled);
  const compressionEnabled = useTransferStore((s) => s.compressionEnabled);
  const autoSpeedBoost = useTransferStore((s) => s.autoSpeedBoost);
  const cloudPipeAvailable = useTransferStore((s) => s.cloudPipeAvailable);
  const cloudPipeSuggested = useTransferStore((s) => s.cloudPipeSuggested);
  const preferredWanEngine = useTransferStore((s) => s.preferredWanEngine);
  const verifyIntegrity = useTransferStore((s) => s.verifyIntegrity);
  const storageBackend = useTransferStore((s) => s.storageBackend);
  const benchmark = useTransferStore((s) => s.benchmark);
  const security = useTransferStore((s) => s.security);
  const telemetry = useTransferStore((s) => s.telemetry);
  const transfers = useTransferStore((s) => s.transfers);
  const pausedBy = useTransferStore((s) => s.pausedBy);
  const speedUnit = useTransferStore((s) => s.speedUnit);
  const reconnectCountdownSec = useTransferStore((s) => s.reconnectCountdownSec);
  const lastCompletedSummary = useTransferStore((s) => s.lastCompletedSummary);
  const selectedItems = useTransferStore((s) => s.selectedItems);
  const noteCounter = useTransferStore((s) => s.noteCounter);
  const error = useTransferStore((s) => s.error);
  const errorKind = useTransferStore((s) => s.errorKind);
  const notice = useTransferStore((s) => s.notice);

  const setMode = useTransferStore((s) => s.setMode);
  const setTurboLanes = useTransferStore((s) => s.setTurboLanes);
  const setPreferredChunkSize = useTransferStore((s) => s.setPreferredChunkSize);
  const setOrderedChannels = useTransferStore((s) => s.setOrderedChannels);
  const setLanTcpEnabled = useTransferStore((s) => s.setLanTcpEnabled);
  const setCompressionEnabled = useTransferStore((s) => s.setCompressionEnabled);
  const setAutoSpeedBoost = useTransferStore((s) => s.setAutoSpeedBoost);
  const setPreferredWanEngine = useTransferStore((s) => s.setPreferredWanEngine);
  const boostToCloudPipe = useTransferStore((s) => s.boostToCloudPipe);
  const prepare = useTransferStore((s) => s.prepare);
  useEffect(() => prepare(), [prepare]);
  const setVerifyIntegrity = useTransferStore((s) => s.setVerifyIntegrity);
  const runSpeedBenchmark = useTransferStore((s) => s.runSpeedBenchmark);
  const stopSpeedBenchmark = useTransferStore((s) => s.stopSpeedBenchmark);
  const toggleSpeedUnit = useTransferStore((s) => s.toggleSpeedUnit);
  const addFiles = useTransferStore((s) => s.addFiles);
  const addClipboardEntries = useTransferStore((s) => s.addClipboardEntries);
  const addTextNote = useTransferStore((s) => s.addTextNote);
  const updateTextNote = useTransferStore((s) => s.updateTextNote);
  const removeQueueItem = useTransferStore((s) => s.removeQueueItem);
  const clearSelectedFiles = useTransferStore((s) => s.clearSelectedFiles);
  const startSender = useTransferStore((s) => s.startSender);
  const approvePendingConnection = useTransferStore((s) => s.approvePendingConnection);
  const rejectPendingConnection = useTransferStore((s) => s.rejectPendingConnection);
  const switchToInternetMode = useTransferStore((s) => s.switchToInternetMode);
  const sendSelectedFiles = useTransferStore((s) => s.sendSelectedFiles);
  const pauseTransfer = useTransferStore((s) => s.pauseTransfer);
  const resumeTransfer = useTransferStore((s) => s.resumeTransfer);
  const retryReconnect = useTransferStore((s) => s.retryReconnect);
  const cancelTransfer = useTransferStore((s) => s.cancelTransfer);
  const releaseIdleMemory = useTransferStore((s) => s.releaseIdleMemory);
  const reset = useTransferStore((s) => s.reset);

  const showToast = (msg: string) => {
    setPasteToast(msg);
    window.setTimeout(() => {
      setPasteToast((prev) => (prev === msg ? null : prev));
    }, 2400);
  };

  // Global Ctrl+V / Cmd+V capture on Send screen (ignoring typing inside inputs/textareas).
  useEffect(() => {
    const onGlobalPaste = (event: globalThis.ClipboardEvent) => {
      if (isBatchInFlight) return;
      if (isEditableElement(event.target)) return;
      const entries = parseClipboardData(event.clipboardData, noteCounter + 1);
      if (entries.length === 0) return;
      event.preventDefault();
      addClipboardEntries(entries);
      showToast(
        entries.length === 1
          ? entries[0]!.kind === 'text'
            ? 'Pasted text added to queue'
            : entries[0]!.kind === 'image'
              ? 'Pasted screenshot added to queue'
              : `Added ${entries[0]!.file.name}`
          : `Added ${entries.length} pasted items`,
      );
    };
    window.addEventListener('paste', onGlobalPaste);
    return () => window.removeEventListener('paste', onGlobalPaste);
  }, [addClipboardEntries, isBatchInFlight, noteCounter]);

  useEffect(() => {
    if (composerOpen) {
      window.setTimeout(() => composerRef.current?.focus(), 40);
    }
  }, [composerOpen]);

  useEffect(() => {
    if (pasteFallbackOpen) {
      window.setTimeout(() => pasteFallbackRef.current?.focus(), 40);
    }
  }, [pasteFallbackOpen]);

  // Clear picker-open timestamp & mutex lock whenever user returns from the native OS file picker.
  useEffect(() => {
    const clearLocks = () => {
      clearPickerOpened();
      releaseFileInputLock();
    };
    window.addEventListener('focus', clearLocks);
    const fileEl = fileInputRef.current;
    const folderEl = folderInputRef.current;
    fileEl?.addEventListener('cancel', clearLocks);
    folderEl?.addEventListener('cancel', clearLocks);
    return () => {
      window.removeEventListener('focus', clearLocks);
      fileEl?.removeEventListener('cancel', clearLocks);
      folderEl?.removeEventListener('cancel', clearLocks);
    };
  }, []);

  const isSenderActive = role === 'sender' && canEndSession && transferState !== 'error';
  const canSendNow = role === 'sender' && canSend && selectedItems.length > 0;
  const isDone = Boolean(
    role === 'sender' && transferState === 'completed' && lastCompletedSummary,
  );
  const showApproval = Boolean(
    pendingApproval &&
      role === 'sender' &&
      (transferState === 'pairing' || transferState === 'connecting'),
  );
  const showPairing = Boolean(
    role === 'sender' && roomId && shareUrl && transferState === 'pairing' && !showApproval,
  );
  const showDashboard = Boolean(
    role === 'sender' &&
      (isBatchInFlight || (transferState === 'ready' && benchmark.status !== 'idle')),
  );
  const showReconnectingBanner = Boolean(
    role === 'sender' && transferState === 'reconnecting' && canRetry,
  );
  const showErrorBanner = Boolean(error && transferState === 'error');
  const canRunBenchmark = role === 'sender' && transferState === 'ready';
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
    role === 'sender' &&
    lastBatchOutcome === 'cancelled' &&
    (transferState === 'ready' || transferState === 'cancelled');
  const displayNotice =
    !showErrorBanner && !showReconnectingBanner && !isDone
      ? error ?? notice ?? (cancelledReadyState ? 'Transfer cancelled — ready to send again.' : null)
      : null;

  const totalSelectedSize = selectedItems.reduce((sum, item) => sum + item.file.size, 0);

  const prepareMobilePicker = () => {
    if (deviceProfile.isMobile) {
      stopIdleCameraStreams();
      releaseIdleMemory();
    }
    markPickerOpened();
  };

  const triggerFilePicker = (event?: MouseEvent<HTMLButtonElement>) => {
    event?.stopPropagation();
    if (!tryAcquireFileInputLock()) return;
    prepareMobilePicker();
    fileInputRef.current?.click();
  };
  const triggerFolderPicker = (event?: MouseEvent<HTMLButtonElement>) => {
    event?.stopPropagation();
    if (!tryAcquireFileInputLock()) return;
    prepareMobilePicker();
    folderInputRef.current?.click();
  };

  const handlePasteButtonClick = async () => {
    const result = await readSystemClipboard(noteCounter + 1);
    if (result.ok) {
      setPasteFallbackOpen(false);
      addClipboardEntries(result.entries);
      showToast(
        result.entries.length === 1
          ? result.entries[0]!.kind === 'text'
            ? 'Clipboard text added'
            : 'Clipboard image added'
          : `Added ${result.entries.length} clipboard items`,
      );
      return;
    }
    if (result.reason === 'empty') {
      showToast('Clipboard is empty');
      return;
    }
    setPasteFallbackOpen(true);
  };

  const handleFallbackPaste = (event: ClipboardEvent<HTMLTextAreaElement>) => {
    const entries = parseClipboardData(event.clipboardData, noteCounter + 1);
    if (entries.length === 0) return;
    event.preventDefault();
    addClipboardEntries(entries);
    setPasteFallbackOpen(false);
    showToast(
      entries.length === 1
        ? entries[0]!.kind === 'text'
          ? 'Pasted text added'
          : 'Pasted screenshot added'
        : `Added ${entries.length} pasted items`,
    );
  };

  const openNewComposer = () => {
    setEditingNoteId(null);
    setComposerText('');
    setComposerOpen(true);
  };

  const openEditComposer = (id: string, currentText: string) => {
    setEditingNoteId(id);
    setComposerText(currentText);
    setComposerOpen(true);
  };

  const submitComposer = () => {
    if (!composerText.trim() && composerText.length === 0) return;
    if (editingNoteId) {
      updateTextNote(editingNoteId, composerText);
      showToast('Updated text note');
    } else {
      addTextNote(composerText);
      showToast('Text note added to queue');
    }
    setComposerText('');
    setEditingNoteId(null);
    setComposerOpen(false);
  };

  return (
    <motion.div
      data-testid="send-panel"
      data-transfer-state={transferState}
      initial={{ opacity: 0, y: 8 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.22, ease: 'easeOut' }}
      className="grid grid-cols-1 items-start gap-6 lg:grid-cols-[minmax(0,1.32fr)_minmax(340px,0.68fr)] lg:gap-8"
    >
      {/* Hidden pickers shared across stage and rail */}
      <input
        ref={fileInputRef}
        type="file"
        multiple
        className="hidden"
        onChange={(e) => {
          const picked = e.target.files ? Array.from(e.target.files) : [];
          e.target.value = '';
          clearPickerOpened();
          releaseFileInputLock();
          if (picked.length > 0) {
            addFiles(picked);
          }
        }}
      />
      <input
        ref={folderInputRef}
        type="file"
        multiple
        className="hidden"
        {...({ webkitdirectory: '', directory: '' } as React.InputHTMLAttributes<HTMLInputElement>)}
        onChange={(e) => {
          const picked = e.target.files ? Array.from(e.target.files) : [];
          e.target.value = '';
          clearPickerOpened();
          releaseFileInputLock();
          if (picked.length > 0) {
            addFiles(picked);
          }
        }}
      />

      {/* Left Primary Stage */}
      <div className="min-w-0 space-y-5">
        {pickerReloadRecovered && (
          <div
            role="status"
            className="flex items-start justify-between gap-3 rounded-2xl border border-warn/35 bg-warn-soft px-4 py-3.5 text-sm leading-relaxed text-ink"
          >
            <span>
              Your phone reloaded the browser tab while choosing a large file. Close background apps or select the video via your phone&apos;s Files app and try again.
            </span>
            <button
              type="button"
              onClick={() => setPickerReloadRecovered(false)}
              aria-label="Dismiss reload notice"
              className="inline-flex h-11 w-11 shrink-0 cursor-pointer items-center justify-center rounded-xl text-ink-muted hover:bg-surface/60 hover:text-ink"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        )}

        {pasteToast && (
          <div
            role="status"
            className="inline-flex items-center gap-2 rounded-full bg-ink px-3.5 py-2 text-xs font-semibold text-surface shadow-sm"
          >
            <Check className="h-3.5 w-3.5 text-ok" />
            {pasteToast}
          </div>
        )}

        {isDone && lastCompletedSummary ? (
          <div className="space-y-4">
            <CompletionCard
              role="sender"
              summary={lastCompletedSummary}
              routeKind={security.routeKind}
              speedUnit={speedUnit}
              onToggleSpeedUnit={toggleSpeedUnit}
              onSendMore={reset}
              secondaryLabel={canSend ? 'New QR Session' : undefined}
            />

            {/* Keep connected session alive for instant clipboard beaming / additional files */}
            {canSend && (
              <div className="rounded-3xl border border-line bg-surface p-5 sm:p-6">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <h3 className="text-sm font-semibold text-ink">
                      Send more in this session
                    </h3>
                    <p className="mt-0.5 text-xs text-ink-muted">
                      Already connected — paste text, a screenshot, or drop more files without re-scanning.
                    </p>
                  </div>
                </div>
                <div className="mt-4 flex flex-wrap gap-2">
                  <button
                    type="button"
                    onClick={triggerFilePicker}
                    className="inline-flex min-h-[44px] cursor-pointer items-center gap-2 rounded-xl bg-accent px-4 text-xs font-semibold text-accent-ink transition-colors hover:bg-accent-hover"
                  >
                    <Plus className="h-4 w-4" />
                    Choose Files
                  </button>
                  <button
                    type="button"
                    onClick={() => void handlePasteButtonClick()}
                    className="inline-flex min-h-[44px] cursor-pointer items-center gap-2 rounded-xl border border-line bg-surface-inset px-4 text-xs font-semibold text-ink transition-colors hover:border-line-strong hover:bg-surface-subtle"
                  >
                    <ClipboardPaste className="h-4 w-4 text-accent-text" />
                    Paste Clipboard
                  </button>
                  <button
                    type="button"
                    onClick={openNewComposer}
                    className="inline-flex min-h-[44px] cursor-pointer items-center gap-2 rounded-xl border border-line bg-surface-inset px-4 text-xs font-semibold text-ink transition-colors hover:border-line-strong hover:bg-surface-subtle"
                  >
                    <Type className="h-4 w-4 text-ink-secondary" />
                    Type / Paste Text
                  </button>
                </div>
              </div>
            )}
          </div>
        ) : showApproval && pendingApproval ? (
          <div className="fd-stage-shadow overflow-hidden rounded-3xl border border-accent/30 bg-surface p-6 text-center sm:p-10">
            <span className="mx-auto flex h-14 w-14 items-center justify-center rounded-2xl bg-accent-soft text-accent-text">
              <ShieldCheck className="h-7 w-7" strokeWidth={1.8} />
            </span>
            <h2 className="mt-5 text-2xl font-semibold tracking-[-0.025em] text-ink">
              Approve this device?
            </h2>
            <p className="mx-auto mt-2 max-w-sm text-sm leading-relaxed text-ink-secondary">
              Someone entered room <strong className="font-mono text-ink">{pendingApproval.roomId}</strong>. Confirm their screen displays this exact code:
            </p>
            <div className="tabular-nums mt-5 font-mono text-5xl font-semibold tracking-[0.22em] text-ink">
              {pendingApproval.sasCode}
            </div>
            <div className="mt-7 flex flex-col gap-2.5 sm:flex-row sm:justify-center">
              <button
                type="button"
                onClick={approvePendingConnection}
                className="inline-flex min-h-[48px] flex-1 cursor-pointer items-center justify-center gap-2 rounded-xl bg-ok px-6 text-sm font-semibold text-white transition-opacity hover:opacity-90 active:scale-[0.99] dark:text-canvas sm:max-w-xs"
              >
                <Check className="h-4 w-4" />
                Approve Connection (Code: {pendingApproval.sasCode})
              </button>
              <button
                type="button"
                onClick={rejectPendingConnection}
                className="inline-flex min-h-[48px] cursor-pointer items-center justify-center gap-2 rounded-xl border border-line bg-surface-inset px-5 text-sm font-medium text-ink transition-colors hover:border-danger/40 hover:bg-danger-soft hover:text-danger"
              >
                <X className="h-4 w-4" />
                Reject
              </button>
            </div>
          </div>
        ) : showPairing && roomId && shareUrl ? (
          <PairingCard
            roomId={roomId}
            shareUrl={shareUrl}
            expiresAt={expiresAt}
          />
        ) : showDashboard ? (
          <TelemetryBar
            telemetry={telemetry}
            routeKind={security.routeKind}
            role="sender"
            mode={mode}
            transferState={transferState}
            pausedBy={pausedBy}
            canPause={canPause}
            canResume={canResume}
            canCancel={canCancel}
            onPause={pauseTransfer}
            onResume={() => void resumeTransfer()}
            onCancel={cancelTransfer}
            storageBackend={storageBackend}
            speedUnit={speedUnit}
            onToggleSpeedUnit={toggleSpeedUnit}
            benchmark={benchmark}
            canRunBenchmark={canRunBenchmark}
            onRunBenchmark={(engine) => void runSpeedBenchmark(engine)}
            onStopBenchmark={stopSpeedBenchmark}
            cloudPipeAvailable={cloudPipeAvailable}
            cloudPipeSuggested={cloudPipeSuggested}
            onBoostToCloudPipe={() => void boostToCloudPipe()}
            chunkSizePreference={chunkSizePreference}
            preferredChunkSize={preferredChunkSize}
            adaptiveChunkNotice={adaptiveChunkNotice}
            onChangeChunkSize={setPreferredChunkSize}
            chunkSizeDisabled={isBatchInFlight || benchmark.status === 'running'}
            orderedChannels={orderedChannels}
            onToggleOrderedChannels={setOrderedChannels}
            orderedDisabled={isBatchInFlight || benchmark.status === 'running'}
          />
        ) : (
          <div
            onDragOver={(e) => {
              e.preventDefault();
              setDragging(true);
            }}
            onDragLeave={() => setDragging(false)}
            onDrop={(e) => {
              e.preventDefault();
              setDragging(false);
              void extractDroppedFiles(e.dataTransfer).then((dropped) => {
                if (dropped.length > 0) addFiles(dropped);
              });
            }}
            className={`fd-stage-shadow relative flex min-h-[380px] flex-col overflow-hidden rounded-[30px] border-2 border-dashed transition-colors lg:min-h-[540px] ${
              dragging
                ? 'border-accent bg-accent-soft'
                : 'border-line-strong bg-surface hover:border-ink/40'
            }`}
          >
            {/* Clean drafting corner marks */}
            <svg
              aria-hidden="true"
              viewBox="0 0 100 100"
              fill="none"
              preserveAspectRatio="none"
              className="pointer-events-none absolute inset-5 h-[calc(100%-5.5rem)] w-[calc(100%-2.5rem)] stroke-[var(--fd-line-strong)]"
            >
              <path d="M0 4V0h4" vectorEffect="non-scaling-stroke" strokeWidth="1.25" />
              <path d="M96 0h4v4" vectorEffect="non-scaling-stroke" strokeWidth="1.25" />
              <path d="M100 96v4h-4" vectorEffect="non-scaling-stroke" strokeWidth="1.25" />
              <path d="M4 100H0v-4" vectorEffect="non-scaling-stroke" strokeWidth="1.25" />
            </svg>

            <div className="flex flex-1 flex-col items-center justify-center p-8 text-center sm:p-12">
              <motion.span
                animate={{ y: dragging ? -4 : 0, scale: dragging ? 1.06 : 1, rotate: dragging ? 0 : -6 }}
                transition={{ duration: 0.22 }}
                className={`fd-sticker-icon flex h-16 w-16 items-center justify-center rounded-[20px] transition-colors ${
                  dragging
                    ? 'bg-accent text-accent-ink'
                    : 'bg-ink text-canvas'
                }`}
              >
                <Upload className="h-7 w-7" strokeWidth={2} />
              </motion.span>

              <h2 className="mt-7 text-[28px] font-medium leading-[1.08] tracking-[-0.035em] text-ink sm:text-[32px]">
                {dragging ? 'Release to add files' : 'Drop files, screenshots or text'}
              </h2>
              <p className="mt-2.5 max-w-md text-[15px] leading-relaxed text-ink-secondary">
                Press <kbd className="rounded-md border border-line bg-surface-subtle px-1.5 py-0.5 font-mono text-[11px] text-ink">Ctrl+V</kbd> / <kbd className="rounded-md border border-line bg-surface-subtle px-1.5 py-0.5 font-mono text-[11px] text-ink">⌘V</kbd> anytime to beam links, notes, code, screenshots, or copied files straight to the other device.
              </p>

              <div className="mt-8 flex flex-wrap items-center justify-center gap-2.5">
                <button
                  type="button"
                  onClick={triggerFilePicker}
                  className="fd-btn-cobalt group inline-flex min-h-[52px] cursor-pointer items-center gap-2.5 pl-6 pr-2.5 text-[15px] font-medium"
                >
                  <span>Choose Files</span>
                  <span className="flex h-8 w-8 items-center justify-center rounded-full bg-white text-accent transition-transform duration-200 group-hover:rotate-90">
                    <Plus className="h-4 w-4" strokeWidth={2.4} />
                  </span>
                </button>
                <button
                  type="button"
                  onClick={triggerFolderPicker}
                  className="inline-flex min-h-[52px] cursor-pointer items-center gap-2 rounded-full border border-line bg-surface px-5 text-sm font-medium text-ink transition-colors hover:border-ink/50 hover:bg-surface-subtle"
                >
                  <FolderPlus className="h-4 w-4 text-ink-secondary" />
                  Choose Folder
                </button>
                <button
                  type="button"
                  onClick={() => void handlePasteButtonClick()}
                  className="inline-flex min-h-[52px] cursor-pointer items-center gap-2 rounded-full border border-line bg-surface px-5 text-sm font-medium text-ink transition-colors hover:border-ink/50 hover:bg-surface-subtle"
                >
                  <ClipboardPaste className="h-4 w-4 text-accent" />
                  Paste Clipboard
                </button>
                <button
                  type="button"
                  onClick={openNewComposer}
                  className="inline-flex min-h-[52px] cursor-pointer items-center gap-2 rounded-full border border-line bg-surface px-5 text-sm font-medium text-ink transition-colors hover:border-ink/50 hover:bg-surface-subtle"
                >
                  <Type className="h-4 w-4 text-ink-secondary" />
                  Type / Paste Text
                </button>
              </div>
              {deviceProfile.isMobile && (
                <p className="mt-4 max-w-sm text-xs leading-relaxed text-ink-muted">
                  Tip: For very large videos (1 GB+), pick from your phone&apos;s Files app for instant, zero-copy selection.
                </p>
              )}
            </div>

            <div className="grid grid-cols-3 divide-x divide-line border-t border-line bg-surface-inset text-center text-[11px] font-medium text-ink-muted sm:text-xs">
              <div className="px-3 py-3.5">Direct device link</div>
              <div className="px-3 py-3.5">Text, images & files</div>
              <div className="px-3 py-3.5">
                {verifyIntegrity ? 'Verified intact' : 'Integrity check off'}
              </div>
            </div>
          </div>
        )}

        {/* Mobile inline clipboard fallback (shown when browser blocks async clipboard read) */}
        {pasteFallbackOpen && !isBatchInFlight && (
          <div className="rounded-2xl border border-accent/30 bg-surface p-4 shadow-sm">
            <div className="flex items-center justify-between gap-2">
              <span className="text-xs font-semibold text-ink">
                Tap &amp; Paste here (images, links, or text)
              </span>
              <button
                type="button"
                onClick={() => setPasteFallbackOpen(false)}
                aria-label="Close paste box"
                className="inline-flex h-11 w-11 cursor-pointer items-center justify-center rounded-xl text-ink-muted hover:bg-surface-subtle hover:text-ink"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <textarea
              ref={pasteFallbackRef}
              rows={2}
              onPaste={handleFallbackPaste}
              onChange={(e) => {
                if (e.target.value.length > 0) {
                  addTextNote(e.target.value);
                  e.target.value = '';
                  setPasteFallbackOpen(false);
                  showToast('Text added to queue');
                }
              }}
              placeholder="Long-press and tap Paste…"
              className="mt-2 min-h-[56px] w-full rounded-xl border border-line bg-surface-inset p-3 text-sm text-ink placeholder:text-ink-muted focus:border-accent focus:outline-none"
            />
          </div>
        )}

        {/* Compact expandable text / note composer */}
        {composerOpen && !isBatchInFlight && (
          <div className="rounded-2xl border border-line bg-surface p-4 shadow-sm">
            <div className="flex items-center justify-between gap-2">
              <span className="text-xs font-semibold text-ink">
                {editingNoteId ? 'Edit text note' : 'Add text, link, or code snippet'}
              </span>
              <button
                type="button"
                onClick={() => {
                  setComposerOpen(false);
                  setEditingNoteId(null);
                }}
                aria-label="Close text composer"
                className="inline-flex h-11 w-11 cursor-pointer items-center justify-center rounded-xl text-ink-muted hover:bg-surface-subtle hover:text-ink"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <textarea
              ref={composerRef}
              rows={4}
              value={composerText}
              onChange={(e) => setComposerText(e.target.value)}
              onKeyDown={(e) => {
                if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
                  e.preventDefault();
                  submitComposer();
                }
              }}
              placeholder="Type or paste a URL, message, or code block…"
              className="mt-2 w-full rounded-xl border border-line bg-surface-inset p-3 font-mono text-sm text-ink placeholder:font-sans placeholder:text-ink-muted focus:border-accent focus:outline-none"
            />
            <div className="mt-3 flex flex-wrap items-center justify-between gap-2">
              <span className="text-[11px] text-ink-muted">
                {composerText.length.toLocaleString()} chars · Press Ctrl+Enter / ⌘Enter to add
              </span>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => {
                    setComposerOpen(false);
                    setEditingNoteId(null);
                  }}
                  className="inline-flex min-h-[44px] cursor-pointer items-center rounded-xl border border-line bg-surface px-4 text-xs font-semibold text-ink-secondary hover:bg-surface-subtle hover:text-ink"
                >
                  Cancel
                </button>
                <button
                  type="button"
                  disabled={!composerText.trim() && composerText.length === 0}
                  onClick={submitComposer}
                  className="inline-flex min-h-[44px] cursor-pointer items-center gap-1.5 rounded-xl bg-accent px-4 text-xs font-semibold text-accent-ink transition-colors hover:bg-accent-hover disabled:cursor-not-allowed disabled:opacity-50"
                >
                  <Check className="h-4 w-4" />
                  {editingNoteId ? 'Save Changes' : 'Add to Queue'}
                </button>
              </div>
            </div>
          </div>
        )}

        {showErrorBanner && error && (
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

        {role === 'sender' && visibleTransfers.length > 0 && (
          <TransferList
            items={visibleTransfers}
            role="sender"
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
          />
        )}
      </div>

      {/* Right Companion Control & Queue Rail */}
      <aside className="fd-stage-shadow space-y-5 rounded-[28px] border border-line bg-surface p-5 sm:p-6 lg:sticky lg:top-24">
        <ModeToggle mode={mode} disabled={isSenderActive} onChange={setMode} />

        <TurboToggle
          mode={mode}
          lanes={turboLanes}
          maxLanes={deviceProfile.maxLanes}
          chunkSizePreference={chunkSizePreference}
          chunkSize={preferredChunkSize}
          lanTcpEnabled={lanTcpEnabled}
          compressionEnabled={compressionEnabled}
          cloudPipeAvailable={cloudPipeAvailable}
          wanRoute={
            preferredWanEngine === 'cloud-pipe' ? 'relay' : autoSpeedBoost ? 'auto' : 'direct'
          }
          verifyIntegrity={verifyIntegrity}
          disabled={isBatchInFlight || benchmark.status === 'running'}
          sessionActive={isSenderActive}
          onChange={setTurboLanes}
          onChangeChunkSize={setPreferredChunkSize}
          onToggleLanTcp={setLanTcpEnabled}
          onToggleCompression={setCompressionEnabled}
          onChangeWanRoute={(route) => {
            setPreferredWanEngine(route === 'relay' ? 'cloud-pipe' : 'webrtc');
            setAutoSpeedBoost(route === 'auto');
          }}
          onToggleVerifyIntegrity={setVerifyIntegrity}
        />

        {canRunBenchmark && !showDashboard && (
          <button
            type="button"
            onClick={() => void runSpeedBenchmark()}
            className="flex min-h-[44px] w-full cursor-pointer items-center justify-center gap-2 rounded-xl border border-line bg-surface-inset px-4 text-xs font-semibold text-ink-secondary transition-colors hover:border-accent/40 hover:bg-accent-soft hover:text-accent"
          >
            <Gauge className="h-3.5 w-3.5" />
            Run 256 MB Speed Test
          </button>
        )}

        {/* Selected items queue */}
        <div className="space-y-3 border-t border-line pt-5">
          <div className="flex items-center justify-between gap-2">
                <span
                  data-testid="send-queue-label"
                  className="tabular-nums text-xs font-semibold text-ink-muted"
                >
                  {isBatchInFlight
                    ? transferState === 'paused'
                      ? `Paused (${selectedItems.length} in queue)`
                      : transferState === 'reconnecting'
                        ? 'Reconnecting…'
                        : transferState === 'verifying'
                          ? 'Verifying integrity…'
                          : transferState === 'offering'
                            ? 'Waiting for receiver approval…'
                            : `Sending ${selectedItems.length > 0 ? selectedItems.length : transfers.length} item${(selectedItems.length || transfers.length) === 1 ? '' : 's'}…`
                    : selectedItems.length > 0
                      ? `${selectedItems.length} ready (${formatBytes(totalSelectedSize)})`
                      : 'Ready to send'}
                </span>
                {selectedItems.length > 0 && (
                  <div className="flex items-center gap-1">
                    <button
                      type="button"
                      onClick={triggerFilePicker}
                      disabled={isBatchInFlight}
                      className="min-h-[36px] cursor-pointer rounded-lg px-2 text-xs font-medium text-accent-text transition-colors hover:bg-accent-soft disabled:opacity-50"
                    >
                      Add more
                    </button>
                    <button
                      type="button"
                      onClick={clearSelectedFiles}
                      disabled={isBatchInFlight}
                      className="min-h-[36px] cursor-pointer rounded-lg px-2 text-xs font-medium text-ink-muted transition-colors hover:bg-surface-subtle hover:text-ink disabled:opacity-50"
                    >
                      Clear
                    </button>
                  </div>
                )}
          </div>

          {selectedItems.length === 0 ? (
            <ol className="space-y-2.5 text-[13px] text-ink-secondary">
              <li className="flex items-start gap-2.5">
                <span className="mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-surface-subtle font-mono text-[11px] font-semibold text-ink-muted">
                  1
                </span>
                <span>Drop files, paste screenshots, or add text notes.</span>
              </li>
              <li className="flex items-start gap-2.5">
                <span className="mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-surface-subtle font-mono text-[11px] font-semibold text-ink-muted">
                  2
                </span>
                <span>Scan the QR code or share the 6-character code.</span>
              </li>
              <li className="flex items-start gap-2.5">
                <span className="mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-surface-subtle font-mono text-[11px] font-semibold text-ink-muted">
                  3
                </span>
                <span>
                  {verifyIntegrity
                    ? 'Everything sends directly and verifies intact on arrival.'
                    : 'Everything sends directly (integrity check skipped).'}
                </span>
              </li>
            </ol>
          ) : (
            <ul className="max-h-64 divide-y divide-line overflow-y-auto pr-1">
              {selectedItems.map((entry) => {
                const isText = entry.kind === 'text';
                const isImg = entry.kind === 'image' && Boolean(entry.previewUrl);
                const meta = isText ? formatTextMeta(entry.textContent ?? '') : null;

                return (
                  <li
                    key={entry.id}
                    className="flex items-center justify-between gap-2.5 py-2.5 text-sm"
                  >
                    <div className="flex min-w-0 flex-1 items-center gap-2.5">
                      {isImg && entry.previewUrl ? (
                        <img
                          src={entry.previewUrl}
                          alt={entry.file.name}
                          className="h-10 w-10 shrink-0 rounded-lg border border-line object-cover"
                        />
                      ) : isText ? (
                        <span className="fd-sticker-icon flex h-10 w-10 shrink-0 -rotate-2 items-center justify-center rounded-xl bg-accent text-accent-ink">
                          <FileText className="h-4 w-4" />
                        </span>
                      ) : (
                        <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-surface-subtle">
                          <FileTypeIcon
                            name={entry.file.name}
                            mimeType={entry.file.type}
                            className="h-4 w-4 shrink-0"
                          />
                        </span>
                      )}
                      <div className="min-w-0 flex-1">
                        <div className="truncate font-medium text-ink">
                          {isText
                            ? (entry.textContent ?? '').trim().split('\n')[0]?.slice(0, 48) ||
                              entry.file.name
                            : entry.file.name}
                        </div>
                        <div className="tabular-nums font-mono text-[11px] text-ink-muted">
                          {isText && meta
                            ? `${meta.chars.toLocaleString()} chars · ${meta.lines} line${meta.lines === 1 ? '' : 's'}`
                            : formatBytes(entry.file.size)}
                        </div>
                      </div>
                    </div>

                    <div className="flex shrink-0 items-center gap-0.5">
                      {isText && (
                        <button
                          type="button"
                          onClick={() => openEditComposer(entry.id, entry.textContent ?? '')}
                          disabled={isBatchInFlight}
                          aria-label={`Edit ${entry.file.name}`}
                          className="flex h-11 w-11 shrink-0 cursor-pointer items-center justify-center rounded-lg text-ink-muted transition-colors hover:bg-surface-subtle hover:text-ink disabled:opacity-40"
                        >
                          <Pencil className="h-4 w-4" />
                        </button>
                      )}
                      <button
                        type="button"
                        onClick={() => removeQueueItem(entry.id)}
                        disabled={isBatchInFlight}
                        aria-label={`Remove ${entry.file.name}`}
                        className="flex h-11 w-11 shrink-0 cursor-pointer items-center justify-center rounded-lg text-ink-muted transition-colors hover:bg-danger-soft hover:text-danger disabled:opacity-40"
                      >
                        <Trash2 className="h-4 w-4" />
                      </button>
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
        </div>

        {/* Primary CTA anchored cleanly at the bottom of the rail */}
        <div className="space-y-2.5 pt-1">
          {!isSenderActive ? (
            <button
              type="button"
              onClick={() => void startSender()}
              className="fd-btn-cobalt group flex min-h-[56px] w-full cursor-pointer items-center justify-between gap-3 pl-6 pr-2.5 text-[15px] font-medium"
            >
              <span>Create Share Link &amp; QR</span>
              <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-white text-accent transition-transform duration-200 group-hover:translate-x-1">
                <ArrowRight className="h-4 w-4" strokeWidth={2.3} />
              </span>
            </button>
          ) : (
            <>
              {canSend && (!isDone || selectedItems.length > 0) && (
                <button
                  type="button"
                  data-testid="send-items-btn"
                  disabled={!canSendNow}
                  onClick={() => void sendSelectedFiles()}
                  className="fd-btn-cobalt flex min-h-[54px] w-full cursor-pointer items-center justify-center gap-2 px-5 text-[15px] font-medium disabled:cursor-not-allowed disabled:bg-surface-subtle disabled:text-ink-muted disabled:shadow-none"
                >
                  <Send className="h-4 w-4" />
                  {selectedItems.length === 0
                    ? 'Add files, images, or text'
                    : cancelledReadyState
                      ? `Send Again (${selectedItems.length} Item${selectedItems.length === 1 ? '' : 's'})`
                      : `Send ${selectedItems.length} Item${selectedItems.length === 1 ? '' : 's'}`}
                </button>
              )}
              {(transferState === 'pairing' || transferState === 'connecting') && (
                <button
                  type="button"
                  disabled
                  className="flex min-h-[54px] w-full cursor-not-allowed items-center justify-center gap-2 rounded-full border border-line bg-surface-subtle px-5 text-[14px] font-medium text-ink-muted"
                >
                  <RefreshCw className="h-4 w-4 animate-spin text-accent-text" />
                  {selectedItems.length > 0
                    ? `Connecting… (${selectedItems.length} queued)`
                    : 'Connecting securely…'}
                </button>
              )}
              <button
                type="button"
                data-testid="end-session-btn"
                onClick={reset}
                className="flex min-h-[46px] w-full cursor-pointer items-center justify-center gap-1.5 rounded-full border border-line bg-surface-inset px-4 text-sm font-medium text-ink-secondary transition-colors hover:border-danger/40 hover:bg-danger-soft hover:text-danger"
              >
                <XCircle className="h-4 w-4" />
                End Session
              </button>
            </>
          )}
        </div>
      </aside>
    </motion.div>
  );
}
