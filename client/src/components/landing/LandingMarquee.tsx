import { useEffect, useRef, useState } from 'react';
import {
  FileArchive,
  FileImage,
  FileVideo,
  Globe,
  Laptop,
  Link2,
  Monitor,
  Smartphone,
} from 'lucide-react';
import type { HeaderTab } from '../Header.js';

const PILL_COLS: Array<Array<{ label: string; hot?: boolean; kind: 'video' | 'photo' | 'zip' | 'link' }>> = [
  [
    { label: '4K video to iPhone', hot: true, kind: 'video' },
    { label: '381 photos over Wi-Fi', kind: 'photo' },
    { label: 'Design archive to client', kind: 'zip' },
    { label: 'Paste screenshot via Ctrl+V', kind: 'link' },
    { label: 'Project folder to Mac', kind: 'zip' },
    { label: 'Raw camera clips to laptop', kind: 'video' },
  ],
  [
    { label: 'PDF deck across 5G', kind: 'link' },
    { label: '3 GB backup to Downloads', hot: true, kind: 'zip' },
    { label: 'Wi-Fi password note', kind: 'link' },
    { label: 'Drone footage to Android', kind: 'video' },
    { label: 'Wedding album direct', kind: 'photo' },
    { label: 'Code snippet in 1 tap', kind: 'link' },
  ],
  [
    { label: 'Travel videos no cloud', kind: 'video' },
    { label: 'Audio stems to producer', kind: 'zip' },
    { label: 'Scan QR on second laptop', hot: true, kind: 'link' },
    { label: 'High-res PNGs lossless', kind: 'photo' },
    { label: 'Release build to phone', kind: 'zip' },
    { label: 'Link pasted to tablet', kind: 'link' },
  ],
];

const PLATFORMS = [
  { label: 'Chrome', icon: <Globe size={15} /> },
  { label: 'Edge', icon: <Monitor size={15} /> },
  { label: 'Safari', icon: <Laptop size={15} /> },
  { label: 'Firefox', icon: <Globe size={15} /> },
  { label: 'Android', icon: <Smartphone size={15} /> },
  { label: 'iOS', icon: <Smartphone size={15} /> },
];

function PillIcon({ kind }: { kind: 'video' | 'photo' | 'zip' | 'link' }) {
  if (kind === 'video') return <FileVideo size={17} />;
  if (kind === 'photo') return <FileImage size={17} />;
  if (kind === 'zip') return <FileArchive size={17} />;
  return <Link2 size={17} />;
}

interface LandingMarqueeProps {
  onEnterApp: (tab: HeaderTab, pairingInput?: string) => void;
}

export function LandingMarquee({ onEnterApp }: LandingMarqueeProps) {
  const secRef = useRef<HTMLElement | null>(null);
  const colRefs = useRef<Array<HTMLDivElement | null>>([]);
  const [codeInput, setCodeInput] = useState('');

  useEffect(() => {
    const sec = secRef.current;
    if (!sec || window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;

    let rafId = 0;
    let drift = 0;
    let last = performance.now();

    const frame = (now: number) => {
      rafId = window.requestAnimationFrame(frame);
      const r = sec.getBoundingClientRect();
      if (r.bottom < 0 || r.top > window.innerHeight) {
        last = now;
        return;
      }
      drift += Math.min(64, now - last) * 0.014;
      last = now;
      const scrollProgress = window.innerHeight - r.top;

      colRefs.current.forEach((col, i) => {
        if (!col) return;
        const unit = col.scrollHeight / 4;
        if (unit <= 0) return;
        const dir = i % 2 === 1 ? 1 : -1;
        const offset = ((dir * (scrollProgress * 0.45 + drift)) % unit + unit) % unit;
        col.style.transform = `translate3d(0, ${(-offset).toFixed(1)}px, 0)`;
      });
    };

    rafId = window.requestAnimationFrame(frame);
    return () => window.cancelAnimationFrame(rafId);
  }, []);

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = codeInput.trim();
    if (trimmed) {
      onEnterApp('receive', trimmed);
    } else {
      onEnterApp('send');
    }
  };

  return (
    <section
      id="check"
      ref={secRef}
      data-ground="#000000"
      data-dark-ground=""
      data-nav-dark=""
      className="nx a mb-dark-zone"
      aria-labelledby="mb-check-heading"
    >
      <div className="wall" aria-hidden="true">
        {PILL_COLS.map((items, colIdx) => (
          <div
            key={colIdx}
            className="col"
            ref={(el) => {
              colRefs.current[colIdx] = el;
            }}
          >
            {[...items, ...items, ...items, ...items].map((pill, idx) => (
              <div
                key={`${colIdx}-${idx}`}
                className={`q-pill${pill.hot ? ' hot' : ''}`}
              >
                <PillIcon kind={pill.kind} />
                <span>{pill.label}</span>
              </div>
            ))}
          </div>
        ))}
      </div>

      <div className="w">
        <div className="txt">
          <h2 id="mb-check-heading" data-mb-reveal="focus">
            Right now, someone needs that file.
            <span>Send it straight there.</span>
          </h2>
          <p className="lede" data-mb-reveal="rise">
            Have a 6-character code or share link? Enter it here to connect right away — or open Send to create one.
          </p>

          <form className="nx-form" onSubmit={handleSubmit}>
            <input
              type="text"
              value={codeInput}
              onChange={(e) => setCodeInput(e.target.value)}
              placeholder="Enter 6-character code or paste link"
              aria-label="Room code or share link"
              autoCapitalize="characters"
              autoCorrect="off"
              spellCheck={false}
            />
            <button type="submit">
              {codeInput.trim() ? 'Connect now' : 'Start sending'}
            </button>
          </form>

          <ul className="nx-checks" aria-label="Supported browsers and devices">
            <li>Works directly in the browser on</li>
            {PLATFORMS.map((p) => (
              <li key={p.label}>
                {p.icon}
                <span>{p.label}</span>
              </li>
            ))}
          </ul>
        </div>
      </div>

      <span className="tag" aria-hidden="true">
        Example transfers
      </span>
    </section>
  );
}
