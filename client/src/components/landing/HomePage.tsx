import { useRef } from 'react';
import type { HeaderTab } from '../Header.js';
import { LandingChapters } from './LandingChapters.js';
import { LandingCtaBand } from './LandingCtaBand.js';
import { LandingFaq } from './LandingFaq.js';
import { LandingFooter } from './LandingFooter.js';
import { LandingGuarantees } from './LandingGuarantees.js';
import { LandingHero } from './LandingHero.js';
import { LandingMarquee } from './LandingMarquee.js';
import { LandingNav } from './LandingNav.js';
import { LandingPhilosophy } from './LandingPhilosophy.js';
import { LandingShowcase } from './LandingShowcase.js';
import { LandingSteps } from './LandingSteps.js';
import { useMeridianMotion } from './useMeridianMotion.js';
import './meridian-landing.css';

interface HomePageProps {
  onEnterApp: (tab: HeaderTab, pairingInput?: string) => void;
}

export function HomePage({ onEnterApp }: HomePageProps) {
  const rootRef = useRef<HTMLDivElement | null>(null);
  useMeridianMotion(rootRef);

  return (
    <div ref={rootRef} className="mb-home">
      <LandingNav onEnterApp={onEnterApp} />
      <main className="mb-main">
        <LandingHero onEnterApp={onEnterApp} />
        <LandingPhilosophy />
        <LandingShowcase onEnterApp={onEnterApp} />
        <LandingGuarantees />
        <LandingChapters onEnterApp={onEnterApp} />
        <LandingMarquee onEnterApp={onEnterApp} />
        <LandingSteps />
        <LandingFaq onEnterApp={onEnterApp} />
        <LandingCtaBand onEnterApp={onEnterApp} />
      </main>
      <LandingFooter onEnterApp={onEnterApp} />
    </div>
  );
}
