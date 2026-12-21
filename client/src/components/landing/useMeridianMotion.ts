import { useEffect } from 'react';
import Lenis from 'lenis';

/**
 * Coordinates the Meridian-style homepage motion behaviors while mounted:
 * - Lenis smooth wheel glide (lerp 0.10, wheelMultiplier 0.48, disabled under reduced motion)
 * - Section ground crossfade ([data-ground] crossing 35% viewport height)
 * - Transparent nav scrolled blur & solid dark-band switch
 * - Layout-measured reveal choreography (focus, rise, fade, unveil + parallax, line)
 * - Pinned curtain footer sizing, letter reveal (--rev), and glass blur toggle
 */
export function useMeridianMotion(rootRef: React.RefObject<HTMLDivElement | null>) {
  useEffect(() => {
    const root = rootRef.current;
    if (!root) return;

    const html = document.documentElement;
    const prefersReduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    const cleanups: Array<() => void> = [];

    html.classList.add('mb-landing-active');
    html.classList.add('nav-blur-on');

    // --- 1. Lenis smooth wheel scroll (skip touch & reduced motion) ---
    let lenis: Lenis | null = null;
    let lenisRaf = 0;
    if (!prefersReduced) {
      lenis = new Lenis({
        lerp: 0.1,
        wheelMultiplier: 0.48,
        smoothWheel: true,
        syncTouch: false,
      });
      const raf = (time: number) => {
        lenis?.raf(time);
        lenisRaf = window.requestAnimationFrame(raf);
      };
      lenisRaf = window.requestAnimationFrame(raf);

      // Anchor links glide via Lenis
      const onAnchorClick = (e: MouseEvent) => {
        const target = (e.target as HTMLElement | null)?.closest('a[href^="#"]') as HTMLAnchorElement | null;
        if (!target) return;
        const id = target.getAttribute('href');
        if (!id || id === '#') return;
        const dest = root.querySelector(id) as HTMLElement | null;
        if (!dest) return;
        e.preventDefault();
        lenis?.scrollTo(dest, { offset: 0, duration: 1.05 });
      };
      root.addEventListener('click', onAnchorClick);
      cleanups.push(() => {
        root.removeEventListener('click', onAnchorClick);
        window.cancelAnimationFrame(lenisRaf);
        lenis?.destroy();
        lenis = null;
      });
    } else {
      html.classList.add('sf-static');
      cleanups.push(() => html.classList.remove('sf-static'));
    }

    // --- 2. Ground crossfade ([data-ground] crossing 35% of viewport) ---
    const groundSections = [...root.querySelectorAll<HTMLElement>('[data-ground]')];
    if (groundSections.length > 0) {
      html.setAttribute('data-grounded', '');
      const setGround = (bg: string, dark: boolean) => {
        html.style.setProperty('--ground', bg);
        if (dark) {
          html.setAttribute('data-ground-dark', '');
        } else {
          html.removeAttribute('data-ground-dark');
        }
      };
      const updateGround = () => {
        const threshold = window.innerHeight * 0.35;
        let active = groundSections[0];
        for (const sec of groundSections) {
          const rect = sec.getBoundingClientRect();
          if (rect.top <= threshold) {
            active = sec;
          }
        }
        const color = active.dataset.ground || '#ffffff';
        const isDark = active.hasAttribute('data-dark-ground') || color === '#000' || color === '#000000';
        setGround(color, isDark);
      };
      updateGround();
      window.addEventListener('scroll', updateGround, { passive: true });
      window.addEventListener('resize', updateGround, { passive: true });
      cleanups.push(() => {
        window.removeEventListener('scroll', updateGround);
        window.removeEventListener('resize', updateGround);
        html.removeAttribute('data-grounded');
        html.removeAttribute('data-ground-dark');
        html.style.removeProperty('--ground');
      });
    }

    // --- 3. Nav scrolled blur & solid white ink over dark contact/footer ---
    const updateNav = () => {
      const y = window.scrollY;
      html.classList.toggle('nav-scrolled', y > 24);

      const darkBands = [...root.querySelectorAll<HTMLElement>('[data-nav-dark]')];
      const probeY = 40;
      const ctaEl = root.querySelector<HTMLElement>('#mb-cta');
      const nearEnd =
        window.scrollY + window.innerHeight >= document.documentElement.scrollHeight - 24;
      const overDark =
        darkBands.some((el) => {
          const r = el.getBoundingClientRect();
          return r.top <= probeY && r.bottom >= probeY;
        }) ||
        Boolean(ctaEl && ctaEl.getBoundingClientRect().bottom <= probeY) ||
        nearEnd;
      html.classList.toggle('nav-solid', overDark);
      html.classList.toggle('at-foot', nearEnd);
    };
    updateNav();
    window.addEventListener('scroll', updateNav, { passive: true });
    window.addEventListener('resize', updateNav, { passive: true });
    cleanups.push(() => {
      window.removeEventListener('scroll', updateNav);
      window.removeEventListener('resize', updateNav);
      html.classList.remove('nav-scrolled', 'nav-solid', 'at-foot');
    });

    // --- 4. Reveal choreography (focus / rise / fade / unveil / line) ---
    const revealEls = [...root.querySelectorAll<HTMLElement>('[data-mb-reveal]')];
    if (prefersReduced) {
      revealEls.forEach((el) => el.classList.add('is-in'));
    } else {
      html.classList.add('reveal-on');
      const parallaxEls = [...root.querySelectorAll<HTMLElement>('[data-mb-parallax]')];
      const checkReveals = () => {
        const vh = window.innerHeight;
        for (const el of revealEls) {
          const r = el.getBoundingClientRect();
          if (r.top < vh * 0.95 && r.bottom > 0) {
            el.classList.add('is-in');
          } else if (r.top > vh * 1.15) {
            el.classList.remove('is-in');
          }
        }
        // Subtle vertical parallax (±16px) on unveil frames
        for (const el of parallaxEls) {
          const r = el.getBoundingClientRect();
          if (r.bottom < -40 || r.top > vh + 40) continue;
          const progress = (r.top + r.height * 0.5 - vh * 0.5) / vh;
          const shift = Math.max(-16, Math.min(16, progress * -28));
          el.style.setProperty('--mb-py', `${shift.toFixed(1)}px`);
        }
      };
      const onFocusIn = (e: FocusEvent) => {
        const target = (e.target as HTMLElement | null)?.closest('[data-mb-reveal]');
        if (target) target.classList.add('is-in');
      };
      checkReveals();
      const rafCheck = window.requestAnimationFrame(checkReveals);
      window.addEventListener('scroll', checkReveals, { passive: true });
      window.addEventListener('resize', checkReveals, { passive: true });
      root.addEventListener('focusin', onFocusIn);
      cleanups.push(() => {
        window.cancelAnimationFrame(rafCheck);
        window.removeEventListener('scroll', checkReveals);
        window.removeEventListener('resize', checkReveals);
        root.removeEventListener('focusin', onFocusIn);
        html.classList.remove('reveal-on');
      });
    }

    // --- 5. Footer curtain pin + wordmark sizing + scroll-tied letter rise (--rev) ---
    const footer = root.querySelector<HTMLElement>('footer.mf');
    const mark = footer?.querySelector<HTMLElement>('.mf-mark');
    const contact = root.querySelector<HTMLElement>('#mb-cta');

    if (footer) {
      const measureFooter = () => {
        const prevPinned = footer.classList.contains('is-pinned');
        footer.classList.remove('is-pinned');
        footer.style.height = 'auto';

        // Fit giant wordmark cleanly to content container width
        if (mark && window.innerWidth >= 768) {
          const containerWidth = Math.min(window.innerWidth, 1316) - 48;
          const prevDisplay = mark.style.display;
          mark.style.setProperty('--ms', '100px');
          mark.style.display = 'inline-flex';
          mark.style.width = 'max-content';
          const measuredWidth = mark.getBoundingClientRect().width || 620;
          mark.style.display = prevDisplay;
          mark.style.width = '';
          const byWidth = (containerWidth / measuredWidth) * 100 * 0.96;
          const byHeight = Math.max(96, window.innerHeight * 0.22);
          const targetFontSize = Math.min(byWidth, byHeight, 220);
          mark.style.setProperty(
            '--ms',
            `${Math.max(84, targetFontSize).toFixed(1)}px`,
          );
        }

        const naturalHeight = footer.scrollHeight;
        const canPin = window.innerWidth >= 768 && naturalHeight <= window.innerHeight + 2;
        footer.style.height = '';
        footer.classList.toggle('is-pinned', canPin);
        footer.classList.add('is-measured');

        if (prevPinned !== canPin) {
          updateFooterReveal();
        }
      };

      const updateFooterReveal = () => {
        if (prefersReduced) {
          footer.style.setProperty('--rev', '1');
          footer.classList.add('is-shown');
          return;
        }
        const vh = window.innerHeight;
        if (!footer.classList.contains('is-pinned')) {
          const fr = footer.getBoundingClientRect();
          const rev = Math.max(0, Math.min(1, (vh - fr.top) / Math.max(240, fr.height * 0.75)));
          footer.style.setProperty('--rev', rev.toFixed(3));
          footer.classList.toggle('is-shown', fr.top < vh);
          return;
        }
        if (contact) {
          const cr = contact.getBoundingClientRect();
          // Reveal starts when the bottom of #contact crosses the bottom of the viewport
          const uncovered = Math.max(0, vh - cr.bottom);
          const rev = Math.max(0, Math.min(1, uncovered / Math.max(280, vh * 0.85)));
          footer.style.setProperty('--rev', rev.toFixed(3));
          footer.classList.toggle('is-shown', uncovered > 4);
        }
      };

      measureFooter();
      updateFooterReveal();
      const resizeTimer = window.setTimeout(() => {
        measureFooter();
        updateFooterReveal();
      }, 250);
      if (document.fonts?.ready) {
        document.fonts.ready.then(() => {
          measureFooter();
          updateFooterReveal();
        });
      }
      window.addEventListener('resize', measureFooter, { passive: true });
      window.addEventListener('scroll', updateFooterReveal, { passive: true });
      cleanups.push(() => {
        window.clearTimeout(resizeTimer);
        window.removeEventListener('resize', measureFooter);
        window.removeEventListener('scroll', updateFooterReveal);
      });
    }

    return () => {
      html.classList.remove('mb-landing-active', 'nav-blur-on');
      cleanups.forEach((fn) => fn());
    };
  }, [rootRef]);
}
