/**
 * The removed in-browser sharing app left a service worker and temporary transfer
 * files in returning visitors' browsers. Nothing else cleans them up now.
 */
export async function retireWebApp(): Promise<void> {
  try {
    const registrations = (await navigator.serviceWorker?.getRegistrations()) ?? [];
    await Promise.all(registrations.map((registration) => registration.unregister()));
  } catch {
    // Service workers are unavailable in this context.
  }
  try {
    const root = await navigator.storage?.getDirectory?.();
    await root?.removeEntry('fluxdrop-temp', { recursive: true });
  } catch {
    // Nothing was left behind, or storage is unavailable.
  }
}
