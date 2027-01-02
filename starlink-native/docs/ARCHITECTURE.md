# Starlink native engine: architecture

Encrypted, resumable, multi-gigabit file transfer. Everything below describes
protocol version 1 as implemented in this workspace.

## Crates

| Crate | Responsibility |
|---|---|
| `starlink-protocol` | Wire format, block plan, BLAKE3 integrity, resume bitmap, identity handshake, 4-digit code. No I/O. |
| `starlink-storage` | Slab pool, blocking I/O workers, source reading, part files, `redb` checkpoints, path safety. |
| `starlink-transport` | `TransportSession` with two engines (parallel TCP + TLS 1.3, `iroh` QUIC) and the router that picks one. |
| `starlink-discovery` | mDNS, tickets, 6-character codes. |
| `starlink-core` | `StarlinkNode`: transfer state machine, controls, events, telemetry. The only crate an app needs. |
| `starlink-cli` | The `starlink` program, the benchmark and the end-to-end tests. |
| `starlink-ffi` | `flutter_rust_bridge` 2.13 bindings of `starlink-core` for the app in `app/`. |

The app is described in `app/README.md`.

## Using the CLI

```sh
cargo build --release -p starlink-cli          # target/release/starlink

starlink send holiday/ video.mp4               # prints a ticket and a code
starlink receive --out ~/Downloads --ticket <TICKET or CODE>

starlink receive --out ~/Downloads             # waits; prints its own ticket
starlink send video.mp4 --to <TICKET or DEVICE ID>

starlink discover
starlink doctor                                # adapters, relay, NAT, storage
starlink bench --size-mb 1024 --transport all --disk
```

`--relay public|none|URL` chooses the relay used when no direct internet path
exists. The default is the public relays run by the authors of `iroh`; they
forward ciphertext only.

## Data path

```text
source file ─ read_exact_at ─▶ slab ─ BLAKE3 ─▶ ready queue ─▶ lane 1..N ─ TLS 1.3 ─▶
                                                 (whichever lane is free takes the next block)
─▶ lane 1..N ─▶ slab ─ BLAKE3 check ─▶ write_all_at `<name>.starlink.part` ─▶ BlockAck
```

* A block is at most 4 MiB. Files of 2 MiB and more are split into blocks; smaller
  files are packed into bundle blocks of up to 4 MiB (at most 4,096 files each).
* Both peers derive the same block plan from the manifest, so block indices are
  never negotiated.
* All payload memory comes from a fixed pool: 16 slabs (64 MiB) on desktop, 6
  slabs (24 MiB) with the mobile profile. Lanes wait when no slab is free.
* Disk work and hashing run on bounded blocking workers, never on network threads.

## Wire format

ALPN `/starlink/1`. All integers are little-endian.

### TCP connection preface (22 bytes, inside TLS)

`["SLK1"][session_id 16][lane u8][lanes u8]`. Lane 0 is the control stream,
lanes 1..N (N ≤ 8) carry data. QUIC needs no preface: the control stream is the
first bidirectional stream, data lanes are unidirectional streams.

### Control stream

`[length u32][postcard-encoded ControlFrame]`, at most 4 KiB before the peer is
authenticated and 64 MiB afterwards.

| Frame | Meaning |
|---|---|
| `Hello { version, device_id, device_name, commitment }` | Identity claim and nonce commitment |
| `AuthChallenge { nonce }` | Reveals the committed nonce |
| `AuthVerify { signature }` | Ed25519 signature over the transcript |
| `Open(Push { transfer_id, token } \| Pull { token })` | Why the dialing side connected |
| `TransferOffer { transfer_id, manifest }` | Names, sizes, modification times, empty folders |
| `TransferAccept` / `TransferReject` | The receiver's decision |
| `BitSetSync { received }` | Blocks the receiver already has |
| `Pause` / `Resume` / `Cancel` | Controls, from either side |
| `BlockAck { indices }` | Blocks verified and written |
| `BlockResendRequest { block_index }` | This one block arrived damaged |
| `Complete { root }` | Sender: all blocks acknowledged. Receiver: files are in place |
| `Error { message }` | The transfer cannot continue |
| `Ping { seq }` / `Pong { seq }` | Every second: round-trip time and liveness (10 s limit) |

### Data lanes

`[header 24][payload][blake3 digest of the payload 32]`

| Offset | Size | Field |
|---|---|---|
| 0 | 1 | kind: `0xB1` file block, `0xB2` bundle |
| 1 | 1 | flags: bit 0 digest trailer (always set), bit 1 retransmission |
| 2 | 4 | `file_id` (`0xFFFFFFFF` for bundles) |
| 6 | 4 | `block_index` |
| 10 | 8 | byte `offset` in the file |
| 18 | 4 | `payload_len` |
| 22 | 2 | reserved, zero |

Every field must match the plan, so a peer cannot direct a write anywhere else.

Bundle payload: `[count u32]`, then `count` entries `[file_id u32][len u32][blake3 32]`,
then the file contents in the same order.

### Integrity

Each block is hashed once when read and once in memory when received. A mismatch
triggers a resend of that block only. `root = blake3(hash_0 ‖ hash_1 ‖ … ‖ hash_N)`
is compared at the end; nothing is read back from disk.

## Transfer states

```mermaid
stateDiagram-v2
    [*] --> Idle
    Idle --> Pairing
    Idle --> Connecting
    Pairing --> Connecting
    Pairing --> Ready
    Connecting --> Pairing: code comparison needed
    Connecting --> Ready
    Ready --> Offering
    Offering --> Transferring
    Transferring --> Paused
    Paused --> Transferring
    Transferring --> Verifying
    Paused --> Verifying: last blocks were in flight
    Verifying --> Completed
    Reconnecting --> Pairing
    Reconnecting --> Ready
    Reconnecting --> Transferring
    Reconnecting --> Paused
    Failed --> Reconnecting: retry, if the error allows it
    Completed --> [*]
    Cancelled --> [*]
```

Not drawn: every active state except `Idle` can move to `Reconnecting`, and every
state except `Completed` can move to `Cancelled` or (unless already cancelled)
`Failed`. Any other transition returns `CoreError::IllegalTransition`.

* **Pause** stops new blocks at once on both sides. Blocks already handed to the
  network still land, then the rate is zero.
* **Cancel** changes the state synchronously; informing the peer and deleting part
  files and checkpoint happen in the background.
* **Reconnect**: after a drop, the dialing side retries for 60 s (configurable) and
  sends only what `BitSetSync` reports as missing.

## Crash safety

1. The checkpoint record (manifest, file names) is committed before any part file
   exists, so no crash can leave unknown part files.
2. Every 16 MiB or 1 s, file data is synced first, then bitmap and digests are
   committed together to `redb`.
3. After a restart, the receiver re-hashes the blocks its checkpoint claims and
   drops any that did not survive. This reads the local disk only.
4. When finished, files are synced and renamed into place. An existing file is
   never overwritten; the new one becomes `name (1).ext`.
5. Cancelled and expired (7 days) checkpoints are swept at start-up.

## Security model

* **Identity**: a persistent Ed25519 key per device; its public key is the device id
  and the `iroh` endpoint id. The key is stored in the state directory.
* **Encryption**: TLS 1.3 only, on every connection. LAN lanes use fresh Ed25519
  certificates per session (listener: per start) with a hybrid post-quantum key
  exchange preferred.
* **Binding**: both devices sign a transcript containing the TLS exporter value of
  that very connection, so a relayed or intercepted handshake fails. Data lanes must
  present the certificate of the authenticated control stream.
* **Tickets** contain the device id and a random 128-bit secret. They authenticate
  both sides. Treat a ticket like a password.
* **Codes and nearby devices** are not proof of identity, so both people compare a
  4-digit code before file names are revealed. Nonces are committed before they are
  revealed, which leaves an attacker one guess in 10,000. Trusted devices skip this.
  `--accept-all` skips it too and should only be used on networks you trust.
* **Codes work on the same network only**; across the internet, use tickets.
* **Received names** are sanitized: no `..`, absolute paths, drive prefixes, reserved
  Windows names or control characters.
* **Not hidden**: mDNS shows the device name and a tag derived from an active code to
  the local network; relays see device ids, addresses and traffic volume.

* **Limits on what a peer may send**: list and text lengths are capped while they are
  decoded (`starlink-protocol/src/bounded.rs`), before memory is reserved for them.

## Networks and devices

* **Adapters** are classified (`starlink-discovery/src/nic.rs`). WSL, Hyper-V, Docker,
  VirtualBox, VMware and link-local addresses never enter a ticket, unless the adapter
  carries the default route. LAN TCP is offered on private addresses only.
* **Slow connections**: QUIC lanes have priorities, so that one 4 MiB block after the
  other gets through, and control messages go first. Any arriving data, also a part of
  a block, counts as progress and as a sign of life.
* **Path**: a QUIC transfer may start over a relay and move to a direct path. Telemetry
  names the current one (`LAN Kernel TCP`, `QUIC Direct P2P`, `QUIC Relay`) and
  `PathChanged` reports each move.
* **Mobile profile** (`RuntimeProfile::Mobile`): 24 MiB of buffers, 2 I/O threads and
  smaller QUIC windows.
* **Windows**: part files are sparse, and renames are retried while a virus scanner or
  the search index holds the file.

## Measured performance

`starlink bench --size-mb 1024 --transport all --disk`, release build, 4 lanes,
sender and receiver in one process over loopback, on a shared cloud container
(4 vCPUs, Intel Xeon 2.1 GHz, 15 GB RAM). Both ends share those 4 vCPUs.

| Case | Gbps | MB/s | Gbps incl. sync | Verification ms | Peak slab pool MiB |
|---|---|---|---|---|---|
| LAN TCP + TLS 1.3, disk to disk | 13.17 | 1647 | 12.93 | 0.007 | 64 |
| iroh QUIC, disk to disk | 4.24 | 529 | 4.23 | 0.013 | 64 |
| LAN TCP + TLS 1.3, 1,000 files | 11.22 | 1403 | 5.41 | 0.006 | 56 |
| iroh QUIC, 1,000 files | 3.84 | 481 | 2.76 | 0.005 | 64 |
| LAN TCP + TLS 1.3, RAM to RAM | 17.54 | 2192 | 17.54 | 0.011 | 56 |
| iroh QUIC, RAM to RAM | 4.22 | 528 | 4.22 | 0.014 | 64 |

* Speed is counted from the first payload byte to the last verified, written block.
  "Incl. sync" also waits for the device flush and the renames.
* Source files are read through the operating system's cache.
* A plain single-threaded write and sync of 1 GiB reached 10.25 Gbps on the same
  machine. Results vary by around 40 % between runs because the host is shared.
* Peak memory of the separate CLI processes: 109 MiB sending and 117 MiB receiving
  100 MB; 111 MiB and 140 MiB for 8 GB.

Loopback has no cable, Wi-Fi, packet loss or distance. A real network is limited by
its slowest link: about 0.94 Gbps on gigabit Ethernet, usually less on Wi-Fi.

## Tests

`cargo test --workspace --release` runs unit tests and thirteen end-to-end tests
(`crates/starlink-cli/tests/e2e.rs`) over real encrypted connections, including a
receiver process that is killed and restarted, and a relay limited to 384 KiB/s with
no direct path. The bit-flip test uses the
`fault-injection` feature, which release builds of the program do not contain.
`-- --ignored` adds a transfer over the public relay.

`.github/workflows/ci.yml` runs all of it on Linux and Windows, sends a file from a
Windows machine to a Linux machine over the internet, and builds and tests the app
on every platform. Android runs in an emulator; iOS is only compiled.

Not covered: phones and computers on real Wi-Fi, mobile networks, and a real iPhone.
