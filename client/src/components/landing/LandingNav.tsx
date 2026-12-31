import { useEffect, useState } from 'react';
import { ArrowRight } from 'lucide-react';
import type { AppAction } from './app-target.js';

interface LandingNavProps {
  onEnterApp: (tab: AppAction) => void;
}

const NAV_LINKS = [
  { href: '#features', label: 'Features' },
  { href: '#speed', label: 'Speed' },
  { href: '#security', label: 'Security' },
  { href: '#faq', label: 'FAQ' },
];

export function LandingNav({ onEnterApp }: LandingNavProps) {
  const [menuOpen, setMenuOpen] = useState(false);

  useEffect(() => {
    if (!menuOpen) return;
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setMenuOpen(false);
    };
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.body.style.overflow = prevOverflow;
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [menuOpen]);

  const handleAction = (tab: AppAction) => {
    setMenuOpen(false);
    onEnterApp(tab);
  };

  return (
    <>
      <div className="mb-nav-blur" aria-hidden="true" />

      <header className={`mb-header${menuOpen ? ' menu-open' : ''}`}>
        <div className="mb-header-inner">
          <a href="#top" className="mb-logo" aria-label="Starlink home">
            Starlink<sup>°</sup>
          </a>

          <nav aria-label="Primary navigation">
            <ul className="mb-nav-links">
              {NAV_LINKS.map((item) => (
                <li key={item.href}>
                  <a href={item.href} className="mb-nav-link">
                    {item.label}
                  </a>
                </li>
              ))}
            </ul>
          </nav>

          <div className="mb-nav-actions">
            <button
              type="button"
              className="mb-pill-outline"
              onClick={() => handleAction('receive')}
            >
              <span>Receive a file</span>
              <span className="arw-dot" aria-hidden="true">
                <ArrowRight />
              </span>
            </button>

            <button
              type="button"
              className="mb-pill-solid"
              onClick={() => handleAction('send')}
            >
              <span className="hv-roll-inner">
                <span className="hv-roll-track">
                  <span>Send files</span>
                  <span aria-hidden="true">Send files</span>
                </span>
              </span>
            </button>
          </div>

          <button
            type="button"
            className="mb-burger"
            aria-label={menuOpen ? 'Close menu' : 'Open menu'}
            aria-expanded={menuOpen}
            aria-controls="mb-mobile-menu"
            onClick={() => setMenuOpen((prev) => !prev)}
          >
            <span />
            <span />
          </button>
        </div>
      </header>

      {menuOpen && (
        <>
          <div
            className="mb-mobile-veil"
            aria-hidden="true"
            onClick={() => setMenuOpen(false)}
          />
          <div id="mb-mobile-menu" className="mb-mobile-sheet" role="dialog" aria-label="Navigation menu">
            <ul>
              {NAV_LINKS.map((item) => (
                <li key={item.href}>
                  <a href={item.href} onClick={() => setMenuOpen(false)}>
                    <span>{item.label}</span>
                  </a>
                </li>
              ))}
            </ul>
            <div className="mb-mobile-btns">
              <button
                type="button"
                className="m-primary"
                onClick={() => handleAction('send')}
              >
                Send files
              </button>
              <button
                type="button"
                className="m-secondary"
                onClick={() => handleAction('receive')}
              >
                Receive a file
              </button>
            </div>
          </div>
        </>
      )}
    </>
  );
}
