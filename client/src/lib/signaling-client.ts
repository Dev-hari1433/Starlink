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

export class SignalingClient {
  private ws: WebSocket | null = null;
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

  connect(): Promise<void> {
    this.close();
    return new Promise<void>((resolve, reject) => {
      const ws = new WebSocket(this.url);
      this.ws = ws;
      let settled = false;

      const onOpen = () => {
        if (settled) return;
        settled = true;
        resolve();
      };

      const onError = (event: Event) => {
        if (!settled) {
          settled = true;
          reject(new Error(`Unable to connect to signaling server at ${this.url}.`));
          return;
        }
        this.errorHandler?.(event);
      };

      const onMessage = (event: MessageEvent<unknown>) => {
        if (typeof event.data !== 'string') return;
        try {
          const parsed = JSON.parse(event.data) as ServerSignalingMessage;
          if (parsed && typeof parsed === 'object' && typeof parsed.type === 'string') {
            this.messageHandler?.(parsed);
          }
        } catch {
          // Ignore malformed non-JSON server frames.
        }
      };

      const onClose = (event: CloseEvent) => {
        if (this.ws === ws) {
          this.ws = null;
        }
        if (!settled) {
          settled = true;
          reject(new Error('Signaling connection closed before opening.'));
          return;
        }
        this.closeHandler?.(event);
      };

      ws.addEventListener('open', onOpen);
      ws.addEventListener('error', onError);
      ws.addEventListener('message', onMessage);
      ws.addEventListener('close', onClose);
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
