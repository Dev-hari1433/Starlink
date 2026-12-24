import { AlertTriangle, Globe, RotateCcw, WifiOff } from 'lucide-react';
import type { SessionErrorKind } from '../types/transfer.js';

interface ErrorBannerProps {
  message: string;
  errorKind: SessionErrorKind | null;
  onSwitchToInternet?: () => void;
  onStartOver?: () => void;
}

export function ErrorBanner({
  message,
  errorKind,
  onSwitchToInternet,
  onStartOver,
}: ErrorBannerProps) {
  const isLanTimeout = errorKind === 'lan-timeout';
  const isRoomInvalid = errorKind === 'room-invalid' || errorKind === 'auth-failed';

  return (
    <div
      role="alert"
      data-testid="error-banner"
      className={`scroll-mt-24 rounded-[26px] border p-5 sm:p-6 ${
        isLanTimeout
          ? 'border-warn/30 bg-warn-soft'
          : 'border-danger/30 bg-danger-soft'
      }`}
    >
      <div className="flex items-start gap-3.5">
        <span
          className={`fd-sticker-icon mt-0.5 flex h-10 w-10 shrink-0 -rotate-3 items-center justify-center rounded-xl ${
            isLanTimeout ? 'bg-surface text-warn' : 'bg-surface text-danger'
          }`}
        >
          {isLanTimeout ? (
            <WifiOff className="h-4 w-4" strokeWidth={2.1} />
          ) : (
            <AlertTriangle className="h-4 w-4" strokeWidth={2.1} />
          )}
        </span>

        <div className="min-w-0 flex-1 space-y-3.5">
          <div>
            <h3 className={`text-sm font-semibold ${isLanTimeout ? 'text-warn' : 'text-danger'}`}>
              {isLanTimeout
                ? 'Local Wi-Fi discovery was blocked'
                : isRoomInvalid
                  ? 'Could not join this session'
                  : errorKind === 'save-failed'
                    ? 'Transfer stopped'
                    : 'Connection issue'}
            </h3>
            <p className="mt-1 text-sm leading-relaxed text-ink-secondary">
              {message}
            </p>
          </div>

          <div className="flex flex-wrap gap-2">
            {isLanTimeout && onSwitchToInternet && (
              <button
                type="button"
                onClick={onSwitchToInternet}
                className="fd-btn-cobalt inline-flex min-h-[46px] cursor-pointer items-center justify-center gap-2 px-5 text-sm font-medium"
              >
                <Globe className="h-4 w-4" />
                Switch to Internet / Auto Mode
              </button>
            )}
            {onStartOver && (
              <button
                type="button"
                onClick={onStartOver}
                className="inline-flex min-h-[46px] cursor-pointer items-center justify-center gap-2 rounded-full border border-line bg-surface px-5 text-sm font-medium text-ink transition-colors hover:border-ink/50 hover:bg-surface-subtle"
              >
                <RotateCcw className="h-4 w-4" />
                Start Over
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
