import { CheckCircle2, CloudOff, Lock, ShieldCheck } from 'lucide-react';

const GUARANTEES = [
  {
    quote:
      'Your files move straight from sender to receiver. There is no cloud bucket, no 7-day expiry link, and no server copy to delete.',
    title: 'Zero cloud storage',
    sub: 'Device-to-device transfer',
    icon: <CloudOff size={18} strokeWidth={2} />,
  },
  {
    quote:
      'The pairing secret sits after the # symbol in your share link, so browsers keep it strictly local while your devices lock every byte.',
    title: 'End-to-end encrypted',
    sub: 'DTLS 1.3 & AES-256-GCM',
    icon: <Lock size={18} strokeWidth={2} />,
  },
  {
    quote:
      'Every large file is verified in flight using hardware-accelerated block checks so multi-gigabyte drops finish intact right away.',
    title: 'Verified on arrival',
    sub: 'SHA-256 integrity checks',
    icon: <CheckCircle2 size={18} strokeWidth={2} />,
  },
];

export function LandingGuarantees() {
  return (
    <section
      data-ground="#ffffff"
      className="rv"
      aria-labelledby="mb-guarantees-heading"
    >
      <div className="mb-container">
        <div className="rv-hd">
          <div>
            <p className="ch-k" data-mb-reveal="fade">
              How it stays private
            </p>
            <h2 id="mb-guarantees-heading" data-mb-reveal="focus">
              No middleman.
            </h2>
          </div>

          <div className="rv-proof" data-mb-reveal="fade">
            <span className="rv-badge">
              <span className="rv-badge-ic" aria-hidden="true">
                <ShieldCheck size={16} />
              </span>
              <span>Zero-knowledge pairing</span>
            </span>
            <span className="rv-badge">
              <span className="rv-badge-ic" aria-hidden="true">
                <Lock size={16} />
              </span>
              <span>No account required</span>
            </span>
          </div>
        </div>

        <div className="rv-grid">
          {GUARANTEES.map((item) => (
            <figure key={item.title} className="rv-c" data-mb-reveal="rise">
              <blockquote>“{item.quote}”</blockquote>
              <figcaption>
                <span className="rv-av" aria-hidden="true">
                  {item.icon}
                </span>
                <span className="rv-who">
                  <span>{item.title}</span>
                  <span>{item.sub}</span>
                </span>
              </figcaption>
            </figure>
          ))}
        </div>
      </div>
    </section>
  );
}
