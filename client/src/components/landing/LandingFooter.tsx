import { useEffect, useRef, useState } from 'react';
import { ArrowRight, Check, Copy } from 'lucide-react';
import type { HeaderTab } from '../Header.js';

interface LandingFooterProps {
  onEnterApp: (tab: HeaderTab) => void;
}

const WORDMARK_LETTERS = ['S', 't', 'a', 'r', 'l', 'i', 'n', 'k'];

function formatLocalTime(now: Date) {
  let hours = now.getHours();
  const minutes = now.getMinutes().toString().padStart(2, '0');
  const suffix = hours >= 12 ? 'PM' : 'AM';
  hours = hours % 12 || 12;
  return { hours: String(hours), minutes, suffix };
}

export function LandingFooter({ onEnterApp }: LandingFooterProps) {
  const [copied, setCopied] = useState(false);
  const [time, setTime] = useState(() => formatLocalTime(new Date()));
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);
  const panelRef = useRef<HTMLDivElement | null>(null);
  const origin = typeof window !== 'undefined' ? window.location.origin : '';
  const displayOrigin = origin.replace(/^https?:\/\//, '') || 'Starlink';

  useEffect(() => {
    const id = window.setInterval(() => {
      setTime(formatLocalTime(new Date()));
    }, 15_000);
    return () => window.clearInterval(id);
  }, []);

  const handlePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const el = panelRef.current;
    if (!el || e.pointerType !== 'mouse') return;
    const r = el.getBoundingClientRect();
    el.style.setProperty('--mx', `${e.clientX - r.left}px`);
    el.style.setProperty('--my', `${e.clientY - r.top}px`);
  };

  const handleCopyOrigin = async () => {
    try {
      await navigator.clipboard.writeText(origin);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1800);
    } catch {
      // Ignore clipboard failures in restricted contexts.
    }
  };

  const getLetterWaveClass = (idx: number) => {
    if (hoverIdx === null) return '';
    const dist = Math.abs(idx - hoverIdx);
    if (dist === 0) return ' is-wave-0';
    if (dist === 1) return ' is-wave-1';
    if (dist === 2) return ' is-wave-2';
    return '';
  };

  return (
    <footer className="mf" style={{ ['--rev' as string]: 1 }}>
      <div
        ref={panelRef}
        className="mf-glass-panel"
        onPointerMove={handlePointerMove}
      >
        <div className="mf-glint" aria-hidden="true" />
        <div className="mf-rim" aria-hidden="true" />

        <div className="mf-head">
          <div className="mf-head-left">
            <h2 className="mf-title">
              Private file sharing, straight between browsers
            </h2>
            <button
              type="button"
              className={`mf-copy-pill${copied ? ' done' : ''}`}
              onClick={handleCopyOrigin}
            >
              <span className="mf-copy-host">{displayOrigin}</span>
              <span className="mf-copy-ic" aria-hidden="true">
                {copied ? <Check size={14} strokeWidth={2.2} /> : <Copy size={14} strokeWidth={1.9} />}
              </span>
              <span className="mf-copy-tip">{copied ? 'Copied' : 'Copy link'}</span>
            </button>
          </div>

          <div className="mf-side">
            <p className="mf-now" aria-label={`Local time ${time.hours}:${time.minutes} ${time.suffix}`}>
              <span className="mf-where">Local device. Working everywhere.</span>
              <span className="mf-time">
                {time.hours}
                <span className="colon">:</span>
                {time.minutes} {time.suffix}
              </span>
            </p>

            <div className="mf-cta-row">
              <button
                type="button"
                className="mf-cta-white"
                onClick={() => onEnterApp('send')}
              >
                <span className="mf-roll">
                  <span>
                    <span>Send files</span>
                    <span aria-hidden="true">Send files</span>
                  </span>
                </span>
                <span className="mf-cta-arr" aria-hidden="true">
                  <ArrowRight size={14} strokeWidth={2.2} />
                </span>
              </button>
              <button
                type="button"
                className="mf-cta-outline"
                onClick={() => onEnterApp('receive')}
              >
                Receive
              </button>
            </div>
          </div>
        </div>

        <div className="mf-cols">
          <div>
            <h3>Features</h3>
            <ul>
              <li><a href="#features">QR Pairing</a></li>
              <li><a href="#speed">Same Wi-Fi Turbo</a></li>
              <li><a href="#speed">Anywhere Multi-Lane</a></li>
              <li><a href="#security">Zero-Knowledge</a></li>
              <li><a href="#faq">Straight Answers</a></li>
            </ul>
          </div>

          <div>
            <h3>App</h3>
            <ul>
              <li>
                <button type="button" className="mf-link" onClick={() => onEnterApp('send')}>
                  Send Files
                </button>
              </li>
              <li>
                <button type="button" className="mf-link" onClick={() => onEnterApp('receive')}>
                  Receive Files
                </button>
              </li>
              <li><a href="#check">Join With Code</a></li>
              <li><a href="#mb-cta">Quick Start</a></li>
            </ul>
          </div>

          <div className="mf-col-right">
            <h3>Guarantees</h3>
            <ul>
              <li><span className="mf-note">No cloud storage</span></li>
              <li><span className="mf-note">No accounts required</span></li>
              <li><span className="mf-note">Secrets stay in your link</span></li>
            </ul>
          </div>
        </div>
      </div>

      <span
        className="mf-mark"
        aria-hidden="true"
        onMouseLeave={() => setHoverIdx(null)}
      >
        {WORDMARK_LETTERS.map((ch, idx) => (
          <span
            key={idx}
            className={`L${getLetterWaveClass(idx)}`}
            style={{ ['--i' as string]: idx }}
            onMouseEnter={() => setHoverIdx(idx)}
          >
            <span className="L-glyph">{ch}</span>
            {idx === WORDMARK_LETTERS.length - 1 && <span className="deg">°</span>}
          </span>
        ))}
      </span>

      <div className="mf-legal-wrap">
        <div className="mf-legal">
          <span>Starlink — Direct encrypted peer-to-peer transfer. No cloud storage, no accounts.</span>
          <span>Browser-native · End-to-end verified</span>
        </div>
      </div>
    </footer>
  );
}
