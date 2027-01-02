use std::io::{IsTerminal, Write};

use starlink_core::{AdapterKind, DoctorReport, NatMapping, TelemetryEvent};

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
    let rtt = event
        .rtt_ms
        .map_or_else(String::new, |rtt| format!(" · {rtt:.1} ms"));
    let hint = match event.bottleneck_hint.as_str() {
        "" => String::new(),
        hint => format!(" · {hint}"),
    };
    format!(
        "{percent:5.1}% · {} of {} · {} · ETA {} · {}{rtt}{hint}",
        bytes(event.verified_bytes),
        bytes(event.total_bytes),
        speed(event.bytes_per_sec),
        eta(event.eta_ms),
        event.active_path,
    )
}

/// The full report of `starlink doctor`.
pub fn doctor(report: &DoctorReport) -> String {
    let unknown = || "unknown".to_owned();
    let mut lines = vec![
        format!(
            "Starlink {} on {}",
            report.version,
            printable(&report.device_name)
        ),
        format!("Device id     {}", report.device_id),
        String::new(),
        "Network adapters".to_owned(),
    ];
    for adapter in &report.adapters {
        let verdict = match adapter.kind {
            AdapterKind::Physical => "used",
            AdapterKind::Loopback => "skipped, this device only",
            AdapterKind::LinkLocal => "skipped, no network",
            AdapterKind::Virtual => "skipped, virtual",
            AdapterKind::Vpn => "skipped for nearby devices, VPN",
            AdapterKind::Cellular => "skipped for nearby devices, mobile data",
        };
        lines.push(format!(
            "  {} {} · {} · {verdict}",
            if adapter.usable { "+" } else { "-" },
            printable(&adapter.name),
            adapter.address
        ));
    }
    let port = report
        .lan_port
        .map_or_else(|| "off".to_owned(), |port| port.to_string());
    lines.push(format!(
        "  LAN port {port}, {} nearby device(s)",
        report.nearby_devices
    ));

    lines.extend([String::new(), "Internet".to_owned()]);
    let relay = match (&report.relay_url, report.relay_connected) {
        (Some(url), true) => format!(
            "connected, {} ({url})",
            report.relay_region.as_deref().unwrap_or("unknown region")
        ),
        (Some(url), false) => format!("not reachable ({url})"),
        (None, _) if report.internet_enabled => "not connected".to_owned(),
        (None, _) => "off".to_owned(),
    };
    let nat = match report.nat {
        NatMapping::Unknown => "unknown",
        NatMapping::Open => "open, no NAT",
        NatMapping::Consistent => "consistent mapping, direct connections likely",
        NatMapping::PerPeer => "symmetric, a relay may be needed",
        NatMapping::UdpBlocked => "UDP blocked, relay only",
    };
    let rtt = report
        .relay_rtt_ms
        .map_or_else(unknown, |rtt| format!("{rtt:.1} ms"));
    lines.push(format!("  Relay       {relay}"));
    lines.push(format!("  Relay RTT   {rtt}"));
    lines.push(format!("  NAT         {nat}"));
    lines.push(format!(
        "  Public IPv4 {}",
        report.public_ipv4.clone().unwrap_or_else(unknown)
    ));
    lines.push(format!(
        "  Public IPv6 {}",
        report.public_ipv6.clone().unwrap_or_else(unknown)
    ));

    let sparse = match report.sparse_files {
        Some(true) => "supported",
        Some(false) => "not supported",
        None => "could not be tested",
    };
    lines.extend([String::new(), "Storage".to_owned()]);
    lines.push(format!("  Folder       {}", report.download_dir));
    lines.push(format!(
        "  Free space   {}",
        report.free_bytes.map_or_else(unknown, bytes)
    ));
    lines.push(format!("  Sparse files {sparse}"));
    lines.push(String::new());
    if report.problems.is_empty() {
        lines.push("No problems found.".to_owned());
    } else {
        lines.push("Problems".to_owned());
        lines.extend(
            report
                .problems
                .iter()
                .map(|problem| format!("  ! {problem}")),
        );
    }
    lines.join("\n") + "\n"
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
