<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./docs/assets/banner-dark.svg" />
  <source media="(prefers-color-scheme: light)" srcset="./docs/assets/banner-light.svg" />
  <img alt="Starlink — Direct private file transfer, straight between browsers" src="./docs/assets/banner-dark.svg" width="100%" />
</picture>

<br />
<br />

[![Live Demo](https://img.shields.io/badge/LIVE_DEMO-starlink.tonystark1.workers.dev-2563eb?style=for-the-badge&logo=cloudflare&logoColor=white)](https://starlink.tonystark1.workers.dev)
[![React 19](https://img.shields.io/badge/React-19-0f172a?style=for-the-badge&logo=react&logoColor=61dafb)](https://react.dev)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.8-0f172a?style=for-the-badge&logo=typescript&logoColor=3178c6)](https://www.typescriptlang.org)
[![WebRTC](https://img.shields.io/badge/WebRTC-DTLS_1.3-0f172a?style=for-the-badge&logo=webrtc&logoColor=34d399)](https://webrtc.org)
[![Zero-Knowledge](https://img.shields.io/badge/Security-Zero--Knowledge-059669?style=for-the-badge&logo=letsencrypt&logoColor=white)](#security-model)

<br />

**[Live App](https://starlink.tonystark1.workers.dev)** · **[Why Starlink](#why-starlink)** · **[Architecture](#architecture)** · **[Performance Engine](#performance--storage-engine)** · **[Security Model](#security-model)** · **[Quick Start](#quick-start)** · **[Deploy](#production-deployment)**

<br />

</div>

---

**Starlink** is a zero-knowledge, cross-platform peer-to-peer file, folder, and clipboard transfer app that runs straight inside Windows, macOS, Linux, Android, and iOS browsers.

There are **no accounts**, **no cloud file uploads**, and **no artificial file-size caps**. Files stream directly between devices over **multi-lane WebRTC DataChannels** (or **AES-256-GCM LAN TCP Turbo** on local Wi-Fi), verified in real time with hardware-accelerated **4 MB Block Merkle SHA-256** and written straight to disk so multi-gigabyte videos never blow up browser RAM.

> **Try it live:** **[starlink.tonystark1.workers.dev](https://starlink.tonystark1.workers.dev)** — hosted on Cloudflare Workers Free + SQLite Durable Objects with zero cold starts and zero server-side file storage.

---

<div align="center">
  <img src="./docs/assets/app-send-dark.png" alt="Starlink dark-mode Send interface showing drag-and-drop files, folders, paste clipboard, and text composer" width="92%" />
  <br />
  <sub><em>Starlink's distraction-free workspace — drop files or folders, press <code>Ctrl+V</code> / <code>⌘V</code> to beam screenshots or text, and pair by QR or 6-character code.</em></sub>
</div>

---

## Why Starlink?

| Capability | **Starlink** | Cloud Drives (Drive / WeTransfer) | Basic WebRTC Demos |
| :--- | :---: | :---: | :---: |
| **Zero cloud storage** (files never sit on a server) | **Yes** | No | Yes |
| **No sign-up or account required** | **Yes** | Rarely | Yes |
| **QR / Link fragment secrets** (never sent to server) | **Yes** | No | Rarely |
| **Standalone 6-char room code** (ECDH P-256 + 4-digit SAS) | **Yes** | N/A | No |
| **Multi-GB streaming with zero RAM bloat** (FSA / OPFS / SW) | **3-tier engine** | Server-side | Usually crashes tab |
| **Parallel multi-`RTCPeerConnection` striping** | **Up to 8 lanes (LAN) / 16 lanes (WAN)** | N/A | 1 lane |
| **On-the-fly integrity verification** (no full readback) | **4 MB Merkle SHA-256** | Post-upload | Slow / none |
| **Universal clipboard sharing** (text, URLs, screenshots, files) | **Built in** | No | No |
| **LAN TCP Turbo** (AES-256-GCM 512 KB slabs on home Wi-Fi) | **Built in** | No | No |
| **Mobile sleep & reconnect resilience** | **60s grace token + tail watchdog** | N/A | Drops transfer |

---

## Highlights

- **4 Effortless Pairing Entry Points** — Native phone camera QR scan, in-app QR scanner (`@yudiel/react-qr-scanner` with camera switch & torch), pasting a full share link, or typing just the **6-character room code** (case-insensitive, ignores spaces/dashes).
- **Universal Clipboard Beaming** — Press `Ctrl+V` / `⌘V` (or tap **Paste Clipboard** / **Type / Paste Text** on mobile) to send screenshots, links, code snippets, notes, and copied OS files straight into an already-connected session — no re-scanning required.
- **Dual-Mode Smart Networking** — Toggle between **Same Wi-Fi (Fastest LAN)** (local router direct + LAN TCP Turbo) and **Anywhere (Internet / Auto)** (STUN/TURN-assisted multi-lane WebRTC P2P), with automatic mode switching when a receiver opens a share link.
- **60 FPS Off-Main-Thread Pipeline** — Chunking, framing, optional `deflate-raw` compression, 4 MB Merkle hashing, and disk writes all execute inside dedicated Sender and Receiver Web Workers using zero-copy transferable `ArrayBuffer`s.
- **Adaptive Editorial UI** — Full Light/Dark theme (`starlink-theme`), smooth Motion choreography honoring `prefers-reduced-motion`, tabular-nums live speed/ETA readouts (`MB/s` ↔ `Mbps`), route badge (`Direct LAN` / `Direct P2P` / `Encrypted Relay`), and a plain-English privacy model with zero raw networking jargon.
- **Self-Cleaning Browser Storage** — Automatically sweeps orphaned OPFS temp files on startup, deletes temp data after saving or closing a session, revokes object URLs, and recycles idle workers so tab memory drops straight back to baseline.

---

## Architecture

Starlink separates **tiny zero-knowledge signaling** from the **encrypted peer-to-peer data plane**. The signaling backend only brokers room IDs and WebRTC handshake messages — it never sees filenames, sizes, contents, or encryption keys.

```mermaid
flowchart LR
    subgraph Sender["Sender Browser"]
        SUI["React 19 UI + Zustand"]
        SW["Sender Web Worker (4 MB slabs + Merkle SHA-256)"]
        ST["Transport Engine (Multi-lane WebRTC / LAN AES-256-GCM)"]
        SUI <--> SW
        SW <-->|"Transferable ArrayBuffers"| ST
    end

    subgraph Signal["Zero-Knowledge Signaling"]
        SIG["Node.js ws Server OR Cloudflare Worker + SQLite SignalHub DO"]
    end

    subgraph Receiver["Receiver Browser"]
        RT["Transport Engine (Ordered / Parallel Lanes)"]
        RW["Receiver Web Worker (Dedup BitSet + Merkle SHA-256)"]
        DISK["3-Tier Disk Writer (FSA -> OPFS -> SW Stream)"]
        RUI["React 19 UI + Save / Copy / ZIP"]
        RT <-->|"Zero-copy pass-through"| RW
        RW --> DISK
        RW --> RUI
    end

    Sender -.->|"1. Ephemeral SDP / ICE / Auth only"| SIG
    SIG -.->|"Metadata-free relay"| Receiver
    ST <==>|"2A. Direct LAN (Wi-Fi / Local Router)"| RT
    ST <==>|"2B. Direct P2P (STUN Hole-Punched DTLS 1.3)"| RT
```

### Dual Zero-Knowledge Pairing Flows

```mermaid
sequenceDiagram
    autonumber
    participant S as Sender Browser
    participant G as Signaling Server (Zero-Knowledge)
    participant R as Receiver Browser

    Note over S: Creates 6-char room ID (excludes 0/O/1/I/l)
    S->>G: create-room
    G-->>S: roomId + reconnectToken (60s grace)

    alt Path A: QR Code or Share Link (/r/ROOM?m=w#secret)
        S-->>R: QR / URL with 128-bit #secret fragment (never sent to server)
        R->>G: join-room (roomId only)
        S->>R: auth-challenge (via signaling relay)
        R->>S: auth-response (HMAC-SHA256 using #secret)
        Note over S,R: Instant zero-click verification
    else Path B: Standalone 6-Character Code (no #secret)
        R->>G: join-room (roomId)
        S->>R: Ephemeral ECDH P-256 public key
        R->>S: Ephemeral ECDH P-256 public key
        Note over S,R: Both derive shared 256-bit key + 4-digit SAS code
        Note over S: Sender taps "Approve Connection (Code: 4829)"
    end

    S<<-->>R: Direct WebRTC DTLS 1.3 lanes (or AES-256-GCM LAN TCP Turbo)
```

---

## Performance & Storage Engine

### Scientifically Tuned Device & Network Profiles

Every transport profile is tuned to prevent `dcSCTP` bufferbloat, UDP fragmentation collapse, and mobile tab OOM crashes (`client/src/lib/device-profile.ts`):

| Profile | Default Lanes | Max Lanes | Read Slab | Prefetch Window | Per-Lane Backpressure | Small-File RAM Pool |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: |
| **LAN pipe · Desktop** | `6` | `8` | `4 MB` | `8 MB` read-ahead | `2 MB` high / `1 MB` low | `256 MB` (`<= 8 MB` files) |
| **LAN pipe · Mobile** | `4` | `8` | `1 MB` | `2 MB` read-ahead | `2 MB` high / `512 KB` low | `32 MB` (`<= 4 MB` files) |
| **WebRTC · Desktop** | `4` nearby, `16` far | `16` | `4 MB` | `24 MB` | `512 KB` growing to `6 MB` | `256 MB` (`<= 8 MB` files) |
| **WebRTC · Mobile** | `4` nearby, `8` far | `8` | `1 MB` | `12 MB` | `512 KB` growing to `3 MB` | `32 MB` (`<= 4 MB` files) |
| **Turbo Relay** | `6` | `6` | `4 MB` | `8 MB` read-ahead | `2 MB` high / `1 MB` low | — |

### Routes and measured speed

Both browsers ran on the same machine, so each number includes sending *and* receiving.

| Route | When it is used | 4-core cloud server | Ryzen 3 7320U laptop (earlier version) |
| :--- | :--- | :---: | :---: |
| **Direct LAN · TCP Turbo** | **Same Wi-Fi**, app opened from a local server (`npm run dev:https` or `npm run start:lan`) | 510–530 Mbps | 290–410 Mbps |
| **E2EE Turbo Relay** | **Anywhere**, when a [relay](relay/README.md) is configured and direct is blocked or slow | 425–495 Mbps | 260–365 Mbps |
| **Direct WebRTC** | **Anywhere** by default, and **Same Wi-Fi** on a hosted site | 125–250 Mbps | 40–75 Mbps |

Nearby, direct WebRTC is limited by the browser's own CPU cost: a bare data channel with no app
code reaches 240–310 Mbps on that server and 45–60 Mbps on that laptop. Over the internet it is
limited by distance. A browser speeds each connection up by a fixed step per round trip, so on an
emulated 40 ms link 4 lanes reached 24–27 Mbps and 16 lanes 72–88 Mbps.
Run `npm run test:e2e` to measure your own machine.

Key transport safeguards:
- **Zero fake speed spikes:** Sender speed and per-file progress track bytes that have left the device, and a closed lane's unsent buffer is subtracted again.
- **Automatic promotion:** In **Auto**, a transfer over 10 MB moves to the relay if WebRTC cannot connect in 5 s, lands on TURN, or stays under 25 Mbps for 5 s. Only the byte ranges the receiver is missing are sent. One stuck lane does not count while the others stay fast.
- **Chunk size:** `64 KB`, stepping the next transfer down to `32 KB` and `16 KB` above 180 ms RTT or on stalls.
- **Automatic lanes:** Direct WebRTC starts with 4 lanes when the round trip is under 12 ms, otherwise with 16 (8 on phones). It then adds lanes only while each step makes the transfer at least 15% faster.
- **No dead wait at the end:** Chunks stuck behind a slow lane are sent again over idle ones, and the receiver's requests for them do not have to queue behind that lane.
- **Staggered auxiliary lanes:** Opens Lanes `1 → 2 → 3` progressively with `iceCandidatePoolSize: 2` on auxiliary connections so routers and NAT tables are never flooded with simultaneous offer storms.
- **Active SCTP Deadlock Breaker:** If a lane holds `>= 128 KB` buffered with `0` bytes drained for `4s`, Starlink replaces that lane and sends only its missing chunks again.
- **Smart on-the-fly compression:** Uses native `CompressionStream('deflate-raw')` for compressible content and automatically bypasses videos, archives, and images that do not shrink.

### 3-Tier Direct-to-Disk Receiver Engine

Files never accumulate as giant in-memory `Blob`s on large transfers:

1. **Tier 1 — File System Access API (Desktop Chromium):** `showSaveFilePicker` (single file) or `showDirectoryPicker` (multi-file batch) invoked directly on the user click gesture — streams straight to your target drive with **0 bytes in OPFS** and **0 bytes in RAM**.
2. **Tier 2 — OPFS (`FileSystemSyncAccessHandle` in Worker):** Primary engine for Firefox, Safari, Android, and iOS — writes coalesced blocks directly into `/fluxdrop-temp/`, verifies inline, exports cleanly (plus **Save All as ZIP** for batches), and deletes temp files on save or exit.
3. **Tier 3 — Service Worker Direct Stream (`fluxdrop-sw.js`):** Secure-context fallback for **Firefox Private Windows** and **Chrome Incognito** where OPFS is blocked — streams ordered chunks through a `ReadableStream` directly to Downloads using a strict **`12 MB` `stream-credit` window** and 10-second SW keepalive.
4. **Hard safety guard:** Blocks silently buffering `> 500 MB` into RAM on insecure plain-HTTP origins (`http://<lan-ip>`) and guides the user straight to HTTPS.

### In-Flight 4 MB Block Merkle SHA-256

Instead of reading a 3 GB file back from disk after transfer (which can freeze browsers for minutes):
- Every file is divided into fixed **4 MB logical blocks**.
- Both Sender and Receiver hash each block **once while it is already in RAM** using hardware-accelerated `crypto.subtle.digest('SHA-256', block)` (CPU SHA-NI).
- Only the 32-byte digest per block is kept — a **3 GB file needs just 24 KB of digests** (`768 × 32 B`).
- Works seamlessly with out-of-order multi-lane arrivals via a bounded active block window and finishes root verification (`SHA-256(concat(blockHashes))`) in milliseconds.

---

## Security Model

| Layer | Guarantee |
| :--- | :--- |
| **Transport Encryption** | Mandatory **DTLS 1.3** on WebRTC DataChannels; **AES-256-GCM** with per-frame 96-bit random IV and 128-bit auth tag on LAN TCP Turbo / Cloud Pipe. |
| **Key Material** | Share links embed a **128-bit random secret** in the `#fragment`, which browsers never transmit in HTTP requests or WebSocket upgrades. Code-only joins use ephemeral **ECDH P-256** + a human-checked **4-digit verification code**. |
| **Peer Authentication** | HMAC-SHA256 challenge-response runs before any WebRTC SDP offer/answer is exchanged. Failed join attempts are rate-limited. |
| **Server Blindness** | Signaling stores only ephemeral room metadata (unused invitations expire after 10 min, paired rooms when either side leaves; 60s sender reconnect grace token) — zero file names, zero payloads, zero keys. |
| **Room Codes** | 6-character alphabet (`ABCDEFGHJKLMNPQRSTUVWXYZ23456789`) avoids visually ambiguous `0/O`, `1/I/l`. |

---

## Deep Dive Specs

<details>
<summary><strong>📦 Binary Wire Framing Layout</strong></summary>

<br />

All multi-byte integers are **big-endian** (`DataView`, `littleEndian = false`). See [`client/src/lib/chunk-frame.ts`](client/src/lib/chunk-frame.ts) and [`client/src/lib/lan-crypto.ts`](client/src/lib/lan-crypto.ts).

**WebRTC DataChannel — Raw Chunk Frame (`12-byte` header):**
```text
 0                   1                   2                   3
 0 1 2 3 4 5 6 7 8 9 0 1 2 3 4 5 6 7 8 9 0 1 2 3 4 5 6 7 8 9 0 1
+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+
|                        fileIndex (u32)                        |
+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+
|                       chunkIndex (u32)                        |
+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+
|                      payloadLength (u32)                      |
+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+
|                  raw file chunk bytes ...                     |
+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+
```

**WebRTC DataChannel — Compressed Chunk Frame (`20-byte` header):**
- `magic (u32)` = `0xFFFFFFFD`, `fileIndex (u32)`, `chunkIndex (u32)`, `rawLength (u32)`, `compLength (u32)`, followed by `deflate-raw` payload.

**LAN TCP Turbo / Cloud Pipe — Encrypted Envelope + Slab Frame:**
- Outer envelope: `1B msgType` (`0x01` control, `0x02` chunk, `0x03` slab, `0x04` compressed slab) + `12B AES-256-GCM IV` + ciphertext + `16B auth tag`.
- Inner `0x03` slab header (`16 bytes`): `fileIndex (u32)` + `offsetHigh (u32)` + `offsetLow (u32)` + `payloadLength (u32)` — supports multi-terabyte offsets safely without 32-bit overflow.
- Inner `0x04` compressed slab header (`20 bytes`): `fileIndex (u32)` + `offsetHigh (u32)` + `offsetLow (u32)` + `rawLength (u32)` + `compLength (u32)`.

</details>

<details>
<summary><strong>🗂️ Repository Structure</strong></summary>

<br />

```text
Starlink/
├── client/                        # React 19 + Vite 6 + Tailwind v4 SPA
│   ├── public/
│   │   └── fluxdrop-sw.js         # Tier-3 ReadableStream download Service Worker
│   ├── src/
│   │   ├── components/            # Send/Receive panels, QR scanner, telemetry, stepper
│   │   │   └── landing/           # Editorial landing page, showcase, FAQ, smooth scroll
│   │   ├── lib/
│   │   │   ├── storage/           # FSA, OPFS detection, and SW stream adapters
│   │   │   ├── webrtc-session.ts  # Multi-lane WebRTC + LAN/Cloud session orchestrator
│   │   │   ├── transport/         # WebSocket and QUIC lanes used inside the workers
│   │   │   ├── block-assembler.ts # Hashes and writes whole 4 MB blocks from one buffer
│   │   │   ├── pipe-resume.ts     # Turns the receiver's BitSet into ranges to send
│   │   │   ├── lan-crypto.ts      # AES-256-GCM envelope & multi-TB slab framing
│   │   │   ├── chunk-frame.ts     # 12B / 20B WebRTC binary framing
│   │   │   ├── merkle-hash.ts     # In-flight 4 MB Block Merkle SHA-256
│   │   │   ├── device-profile.ts  # LAN/WAN desktop & mobile tuning profiles
│   │   │   ├── pairing.ts         # Unified URL / QR / 6-char room-code parser
│   │   │   ├── telemetry.ts       # Wire-drained speed, ETA & SCTP deadlock breaker
│   │   │   ├── opfs-cleanup.ts    # Orphan temp-storage sweeper
│   │   │   └── zip-store.ts       # Zero-compression store-mode batch ZIP export
│   │   ├── store/useTransferStore.ts
│   │   └── workers/               # Dedicated sender.worker.ts & receiver.worker.ts
│   └── tests/                     # Unit & integration tests
├── relay/                         # Standalone E2EE relay for a VPS (WebSocket + optional QUIC)
├── e2e/                           # Two-browser Playwright suite and speed benchmarks
├── server/                        # Node.js signaling, LAN stream pipe and static hosting
│   ├── src/                       # protocol, room-id, room-store, signaling-server
│   ├── tests/                     # Signaling, room and relay-ticket tests
│   └── Dockerfile                 # Production multi-stage Node 22 Alpine container
├── cloudflare/                    # Zero-cost single-URL Worker + SQLite Durable Object
│   ├── src/                       # index.ts (SignalHub DO + Assets), room-store, protocol
│   ├── tests/                     # Worker signaling test suite
│   └── wrangler.toml              # Static Assets SPA + run_worker_first routing
├── docs/assets/                   # Adaptive SVG hero banners & app preview screenshot
├── CLOUDFLARE_DEPLOY.md           # Step-by-step zero-cost Cloudflare Workers guide
├── fly.toml                       # Fly.io regional signaling + Cloud Pipe config
└── package.json                   # npm workspaces root (concurrently dev runner)
```

</details>

<details>
<summary><strong>⚙️ Environment Variables</strong></summary>

<br />

**Frontend (`client/.env.example` → `client/.env`):**
| Variable | Purpose | Default |
| :--- | :--- | :--- |
| `VITE_SIGNALING_URL` | Explicit `wss://` signaling URL (blank uses the page's own origin) | `""` |
| `VITE_RELAY_URL` | Overrides the relay address the signaling server hands out | `""` |
| `VITE_STUN_URLS` | Comma-separated STUN servers for **Anywhere** mode | Cloudflare + Google STUN |
| `VITE_TURN_URL` | Optional TURN relay URL(s) for strict corporate/carrier NATs | `""` |
| `VITE_TURN_USERNAME` | Optional TURN username | `""` |
| `VITE_TURN_CREDENTIAL` | Optional TURN credential | `""` |

**Node Signaling Server (`server/.env.example`):**
| Variable | Purpose | Default |
| :--- | :--- | :--- |
| `PORT` | HTTP/WebSocket listen port | `3001` |
| `HOST` | Bind interface (`0.0.0.0` enables LAN phone testing) | `0.0.0.0` |
| `ROOM_TTL_MS` | How long an unused invitation lives | `600000` (10 min) |
| `MAX_PAYLOAD_BYTES` | Max signaling JSON frame size | `65536` (64 KB) |
| `ALLOWED_ORIGINS` | Comma-separated allowed WebSocket `Origin` values | `""` (any in dev) |
| `ENABLE_CLOUD_PIPE` | Let this server relay `/stream/:room/:lane` itself | `true` |
| `RELAY_URL` / `RELAY_SECRET` | Standalone relay address and its shared key (see [relay](relay/README.md)) | `""` |
| `STATIC_DIR` | Built client to serve from the same port | `client/dist` if built |
| `STUN_URLS` | STUN list returned by `GET /api/ice-config` | Cloudflare + Google STUN |
| `CLOUDFLARE_TURN_KEY_ID` | Optional server-side Cloudflare Calls TURN key ID | `""` |
| `CLOUDFLARE_TURN_API_TOKEN` | Optional server-side Cloudflare Calls TURN API token | `""` |

</details>

<details>
<summary><strong>🧪 Testing & Verification</strong></summary>

<br />

Unit tests cover framing, crypto, pairing, flow control, hashing, storage, resume planning and signaling. The end-to-end suite pairs two real Chromium contexts and moves real bytes over WebRTC, the LAN pipe and the relay, first against the Node server and then against `wrangler dev`:

```bash
npm run typecheck
npm test
npm run build
npm run test:e2e
```

</details>

---

## Quick Start

### Prerequisites
- **Node.js** `>= 20` (recommended `22 LTS`) and `npm`

### Run Locally

```bash
git clone https://github.com/Dev-hari1433/Starlink.git
cd Starlink
npm install
npm run dev
```

- **Web App:** `http://localhost:5173`
- **Signaling Health:** `http://localhost:5173/health` (signaling runs inside the dev server)

### Test Laptop ↔ Phone Over Home Wi-Fi (HTTPS for Camera)

Mobile browsers require **HTTPS** for both the in-app QR scanner and hardware Web Crypto (`crypto.subtle`) on LAN IPs:

```bash
npm run dev:https
```

1. Open the printed **Network** URL (e.g., `https://192.168.1.42:5173`) on your phone and accept the one-time self-signed dev certificate warning.
2. On your laptop, drop files/folders (or paste clipboard items) and generate the QR code.
3. On your phone, switch to **Receive Files → Scan QR Code** (or scan with your native camera app).
4. If your router isolates Wi-Fi clients and local discovery times out, tap **Switch to Internet / Auto Mode**.

> **Windows note:** Root `package.json` pins `"overrides": { "rollup": "npm:@rollup/wasm-node@^4.71.1" }` so `vite build` works smoothly even when Windows Application Control blocks native `.node` addons.

---

## Production Deployment

### Option 1 — Single-URL Cloudflare Workers (`₹0`, No Credit Card)

Deploy **both** the React SPA and the zero-knowledge signaling server on one HTTPS origin using **Workers Static Assets + SQLite Durable Objects** (`SignalHub`):

```bash
npm run build --workspace=client
cd cloudflare
npm install -D wrangler
npx wrangler login
npx wrangler deploy
```

- Serves static assets straight from Cloudflare's edge CDN (unlimited free bandwidth) via `run_worker_first = ["/ws", "/health", "/api/*"]`.
- Zero cold starts, zero CORS, zero credit card required.
- Full walkthrough in [`CLOUDFLARE_DEPLOY.md`](CLOUDFLARE_DEPLOY.md).

### Option 2 — Split Deployment (Fly.io / VPS + Vercel / Cloudflare Pages)

For strict 5G/carrier networks that throttle UDP WebRTC, run the Node.js signaling server (`server/Dockerfile` / `fly.toml`) with `ENABLE_CLOUD_PIPE=true` (ideally on a Linux VPS with **TCP BBR** enabled):

```bash
fly launch --config fly.toml --no-deploy
fly secrets set ENABLE_CLOUD_PIPE=true ALLOWED_ORIGINS=https://your-app.pages.dev
fly deploy --config fly.toml
```

Enable TCP BBR on a self-hosted Linux VPS for maximum Port-443 throughput:

```bash
sudo ./relay/tune-linux-bbr.sh
```

Point `VITE_SIGNALING_URL` on your frontend host (Vercel config in [`client/vercel.json`](client/vercel.json)) to `wss://<your-server>/ws`.

---

## Browser Compatibility

| Platform | Send & Receive | Direct Disk Tier | QR Camera Scanner |
| :--- | :---: | :--- | :---: |
| **Chrome / Edge / Brave (Desktop)** | Full | File System Access API (`0 B` OPFS) | Webcam + Code |
| **Firefox (Desktop)** | Full | OPFS / SW `ReadableStream` (Private) | Webcam + Code |
| **Safari (macOS / iOS)** | Full | OPFS (`FileSystemSyncAccessHandle`) | Native + In-App |
| **Chrome / Android** | Full | OPFS + Mobile RAM-safe profile | Native + In-App |

---

<div align="center">

Built by **[Dev-hari1433](https://github.com/Dev-hari1433)** · Open the live app at **[starlink.tonystark1.workers.dev](https://starlink.tonystark1.workers.dev)**

</div>
