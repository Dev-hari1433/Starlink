# Starlink relay

A small server that passes already encrypted file data between two paired browsers when a
direct connection is blocked or slow. It keeps nothing on disk and never sees a key, a file
name or a readable byte.

Signaling stays on the Cloudflare Worker (or the Node server). Only bulk data comes here.

## Run it on a VPS

Pick a server close to your users, open TCP 443 (and UDP 4433 if you want QUIC), then:

```bash
sudo ./tune-linux-bbr.sh
docker build -t starlink-relay .
docker run -d --restart unless-stopped --network host \
  -e RELAY_SECRET="$(openssl rand -base64 32 | tee relay.key)" starlink-relay
RELAY_DOMAIN=relay.example.com caddy run --config Caddyfile
```

Give the signaling server the same key and the public address:

| Signaling server | Settings |
| --- | --- |
| Cloudflare Worker | `RELAY_URL = "wss://relay.example.com"` in `wrangler.toml`, then `wrangler secret put RELAY_SECRET` |
| Node server | `RELAY_URL` and `RELAY_SECRET` environment variables |

The app then offers the relay automatically. See [.env.example](.env.example) for every option.

## How it works

- `/stream/:room/:lane` is a WebSocket pipe. The two peers of a room open the same lanes, and
  each message is forwarded whole. When one side reads slowly the relay stops reading the
  other at 16 MB per lane, so memory stays bounded.
- Access needs a ticket that the signaling server signs once both devices have verified each
  other. A ticket is valid for one room and expires with it.
- `ENABLE_WEBTRANSPORT=true` adds HTTP/3. The app tries QUIC first, measures both pipes on the
  real transfer, and keeps the faster one.

`GET /health` reports status and, when enabled, the QUIC address.
