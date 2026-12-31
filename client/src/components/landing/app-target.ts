export type AppAction = 'send' | 'receive';

/**
 * Where every Send and Receive button on the landing page goes.
 * Use a full URL (a download page, for example) or a "#section-id" on this page.
 */
const APP_TARGET: Record<AppAction, string> = {
  send: '#mb-cta',
  receive: '#mb-cta',
};

export function openApp(action: AppAction): void {
  const target = APP_TARGET[action];
  if (!target.startsWith('#')) {
    window.location.assign(target);
    return;
  }
  const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  const section = document.querySelector(target);
  if (!section) return;
  window.scrollTo({
    top: section.getBoundingClientRect().top + window.scrollY,
    behavior: reduced ? 'auto' : 'smooth',
  });
}
