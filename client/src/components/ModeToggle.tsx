import { Globe, Wifi } from 'lucide-react';
import type { NetworkMode } from '../types/protocol.js';

interface ModeToggleProps {
  mode: NetworkMode;
  disabled?: boolean;
  onChange: (mode: NetworkMode) => void;
}

export function ModeToggle({ mode, disabled = false, onChange }: ModeToggleProps) {
  return (
    <fieldset disabled={disabled} className="space-y-2.5">
      <legend className="text-xs font-medium text-ink-muted">
        Connection mode
      </legend>
      <div className="divide-y divide-line/80 overflow-hidden rounded-[22px] bg-surface-inset p-1">
        <button
          type="button"
          onClick={() => onChange('lan')}
          aria-pressed={mode === 'lan'}
          className={`flex min-h-[48px] w-full items-start gap-3.5 rounded-[18px] px-4 py-3.5 text-left transition-all duration-200 ${
            mode === 'lan'
              ? 'bg-surface text-ink shadow-xs ring-1 ring-line/80'
              : 'text-ink-secondary hover:bg-surface/60'
          } ${disabled ? 'cursor-not-allowed opacity-60' : 'cursor-pointer'}`}
        >
          <span
            className={`fd-sticker-icon mt-0.5 flex h-10 w-10 shrink-0 items-center justify-center rounded-xl transition-transform duration-200 ${
              mode === 'lan'
                ? '-rotate-3 bg-ok text-white dark:text-canvas'
                : 'bg-surface text-ink-muted'
            }`}
          >
            <Wifi className="h-[18px] w-[18px]" strokeWidth={2.1} />
          </span>
          <span className="min-w-0 flex-1">
            <span className="flex items-center justify-between gap-2 text-sm font-medium tracking-[-0.01em]">
              <span>Same Wi-Fi (Fastest LAN)</span>
              <span
                aria-hidden="true"
                className={`h-2.5 w-2.5 rounded-full transition-colors ${
                  mode === 'lan' ? 'bg-ok' : 'bg-line-strong/60'
                }`}
              />
            </span>
            <span className="mt-0.5 block text-xs leading-relaxed text-ink-secondary">
              Devices on the same router. Max speed, zero internet data.
            </span>
          </span>
        </button>

        <button
          type="button"
          onClick={() => onChange('wan')}
          aria-pressed={mode === 'wan'}
          className={`mt-1 flex min-h-[48px] w-full items-start gap-3.5 rounded-[18px] border-t-0 px-4 py-3.5 text-left transition-all duration-200 ${
            mode === 'wan'
              ? 'bg-surface text-ink shadow-xs ring-1 ring-line/80'
              : 'text-ink-secondary hover:bg-surface/60'
          } ${disabled ? 'cursor-not-allowed opacity-60' : 'cursor-pointer'}`}
        >
          <span
            className={`fd-sticker-icon mt-0.5 flex h-10 w-10 shrink-0 items-center justify-center rounded-xl transition-transform duration-200 ${
              mode === 'wan'
                ? '-rotate-3 bg-accent text-accent-ink'
                : 'bg-surface text-ink-muted'
            }`}
          >
            <Globe className="h-[18px] w-[18px]" strokeWidth={2.1} />
          </span>
          <span className="min-w-0 flex-1">
            <span className="flex items-center justify-between gap-2 text-sm font-medium tracking-[-0.01em]">
              <span>Anywhere (Internet / Auto)</span>
              <span
                aria-hidden="true"
                className={`h-2.5 w-2.5 rounded-full transition-colors ${
                  mode === 'wan' ? 'bg-accent' : 'bg-line-strong/60'
                }`}
              />
            </span>
            <span className="mt-0.5 block text-xs leading-relaxed text-ink-secondary">
              Works across different Wi-Fi or mobile data.
            </span>
          </span>
        </button>
      </div>
    </fieldset>
  );
}
