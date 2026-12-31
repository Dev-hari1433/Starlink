use std::{
    fs::File,
    io::Write,
    path::Path,
    sync::{
        Arc,
        atomic::{AtomicU64, Ordering},
    },
    time::{Duration, Instant},
};

use bytes::Bytes;
use starlink_core::{
    AcceptPolicy, NodeConfig, PayloadSource, PeerTarget, RelayPolicy, StarlinkNode,
    TransferSnapshot, TransferState, TransportKind, TransportMode,
};
use tempfile::TempDir;

use crate::{
    CliError,
    args::{BenchArgs, BenchTransport},
};

const CHUNK: usize = 4 * 1024 * 1024;
const CASE_TIMEOUT: Duration = Duration::from_secs(600);
pub const FOLDER_FILES: usize = 1000;
pub const FOLDER_FILE_SIZE: usize = 256 * 1024;

/// One finished measurement, taken on the receiving node.
#[derive(Debug, Clone)]
pub struct Measurement {
    pub label: String,
    pub transport: TransportKind,
    pub bytes: u64,
    /// First payload byte to last verified (and written) block.
    pub gbps: f64,
    /// The same including root check, device sync and rename.
    pub end_to_end_gbps: f64,
    pub verify_ms: f64,
    pub finalize_ms: f64,
    /// Larger of the two nodes' pools.
    pub peak_pool_bytes: u64,
    pub root_hash: String,
}

/// Two nodes in separate state directories, connected over loopback.
pub struct Pair {
    pub sender: StarlinkNode,
    pub receiver: StarlinkNode,
    /// Holds both state directories and the receiver's downloads.
    pub dir: TempDir,
}

/// Settings of a loopback node that needs no person and no internet.
pub fn local_config(name: &str, root: &Path, mode: TransportMode) -> NodeConfig {
    let mut config = NodeConfig::new(
        name,
        root.join(format!("{name}-state")),
        root.join(format!("{name}-files")),
    );
    config.mode = mode;
    config.relays = RelayPolicy::Disabled;
    config.discovery = false;
    config.advertise_loopback = true;
    config.accept = AcceptPolicy::AcceptAll;
    config
}

impl Pair {
    pub async fn start(
        mode: TransportMode,
        adjust: impl Fn(&mut NodeConfig),
    ) -> Result<Self, CliError> {
        let dir = tempfile::tempdir()?;
        let mut sender = local_config("sender", dir.path(), mode);
        let mut receiver = local_config("receiver", dir.path(), mode);
        adjust(&mut sender);
        adjust(&mut receiver);
        Ok(Self {
            sender: StarlinkNode::start(sender).await?,
            receiver: StarlinkNode::start(receiver).await?,
            dir,
        })
    }

    /// Starts sending and returns the sender's and the receiver's transfer id.
    pub async fn begin(&self, sources: Vec<PayloadSource>) -> Result<(String, String), CliError> {
        let known = ids(&self.receiver);
        let ticket = self.receiver.receive_ticket().await?;
        let sent = self
            .sender
            .send(sources, PeerTarget::Ticket(ticket))
            .await?;
        let started = Instant::now();
        loop {
            if let Some(id) = ids(&self.receiver)
                .into_iter()
                .find(|id| !known.contains(id))
            {
                return Ok((sent, id));
            }
            let state = self.sender.snapshot(&sent)?.state;
            if state.is_terminal() || started.elapsed() > Duration::from_secs(30) {
                return Err(CliError::Timeout(state));
            }
            tokio::time::sleep(Duration::from_millis(1)).await;
        }
    }

    /// Runs one transfer to completion and returns both final snapshots.
    pub async fn transfer(
        &self,
        sources: Vec<PayloadSource>,
    ) -> Result<(TransferSnapshot, TransferSnapshot), CliError> {
        let (sent, received) = self.begin(sources).await?;
        let received = completed(&self.receiver, &received).await?;
        let sent = completed(&self.sender, &sent).await?;
        Ok((sent, received))
    }

    pub async fn stop(self) {
        self.sender.shutdown().await;
        self.receiver.shutdown().await;
    }
}

fn ids(node: &StarlinkNode) -> Vec<String> {
    let transfers = node.transfers().into_iter();
    transfers.map(|transfer| transfer.transfer_id).collect()
}

/// Polls until `done` holds.
pub async fn wait_until(
    node: &StarlinkNode,
    id: &str,
    timeout: Duration,
    done: impl Fn(&TransferSnapshot) -> bool,
) -> Result<TransferSnapshot, CliError> {
    let started = Instant::now();
    loop {
        let snapshot = node.snapshot(id)?;
        if done(&snapshot) {
            return Ok(snapshot);
        }
        if snapshot.state.is_terminal() {
            return Err(CliError::Unfinished(format!("{:?}", snapshot.state)));
        }
        if started.elapsed() > timeout {
            return Err(CliError::Timeout(snapshot.state));
        }
        tokio::time::sleep(Duration::from_millis(1)).await;
    }
}

pub async fn completed(node: &StarlinkNode, id: &str) -> Result<TransferSnapshot, CliError> {
    wait_until(node, id, CASE_TIMEOUT, |snapshot| {
        snapshot.state == TransferState::Completed
    })
    .await
}

/// Fills `out` with incompressible bytes derived from `seed`.
pub fn fill_random(seed: u64, out: &mut [u8]) {
    let mut hasher = blake3::Hasher::new_derive_key("starlink benchmark data v1");
    hasher.update(&seed.to_le_bytes());
    hasher.finalize_xof().fill(out);
}

pub fn random_bytes(seed: u64, len: usize) -> Bytes {
    let mut data = vec![0; len];
    for (index, chunk) in data.chunks_mut(CHUNK).enumerate() {
        fill_random(seed.wrapping_mul(1 << 32) + index as u64, chunk);
    }
    data.into()
}

/// Writes a random file in chunks, so the process stays small.
pub fn random_file(path: &Path, seed: u64, len: u64) -> std::io::Result<()> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    let mut file = File::create(path)?;
    let mut chunk = vec![0; CHUNK];
    let mut left = len;
    let mut index = 0;
    while left > 0 {
        let size = left.min(CHUNK as u64) as usize;
        fill_random(seed.wrapping_mul(1 << 32) + index, &mut chunk[..size]);
        file.write_all(&chunk[..size])?;
        left -= size as u64;
        index += 1;
    }
    file.sync_all()
}

/// `files` random files spread over nested folders below `root`.
pub fn random_folder(root: &Path, files: usize, size: usize) -> std::io::Result<()> {
    for index in 0..files {
        let path = root
            .join(format!("album-{}", index % 10))
            .join(format!("day-{}", index % 7))
            .join(format!("photo-{index:04}.raw"));
        random_file(&path, 1_000_000 + index as u64, size as u64)?;
    }
    Ok(())
}

/// Resident memory of this process, where the platform reports it.
pub fn resident_bytes() -> Option<u64> {
    let status = std::fs::read_to_string("/proc/self/status").ok()?;
    let line = status.lines().find(|line| line.starts_with("VmRSS:"))?;
    let kilobytes: u64 = line.split_whitespace().nth(1)?.parse().ok()?;
    Some(kilobytes * 1024)
}

/// Summarizes a completed transfer.
pub fn measure(label: impl Into<String>, pair: &Pair, received: &TransferSnapshot) -> Measurement {
    let bits = received.total_bytes as f64 * 8.0;
    let total_ms = received.transfer_ms + received.verify_ms + received.finalize_ms;
    let peak = |node: &StarlinkNode| node.memory_stats().peak_bytes;
    Measurement {
        label: label.into(),
        transport: received.transport.unwrap_or(TransportKind::LanTcp),
        bytes: received.total_bytes,
        gbps: bits / received.transfer_ms / 1e6,
        end_to_end_gbps: bits / total_ms / 1e6,
        verify_ms: received.verify_ms,
        finalize_ms: received.finalize_ms,
        peak_pool_bytes: peak(&pair.sender).max(peak(&pair.receiver)),
        root_hash: received.root_hash.clone().unwrap_or_default(),
    }
}

/// Encrypted memory-to-memory transfer; nothing is written to disk.
pub async fn ram_case(
    label: &str,
    mode: TransportMode,
    lanes: u32,
    data: Bytes,
) -> Result<Measurement, CliError> {
    let pair = Pair::start(mode, |config| {
        config.lanes = lanes;
        config.discard_received = true;
    })
    .await?;
    let source = PayloadSource::Memory {
        name: "random.bin".into(),
        data,
    };
    let (_, received) = pair.transfer(vec![source]).await?;
    let result = measure(label, &pair, &received);
    pair.stop().await;
    Ok(result)
}

/// Encrypted transfer from real files to real files, synced to the device.
/// Also returns the largest resident memory seen while it ran.
pub async fn disk_case(
    label: &str,
    mode: TransportMode,
    lanes: u32,
    source: &Path,
) -> Result<(Measurement, Option<u64>), CliError> {
    let pair = Pair::start(mode, |config| config.lanes = lanes).await?;
    let peak_rss = Arc::new(AtomicU64::new(0));
    let sampler = tokio::spawn({
        let peak_rss = Arc::clone(&peak_rss);
        async move {
            while let Some(resident) = resident_bytes() {
                peak_rss.fetch_max(resident, Ordering::Relaxed);
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        }
    });
    let outcome = pair
        .transfer(vec![PayloadSource::Path(source.to_owned())])
        .await;
    sampler.abort();
    let (_, received) = outcome?;
    let result = measure(label, &pair, &received);
    pair.stop().await;
    let rss = peak_rss.load(Ordering::Relaxed);
    Ok((result, (rss > 0).then_some(rss)))
}

/// Plain single-threaded write plus sync, for comparison with disk results.
pub fn disk_write_gbps(dir: &Path, len: u64) -> std::io::Result<f64> {
    let path = dir.join("baseline.bin");
    let mut chunk = vec![0; CHUNK];
    fill_random(7, &mut chunk);
    let started = Instant::now();
    let mut file = File::create(&path)?;
    let mut left = len;
    while left > 0 {
        let size = left.min(CHUNK as u64) as usize;
        file.write_all(&chunk[..size])?;
        left -= size as u64;
    }
    file.sync_all()?;
    let gbps = len as f64 * 8.0 / started.elapsed().as_secs_f64() / 1e9;
    std::fs::remove_file(path)?;
    Ok(gbps)
}

fn print_row(result: &Measurement, rss: Option<u64>) {
    println!(
        "| {:<34} | {:>7.2} | {:>7.0} | {:>10.2} | {:>9.3} | {:>8.0} | {:>7.0} | {:>7} |",
        result.label,
        result.gbps,
        result.gbps * 125.0,
        result.end_to_end_gbps,
        result.verify_ms,
        result.finalize_ms,
        result.peak_pool_bytes as f64 / 1_048_576.0,
        rss.map_or_else(|| "-".to_owned(), |rss| format!("{}", rss / 1_048_576)),
    );
}

/// `starlink bench`
pub async fn run(args: &BenchArgs) -> Result<(), CliError> {
    if cfg!(debug_assertions) {
        eprintln!("warning: this is a debug build; use --release for meaningful numbers");
    }
    let engines: Vec<(&str, TransportMode)> = [
        ("LAN TCP + TLS 1.3", TransportMode::LanTcpOnly),
        ("iroh QUIC", TransportMode::QuicOnly),
    ]
    .into_iter()
    .filter(|(_, mode)| match args.transport {
        BenchTransport::All => true,
        BenchTransport::LanTcp => *mode == TransportMode::LanTcpOnly,
        BenchTransport::Quic => *mode == TransportMode::QuicOnly,
    })
    .collect();
    let len = u64::from(args.size_mb) * 1_048_576;
    println!(
        "{} MiB of random data, {} lanes, sender and receiver on this machine\n",
        args.size_mb, args.lanes
    );
    println!(
        "| {:<34} | {:>7} | {:>7} | {:>10} | {:>9} | {:>8} | {:>8} | {:>7} |",
        "Case", "Gbps", "MB/s", "+sync Gbps", "Verify ms", "Sync ms", "Pool MiB", "RSS MiB"
    );
    println!(
        "|{}|",
        [
            "-".repeat(36),
            "-".repeat(9),
            "-".repeat(9),
            "-".repeat(12),
            "-".repeat(11),
            "-".repeat(10),
            "-".repeat(9),
            "-".repeat(9)
        ]
        .join("|")
    );
    let mut baseline = None;
    // Disk first: it runs in constant memory, which the RAM cases would hide.
    if args.disk {
        let dir = tempfile::tempdir()?;
        let file = dir.path().join("random.bin");
        random_file(&file, 1, len)?;
        baseline = Some(disk_write_gbps(dir.path(), len)?);
        for (name, mode) in &engines {
            let label = format!("{name}, disk to disk");
            let (result, rss) = disk_case(&label, *mode, args.lanes, &file).await?;
            print_row(&result, rss);
        }
        std::fs::remove_file(&file)?;
        let folder = dir.path().join("folder");
        random_folder(&folder, FOLDER_FILES, FOLDER_FILE_SIZE)?;
        for (name, mode) in &engines {
            let label = format!("{name}, 1,000 files");
            let (result, rss) = disk_case(&label, *mode, args.lanes, &folder).await?;
            print_row(&result, rss);
        }
    }
    let data = random_bytes(1, len as usize);
    for (name, mode) in &engines {
        let label = format!("{name}, RAM to RAM");
        let result = ram_case(&label, *mode, args.lanes, data.clone()).await?;
        print_row(&result, None);
    }
    println!();
    if let Some(baseline) = baseline {
        println!("Plain single-threaded file write + sync, no transfer: {baseline:.2} Gbps");
    }
    println!("Gbps and MB/s: first payload byte to last verified block. +sync: until files are");
    println!("flushed and renamed. Source files are read through the operating system's cache.");
    Ok(())
}
