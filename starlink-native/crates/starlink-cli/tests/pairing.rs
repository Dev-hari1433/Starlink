//! 6-character codes in every order and on every kind of network.
#![allow(clippy::unwrap_used, clippy::expect_used)]

use std::{
    path::{Path, PathBuf},
    sync::atomic::{AtomicU16, Ordering},
    time::{Duration, Instant},
};

use starlink_cli::bench::{Pair, completed, random_file};
use starlink_core::{
    AcceptPolicy, CodeKind, CodeReach, CodeSearchStage, CoreError, NodeConfig, NodeEvent,
    PayloadSource, PeerTarget, StarlinkNode, TransferSnapshot, TransportMode,
};
use tokio::{net::TcpListener, sync::broadcast::Receiver};

const MIB: u64 = 1024 * 1024;
const WAIT: Duration = Duration::from_secs(20);

/// A well-known UDP port for each test, so that they do not hear each other.
fn own_port() -> u16 {
    static NEXT: AtomicU16 = AtomicU16::new(42_000);
    NEXT.fetch_add(1, Ordering::Relaxed)
}

/// Two devices that act like the app: every offer and code needs a person.
async fn devices(adjust: impl Fn(&mut NodeConfig)) -> Pair {
    Pair::start(TransportMode::Auto, |config| {
        config.accept = AcceptPolicy::Ask;
        config.discovery = true;
        adjust(config);
    })
    .await
    .unwrap()
}

/// mDNS does not reach devices on the same loopback; the beacon does.
async fn nearby_devices() -> Pair {
    let port = own_port();
    devices(|config| config.beacon_port = Some(port)).await
}

/// A network that swallows mDNS.
async fn devices_without_mdns() -> Pair {
    let port = own_port();
    devices(|config| {
        config.mdns = false;
        config.beacon_port = Some(port);
    })
    .await
}

/// Two networks that share nothing but the internet.
async fn distant_devices() -> Pair {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    tokio::spawn(starlink_rendezvous::serve(listener, false));
    devices(|config| {
        config.discovery = false;
        config.rendezvous = Some(base.clone());
    })
    .await
}

fn files(pair: &Pair, seed: u64) -> (PathBuf, Vec<PayloadSource>) {
    let path = pair.dir.path().join(format!("photo-{seed}.raw"));
    random_file(&path, seed, 9 * MIB).unwrap();
    (path.clone(), vec![PayloadSource::Path(path)])
}

/// Waits for the 4-digit code and confirms it, as a person would.
async fn confirm(node: &StarlinkNode, events: &mut Receiver<NodeEvent>) -> String {
    let wait = async {
        loop {
            match events.recv().await.unwrap() {
                NodeEvent::SasChallenge {
                    transfer_id,
                    code,
                    needs_confirmation,
                    ..
                } => {
                    assert!(needs_confirmation);
                    node.confirm_sas(&transfer_id, true).unwrap();
                    return code;
                }
                NodeEvent::OfferReceived { .. } => panic!("asked before the codes were compared"),
                _ => {}
            }
        }
    };
    tokio::time::timeout(WAIT, wait)
        .await
        .expect("a 4-digit code")
}

/// Confirms on both sides and waits until the file is there.
async fn finish(
    pair: &Pair,
    mut events: [Receiver<NodeEvent>; 2],
    sent: &str,
    source: &Path,
) -> TransferSnapshot {
    let [sending, receiving] = &mut events;
    let (shown, seen) = tokio::join!(
        confirm(&pair.sender, sending),
        confirm(&pair.receiver, receiving)
    );
    assert_eq!(shown, seen);
    let done = completed(&pair.sender, sent).await.unwrap();
    let mut received = pair.receiver.transfers().into_iter();
    let received = received
        .rfind(|transfer| transfer.root_hash == done.root_hash)
        .expect("the received transfer");
    let arrived = std::fs::read(&received.saved_paths[0]).unwrap();
    assert!(arrived == std::fs::read(source).unwrap(), "contents differ");
    received
}

fn listen(pair: &Pair) -> [Receiver<NodeEvent>; 2] {
    [
        pair.sender.subscribe_events(),
        pair.receiver.subscribe_events(),
    ]
}

/// The sender picks files and shows a code; the other device enters it.
async fn files_before_code(pair: Pair) {
    let (path, sources) = files(&pair, 1);
    let events = listen(&pair);
    let share = pair.sender.share(sources).await.unwrap();
    let code = share.code.unwrap();
    let found = pair.receiver.find_code(&code.to_lowercase()).await.unwrap();
    assert_eq!(found.kind, CodeKind::Share);
    assert_eq!(found.device_name, "sender");
    assert_eq!(found.device_id, pair.sender.device_id());
    pair.receiver
        .receive_from(PeerTarget::Code(code.clone()))
        .await
        .unwrap();
    finish(&pair, events, &share.transfer_id, &path).await;
    // The sender still writes down the result when the transfer completes.
    let used_up = async {
        while pair.sender.code_reach(&code).is_some() {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    };
    tokio::time::timeout(WAIT, used_up).await.expect("used up");
    pair.stop().await;
}

/// The receiver shows a code; the sender enters it and then picks files.
async fn code_before_files(pair: Pair) {
    let inbox = pair.receiver.open_inbox().await.unwrap();
    let code = inbox.code.unwrap();
    let found = pair.sender.find_code(&code).await.unwrap();
    assert_eq!(found.kind, CodeKind::Inbox);
    assert_eq!(found.device_name, "receiver");
    // The code stays and works again, also for other files.
    for seed in [2, 3] {
        let (path, sources) = files(&pair, seed);
        let mut offers = pair.receiver.subscribe_events();
        let events = listen(&pair);
        let sent = pair
            .sender
            .send(sources, PeerTarget::Code(code.clone()))
            .await
            .unwrap();
        finish(&pair, events, &sent, &path).await;
        while let Ok(event) = offers.try_recv() {
            let asked = matches!(event, NodeEvent::OfferReceived { .. });
            assert!(!asked, "whoever shows a code already said yes");
        }
    }
    let again = pair.receiver.open_inbox().await.unwrap();
    assert_eq!(again.code.as_ref(), Some(&code));
    pair.receiver.close_inbox();
    let (_, sources) = files(&pair, 4);
    // It takes the other device a moment to hear of it. Until then it can ask
    // to connect, and is refused.
    let gone = async {
        let target = PeerTarget::Code(code);
        while let Ok(sent) = pair.sender.send(sources.clone(), target.clone()).await {
            assert!(completed(&pair.sender, &sent).await.is_err());
        }
    };
    tokio::time::timeout(WAIT, gone)
        .await
        .expect("the code is gone");
    pair.stop().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn test_a_files_before_code() {
    files_before_code(nearby_devices().await).await;
}

#[tokio::test(flavor = "multi_thread")]
async fn test_b_code_before_files() {
    code_before_files(nearby_devices().await).await;
}

#[tokio::test(flavor = "multi_thread")]
async fn test_c_blocked_mdns_falls_back_to_udp_broadcast() {
    files_before_code(devices_without_mdns().await).await;
    code_before_files(devices_without_mdns().await).await;
}

#[tokio::test(flavor = "multi_thread")]
async fn test_d_separate_networks_use_the_internet() {
    files_before_code(distant_devices().await).await;
    code_before_files(distant_devices().await).await;
}

#[tokio::test(flavor = "multi_thread")]
async fn test_e_every_code_keeps_working_next_to_others() {
    let pair = nearby_devices().await;
    let (first_path, first) = files(&pair, 5);
    let (_, second) = files(&pair, 6);
    let first = pair.sender.share(first).await.unwrap();
    let second = pair.sender.share(second).await.unwrap();
    let inbox = pair.sender.open_inbox().await.unwrap();
    // Cancelling one must not take the others with it.
    pair.sender.cancel(&second.transfer_id).unwrap();
    let code = first.code.unwrap();
    let found = pair.receiver.find_code(&code).await.unwrap();
    assert_eq!(found.kind, CodeKind::Share);
    let found = pair.receiver.find_code(&inbox.code.unwrap()).await.unwrap();
    assert_eq!(found.kind, CodeKind::Inbox);
    let events = listen(&pair);
    pair.receiver
        .receive_from(PeerTarget::Code(code))
        .await
        .unwrap();
    finish(&pair, events, &first.transfer_id, &first_path).await;
    pair.stop().await;
}

/// The code is on screen while people still add files.
#[tokio::test(flavor = "multi_thread")]
async fn test_g_files_can_change_while_the_code_is_shown() {
    let pair = nearby_devices().await;
    let (_, first) = files(&pair, 8);
    let (path, second) = files(&pair, 9);
    let share = pair.sender.share(first).await.unwrap();
    let code = share.code.unwrap();
    let found = pair.receiver.find_code(&code).await.unwrap();
    assert_eq!(found.kind, CodeKind::Share);
    let id = pair
        .sender
        .replace_share(&share.transfer_id, second.clone())
        .await
        .unwrap();
    assert_eq!(pair.sender.transfers().len(), 1, "the old one is gone");
    let events = listen(&pair);
    pair.receiver
        .receive_from(PeerTarget::Code(code))
        .await
        .unwrap();
    finish(&pair, events, &id, &path).await;
    let late = pair.sender.replace_share(&id, second).await;
    assert!(late.is_err(), "already taken");
    pair.stop().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn test_f_mistakes_are_explained() {
    let pair = distant_devices().await;
    let (_, sources) = files(&pair, 7);
    let mut events = pair.sender.subscribe_events();
    let share = pair.sender.share(sources.clone()).await.unwrap();
    let code = share.code.unwrap();
    let published = async {
        loop {
            if let NodeEvent::CodeReachChanged { code, reach } = events.recv().await.unwrap() {
                return (code, reach);
            }
        }
    };
    let published = tokio::time::timeout(WAIT, published).await.unwrap();
    assert_eq!(published, (code.clone(), CodeReach::Anywhere));
    assert_eq!(pair.sender.code_reach(&code), Some(CodeReach::Anywhere));

    let own = pair.sender.find_code(&code).await;
    assert!(matches!(own, Err(CoreError::OwnCode)), "{own:?}");
    let target = PeerTarget::Code(code.clone());
    let wrong_way = pair.receiver.send(sources, target).await;
    assert!(
        matches!(wrong_way, Err(CoreError::CodeIsForReceiving)),
        "{wrong_way:?}"
    );
    let inbox = pair.sender.open_inbox().await.unwrap().code.unwrap();
    let wrong_way = pair.receiver.receive_from(PeerTarget::Code(inbox)).await;
    assert!(
        matches!(wrong_way, Err(CoreError::CodeIsForSending)),
        "{wrong_way:?}"
    );

    let mut events = pair.receiver.subscribe_events();
    let started = Instant::now();
    let typo = if code == "AAAAAA" { "BBBBBB" } else { "AAAAAA" };
    let typo = pair.receiver.find_code(typo).await;
    assert!(matches!(typo, Err(CoreError::CodeNotFound)), "{typo:?}");
    assert!(started.elapsed() < Duration::from_secs(14));
    let mut stages = Vec::new();
    while let Ok(event) = events.try_recv() {
        if let NodeEvent::CodeSearch { stage, .. } = event {
            stages.push(stage);
        }
    }
    assert_eq!(
        stages,
        [CodeSearchStage::LocalNetwork, CodeSearchStage::Internet]
    );
    pair.stop().await;

    let offline = nearby_devices().await;
    let missing = offline.receiver.find_code("AAAAAA").await;
    assert!(
        matches!(missing, Err(CoreError::CodeNotNearby)),
        "{missing:?}"
    );
    offline.stop().await;
}
