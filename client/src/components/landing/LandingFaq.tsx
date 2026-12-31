import { ArrowRight } from 'lucide-react';
import type { AppAction } from './app-target.js';

const ANSWERS = [
  {
    word: 'Free.',
    q: 'Do I need an account or plan?',
    a: 'No sign-up, no email, and no upload quota. Open Starlink in two browsers and start sending right away.',
  },
  {
    word: 'Private.',
    q: 'Can the server read my files?',
    a: 'No. Pairing secrets stay after the # symbol in your browser, and every transfer is encrypted end-to-end.',
  },
  {
    word: 'Direct.',
    q: 'Does it work on the same Wi-Fi?',
    a: 'Yes. Same Wi-Fi mode keeps data on your local router so transfers stay fast without spending mobile data.',
  },
  {
    word: 'Any size.',
    q: 'Can I send multi-GB videos?',
    a: 'Yes. Files stream straight to disk on desktop and mobile so huge transfers never crash browser memory.',
  },
];

interface LandingFaqProps {
  onEnterApp: (tab: AppAction) => void;
}

export function LandingFaq({ onEnterApp }: LandingFaqProps) {
  return (
    <section
      id="faq"
      data-ground="#ffffff"
      className="hs hs4"
      aria-labelledby="mb-faq-heading"
    >
      <div className="mb-container">
        <div className="hs-head sa-h">
          <h2 id="mb-faq-heading" data-mb-reveal="focus">
            Straight answers
          </h2>
          <p data-mb-reveal="rise">
            Everything you need to know before sending your first batch.
          </p>
        </div>

        <div className="sf-grid">
          {ANSWERS.map((item) => (
            <article key={item.word} className="sf-c" data-mb-reveal="rise">
              <p className="w">{item.word}</p>
              <h3 className="q">{item.q}</h3>
              <p className="a">{item.a}</p>
            </article>
          ))}
        </div>

        <div className="sa-cta" data-mb-reveal="fade">
          <p>Got a file waiting right now?</p>
          <button type="button" onClick={() => onEnterApp('send')}>
            <span>Open Starlink</span>
            <span className="sa-arr" aria-hidden="true">
              <ArrowRight size={15} strokeWidth={2.2} />
            </span>
          </button>
        </div>
      </div>
    </section>
  );
}
