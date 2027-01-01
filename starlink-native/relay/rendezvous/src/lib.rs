//! Lets a device find another one by a 6-character code over the internet.
//!
//! The sharing device derives a tag and a key from the code, encrypts its
//! ticket with the key, and publishes the result under the tag. This service
//! sees neither the code nor the ticket, and nothing about files. It writes
//! nothing to disk; a card vanishes after five minutes without renewal.
//!
//! | Request | Answer |
//! |---|---|
//! | `PUT /v1/codes/{tag}` with `x-starlink-owner` | 204, or 409 if taken |
//! | `GET /v1/codes/{tag}` | the sealed card, or 404 |
//! | `DELETE /v1/codes/{tag}` with `x-starlink-owner` | 204 |
//! | `GET /healthz` | `ok` |

mod store;

use std::{
    net::{IpAddr, SocketAddr},
    sync::{Arc, Mutex, MutexGuard, PoisonError},
    time::{Duration, Instant},
};

use axum::{
    Router,
    body::Bytes,
    extract::{ConnectInfo, DefaultBodyLimit, Path, Request, State},
    http::{HeaderMap, StatusCode},
    middleware::{self, Next},
    response::{IntoResponse, Response},
    routing::get,
};
use tokio::net::TcpListener;

pub use store::{MAX_CARD, TTL};
use store::{Owner, Refusal, Store, Tag};

const OWNER: &str = "x-starlink-owner";
const SWEEP_INTERVAL: Duration = Duration::from_secs(30);

struct Service {
    store: Mutex<Store>,
    /// A reverse proxy in front tells the client's address.
    behind_proxy: bool,
}

impl Service {
    fn store(&self) -> MutexGuard<'_, Store> {
        self.store.lock().unwrap_or_else(PoisonError::into_inner)
    }
}

/// Answers requests until the listener fails.
pub async fn serve(listener: TcpListener, behind_proxy: bool) -> std::io::Result<()> {
    let service = Arc::new(Service {
        store: Mutex::default(),
        behind_proxy,
    });
    let codes = get(find).put(publish).delete(withdraw);
    let app = Router::new()
        .route("/v1/codes/{tag}", codes)
        .layer(middleware::from_fn_with_state(service.clone(), limit))
        .layer(DefaultBodyLimit::max(MAX_CARD))
        .route("/healthz", get(|| async { "ok" }))
        .with_state(service.clone())
        .into_make_service_with_connect_info::<SocketAddr>();
    let sweep = async {
        loop {
            tokio::time::sleep(SWEEP_INTERVAL).await;
            service.store().sweep(Instant::now());
        }
    };
    tokio::select! {
        result = axum::serve(listener, app) => result,
        () = sweep => Ok(()),
    }
}

/// The proxy appends the address it saw, so only the last entry is genuine.
fn forwarded_for(headers: &HeaderMap) -> Option<IpAddr> {
    let value = headers.get_all("x-forwarded-for").iter().next_back()?;
    value.to_str().ok()?.rsplit(',').next()?.trim().parse().ok()
}

async fn limit(
    State(service): State<Arc<Service>>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    request: Request,
    next: Next,
) -> Response {
    let client = service
        .behind_proxy
        .then(|| forwarded_for(request.headers()))
        .flatten()
        .unwrap_or(peer.ip());
    if !service.store().admit(client, Instant::now()) {
        return StatusCode::TOO_MANY_REQUESTS.into_response();
    }
    next.run(request).await
}

/// 32 lower-case hex digits.
fn parse_id(text: &str) -> Option<[u8; 16]> {
    let valid = text.len() == 32 && text.bytes().all(|c| matches!(c, b'0'..=b'9' | b'a'..=b'f'));
    valid
        .then(|| u128::from_str_radix(text, 16).ok())
        .flatten()
        .map(u128::to_be_bytes)
}

fn parse_request(tag: &str, headers: &HeaderMap) -> Result<(Tag, Owner), StatusCode> {
    let owner = headers.get(OWNER).and_then(|value| value.to_str().ok());
    parse_id(tag)
        .zip(owner.and_then(parse_id))
        .ok_or(StatusCode::BAD_REQUEST)
}

async fn find(State(service): State<Arc<Service>>, Path(tag): Path<String>) -> Response {
    let Some(tag) = parse_id(&tag) else {
        return StatusCode::BAD_REQUEST.into_response();
    };
    match service.store().find(&tag, Instant::now()) {
        Some(sealed) => ([("cache-control", "no-store")], sealed).into_response(),
        None => StatusCode::NOT_FOUND.into_response(),
    }
}

async fn publish(
    State(service): State<Arc<Service>>,
    Path(tag): Path<String>,
    headers: HeaderMap,
    sealed: Bytes,
) -> StatusCode {
    let (tag, owner) = match parse_request(&tag, &headers) {
        Ok(ids) => ids,
        Err(status) => return status,
    };
    // The card outlives the request, so it must not pin the whole read buffer.
    let sealed = Bytes::copy_from_slice(&sealed);
    match service.store().publish(tag, owner, sealed, Instant::now()) {
        Ok(()) => StatusCode::NO_CONTENT,
        Err(Refusal::Taken) => StatusCode::CONFLICT,
        Err(Refusal::Full) => StatusCode::SERVICE_UNAVAILABLE,
    }
}

async fn withdraw(
    State(service): State<Arc<Service>>,
    Path(tag): Path<String>,
    headers: HeaderMap,
) -> StatusCode {
    match parse_request(&tag, &headers) {
        Ok((tag, owner)) => {
            service.store().withdraw(&tag, &owner);
            StatusCode::NO_CONTENT
        }
        Err(status) => status,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ids_and_forwarded_addresses() -> Result<(), axum::http::header::InvalidHeaderValue> {
        assert_eq!(
            parse_id("000102030405060708090a0b0c0d0e0f").map(|id| id[15]),
            Some(15)
        );
        for bad in [
            "",
            "00",
            "+00102030405060708090a0b0c0d0e0f",
            "000102030405060708090A0B0C0D0E0F",
        ] {
            assert_eq!(parse_id(bad), None, "{bad}");
        }
        let mut headers = HeaderMap::new();
        assert_eq!(forwarded_for(&headers), None);
        headers.insert("x-forwarded-for", "10.9.9.9, 192.0.2.7".parse()?);
        assert_eq!(forwarded_for(&headers), Some(IpAddr::from([192, 0, 2, 7])));
        Ok(())
    }
}
