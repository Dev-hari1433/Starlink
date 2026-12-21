import { useEffect, useMemo, useState } from 'react';
import {
  AlertCircle,
  Ban,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  Copy,
  Download,
  ExternalLink,
  FileArchive,
  FileText,
  List,
  Pause,
  Play,
  Search,
  ShieldCheck,
  ShieldOff,
  Trash2,
  X,
} from 'lucide-react';
import {
  canCopyImageToClipboard,
  copyImageBlob,
  copyTextWithFallback,
  extractSingleHttpUrl,
  formatTextMeta,
  inferItemKind,
} from '../lib/clipboard.js';
import { formatBytes, formatSpeed } from '../lib/format.js';
import { formatEta, formatMbps } from '../lib/telemetry.js';
import type { SpeedUnit } from '../store/useTransferStore.js';
import type { TransferItem, TransferState } from '../types/transfer.js';
import { FileTypeIcon } from './FileTypeIcon.js';

export interface TransferListProps {
  items: TransferItem[];
  batchActive: boolean;
  transferState?: TransferState;
  paused?: boolean;
  canPause?: boolean;
  canResume?: boolean;
  canCancel?: boolean;
  showBatchControls?: boolean;
  speedUnit: SpeedUnit;
  role?: 'sender' | 'receiver';
  showClearedEmpty?: boolean;
  onPause?: () => void;
  onResume?: () => void;
  onCancel?: () => void;
  onDownload?: (fileId: string) => void;
  onSaveAll?: () => void;
  onSaveAllAsZip?: () => Promise<void> | void;
  zipPreparing?: boolean;
  onDeleteItem?: (fileId: string) => void;
  onDeleteTemp?: (fileId: string) => void;
}

const MAX_ACTIVE_ROWS = 4;
const MAX_RECENT_COMPLETED_ROWS = 8;
const PAGE_SIZE = 50;

function isActiveStatus(status: TransferItem['status']): boolean {
  return (
    status === 'transferring' ||
    status === 'verifying' ||
    status === 'paused' ||
    status === 'failed' ||
    status === 'awaiting-acceptance'
  );
}

function getDeleteTooltip(item: TransferItem): string {
  if (item.storageBackend === 'fsa' || item.savedDirectly) {
    return 'Remove from list';
  }
  return 'Delete received item';
}

function TextClipboardRow({
  item,
  role,
  onDownload,
  onDelete,
}: {
  item: TransferItem;
  role?: 'sender' | 'receiver';
  onDownload?: (fileId: string) => void;
  onDelete?: (fileId: string) => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const [copied, setCopied] = useState(false);
  const text = item.textContent ?? '';
  const meta = formatTextMeta(text);
  const singleUrl = extractSingleHttpUrl(text);
  const isLong = meta.lines > 6 || meta.chars > 320;
  const deleteTitle = getDeleteTooltip(item);

  const handleCopy = async () => {
    if (!text) return;
    const ok = await copyTextWithFallback(text);
    if (ok) {
      setCopied(true);
      window.setTimeout(() => setCopied(false), 2000);
    }
  };

  return (
    <li className="space-y-3 p-4">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2.5">
          <span className="fd-sticker-icon flex h-10 w-10 shrink-0 -rotate-3 items-center justify-center rounded-xl bg-accent text-accent-ink">
            <FileText className="h-4 w-4" />
          </span>
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <span className="truncate text-sm font-semibold text-ink">
                {singleUrl ? 'Shared link' : 'Text note'}
              </span>
              {item.hashScheme === 'transport-only' ? (
                <span className="inline-flex items-center gap-1 rounded-full bg-ok-soft px-2 py-0.5 text-[11px] font-semibold text-ok">
                  <ShieldCheck className="h-3 w-3" />
                  Verified (Encrypted Transport)
                </span>
              ) : item.sha256Verified ? (
                <span
                  title={item.sha256 ? `SHA-256: ${item.sha256}` : undefined}
                  className="inline-flex items-center gap-1 rounded-full bg-ok-soft px-2 py-0.5 text-[11px] font-semibold text-ok"
                >
                  <ShieldCheck className="h-3 w-3" />
                  Verified
                </span>
              ) : null}
              {item.verificationSkipped && (
                <span className="inline-flex items-center gap-1 rounded-full bg-surface-subtle px-2 py-0.5 text-[11px] font-medium text-ink-secondary">
                  <ShieldOff className="h-3 w-3" />
                  Integrity skipped
                </span>
              )}
            </div>
            <div className="mt-0.5 text-xs text-ink-muted">
              {meta.chars > 0 ? `${meta.chars.toLocaleString()} chars · ${meta.lines} line${meta.lines === 1 ? '' : 's'}` : formatBytes(item.size)}
            </div>
          </div>
        </div>
      </div>

      {text && (
        <div className="rounded-xl border border-line bg-surface-inset p-3.5">
          <pre
            className={`whitespace-pre-wrap break-words text-sm leading-relaxed text-ink ${
              meta.isMultilineCode ? 'font-mono text-xs' : 'font-sans'
            } ${!expanded && isLong ? 'line-clamp-6' : ''}`}
          >
            {text}
          </pre>
          {isLong && (
            <button
              type="button"
              onClick={() => setExpanded((prev) => !prev)}
              className="mt-2 inline-flex min-h-[36px] cursor-pointer items-center gap-1 text-xs font-semibold text-accent-text hover:underline"
            >
              {expanded ? (
                <>
                  <ChevronUp className="h-3.5 w-3.5" />
                  Collapse
                </>
              ) : (
                <>
                  <ChevronDown className="h-3.5 w-3.5" />
                  Expand full text
                </>
              )}
            </button>
          )}
        </div>
      )}

      <div className="flex flex-wrap items-center justify-end gap-2">
        {text && (
          <button
            type="button"
            onClick={() => void handleCopy()}
            className="fd-btn-cobalt inline-flex min-h-[44px] cursor-pointer items-center gap-1.5 px-5 text-xs font-medium"
          >
            {copied ? (
              <>
                <Check className="h-3.5 w-3.5" />
                Copied!
              </>
            ) : (
              <>
                <Copy className="h-3.5 w-3.5" />
                Copy Text
              </>
            )}
          </button>
        )}

        {singleUrl && (
          <a
            href={singleUrl}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex min-h-[44px] items-center gap-1.5 rounded-full border border-line bg-surface px-4 text-xs font-semibold text-ink transition-colors hover:border-ink/40 hover:bg-surface-subtle"
          >
            <ExternalLink className="h-3.5 w-3.5" />
            Open Link
          </a>
        )}

        {item.downloadUrl && (
          <a
            href={item.downloadUrl}
            download={item.name}
            onClick={() => onDownload?.(item.id)}
            className="inline-flex min-h-[44px] items-center gap-1.5 rounded-full border border-line bg-surface px-4 text-xs font-semibold text-ink-secondary transition-colors hover:border-ink/40 hover:bg-surface-subtle hover:text-ink"
          >
            <Download className="h-3.5 w-3.5" />
            Save .txt
          </a>
        )}

        {role === 'receiver' && onDelete && (
          <button
            type="button"
            onClick={() => onDelete(item.id)}
            title={deleteTitle}
            aria-label={`${deleteTitle}: ${item.name}`}
            className="inline-flex h-11 w-11 shrink-0 cursor-pointer items-center justify-center rounded-xl text-ink-muted transition-colors hover:bg-danger-soft hover:text-danger"
          >
            <Trash2 className="h-4 w-4" />
          </button>
        )}
      </div>
    </li>
  );
}

function TransferRow({
  item,
  speedUnit,
  role,
  onDownload,
  onDelete,
  onOpenPreview,
}: {
  item: TransferItem;
  speedUnit: SpeedUnit;
  role?: 'sender' | 'receiver';
  onDownload?: (fileId: string) => void;
  onDelete?: (fileId: string) => void;
  onOpenPreview?: (item: TransferItem) => void;
}) {
  const [imageCopied, setImageCopied] = useState(false);
  const kind = inferItemKind(item.type, item.name, item.kind);

  if (item.status === 'completed' && kind === 'text' && (item.textContent !== undefined || item.downloadUrl)) {
    return (
      <TextClipboardRow
        item={item}
        role={role}
        onDownload={onDownload}
        onDelete={onDelete}
      />
    );
  }

  const percent =
    item.size === 0
      ? item.status === 'completed'
        ? 100
        : 0
      : Math.min(100, Math.round((item.bytesTransferred / item.size) * 100));

  const showBar =
    item.status === 'transferring' ||
    item.status === 'paused' ||
    item.status === 'verifying' ||
    item.status === 'completed';

  const isCompletedImage =
    item.status === 'completed' && kind === 'image' && Boolean(item.previewUrl);
  const showCopyImage = isCompletedImage && Boolean(item.blob) && canCopyImageToClipboard();
  const deleteTitle = getDeleteTooltip(item);

  const handleCopyImage = async () => {
    if (!item.blob) return;
    const ok = await copyImageBlob(item.blob);
    if (ok) {
      setImageCopied(true);
      window.setTimeout(() => setImageCopied(false), 2000);
    }
  };

  return (
    <li className="px-4 py-3">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex min-w-0 flex-1 items-center gap-3">
          {isCompletedImage && item.previewUrl ? (
            <button
              type="button"
              onClick={() => onOpenPreview?.(item)}
              aria-label={`Preview ${item.name}`}
              className="h-14 w-14 shrink-0 cursor-pointer overflow-hidden rounded-xl border border-line bg-surface-inset transition-transform hover:scale-[1.03]"
            >
              <img
                src={item.previewUrl}
                alt={item.name}
                className="h-full w-full object-cover"
              />
            </button>
          ) : (
            <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-surface-subtle">
              <FileTypeIcon name={item.name} mimeType={item.type} className="h-4 w-4" />
            </span>
          )}

          <div className="min-w-0 flex-1">
            <div className="truncate text-sm font-medium text-ink">{item.name}</div>
            <div className="mt-0.5 flex flex-wrap items-center gap-x-2.5 gap-y-0.5 text-xs text-ink-muted">
              <span className="tabular-nums font-mono">
                {formatBytes(item.bytesTransferred)} / {formatBytes(item.size)}
              </span>
              {item.status === 'transferring' && (
                <>
                  <span className="tabular-nums font-mono font-medium text-accent-text">
                    {speedUnit === 'MBps'
                      ? formatSpeed(item.speedBytesPerSec)
                      : formatMbps(item.speedMbps)}
                  </span>
                  <span className="tabular-nums font-mono">{formatEta(item.etaSec)}</span>
                </>
              )}
              {item.status === 'paused' && (
                <span data-testid="transfer-item-status" className="font-medium text-warn">
                  Paused
                </span>
              )}
              {item.status === 'verifying' && (
                <span data-testid="transfer-item-status" className="font-medium text-accent-text">
                  Verifying…
                </span>
              )}
              {item.status === 'awaiting-acceptance' && (
                <span data-testid="transfer-item-status" className="font-medium text-warn">
                  Waiting approval
                </span>
              )}
              {item.status === 'queued' && <span data-testid="transfer-item-status">Up next</span>}
              {item.status === 'declined' && (
                <span data-testid="transfer-item-status" className="font-medium text-warn">
                  Declined
                </span>
              )}
              {item.status === 'cancelled' && (
                <span data-testid="transfer-item-status">Cancelled</span>
              )}
              {item.status === 'failed' && (
                <span data-testid="transfer-item-status" className="font-medium text-danger">
                  {item.error ?? 'Failed'}
                </span>
              )}
            </div>
            {item.status === 'completed' &&
              (item.hashScheme === 'transport-only' ||
                item.verificationSkipped ||
                item.sha256Verified ||
                item.savedDirectly ||
                item.tempFreed) && (
                <div className="mt-1 flex flex-wrap items-center gap-2">
                  {item.hashScheme === 'transport-only' ? (
                    <span
                      title="Browser hardware hash unavailable on plain HTTP; protected by authenticated transport encryption and exact byte count"
                      className="inline-flex items-center gap-1 rounded-full bg-ok-soft px-2 py-0.5 text-[11px] font-semibold text-ok"
                    >
                      <ShieldCheck className="h-3 w-3" />
                      Verified (Encrypted Transport)
                    </span>
                  ) : item.verificationSkipped ? (
                    <span
                      title="Integrity verification was turned off for this transfer"
                      className="inline-flex items-center gap-1 rounded-full bg-surface-subtle px-2 py-0.5 text-[11px] font-medium text-ink-secondary"
                    >
                      <ShieldOff className="h-3 w-3" />
                      Integrity skipped
                    </span>
                  ) : item.sha256Verified ? (
                    <span
                      title={
                        item.sha256
                          ? `${item.hashScheme === 'merkle-4m' ? 'Block Merkle SHA-256' : 'SHA-256'}: ${item.sha256}`
                          : undefined
                      }
                      className="inline-flex items-center gap-1 rounded-full bg-ok-soft px-2 py-0.5 text-[11px] font-semibold text-ok"
                    >
                      <ShieldCheck className="h-3 w-3" />
                      {item.hashScheme === 'merkle-4m' ? 'SHA-256 Verified (Instant)' : 'SHA-256 Verified'}
                    </span>
                  ) : null}
                  {item.savedDirectly && (
                    <span className="text-[11px] font-medium text-ok">Saved to disk</span>
                  )}
                  {item.tempFreed && (
                    <span className="text-[11px] font-medium text-ok">Saved &amp; temp space freed</span>
                  )}
                </div>
              )}
          </div>
        </div>

        <div className="ml-auto flex shrink-0 items-center justify-end gap-1.5">
          {item.status === 'completed' ? (
            <>
              {showCopyImage && (
                <button
                  type="button"
                  onClick={() => void handleCopyImage()}
                  className="inline-flex min-h-[44px] cursor-pointer items-center gap-1.5 rounded-xl border border-line bg-surface px-3 text-xs font-semibold text-ink transition-colors hover:border-line-strong hover:bg-surface-subtle"
                >
                  {imageCopied ? (
                    <>
                      <Check className="h-3.5 w-3.5 text-ok" />
                      Copied
                    </>
                  ) : (
                    <>
                      <Copy className="h-3.5 w-3.5" />
                      Copy Image
                    </>
                  )}
                </button>
              )}

              {item.downloadUrl ? (
                <a
                  href={item.downloadUrl}
                  download={item.name}
                  onClick={() => onDownload?.(item.id)}
                  className="inline-flex min-h-[44px] items-center gap-1.5 rounded-xl bg-ok px-3.5 text-xs font-semibold text-white transition-opacity hover:opacity-90 dark:text-canvas"
                >
                  <Download className="h-3.5 w-3.5" />
                  Save
                </a>
              ) : (
                <CheckCircle2 className="h-5 w-5 text-ok" aria-label="Completed" />
              )}

              {role === 'receiver' && onDelete && (
                <button
                  type="button"
                  onClick={() => onDelete(item.id)}
                  title={deleteTitle}
                  aria-label={`${deleteTitle}: ${item.name}`}
                  className="inline-flex h-11 w-11 shrink-0 cursor-pointer items-center justify-center rounded-xl text-ink-muted transition-colors hover:bg-danger-soft hover:text-danger"
                >
                  <Trash2 className="h-4 w-4" />
                </button>
              )}
            </>
          ) : item.status === 'failed' ? (
            <AlertCircle className="h-5 w-5 text-danger" />
          ) : item.status === 'declined' || item.status === 'cancelled' ? (
            <Ban className="h-4 w-4 text-ink-muted" />
          ) : (
            <span className="tabular-nums font-mono text-xs font-semibold text-ink-secondary">
              {percent}%
            </span>
          )}
        </div>
      </div>

      {showBar && (
        <div className="mt-2.5 h-1 w-full overflow-hidden rounded-full bg-surface-subtle">
          <div
            style={{
              transform: `scaleX(${percent / 100})`,
              transformOrigin: 'left',
            }}
            className={`h-full w-full rounded-full ${
              item.status === 'completed'
                ? 'bg-ok'
                : item.status === 'paused'
                  ? 'bg-warn'
                  : 'bg-accent'
            }`}
          />
        </div>
      )}
    </li>
  );
}

export function TransferList({
  items,
  batchActive,
  transferState,
  paused = false,
  canPause,
  canResume,
  canCancel,
  showBatchControls = true,
  speedUnit,
  role,
  showClearedEmpty = false,
  onPause,
  onResume,
  onCancel,
  onDownload,
  onSaveAll,
  onSaveAllAsZip,
  zipPreparing = false,
  onDeleteItem,
  onDeleteTemp,
}: TransferListProps) {
  const [localZipPreparing, setLocalZipPreparing] = useState(false);
  const [allFilesOpen, setAllFilesOpen] = useState(false);
  const [previewItem, setPreviewItem] = useState<TransferItem | null>(null);
  const [query, setQuery] = useState('');
  const [page, setPage] = useState(0);

  const handleDelete = onDeleteItem ?? onDeleteTemp;

  useEffect(() => {
    if (!previewItem) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setPreviewItem(null);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [previewItem]);

  const summary = useMemo(() => {
    let savableCount = 0;
    let completedCount = 0;
    let failedCount = 0;
    const activeRows: TransferItem[] = [];
    const recentCompleted: TransferItem[] = [];

    for (let i = 0; i < items.length; i++) {
      const item = items[i]!;
      if (item.status === 'completed') {
        completedCount += 1;
        if (item.downloadUrl) savableCount += 1;
      } else if (item.status === 'failed') {
        failedCount += 1;
      }
      if (isActiveStatus(item.status) && activeRows.length < MAX_ACTIVE_ROWS) {
        activeRows.push(item);
      }
    }

    for (let i = items.length - 1; i >= 0 && recentCompleted.length < MAX_RECENT_COMPLETED_ROWS; i--) {
      const item = items[i]!;
      if (item.status === 'completed') {
        recentCompleted.push(item);
      }
    }

    const visibleIds = new Set<string>();
    const visible: TransferItem[] = [];
    for (const row of activeRows) {
      if (!visibleIds.has(row.id)) {
        visibleIds.add(row.id);
        visible.push(row);
      }
    }
    for (const row of recentCompleted) {
      if (!visibleIds.has(row.id)) {
        visibleIds.add(row.id);
        visible.push(row);
      }
    }
    if (visible.length === 0) {
      for (let i = 0; i < Math.min(items.length, MAX_RECENT_COMPLETED_ROWS); i++) {
        visible.push(items[i]!);
      }
    }

    return { savableCount, completedCount, failedCount, visible };
  }, [items]);

  const filteredItems = useMemo(() => {
    if (!allFilesOpen) return [];
    const needle = query.trim().toLowerCase();
    if (!needle) return items;
    return items.filter((item) => item.name.toLowerCase().includes(needle));
  }, [allFilesOpen, items, query]);

  if (items.length === 0) {
    if (!showClearedEmpty) return null;
    return (
      <section
        aria-label="Received items cleared"
        className="rounded-2xl border border-dashed border-line bg-surface-inset px-6 py-10 text-center"
      >
        <p className="text-sm font-semibold text-ink">All received items cleared</p>
        <p className="mt-1 text-xs text-ink-muted">
          Your connection is still active — anything new sent to you will appear here.
        </p>
      </section>
    );
  }

  const isZipBusy = Boolean(zipPreparing || localZipPreparing);
  const hiddenCount = Math.max(0, items.length - summary.visible.length);
  const totalPages = Math.max(1, Math.ceil(filteredItems.length / PAGE_SIZE));
  const safePage = Math.min(page, totalPages - 1);
  const pageItems = filteredItems.slice(safePage * PAGE_SIZE, (safePage + 1) * PAGE_SIZE);

  const handleSaveAllAsZip = async () => {
    if (!onSaveAllAsZip || isZipBusy) return;
    setLocalZipPreparing(true);
    try {
      await onSaveAllAsZip();
    } finally {
      setLocalZipPreparing(false);
    }
  };

  const effectiveCanPause =
    canPause !== undefined
      ? canPause
      : transferState !== undefined
        ? transferState === 'transferring'
        : batchActive && !paused;
  const effectiveCanResume =
    canResume !== undefined
      ? canResume
      : transferState !== undefined
        ? transferState === 'paused'
        : batchActive && paused;
  const effectiveCanCancel =
    canCancel !== undefined
      ? canCancel
      : transferState !== undefined
        ? transferState === 'offering' ||
          transferState === 'transferring' ||
          transferState === 'paused' ||
          transferState === 'reconnecting' ||
          transferState === 'verifying'
        : batchActive;
  const renderControls =
    showBatchControls &&
    Boolean(
      (effectiveCanPause && onPause) ||
        (effectiveCanResume && onResume) ||
        (effectiveCanCancel && onCancel),
    );

  return (
    <section
      aria-label="Transfer files"
      data-testid="transfer-list"
      className="scroll-mt-24 space-y-3 pt-1"
    >
      <div className="relative z-10 flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <h3 className="text-xs font-semibold text-ink-muted">
            Items ({summary.completedCount}/{items.length} done
            {summary.failedCount > 0 ? ` · ${summary.failedCount} failed` : ''})
          </h3>
        </div>

        {!batchActive &&
          summary.savableCount >= 2 &&
          (onSaveAll || (summary.savableCount > 5 && onSaveAllAsZip)) && (
            <div className="flex flex-wrap items-center gap-2">
              {summary.savableCount > 5 && onSaveAllAsZip && (
                <button
                  type="button"
                  disabled={isZipBusy}
                  onClick={() => void handleSaveAllAsZip()}
                  className="fd-btn-cobalt inline-flex min-h-[44px] cursor-pointer items-center gap-1.5 px-5 text-xs font-medium disabled:cursor-not-allowed disabled:opacity-60"
                >
                  <FileArchive className="h-3.5 w-3.5" />
                  {isZipBusy ? 'Building ZIP…' : `Save All as ZIP (${summary.savableCount})`}
                </button>
              )}
              {onSaveAll && (
                <button
                  type="button"
                  onClick={onSaveAll}
                  className="inline-flex min-h-[44px] cursor-pointer items-center gap-1.5 rounded-full bg-ok px-5 text-xs font-semibold text-white transition-opacity hover:opacity-90 dark:text-canvas"
                >
                  <Download className="h-3.5 w-3.5" />
                  Save All ({summary.savableCount})
                </button>
              )}
            </div>
          )}

        {renderControls && (
          <div className="flex items-center gap-1.5">
            {effectiveCanResume && onResume && (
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
            {effectiveCanPause && onPause && (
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
            {effectiveCanCancel && onCancel && (
              <button
                type="button"
                data-testid="cancel-transfer-btn"
                onClick={onCancel}
                className="inline-flex min-h-[44px] cursor-pointer items-center gap-1.5 rounded-xl border border-line bg-surface px-3 text-xs font-semibold text-ink-secondary transition-colors hover:border-danger/40 hover:bg-danger-soft hover:text-danger"
              >
                <X className="h-3.5 w-3.5" />
                Cancel
              </button>
            )}
          </div>
        )}
      </div>

      {/* Windowed DOM list: at most ~12 rows during active transfers so 381+ files never freeze the main thread. */}
      <ul className="divide-y divide-line overflow-hidden rounded-2xl border border-line bg-surface">
        {summary.visible.map((item) => (
          <TransferRow
            key={item.id}
            item={item}
            speedUnit={speedUnit}
            role={role}
            onDownload={onDownload}
            onDelete={handleDelete}
            onOpenPreview={setPreviewItem}
          />
        ))}
      </ul>

      {hiddenCount > 0 && (
        <button
          type="button"
          onClick={() => {
            setAllFilesOpen(true);
            setPage(0);
          }}
          className="flex min-h-[44px] w-full cursor-pointer items-center justify-center gap-2 rounded-xl border border-line bg-surface-inset px-4 text-xs font-semibold text-ink-secondary transition-colors hover:border-line-strong hover:bg-surface-subtle hover:text-ink"
        >
          <List className="h-3.5 w-3.5" />
          View all {items.length} items ({hiddenCount} more)
        </button>
      )}

      {/* Lightweight image lightbox modal */}
      {previewItem && previewItem.previewUrl && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label={`Preview ${previewItem.name}`}
          onClick={() => setPreviewItem(null)}
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4 backdrop-blur-xs"
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="relative flex max-h-[90vh] max-w-4xl flex-col overflow-hidden rounded-3xl border border-line bg-surface shadow-2xl"
          >
            <div className="flex items-center justify-between gap-3 border-b border-line px-5 py-3">
              <span className="truncate text-sm font-semibold text-ink">{previewItem.name}</span>
              <button
                type="button"
                onClick={() => setPreviewItem(null)}
                aria-label="Close image preview"
                className="inline-flex h-11 w-11 shrink-0 cursor-pointer items-center justify-center rounded-xl text-ink-muted hover:bg-surface-subtle hover:text-ink"
              >
                <X className="h-5 w-5" />
              </button>
            </div>
            <div className="flex items-center justify-center overflow-auto bg-black/90 p-3">
              <img
                src={previewItem.previewUrl}
                alt={previewItem.name}
                className="max-h-[75vh] max-w-full rounded-xl object-contain"
              />
            </div>
          </div>
        </div>
      )}

      {allFilesOpen && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label={`All ${items.length} items`}
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4 backdrop-blur-xs"
        >
          <div className="flex max-h-[85vh] w-full max-w-2xl flex-col overflow-hidden rounded-3xl border border-line bg-surface shadow-2xl">
            <div className="flex items-center justify-between gap-3 border-b border-line px-5 py-4">
              <div>
                <h4 className="text-base font-semibold text-ink">All items ({items.length})</h4>
                <p className="tabular-nums text-xs text-ink-muted">
                  {summary.completedCount} completed
                  {summary.failedCount > 0 ? ` · ${summary.failedCount} failed` : ''}
                </p>
              </div>
              <button
                type="button"
                onClick={() => setAllFilesOpen(false)}
                aria-label="Close item list"
                className="inline-flex h-11 w-11 cursor-pointer items-center justify-center rounded-xl text-ink-muted transition-colors hover:bg-surface-subtle hover:text-ink"
              >
                <X className="h-5 w-5" />
              </button>
            </div>

            <div className="border-b border-line bg-surface-inset px-5 py-3">
              <div className="relative">
                <Search className="pointer-events-none absolute top-1/2 left-3.5 h-4 w-4 -translate-y-1/2 text-ink-muted" />
                <input
                  type="text"
                  value={query}
                  onChange={(e) => {
                    setQuery(e.target.value);
                    setPage(0);
                  }}
                  placeholder="Filter by name…"
                  className="min-h-[44px] w-full rounded-xl border border-line bg-surface pr-4 pl-10 text-sm text-ink placeholder:text-ink-muted focus:border-accent focus:outline-none"
                />
              </div>
            </div>

            <ul className="flex-1 divide-y divide-line overflow-y-auto">
              {pageItems.length === 0 ? (
                <li className="px-5 py-8 text-center text-sm text-ink-muted">
                  No items match &ldquo;{query}&rdquo;.
                </li>
              ) : (
                pageItems.map((item) => (
                  <TransferRow
                    key={item.id}
                    item={item}
                    speedUnit={speedUnit}
                    role={role}
                    onDownload={onDownload}
                    onDelete={handleDelete}
                    onOpenPreview={setPreviewItem}
                  />
                ))
              )}
            </ul>

            {totalPages > 1 && (
              <div className="flex items-center justify-between gap-2 border-t border-line bg-surface-inset px-5 py-3 text-xs">
                <button
                  type="button"
                  disabled={safePage === 0}
                  onClick={() => setPage((p) => Math.max(0, p - 1))}
                  className="inline-flex min-h-[44px] cursor-pointer items-center gap-1 rounded-xl border border-line bg-surface px-3 font-semibold text-ink-secondary disabled:cursor-not-allowed disabled:opacity-40"
                >
                  <ChevronLeft className="h-4 w-4" />
                  Prev
                </button>
                <span className="tabular-nums font-mono text-ink-muted">
                  Page {safePage + 1} / {totalPages}
                </span>
                <button
                  type="button"
                  disabled={safePage >= totalPages - 1}
                  onClick={() => setPage((p) => Math.min(totalPages - 1, p + 1))}
                  className="inline-flex min-h-[44px] cursor-pointer items-center gap-1 rounded-xl border border-line bg-surface px-3 font-semibold text-ink-secondary disabled:cursor-not-allowed disabled:opacity-40"
                >
                  Next
                  <ChevronRight className="h-4 w-4" />
                </button>
              </div>
            )}
          </div>
        </div>
      )}
    </section>
  );
}
