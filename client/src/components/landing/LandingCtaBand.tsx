import { useEffect, useRef, useState } from 'react';

export function LandingCtaBand() {
  const [inView, setInView] = useState(false);
  const secRef = useRef<HTMLElement | null>(null);
  const cardRef = useRef<HTMLDivElement | null>(null);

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
              Starlink is moving out of the browser and into its own app. It is being built now and is not ready to download yet.
            </p>
          </div>

          <div className="cm-divider" aria-hidden="true" />

          <p className="cm-foot-note">Zero cloud storage. No sign-up.</p>
        </div>
      </div>
    </section>
  );
}
