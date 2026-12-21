import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AnimatePresence, MotionConfig } from 'motion/react';
import { ArrowDownToLine, ArrowUpFromLine } from 'lucide-react';
import { Header, type HeaderTab } from './components/Header.js';
import { HomePage } from './components/landing/HomePage.js';
import { ReceivePanel } from './components/ReceivePanel.js';
import { SendPanel } from './components/SendPanel.js';
import { StepIndicator, type FlowStep } from './components/StepIndicator.js';
import { parsePairingInput, parsePairingLocation, type ParsedPairing } from './lib/pairing.js';
import { useTransferStore } from './store/useTransferStore.js';

type RouteView = 'home' | 'app';

function resolveRoute(pathname: string, search: string, hash: string): {
  view: RouteView;
  tab: HeaderTab;
  pairing: ParsedPairing | null;
} {
  const pairing = parsePairingLocation(pathname, search, hash);
  if (pairing) {
    return { view: 'app', tab: 'receive', pairing };
  }
  const clean = pathname.replace(/\/+$/g, '') || '/';
  if (clean === '/receive') {
    return { view: 'app', tab: 'receive', pairing: null };
  }
  if (clean === '/send' || clean === '/app') {
    return { view: 'app', tab: 'send', pairing: null };
  }
  return { view: 'home', tab: 'send', pairing: null };
}

export function App() {
  const initialRoute = useMemo(
    () =>
      resolveRoute(
        window.location.pathname,
        window.location.search,
        window.location.hash,
      ),
    [],
  );

  const [routeView, setRouteView] = useState<RouteView>(initialRoute.view);
  const [initialPairing, setInitialPairing] = useState<ParsedPairing | null>(
    initialRoute.pairing,
  );
  const [activeTab, setActiveTab] = useState<HeaderTab>(initialRoute.tab);
  const autoJoinedRef = useRef(false);

  const phase = useTransferStore((s) => s.phase);
  const role = useTransferStore((s) => s.role);
  const batchActive = useTransferStore((s) => s.batchActive);
  const pendingOffer = useTransferStore((s) => s.pendingOffer);
  const lastCompletedSummary = useTransferStore((s) => s.lastCompletedSummary);
  const connectWithPairingTarget = useTransferStore((s) => s.connectWithPairingTarget);

  useEffect(() => {
    const onPopState = () => {
      const next = resolveRoute(
        window.location.pathname,
        window.location.search,
        window.location.hash,
      );
      setRouteView(next.view);
      setInitialPairing(next.pairing);
      if (next.view === 'app') {
        setActiveTab(next.tab);
      }
    };
    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, []);

  useEffect(() => {
    if (autoJoinedRef.current) return;
    if (initialPairing) {
      autoJoinedRef.current = true;
      void connectWithPairingTarget({
        roomId: initialPairing.roomId,
        secret: initialPairing.secret,
        mode: initialPairing.modeExplicit ? initialPairing.mode : undefined,
      });
    }
  }, [initialPairing, connectWithPairingTarget]);

  const handleEnterApp = useCallback(
    (tab: HeaderTab, pairingInput?: string) => {
      setActiveTab(tab);
      setRouteView('app');

      const parsed = pairingInput ? parsePairingInput(pairingInput) : null;
      if (parsed) {
        setInitialPairing(parsed);
        const nextUrl = `/receive`;
        if (window.location.pathname !== nextUrl) {
          window.history.pushState(null, '', nextUrl);
        }
        window.scrollTo({ top: 0, behavior: 'auto' });
        void connectWithPairingTarget({
          roomId: parsed.roomId,
          secret: parsed.secret,
          mode: parsed.modeExplicit ? parsed.mode : undefined,
        });
        return;
      }

      const nextUrl = tab === 'receive' ? '/receive' : '/send';
      if (window.location.pathname !== nextUrl) {
        window.history.pushState(null, '', nextUrl);
      }
      window.scrollTo({ top: 0, behavior: 'auto' });
    },
    [connectWithPairingTarget],
  );

  const handleGoHome = useCallback(() => {
    setRouteView('home');
    setInitialPairing(null);
    if (window.location.pathname !== '/' || window.location.search || window.location.hash) {
      window.history.pushState(null, '', '/');
    }
    window.scrollTo({ top: 0, behavior: 'auto' });
  }, []);

  const activeStep: FlowStep = useMemo(() => {
    if (lastCompletedSummary && !batchActive) return 3;
    if (batchActive || pendingOffer || phase === 'connected' || phase === 'reconnecting') {
      return 2;
    }
    if (
      phase === 'connecting-signaling' ||
      phase === 'waiting-for-peer' ||
      phase === 'authenticating' ||
      phase === 'connecting-webrtc'
    ) {
      return 1;
    }
    if (activeTab === 'receive' && role === null) {
      return 1;
    }
    return 0;
  }, [activeTab, batchActive, lastCompletedSummary, pendingOffer, phase, role]);

  const handleTabChange = (tab: HeaderTab) => {
    setActiveTab(tab);
    const nextUrl = tab === 'receive' ? '/receive' : '/send';
    if (window.location.pathname !== nextUrl) {
      window.history.replaceState(null, '', nextUrl);
    }
    if (tab === 'send' && initialPairing) {
      setInitialPairing(null);
    }
  };

  if (routeView === 'home') {
    return (
      <MotionConfig reducedMotion="user">
        <HomePage onEnterApp={handleEnterApp} />
      </MotionConfig>
    );
  }

  return (
    <MotionConfig reducedMotion="user">
      <div className="fd-canvas-backdrop flex min-h-screen flex-col text-ink">
        <Header
          activeTab={activeTab}
          onTabChange={handleTabChange}
          onGoHome={handleGoHome}
        />

        <main className="mx-auto w-full max-w-6xl flex-1 px-4 py-7 sm:px-6 sm:py-10 lg:px-8">
          {/* Mobile segmented switcher */}
          <div
            role="tablist"
            aria-label="Choose send or receive"
            className="mb-6 grid grid-cols-2 rounded-full border border-line bg-surface-subtle p-1 md:hidden"
          >
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === 'send'}
              onClick={() => handleTabChange('send')}
              className={`flex min-h-[44px] cursor-pointer items-center justify-center gap-2 rounded-full text-sm font-medium transition-colors ${
                activeTab === 'send'
                  ? 'bg-surface text-ink shadow-xs'
                  : 'text-ink-muted hover:text-ink'
              }`}
            >
              <ArrowUpFromLine className="h-4 w-4" />
              Send Files
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === 'receive'}
              onClick={() => handleTabChange('receive')}
              className={`flex min-h-[44px] cursor-pointer items-center justify-center gap-2 rounded-full text-sm font-medium transition-colors ${
                activeTab === 'receive'
                  ? 'bg-surface text-ink shadow-xs'
                  : 'text-ink-muted hover:text-ink'
              }`}
            >
              <ArrowDownToLine className="h-4 w-4" />
              Receive Files
            </button>
          </div>

          {/* Crisp opening row: Meridian display headline + inline 4-step rail */}
          <div className="mb-8 flex flex-col gap-5 lg:mb-10 lg:flex-row lg:items-end lg:justify-between">
            <div className="max-w-2xl">
              <h1 className="text-balance text-[36px] font-medium leading-[1.02] tracking-[-0.045em] text-ink sm:text-[48px]">
                {activeTab === 'send'
                  ? 'Send directly from your browser.'
                  : 'Receive files in seconds.'}
              </h1>
              <p className="mt-3 text-[17px] leading-relaxed text-ink-secondary">
                {activeTab === 'send'
                  ? 'No accounts, no cloud storage. Drop your files, then scan the code on the other device.'
                  : 'Scan the sender’s QR code or paste their share link to start saving privately.'}
              </p>
            </div>

            <div className="w-full lg:w-[404px] lg:shrink-0 lg:pb-1.5">
              <StepIndicator activeStep={activeStep} />
            </div>
          </div>

          <AnimatePresence mode="wait">
            {activeTab === 'send' ? (
              <SendPanel key="send-panel" />
            ) : (
              <ReceivePanel key="receive-panel" initialPairing={initialPairing} />
            )}
          </AnimatePresence>
        </main>

        <footer className="border-t border-line/70 py-5">
          <div className="mx-auto flex max-w-6xl flex-wrap items-center justify-between gap-3 px-4 text-xs text-ink-muted sm:px-6 lg:px-8">
            <span>Starlink connects devices directly and never uploads your files.</span>
            <span>End-to-end encrypted, verified on arrival</span>
          </div>
        </footer>
      </div>
    </MotionConfig>
  );
}

export default App;
