//! Receiving onto slow storage, as in a phone: the disk must be the only limit,
//! and nothing may be lost when the app is killed half way.
//!
//! `slow_disk.c` is loaded into the receiving process for that, so the real
//! program runs unchanged.
#![cfg(target_os = "linux")]
#![allow(clippy::unwrap_used, clippy::expect_used)]

use std::{
    io::{BufRead, BufReader},
    path::{Path, PathBuf},
    process::{Child, Command, Stdio},
    sync::{Mutex, MutexGuard, PoisonError},
    thread,
    time::{Duration, Instant},
};

use starlink_cli::bench::random_file;

const MIB: u64 = 1024 * 1024;
/// What `slow_disk.c` allows, in bytes per second.
const DISK: f64 = 100e6;

/// One test at a time, so that they do not slow each other down.
fn alone() -> MutexGuard<'static, ()> {
    static RUNNING: Mutex<()> = Mutex::new(());
    RUNNING.lock().unwrap_or_else(PoisonError::into_inner)
}

fn starlink(name: &str, dir: &Path) -> Command {
    let binary =
        std::env::var("STARLINK_BIN").unwrap_or_else(|_| env!("CARGO_BIN_EXE_starlink").to_owned());
    let mut command = Command::new(binary);
    command
        .args(["--relay", "none", "--loopback", "--name", name])
        .arg("--state-dir")
        .arg(dir.join(name))
        .stdout(Stdio::piped());
    command
}

/// Builds the slow disk.
fn slow_disk(dir: &Path) -> PathBuf {
    let library = dir.join("slow_disk.so");
    let source = concat!(env!("CARGO_MANIFEST_DIR"), "/tests/net/slow_disk.c");
    let compiled = Command::new("cc")
        .args(["-O2", "-shared", "-fPIC", "-o"])
        .arg(&library)
        .args([source, "-ldl", "-lpthread"])
        .status()
        .unwrap();
    assert!(compiled.success());
    library
}

fn phone(dir: &Path, disk: &Path, mode: &str, port: u16) -> (Child, String) {
    let mut phone = starlink("phone", dir)
        .env("LD_PRELOAD", disk)
        .args(["--profile", "mobile", "receive", "--accept-all"])
        .args(["--mode", mode, "--port", &port.to_string(), "--out"])
        .arg(dir.join("out"))
        .spawn()
        .unwrap();
    let mut lines = BufReader::new(phone.stdout.take().unwrap()).lines();
    let ticket = lines
        .find_map(|line| line.unwrap().strip_prefix("Ticket: ").map(str::to_owned))
        .unwrap();
    // Keeps the pipe open.
    thread::spawn(move || lines.for_each(drop));
    (phone, ticket)
}

fn send(dir: &Path, file: &Path, mode: &str, ticket: &str) -> Child {
    starlink("laptop", dir)
        .arg("send")
        .arg(file)
        .args(["--mode", mode, "--to", ticket])
        .spawn()
        .unwrap()
}

fn hash(path: &Path) -> blake3::Hash {
    let mut hasher = blake3::Hasher::new();
    hasher
        .update_reader(std::fs::File::open(path).unwrap())
        .unwrap();
    hasher.finalize()
}

fn free_port() -> u16 {
    let probe = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    probe.local_addr().unwrap().port()
}

fn slow_disk_is_the_only_limit(mode: &str) {
    let _alone = alone();
    let dir = tempfile::tempdir().unwrap();
    let dir = dir.path();
    let disk = slow_disk(dir);
    let file = dir.join("video.bin");
    random_file(&file, 31, 1024 * MIB).unwrap();
    let (mut phone, ticket) = phone(dir, &disk, mode, 0);
    let started = Instant::now();
    let output = send(dir, &file, mode, &ticket).wait_with_output().unwrap();
    let speed = (1024 * MIB) as f64 / started.elapsed().as_secs_f64();
    phone.kill().unwrap();
    phone.wait().unwrap();
    assert!(output.status.success());
    eprintln!(
        "{mode}: {:.1} MB/s, {:.1}% of what the disk can do",
        speed / 1e6,
        speed / DISK * 100.0
    );
    eprintln!("{}", String::from_utf8_lossy(&output.stdout).trim());
    assert_eq!(hash(&dir.join("out/video.bin")), hash(&file));
    assert!(speed >= DISK * 0.9);
}

#[test]
fn slow_disk_is_the_only_limit_over_lan() {
    slow_disk_is_the_only_limit("lan");
}

#[test]
fn slow_disk_is_the_only_limit_over_quic() {
    slow_disk_is_the_only_limit("quic");
}

#[test]
fn killed_on_a_slow_disk_it_resumes_and_loses_nothing() {
    let _alone = alone();
    let dir = tempfile::tempdir().unwrap();
    let dir = dir.path();
    let disk = slow_disk(dir);
    let file = dir.join("video.bin");
    random_file(&file, 32, 768 * MIB).unwrap();
    let port = free_port();
    let (mut first, ticket) = phone(dir, &disk, "lan", port);
    let started = Instant::now();
    let laptop = send(dir, &file, "lan", &ticket);
    // By then one checkpoint exists, and newer blocks that it does not cover.
    thread::sleep(Duration::from_millis(6500));
    first.kill().unwrap();
    first.wait().unwrap();
    let (mut second, _) = phone(dir, &disk, "lan", port);
    let output = laptop.wait_with_output().unwrap();
    let elapsed = started.elapsed().as_secs_f64();
    second.kill().unwrap();
    second.wait().unwrap();
    assert!(output.status.success());
    eprintln!("killed once, finished after {elapsed:.1} s");
    assert_eq!(hash(&dir.join("out/video.bin")), hash(&file));
    // Starting over would take as long as the whole file, and 6.5 s more.
    assert!(elapsed < (768 * MIB) as f64 / DISK + 5.5, "{elapsed:.1} s");
}
