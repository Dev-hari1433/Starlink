import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import {
  ArrowRight,
  CloudOff,
  HardDrive,
  Link2,
  Lock,
  Smartphone,
  Zap,
} from 'lucide-react';
import type { AppAction } from './app-target.js';

interface RotatingItem {
  label: string;
  bg: string;
  fg: string;
  icon: React.ReactNode;
}

const ROTATING_ITEMS: RotatingItem[] = [
  {
    label: 'clouds',
    bg: '#0b2bd6',
    fg: '#ffffff',
    icon: <CloudOff strokeWidth={2.2} />,
  },
  {
    label: 'limits',
    bg: '#111111',
    fg: '#ffffff',
    icon: <HardDrive strokeWidth={2.2} />,
  },
  {
    label: 'logins',
    bg: '#047857',
    fg: '#ffffff',
    icon: <Lock strokeWidth={2.2} />,
  },
  {
    label: 'cables',
    bg: '#e11d48',
    fg: '#ffffff',
    icon: <Smartphone strokeWidth={2.2} />,
  },
  {
    label: 'waiting',
    bg: '#d97706',
    fg: '#ffffff',
    icon: <Zap strokeWidth={2.2} />,
  },
  {
    label: 'emails',
    bg: '#4f46e5',
    fg: '#ffffff',
    icon: <Link2 strokeWidth={2.2} />,
  },
];

interface LandingHeroProps {
  onEnterApp: (tab: AppAction) => void;
}

export function LandingHero({ onEnterApp }: LandingHeroProps) {
  const [index, setIndex] = useState(0);
  const [prevIndex, setPrevIndex] = useState<number | null>(null);
  const [clipWidth, setClipWidth] = useState<number | undefined>(undefined);
  const measureRef = useRef<HTMLSpanElement | null>(null);

  useEffect(() => {
    const prefersReduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    if (prefersReduced) return;

    const timer = window.setInterval(() => {
      if (document.hidden) return;
      setIndex((curr) => {
        setPrevIndex(curr);
        return (curr + 1) % ROTATING_ITEMS.length;
      });
    }, 2400);

    return () => window.clearInterval(timer);
  }, []);

  useLayoutEffect(() => {
    const el = measureRef.current;
    if (!el) return;
    const measure = () => {
      setClipWidth(Math.ceil(el.getBoundingClientRect().width));
    };
    measure();
    if (document.fonts?.ready) {
      document.fonts.ready.then(measure);
    }
    window.addEventListener('resize', measure, { passive: true });
    return () => window.removeEventListener('resize', measure);
  }, [index]);

  const current = ROTATING_ITEMS[index];
  const previous = prevIndex !== null ? ROTATING_ITEMS[prevIndex] : null;

  return (
    <section
      id="top"
      data-ground="#ffffff"
      className="hcl"
      tabIndex={-1}
    >
      <div className="hcl-pin">
        <div className="hcl-h">
          <h1 aria-label="Send files without clouds, limits, logins, cables, waiting, or emails">
            <span>
              <span className="hcl-wd">
                <span style={{ ['--n' as string]: 0 }}>Send</span>
              </span>{' '}
              <span className="hcl-wd">
                <span style={{ ['--n' as string]: 1 }}>files</span>
              </span>
            </span>
            <span className="hcl-line2">
              <span className="hcl-more">without</span>{' '}
              <span
                className="hcl-w"
                aria-hidden="true"
                style={clipWidth ? { width: `${clipWidth}px` } : undefined}
              >
                <i
                  key={`cur-${index}`}
                  ref={measureRef}
                  className="is-current"
                >
                  <span
                    className="hcl-ic"
                    style={{ background: current.bg, color: current.fg }}
                  >
                    {current.icon}
                  </span>
                  {current.label}
                </i>
                {previous && prevIndex !== index && (
                  <i key={`prev-${prevIndex}`} className="is-leaving">
                    <span
                      className="hcl-ic"
                      style={{ background: previous.bg, color: previous.fg }}
                    >
                      {previous.icon}
                    </span>
                    {previous.label}
                  </i>
                )}
              </span>
            </span>
          </h1>

          <div className="hcl-cta">
            <button type="button" className="b1" onClick={() => onEnterApp('send')}>
              Send files <ArrowRight size={18} strokeWidth={2} aria-hidden="true" />
            </button>
            <button type="button" className="b2" onClick={() => onEnterApp('receive')}>
              Receive with a code
            </button>
          </div>
        </div>
      </div>
    </section>
  );
}
