//! A way through a USB cable that needs no tethering: when the Android debug
//! bridge already runs on this computer, it forwards a port to the phone.
//!
//! Nothing is installed or started, and the connection proves the identity of
//! the phone like any other.

use std::{
    io::{self, Read, Write},
    net::{Ipv4Addr, SocketAddr, TcpStream},
    time::Duration,
};

const DEFAULT_PORT: u16 = 5037;
const TIMEOUT: Duration = Duration::from_millis(500);
/// Longest answer of interest.
const MAX_ANSWER: usize = 4096;

/// Where the bridge listens, if it runs.
pub fn server() -> SocketAddr {
    let port = std::env::var("ANDROID_ADB_SERVER_PORT")
        .ok()
        .and_then(|port| port.parse().ok());
    (Ipv4Addr::LOCALHOST, port.unwrap_or(DEFAULT_PORT)).into()
}

fn invalid(text: impl Into<String>) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, text.into())
}

fn read_text(stream: &mut TcpStream) -> io::Result<String> {
    let mut length = [0; 4];
    stream.read_exact(&mut length)?;
    let length = str::from_utf8(&length)
        .ok()
        .and_then(|hex| usize::from_str_radix(hex, 16).ok())
        .filter(|length| *length <= MAX_ANSWER)
        .ok_or_else(|| invalid("unexpected answer"))?;
    let mut text = vec![0; length];
    stream.read_exact(&mut text)?;
    String::from_utf8(text).map_err(|_| invalid("unexpected answer"))
}

fn read_status(stream: &mut TcpStream) -> io::Result<()> {
    let mut status = [0; 4];
    stream.read_exact(&mut status)?;
    if &status == b"OKAY" {
        return Ok(());
    }
    Err(invalid(read_text(stream)?))
}

fn request(server: SocketAddr, text: &str) -> io::Result<TcpStream> {
    let mut stream = TcpStream::connect_timeout(&server, TIMEOUT)?;
    stream.set_read_timeout(Some(TIMEOUT))?;
    stream.set_write_timeout(Some(TIMEOUT))?;
    stream.write_all(format!("{:04x}{text}", text.len()).as_bytes())?;
    read_status(&mut stream)?;
    Ok(stream)
}

/// Serial numbers of phones on a cable. Blocking, for a moment.
fn phones(server: SocketAddr) -> io::Result<Vec<String>> {
    let list = read_text(&mut request(server, "host:devices")?)?;
    Ok(list
        .lines()
        .filter_map(|line| line.split_once('\t'))
        // Phones over Wi-Fi are listed by address, and are no faster that way.
        .filter(|(serial, state)| *state == "device" && !serial.contains([':', '.']))
        .map(|(serial, _)| serial.to_owned())
        .collect())
}

/// A port of this computer that leads to one of a phone, until dropped.
#[derive(Debug)]
pub struct Forward {
    server: SocketAddr,
    serial: String,
    pub local: SocketAddr,
}

impl Forward {
    fn open(server: SocketAddr, serial: String, port: u16) -> io::Result<Self> {
        let text = format!("host-serial:{serial}:forward:tcp:0;tcp:{port}");
        let mut stream = request(server, &text)?;
        // The first answer is about the phone, the second about the port.
        read_status(&mut stream)?;
        let local = read_text(&mut stream)?;
        let local = local.parse().map_err(|_| invalid(local))?;
        Ok(Self {
            server,
            serial,
            local: (Ipv4Addr::LOCALHOST, local).into(),
        })
    }
}

impl Drop for Forward {
    fn drop(&mut self) {
        // Open connections stay as they are.
        let port = self.local.port();
        let text = format!("host-serial:{}:killforward:tcp:{port}", self.serial);
        let server = self.server;
        std::thread::spawn(move || request(server, &text).map(drop));
    }
}

/// Forwards to `port` of every phone on a cable. Blocking, for a moment.
pub fn forwards(server: SocketAddr, port: u16) -> io::Result<Vec<Forward>> {
    Ok(phones(server)?
        .into_iter()
        .filter_map(|serial| {
            Forward::open(server, serial, port)
                .inspect_err(|error| tracing::debug!(%error, "no way through the cable"))
                .ok()
        })
        .collect())
}

#[cfg(test)]
mod tests {
    use std::{net::TcpListener, sync::mpsc};

    use super::*;

    /// Answers like the bridge with one phone on a cable.
    fn bridge() -> io::Result<(SocketAddr, mpsc::Receiver<String>)> {
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0))?;
        let (addr, (tx, rx)) = (listener.local_addr()?, mpsc::channel());
        std::thread::spawn(move || {
            for stream in listener.incoming() {
                let Ok(mut stream) = stream else { return };
                let Ok(asked) = read_text(&mut stream) else {
                    return;
                };
                let answer = if asked == "host:devices" {
                    let list = "R5CT\tdevice\n192.168.1.5:5555\tdevice\nX1\tunauthorized\n";
                    format!("OKAY{:04x}{list}", list.len())
                } else if asked.contains(":forward:") {
                    "OKAYOKAY000540123".to_owned()
                } else {
                    "OKAYOKAY".to_owned()
                };
                let _ = stream.write_all(answer.as_bytes());
                let _ = tx.send(asked);
            }
        });
        Ok((addr, rx))
    }

    #[test]
    fn a_phone_on_a_cable_is_reached_and_left_as_it_was() -> io::Result<()> {
        let (server, asked) = bridge()?;
        let found = forwards(server, 47_000)?;
        assert_eq!(found.len(), 1);
        assert_eq!(found[0].local, (Ipv4Addr::LOCALHOST, 40_123).into());
        drop(found);
        let next = || {
            asked
                .recv_timeout(Duration::from_secs(5))
                .unwrap_or_default()
        };
        assert_eq!(next(), "host:devices");
        assert_eq!(next(), "host-serial:R5CT:forward:tcp:0;tcp:47000");
        assert_eq!(next(), "host-serial:R5CT:killforward:tcp:40123");
        Ok(())
    }

    #[test]
    fn no_bridge_is_no_problem() {
        assert!(forwards((Ipv4Addr::LOCALHOST, 1).into(), 1).is_err());
    }
}
