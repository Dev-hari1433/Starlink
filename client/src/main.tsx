import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App.js';
import { registerFluxDropServiceWorker } from './lib/storage/sw-stream-adapter.js';
import './index.css';

// Register lightweight zero-RAM streaming download Service Worker on secure contexts.
if (typeof window !== 'undefined' && window.isSecureContext) {
  void registerFluxDropServiceWorker();
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
