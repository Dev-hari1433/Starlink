import { ArrowUpRight, CheckCircle2, FileVideo, Laptop, ShieldCheck, Smartphone } from 'lucide-react';

export function LandingPhilosophy() {
  return (
    <section
      id="about"
      data-ground="#ffffff"
      className="fo"
      aria-labelledby="mb-philosophy-heading"
    >
      <div className="mb-container">
        <div className="fo-grid">
          <div className="fo-copy" data-mb-reveal="focus">
            <h2 id="mb-philosophy-heading">Built to skip the cloud.</h2>
            <p>
              Two browsers talk straight to each other. Your files never sit on a
              third-party server waiting for someone to download them.
            </p>
          </div>

          <figure className="fo-card" data-mb-reveal="unveil" data-mb-parallax="">
            <div className="fo-ph is-light">
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                <span
                  style={{
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: '6px',
                    fontSize: '13px',
                    fontWeight: 500,
                    color: '#48484a',
                    background: 'rgba(255,255,255,0.86)',
                    padding: '6px 12px',
                    borderRadius: '999px',
                    boxShadow: '0 2px 8px rgba(0,0,0,0.05)',
                  }}
                >
                  <Laptop size={15} /> Sender browser
                </span>
                <ArrowUpRight size={18} color="#0b2bd6" />
              </div>

              <div
                style={{
                  background: '#ffffff',
                  borderRadius: '20px',
                  padding: '20px',
                  boxShadow: '0 18px 40px -24px rgba(0,0,0,0.2)',
                }}
              >
                <div style={{ display: 'flex', alignItems: 'center', gap: '12px', marginBottom: '14px' }}>
                  <div
                    style={{
                      width: '40px',
                      height: '40px',
                      borderRadius: '12px',
                      background: '#eef1ff',
                      color: '#0b2bd6',
                      display: 'grid',
                      placeItems: 'center',
                    }}
                  >
                    <FileVideo size={20} />
                  </div>
                  <div>
                    <div style={{ fontSize: '15px', fontWeight: 500, color: '#000' }}>project-cut-4k.mp4</div>
                    <div style={{ fontSize: '13px', color: '#6e6e73', fontVariantNumeric: 'tabular-nums' }}>
                      3.00 GB · Ready to beam
                    </div>
                  </div>
                </div>
                <div
                  style={{
                    display: 'flex',
                    justifyContent: 'space-between',
                    alignItems: 'center',
                    paddingTop: '12px',
                    borderTop: '1px solid #f0f0f3',
                    fontSize: '13px',
                    color: '#48484a',
                  }}
                >
                  <span>Room code</span>
                  <strong style={{ fontFamily: 'Geist Mono, monospace', letterSpacing: '0.12em', color: '#000' }}>
                    7WJLK9
                  </strong>
                </div>
              </div>
            </div>
            <figcaption>
              <b>Drop anything</b>
              <span>Files, folders, screenshots, or pasted text</span>
            </figcaption>
          </figure>

          <figure className="fo-card" data-mb-reveal="unveil" data-mb-parallax="">
            <div className="fo-ph is-dark">
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                <span
                  style={{
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: '6px',
                    fontSize: '13px',
                    fontWeight: 500,
                    color: '#d4d4d8',
                    background: 'rgba(255,255,255,0.1)',
                    padding: '6px 12px',
                    borderRadius: '999px',
                    border: '1px solid rgba(255,255,255,0.14)',
                  }}
                >
                  <Smartphone size={15} /> Receiver device
                </span>
                <ShieldCheck size={18} color="#34d399" />
              </div>

              <div
                style={{
                  background: 'rgba(255,255,255,0.08)',
                  border: '1px solid rgba(255,255,255,0.16)',
                  borderRadius: '20px',
                  padding: '20px',
                  backdropFilter: 'blur(16px)',
                }}
              >
                <div style={{ fontSize: '13px', color: 'rgba(255,255,255,0.68)', marginBottom: '6px' }}>
                  Verified on arrival
                </div>
                <div style={{ fontSize: '28px', fontWeight: 500, letterSpacing: '-0.03em', marginBottom: '12px' }}>
                  Direct to disk
                </div>
                <div
                  style={{
                    height: '6px',
                    borderRadius: '999px',
                    background: 'rgba(255,255,255,0.14)',
                    overflow: 'hidden',
                    marginBottom: '12px',
                  }}
                >
                  <div style={{ width: '100%', height: '100%', background: '#34d399', borderRadius: '999px' }} />
                </div>
                <div style={{ display: 'flex', alignItems: 'center', gap: '8px', fontSize: '13px', color: '#6ee7b7' }}>
                  <CheckCircle2 size={15} />
                  <span>Intact byte-for-byte</span>
                </div>
              </div>
            </div>
            <figcaption>
              <b>Saved straight down</b>
              <span>Zero cloud copy left behind</span>
            </figcaption>
          </figure>
        </div>
      </div>
    </section>
  );
}
