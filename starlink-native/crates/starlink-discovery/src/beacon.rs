//! Finds nearby devices with plain UDP packets, for the many networks and
//! phones that swallow mDNS.
//!
//! Every device listens on one well-known port and answers questions with the
//! same facts that it announces over mDNS. Questions go to the broadcast
//! addresses first; when nobody answers a search, each address of the subnet is
//! asked directly, which also gets through routers that drop broadcasts.
//!
//! Nothing here is trusted: devices prove who they are once connected.

use std::{
    collections::VecDeque,
    io,
    net::{IpAddr, Ipv4Addr, SocketAddr},
    sync::Arc,
    time::{Duration, Instant},
};

use serde::{Deserialize, Serialize};
use socket2::{Domain, Protocol, Socket, Type};
use starlink_protocol::DeviceId;
use tokio::net::UdpSocket;
use tokio_util::sync::CancellationToken;

use crate::{
    nic::{self, AdapterKind, NetworkAdapter},
    registry::{Announcement, Registry},
};

/// Not assigned to any service by IANA.
pub const BEACON_PORT: u16 = 41_317;
const MAGIC: &[u8] = b"SLKB3";
/// Questions are padded to this size and answers are never longer than the
/// question, so that nobody can use us to amplify traffic.
const QUESTION_BYTES: usize = 512;
const MAX_PACKET: usize = 1024;

/// How often to ask while nothing special happens.
const IDLE_EVERY: Duration = Duration::from_secs(5);
/// How often to announce while a code is shown.
const SHOWING_EVERY: Duration = Duration::from_secs(1);
/// How often to ask while somebody waits for a result.
const SEARCH_EVERY: Duration = Duration::from_millis(400);
/// Questions right after the start, when packets are easily lost.
const FIRST_QUESTIONS: u32 = 3;
/// A search asks single addresses once broadcasts had this long to work.
const SWEEP_AFTER: Duration = Duration::from_millis(800);
const SWEEP_AGAIN: Duration = Duration::from_secs(4);
const SWEEP_STEP: Duration = Duration::from_millis(50);
const SWEEP_BATCH: usize = 32;
/// Subnets up to this size are searched completely, larger ones around us.
const SMALLEST_SWEPT_PREFIX: u8 = 22;
const MAX_ANSWERS_PER_SECOND: u32 = 50;
const RECEIVE_ERROR_PAUSE: Duration = Duration::from_millis(20);

#[derive(Debug, Serialize, Deserialize)]
enum Message {
    /// Please answer. Carries the sender's own facts, so one packet is enough
    /// for both sides to know each other.
    Ask(Option<Announcement>),
    Tell(Announcement),
    Gone(DeviceId),
}

fn encode(message: &Message) -> Option<Vec<u8>> {
    let mut packet = MAGIC.to_vec();
    packet.extend(postcard::to_stdvec(message).ok()?);
    if matches!(message, Message::Ask(_)) && packet.len() < QUESTION_BYTES {
        packet.resize(QUESTION_BYTES, 0);
    }
    Some(packet)
}

fn decode(packet: &[u8]) -> Option<Message> {
    let body = packet.strip_prefix(MAGIC)?;
    postcard::take_from_bytes(body)
        .ok()
        .map(|(message, _)| message)
}

fn socket(port: u16, shared: bool) -> io::Result<UdpSocket> {
    let socket = Socket::new(Domain::IPV4, Type::DGRAM, Some(Protocol::UDP))?;
    if shared {
        socket.set_reuse_address(true)?;
    }
    socket.set_broadcast(true)?;
    socket.set_nonblocking(true)?;
    socket.bind(&SocketAddr::from((Ipv4Addr::UNSPECIFIED, port)).into())?;
    UdpSocket::from_std(socket.into())
}

pub(crate) struct Beacon {
    registry: Arc<Registry>,
    port: u16,
    loopback: bool,
    /// Hears questions. Missing when another program owns the port.
    listener: Option<UdpSocket>,
    /// Asks. Its own port makes answers pass firewalls that block the listener.
    asker: UdpSocket,
    adapters: Vec<NetworkAdapter>,
    sweep: VecDeque<Ipv4Addr>,
    answers: (Instant, u32),
}

impl Beacon {
    pub fn bind(registry: Arc<Registry>, port: u16, loopback: bool) -> io::Result<Self> {
        let listener = socket(port, true)
            .inspect_err(|error| tracing::warn!(%error, port, "cannot hear local questions"))
            .ok();
        Ok(Self {
            registry,
            port,
            loopback,
            listener,
            asker: socket(0, false)?,
            adapters: nic::adapters(),
            sweep: VecDeque::new(),
            answers: (Instant::now(), 0),
        })
    }

    pub async fn run(mut self, stop: CancellationToken) {
        let mut first = FIRST_QUESTIONS;
        let mut next_round = Instant::now();
        let mut next_idle = Instant::now();
        let mut next_sweep: Option<Instant> = None;
        let mut next_step = Instant::now();
        let (mut heard, mut answered) = ([0; MAX_PACKET], [0; MAX_PACKET]);
        loop {
            let searching = self.registry.is_searching();
            if !searching {
                next_sweep = None;
                self.sweep.clear();
            }
            let wake = if self.sweep.is_empty() {
                next_round
            } else {
                next_round.min(next_step)
            };
            tokio::select! {
                () = stop.cancelled() => break,
                () = self.registry.changed() => {
                    // A new code, or somebody started to search: act at once.
                    next_round = Instant::now();
                }
                packet = receive(self.listener.as_ref(), &mut heard) => {
                    self.handle(packet, &heard, true).await;
                }
                packet = receive(Some(&self.asker), &mut answered) => {
                    self.handle(packet, &answered, false).await;
                }
                () = tokio::time::sleep_until(wake.into()) => {}
            }
            let now = Instant::now();
            if now >= next_round {
                self.adapters = nic::adapters();
                self.registry.expire(now);
                let searching = self.registry.is_searching();
                let showing = self.registry.is_showing_codes();
                if searching || first > 0 || now >= next_idle {
                    self.broadcast(&Message::Ask(self.registry.own())).await;
                    next_idle = now + IDLE_EVERY;
                } else if showing && let Some(own) = self.registry.own() {
                    self.broadcast(&Message::Tell(own)).await;
                }
                if searching {
                    let due = *next_sweep.get_or_insert(now + SWEEP_AFTER);
                    if now >= due {
                        self.plan_sweep();
                        next_sweep = Some(now + SWEEP_AGAIN);
                    }
                }
                next_round = now
                    + if searching || first > 0 {
                        SEARCH_EVERY
                    } else if showing {
                        SHOWING_EVERY
                    } else {
                        IDLE_EVERY
                    };
                first = first.saturating_sub(1);
            }
            if now >= next_step && !self.sweep.is_empty() {
                self.sweep_step().await;
                next_step = now + SWEEP_STEP;
            }
        }
        self.broadcast(&Message::Gone(self.registry.own_id())).await;
    }

    fn may_hear(&self, ip: IpAddr) -> bool {
        nic::is_neighbor(&self.adapters, ip) || (self.loopback && ip.is_loopback())
    }

    async fn handle(
        &mut self,
        packet: io::Result<(usize, SocketAddr)>,
        buffer: &[u8],
        by_listener: bool,
    ) {
        let Ok((length, from)) = packet else {
            // Windows reports unreachable peers here. Never spin on errors.
            tokio::time::sleep(RECEIVE_ERROR_PAUSE).await;
            return;
        };
        if !self.may_hear(from.ip()) {
            return;
        }
        match buffer.get(..length).and_then(decode) {
            Some(Message::Ask(asking)) => {
                let is_self = asking
                    .as_ref()
                    .is_some_and(|other| other.device_id == self.registry.own_id());
                if let Some(other) = asking {
                    self.registry.heard(other, from.ip(), Instant::now());
                }
                if !is_self && self.may_answer() {
                    self.answer(from, length, by_listener).await;
                }
            }
            Some(Message::Tell(other)) => {
                self.registry.heard(other, from.ip(), Instant::now());
            }
            Some(Message::Gone(id)) => self.registry.gone(id, from.ip()),
            None => {}
        }
    }

    fn may_answer(&mut self) -> bool {
        let now = Instant::now();
        if now.duration_since(self.answers.0) >= Duration::from_secs(1) {
            self.answers = (now, 0);
        }
        self.answers.1 += 1;
        self.answers.1 <= MAX_ANSWERS_PER_SECOND
    }

    /// Answers from the port that was asked, as firewalls expect.
    async fn answer(&self, to: SocketAddr, question: usize, by_listener: bool) {
        let Some(own) = self.registry.own() else {
            return;
        };
        let socket = match &self.listener {
            Some(listener) if by_listener => listener,
            _ => &self.asker,
        };
        if let Some(packet) = encode(&Message::Tell(own))
            && packet.len() <= question
        {
            let _ = socket.send_to(&packet, to).await;
        }
    }

    async fn broadcast(&self, message: &Message) {
        let Some(packet) = encode(message) else {
            return;
        };
        let mut targets = vec![Ipv4Addr::BROADCAST];
        for adapter in &self.adapters {
            let wanted =
                adapter.is_usable() || (self.loopback && adapter.kind == AdapterKind::Loopback);
            if let (true, IpAddr::V4(own)) = (wanted, adapter.address)
                && adapter.prefix_len < 31
            {
                targets.push(Ipv4Addr::from_bits(
                    own.to_bits() | host_mask(adapter.prefix_len),
                ));
            }
        }
        for target in targets {
            // Fails on networks without broadcast; the sweep covers those.
            let _ = self.asker.send_to(&packet, (target, self.port)).await;
        }
    }

    fn plan_sweep(&mut self) {
        let known = self.registry.heard_addresses();
        self.sweep = self
            .adapters
            .iter()
            .filter(|adapter| adapter.is_usable())
            .filter_map(|adapter| match adapter.address {
                IpAddr::V4(own) => Some(hosts(own, adapter.prefix_len)),
                IpAddr::V6(_) => None,
            })
            .flatten()
            .filter(|host| !known.contains(&IpAddr::V4(*host)))
            .collect();
    }

    async fn sweep_step(&mut self) {
        let Some(packet) = encode(&Message::Ask(self.registry.own())) else {
            return;
        };
        for _ in 0..SWEEP_BATCH {
            let Some(host) = self.sweep.pop_front() else {
                return;
            };
            let _ = self.asker.send_to(&packet, (host, self.port)).await;
        }
    }
}

async fn receive(socket: Option<&UdpSocket>, buffer: &mut [u8]) -> io::Result<(usize, SocketAddr)> {
    match socket {
        Some(socket) => socket.recv_from(buffer).await,
        None => std::future::pending().await,
    }
}

/// The bits of an address that tell devices of one network apart.
fn host_mask(prefix_len: u8) -> u32 {
    u32::MAX.checked_shr(u32::from(prefix_len)).unwrap_or(0)
}

/// All other addresses on the network of `own`, nearest first.
fn hosts(own: Ipv4Addr, prefix_len: u8) -> Vec<Ipv4Addr> {
    let prefix_len = if prefix_len < SMALLEST_SWEPT_PREFIX {
        24
    } else {
        prefix_len
    };
    let mask = host_mask(prefix_len);
    let (own, network) = (own.to_bits(), own.to_bits() & !mask);
    let mut hosts: Vec<u32> = (1..mask)
        .map(|host| network | host)
        .filter(|host| *host != own)
        .collect();
    hosts.sort_by_key(|host| host.abs_diff(own));
    hosts.into_iter().map(Ipv4Addr::from_bits).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sweep_covers_the_subnet_once() {
        let own = Ipv4Addr::new(192, 168, 1, 20);
        let all = hosts(own, 24);
        assert_eq!(all.len(), 253);
        assert!(!all.contains(&own));
        assert!(!all.contains(&Ipv4Addr::new(192, 168, 1, 255)));
        assert!(all.contains(&Ipv4Addr::new(192, 168, 1, 254)));
        assert_eq!(hosts(Ipv4Addr::new(192, 168, 1, 21), 30).len(), 1);
        assert_eq!(hosts(own, 16).len(), 253, "only the part around us");
        assert!(hosts(own, 32).is_empty());
    }

    #[test]
    fn answers_never_exceed_questions() -> Result<(), postcard::Error> {
        let longest = Announcement {
            version: u16::MAX,
            device_id: DeviceId([255; 32]),
            name: "n".repeat(crate::registry::MAX_NAME_BYTES),
            lan_port: Some(u16::MAX),
            quic_port: Some(u16::MAX),
            codes: vec!["s0123456789abcdef".into(); crate::registry::MAX_CODES],
            revision: u64::MAX,
        };
        let question = encode(&Message::Ask(None)).unwrap_or_default();
        let answer = encode(&Message::Tell(longest)).unwrap_or_default();
        assert!(answer.len() > 200 && answer.len() <= question.len());
        assert!(decode(b"SLKB3").is_none());
        assert!(decode(&question).is_some());
        assert!(decode(b"something else").is_none());
        Ok(())
    }
}
