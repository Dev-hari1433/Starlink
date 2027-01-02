//! Looks up the addresses of code services. Some mobile networks answer wrongly
//! or not at all for names they do not know well; then public name servers are
//! asked over HTTPS, at addresses that need no lookup themselves.

use std::{
    net::{IpAddr, SocketAddr},
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
    time::Duration,
};

use reqwest::{
    Client,
    dns::{Addrs, Name, Resolve, Resolving},
};
use rustls::ClientConfig;
use serde_json::Value;

use crate::{DiscoveryError, rendezvous::failed};

const SYSTEM_TIMEOUT: Duration = Duration::from_secs(2);
const PUBLIC_TIMEOUT: Duration = Duration::from_secs(4);
/// Google and Cloudflare. Both answer in the same JSON form.
const PUBLIC: [(&str, &str, [IpAddr; 2]); 2] = [
    (
        "https://dns.google/resolve",
        "dns.google",
        [
            IpAddr::V4(std::net::Ipv4Addr::new(8, 8, 8, 8)),
            IpAddr::V4(std::net::Ipv4Addr::new(8, 8, 4, 4)),
        ],
    ),
    (
        "https://cloudflare-dns.com/dns-query",
        "cloudflare-dns.com",
        [
            IpAddr::V4(std::net::Ipv4Addr::new(1, 1, 1, 1)),
            IpAddr::V4(std::net::Ipv4Addr::new(1, 0, 0, 1)),
        ],
    ),
];

#[derive(Debug)]
struct Shared {
    public: Vec<(&'static str, Client)>,
    /// The network's own name server led nowhere last time.
    distrusted: AtomicBool,
}

#[derive(Debug, Clone)]
pub(crate) struct Names(Arc<Shared>);

impl Names {
    pub fn new(tls: &ClientConfig) -> Result<Self, DiscoveryError> {
        let public = PUBLIC.iter().map(|(url, host, addrs)| {
            let addrs = addrs.map(|ip| SocketAddr::new(ip, 443));
            let client = Client::builder()
                .tls_backend_preconfigured(tls.clone())
                .timeout(PUBLIC_TIMEOUT)
                .resolve_to_addrs(host, &addrs)
                .build()
                .map_err(failed)?;
            Ok((*url, client))
        });
        Ok(Self(Arc::new(Shared {
            public: public.collect::<Result<_, DiscoveryError>>()?,
            distrusted: AtomicBool::new(false),
        })))
    }

    /// Tells whether the last addresses led to the right place.
    pub fn judge(&self, worked: bool) {
        self.0.distrusted.store(!worked, Ordering::Relaxed);
    }

    async fn system(name: &str) -> Option<Vec<SocketAddr>> {
        let lookup = tokio::net::lookup_host((name, 0));
        let found = tokio::time::timeout(SYSTEM_TIMEOUT, lookup).await;
        let found: Vec<SocketAddr> = found.ok()?.ok()?.collect();
        (!found.is_empty()).then_some(found)
    }

    /// The first public server that answers decides.
    async fn public(&self, name: &str) -> Option<Vec<SocketAddr>> {
        for (url, client) in &self.0.public {
            let ask = async |kind: &str| -> Vec<SocketAddr> {
                let url = format!("{url}?name={name}&type={kind}");
                let request = client.get(url).header("accept", "application/dns-json");
                match request.send().await {
                    Ok(answer) => match answer.bytes().await {
                        Ok(text) => parse(&text),
                        Err(_) => Vec::new(),
                    },
                    Err(error) => {
                        tracing::debug!(%error, "public name server");
                        Vec::new()
                    }
                }
            };
            let (v4, v6) = tokio::join!(ask("A"), ask("AAAA"));
            let found = [v4, v6].concat();
            if !found.is_empty() {
                return Some(found);
            }
        }
        None
    }

    async fn find(&self, name: &str) -> Result<Vec<SocketAddr>, std::io::Error> {
        let found = if self.0.distrusted.load(Ordering::Relaxed) {
            match self.public(name).await {
                Some(found) => Some(found),
                None => Self::system(name).await,
            }
        } else {
            match Self::system(name).await {
                Some(found) => Some(found),
                None => self.public(name).await,
            }
        };
        found.ok_or_else(|| std::io::Error::other(format!("no address for {name}")))
    }
}

fn parse(text: &[u8]) -> Vec<SocketAddr> {
    let answer: Value = serde_json::from_slice(text).unwrap_or_default();
    let records = answer.get("Answer").and_then(Value::as_array);
    records
        .into_iter()
        .flatten()
        .filter_map(|record| record.get("data")?.as_str()?.parse().ok())
        .map(|ip| SocketAddr::new(ip, 0))
        .collect()
}

impl Resolve for Names {
    fn resolve(&self, name: Name) -> Resolving {
        let names = self.clone();
        Box::pin(async move {
            let found = names.find(name.as_str()).await?;
            Ok(Box::new(found.into_iter()) as Addrs)
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn answers_of_public_name_servers_are_understood() {
        let text = br#"{"Status":0,"Answer":[
            {"name":"a.example.","type":5,"data":"b.example."},
            {"name":"b.example.","type":1,"data":"192.0.2.7"},
            {"name":"b.example.","type":28,"data":"2001:db8::7"}]}"#;
        let found: Vec<String> = parse(text).iter().map(|at| at.ip().to_string()).collect();
        assert_eq!(found, ["192.0.2.7", "2001:db8::7"]);
        assert!(parse(br#"{"Status":3}"#).is_empty());
        assert!(parse(b"<html>").is_empty());
    }
}
