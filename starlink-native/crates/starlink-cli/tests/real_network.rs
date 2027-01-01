//! Two real `starlink` processes in separate network namespaces, joined by a
//! simulated Wi-Fi or 5G link. Every Ethernet frame passes through the link
//! model, so the kernel's TCP and QUIC see genuine loss, delay and queues.
//!
//! TCP runs with CUBIC, the default of Windows, Android, macOS and Linux.
//!
//! Set `TMPDIR` to a folder in memory where the disk is slow: a final flush
//! counts as part of the transfer.
//!
//! Needs root and `ip`, therefore ignored by default:
//! `sudo -E $(which cargo) test --release -p starlink-cli --test real_network -- --ignored --nocapture`
#![cfg(target_os = "linux")]
#![allow(clippy::unwrap_used, clippy::expect_used, unsafe_code)]

#[path = "net/link.rs"]
mod link;

use std::{
    fs::{File, OpenOptions},
    io::{BufRead, BufReader, Read, Write},
    os::fd::AsRawFd,
    path::{Path, PathBuf},
    process::{Child, Command, Stdio},
    sync::Arc,
    thread,
    time::Instant,
};

use link::{HOME, Link, LinkProfile, MOBILE_WAN, WIFI};
use starlink_cli::bench::random_file;

const MIB: u64 = 1024 * 1024;

fn sh(line: &str) {
    let status = Command::new("sh").args(["-c", line]).status().unwrap();
    assert!(status.success(), "{line}");
}

/// A virtual Ethernet adapter whose cable ends in this process.
fn tap(name: &str) -> File {
    const TUNSETIFF: libc::c_ulong = 0x4004_54ca;
    const IFF_TAP: u16 = 0x0002;
    const IFF_NO_PI: u16 = 0x1000;
    let file = OpenOptions::new()
        .read(true)
        .write(true)
        .open("/dev/net/tun")
        .expect("needs root");
    // struct ifreq: 16 bytes of name, then the flags.
    let mut request = [0u8; 40];
    request[..name.len()].copy_from_slice(name.as_bytes());
    request[16..18].copy_from_slice(&(IFF_TAP | IFF_NO_PI).to_ne_bytes());
    // SAFETY: the descriptor is open and `request` has the size of ifreq.
    let result = unsafe { libc::ioctl(file.as_raw_fd(), TUNSETIFF as _, request.as_mut_ptr()) };
    assert_eq!(result, 0, "{}", std::io::Error::last_os_error());
    file
}

struct Network {
    tag: u32,
    links: Vec<Arc<Link<Vec<u8>>>>,
}

impl Network {
    fn new(profile: LinkProfile) -> Self {
        let tag = std::process::id();
        let sides = ["a", "b"].map(|side| {
            let (space, adapter) = (format!("sl{tag}{side}"), format!("sl{tag}{side}"));
            let host = if side == "a" { 1 } else { 2 };
            let file = tap(&adapter);
            sh(&format!(
                "ip netns add {space} && ip link set {adapter} netns {space} name wlan0 && \
                 ip -n {space} link set lo up && \
                 ip -n {space} addr add 192.168.77.{host}/24 dev wlan0 && \
                 ip -n {space} link set wlan0 txqueuelen 10000 up && \
                 ip -n {space} route add default via 192.168.77.254 && \
                 ip -n {space} route replace 192.168.77.0/24 dev wlan0 \
                 proto kernel src 192.168.77.{host} congctl cubic"
            ));
            file
        });
        let mut links = Vec::new();
        for (from, to, seed) in [(0, 1, 11), (1, 0, 97)] {
            let link = Link::new(profile, seed);
            let mut input = sides[from].try_clone().unwrap();
            let mut output = sides[to].try_clone().unwrap();
            let entrance = link.clone();
            thread::spawn(move || {
                let mut frame = vec![0; 2048];
                while let Ok(len) = input.read(&mut frame) {
                    entrance.push(frame[..len].to_vec(), len);
                }
            });
            let exit = link.clone();
            thread::spawn(move || {
                while let Some(frame) = exit.pop() {
                    let _ = output.write_all(&frame);
                }
            });
            links.push(link);
        }
        Self { tag, links }
    }

    fn run(&self, side: &str, args: &[&str]) -> Child {
        let binary = std::env::var("STARLINK_BIN")
            .unwrap_or_else(|_| env!("CARGO_BIN_EXE_starlink").to_owned());
        Command::new("ip")
            .args(["netns", "exec", &format!("sl{}{side}", self.tag), &binary])
            .args(["--relay", "none"])
            .args(args)
            .stdout(Stdio::piped())
            .spawn()
            .unwrap()
    }
}

impl Drop for Network {
    fn drop(&mut self) {
        for link in &self.links {
            link.close();
        }
        for side in ["a", "b"] {
            let _ = Command::new("ip")
                .args(["netns", "del", &format!("sl{}{side}", self.tag)])
                .status();
        }
    }
}

fn text(path: &Path) -> &str {
    path.to_str().unwrap()
}

/// Sends from a computer to a phone and returns Mbit/s from start to finish.
fn measure(profile: LinkProfile, mode: &str, size: u64, source: &Path) -> f64 {
    let network = Network::new(profile);
    let dir = tempfile::tempdir().unwrap();
    let path = |name: &str| -> PathBuf { dir.path().join(name) };
    let mut receiver = network.run(
        "b",
        &[
            "--profile",
            "mobile",
            "--name",
            "phone",
            "--state-dir",
            text(&path("phone")),
            "receive",
            "--accept-all",
            "--mode",
            mode,
            "--out",
            text(&path("out")),
        ],
    );
    let mut lines = BufReader::new(receiver.stdout.take().unwrap()).lines();
    let ticket = lines
        .find_map(|line| line.unwrap().strip_prefix("Ticket: ").map(str::to_owned))
        .unwrap();
    let started = Instant::now();
    let sender = network.run(
        "a",
        &[
            "--name",
            "laptop",
            "--state-dir",
            text(&path("laptop")),
            "send",
            text(source),
            "--mode",
            mode,
            "--to",
            &ticket,
        ],
    );
    let output = sender.wait_with_output().unwrap();
    let elapsed = started.elapsed().as_secs_f64();
    receiver.kill().unwrap();
    receiver.wait().unwrap();
    let result = String::from_utf8_lossy(&output.stdout).into_owned();
    assert!(output.status.success(), "{result}");
    let arrived = std::fs::read_dir(path("out"))
        .unwrap()
        .next()
        .unwrap()
        .unwrap();
    assert_eq!(arrived.metadata().unwrap().len(), size);
    // Includes connecting, the final sync and the confirmation.
    let megabits = size as f64 * 8.0 / elapsed / 1e6;
    eprintln!(
        "{} | {mode} | {megabits:.1} Mbit/s, {:.1}% of the link",
        profile.name,
        megabits / profile.megabits * 100.0
    );
    eprintln!("{}", result.trim());
    megabits
}

/// Share of the link that a file of this many MiB uses.
fn case_of(profile: LinkProfile, mode: &str, mebibytes: u64) -> f64 {
    let size: u64 = std::env::var("STARLINK_NET_MIB")
        .ok()
        .and_then(|text| text.parse().ok())
        .unwrap_or(mebibytes)
        * MIB;
    let dir = tempfile::tempdir().unwrap();
    let source = dir.path().join("video.bin");
    random_file(&source, 21, size).unwrap();
    measure(profile, mode, size, &source) / profile.megabits
}

#[test]
#[ignore = "needs root"]
fn wifi_lan_tcp() {
    // What the app uses: kernel TCP, and QUIC lanes next to it where TCP alone
    // cannot fill a lossy Wi-Fi. Finding that out takes the first second.
    assert!(case_of(WIFI, "auto", 1024) >= 0.85);
}

/// What overflows a queue is no sign of a bad network: TCP must stay in use.
#[test]
#[ignore = "needs root"]
fn home_lan() {
    assert!(case_of(HOME, "auto", 512) >= 0.85);
}

#[test]
#[ignore = "needs root"]
fn home_tcp_only() {
    case_of(HOME, "lan", 256);
}

#[test]
#[ignore = "needs root"]
fn home_quic() {
    case_of(HOME, "quic", 256);
}

/// TCP alone, for comparison; the kernel's CUBIC has its limits.
#[test]
#[ignore = "needs root"]
fn wifi_tcp_only() {
    case_of(WIFI, "lan", 256);
}

#[test]
#[ignore = "needs root"]
fn wifi_quic() {
    assert!(case_of(WIFI, "quic", 1024) >= 0.85);
}

#[test]
#[ignore = "needs root"]
fn mobile_wan_quic() {
    assert!(case_of(MOBILE_WAN, "quic", 512) >= 0.80);
}
