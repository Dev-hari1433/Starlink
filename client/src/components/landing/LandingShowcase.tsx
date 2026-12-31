import { useEffect, useState } from 'react';
import {
  ArrowRight,
  Clipboard,
  HardDriveDownload,
  QrCode,
  ShieldCheck,
  Wifi,
  Zap,
} from 'lucide-react';
import type { AppAction } from './app-target.js';

interface ShowcaseItem {
  id: string;
  tabLabel: string;
  title: string;
  description: string;
  tab: AppAction;
  ctaLabel: string;
  desktopPreview: React.ReactNode;
  mobilePreview: React.ReactNode;
}

const SHOWCASE_ITEMS: ShowcaseItem[] = [
  {
    id: 'qr-pair',
    tabLabel: 'QR Pair',
    title: 'Instant QR & 6-digit code',
    description:
      'Point a phone camera at the screen or enter the short code on a laptop. No sign-up, no contacts, no app install.',
    tab: 'send',
    ctaLabel: 'Open Starlink',
    desktopPreview: (
      <div
        style={{
          height: '100%',
          background: '#fafafc',
          display: 'grid',
          gridTemplateColumns: '1.1fr 0.9fr',
          gap: '12px',
          padding: '24px 68px 24px 24px',
          alignItems: 'center',
        }}
      >
        <div>
          <div style={{ fontSize: '11px', color: '#6e6e73', marginBottom: '6px' }}>Ready to share</div>
          <div style={{ fontSize: '20px', fontWeight: 600, letterSpacing: '-0.03em', color: '#000' }}>
            Scan to connect
          </div>
          <div style={{ marginTop: '14px', fontFamily: 'Geist Mono, monospace', fontSize: '21px', letterSpacing: '0.14em', color: '#0b2bd6' }}>
            7WJLK9
          </div>
          <div style={{ marginTop: '10px', fontSize: '11px', color: '#48484a' }}>
            Secret stays inside the link fragment
          </div>
        </div>
        <div
          style={{
            justifySelf: 'center',
            width: '114px',
            height: '114px',
            borderRadius: '18px',
            background: '#fff',
            display: 'grid',
            placeItems: 'center',
            boxShadow: '0 10px 30px -16px rgba(0,0,0,0.22), inset 0 0 0 1px #e8e8ed',
          }}
        >
          <QrCode size={78} strokeWidth={1.5} color="#000" />
        </div>
      </div>
    ),
    mobilePreview: (
      <div style={{ height: '100%', background: '#000', color: '#fff', padding: '18px 10px', display: 'flex', flexDirection: 'column', justifyContent: 'space-between', textAlign: 'center' }}>
        <div style={{ fontSize: '8px', opacity: 0.7 }}>Starlink Camera</div>
        <div style={{ margin: '0 auto', width: '58px', height: '58px', borderRadius: '14px', border: '1.5px solid #fff', display: 'grid', placeItems: 'center' }}>
          <QrCode size={32} color="#fff" />
        </div>
        <div style={{ background: '#0b2bd6', borderRadius: '999px', padding: '5px', fontSize: '8px', fontWeight: 500 }}>
          Auto-connecting…
        </div>
      </div>
    ),
  },
  {
    id: 'lan-turbo',
    tabLabel: 'Same Wi-Fi',
    title: 'Full home Wi-Fi speed',
    description:
      'Devices on the same router stream straight across your local network in parallel lanes with end-to-end encryption.',
    tab: 'send',
    ctaLabel: 'Try Same Wi-Fi',
    desktopPreview: (
      <div style={{ height: '100%', background: '#09090b', color: '#fff', padding: '24px', display: 'flex', flexDirection: 'column', justifyContent: 'space-between' }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: '6px', fontSize: '11px', color: '#6ee7b7' }}>
            <Wifi size={14} /> Direct LAN active
          </span>
          <span style={{ fontSize: '11px', color: '#a1a1aa' }}>Example</span>
        </div>
        <div>
          <div style={{ fontSize: '36px', fontWeight: 500, letterSpacing: '-0.04em', fontVariantNumeric: 'tabular-nums' }}>
            541 <span style={{ fontSize: '16px', color: '#a1a1aa' }}>Mbps</span>
          </div>
          <div style={{ fontSize: '12px', color: '#a1a1aa', marginTop: '4px' }}>
            6 parallel encrypted lanes · zero internet data
          </div>
        </div>
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(6, 1fr)', gap: '6px' }}>
          {[88, 92, 84, 94, 86, 90].map((pct, i) => (
            <div key={i} style={{ height: '8px', borderRadius: '999px', background: '#27272a', overflow: 'hidden' }}>
              <div style={{ width: `${pct}%`, height: '100%', background: '#34d399' }} />
            </div>
          ))}
        </div>
      </div>
    ),
    mobilePreview: (
      <div style={{ height: '100%', background: '#09090b', color: '#fff', padding: '18px 10px', display: 'flex', flexDirection: 'column', justifyContent: 'center', alignItems: 'center', gap: '8px', textAlign: 'center' }}>
        <Wifi size={20} color="#34d399" />
        <div style={{ fontSize: '13px', fontWeight: 600 }}>Direct LAN</div>
        <div style={{ fontSize: '8px', color: '#a1a1aa' }}>Zero internet used</div>
      </div>
    ),
  },
  {
    id: 'anywhere',
    tabLabel: 'Anywhere',
    title: 'Multi-lane Internet sharing',
    description:
      'Works across different Wi-Fi and mobile networks with automatic hole-punching, parallel lanes, and resume on drop.',
    tab: 'send',
    ctaLabel: 'Share anywhere',
    desktopPreview: (
      <div style={{ height: '100%', background: '#f5f7ff', padding: '24px', display: 'flex', flexDirection: 'column', justifyContent: 'space-between' }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: '6px', fontSize: '12px', fontWeight: 500, color: '#0b2bd6' }}>
            <Zap size={14} /> Auto-switching lanes
          </span>
          <span style={{ fontSize: '11px', color: '#6e6e73' }}>Example</span>
        </div>
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(4, 1fr)', gap: '8px' }}>
          {['Lane 1', 'Lane 2', 'Lane 3', 'Lane 4'].map((lane) => (
            <div key={lane} style={{ background: '#fff', borderRadius: '12px', padding: '12px 10px', boxShadow: '0 4px 14px -8px rgba(11,43,214,0.22)' }}>
              <div style={{ fontSize: '10px', color: '#6e6e73' }}>{lane}</div>
              <div style={{ marginTop: '6px', fontSize: '12px', fontWeight: 600, color: '#0b2bd6' }}>Open</div>
            </div>
          ))}
        </div>
        <div style={{ fontSize: '12px', color: '#48484a' }}>
          Drops automatically recover and continue from the exact missing block.
        </div>
      </div>
    ),
    mobilePreview: (
      <div style={{ height: '100%', background: '#eef1ff', color: '#0b2bd6', padding: '18px 10px', display: 'flex', flexDirection: 'column', justifyContent: 'center', alignItems: 'center', gap: '6px', textAlign: 'center' }}>
        <Zap size={20} />
        <div style={{ fontSize: '11px', fontWeight: 600 }}>Anywhere</div>
        <div style={{ fontSize: '8px', color: '#48484a' }}>Wi-Fi to 5G</div>
      </div>
    ),
  },
  {
    id: 'clipboard',
    tabLabel: 'Clipboard',
    title: 'Paste text, links & screenshots',
    description:
      'Press Ctrl+V or tap Paste Clipboard to beam snippets, URLs, and images straight to your other device without re-pairing.',
    tab: 'send',
    ctaLabel: 'Beam clipboard',
    desktopPreview: (
      <div style={{ height: '100%', background: '#ffffff', padding: '24px', display: 'flex', flexDirection: 'column', justifyContent: 'space-between' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: '8px', fontSize: '12px', color: '#48484a' }}>
          <Clipboard size={14} color="#0b2bd6" /> Universal Clipboard
        </div>
        <div style={{ background: '#f5f5f7', borderRadius: '14px', padding: '16px', fontFamily: 'Geist Mono, monospace', fontSize: '12px', color: '#111' }}>
          https://your-project.local/notes
          <div style={{ marginTop: '6px', fontSize: '11px', color: '#6e6e73', fontFamily: 'Mona Sans, sans-serif' }}>
            + screenshot-2026.png · sent in same session
          </div>
        </div>
        <div style={{ fontSize: '12px', color: '#047857', display: 'flex', alignItems: 'center', gap: '6px' }}>
          <ShieldCheck size={14} /> Encrypted before leaving your tab
        </div>
      </div>
    ),
    mobilePreview: (
      <div style={{ height: '100%', background: '#f5f5f7', color: '#000', padding: '18px 10px', display: 'flex', flexDirection: 'column', justifyContent: 'center', alignItems: 'center', gap: '8px', textAlign: 'center' }}>
        <Clipboard size={20} color="#0b2bd6" />
        <div style={{ fontSize: '10px', fontWeight: 600 }}>Text received</div>
        <div style={{ background: '#000', color: '#fff', borderRadius: '999px', padding: '4px 10px', fontSize: '8px' }}>
          Copy
        </div>
      </div>
    ),
  },
  {
    id: 'disk-stream',
    tabLabel: 'Disk Save',
    title: 'Multi-GB straight to disk',
    description:
      'Large videos and backups stream directly to your drive or device storage without filling up browser memory.',
    tab: 'receive',
    ctaLabel: 'Open Receiver',
    desktopPreview: (
      <div style={{ height: '100%', background: '#f8f8fa', padding: '24px', display: 'flex', flexDirection: 'column', justifyContent: 'space-between' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: '8px', fontSize: '12px', color: '#48484a' }}>
          <HardDriveDownload size={14} color="#047857" /> Direct Disk Streaming
        </div>
        <div>
          <div style={{ fontSize: '18px', fontWeight: 600, color: '#000' }}>archive-2026.zip</div>
          <div style={{ marginTop: '8px', height: '8px', borderRadius: '999px', background: '#e4e4e7', overflow: 'hidden' }}>
            <div style={{ width: '78%', height: '100%', background: '#0b2bd6', borderRadius: '999px' }} />
          </div>
          <div style={{ marginTop: '8px', display: 'flex', justifyContent: 'space-between', fontSize: '11px', color: '#6e6e73', fontVariantNumeric: 'tabular-nums' }}>
            <span>2.34 GB of 3.00 GB</span>
            <span>Verified on completion</span>
          </div>
        </div>
        <div style={{ fontSize: '11px', color: '#6e6e73' }}>
          Automatic temp cleanup frees space as soon as you save.
        </div>
      </div>
    ),
    mobilePreview: (
      <div style={{ height: '100%', background: '#fff', color: '#000', padding: '18px 10px', display: 'flex', flexDirection: 'column', justifyContent: 'center', alignItems: 'center', gap: '6px', textAlign: 'center' }}>
        <HardDriveDownload size={20} color="#047857" />
        <div style={{ fontSize: '10px', fontWeight: 600 }}>3.00 GB</div>
        <div style={{ fontSize: '8px', color: '#047857' }}>Direct save</div>
      </div>
    ),
  },
];

interface LandingShowcaseProps {
  onEnterApp: (tab: AppAction) => void;
}

export function LandingShowcase({ onEnterApp }: LandingShowcaseProps) {
  const [active, setActive] = useState(0);
  const [progress, setProgress] = useState(0);
  const [paused, setPaused] = useState(false);

  useEffect(() => {
    const prefersReduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    if (prefersReduced || paused) return;

    const start = Date.now();
    const duration = 5200;
    const tick = window.setInterval(() => {
      if (document.hidden) return;
      const elapsed = Date.now() - start;
      const ratio = Math.min(1, elapsed / duration);
      setProgress(ratio);
      if (ratio >= 1) {
        setActive((prev) => (prev + 1) % SHOWCASE_ITEMS.length);
      }
    }, 80);

    return () => window.clearInterval(tick);
  }, [active, paused]);

  const current = SHOWCASE_ITEMS[active];

  return (
    <section
      id="features"
      data-ground="#ffffff"
      className="hw"
      aria-labelledby="mb-showcase-heading"
    >
      <div className="mb-container">
        <div className="hwt">
          <div>
            <p className="ch-k" data-mb-reveal="fade">
              Inside Starlink
            </p>
            <h2 id="mb-showcase-heading" data-mb-reveal="focus">
              Built for every transfer.
            </h2>

            <div className="hwt-caps">
              {SHOWCASE_ITEMS.map((item, idx) => (
                <div
                  key={item.id}
                  className={`hwt-cap${idx === active ? ' on' : ''}`}
                >
                  <span className="nm">{item.title}</span>
                  <span>{item.description}</span>
                </div>
              ))}
            </div>

            <button
              type="button"
              className="hwt-all"
              onClick={() => onEnterApp(current.tab)}
            >
              {current.ctaLabel}
              <span className="arr" aria-hidden="true">
                <ArrowRight size={16} strokeWidth={2.2} />
              </span>
            </button>
          </div>

          <div
            className="hwt-stage"
            data-mb-reveal="unveil"
            onMouseEnter={() => setPaused(true)}
            onMouseLeave={() => setPaused(false)}
          >
            <div className="hwt-win">
              <div className="hwt-tabbar" role="tablist" aria-label="Starlink feature previews">
                <div className="hwt-tabs">
                  {SHOWCASE_ITEMS.map((item, idx) => (
                    <button
                      key={item.id}
                      type="button"
                      role="tab"
                      aria-selected={idx === active}
                      className="hwt-tab"
                      onClick={() => {
                        setActive(idx);
                        setProgress(0);
                      }}
                    >
                      {item.tabLabel}
                    </button>
                  ))}
                </div>
              </div>

              <div
                className="hwt-view"
                style={{ ['--p' as string]: progress }}
              >
                {SHOWCASE_ITEMS.map((item, idx) => (
                  <div
                    key={item.id}
                    className={`hwt-pane${idx === active ? ' on' : ''}`}
                    aria-hidden={idx !== active}
                  >
                    {item.desktopPreview}
                  </div>
                ))}
              </div>
            </div>

            <div className="hwt-phones" aria-hidden="true">
              <div className="hwt-phone">
                <div className="hwt-screen">{current.mobilePreview}</div>
              </div>
            </div>
          </div>
        </div>
      </div>
    </section>
  );
}
