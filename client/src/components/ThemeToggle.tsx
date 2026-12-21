import { useEffect, useState } from 'react';
import { Moon, Sun } from 'lucide-react';

export function ThemeToggle() {
  const [isDark, setIsDark] = useState<boolean>(() => {
    if (typeof document === 'undefined') return false;
    return document.documentElement.classList.contains('dark');
  });

  useEffect(() => {
    const media = window.matchMedia('(prefers-color-scheme: dark)');
    const onChange = (event: MediaQueryListEvent) => {
      try {
        if (localStorage.getItem('starlink-theme') || localStorage.getItem('fluxdrop-theme')) return;
      } catch {
        // Ignore storage restrictions.
      }
      document.documentElement.classList.toggle('dark', event.matches);
      setIsDark(event.matches);
    };
    media.addEventListener('change', onChange);
    return () => media.removeEventListener('change', onChange);
  }, []);

  const toggle = () => {
    const next = !isDark;
    document.documentElement.classList.toggle('dark', next);
    setIsDark(next);
    try {
      localStorage.setItem('starlink-theme', next ? 'dark' : 'light');
    } catch {
      // Ignore storage restrictions.
    }
  };

  return (
    <button
      type="button"
      onClick={toggle}
      aria-label={isDark ? 'Switch to light mode' : 'Switch to dark mode'}
      title={isDark ? 'Switch to light mode' : 'Switch to dark mode'}
      className="flex h-11 w-11 cursor-pointer items-center justify-center rounded-full border border-line bg-surface text-ink-secondary transition-colors hover:border-line-strong hover:bg-surface-subtle hover:text-ink"
    >
      {isDark ? <Sun className="h-[18px] w-[18px]" strokeWidth={1.85} /> : <Moon className="h-[18px] w-[18px]" strokeWidth={1.85} />}
    </button>
  );
}
