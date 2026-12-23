import type {
  ClientSignalingMessage,
  ServerSignalingMessage,
} from '../types/protocol.js';

export function resolveSignalingUrl(): string {
  const configured = import.meta.env?.VITE_SIGNALING_URL?.trim();
  if (configured) return configured;

  const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${protocol}//${window.location.host}/ws`;
}

/**
 * Derives the HTTP(S) origin for `/health` and `/api/ice-config` from
 * `VITE_SIGNALING_URL` when frontend and signaling run on separate origins
 * (e.g. Cloudflare Pages + Cloudflare Workers). Returns `''` for same-origin.
 */
export function resolveSignalingHttpBase(rawWsUrl?: string): string {
  const configured = (rawWsUrl ?? import.meta.env?.VITE_SIGNALING_URL)?.trim();
  if (!configured) return '';
  try {
    const parsed = new URL(configured);
    if (parsed.protocol === 'wss:') return `https://${parsed.host}`;
    if (parsed.protocol === 'ws:') return `http://${parsed.host}`;
    if (parsed.protocol === 'https:' || parsed.protocol === 'http:') return parsed.origin;
  } catch {
    return '';
  }
  return '';
}

export type SignalingMessageHandler = (message: ServerSignalingMessage) => void;
export type SignalingCloseHandler = (event: CloseEvent) => void;
export type SignalingErrorHandler = (event: Event) => void;

const CONNECT_ATTEMPTS = 3;
const SLOW_ATTEMPT_MS = 3000;
const FAILED_ATTEMPT_DELAY_MS = 500;

export class SignalingClient {
  private ws: WebSocket | null = null;
  private generation = 0;
  private readonly url: string;
  private messageHandler: SignalingMessageHandler | null = null;
  private closeHandler: SignalingCloseHandler | null = null;
  private errorHandler: SignalingErrorHandler | null = null;

  constructor(url: string = resolveSignalingUrl()) {
    this.url = url;
  }

  onMessage(handler: SignalingMessageHandler): void {
    this.messageHandler = handler;
  }

  onClose(handler: SignalingCloseHandler): void {
    this.closeHandler = handler;
  }

  onError(handler: SignalingErrorHandler): void {
    this.errorHandler = handler;
  }

  /**
   * Opens the socket, starting another attempt when one is slow or fails. A single
   * lost packet otherwise leaves the browser waiting about 20 s before it reports it.
   */
  connect(): Promise<void> {
    this.close();
    const generation = ++this.generation;
    return new Promise<void>((resolve, reject) => {
      let started = 0;
      let failed = 0;
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;

      const attempt = (): void => {
        clearTimeout(timer);
        if (settled) return;
        if (generation !== this.generation) {
          settled = true;
          reject(new Error('Signaling connection was closed before opening.'));
          return;
        }
        const ws = new WebSocket(this.url);
        started += 1;
        if (started < CONNECT_ATTEMPTS) timer = setTimeout(attempt, SLOW_ATTEMPT_MS);

        ws.addEventListener('open', () => {
          if (settled || generation !== this.generation) {
            ws.close();
            return;
          }
          settled = true;
          clearTimeout(timer);
          this.adopt(ws);
          resolve();
        });
        ws.addEventListener('close', () => {
          if (settled) return;
          failed += 1;
          if (started < CONNECT_ATTEMPTS) {
            clearTimeout(timer);
            timer = setTimeout(attempt, FAILED_ATTEMPT_DELAY_MS);
          } else if (failed === started) {
            settled = true;
            reject(new Error(`Unable to connect to signaling server at ${this.url}.`));
          }
        });
      };
      attempt();
    });
  }

  private adopt(ws: WebSocket): void {
    this.ws = ws;
    ws.addEventListener('message', (event: MessageEvent<unknown>) => {
      if (typeof event.data !== 'string') return;
      try {
        const parsed = JSON.parse(event.data) as ServerSignalingMessage;
        if (parsed && typeof parsed === 'object' && typeof parsed.type === 'string') {
          this.messageHandler?.(parsed);
        }
      } catch {
        // Ignore malformed non-JSON server frames.
      }
    });
    ws.addEventListener('error', (event) => this.errorHandler?.(event));
    ws.addEventListener('close', (event) => {
      if (this.ws === ws) this.ws = null;
      this.closeHandler?.(event);
    });
  }

  send(message: ClientSignalingMessage): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      throw new Error('Signaling WebSocket is not connected.');
    }
    this.ws.send(JSON.stringify(message));
  }

  get isOpen(): boolean {
    return this.ws !== null && this.ws.readyState === WebSocket.OPEN;
  }

  close(): void {
    this.generation += 1;
    if (!this.ws) return;
    const ws = this.ws;
    this.ws = null;
    try {
      ws.close();
    } catch {
      // Socket may already be closing.
    }
  }
}
