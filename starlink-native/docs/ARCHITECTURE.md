# Starlink native engine: architecture

Encrypted, resumable, multi-gigabit file transfer. Everything below describes
protocol version 3 as implemented in this workspace. Devices with different
versions refuse each other and ask for an update.

## Crates

| Crate | Responsibility |
|---|---|
| `starlink-protocol` | Wire format, block plan, BLAKE3 integrity, resume bitmap, identity handshake, 4-digit code. No I/O. |
| `starlink-storage` | Slab pool, blocking I/O workers, source reading, part files, `redb` checkpoints, path safety. |
| `starlink-transport` | `TransportSession` with two engines (parallel TCP + TLS 1.3, `iroh` QUIC) and the router that picks one. |
| `starlink-discovery` | mDNS, UDP search, tickets, 6-character codes, and finding them over the internet. |
| `starlink-core` | `StarlinkNode`: transfer state machine, controls, events, telemetry. The only crate an app needs. |
| `starlink-cli` | The `starlink` program, the benchmark and the end-to-end tests. |
| `starlink-ffi` | `flutter_rust_bridge` 2.13 bindings of `starlink-core` for the app in `app/`. |
| `starlink-rendezvous` | The code service in `relay/rendezvous`, a part of the server kit. |

The app is described in [app/README.md](../app/README.md), running your own relay in
[relay/README.md](../relay/README.md).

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
starlink bench-live --to <TICKET or CODE>      # the link alone, without either disk
```

`--relay public|none|URL` chooses the relay used when no direct internet path
exists. The default is `STARLINK_DEFAULT_RELAY_URL` if that was set at build time,
else the public relays run by the authors of `iroh`. Relays forward ciphertext only.

## Data path

```text
source file ─ read_exact_at ─▶ slab ─ BLAKE3 ─▶ ready queue ─▶ lane 1..N ─ TLS 1.3 ─▶
                                                 (whichever lane is free takes the next block)
─▶ lane 1..N ─▶ slab ─ BLAKE3 check ─▶ write_all_at `<name>.starlink.part` ─▶ BlockAck
```

* A block is 4 MiB between computers and 2 MiB when a phone takes part. Files of at
  least half a block are split into blocks; smaller ones are packed into bundle
  blocks (at most 4,096 files each).
* Both peers derive the same block plan from the manifest and the agreed block size,
  so block indices are never negotiated.
* All payload memory comes from a fixed pool: 64 MiB on desktop, 32 MiB with the
  mobile profile. Lanes wait when no slab is free.
* Disk work and hashing run on bounded blocking workers, never on network threads.
* On phones, blocks that arrive out of order are put back in file order before they
  are written, because shared storage is much faster from start to end.
* Blocks are compressed with LZ4 only if a sample of them shrinks to 85 % or less.

## Speed on real networks

* **Lanes** (`starlink-core/src/ramp.rs`): on Wi-Fi a transfer starts with four TCP
  connections, on a cable (a round trip below 0.5 ms) with two. More are added only while
  the whole transfer becomes clearly faster.
* **Lossy Wi-Fi**: the kernel's TCP takes every lost packet for a full queue and slows
  down. When the loss rate shows that, QUIC lanes to the same device join the TCP
  lanes (`Assist`), and carry the transfer if they are at least twice as fast. What
  is lost in the first moment does not count: TCP finds the speed of a network by
  overflowing its queues.
* **The last blocks**: a lane without work sends a second copy of a block that another
  lane has not finished, so that one slow lane or network does not hold up the end.
* **All networks at once** (`starlink-core/src/bonding.rs`): see below.
* **Android's shared storage**: writing through a path passes an extra process (FUSE).
  The part file is created in `Download/Starlink` as usual and then opened once more
  through Android's media store, which skips that process
  (`starlink-storage/src/direct.rs`). Nothing is copied at the end, and no second
  copy has to fit on the phone. Where Android refuses, the usual way is used.
* **Sending from Android**: picked and shared files are read through their `content://`
  address, without a copy in the app's storage (`starlink-storage/src/documents.rs`).
  Only what another app fetches from the internet while it is read, such as a file in
  a cloud drive, is copied first. That copy goes away with the transfer.
* **Faster routes while a transfer runs**: the side that dialed keeps looking. From
  QUIC, direct or relayed, the transfer moves to LAN TCP once that connects; from
  Wi-Fi it moves to Ethernet or USB tethering once a cable is plugged in. Blocks that
  arrived stay. Among several addresses a cable comes before Wi-Fi, and Wi-Fi before
  Bluetooth (`nic::Medium`).
* **QUIC** uses BBR with two corrections, explained in
  `starlink-transport/src/congestion.rs`, and CUBIC where the round trip shows a path
  inside one machine.
* **Windows timers**: a transfer asks for a 1 ms clock. With the usual 15.6 ms, BBR
  reaches about an eighth of its speed.
* **Firewalls**: if the address of a device on the same network does not answer, the
  dialing side asks it over QUIC to dial back (`DialMe`). One open side is enough.
* **Profiler** (`starlink-core/src/profiler.rs`): both sides measure disk, buffers,
  losses and compression once a second (`Gauges`), and the app says in one sentence
  what the transfer is waiting for.

## All networks at once

A transfer starts on the first network that connects. The side that dialed then
compares the adapters of both devices (`Networks`) and opens another session
(`Intent::Bond`) on every further network they share:

| Network | How |
|---|---|
| Wi-Fi, Ethernet, USB tethering | LAN TCP, one session for each pair of adapters |
| USB cable without tethering | A port forwarded by the `adb` server, if one runs already and the phone allows USB debugging |
| A second internet connection of a Windows computer, if allowed there | The same, through the adapter with the next best default route |
| Mobile data, if allowed on the phone | A second QUIC endpoint tied to that network, next to QUIC over Wi-Fi. Direct paths only, never for a LAN transfer |

All sessions authenticate separately and take blocks from one queue, so a fast
network takes more of them without any setting. The receiver keeps one list of
blocks. If a network falls silent or fails, its unacknowledged blocks go back to the
queue and the others send them; a block that arrives twice is written once. The
transfer reconnects only when the last network is gone. `--no-bond` turns this off.

**Direct 5 GHz Boost** makes the phone the access point, so that data crosses the air
once and not twice through a router. Android 16 and later open a local-only hotspot on
5 GHz; Android 10 to 15 cannot choose its band, so a Wi-Fi Direct group is used there.
The computer joins with the shown name and password and is then found as usual.

## Finding a device by its code

The receiver of a code asks everywhere at the same time, and the first answer wins:

* On the same network: mDNS, a UDP broadcast, and single packets to the addresses of the
  same subnet, for networks that filter multicast.
* On the internet: a code derives a name, a key and a signing key with Argon2id. The entry
  is encrypted, and is renewed while the code is shown. It goes to the code service of your
  own server, or with the public relays to three public boards, of two operators
  (`starlink-discovery/src/board.rs`). One that answers is enough.

A code is valid for ten minutes. Name servers of some mobile networks do not answer for
these addresses, so they are also looked up over HTTPS. No setting turns either half off:
the app says "Same Wi-Fi only" when no board can be reached, and tries again.

Codes name a device and what it offers (files to send, or a place to receive), so
files can be chosen before or after the code is entered, on either side.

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
| `Open(Push { transfer_id, token } \| Pull { token } \| Reverse { nonce } \| Assist { transfer_id } \| Bond { transfer_id, network })` | Why the dialing side connected |
| `TransferOffer { transfer_id, manifest, .. }` | Block size, names, sizes, modification times, empty folders |
| `TransferAccept` / `TransferReject` | The receiver's decision |
| `BitSetSync { received }` | Blocks the receiver already has |
| `Pause` / `Resume` / `Cancel` | Controls, from either side |
| `BlockAck { indices }` | Blocks verified and handed to the system for writing |
| `BlockResendRequest { block_index }` | This one block arrived damaged |
| `Complete { root }` | Sender: all blocks acknowledged. Receiver: files are synced and in place |
| `Error { message }` | The transfer cannot continue |
| `DialMe { addrs, nonce }` / `DialFailed` | Our attempts were blocked; please dial one of these addresses |
| `WantAssist` | More lanes would help, and only the other side knows an address |
| `Networks` | The addresses at which further networks can be reached |
| `Gauges` | What one side measured: disk, buffers, sync |
| `Ping { seq }` / `Pong { seq }` | Every second: round-trip time and liveness (10 s limit) |

### Data lanes

`[header 24][payload][blake3 digest of the payload 32]`

| Offset | Size | Field |
|---|---|---|
| 0 | 1 | kind: `0xB1` file block, `0xB2` bundle |
| 1 | 1 | flags: bit 0 digest trailer (always set), bit 1 retransmission, bit 2 LZ4 payload |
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
2. Every 128 MiB or 5 s, bitmap and digests are committed together to `redb`. Data is
   not synced for that, because on phones a sync stops all writing. Each file is synced
   once it is complete, and everything when a transfer pauses or stops.
3. After a restart, the receiver re-hashes the blocks its checkpoint claims and
   drops any that did not survive, for example a power loss. This reads the local
   disk only, and makes the missing sync in step 2 safe.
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
* **Codes across the internet**: what is stored is encrypted with a key derived from
  the code through Argon2id, and has no secret in it: the 4-digit code still has to be
  compared. The operator of the board or service sees network addresses and when they
  ask, but neither codes nor names. Somebody who guesses a code learns the addresses
  of the device and can ask to connect, nothing more.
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
* **Mobile profile** (`RuntimeProfile::Mobile`): 32 MiB of buffers, 4 I/O threads and
  smaller QUIC windows.
* **Windows**: part files are sparse, and renames are retried while a virus scanner or
  the search index holds the file.

## Measured performance

### Real-world conditions

Two processes on a simulated link (`tests/real_network.rs`) or disk
(`tests/slow_storage.rs`), a phone receiving from a computer. "Before" is the
version with protocol 1.

| Case | Limit | Before | Now |
|---|---|---|---|
| Wi-Fi, same network | 500 Mbit/s, 10 ms, 0.3 % loss | 90 Mbit/s | 439 to 443 Mbit/s |
| Wi-Fi, QUIC | the same | 20 Mbit/s | 452 to 454 Mbit/s |
| 5G over the internet | 300 Mbit/s, 45 ms, 1 % loss | 3.3 Mbit/s | 265 Mbit/s |
| Home Wi-Fi | 250 Mbit/s, 4 ms, small router queue | not measured | 230 to 237 Mbit/s |
| The same, then a USB cable | 900 Mbit/s, 1 ms | stayed on Wi-Fi | up to the cable's limit from the start, moves within seconds |
| Slow phone disk | 100 MB/s, flushes up to 80 ms | 59 MB/s | 94 MB/s |
| Wi-Fi and USB tethering together | 260 + 300 Mbit/s | one of the two | 523 Mbit/s |
| The same, USB unplugged or silent after 5 s | 260 Mbit/s afterwards | reconnected | 356 to 360 Mbit/s, no reconnect, same file |
| Wi-Fi and mobile data, across the internet | 260 + 150 Mbit/s | Wi-Fi only | 366 Mbit/s |

Writing to shared storage on an Android 15 emulator, 256 MiB with the final flush:
136 MB/s through the path, 541 MB/s as the app writes now. A phone will differ.

### Top speed

`starlink bench --size-mb 1024 --transport all --disk`, release build, sender and
receiver in one process over loopback, on a shared cloud container (4 vCPUs, Intel
Xeon 2.1 GHz, 15 GB RAM). Both ends share those 4 vCPUs. Medians of 11 runs of each
version, taking turns.

| Case | Before, Gbps | Now, Gbps | Now incl. sync |
|---|---|---|---|
| LAN TCP + TLS 1.3, disk to disk | 21.21 | 22.35 | 22.29 |
| iroh QUIC, disk to disk | 5.47 | 5.30 | 5.29 |
| LAN TCP + TLS 1.3, 1,000 files | 16.56 | 16.80 | 7.44 |
| iroh QUIC, 1,000 files | 5.45 | 5.25 | 3.73 |
| LAN TCP + TLS 1.3, RAM to RAM | 27.24 | 27.29 | 27.29 |
| iroh QUIC, RAM to RAM | 5.30 | 5.21 | 5.21 |

* Verification takes 0.003 to 0.014 ms, and the buffers never exceed 64 MiB.
* Single runs differ by 10 to 15 %. QUIC needs the same processor time per byte as
  before; its medians are 2 to 4 % lower.
* Speed is counted from the first payload byte to the last verified, written block.
  "Incl. sync" also waits for the device flush and the renames.
* Source files are read through the operating system's cache.

Protocol 3 was compared with protocol 2 on a day when this machine was slower
(8 runs each, taking turns): LAN TCP 14.69 against 14.41 Gbps and QUIC 4.14 against
4.00 Gbps, disk to disk. The processor time per byte is the same.

The version with the new design was compared in the same way (6 runs each, 1 GiB over
LAN TCP): 13.9 against 13.6 Gbps disk to disk, and 16.2 against 15.5 Gbps RAM to RAM.
Single runs went from 11.8 to 17.6 Gbps, so neither difference means anything.

Loopback has no cable, Wi-Fi, packet loss or distance. A real network is limited by
its slowest link: about 0.94 Gbps on gigabit Ethernet, usually less on Wi-Fi.

## Tests

`cargo test --workspace --release` runs unit tests and sixteen end-to-end tests
(`crates/starlink-cli/tests/e2e.rs`) over real encrypted connections, including a
receiver process that is killed and restarted, and a relay limited to 384 KiB/s with
no direct path. The bit-flip test uses the
`fault-injection` feature, which release builds of the program do not contain.
`-- --ignored` adds a transfer over the public relay.

* `tests/real_network.rs` joins two processes through a simulated link and requires
  85 % of Wi-Fi (10 ms, 0.3 % loss, 500 Mbit/s) and 80 % of 5G (45 ms, 1 % loss,
  300 Mbit/s). TCP runs with CUBIC there, as on most devices. It needs root. Further
  cases: a Wi-Fi that is silent for 2 s and then loses 15 % for 2 s, which must neither
  reconnect nor leave LAN TCP; a LAN that opens late; and a USB cable.
* Also there: two networks at once (260 and 300 Mbit/s must give 495), one of them
  unplugged or silent in the middle with the file compared afterwards, Wi-Fi with
  mobile data, and a cable without tethering.
* `tests/pairing.rs` pairs by code in every order, without mDNS, and between separate
  networks.
* `tests/slow_storage.rs` slows the disk to 100 MB/s with 80 ms per sync, requires 90 %
  of that, and kills and resumes a receiver on it.
* `relay/iroh-relay/test.sh` starts the whole server kit and checks every part.

`.github/workflows/ci.yml` runs all of it on Linux and Windows, sends a file from a
Windows machine to a Linux machine over the internet, and builds and tests the app
for Windows, Android and Linux. It also installs, updates and removes the Windows
packages, and runs the Android app in an emulator. The code for
macOS and iOS is kept, but not built there.

Not covered: phones and computers on real Wi-Fi, mobile networks, and a real iPhone.
