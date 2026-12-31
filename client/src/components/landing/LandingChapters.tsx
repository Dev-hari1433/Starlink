import { useEffect, useRef, useState } from 'react';
import { ArrowRight, CheckCircle2, FileVideo, Lock, QrCode, ShieldCheck } from 'lucide-react';
import type { AppAction } from './app-target.js';

interface MetricTile {
  key: string;
  label: string;
  value: string;
  color: string;
  path: string;
}

const METRIC_TILES: MetricTile[] = [
  {
    key: 'lan',
    label: 'Same Wi-Fi',
    value: '541 Mbps',
    color: '#1a73e8',
    path: 'M 0 112 C 45 104, 80 86, 130 74 S 210 52, 270 46 S 350 32, 420 26 S 470 22, 500 18',
  },
  {
    key: 'wan',
    label: 'Anywhere',
    value: '16 lanes',
    color: '#d93025',
    path: 'M 0 128 C 60 124, 110 108, 175 100 S 260 88, 325 76 S 420 68, 500 62',
  },
  {
    key: 'verify',
    label: 'Verify time',
    value: '< 0.1 s',
    color: '#f9ab00',
    path: 'M 0 122 C 70 118, 130 112, 200 102 S 300 92, 380 84 S 450 82, 500 78',
  },
  {
    key: 'ram',
    label: 'Cloud stored',
    value: '0 B',
    color: '#188038',
    path: 'M 0 140 L 120 140 L 250 140 L 380 140 L 500 140',
  },
];

interface LandingChaptersProps {
  onEnterApp: (tab: AppAction) => void;
}

export function LandingChapters({ onEnterApp }: LandingChaptersProps) {
  // Ch 1: Telemetry curve draw on visibility + clickable tiles
  const hgaRef = useRef<HTMLDivElement | null>(null);
  const [drawn, setDrawn] = useState(false);
  const [activeTiles, setActiveTiles] = useState<Set<string>>(
    () => new Set(['lan', 'wan', 'verify', 'ram']),
  );

  // Ch 2: Dual phone step toggle
  const [phoneStep, setPhoneStep] = useState<0 | 1 | 2>(0);

  // Ch 3: Streaming privacy card
  const awRef = useRef<HTMLDivElement | null>(null);
  const questionText = 'What does the relay server see?';
  const [typedLen, setTypedLen] = useState(0);
  const [awStage, setAwStage] = useState<0 | 1 | 2 | 3>(0);

  useEffect(() => {
    const prefersReduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    if (prefersReduced) {
      setDrawn(true);
      setTypedLen(questionText.length);
      setAwStage(3);
      return;
    }

    const hgaEl = hgaRef.current;
    const obs1 = new IntersectionObserver(
      ([entry]) => {
        if (entry?.isIntersecting) {
          setDrawn(true);
        }
      },
      { threshold: 0.3 },
    );
    if (hgaEl) obs1.observe(hgaEl);

    const phoneTimer = window.setInterval(() => {
      if (document.hidden) return;
      setPhoneStep((s) => ((s + 1) % 3) as 0 | 1 | 2);
    }, 2600);

    let awStarted = false;
    const awTimers: number[] = [];
    const awEl = awRef.current;
    const obs2 = new IntersectionObserver(
      ([entry]) => {
        if (entry?.isIntersecting && !awStarted) {
          awStarted = true;
          let i = 0;
          const typer = window.setInterval(() => {
            i += 1;
            setTypedLen(i);
            if (i >= questionText.length) {
              window.clearInterval(typer);
              setAwStage(1);
              awTimers.push(window.setTimeout(() => setAwStage(2), 650));
              awTimers.push(window.setTimeout(() => setAwStage(3), 1250));
            }
          }, 34);
          awTimers.push(typer);
        }
      },
      { threshold: 0.35 },
    );
    if (awEl) obs2.observe(awEl);

    return () => {
      obs1.disconnect();
      obs2.disconnect();
      window.clearInterval(phoneTimer);
      awTimers.forEach((id) => {
        window.clearTimeout(id);
        window.clearInterval(id);
      });
    };
  }, []);

  const toggleTile = (key: string) => {
    setActiveTiles((prev) => {
      const next = new Set(prev);
      if (next.has(key) && next.size > 1) {
        next.delete(key);
      } else {
        next.add(key);
      }
      return next;
    });
  };

  return (
    <>
      {/* Chapter 1 — Speed (grey band, flipped) */}
      <section
        id="speed"
        data-ground="#f5f5f7"
        className="ch flip"
        aria-labelledby="mb-ch-speed"
      >
        <div className="mb-container">
          <div className="ch-row">
            <div>
              <p className="ch-k" data-mb-reveal="fade">
                Speed engine
              </p>
              <h2 id="mb-ch-speed" data-mb-reveal="focus">
                Need gigabytes moved today?
              </h2>
              <p data-mb-reveal="rise">
                Multiple encrypted lanes run side by side to keep Wi-Fi and mobile connections full, while large files stream straight to disk.
              </p>
              <button
                type="button"
                className="ch-btn"
                onClick={() => onEnterApp('send')}
              >
                <span className="rl">
                  <b>
                    <i>Try high-speed transfer</i>
                    <i aria-hidden="true">Try high-speed transfer</i>
                  </b>
                </span>
                <span className="arr-c" aria-hidden="true">
                  <ArrowRight size={17} strokeWidth={2.2} />
                </span>
              </button>
              <span className="ch-perk">No file-size cap. Verified in flight.</span>
            </div>

            <div className="ch-pic" data-mb-reveal="unveil">
              <div
                ref={hgaRef}
                className={`hga${drawn ? ' drawn' : ''}`}
                aria-label="Illustrative transfer overview"
              >
                <div className="top">
                  <span className="ttl">Transfer Overview</span>
                  <span className="ex">Example</span>
                  <span className="rng">3.00 GB video</span>
                </div>
                <div className="tiles">
                  {METRIC_TILES.map((tile) => {
                    const isOn = activeTiles.has(tile.key);
                    return (
                      <button
                        key={tile.key}
                        type="button"
                        aria-pressed={isOn}
                        className={`tl${isOn ? '' : ' off'}`}
                        style={{ ['--c' as string]: tile.color }}
                        onClick={() => toggleTile(tile.key)}
                      >
                        <small>{tile.label}</small>
                        <b>{tile.value}</b>
                      </button>
                    );
                  })}
                </div>
                <svg viewBox="0 0 500 156" className="plot" aria-hidden="true">
                  {[24, 58, 92, 126].map((y) => (
                    <line key={y} x1="0" y1={y} x2="500" y2={y} className="grid" />
                  ))}
                  {METRIC_TILES.map((tile) => (
                    <path
                      key={tile.key}
                      d={tile.path}
                      stroke={tile.color}
                      className={`ln${activeTiles.has(tile.key) ? '' : ' off'}`}
                    />
                  ))}
                </svg>
                <div className="ax" aria-hidden="true">
                  <span>0%</span>
                  <span>25%</span>
                  <span>50%</span>
                  <span>75%</span>
                  <span>100%</span>
                </div>
              </div>
            </div>
          </div>
        </div>
      </section>

      {/* Chapter 2 — Cross-Device QR Flow (white band) */}
      <section
        data-ground="#ffffff"
        className="ch"
        aria-labelledby="mb-ch-devices"
      >
        <div className="mb-container">
          <div className="ch-row">
            <div>
              <p className="ch-k" data-mb-reveal="fade">
                Phone to laptop
              </p>
              <h2 id="mb-ch-devices" data-mb-reveal="focus">
                Pair two screens in one scan.
              </h2>
              <p data-mb-reveal="rise">
                Works on iPhone, Android, Windows, Mac, and Linux inside the browser you already use. Scan with your camera or type the 6-character code.
              </p>
              <button
                type="button"
                className="ch-btn"
                onClick={() => onEnterApp('receive')}
              >
                <span className="rl">
                  <b>
                    <i>Open QR receiver</i>
                    <i aria-hidden="true">Open QR receiver</i>
                  </b>
                </span>
                <span className="arr-c" aria-hidden="true">
                  <ArrowRight size={17} strokeWidth={2.2} />
                </span>
              </button>
              <span className="ch-perk">Built-in camera scanner included.</span>
            </div>

            <div className="ch-pic" data-mb-reveal="unveil">
              <div className="ad-two" aria-label="Phone to phone pairing preview">
                <div className="ad-one left">
                  <div className="ad-ip">
                    <span className="ad-btn b1" aria-hidden="true" />
                    <span className="ad-btn b2" aria-hidden="true" />
                    <span className="ad-btn b3" aria-hidden="true" />
                    <span className="ad-btn b4" aria-hidden="true" />
                    <div className="ad-scr">
                      <div
                        style={{
                          height: '100%',
                          padding: '16px 12px',
                          background: '#fff',
                          color: '#000',
                          display: 'flex',
                          flexDirection: 'column',
                          justifyContent: 'space-between',
                          alignItems: 'center',
                          textAlign: 'center',
                        }}
                      >
                        <div style={{ fontSize: '9px', fontWeight: 600, letterSpacing: '0.08em', textTransform: 'uppercase', color: '#6e6e73' }}>
                          Sender
                        </div>
                        <div
                          style={{
                            width: '86%',
                            aspectRatio: '1',
                            borderRadius: '14px',
                            background: '#f5f5f7',
                            display: 'grid',
                            placeItems: 'center',
                          }}
                        >
                          <QrCode size={66} strokeWidth={1.5} color="#000" />
                        </div>
                        <div>
                          <div style={{ fontFamily: 'Geist Mono, monospace', fontSize: '13px', fontWeight: 600, letterSpacing: '0.14em' }}>
                            7WJLK9
                          </div>
                          <div style={{ fontSize: '9px', color: phoneStep >= 1 ? '#047857' : '#6e6e73', marginTop: '4px' }}>
                            {phoneStep === 0 ? 'Waiting for scan…' : phoneStep === 1 ? 'Receiver joined' : 'Sending 381 photos'}
                          </div>
                        </div>
                      </div>
                    </div>
                  </div>
                  <span className="nm">Send</span>
                </div>

                <div className="ad-one right">
                  <div className="ad-ip">
                    <span className="ad-btn b1" aria-hidden="true" />
                    <span className="ad-btn b2" aria-hidden="true" />
                    <span className="ad-btn b3" aria-hidden="true" />
                    <span className="ad-btn b4" aria-hidden="true" />
                    <div className="ad-scr">
                      <div
                        style={{
                          height: '100%',
                          padding: '16px 12px',
                          background: phoneStep === 0 ? '#0c0d10' : '#f5f5f7',
                          color: phoneStep === 0 ? '#fff' : '#000',
                          display: 'flex',
                          flexDirection: 'column',
                          justifyContent: 'space-between',
                          transition: 'background-color 0.45s ease, color 0.45s ease',
                        }}
                      >
                        <div style={{ fontSize: '9px', fontWeight: 600, letterSpacing: '0.08em', textTransform: 'uppercase', opacity: 0.7, textAlign: 'center' }}>
                          Receiver
                        </div>
                        <div style={{ display: 'grid', gap: '8px', textAlign: 'center', justifyItems: 'center' }}>
                          {phoneStep === 0 && (
                            <>
                              <div style={{ width: '56px', height: '56px', borderRadius: '14px', border: '1.5px dashed rgba(255,255,255,0.6)', display: 'grid', placeItems: 'center' }}>
                                <QrCode size={26} />
                              </div>
                              <div style={{ fontSize: '10px', opacity: 0.85 }}>Aim at QR code</div>
                            </>
                          )}
                          {phoneStep === 1 && (
                            <>
                              <div style={{ width: '40px', height: '40px', borderRadius: '12px', background: '#eef1ff', color: '#0b2bd6', display: 'grid', placeItems: 'center' }}>
                                <FileVideo size={20} />
                              </div>
                              <div style={{ fontSize: '11px', fontWeight: 600 }}>Incoming batch</div>
                              <div style={{ fontSize: '9px', color: '#6e6e73' }}>381 photos · 399 MB</div>
                            </>
                          )}
                          {phoneStep === 2 && (
                            <>
                              <div style={{ width: '40px', height: '40px', borderRadius: '999px', background: '#e6f4ee', color: '#047857', display: 'grid', placeItems: 'center' }}>
                                <CheckCircle2 size={22} />
                              </div>
                              <div style={{ fontSize: '11px', fontWeight: 600 }}>Saved & verified</div>
                              <div style={{ fontSize: '9px', color: '#047857' }}>All files intact</div>
                            </>
                          )}
                        </div>
                        <div
                          style={{
                            borderRadius: '999px',
                            padding: '7px 10px',
                            textAlign: 'center',
                            fontSize: '9px',
                            fontWeight: 600,
                            background: phoneStep === 0 ? 'rgba(255,255,255,0.14)' : '#0b2bd6',
                            color: '#fff',
                          }}
                        >
                          {phoneStep === 0 ? 'Scan active' : phoneStep === 1 ? 'Accept & Save' : 'Done'}
                        </div>
                      </div>
                    </div>
                  </div>
                  <span className="nm">Receive</span>
                </div>
              </div>
            </div>
          </div>
        </div>
      </section>

      {/* Chapter 3 — Zero-Knowledge Privacy Card (grey band, flips dark with #check below) */}
      <section
        id="security"
        data-ground="#f5f5f7"
        className="ch flip mb-ch-pre-dark"
        aria-labelledby="mb-ch-security"
      >
        <div className="mb-container">
          <div className="ch-row">
            <div>
              <p className="ch-k" data-mb-reveal="fade">
                Zero-knowledge privacy
              </p>
              <h2 id="mb-ch-security" data-mb-reveal="focus">
                What can anyone else see?
              </h2>
              <p data-mb-reveal="rise">
                Nothing inside your transfer. File names, previews, clipboard text, and encryption keys never touch our room coordinator.
              </p>
              <button
                type="button"
                className="ch-btn"
                onClick={() => onEnterApp('send')}
              >
                <span className="rl">
                  <b>
                    <i>Start a private drop</i>
                    <i aria-hidden="true">Start a private drop</i>
                  </b>
                </span>
                <span className="arr-c" aria-hidden="true">
                  <ArrowRight size={17} strokeWidth={2.2} />
                </span>
              </button>
              <span className="ch-perk">Secret lives solely in your link fragment.</span>
            </div>

            <div className="ch-pic aw" data-mb-reveal="unveil">
              <div ref={awRef} className="card">
                <div className="hd">
                  <ShieldCheck size={16} color="#0b2bd6" />
                  <span>Privacy Inspector</span>
                  <span className="tag">Example</span>
                </div>

                <div className="q">
                  <span className={typedLen < questionText.length ? 'caret' : ''}>
                    {questionText.slice(0, typedLen) || '\u00A0'}
                  </span>
                </div>

                <div className="ans">
                  {awStage === 1 && (
                    <span className="think" aria-label="Checking">
                      <i />
                      <i />
                      <i />
                    </span>
                  )}

                  {awStage >= 2 && (
                    <>
                      <span className="lead">
                        Only the two paired browsers unlock your content. Here is what stays visible at each layer:
                      </span>

                      <div className="it you">
                        <b>1.</b>
                        <div>
                          <em>Your two devices</em>
                          <small>
                            Full file names, thumbnails, clipboard notes, and decryption key.
                          </small>
                        </div>
                      </div>
                    </>
                  )}

                  {awStage >= 3 && (
                    <>
                      <div className="it">
                        <b>2.</b>
                        <div>
                          <em>Room coordinator</em>
                          <small>
                            Short room code <strong style={{ fontWeight: 500 }}>7WJLK9</strong> only —{' '}
                            <span className="blur">filename-secret-key</span>
                          </small>
                        </div>
                      </div>

                      <div className="it">
                        <b>3.</b>
                        <div>
                          <em>Cloud storage bucket</em>
                          <small style={{ display: 'inline-flex', alignItems: 'center', gap: '4px' }}>
                            <Lock size={12} /> None exists. Nothing is saved online.
                          </small>
                        </div>
                      </div>
                    </>
                  )}
                </div>
              </div>
            </div>
          </div>
        </div>
      </section>
    </>
  );
}
