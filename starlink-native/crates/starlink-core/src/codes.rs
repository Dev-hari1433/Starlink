//! 6-character codes: showing them, keeping them findable, and looking up the
//! ones that other devices show.

use std::{
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};

use starlink_discovery::{
    Advertisement, CodeKind, Discovery, DiscoveryError, Listing, NearbyPeer, PUBLIC_BOARDS,
    PairingCode, Publication, Rendezvous, Ticket,
};
use starlink_protocol::PROTOCOL_VERSION;
use starlink_transport::{PeerAddr, RelayPolicy};
use tokio::{sync::broadcast, task::JoinSet};
use tokio_util::sync::CancellationToken;

use crate::{
    CodeReach, CodeSearchStage, CoreError, FoundCode, InboxInfo, NodeConfig, NodeEvent,
    TransferState,
    node::{Inner, peer_addr, ticket_addr},
    transfer::lock,
};

/// The internet is mentioned to people only if the local network takes longer.
const LOCAL_FIRST: Duration = Duration::from_millis(700);
/// After this long without a result, the code does not exist.
const SEARCH_TIME: Duration = Duration::from_secs(12);
/// A code may be entered before the other device managed to publish it.
const ONLINE_RETRY: Duration = Duration::from_millis(1500);
/// How long a found device is used without looking for it again. People pick
/// files in the meantime.
const REMEMBER: Duration = Duration::from_secs(10 * 60);
/// How often to check whether this device can be reached differently.
const ROUTE_CHECK: Duration = Duration::from_secs(10);
const PUBLISH_RETRY: Duration = Duration::from_secs(1);
const MAX_PUBLISH_RETRY: Duration = Duration::from_secs(8);

/// A code that this device shows.
pub(crate) struct Shown {
    pub code: PairingCode,
    /// The transfer behind a share. An inbox has none.
    pub transfer: Option<String>,
    pub reach: CodeReach,
    /// Ends the publication on the internet.
    pub published: CancellationToken,
}

impl Shown {
    fn kind(&self) -> CodeKind {
        match self.transfer {
            Some(_) => CodeKind::Share,
            None => CodeKind::Inbox,
        }
    }
}

/// A device that was found under a code.
#[derive(Debug, Clone)]
pub(crate) struct Found {
    pub kind: CodeKind,
    pub device_name: String,
    pub addr: PeerAddr,
    pub online: bool,
    at: Instant,
}

impl Found {
    fn nearby(peer: &NearbyPeer, kind: CodeKind) -> Self {
        Self {
            kind,
            device_name: peer.name.clone(),
            addr: peer_addr(peer),
            online: false,
            at: Instant::now(),
        }
    }

    fn online(listing: Listing) -> Self {
        Self {
            kind: listing.kind,
            device_name: listing.device_name,
            addr: ticket_addr(listing.ticket),
            online: true,
            at: Instant::now(),
        }
    }

    pub fn describe(&self, code: &PairingCode) -> FoundCode {
        FoundCode {
            code: code.to_string(),
            kind: self.kind,
            device_id: self
                .addr
                .device_id
                .map(|id| id.to_string())
                .unwrap_or_default(),
            device_name: self.device_name.clone(),
            online: self.online,
        }
    }
}

/// The services that find codes over the internet, as configured.
pub(crate) fn rendezvous(config: &NodeConfig) -> Option<Rendezvous> {
    let own = match (&config.rendezvous, &config.relays) {
        (Some(base), _) => Some(base.clone()),
        (None, RelayPolicy::Custom(urls) | RelayPolicy::Only(urls)) => {
            urls.first().and_then(|url| Rendezvous::beside_relay(url))
        }
        (None, RelayPolicy::Public | RelayPolicy::Disabled) => None,
    };
    // The first belongs to the same operator as the public relays.
    let boards = match config.relays {
        RelayPolicy::Public => PUBLIC_BOARDS.as_slice(),
        _ => &[],
    };
    if own.is_none() && boards.is_empty() {
        return None;
    }
    Rendezvous::new(own.as_deref(), boards)
        .inspect_err(|error| tracing::warn!(%error, "codes work on the local network only"))
        .ok()
}

impl Inner {
    fn can_show_codes(&self) -> bool {
        self.discovery.is_some() || self.rendezvous.is_some()
    }

    /// Shows a new code at once and publishes it on the internet in the
    /// background. `None` if nobody could find it.
    pub fn show_code(
        self: &Arc<Self>,
        transfer: Option<String>,
    ) -> Result<Option<PairingCode>, CoreError> {
        if !self.can_show_codes() {
            return Ok(None);
        }
        let code = PairingCode::random()?;
        let published = self.shutdown.child_token();
        let online = self.rendezvous.is_some();
        lock(&self.shares).shown.push(Shown {
            code: code.clone(),
            transfer,
            reach: if online {
                CodeReach::Publishing
            } else {
                CodeReach::LocalNetwork
            },
            published: published.clone(),
        });
        self.advertise();
        if online {
            self.tasks
                .spawn(keep_published(self.clone(), code.clone(), published));
        }
        Ok(Some(code))
    }

    /// Stops showing the codes that `ended` picks.
    pub fn hide_codes(&self, ended: impl Fn(&Shown) -> bool) {
        let hidden: Vec<Shown> = lock(&self.shares)
            .shown
            .extract_if(.., |shown| ended(shown))
            .collect();
        for shown in &hidden {
            shown.published.cancel();
        }
        if !hidden.is_empty() && !self.shutdown.is_cancelled() {
            self.advertise();
        }
    }

    pub fn open_inbox(self: &Arc<Self>) -> Result<Option<PairingCode>, CoreError> {
        let open = lock(&self.shares)
            .shown
            .iter()
            .find(|shown| shown.transfer.is_none())
            .map(|shown| shown.code.clone());
        match open {
            Some(code) => Ok(Some(code)),
            None => self.show_code(None),
        }
    }

    pub async fn inbox_info(self: &Arc<Self>) -> Result<InboxInfo, CoreError> {
        let code = self.open_inbox()?;
        let token = Ticket::new_token()?;
        lock(&self.shares).push_tokens.insert(token);
        Ok(InboxInfo {
            code: code.map(|code| code.to_string()),
            ticket: self.ticket(token).await.to_string(),
        })
    }

    fn set_reach(&self, code: &PairingCode, reach: CodeReach) {
        let changed = {
            let mut shares = lock(&self.shares);
            let shown = shares.shown.iter_mut().find(|shown| shown.code == *code);
            shown.is_some_and(|shown| std::mem::replace(&mut shown.reach, reach) != reach)
        };
        if changed {
            let _ = self.events.send(NodeEvent::CodeReachChanged {
                code: code.to_string(),
                reach,
            });
        }
    }

    /// Announces this device with all codes it shows.
    pub fn advertise(&self) {
        let Some(discovery) = &self.discovery else {
            return;
        };
        let codes = {
            let shares = lock(&self.shares);
            let shown = shares.shown.iter().rev();
            shown
                .map(|shown| (shown.kind(), shown.code.clone()))
                .collect()
        };
        let advertisement = Advertisement {
            device_id: self.identity.id(),
            device_name: self.config.device_name.clone(),
            lan_port: self.router.lan_port(),
            quic_port: self.router.quic_port(),
            codes,
        };
        if let Err(error) = discovery.advertise(&advertisement) {
            tracing::warn!(%error, "cannot announce this device");
        }
    }

    /// The device behind `code`. Searches the local network and the internet at
    /// the same time, and takes the first answer.
    pub async fn find_code(&self, code: &PairingCode) -> Result<Found, CoreError> {
        {
            let mut shares = lock(&self.shares);
            if shares.shown.iter().any(|shown| shown.code == *code) {
                return Err(CoreError::OwnCode);
            }
            shares
                .found
                .retain(|_, found| found.at.elapsed() < REMEMBER);
            // A code found on the internet may by now be nearby.
            if let Some(found) = shares.found.get(code) {
                return Ok(found.clone());
            }
        }
        if !self.can_show_codes() {
            return Err(CoreError::DiscoveryDisabled);
        }
        let stage = |stage| {
            let _ = self.events.send(NodeEvent::CodeSearch {
                code: code.to_string(),
                stage,
            });
        };
        stage(CodeSearchStage::LocalNetwork);
        let nearby = async {
            match &self.discovery {
                Some(discovery) => search_nearby(discovery, code).await,
                None => std::future::pending().await,
            }
        };
        let online = async {
            match &self.rendezvous {
                Some(rendezvous) => search_online(rendezvous, code).await,
                None => std::future::pending().await,
            }
        };
        let announce = async {
            tokio::time::sleep(LOCAL_FIRST).await;
            if self.rendezvous.is_some() {
                stage(CodeSearchStage::Internet);
            }
            std::future::pending::<()>().await;
        };
        let mut online_failed = false;
        let search = async {
            tokio::pin!(nearby, online);
            let mut waiting_online = true;
            loop {
                tokio::select! {
                    biased;
                    found = &mut nearby => return found,
                    found = &mut online, if waiting_online => match found {
                        Ok(listing) => return Found::online(listing),
                        Err(error) => {
                            tracing::warn!(%error, "cannot look up the code online");
                            online_failed = true;
                            waiting_online = false;
                        }
                    },
                }
            }
        };
        let found = tokio::select! {
            found = tokio::time::timeout(SEARCH_TIME, search) => found.ok(),
            () = announce => None,
        };
        let Some(found) = found else {
            return Err(if online_failed || self.rendezvous.is_none() {
                CoreError::CodeNotNearby
            } else {
                CoreError::CodeNotFound
            });
        };
        lock(&self.shares).found.insert(code.clone(), found.clone());
        Ok(found)
    }
}

async fn search_nearby(discovery: &Discovery, code: &PairingCode) -> Found {
    let mut changes = discovery.subscribe();
    let _search = discovery.search();
    loop {
        if let Some((peer, kind)) = discovery.find_by_code(code) {
            if peer.protocol_version != PROTOCOL_VERSION {
                tracing::warn!(version = peer.protocol_version, "other app version");
            }
            return Found::nearby(&peer, kind);
        }
        if let Err(broadcast::error::RecvError::Closed) = changes.recv().await {
            return std::future::pending().await;
        }
    }
}

/// Asks every service until the code appears. Fails only if none can be
/// reached.
async fn search_online(
    rendezvous: &Rendezvous,
    code: &PairingCode,
) -> Result<Listing, DiscoveryError> {
    let mut services: JoinSet<_> = rendezvous
        .each()
        .map(|service| search_service(service, code.clone()))
        .collect();
    let mut last = DiscoveryError::Rendezvous("no code service is set up".into());
    while let Some(ended) = services.join_next().await {
        match ended {
            Ok(Ok(listing)) => return Ok(listing),
            Ok(Err(error)) => last = error,
            Err(_) => {}
        }
    }
    Err(last)
}

async fn search_service(service: Rendezvous, code: PairingCode) -> Result<Listing, DiscoveryError> {
    let mut reached = false;
    let mut failures = 0;
    loop {
        match service.find(&code).await {
            Ok(Some(listing)) => return Ok(listing),
            Ok(None) => reached = true,
            Err(error) => {
                failures += 1;
                if !reached && failures >= 3 {
                    return Err(error);
                }
            }
        }
        tokio::time::sleep(ONLINE_RETRY).await;
    }
}

/// How one service does with a code.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Standing {
    Trying,
    Failed,
    Listed,
}

/// Lets a code be found over the internet until it is hidden or used.
async fn keep_published(node: Arc<Inner>, code: PairingCode, hidden: CancellationToken) {
    let Some(rendezvous) = &node.rendezvous else {
        return;
    };
    // A share belongs to the first device that takes it.
    let is_free = || match current(&node, &code) {
        Some((_, Some(id))) => node
            .transfer(&id)
            .is_ok_and(|transfer| transfer.state() == TransferState::Pairing),
        Some((_, None)) => true,
        None => false,
    };
    let mut events = node.events.subscribe();
    let used = async {
        while is_free() {
            if let Err(broadcast::error::RecvError::Closed) = events.recv().await {
                break;
            }
        }
    };
    let publication = match Rendezvous::claim(&code).await {
        Ok(publication) => Arc::new(publication),
        Err(error) => {
            tracing::warn!(%error, "the code works on the local network only");
            return node.set_reach(&code, CodeReach::LocalNetwork);
        }
    };
    let ended = hidden.child_token();
    let services: Vec<Rendezvous> = rendezvous.each().collect();
    let standings = Arc::new(Mutex::new(vec![Standing::Trying; services.len()]));
    let mut keepers = JoinSet::new();
    for (index, service) in services.into_iter().enumerate() {
        let keeper = Keeper {
            node: node.clone(),
            code: code.clone(),
            service,
            publication: publication.clone(),
            index,
            standings: standings.clone(),
        };
        let ended = ended.clone();
        keepers.spawn(async move {
            tokio::select! {
                () = ended.cancelled() => {}
                () = keeper.run() => {}
            }
            // An entry may exist even if the answer got lost.
            if let Err(error) = keeper.service.withdraw(&keeper.publication).await {
                tracing::debug!(%error, "the code stays until it expires");
            }
        });
    }
    tokio::select! {
        () = hidden.cancelled() => {}
        () = used => {}
    }
    ended.cancel();
    while keepers.join_next().await.is_some() {}
}

/// What a shown code stands for. That may be replaced while it is shown.
fn current(node: &Inner, code: &PairingCode) -> Option<(CodeKind, Option<String>)> {
    let shares = lock(&node.shares);
    let shown = shares.shown.iter().find(|shown| shown.code == *code);
    shown.map(|shown| (shown.kind(), shown.transfer.clone()))
}

/// Publishes a code on one service, and renews it there.
struct Keeper {
    node: Arc<Inner>,
    code: PairingCode,
    service: Rendezvous,
    publication: Arc<Publication>,
    index: usize,
    /// Of all services.
    standings: Arc<Mutex<Vec<Standing>>>,
}

impl Keeper {
    async fn listing(&self) -> Option<Listing> {
        let (kind, _) = current(&self.node, &self.code)?;
        Some(Listing {
            kind,
            device_name: self.node.config.device_name.clone(),
            ticket: self.node.ticket([0; 16]).await,
        })
    }

    /// Works out from where the code can be found. As long as this device is on
    /// the internet, a failure is only a delay.
    fn tell(&self, standing: Standing, online: bool) {
        let reach = {
            let mut standings = lock(&self.standings);
            if let Some(own) = standings.get_mut(self.index) {
                *own = standing;
            }
            if standings.contains(&Standing::Listed) {
                CodeReach::Anywhere
            } else if online || standings.contains(&Standing::Trying) {
                CodeReach::Publishing
            } else {
                CodeReach::LocalNetwork
            }
        };
        self.node.set_reach(&self.code, reach);
    }

    async fn run(&self) {
        let mut listed: Option<(Listing, Instant)> = None;
        let mut delay = PUBLISH_RETRY;
        while let Some(wanted) = self.listing().await {
            if let Some((known, at)) = &listed
                && *known == wanted
                && at.elapsed() < Rendezvous::RENEW_EVERY
            {
                tokio::time::sleep(ROUTE_CHECK).await;
                continue;
            }
            let online = wanted.ticket.relay_url.is_some();
            let (service, publication) = (&self.service, &self.publication);
            let result = match &listed {
                None => service.publish_as(publication, &wanted).await,
                Some(_) => service.renew(publication, &wanted).await,
            };
            match result {
                Ok(()) => {
                    listed = Some((wanted, Instant::now()));
                    delay = PUBLISH_RETRY;
                    self.tell(Standing::Listed, online);
                }
                Err(error) => {
                    tracing::warn!(%error, "a code service did not take the code");
                    let lost = listed
                        .as_ref()
                        .is_none_or(|(_, at)| at.elapsed() >= Rendezvous::LIFETIME);
                    if lost {
                        listed = None;
                        self.tell(Standing::Failed, online);
                    }
                    tokio::time::sleep(delay).await;
                    delay = (delay * 2).min(MAX_PUBLISH_RETRY);
                }
            }
        }
    }
}
