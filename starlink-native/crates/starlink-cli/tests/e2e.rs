//! End-to-end tests over real encrypted loopback connections. Speed targets
//! apply to release builds only: `cargo test --workspace --release`.
#![allow(clippy::unwrap_used, clippy::expect_used)]

use std::{
    collections::BTreeMap,
    io::{BufRead, BufReader, Read},
    path::{Path, PathBuf},
    process::{Command, Stdio},
    sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
    },
    time::{Duration, Instant},
};

use starlink_cli::bench::{
    self, FOLDER_FILE_SIZE, FOLDER_FILES, Measurement, Pair, completed, local_config, random_bytes,
    random_file, random_folder, wait_until,
};
use starlink_core::{
    AcceptPolicy, NodeEvent, PayloadSource, PeerTarget, RelayPolicy, RuntimeProfile, StarlinkNode,
    TransferSnapshot, TransferState, TransportKind, TransportMode,
};
use starlink_discovery::Ticket;
use starlink_storage::CheckpointStore;
use tokio::{
    net::TcpListener,
    sync::{Mutex, broadcast::error::RecvError},
};

const MIB: u64 = 1024 * 1024;
const BLOCK: u64 = 4 * MIB;
const WAIT: Duration = Duration::from_secs(60);

/// The tests measure speed and timing, so only one runs at a time.
static SERIAL: Mutex<()> = Mutex::const_new(());

fn assert_speed(result: &Measurement, gbps: f64, minimum: f64) {
    eprintln!(
        "{}: {:.2} Gbps, {:.2} Gbps including sync, verified in {:.3} ms, peak pool {} MiB",
        result.label,
        result.gbps,
        result.end_to_end_gbps,
        result.verify_ms,
        result.peak_pool_bytes / MIB
    );
    if !cfg!(debug_assertions) {
        assert!(gbps >= minimum, "{gbps:.2} Gbps is below {minimum} Gbps");
    }
    assert!(result.verify_ms < 50.0);
    assert!(result.peak_pool_bytes <= 64 * MIB);
}

/// Independent of the engine: hash of the concatenated 4 MiB block hashes.
fn expected_root(path: &Path) -> String {
    let mut file = std::fs::File::open(path).unwrap();
    let mut joined = blake3::Hasher::new();
    loop {
        let mut block = Vec::new();
        file.by_ref().take(BLOCK).read_to_end(&mut block).unwrap();
        if block.is_empty() {
            return joined.finalize().to_hex().to_string();
        }
        joined.update(blake3::hash(&block).as_bytes());
    }
}

fn files_below(root: &Path) -> Vec<PathBuf> {
    let mut files = Vec::new();
    let mut pending = Vec::from_iter(root.exists().then(|| root.to_owned()));
    while let Some(dir) = pending.pop() {
        for entry in std::fs::read_dir(dir).unwrap() {
            let path = entry.unwrap().path();
            if path.is_dir() {
                pending.push(path);
            } else {
                files.push(path);
            }
        }
    }
    files
}

/// Relative path and content hash of every file below `root`.
fn tree(root: &Path) -> BTreeMap<PathBuf, blake3::Hash> {
    let files = files_below(root).into_iter().map(|path| {
        let hash = blake3::hash(&std::fs::read(&path).unwrap());
        (path.strip_prefix(root).unwrap().to_owned(), hash)
    });
    files.collect()
}

fn part_files(root: &Path) -> Vec<PathBuf> {
    if !root.exists() {
        return Vec::new();
    }
    let is_part = |path: &PathBuf| path.to_string_lossy().ends_with(".starlink.part");
    files_below(root).into_iter().filter(is_part).collect()
}

fn file_source(path: &Path) -> Vec<PayloadSource> {
    vec![PayloadSource::Path(path.to_owned())]
}

fn assert_received(received: &TransferSnapshot, source: &Path) {
    assert_eq!(received.state, TransferState::Completed);
    assert_eq!(
        received.root_hash.as_deref(),
        Some(&*expected_root(source)),
        "root hash"
    );
    let [saved] = &received.saved_paths[..] else {
        panic!("expected one file, got {:?}", received.saved_paths);
    };
    assert_eq!(expected_root(Path::new(saved)), expected_root(source));
    assert!(part_files(Path::new(saved).parent().unwrap()).is_empty());
}

/// Nothing travels twice, except up to four blocks at the very end, which go
/// over another lane too when a busy disk or a stuck lane holds them up.
#[track_caller]
fn assert_sent_once(wire_bytes: u64, size: u64) {
    let twice = wire_bytes - size;
    assert!(twice <= 16 * MIB, "{twice} bytes were sent twice");
}

/// RAM to RAM, then disk to disk, over one engine.
async fn throughput(mode: TransportMode, kind: TransportKind, ram_gbps: f64, disk_gbps: f64) {
    const SIZE: u64 = 1024 * MIB;
    let dir = tempfile::tempdir().unwrap();
    let source = dir.path().join("random.bin");
    random_file(&source, 1, SIZE).unwrap();
    let expected = expected_root(&source);

    // The same bytes, from memory.
    let label = format!("{kind} RAM to RAM");
    let ram = bench::ram_case(&label, mode, 4, random_bytes(1, SIZE as usize))
        .await
        .unwrap();
    assert_eq!((ram.transport, ram.bytes), (kind, SIZE));
    assert_eq!(ram.root_hash, expected);
    assert_speed(&ram, ram.gbps, ram_gbps);

    let pair = Pair::start(mode, |_| {}).await.unwrap();
    let mut telemetry = pair.receiver.subscribe_telemetry();
    // A disk slower than the target limits any transfer. Shared machines have
    // disks whose speed changes by the minute, so each transfer is compared
    // with plain writes just before and after it, and one of three must match.
    let mut before = bench::disk_write_gbps(dir.path(), SIZE).unwrap();
    for attempt in 1.. {
        let (sent, received) = pair.transfer(file_source(&source)).await.unwrap();
        let disk = bench::measure(format!("{kind} disk to disk"), &pair, &received);
        assert_eq!(disk.transport, kind);
        assert_eq!(sent.root_hash, received.root_hash);
        assert_sent_once(sent.wire_bytes, SIZE);
        assert_received(&received, &source);
        std::fs::remove_file(&received.saved_paths[0]).unwrap();
        let after = bench::disk_write_gbps(dir.path(), SIZE).unwrap();
        eprintln!("plain file write + sync before and after: {before:.2}, {after:.2} Gbps");
        let minimum = disk_gbps.min(before.min(after) * 0.8);
        if disk.end_to_end_gbps >= minimum || attempt == 3 {
            assert_speed(&disk, disk.end_to_end_gbps, minimum);
            break;
        }
        before = after;
    }

    let mut live = None;
    while let Ok(event) = telemetry.try_recv() {
        if event.state == TransferState::Transferring && event.remote_address.is_some() {
            live = Some(event);
        }
    }
    let live = live.expect("telemetry while transferring");
    eprintln!(
        "active path: {:?} to {:?}, {} lanes, rtt {:?} ms",
        live.transport, live.remote_address, live.lanes, live.rtt_ms
    );
    assert_eq!(live.transport, Some(kind));
    pair.stop().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn test_1_lan_tcp_throughput() {
    let _serial = SERIAL.lock().await;
    throughput(TransportMode::LanTcpOnly, TransportKind::LanTcp, 1.5, 1.0).await;
}

#[tokio::test(flavor = "multi_thread")]
async fn test_2_iroh_quic_throughput() {
    let _serial = SERIAL.lock().await;
    throughput(TransportMode::QuicOnly, TransportKind::QuicDirect, 1.0, 1.0).await;
}

#[tokio::test(flavor = "multi_thread")]
async fn test_3_router_prefers_lan_and_falls_back_to_quic() {
    let _serial = SERIAL.lock().await;
    let pair = Pair::start(TransportMode::Auto, |_| {}).await.unwrap();
    let source = pair.dir.path().join("file.bin");
    random_file(&source, 3, 16 * MIB).unwrap();

    let (sent, received) = pair.transfer(file_source(&source)).await.unwrap();
    assert_eq!(sent.transport, Some(TransportKind::LanTcp));
    assert_eq!(received.transport, Some(TransportKind::LanTcp));
    assert_received(&received, &source);

    // A firewall that swallows TCP looks like a listener that never answers;
    // a closed port refuses at once.
    let silent = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let closed = {
        let probe = TcpListener::bind("127.0.0.1:0").await.unwrap();
        probe.local_addr().unwrap()
    };
    // This one cannot connect back over TCP either.
    let quic_only = local_config("quic-only", pair.dir.path(), TransportMode::QuicOnly);
    let quic_only = StarlinkNode::start(quic_only).await.unwrap();
    for blocked in [silent.local_addr().unwrap(), closed] {
        for (receiver, kind) in [
            // The receiver connects to the sender instead.
            (&pair.receiver, TransportKind::LanTcp),
            (&quic_only, TransportKind::QuicDirect),
        ] {
            let ticket = receiver.receive_ticket().await.unwrap();
            let mut ticket: Ticket = ticket.parse().unwrap();
            ticket.lan_addrs = vec![blocked];
            let target = PeerTarget::Ticket(ticket.to_string());
            let mut telemetry = pair.sender.subscribe_telemetry();
            let started = Instant::now();
            let id = pair
                .sender
                .send(file_source(&source), target)
                .await
                .unwrap();
            let sent = completed(&pair.sender, &id).await.unwrap();
            eprintln!("used {kind} and finished in {:?}", started.elapsed());
            assert_eq!(sent.transport, Some(kind));
            assert_eq!(sent.root_hash, received.root_hash);
            assert!(started.elapsed() < Duration::from_secs(8));
            let ended = async {
                loop {
                    let event = telemetry.recv().await.unwrap();
                    if event.transfer_id == id && event.state.is_terminal() {
                        return event;
                    }
                }
            };
            let ended = tokio::time::timeout(WAIT, ended).await.unwrap();
            // The app tells people to open the firewall.
            assert_eq!(ended.lan_blocked, kind == TransportKind::QuicDirect);
        }
    }
    quic_only.shutdown().await;
    pair.stop().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn test_4_thousand_small_files() {
    let _serial = SERIAL.lock().await;
    let pair = Pair::start(TransportMode::LanTcpOnly, |_| {})
        .await
        .unwrap();
    let source = pair.dir.path().join("folder");
    random_folder(&source, FOLDER_FILES, FOLDER_FILE_SIZE).unwrap();
    let (sent, received) = pair.transfer(file_source(&source)).await.unwrap();
    assert_eq!(received.file_count, 1000);
    assert_eq!(sent.root_hash, received.root_hash);
    let expected = tree(&source);
    assert_eq!(expected.len(), 1000);
    assert!(expected.contains_key(Path::new("album-3/day-2/photo-0023.raw")));
    let arrived = tree(&pair.dir.path().join("receiver-files").join("folder"));
    assert!(arrived == expected, "names or contents differ");
    let result = bench::measure("1,000 files of 256 KiB", &pair, &received);
    assert_speed(&result, result.gbps, 1.0);
    pair.stop().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn test_5_pause_and_resume() {
    let _serial = SERIAL.lock().await;
    for mode in [TransportMode::LanTcpOnly, TransportMode::QuicOnly] {
        let pair = Pair::start(mode, |_| {}).await.unwrap();
        let (sender, receiver) = (&pair.sender, &pair.receiver);
        let source = pair.dir.path().join("file.bin");
        random_file(&source, 5, 256 * MIB).unwrap();
        let mut telemetry = sender.subscribe_telemetry();
        let (sent, received) = pair.begin(file_source(&source)).await.unwrap();
        let at = wait_until(sender, &sent, WAIT, |at| at.verified_bytes >= 80 * MIB)
            .await
            .unwrap();
        sender.pause(&sent).unwrap();
        let is_paused = |at: &TransferSnapshot| at.state == TransferState::Paused;
        wait_until(sender, &sent, WAIT, is_paused).await.unwrap();
        wait_until(receiver, &received, WAIT, is_paused)
            .await
            .unwrap();

        let progress = || {
            let (a, b) = (sender.snapshot(&sent), receiver.snapshot(&received));
            let (a, b) = (a.unwrap(), b.unwrap());
            (
                a.wire_bytes,
                a.verified_bytes,
                b.wire_bytes,
                b.verified_bytes,
            )
        };
        // Blocks already handed to the network may still land, and a slow disk
        // needs time to write them: at most the 64 MiB that the pool holds.
        let mut frozen = progress();
        let settled_by = Instant::now() + Duration::from_secs(10);
        loop {
            tokio::time::sleep(Duration::from_millis(500)).await;
            let now = progress();
            if now == frozen {
                break;
            }
            assert!(Instant::now() < settled_by, "the pause never took hold");
            frozen = now;
        }
        eprintln!(
            "paused at {} of 256 MiB confirmed; {} MiB once in-flight blocks had landed",
            at.verified_bytes / MIB,
            frozen.3 / MIB
        );
        assert!(frozen.3 < 256 * MIB, "nothing left to pause");
        let mut speeds = Vec::new();
        while telemetry.try_recv().is_ok() {}
        tokio::time::sleep(Duration::from_secs(2)).await;
        while let Ok(event) = telemetry.try_recv() {
            speeds.push((event.state, event.bytes_per_sec));
        }
        assert_eq!(progress(), frozen, "bytes moved while paused");
        assert_eq!(speeds.last(), Some(&(TransferState::Paused, 0)));
        assert!(is_paused(&sender.snapshot(&sent).unwrap()));
        assert!(is_paused(&receiver.snapshot(&received).unwrap()));

        // Either side may resume.
        receiver.resume(&received).unwrap();
        let received = completed(receiver, &received).await.unwrap();
        let sent = completed(sender, &sent).await.unwrap();
        assert_sent_once(sent.wire_bytes, 256 * MIB);
        assert_received(&received, &source);
        pair.stop().await;
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn test_6_receiver_crash_resumes_missing_blocks_only() {
    let _serial = SERIAL.lock().await;
    const SIZE: u64 = 256 * MIB;
    let dir = tempfile::tempdir().unwrap();
    let source = dir.path().join("file.bin");
    random_file(&source, 6, SIZE).unwrap();
    let mode = TransportMode::LanTcpOnly;
    let config = local_config("receiver", dir.path(), mode);
    let port = {
        let probe = TcpListener::bind("127.0.0.1:0").await.unwrap();
        probe.local_addr().unwrap().port()
    };

    // The receiver is the real program in its own process, so that it can be
    // killed without any chance to clean up.
    let mut process = Command::new(env!("CARGO_BIN_EXE_starlink"))
        .args([
            "--relay",
            "none",
            "--loopback",
            "--name",
            "receiver",
            "--state-dir",
        ])
        .arg(&config.state_dir)
        .args(["receive", "--accept-all", "--mode", "lan", "--out"])
        .arg(&config.download_dir)
        .args(["--port", &port.to_string()])
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    let mut output = BufReader::new(process.stdout.take().unwrap()).lines();
    let ticket = output
        .find_map(|line| line.unwrap().strip_prefix("Ticket: ").map(str::to_owned))
        .unwrap();

    let sender = StarlinkNode::start(local_config("sender", dir.path(), mode))
        .await
        .unwrap();
    let sent = sender
        .send(file_source(&source), PeerTarget::Ticket(ticket))
        .await
        .unwrap();
    let reached = |percent: u64| {
        wait_until(&sender, &sent, WAIT, move |at| {
            at.verified_bytes >= SIZE * percent / 100
        })
    };
    // A short pause lets a slow disk save a first checkpoint. The crash itself
    // happens while data flows.
    reached(30).await.unwrap();
    sender.pause(&sent).unwrap();
    tokio::time::sleep(Duration::from_secs(3)).await;
    sender.resume(&sent).unwrap();
    reached(50).await.unwrap();
    process.kill().unwrap();
    process.wait().unwrap();
    let before = wait_until(&sender, &sent, WAIT, |at| {
        at.state == TransferState::Reconnecting
    })
    .await
    .unwrap();
    assert!(before.verified_bytes < SIZE);
    assert_eq!(part_files(&config.download_dir).len(), 1);

    // What the dead process had saved.
    let missing = {
        let store = CheckpointStore::open(&config.state_dir).unwrap();
        let [id] = store.incoming_ids().unwrap()[..] else {
            panic!("expected one checkpoint");
        };
        let checkpoint = store.load_incoming(id).unwrap().unwrap();
        u64::from(checkpoint.received.iter_missing().count() as u32) * BLOCK
    };
    assert!(missing > 0 && missing < SIZE, "{missing} bytes missing");

    let mut config = config;
    config.lan_port = port;
    let receiver = StarlinkNode::start(config).await.unwrap();
    let after = completed(&sender, &sent).await.unwrap();
    let resent = after.wire_bytes - before.wire_bytes;
    eprintln!(
        "killed at {} MiB acknowledged, {} MiB were saved, {} MiB sent after the restart",
        before.verified_bytes / MIB,
        (SIZE - missing) / MIB,
        resent / MIB
    );
    assert_eq!(resent, missing, "only missing blocks are sent");
    let [received] = &receiver.transfers()[..] else {
        panic!("expected one transfer");
    };
    let received = completed(&receiver, &received.transfer_id).await.unwrap();
    assert_eq!(received.resumed_bytes, SIZE - missing);
    assert_received(&received, &source);
    assert!(receiver.resumable_transfers().await.unwrap().is_empty());
    sender.shutdown().await;
    receiver.shutdown().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn test_7_cancel_is_instant_and_clean() {
    let _serial = SERIAL.lock().await;
    let pair = Pair::start(TransportMode::LanTcpOnly, |_| {})
        .await
        .unwrap();
    let source = pair.dir.path().join("large.bin");
    let small = pair.dir.path().join("small.bin");
    random_file(&source, 7, 512 * MIB).unwrap();
    random_file(&small, 8, 32 * MIB).unwrap();
    let downloads = pair.dir.path().join("receiver-files");

    for receiver_cancels in [true, false] {
        let (sent, received) = pair.begin(file_source(&source)).await.unwrap();
        wait_until(&pair.receiver, &received, WAIT, |at| {
            at.verified_bytes >= 128 * MIB
        })
        .await
        .unwrap();
        assert_eq!(part_files(&downloads).len(), 1);
        let sides = [(&pair.receiver, &received), (&pair.sender, &sent)];
        let (own, other) = if receiver_cancels {
            (sides[0], sides[1])
        } else {
            (sides[1], sides[0])
        };

        let started = Instant::now();
        own.0.cancel(own.1).unwrap();
        let state = own.0.snapshot(own.1).unwrap().state;
        let took = started.elapsed();
        eprintln!("cancel took {took:?}");
        assert_eq!(state, TransferState::Cancelled);
        assert!(took < Duration::from_millis(20));

        let started = Instant::now();
        while other.0.snapshot(other.1).unwrap().state != TransferState::Cancelled
            || !part_files(&downloads).is_empty()
            || !pair
                .receiver
                .resumable_transfers()
                .await
                .unwrap()
                .is_empty()
        {
            assert!(started.elapsed() < Duration::from_secs(5), "cleanup stuck");
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        eprintln!(
            "peer informed and files removed after {:?}",
            started.elapsed()
        );

        // The same nodes keep working.
        let (_, received) = pair.transfer(file_source(&small)).await.unwrap();
        assert_received(&received, &small);
    }
    assert_eq!(pair.receiver.memory_stats().in_use_bytes, 0);
    assert_eq!(pair.sender.memory_stats().in_use_bytes, 0);
    pair.stop().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn test_8_damaged_block_is_resent_alone() {
    let _serial = SERIAL.lock().await;
    const SIZE: u64 = 64 * MIB;
    for mode in [TransportMode::LanTcpOnly, TransportMode::QuicOnly] {
        // Flips one bit after hashing, before the block enters the network.
        let pair = Pair::start(mode, |config| config.corrupt_block_once = Some(5))
            .await
            .unwrap();
        let source = pair.dir.path().join("file.bin");
        random_file(&source, 9, SIZE).unwrap();
        let (sent, received) = pair.transfer(file_source(&source)).await.unwrap();
        assert_eq!(received.corrupt_blocks, 1);
        assert_eq!(sent.resent_blocks, 1);
        assert_eq!(sent.wire_bytes, SIZE + BLOCK, "one block was repeated");
        assert_eq!(received.wire_bytes, SIZE + BLOCK);
        assert_received(&received, &source);
        pair.stop().await;
    }
}

/// One lane gets stuck with the very last block. Another one sends it again, so
/// the transfer does not wait.
#[tokio::test(flavor = "multi_thread")]
async fn test_8b_a_stuck_last_block_takes_another_lane() {
    let _serial = SERIAL.lock().await;
    const SIZE: u64 = 64 * MIB;
    let last = u32::try_from(SIZE / BLOCK).unwrap() - 1;
    for mode in [TransportMode::LanTcpOnly, TransportMode::QuicOnly] {
        let pair = Pair::start(mode, |config| config.stall_block_once = Some(last))
            .await
            .unwrap();
        let source = pair.dir.path().join("file.bin");
        random_file(&source, 10, SIZE).unwrap();
        let started = Instant::now();
        let (_, received) = pair.transfer(file_source(&source)).await.unwrap();
        let took = started.elapsed();
        assert!(took < Duration::from_secs(4), "{mode:?} waited: {took:?}");
        assert_received(&received, &source);
        pair.stop().await;
    }
}

/// Answers the code comparison with yes and returns the code seen.
fn confirm_code(node: &StarlinkNode) -> impl Future<Output = Option<String>> {
    let mut events = node.subscribe_events();
    async move {
        while let Ok(event) = events.recv().await {
            if let NodeEvent::SasChallenge {
                transfer_id,
                code,
                needs_confirmation,
                ..
            } = event
            {
                assert!(needs_confirmation);
                assert!(node.snapshot(&transfer_id).unwrap().awaiting_sas);
                node.confirm_sas(&transfer_id, true).unwrap();
                return Some(code);
            }
        }
        None
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn test_9_same_network_by_code_over_lan_tcp() {
    let _serial = SERIAL.lock().await;
    // Loopback is off: both sides find each other only through mDNS on the
    // real network adapter.
    let pair = Pair::start(TransportMode::Auto, |config| {
        config.discovery = true;
        config.advertise_loopback = false;
    })
    .await
    .unwrap();
    let dir = tempfile::tempdir().unwrap();
    let source = dir.path().join("file.bin");
    random_file(&source, 10, 64 * MIB).unwrap();
    let sender_code = confirm_code(&pair.sender);
    let receiver_code = confirm_code(&pair.receiver);

    let share = pair.sender.share(file_source(&source)).await.unwrap();
    let code = share.code.unwrap();
    assert_eq!(code.len(), 6);
    let started = Instant::now();
    let id = pair
        .receiver
        .receive_from(PeerTarget::Code(code))
        .await
        .unwrap();
    let (sender_code, receiver_code, received) =
        tokio::join!(sender_code, receiver_code, completed(&pair.receiver, &id));
    let received = received.unwrap();
    eprintln!("found, verified and received in {:?}", started.elapsed());
    assert_eq!(received.transport, Some(TransportKind::LanTcp));
    assert_received(&received, &source);
    assert_eq!(sender_code.as_ref().map(String::len), Some(4));
    assert_eq!(
        sender_code, receiver_code,
        "both screens show the same code"
    );
    pair.stop().await;

    // Addresses of virtual adapters that nobody answers do not cost LAN speed.
    let pair = Pair::start(TransportMode::Auto, |_| {}).await.unwrap();
    let ticket = pair.receiver.receive_ticket().await.unwrap();
    let mut ticket: Ticket = ticket.parse().unwrap();
    for unreachable in ["172.31.255.254:9", "10.255.255.254:9", "169.254.77.77:9"] {
        ticket.lan_addrs.insert(0, unreachable.parse().unwrap());
    }
    let started = Instant::now();
    let target = PeerTarget::Ticket(ticket.to_string());
    let id = pair
        .sender
        .send(file_source(&source), target)
        .await
        .unwrap();
    let sent = completed(&pair.sender, &id).await.unwrap();
    eprintln!("past unreachable addresses in {:?}", started.elapsed());
    assert_eq!(sent.transport, Some(TransportKind::LanTcp));
    assert!(started.elapsed() < Duration::from_secs(3));
    pair.stop().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn test_10_different_network_uses_quic() {
    let _serial = SERIAL.lock().await;
    let pair = Pair::start(TransportMode::Auto, |_| {}).await.unwrap();
    let source = pair.dir.path().join("file.bin");
    random_file(&source, 11, 3 * MIB).unwrap();
    let ticket = pair.receiver.receive_ticket().await.unwrap();
    let mut ticket: Ticket = ticket.parse().unwrap();
    assert!(!ticket.lan_addrs.is_empty());
    ticket.lan_addrs.clear();
    let mut telemetry = pair.sender.subscribe_telemetry();
    let target = PeerTarget::Ticket(ticket.to_string());
    let id = pair
        .sender
        .send(file_source(&source), target)
        .await
        .unwrap();
    let sent = completed(&pair.sender, &id).await.unwrap();
    assert_eq!(sent.transport, Some(TransportKind::QuicDirect));
    assert_eq!(sent.root_hash, Some(expected_root(&source)));
    // However quick the transfer was, its end is reported with the route.
    let last = async {
        loop {
            let event = telemetry.recv().await.unwrap();
            if event.state.is_terminal() {
                return event;
            }
        }
    };
    let last = tokio::time::timeout(WAIT, last).await.unwrap();
    assert_eq!(last.active_path, "QUIC Direct P2P");
    assert_eq!(last.verified_bytes, 3 * MIB);
    pair.stop().await;
}

/// A relay on this machine that slows every device down to `bytes_per_second`,
/// as public relays do, after the first `burst` bytes.
async fn slow_relay(
    bytes_per_second: u32,
    burst: Option<u32>,
) -> (iroh_relay::server::Server, String) {
    use iroh_relay::server::{ClientRateLimit, Limits, RelayConfig, Server, ServerConfig};
    let mut limits = Limits::default();
    let mut limit = ClientRateLimit::new(bytes_per_second.try_into().unwrap());
    limit.max_burst_bytes = burst.and_then(|burst| burst.try_into().ok());
    limits.client_rx = Some(limit);
    let mut relay = RelayConfig::new((std::net::Ipv4Addr::LOCALHOST, 0));
    relay.limits = limits;
    let mut config = ServerConfig::default();
    config.relay = Some(relay);
    let server = Server::spawn(config).await.unwrap();
    let url = format!("http://{}", server.http_addr().unwrap());
    (server, url)
}

/// Counts how often a device loses its connections from now on.
fn count_reconnects(node: &StarlinkNode) -> Arc<AtomicUsize> {
    let lost = Arc::new(AtomicUsize::new(0));
    let mut events = node.subscribe_events();
    let count = lost.clone();
    tokio::spawn(async move {
        loop {
            match events.recv().await {
                Ok(NodeEvent::StateChanged {
                    state: TransferState::Reconnecting,
                    ..
                }) => {
                    count.fetch_add(1, Ordering::Relaxed);
                }
                Ok(_) => {}
                Err(RecvError::Closed) => return,
                // One of the missed events may have been a lost connection.
                Err(RecvError::Lagged(_)) => {
                    count.fetch_add(1, Ordering::Relaxed);
                }
            }
        }
    });
    lost
}

/// Two routers that allow no direct connection, as on many mobile networks.
#[tokio::test(flavor = "multi_thread")]
async fn test_13_slow_relay_without_a_direct_path() {
    let _serial = SERIAL.lock().await;
    let (_relay, url) = slow_relay(384 * 1024, None).await;
    let pair = Pair::start(TransportMode::QuicOnly, |config| {
        config.relays = RelayPolicy::Only(vec![url.clone()]);
    })
    .await
    .unwrap();
    let source = pair.dir.path().join("file.bin");
    random_file(&source, 13, 16 * MIB).unwrap();
    let lost = count_reconnects(&pair.sender);
    let started = Instant::now();
    let (sent, received) = pair.transfer(file_source(&source)).await.unwrap();
    eprintln!(
        "16 MiB through a 384 KiB/s relay in {:?}",
        started.elapsed()
    );
    assert_eq!(sent.transport, Some(TransportKind::QuicRelay));
    assert_received(&received, &source);
    assert_eq!(lost.load(Ordering::Relaxed), 0, "the connection was lost");

    // A cancel goes ahead of the file data that waits to be sent.
    let (sent, received) = pair.begin(file_source(&source)).await.unwrap();
    tokio::time::sleep(Duration::from_secs(3)).await;
    let started = Instant::now();
    pair.sender.cancel(&sent).unwrap();
    while !pair
        .receiver
        .snapshot(&received)
        .unwrap()
        .state
        .is_terminal()
    {
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    eprintln!("cancel crossed the slow relay in {:?}", started.elapsed());
    assert!(started.elapsed() < Duration::from_secs(5));
    pair.stop().await;
}

/// Highest resident memory of a process so far, in MiB.
#[cfg(target_os = "linux")]
fn peak_memory_mib(pid: u32) -> u64 {
    let status = std::fs::read_to_string(format!("/proc/{pid}/status")).unwrap();
    let line = status.lines().find(|line| line.starts_with("VmHWM:"));
    let kib = line.and_then(|line| line.split_whitespace().nth(1));
    kib.unwrap().parse::<u64>().unwrap() / 1024
}

/// Two real processes with the settings phones use.
#[cfg(target_os = "linux")]
#[tokio::test(flavor = "multi_thread")]
async fn test_11_mobile_profile_stays_below_90_mib() {
    let _serial = SERIAL.lock().await;
    for mode in ["lan", "quic"] {
        let dir = tempfile::tempdir().unwrap();
        let source = dir.path().join("file.bin");
        random_file(&source, 12, 512 * MIB).unwrap();
        let start = |name: &str, args: &[&std::ffi::OsStr]| {
            Command::new(env!("CARGO_BIN_EXE_starlink"))
                .args(["--relay", "none", "--loopback", "--profile", "mobile"])
                .args(["--name", name, "--state-dir"])
                .arg(dir.path().join(name))
                .args(args)
                .stdout(Stdio::piped())
                .spawn()
                .unwrap()
        };
        let out = dir.path().join("out");
        let mut receiver = start(
            "receiver",
            &[
                "receive".as_ref(),
                "--accept-all".as_ref(),
                "--mode".as_ref(),
                mode.as_ref(),
                "--out".as_ref(),
                out.as_os_str(),
            ],
        );
        let mut lines = BufReader::new(receiver.stdout.take().unwrap()).lines();
        let ticket = lines
            .find_map(|line| line.unwrap().strip_prefix("Ticket: ").map(str::to_owned))
            .unwrap();
        let mut sender = start(
            "sender",
            &[
                "send".as_ref(),
                source.as_os_str(),
                "--mode".as_ref(),
                mode.as_ref(),
                "--to".as_ref(),
                ticket.as_ref(),
            ],
        );
        // The process prints its result before it exits, so memory is read then.
        let mut sent = BufReader::new(sender.stdout.take().unwrap()).lines();
        let result = sent.next().unwrap().unwrap();
        let memory = (peak_memory_mib(sender.id()), peak_memory_mib(receiver.id()));
        assert!(sender.wait().unwrap().success());
        receiver.kill().unwrap();
        receiver.wait().unwrap();
        eprintln!(
            "{mode}: {result}; peak memory {} MiB sending, {} MiB receiving",
            memory.0, memory.1
        );
        assert!(memory.0 < 90 && memory.1 < 90, "{memory:?} MiB");
        assert_eq!(expected_root(&out.join("file.bin")), expected_root(&source));
    }
}

/// Needs internet access. Run with
/// `cargo test --release -p starlink-cli -- --ignored --nocapture`.
#[tokio::test(flavor = "multi_thread")]
#[ignore = "uses the public relays; run it on request"]
async fn live_public_relay_64_mib() {
    let _serial = SERIAL.lock().await;
    let pair = Pair::start(TransportMode::Auto, |config| {
        config.relays = RelayPolicy::Public;
        config.advertise_loopback = false;
    })
    .await
    .unwrap();
    let report = pair.receiver.doctor().await;
    assert!(report.relay_connected, "{:?}", report.problems);
    let source = pair.dir.path().join("file.bin");
    random_file(&source, 13, 64 * MIB).unwrap();
    // Without any address, the first packets have to go through the relay.
    let ticket = pair.receiver.receive_ticket().await.unwrap();
    let mut ticket: Ticket = ticket.parse().unwrap();
    ticket.lan_addrs.clear();
    ticket.quic_addrs.clear();
    assert!(ticket.relay_url.is_some());

    let mut telemetry = pair.sender.subscribe_telemetry();
    let mut events = pair.sender.subscribe_events();
    let target = PeerTarget::Ticket(ticket.to_string());
    let id = pair
        .sender
        .send(file_source(&source), target)
        .await
        .unwrap();
    let sent = completed(&pair.sender, &id).await.unwrap();
    assert_eq!(sent.root_hash, Some(expected_root(&source)));
    let mut last = String::new();
    while let Ok(event) = telemetry.try_recv() {
        if event.lanes > 0 && event.active_path != last {
            eprintln!("path: {}, rtt {:?} ms", event.active_path, event.rtt_ms);
            last = event.active_path;
        }
    }
    while let Ok(event) = events.try_recv() {
        if let NodeEvent::PathChanged {
            previous, current, ..
        } = event
        {
            eprintln!("path changed: {previous} -> {current}");
        }
    }
    eprintln!(
        "64 MiB with home relay {:?}: finished over {:?} at {:.0} Mbps",
        report.relay_region,
        sent.transport,
        sent.average_gbps() * 1000.0
    );
    pair.stop().await;
}

/// The data lanes close at the moment the cancel message is on its way. The
/// other device must not take that for a lost connection and wait for a new one.
#[tokio::test(flavor = "multi_thread")]
async fn test_12_every_cancel_reaches_the_other_device() {
    let _serial = SERIAL.lock().await;
    for mode in [TransportMode::LanTcpOnly, TransportMode::QuicOnly] {
        let pair = Pair::start(mode, |_| {}).await.unwrap();
        let source = pair.dir.path().join("file.bin");
        random_file(&source, 12, 256 * MIB).unwrap();
        let mut slowest = Duration::ZERO;
        for round in 0..30u64 {
            let (sent, received) = pair.begin(file_source(&source)).await.unwrap();
            wait_until(&pair.receiver, &received, WAIT, |at| {
                at.verified_bytes >= (1 + round % 7) * MIB
            })
            .await
            .unwrap();
            let sides = [(&pair.receiver, &received), (&pair.sender, &sent)];
            let (own, other) = if round % 3 == 0 {
                (sides[0], sides[1])
            } else {
                (sides[1], sides[0])
            };
            own.0.cancel(own.1).unwrap();
            let started = Instant::now();
            while other.0.snapshot(other.1).unwrap().state != TransferState::Cancelled {
                let state = other.0.snapshot(other.1).unwrap().state;
                let waited = started.elapsed();
                assert!(
                    waited < Duration::from_secs(5),
                    "round {round}, {mode:?}: still {state:?}"
                );
                tokio::time::sleep(Duration::from_millis(2)).await;
            }
            slowest = slowest.max(started.elapsed());
        }
        eprintln!("{mode:?}: 30 of 30 cancels arrived, the slowest after {slowest:?}");
        pair.stop().await;
    }
}

/// Nothing is asked, and no disk is touched.
#[tokio::test(flavor = "multi_thread")]
async fn test_14_speed_test_leaves_no_trace() {
    let _serial = SERIAL.lock().await;
    let pair = Pair::start(TransportMode::Auto, |config| {
        config.accept = AcceptPolicy::Ask;
    })
    .await
    .unwrap();
    let ticket = pair.receiver.receive_ticket().await.unwrap();
    let id = pair
        .sender
        .speed_test(PeerTarget::Ticket(ticket))
        .await
        .unwrap();
    let sent = completed(&pair.sender, &id).await.unwrap();
    assert!(sent.speed_test);
    assert_eq!(sent.total_bytes, 256 * MIB);
    let received = pair.receiver.transfers().remove(0);
    assert!(received.speed_test && received.saved_paths.is_empty());
    assert_eq!(files_below(&pair.receiver.download_dir()).len(), 0);
    let kept = pair.receiver.resumable_transfers().await.unwrap();
    assert!(kept.is_empty(), "{kept:?}");
    eprintln!("speed test: {:.2} Gbps", sent.average_gbps());
    pair.stop().await;
}

/// Text is compressed on the way, and comes out as it went in.
#[tokio::test(flavor = "multi_thread")]
async fn test_15_compressible_files_arrive_unchanged() {
    let _serial = SERIAL.lock().await;
    for profile in [RuntimeProfile::Desktop, RuntimeProfile::Mobile] {
        let pair = Pair::start(TransportMode::QuicOnly, |config| config.profile = profile)
            .await
            .unwrap();
        let source = pair.dir.path().join("logs");
        std::fs::create_dir(&source).unwrap();
        let line = |n: u32| format!("{n}: 2027-01-01 12:00:00 GET /index.html 200 OK\n");
        let text: String = (0..400_000).map(line).collect();
        std::fs::write(source.join("server.log"), &text).unwrap();
        for index in 0..50 {
            let part = &text[index * 1000..index * 1000 + 20_000];
            std::fs::write(source.join(format!("{index}.txt")), part).unwrap();
        }
        random_file(&source.join("photo.raw"), 15, 9 * MIB).unwrap();
        pair.transfer(file_source(&source)).await.unwrap();
        let arrived = pair.receiver.download_dir().join("logs");
        assert_eq!(tree(&arrived), tree(&source));
        pair.stop().await;
    }
}

/// A connection to `target` with the distance and the full queues of a real
/// network: what goes in comes out `delay` later, and up to 4 MiB wait.
async fn distant(target: String, delay: Duration) -> String {
    use tokio::{
        io::{AsyncReadExt, AsyncWriteExt},
        net::{TcpListener, TcpStream},
    };
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    tokio::spawn(async move {
        while let Ok((near, _)) = listener.accept().await {
            let Ok(far) = TcpStream::connect(&target).await else {
                continue;
            };
            let (near_rx, near_tx) = near.into_split();
            let (far_rx, far_tx) = far.into_split();
            for (mut from, mut to) in [(near_rx, far_tx), (far_rx, near_tx)] {
                let (queue, mut queued) = tokio::sync::mpsc::channel::<(Instant, Vec<u8>)>(64);
                tokio::spawn(async move {
                    let mut buffer = vec![0; 64 * 1024];
                    while let Ok(count @ 1..) = from.read(&mut buffer).await {
                        let due = Instant::now() + delay;
                        if queue.send((due, buffer[..count].to_vec())).await.is_err() {
                            return;
                        }
                    }
                });
                tokio::spawn(async move {
                    while let Some((due, data)) = queued.recv().await {
                        tokio::time::sleep_until(due.into()).await;
                        if to.write_all(&data).await.is_err() {
                            return;
                        }
                    }
                });
            }
        }
    });
    url
}

/// Public relays and some mobile networks let the first megabytes through at
/// full speed, and then only a trickle.
#[tokio::test(flavor = "multi_thread")]
async fn test_16_a_relay_that_slows_down_after_a_burst() {
    let _serial = SERIAL.lock().await;
    let (_relay, url) = slow_relay(256 * 1024, Some(16 * MIB as u32)).await;
    let url = distant(url.replace("http://", ""), Duration::from_millis(25)).await;
    let pair = Pair::start(TransportMode::QuicOnly, |config| {
        config.relays = RelayPolicy::Only(vec![url.clone()]);
    })
    .await
    .unwrap();
    let source = pair.dir.path().join("file.bin");
    random_file(&source, 16, 48 * MIB).unwrap();
    let lost = count_reconnects(&pair.sender);
    let started = Instant::now();
    let (_, received) = pair.transfer(file_source(&source)).await.unwrap();
    eprintln!(
        "48 MiB through a throttled relay in {:?}",
        started.elapsed()
    );
    assert_received(&received, &source);
    assert_eq!(lost.load(Ordering::Relaxed), 0, "the connection was lost");
    pair.stop().await;
}
