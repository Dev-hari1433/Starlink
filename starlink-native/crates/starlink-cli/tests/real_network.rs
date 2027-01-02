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
    net::{TcpListener, TcpStream},
    os::fd::AsRawFd,
    path::{Path, PathBuf},
    process::{Child, Command, Stdio},
    sync::{
        Arc, Mutex,
        atomic::{AtomicU16, Ordering},
    },
    thread,
    time::{Duration, Instant},
};

use link::{
    BOND_USB, BOND_WIFI, HOME, Hiccup, Link, LinkProfile, MOBILE_DATA, MOBILE_WAN, USB, WIFI,
};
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

/// What goes wrong, counted from the start.
#[derive(Debug, Clone, Copy, Default)]
struct Trouble {
    /// For this long, TCP does not get through at all.
    tcp_blocked: Duration,
    /// See [`Hiccup`].
    hiccup_after: Option<Duration>,
    /// When a USB cable joins the devices as well, as with USB tethering.
    cable_after: Option<Duration>,
    /// What the cable can do, if not [`USB`].
    cable: Option<LinkProfile>,
    /// When the cable stops working again, and how.
    cable_ends: Option<(Duration, End)>,
    /// The phone uses the second network as extra mobile data.
    is_mobile_data: bool,
    /// A phone with USB debugging hangs on a cable, without tethering.
    has_adb: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum End {
    /// Nothing gets through any more, and nobody is told.
    Silence,
    /// The adapters disappear from both devices.
    Unplugged,
}

/// One link per direction of every network.
type Cables = Vec<Arc<Link<Vec<u8>>>>;

struct Network {
    tag: u32,
    links: Arc<Mutex<Cables>>,
}

impl Network {
    fn new(profile: LinkProfile, trouble: Trouble) -> Self {
        let network = Self {
            tag: std::process::id(),
            links: Arc::default(),
        };
        let tag = network.tag;
        for side in ["a", "b"] {
            sh(&format!(
                "ip netns add sl{tag}{side} && ip -n sl{tag}{side} link set lo up"
            ));
        }
        join(tag, "wlan0", 77, profile, trouble, &network.links);
        for (side, host) in [("a", 1), ("b", 2)] {
            sh(&format!(
                "ip -n sl{tag}{side} route add default via 192.168.77.254 && \
                 ip -n sl{tag}{side} route replace 192.168.77.0/24 dev wlan0 \
                 proto kernel src 192.168.77.{host} congctl cubic"
            ));
        }
        if let Some(after) = trouble.cable_after {
            let links = network.links.clone();
            let cable = trouble.cable.unwrap_or(USB);
            let plug = move || join(tag, "usb0", 42, cable, Trouble::default(), &links);
            if after.is_zero() {
                plug();
            } else {
                thread::spawn(move || {
                    thread::sleep(after);
                    plug();
                });
            }
        }
        if let Some((after, end)) = trouble.cable_ends {
            let links = network.links.clone();
            thread::spawn(move || {
                thread::sleep(after);
                eprintln!("{end:?} of the cable");
                match end {
                    End::Silence => links.lock().unwrap().iter().skip(2).for_each(|l| l.close()),
                    End::Unplugged => sh(&format!(
                        "ip -n sl{tag}a link del usb0; ip -n sl{tag}b link del usb0"
                    )),
                }
            });
        }
        if trouble.has_adb {
            bridge(tag);
        }
        network
    }

    fn run(&self, side: &str, device: &[&str], args: &[&str]) -> Child {
        let binary = std::env::var("STARLINK_BIN")
            .unwrap_or_else(|_| env!("CARGO_BIN_EXE_starlink").to_owned());
        Command::new("ip")
            .args(["netns", "exec", &format!("sl{}{side}", self.tag), &binary])
            .args(["--relay", "none"])
            .args(device)
            .args(args)
            .stdout(Stdio::piped())
            .stderr(if side == "a" {
                Stdio::piped()
            } else {
                Stdio::inherit()
            })
            .spawn()
            .unwrap()
    }
}

impl Drop for Network {
    fn drop(&mut self) {
        for link in self.links.lock().unwrap().iter() {
            link.close();
        }
        for side in ["a", "b"] {
            let _ = Command::new("ip")
                .args(["netns", "del", &format!("sl{}{side}", self.tag)])
                .status();
        }
    }
}

/// The Android debug bridge in the network of the laptop. What it forwards
/// comes out inside the phone, as through a real cable.
fn bridge(tag: u32) {
    let enter = move |side: &str| {
        let space = File::open(format!("/run/netns/sl{tag}{side}")).unwrap();
        // SAFETY: the descriptor is open; only this thread changes its network.
        let entered = unsafe { libc::setns(space.as_raw_fd(), libc::CLONE_NEWNET) };
        assert_eq!(entered, 0);
    };
    let (to_phone, inside) = std::sync::mpsc::channel::<(TcpStream, u16)>();
    thread::spawn(move || {
        enter("b");
        for (outer, port) in inside {
            let Ok(inner) = TcpStream::connect(("127.0.0.1", port)) else {
                continue;
            };
            for (from, to) in [(&outer, &inner), (&inner, &outer)] {
                let (mut from, mut to) = (from.try_clone().unwrap(), to.try_clone().unwrap());
                thread::spawn(move || {
                    let _ = std::io::copy(&mut from, &mut to);
                    let _ = to.shutdown(std::net::Shutdown::Both);
                });
            }
        }
    });
    thread::spawn(move || {
        enter("a");
        let server = TcpListener::bind("127.0.0.1:5037").unwrap();
        let forward = TcpListener::bind("127.0.0.1:0").unwrap();
        let local = forward.local_addr().unwrap().port();
        let target = Arc::new(AtomicU16::new(0));
        let port = target.clone();
        thread::spawn(move || {
            for stream in forward.incoming().flatten() {
                let _ = to_phone.send((stream, port.load(Ordering::Relaxed)));
            }
        });
        for mut stream in server.incoming().flatten() {
            let mut length = [0; 4];
            stream.read_exact(&mut length).unwrap();
            let length = usize::from_str_radix(std::str::from_utf8(&length).unwrap(), 16);
            let mut asked = vec![0; length.unwrap()];
            stream.read_exact(&mut asked).unwrap();
            let asked = String::from_utf8(asked).unwrap();
            let answer = if asked == "host:devices" {
                "OKAY000cPHONE\tdevice\n".to_owned()
            } else if asked.contains(":forward:") {
                let port = asked.rsplit(':').next().unwrap().parse().unwrap();
                target.store(port, Ordering::Relaxed);
                format!("OKAYOKAY{:04x}{local}", local.to_string().len())
            } else {
                "OKAYOKAY".to_owned()
            };
            let _ = stream.write_all(answer.as_bytes());
        }
    });
}

/// Connects both sides through adapters called `name`.
fn join(
    tag: u32,
    name: &str,
    subnet: u8,
    profile: LinkProfile,
    trouble: Trouble,
    links: &Mutex<Cables>,
) {
    let opening = Instant::now() + trouble.tcp_blocked;
    let hiccup = trouble
        .hiccup_after
        .map(|after| Hiccup(Instant::now() + after));
    let sides = [("a", 1), ("b", 2)].map(|(side, host)| {
        let (space, adapter) = (format!("sl{tag}{side}"), format!("s{subnet}{tag}{side}"));
        let file = tap(&adapter);
        sh(&format!(
            "ip link set {adapter} netns {space} name {name} && \
             ip -n {space} addr add 192.168.{subnet}.{host}/24 dev {name} && \
             ip -n {space} link set {name} txqueuelen 10000 up"
        ));
        file
    });
    for (from, to, seed) in [(0, 1, 11), (1, 0, 97)] {
        let link = Link::new(profile, hiccup, seed);
        let mut input = sides[from].try_clone().unwrap();
        let mut output = sides[to].try_clone().unwrap();
        let entrance = link.clone();
        thread::spawn(move || {
            let mut frame = vec![0; 2048];
            while let Ok(len) = input.read(&mut frame) {
                // IPv4 in Ethernet, carrying TCP.
                let is_tcp = frame[12..14] == [8, 0] && frame[23] == 6;
                if is_tcp && Instant::now() < opening {
                    continue;
                }
                entrance.push(frame[..len].to_vec(), len);
            }
        });
        let exit = link.clone();
        thread::spawn(move || {
            while let Some(frame) = exit.pop() {
                let _ = output.write_all(&frame);
            }
        });
        links.lock().unwrap().push(link);
    }
}

fn digest(path: &Path) -> blake3::Hash {
    let mut hasher = blake3::Hasher::new();
    std::io::copy(&mut File::open(path).unwrap(), &mut hasher).unwrap();
    hasher.finalize()
}

fn text(path: &Path) -> &str {
    path.to_str().unwrap()
}

/// Sends from a computer to a phone. Returns Mbit/s from start to finish, and
/// what the sender printed.
fn measure(
    profile: LinkProfile,
    trouble: Trouble,
    mode: &str,
    size: u64,
    source: &Path,
) -> (f64, String) {
    let network = Network::new(profile, trouble);
    let dir = tempfile::tempdir().unwrap();
    let path = |name: &str| -> PathBuf { dir.path().join(name) };
    let extra = ["--extra-adapter", "usb0"];
    let mut receiver = network.run(
        "b",
        if trouble.is_mobile_data { &extra } else { &[] },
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
        &[],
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
    let said = |bytes| String::from_utf8_lossy(bytes).into_owned();
    let result = said(&output.stdout) + &said(&output.stderr);
    assert!(output.status.success(), "{result}");
    let arrived = std::fs::read_dir(path("out"))
        .unwrap()
        .next()
        .unwrap()
        .unwrap();
    assert_eq!(arrived.metadata().unwrap().len(), size);
    assert!(
        digest(&arrived.path()) == digest(source),
        "the file must arrive unchanged"
    );
    // Includes connecting, the final sync and the confirmation.
    let megabits = size as f64 * 8.0 / elapsed / 1e6;
    eprintln!(
        "{} | {mode} | {megabits:.1} Mbit/s, {:.1}% of the link",
        profile.name,
        megabits / profile.megabits * 100.0
    );
    eprintln!("{}", result.trim());
    (megabits, result)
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
    measure(profile, Trouble::default(), mode, size, &source).0 / profile.megabits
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

/// A phone that sleeps or a firewall that asks first may miss the moment of
/// connecting. The transfer then starts over QUIC, and must still move to TCP.
#[test]
#[ignore = "needs root"]
fn moves_to_the_lan_once_it_opens() {
    let size = 512 * MIB;
    let dir = tempfile::tempdir().unwrap();
    let source = dir.path().join("video.bin");
    random_file(&source, 22, size).unwrap();
    let trouble = Trouble {
        tcp_blocked: Duration::from_secs(6),
        ..Trouble::default()
    };
    let (_, printed) = measure(HOME, trouble, "auto", size, &source);
    assert!(printed.contains("over LAN Kernel TCP"), "{printed}");
}

/// Phones on battery do this. The transfer must neither reconnect nor leave
/// the direct route, and be at full speed again soon after.
#[test]
#[ignore = "needs root"]
fn stays_on_the_lan_through_a_hiccup() {
    let size = 512 * MIB;
    let dir = tempfile::tempdir().unwrap();
    let source = dir.path().join("video.bin");
    random_file(&source, 23, size).unwrap();
    for (when, after) in [("running", 4000), ("connecting", 0)] {
        let trouble = Trouble {
            hiccup_after: Some(Duration::from_millis(after)),
            ..Trouble::default()
        };
        let (megabits, printed) = measure(HOME, trouble, "auto", size, &source);
        assert!(printed.contains("over LAN Kernel TCP"), "{when}: {printed}");
        assert!(!printed.contains("econnect"), "{when}: {printed}");
        // Two seconds are gone, and two more are bad. The rest must be quick.
        let undisturbed = size as f64 * 8.0 / 1e6 / (HOME.megabits * 0.85);
        let allowed = undisturbed + 6.0;
        let took = size as f64 * 8.0 / 1e6 / megabits;
        assert!(
            took < allowed,
            "{when}: {took:.1} s, allowed {allowed:.1} s"
        );
    }
}

/// USB tethering gives both devices a second, much faster network. It is used
/// from the start, or from the moment the cable is plugged in.
#[test]
#[ignore = "needs root"]
fn prefers_a_usb_cable() {
    let size = 1024 * MIB;
    let dir = tempfile::tempdir().unwrap();
    let source = dir.path().join("video.bin");
    random_file(&source, 24, size).unwrap();
    for (when, after, at_least) in [("before", 0, 600.0), ("during", 3000, 300.0)] {
        let trouble = Trouble {
            cable_after: Some(Duration::from_millis(after)),
            ..Trouble::default()
        };
        let (megabits, printed) = measure(HOME, trouble, "auto", size, &source);
        assert!(printed.contains("over LAN Kernel TCP"), "{when}: {printed}");
        assert!(megabits > at_least, "{when}: {megabits:.0} Mbit/s");
    }
}

/// Wi-Fi with 200 Mbit/s and a cable with 300 Mbit/s carry one transfer
/// together, and nearly reach their sum.
#[test]
#[ignore = "needs root"]
fn bonds_wifi_and_usb() {
    let size = 768 * MIB;
    let dir = tempfile::tempdir().unwrap();
    let source = dir.path().join("video.bin");
    random_file(&source, 25, size).unwrap();
    let trouble = Trouble {
        cable_after: Some(Duration::ZERO),
        cable: Some(BOND_USB),
        ..Trouble::default()
    };
    let (megabits, printed) = measure(BOND_WIFI, trouble, "auto", size, &source);
    assert!(printed.contains("Wi-Fi"), "{printed}");
    assert!(printed.contains("USB"), "{printed}");
    assert!(megabits >= 430.0, "{megabits:.0} Mbit/s");
    assert!(megabits > BOND_USB.megabits.max(BOND_WIFI.megabits));
}

/// The cable is gone in the middle of a transfer. Wi-Fi takes over its blocks
/// at once: no reconnecting, and no damage.
#[test]
#[ignore = "needs root"]
fn survives_losing_one_of_two_networks() {
    let size = 512 * MIB;
    let dir = tempfile::tempdir().unwrap();
    let source = dir.path().join("video.bin");
    random_file(&source, 26, size).unwrap();
    for end in [End::Silence, End::Unplugged] {
        let lasts = Duration::from_secs(5);
        let trouble = Trouble {
            cable_after: Some(Duration::ZERO),
            cable: Some(BOND_USB),
            cable_ends: Some((lasts, end)),
            ..Trouble::default()
        };
        let (megabits, printed) = measure(BOND_WIFI, trouble, "auto", size, &source);
        assert!(printed.contains("USB"), "{end:?}: {printed}");
        assert!(!printed.contains("econnect"), "{end:?}: {printed}");
        // What both carried until then, and the rest over Wi-Fi alone.
        let together = (BOND_WIFI.megabits + BOND_USB.megabits) * 0.8 * (lasts.as_secs_f64() - 0.5);
        let rest = (size as f64 * 8.0 / 1e6 - together) / (BOND_WIFI.megabits * 0.85);
        let allowed = lasts.as_secs_f64() + rest + 2.0;
        let took = size as f64 * 8.0 / 1e6 / megabits;
        assert!(
            took < allowed,
            "{end:?}: {took:.1} s, allowed {allowed:.1} s"
        );
    }
}

/// Across the internet, a phone uses Wi-Fi and mobile data together.
#[test]
#[ignore = "needs root"]
fn bonds_wifi_and_mobile_data() {
    let size = 512 * MIB;
    let dir = tempfile::tempdir().unwrap();
    let source = dir.path().join("video.bin");
    random_file(&source, 27, size).unwrap();
    let trouble = Trouble {
        cable_after: Some(Duration::ZERO),
        cable: Some(MOBILE_DATA),
        is_mobile_data: true,
        ..Trouble::default()
    };
    let (megabits, printed) = measure(BOND_WIFI, trouble, "quic", size, &source);
    assert!(printed.contains("Mobile data"), "{printed}");
    let sum = BOND_WIFI.megabits + MOBILE_DATA.megabits;
    assert!(megabits >= sum * 0.8, "{megabits:.0} of {sum:.0} Mbit/s");
}

/// A cable helps even without USB tethering, if USB debugging is on.
#[test]
#[ignore = "needs root"]
fn bonds_wifi_and_a_cable_without_tethering() {
    let size = 1024 * MIB;
    let dir = tempfile::tempdir().unwrap();
    let source = dir.path().join("video.bin");
    random_file(&source, 28, size).unwrap();
    let trouble = Trouble {
        has_adb: true,
        ..Trouble::default()
    };
    let (megabits, printed) = measure(HOME, trouble, "auto", size, &source);
    assert!(printed.contains("USB Direct"), "{printed}");
    assert!(megabits > HOME.megabits * 2.0, "{megabits:.0} Mbit/s");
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
