import { useEffect, useRef, useState } from 'react';
import { ArrowRight } from 'lucide-react';
import { isValidRoomId, normalizeRoomId } from '../../lib/pairing.js';
import type { HeaderTab } from '../Header.js';

interface LandingCtaBandProps {
  onEnterApp: (tab: HeaderTab, pairingInput?: string) => void;
}

export function LandingCtaBand({ onEnterApp }: LandingCtaBandProps) {
  const [joinValue, setJoinValue] = useState('');
  const [inView, setInView] = useState(false);
  const secRef = useRef<HTMLElement | null>(null);
  const cardRef = useRef<HTMLDivElement | null>(null);

  const looksReady = isValidRoomId(normalizeRoomId(joinValue)) || joinValue.includes('/r/');

  useEffect(() => {
    const sec = secRef.current;
    if (!sec) return;
    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
      setInView(true);
      return;
    }

    const obs = new IntersectionObserver(
      ([entry]) => {
        if (entry?.isIntersecting) {
          setInView(true);
        }
      },
      { threshold: 0.22 },
    );
    obs.observe(sec);

    // Smooth scroll-linked parallax for the drifting aurora blobs
    let rafId = 0;
    const updateParallax = () => {
      const r = sec.getBoundingClientRect();
      const vh = window.innerHeight;
      if (r.bottom >= -60 && r.top <= vh + 60) {
        const progress = (vh - r.top) / (vh + r.height);
        sec.style.setProperty('--cta-p', Math.max(0, Math.min(1, progress)).toFixed(3));
      }
      rafId = window.requestAnimationFrame(updateParallax);
    };
    rafId = window.requestAnimationFrame(updateParallax);

    return () => {
      obs.disconnect();
      window.cancelAnimationFrame(rafId);
    };
  }, []);

  const handlePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const el = cardRef.current;
    if (!el || e.pointerType !== 'mouse') return;
    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    const r = el.getBoundingClientRect();
    const x = e.clientX - r.left;
    const y = e.clientY - r.top;
    const nx = x / r.width - 0.5;
    const ny = y / r.height - 0.5;
    el.style.setProperty('--cm-mx', `${x.toFixed(1)}px`);
    el.style.setProperty('--cm-my', `${y.toFixed(1)}px`);
    el.style.setProperty('--cm-rx', `${(-ny * 3.4).toFixed(2)}deg`);
    el.style.setProperty('--cm-ry', `${(nx * 3.8).toFixed(2)}deg`);
  };

  const handlePointerLeave = () => {
    const el = cardRef.current;
    if (!el) return;
    el.style.setProperty('--cm-rx', '0deg');
    el.style.setProperty('--cm-ry', '0deg');
  };

  const handleJoin = (e: React.FormEvent) => {
    e.preventDefault();
    const cleaned = joinValue.trim();
    onEnterApp('receive', cleaned || undefined);
  };

  return (
    <section
      id="mb-cta"
      ref={secRef}
      data-nav-dark=""
      className={`has-gb mb-dark-zone${inView ? ' is-live' : ''}`}
      aria-labelledby="mb-cta-heading"
    >
      <div className="gb-wall" aria-hidden="true">
        <div className="gb-blob gb-b1" />
        <div className="gb-blob gb-b2" />
        <div className="gb-blob gb-b3" />
        <div className="gb-blob gb-b4" />
      </div>

      {/* Seamless sweeping edge top highlight */}
      <div className="cm-top-beam" aria-hidden="true" />

      <div className="mb-container-wide cm-wrap">
        <div
          ref={cardRef}
          className="cm"
          onPointerMove={handlePointerMove}
          onPointerLeave={handlePointerLeave}
        >
          <div className="cm-sheen" aria-hidden="true" />
          <div className="cm-rim" aria-hidden="true" />

          <div className="cm-intro">
            <h2 id="mb-cta-heading" className="cm-title">
              <span className="cm-mask">
                <span>Ready to</span>
              </span>{' '}
              <span className="cm-mask cm-mask-2">
                <span>drop?</span>
              </span>
            </h2>
            <p className="cm-lede">
              Start a private transfer in seconds, or paste a 6-character code or link below to receive files straight to your device.
            </p>
          </div>

          <div className="cm-divider" aria-hidden="true" />

          <form onSubmit={handleJoin}>
            <div className="cm-grid">
              <label className="cm-f">
                <span>Share link or 6-character room code</span>
                <span className="cm-input-wrap">
                  <input
                    type="text"
                    value={joinValue}
                    onChange={(e) => setJoinValue(e.target.value)}
                    placeholder="7WJLK9 or https://.../r/..."
                    autoCapitalize="characters"
                    autoCorrect="off"
                    spellCheck={false}
                  />
                  <span className="cm-input-beam" aria-hidden="true" />
                </span>
              </label>

              <div className="cm-f">
                <span>Transfer mode</span>
                <div className="cm-mode-val">
                  <span className="cm-live-dot" aria-hidden="true" />
                  <span>{looksReady ? 'Valid target detected' : 'Auto-detected from link'}</span>
                </div>
              </div>

              <div className="cm-actions">
                <button
                  type="submit"
                  className={`cm-btn-white${looksReady ? ' is-ready' : ''}`}
                >
                  <span className="cm-roll">
                    <span>
                      <span>{joinValue.trim() ? 'Receive now' : 'Receive files'}</span>
                      <span aria-hidden="true">{joinValue.trim() ? 'Receive now' : 'Receive files'}</span>
                    </span>
                  </span>
                  <span className="cm-btn-arr" aria-hidden="true">
                    <ArrowRight size={15} strokeWidth={2.2} />
                  </span>
                </button>
                <button
                  type="button"
                  className="cm-btn-ghost"
                  onClick={() => onEnterApp('send')}
                >
                  Send files
                </button>
              </div>
            </div>

            <p className="cm-foot-note">
              Zero cloud storage. No sign-up. Secret keys stay strictly inside your browser.
            </p>
          </form>
        </div>
      </div>
    </section>
  );
}
