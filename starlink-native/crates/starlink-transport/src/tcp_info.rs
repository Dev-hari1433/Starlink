//! What the operating system knows about a TCP connection.

use std::time::Duration;

use tokio::net::TcpStream;

/// Counters of one socket, from its start.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct TcpHealth {
    pub rtt: Duration,
    pub sent_bytes: u64,
    /// Sent again because the network dropped the first copy.
    pub resent_bytes: u64,
}

/// `None` where the system does not say.
pub(crate) fn read(stream: &TcpStream) -> Option<TcpHealth> {
    system::read(stream)
}

#[cfg(any(target_os = "linux", target_os = "android"))]
#[allow(unsafe_code)]
mod system {
    use std::{mem, os::fd::AsRawFd, time::Duration};

    use super::TcpHealth;

    /// The start of the kernel's `struct tcp_info`, which only ever grows at
    /// its end.
    #[repr(C)]
    #[derive(Default)]
    struct TcpInfo {
        states: [u8; 8],
        rto: u32,
        ato: u32,
        snd_mss: u32,
        rcv_mss: u32,
        unacked_to_rcv_ssthresh: [u32; 11],
        rtt: u32,
        rttvar_to_rcv_space: [u32; 7],
        total_retrans: u32,
        pacing_rate: u64,
        max_pacing_rate: u64,
        bytes_acked: u64,
    }

    pub fn read(stream: &tokio::net::TcpStream) -> Option<TcpHealth> {
        let mut info = TcpInfo::default();
        let mut len = mem::size_of::<TcpInfo>() as libc::socklen_t;
        // SAFETY: the descriptor is open for the whole call, and the kernel
        // writes at most `len` bytes into `info`, which has that size and is
        // valid for every bit pattern.
        let result = unsafe {
            libc::getsockopt(
                stream.as_raw_fd(),
                libc::IPPROTO_TCP,
                libc::TCP_INFO,
                (&raw mut info).cast(),
                &mut len,
            )
        };
        (result == 0 && len as usize == mem::size_of::<TcpInfo>()).then(|| TcpHealth {
            rtt: Duration::from_micros(info.rtt.into()),
            sent_bytes: info.bytes_acked,
            resent_bytes: u64::from(info.total_retrans) * u64::from(info.snd_mss),
        })
    }
}

#[cfg(windows)]
#[allow(unsafe_code)]
mod system {
    use std::{mem, os::windows::io::AsRawSocket, ptr, time::Duration};

    use windows_sys::Win32::Networking::WinSock::{SIO_TCP_INFO, TCP_INFO_v0, WSAIoctl};

    use super::TcpHealth;

    pub fn read(stream: &tokio::net::TcpStream) -> Option<TcpHealth> {
        let version = 0u32;
        let mut info = TCP_INFO_v0::default();
        let mut returned = 0u32;
        // SAFETY: the socket is open for the whole call, all pointers refer to
        // live values of the sizes passed along, and without an OVERLAPPED the
        // call completes before it returns.
        let result = unsafe {
            WSAIoctl(
                stream.as_raw_socket() as _,
                SIO_TCP_INFO,
                (&raw const version).cast(),
                mem::size_of_val(&version) as u32,
                (&raw mut info).cast(),
                mem::size_of_val(&info) as u32,
                &mut returned,
                ptr::null_mut(),
                None,
            )
        };
        (result == 0).then(|| TcpHealth {
            rtt: Duration::from_micros(info.RttUs.into()),
            sent_bytes: info.BytesOut,
            resent_bytes: info.BytesRetrans.into(),
        })
    }
}

#[cfg(not(any(target_os = "linux", target_os = "android", windows)))]
mod system {
    pub fn read(_stream: &tokio::net::TcpStream) -> Option<super::TcpHealth> {
        None
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::{
        io::{AsyncReadExt, AsyncWriteExt},
        net::TcpListener,
    };

    #[tokio::test]
    async fn counters_follow_the_data() -> std::io::Result<()> {
        let listener = TcpListener::bind("127.0.0.1:0").await?;
        let (client, server) = tokio::join!(
            TcpStream::connect(listener.local_addr()?),
            listener.accept()
        );
        let (mut client, (mut server, _)) = (client?, server?);
        client.write_all(&[7; 50_000]).await?;
        server.read_exact(&mut vec![0; 50_000]).await?;
        server.write_all(b"ok").await?;
        client.read_exact(&mut [0; 2]).await?;
        let health = read(&client);
        if cfg!(any(target_os = "linux", windows)) {
            let health = health.ok_or(std::io::ErrorKind::Unsupported)?;
            assert!(health.sent_bytes >= 50_000, "{health:?}");
            assert!(health.rtt < Duration::from_secs(1), "{health:?}");
        }
        Ok(())
    }
}
