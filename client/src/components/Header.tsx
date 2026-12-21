import { useEffect, useRef, useState } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import { ArrowDownToLine, ArrowUpFromLine, Check, Lock, ShieldCheck } from 'lucide-react';
import { ThemeToggle } from './ThemeToggle.js';

export type HeaderTab = 'send' | 'receive';

interface HeaderProps {
  activeTab: HeaderTab;
  onTabChange: (tab: HeaderTab) => void;
  onGoHome?: () => void;
}

export function Header({ activeTab, onTabChange, onGoHome }: HeaderProps) {
  const [popoverOpen, setPopoverOpen] = useState(false);
  const popoverRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!popoverOpen) return;
    const onPointerDown = (event: MouseEvent) => {
      if (popoverRef.current && !popoverRef.current.contains(event.target as Node)) {
        setPopoverOpen(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setPopoverOpen(false);
    };
    document.addEventListener('mousedown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [popoverOpen]);

  return (
    <header
      data-testid="app-header"
      className="sticky top-0 z-40 border-b border-line/80 bg-canvas/92 backdrop-blur-xl"
    >
      <div className="mx-auto flex h-[72px] max-w-6xl items-center justify-between gap-2 px-3 sm:gap-4 sm:px-6 lg:px-8">
        <a
          href="/"
          onClick={(e) => {
            if (!onGoHome) return;
            e.preventDefault();
            onGoHome();
          }}
          className="inline-flex shrink-0 items-start py-1.5 pr-1 text-base font-semibold uppercase tracking-[0.14em] text-ink transition-transform duration-200 hover:scale-[1.03] sm:pr-2 sm:text-lg"
        >
          <span>Starlink</span>
          <sup className="ml-0.5 -mt-0.5 text-[0.6em] font-medium leading-none tracking-normal">°</sup>
        </a>

        {/* Centered tactile switcher on desktop */}
        <div
          role="tablist"
          aria-label="Choose send or receive"
          className="hidden items-center rounded-full border border-line bg-surface-subtle p-1 md:inline-flex"
        >
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'send'}
            onClick={() => onTabChange('send')}
            className={`relative flex min-h-[36px] cursor-pointer items-center gap-2 rounded-full px-4 text-sm font-medium transition-colors ${
              activeTab === 'send' ? 'text-ink' : 'text-ink-muted hover:text-ink-secondary'
            }`}
          >
            {activeTab === 'send' && (
              <motion.span
                layoutId="header-tab-pill"
                transition={{ type: 'spring', stiffness: 460, damping: 36 }}
                className="absolute inset-0 rounded-full bg-surface shadow-xs"
              />
            )}
            <ArrowUpFromLine className="relative z-10 h-3.5 w-3.5" />
            <span className="relative z-10">Send Files</span>
          </button>

          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'receive'}
            onClick={() => onTabChange('receive')}
            className={`relative flex min-h-[36px] cursor-pointer items-center gap-2 rounded-full px-4 text-sm font-medium transition-colors ${
              activeTab === 'receive' ? 'text-ink' : 'text-ink-muted hover:text-ink-secondary'
            }`}
          >
            {activeTab === 'receive' && (
              <motion.span
                layoutId="header-tab-pill"
                transition={{ type: 'spring', stiffness: 460, damping: 36 }}
                className="absolute inset-0 rounded-full bg-surface shadow-xs"
              />
            )}
            <ArrowDownToLine className="relative z-10 h-3.5 w-3.5" />
            <span className="relative z-10">Receive Files</span>
          </button>
        </div>

        <div className="flex shrink-0 items-center gap-1.5 sm:gap-2">
          <div ref={popoverRef} className="relative">
            <button
              type="button"
              onClick={() => setPopoverOpen((prev) => !prev)}
              aria-expanded={popoverOpen}
              className="inline-flex min-h-[44px] cursor-pointer items-center gap-1.5 rounded-full border border-line bg-surface px-3 text-xs font-medium text-ink transition-colors hover:border-ink/40 hover:bg-surface-subtle sm:gap-2 sm:px-4"
            >
              <ShieldCheck className="h-4 w-4 shrink-0 text-ok" strokeWidth={1.9} />
              <span className="hidden sm:inline">End-to-End Encrypted</span>
              <span className="sm:hidden">Private</span>
            </button>

            <AnimatePresence>
              {popoverOpen && (
                <motion.div
                  initial={{ opacity: 0, y: 6, scale: 0.97 }}
                  animate={{ opacity: 1, y: 0, scale: 1 }}
                  exit={{ opacity: 0, y: 4, scale: 0.98 }}
                  transition={{ duration: 0.16, ease: 'easeOut' }}
                  role="dialog"
                  aria-label="Privacy details"
                  className="fd-float-shadow absolute right-0 mt-2.5 w-80 max-w-[calc(100vw-2rem)] rounded-2xl border border-line bg-surface p-5"
                >
                  <div className="flex items-center gap-2 text-sm font-semibold text-ink">
                    <Lock className="h-4 w-4 text-ok" />
                    How your privacy works
                  </div>
                  <ul className="mt-3.5 space-y-3 text-[13px] leading-relaxed text-ink-secondary">
                    <li className="flex items-start gap-2.5">
                      <Check className="mt-0.5 h-4 w-4 shrink-0 text-ok" />
                      <span>
                        <strong className="font-semibold text-ink">Direct between devices:</strong>{' '}
                        Files move straight from sender to receiver without touching cloud storage.
                      </span>
                    </li>
                    <li className="flex items-start gap-2.5">
                      <Check className="mt-0.5 h-4 w-4 shrink-0 text-ok" />
                      <span>
                        <strong className="font-semibold text-ink">Secret stays in your link:</strong>{' '}
                        Your private passcode lives after the <code className="font-mono text-xs">#</code> symbol, so the helper server never sees it.
                      </span>
                    </li>
                    <li className="flex items-start gap-2.5">
                      <Check className="mt-0.5 h-4 w-4 shrink-0 text-ok" />
                      <span>
                        <strong className="font-semibold text-ink">Checked on arrival:</strong>{' '}
                        Every file is locked in transit and verified byte-for-byte after saving.
                      </span>
                    </li>
                  </ul>
                </motion.div>
              )}
            </AnimatePresence>
          </div>

          <ThemeToggle />
        </div>
      </div>
    </header>
  );
}
