# Deploy Starlink on Cloudflare (`₹0`, No Credit Card, No UPI)

Starlink is configured for **Option A — Single-URL Cloudflare Worker + Static Assets + SQLite Durable Object** (`https://starlink.<your-subdomain>.workers.dev`).

- **Zero CORS** (UI, `/ws`, `/health`, and `/api/ice-config` all share one HTTPS origin).
- **Unlimited free CDN bandwidth** (`run_worker_first = ["/ws", "/health", "/api/*"]` serves HTML/JS/CSS straight from Cloudflare's edge without invoking the Worker or Durable Object).
- **Zero cold starts** (SQLite-backed `SignalHub` Durable Object with WebSocket Hibernation API).
- **Zero credit card required**.

---

## Single-URL Deploy (Recommended — Default `wrangler.toml`)

```bash
# 1. Build the React frontend
npm run build --workspace=client

# 2. Install Wrangler inside /cloudflare, sign in once, and deploy
cd cloudflare
npm install -D wrangler
npx wrangler login
npx wrangler deploy
```

Verify your live deployment:
- App: `https://starlink.<your-subdomain>.workers.dev/`
- Health: `https://starlink.<your-subdomain>.workers.dev/health`
  → returns `"status":"ok","cloudPipe":false,"runtime":"cloudflare-workers"`.

*(Optional)* Lock down `ALLOWED_ORIGINS` in `cloudflare/wrangler.toml` to your exact Workers URL (or custom domain) and re-run `npx wrangler deploy`.

---

## Real-World Speed Notes
- **Same Wi-Fi (`Direct LAN · WebRTC`):** Data flows straight across your router — never touches Cloudflare. WebRTC is limited by the browser's CPU cost. For the much faster TCP pipe, open the app from a computer on the same Wi-Fi with `npm run dev:https`.
- **Different Networks (`Direct P2P · WebRTC`):** Data flows straight device → device, up to the slower side's real ISP upload/download speed.
- **Strict 5G / Symmetric CGNAT:** The Worker only does signaling (`cloudPipe: false`), so the relay options stay hidden until you add one. If your carrier blocks or slows direct P2P, run [`/relay`](relay/README.md) on a VPS near you, set `RELAY_URL` in `wrangler.toml` and `wrangler secret put RELAY_SECRET`.
