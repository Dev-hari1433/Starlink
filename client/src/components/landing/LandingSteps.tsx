import { useEffect, useRef, useState } from 'react';
import { CheckCircle2, QrCode, ShieldCheck } from 'lucide-react';

const LIVE_CYCLES = [
  { title: 'Same Wi-Fi active', body: 'Direct local route locked. Zero internet data used.' },
  { title: 'Anywhere P2P active', body: 'Parallel lanes streaming across mobile networks.' },
  { title: 'SHA-256 verified', body: 'Saved straight to disk and checked intact.' },
];

export function LandingSteps() {
  const gridRef = useRef<HTMLDivElement | null>(null);
  const [played, setPlayed] = useState([false, false, false]);
  const [liveIdx, setLiveIdx] = useState(0);

  useEffect(() => {
    const prefersReduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    if (prefersReduced) {
      setPlayed([true, true, true]);
      return;
    }

    const timers: number[] = [];
    let isOn = false;
    const grid = gridRef.current;

    const trigger = () => {
      timers.forEach((id) => window.clearTimeout(id));
      timers.length = 0;
      timers.push(window.setTimeout(() => setPlayed([true, false, false]), 0));
      timers.push(window.setTimeout(() => setPlayed([true, true, false]), 360));
      timers.push(window.setTimeout(() => setPlayed([true, true, true]), 720));
    };

    const obs = new IntersectionObserver(
      ([entry]) => {
        if (entry?.isIntersecting && !isOn) {
          isOn = true;
          trigger();
        } else if (!entry?.isIntersecting && isOn) {
          isOn = false;
        }
      },
      { threshold: 0.2 },
    );

    if (grid) obs.observe(grid);

    const liveTimer = window.setInterval(() => {
      if (document.hidden) return;
      setLiveIdx((prev) => (prev + 1) % LIVE_CYCLES.length);
    }, 3000);

    return () => {
      obs.disconnect();
      timers.forEach((id) => window.clearTimeout(id));
      window.clearInterval(liveTimer);
    };
  }, []);

  return (
    <section
      data-ground="#ffffff"
      className="hs hs3 mb-hs-post-dark"
      aria-labelledby="mb-steps-heading"
    >
      <div className="mb-container">
        <div className="hs-head">
          <h2 id="mb-steps-heading" data-mb-reveal="focus">
            How it works
          </h2>
          <p data-mb-reveal="rise">
            Three short steps from picking a file to seeing it verified on the other screen.
          </p>
        </div>

        <div ref={gridRef} className="ha-grid hb">
          <article className={`ha-c${played[0] ? ' play' : ''}`}>
            <div className="vis" aria-hidden="true">
              <div className="ios-pick">
                <span className="bar" />
                <div className="tx">
                  <div className="top">
                    <span className="t">3 files ready</span>
                    <span className="w">now</span>
                  </div>
                  <span className="s">2.4 GB · Ready on your device</span>
                </div>
                <span className="ok">Ready</span>
              </div>
            </div>
            <p className="k">Step 1</p>
            <h3>Pick files or paste</h3>
            <p className="d">
              Drop photos, folders, or large videos — or press Ctrl+V to send a screenshot, link, or copied note.
            </p>
            <p className="r">Nothing uploads yet.</p>
          </article>

          <article className={`ha-c${played[1] ? ' play' : ''}`}>
            <div className="vis" aria-hidden="true">
              <div className="ios-pair">
                <span className="ic">
                  <QrCode size={18} />
                </span>
                <div className="tx">
                  <div className="top">
                    <span className="t">Starlink</span>
                    <span className="w">now</span>
                  </div>
                  <span className="s">Code 7WJLK9 paired</span>
                  <span className="b">Direct key verified locally on both screens.</span>
                </div>
              </div>
            </div>
            <p className="k">Step 2</p>
            <h3>Scan or enter the code</h3>
            <p className="d">
              Scan the QR code with your phone camera for instant pairing, or type the 6-character code on another laptop.
            </p>
            <p className="r">No account or app install.</p>
          </article>

          <article className={`ha-c${played[2] ? ' play' : ''}`}>
            <div className="vis" aria-hidden="true">
              {LIVE_CYCLES.map((cycle, idx) => (
                <div
                  key={cycle.title}
                  className={`ios-live${idx === liveIdx ? ' cur' : ''}`}
                >
                  <span className="ic">
                    {idx === 2 ? <CheckCircle2 size={18} /> : <ShieldCheck size={18} />}
                  </span>
                  <div className="tx">
                    <div className="top">
                      <span className="t">{cycle.title}</span>
                      <span className="w">live</span>
                    </div>
                    <span className="b">{cycle.body}</span>
                  </div>
                </div>
              ))}
            </div>
            <p className="k">Step 3</p>
            <h3>Stream and verify</h3>
            <p className="d">
              Accept on the receiver to stream straight to disk. If the connection blips, it resumes automatically from where it stopped.
            </p>
            <p className="r">Checked byte-for-byte.</p>
          </article>
        </div>
      </div>
    </section>
  );
}
