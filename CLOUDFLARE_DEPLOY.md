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
- **Same Wi-Fi (`Direct LAN · WebRTC`):** Data flows straight across your router — never touches Cloudflare.
- **Different Networks (`Direct P2P · WebRTC`):** Data flows straight device → device, up to the slower side's real ISP upload/download speed.
- **Strict 5G / Symmetric CGNAT:** Because Workers Free runs signaling-only (`cloudPipe: false`), the **Cloud Pipe** toggle stays cleanly hidden. If your carrier blocks direct P2P and you later want a Port-443 TCP relay, you can deploy `/server` on an India VPS (e.g., Hostinger India via UPI) with `ENABLE_CLOUD_PIPE=true`.
