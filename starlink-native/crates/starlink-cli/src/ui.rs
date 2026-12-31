use std::io::{IsTerminal, Write};

use starlink_core::TelemetryEvent;

/// `1536` → `1.5 KB`.
pub fn bytes(value: u64) -> String {
    const UNITS: [&str; 5] = ["B", "KB", "MB", "GB", "TB"];
    let mut scaled = value as f64;
    let mut unit = 0;
    while scaled >= 1000.0 && unit + 1 < UNITS.len() {
        scaled /= 1000.0;
        unit += 1;
    }
    if unit == 0 {
        format!("{value} B")
    } else {
        format!("{scaled:.1} {}", UNITS[unit])
    }
}

/// Renders `1.23 Gbps (154 MB/s)`, or Mbps for slow links.
pub fn speed(bytes_per_sec: u64) -> String {
    let bits = bytes_per_sec as f64 * 8.0;
    let megabytes = bytes_per_sec as f64 / 1e6;
    if bits >= 1e9 {
        format!("{:.2} Gbps ({megabytes:.0} MB/s)", bits / 1e9)
    } else {
        format!("{:.0} Mbps ({megabytes:.1} MB/s)", bits / 1e6)
    }
}

fn eta(ms: Option<u64>) -> String {
    match ms {
        None => "--".to_owned(),
        Some(ms) => {
            let secs = ms.div_ceil(1000);
            if secs >= 3600 {
                format!("{}h {:02}m", secs / 3600, secs % 3600 / 60)
            } else {
                format!("{}:{:02}", secs / 60, secs % 60)
            }
        }
    }
}

/// One status line for a running transfer.
pub fn progress(event: &TelemetryEvent) -> String {
    let percent = if event.total_bytes == 0 {
        100.0
    } else {
        event.verified_bytes as f64 * 100.0 / event.total_bytes as f64
    };
    let route = event
        .transport
        .map_or_else(|| "connecting".to_owned(), |kind| kind.to_string());
    let rtt = event
        .rtt_ms
        .map_or_else(String::new, |rtt| format!(" · {rtt:.1} ms"));
    format!(
        "{percent:5.1}% · {} of {} · {} · ETA {} · {route}{rtt} · {} lanes",
        bytes(event.verified_bytes),
        bytes(event.total_bytes),
        speed(event.bytes_per_sec),
        eta(event.eta_ms),
        event.lanes,
    )
}

/// Overwrites one terminal line; silent when stderr is not a terminal.
pub fn status_line(text: &str) {
    let mut err = std::io::stderr();
    if err.is_terminal() {
        let _ = write!(err, "\r\x1b[2K{text}");
        let _ = err.flush();
    }
}

/// Asks a yes/no question on the terminal. Anything but yes is a no.
pub async fn confirm(question: String) -> bool {
    let answer = tokio::task::spawn_blocking(move || {
        eprint!("\n{question} [y/N] ");
        let _ = std::io::stderr().flush();
        let mut line = String::new();
        std::io::stdin().read_line(&mut line).map(|_| line)
    });
    matches!(answer.await, Ok(Ok(line)) if matches!(line.trim(), "y" | "Y" | "yes" | "Yes"))
}

/// Removes control characters, so a peer cannot write escape sequences to the
/// terminal through names.
pub fn printable(text: &str) -> String {
    text.chars()
        .map(|c| if c.is_control() { '\u{fffd}' } else { c })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn units() {
        assert_eq!(bytes(999), "999 B");
        assert_eq!(bytes(1_500_000), "1.5 MB");
        assert_eq!(speed(154_000_000), "1.23 Gbps (154 MB/s)");
        assert_eq!(speed(1_000_000), "8 Mbps (1.0 MB/s)");
        assert_eq!(eta(Some(61_000)), "1:01");
        assert_eq!(printable("a\x1b[2J"), "a\u{fffd}[2J");
    }
}
