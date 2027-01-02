//! Sends a second QUIC connection through a certain network, such as mobile
//! data while Wi-Fi is the default. Linux and Android can do that for a single
//! socket, and Windows follows the address a socket is bound to.

use std::net::{IpAddr, SocketAddr};

/// A network that the system would not choose by itself.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ExtraNetwork {
    /// `Network.getNetworkHandle()` on Android.
    Android(u64),
    /// An address of this device. Windows sends what comes from an address
    /// through the adapter that has it.
    Address(IpAddr),
    /// Name of an adapter on Linux, for tests. Needs root.
    Adapter(String),
}

/// Ties the sockets of this process that are bound to `bound` to `network`.
/// Returns how many there were.
#[cfg(any(target_os = "linux", target_os = "android"))]
pub(crate) fn tie(network: &ExtraNetwork, bound: &[SocketAddr]) -> std::io::Result<usize> {
    if let ExtraNetwork::Address(address) = network {
        return Ok(on_address(*address, bound));
    }
    let ports: Vec<u16> = bound.iter().map(SocketAddr::port).collect();
    let mut tied = 0;
    for entry in std::fs::read_dir("/proc/self/fd")? {
        let name = entry?.file_name();
        let Some(number) = name.to_str().and_then(|name| name.parse::<i32>().ok()) else {
            continue;
        };
        if os::is_udp_on(number, &ports) {
            os::tie_one(number, network)?;
            tied += 1;
        }
    }
    Ok(tied)
}

#[cfg(not(any(target_os = "linux", target_os = "android")))]
pub(crate) fn tie(network: &ExtraNetwork, bound: &[SocketAddr]) -> std::io::Result<usize> {
    match network {
        ExtraNetwork::Address(address) => Ok(on_address(*address, bound)),
        _ => Err(std::io::ErrorKind::Unsupported.into()),
    }
}

/// These sockets were bound to the address from the start.
fn on_address(address: IpAddr, bound: &[SocketAddr]) -> usize {
    bound.iter().filter(|socket| socket.ip() == address).count()
}

#[cfg(any(target_os = "linux", target_os = "android"))]
#[allow(unsafe_code)]
mod os {
    use std::{io, os::fd::BorrowedFd};

    use socket2::{SockRef, Type};

    use super::ExtraNetwork;

    /// The endpoint that owns these sockets lives while they are used here, and
    /// every call copes with a number that is no socket (any more).
    fn socket(number: &BorrowedFd<'_>, ports: &[u16]) -> Option<()> {
        let socket = SockRef::from(number);
        let port = socket.local_addr().ok()?.as_socket()?.port();
        (socket.r#type().ok()? == Type::DGRAM && ports.contains(&port)).then_some(())
    }

    pub fn is_udp_on(number: i32, ports: &[u16]) -> bool {
        // SAFETY: only used for two queries that fail on a closed descriptor.
        let borrowed = unsafe { BorrowedFd::borrow_raw(number) };
        socket(&borrowed, ports).is_some()
    }

    pub fn tie_one(number: i32, network: &ExtraNetwork) -> io::Result<()> {
        match network {
            ExtraNetwork::Adapter(name) => {
                // SAFETY: as above; this only sets an option.
                let borrowed = unsafe { BorrowedFd::borrow_raw(number) };
                SockRef::from(&borrowed).bind_device(Some(name.as_bytes()))
            }
            #[cfg(target_os = "android")]
            ExtraNetwork::Android(handle) => {
                #[link(name = "android")]
                unsafe extern "C" {
                    fn android_setsocknetwork(network: u64, fd: i32) -> i32;
                }
                // SAFETY: a plain system call wrapper that reports bad values.
                match unsafe { android_setsocknetwork(*handle, number) } {
                    0 => Ok(()),
                    _ => Err(io::Error::last_os_error()),
                }
            }
            ExtraNetwork::Address(_) => Ok(()),
            #[cfg(not(target_os = "android"))]
            ExtraNetwork::Android(_) => Err(io::ErrorKind::Unsupported.into()),
        }
    }
}
