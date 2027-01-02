//! Which of this device's addresses another device on the same network can reach.

use std::net::{IpAddr, Ipv4Addr, SocketAddr, UdpSocket};

/// What an address of this device is good for.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AdapterKind {
    /// Wi-Fi, Ethernet, hotspot: reachable by devices nearby.
    Physical,
    Loopback,
    /// Self-assigned address of an adapter without a network.
    LinkLocal,
    /// WSL, Hyper-V, Docker, VirtualBox and similar host-only networks.
    Virtual,
    /// Tunnels. Peers behind them are reached over QUIC instead.
    Vpn,
    Cellular,
}

/// One address of one network adapter.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NetworkAdapter {
    pub name: String,
    pub address: IpAddr,
    /// Leading bits of `address` that all devices on this network share.
    pub prefix_len: u8,
    pub kind: AdapterKind,
}

impl NetworkAdapter {
    pub fn is_usable(&self) -> bool {
        self.kind == AdapterKind::Physical
    }

    /// Whether `ip` is on the network of this adapter, without a router between.
    pub fn is_neighbor(&self, ip: IpAddr) -> bool {
        let differ = |a: u128, b: u128, width: u32| (a ^ b).leading_zeros() + width - 128;
        let shared = match (self.address, ip) {
            (IpAddr::V4(a), IpAddr::V4(b)) => differ(a.to_bits().into(), b.to_bits().into(), 32),
            (IpAddr::V6(a), IpAddr::V6(b)) => differ(a.to_bits(), b.to_bits(), 128),
            _ => return false,
        };
        self.prefix_len > 0 && shared >= u32::from(self.prefix_len)
    }
}

/// Host-only and container networks, by the start of the lowercase name.
const VIRTUAL_PREFIXES: [&str; 21] = [
    "vethernet",
    "docker",
    "br-",
    "veth",
    "virbr",
    "vboxnet",
    "virtualbox",
    "vmnet",
    "vmware",
    "lxc",
    "lxdbr",
    "cni",
    "flannel",
    "cali",
    "podman",
    "incusbr",
    "bridge1",
    "dummy",
    "hyper-v",
    "awdl",
    "llw",
];
/// The same, anywhere in the name.
const VIRTUAL_PARTS: [&str; 4] = ["wsl", "virtualbox", "vmware", "docker"];
const VPN_PREFIXES: [&str; 11] = [
    "tun",
    "tap",
    "utun",
    "wg",
    "ppp",
    "ipsec",
    "tailscale",
    "zt",
    "wireguard",
    "nordlynx",
    "openvpn",
];
const CELLULAR_PREFIXES: [&str; 5] = ["rmnet", "ccmni", "pdp_ip", "wwan", "v4-rmnet"];
/// VirtualBox gives its host-only adapter a plain name such as "Ethernet 3".
const VIRTUALBOX_HOST_MAC: [u8; 3] = [0x0a, 0x00, 0x27];

fn classify(
    name: &str,
    address: IpAddr,
    mac: Option<[u8; 6]>,
    point_to_point: bool,
    holds_default_route: bool,
) -> AdapterKind {
    if address.is_loopback() {
        return AdapterKind::Loopback;
    }
    let link_local = match address {
        IpAddr::V4(v4) => v4.is_link_local(),
        IpAddr::V6(v6) => v6.is_unicast_link_local(),
    };
    if link_local {
        return AdapterKind::LinkLocal;
    }
    let name = name.to_ascii_lowercase();
    let starts = |prefixes: &[&str]| prefixes.iter().any(|prefix| name.starts_with(prefix));
    if starts(&CELLULAR_PREFIXES) {
        return AdapterKind::Cellular;
    }
    if point_to_point || starts(&VPN_PREFIXES) {
        return AdapterKind::Vpn;
    }
    let looks_virtual = starts(&VIRTUAL_PREFIXES)
        || VIRTUAL_PARTS.iter().any(|part| name.contains(part))
        || mac.is_some_and(|mac| mac[..3] == VIRTUALBOX_HOST_MAC);
    // With an external Hyper-V switch the real network moves to a "vEthernet"
    // adapter. That one carries the default route; host-only networks never do.
    if looks_virtual && !holds_default_route {
        return AdapterKind::Virtual;
    }
    AdapterKind::Physical
}

/// Source address the system would use towards the internet. Sends nothing.
fn default_route_address(probe: IpAddr) -> Option<IpAddr> {
    let any: SocketAddr = match probe {
        IpAddr::V4(_) => ([0u8; 4], 0).into(),
        IpAddr::V6(_) => ([0u16; 8], 0).into(),
    };
    let socket = UdpSocket::bind(any).ok()?;
    socket.connect((probe, 9)).ok()?;
    socket.local_addr().ok().map(|addr| addr.ip())
}

/// The address of an adapter that leads into the internet, but is not the one
/// that the system uses by itself.
pub fn second_internet() -> Option<IpAddr> {
    let default_route = default_route_address(IpAddr::V4(Ipv4Addr::new(203, 0, 113, 1)))?;
    let gateways: Vec<(IpAddr, bool)> = netdev::get_interfaces()
        .iter()
        .filter(|interface| interface.is_oper_up())
        .flat_map(|interface| {
            let leads_out = interface
                .gateway
                .as_ref()
                .is_some_and(|gateway| !gateway.ipv4.is_empty());
            let addrs = interface.ipv4_addrs().into_iter();
            addrs.map(move |address| (IpAddr::V4(address), leads_out))
        })
        .collect();
    pick_second(default_route, &adapters(), &gateways)
}

fn pick_second(
    default_route: IpAddr,
    adapters: &[NetworkAdapter],
    gateways: &[(IpAddr, bool)],
) -> Option<IpAddr> {
    let default = adapters.iter().find(|own| own.address == default_route)?;
    adapters
        .iter()
        .filter(|own| own.is_usable() && own.name != default.name)
        // Two adapters on one router share its way into the internet.
        .filter(|own| !default.is_neighbor(own.address))
        .map(|own| own.address)
        .find(|address| gateways.contains(&(*address, true)))
}

/// Every address of this device with its classification.
pub fn adapters() -> Vec<NetworkAdapter> {
    let interfaces = match if_addrs::get_if_addrs() {
        Ok(interfaces) => interfaces,
        Err(error) => {
            tracing::warn!(%error, "cannot list network adapters");
            return Vec::new();
        }
    };
    // Documentation address: routable by the table, never contacted.
    let default_route = default_route_address(IpAddr::V4(Ipv4Addr::new(203, 0, 113, 1)));
    let mut adapters: Vec<NetworkAdapter> = interfaces
        .into_iter()
        .map(|interface| {
            let address = interface.ip();
            let prefix_len = match &interface.addr {
                if_addrs::IfAddr::V4(v4) => v4.prefixlen,
                if_addrs::IfAddr::V6(v6) => v6.prefixlen,
            };
            let mac = interface.mac_addr.map(|mac| mac.octets());
            NetworkAdapter {
                kind: classify(
                    &interface.name,
                    address,
                    mac,
                    interface.is_p2p,
                    default_route == Some(address),
                ),
                name: interface.name,
                address,
                prefix_len,
            }
        })
        .collect();
    adapters.sort_by(|a, b| (&a.name, a.address).cmp(&(&b.name, b.address)));
    adapters.dedup();
    adapters
}

/// Addresses that can only belong to a local network.
pub fn is_private_address(ip: &IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => v4.is_private() || v4.is_link_local() || v4.is_loopback(),
        IpAddr::V6(v6) => v6.is_unique_local() || v6.is_loopback(),
    }
}

/// Addresses worth putting into a ticket: private ones, and IPv6 ones that
/// devices on the same network reach without a router. Loopback only on
/// request, for peers on this same machine.
pub fn lan_ips(include_loopback: bool) -> Vec<IpAddr> {
    adapters()
        .into_iter()
        .filter(|adapter| {
            adapter.is_usable() || (include_loopback && adapter.kind == AdapterKind::Loopback)
        })
        .map(|adapter| adapter.address)
        .filter(|ip| ip.is_ipv6() || is_private_address(ip))
        .collect()
}

/// Largest packet, in bytes, that an adapter worth using can send.
pub fn largest_mtu(include_loopback: bool) -> Option<u32> {
    let usable = adapters().into_iter().filter(|adapter| {
        adapter.is_usable() || (include_loopback && adapter.kind == AdapterKind::Loopback)
    });
    let addresses: Vec<IpAddr> = usable.map(|adapter| adapter.address).collect();
    netdev::get_interfaces()
        .into_iter()
        .filter(|interface| interface.ip_addrs().iter().any(|ip| addresses.contains(ip)))
        .filter_map(|interface| interface.mtu)
        .max()
}

/// Whether any network that this device is on also contains `ip`.
pub fn is_neighbor(adapters: &[NetworkAdapter], ip: IpAddr) -> bool {
    adapters
        .iter()
        .any(|adapter| adapter.is_usable() && adapter.is_neighbor(ip))
}

/// How a network carries its data, from the slowest kind to the fastest.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub enum Medium {
    Bluetooth,
    /// Wi-Fi through a router, or the hotspot of one of the two devices.
    Wireless,
    /// Ethernet, and the network that a phone offers over USB.
    Cable,
}

/// The name decides, and on Windows, where people choose the names and every
/// language has its own, the type of the adapter.
fn medium(adapter: &NetworkAdapter, wireless_type: bool) -> Medium {
    const WIRELESS: [&str; 7] = ["wl", "wi-fi", "wifi", "ap", "swlan", "softap", "p2p"];
    let name = adapter.name.to_ascii_lowercase();
    if name.starts_with("bt-") || name.starts_with("bnep") || name.contains("bluetooth") {
        Medium::Bluetooth
    } else if wireless_type
        || WIRELESS.iter().any(|prefix| name.starts_with(prefix))
        // The virtual Wi-Fi adapters of Windows, such as its hotspot.
        || name.starts_with("local area connection*")
    {
        Medium::Wireless
    } else {
        Medium::Cable
    }
}

/// Addresses of this device's Wi-Fi adapters, where the system knows better
/// than the name.
fn wireless_addresses() -> Vec<IpAddr> {
    if !cfg!(windows) {
        return Vec::new();
    }
    netdev::get_interfaces()
        .into_iter()
        .filter(|interface| {
            interface.if_type == netdev::interface::types::InterfaceType::Wireless80211
        })
        .flat_map(|interface| interface.ip_addrs())
        .collect()
}

/// Sorts out which of several addresses of one device is reached over the
/// fastest medium. `None` for those that are not on a network of this device.
pub fn media(adapters: &[NetworkAdapter], ips: &[IpAddr]) -> Vec<Option<Medium>> {
    let wireless = wireless_addresses();
    ips.iter()
        .map(|ip| {
            adapters
                .iter()
                .filter(|adapter| adapter.is_usable() && adapter.is_neighbor(*ip))
                .map(|adapter| medium(adapter, wireless.contains(&adapter.address)))
                .max()
        })
        .collect()
}

/// The adapter that has the address `ip`.
pub fn adapter_name(ip: IpAddr) -> Option<String> {
    let mut adapters = adapters().into_iter();
    adapters.find(|own| own.address == ip).map(|own| own.name)
}

/// The network that leads to `ip`, in words people know.
pub fn describe(ip: IpAddr) -> &'static str {
    let ip = ip.to_canonical();
    if ip.is_loopback() {
        return "This device";
    }
    let adapters = adapters();
    let found = adapters
        .iter()
        .find(|adapter| adapter.is_usable() && adapter.is_neighbor(ip));
    found.map_or("Network", name_of)
}

/// The networks this device is on right now, such as `Wi-Fi` and `USB`.
pub fn links() -> Vec<&'static str> {
    let mut links = Vec::new();
    for adapter in adapters().iter().filter(|adapter| adapter.is_usable()) {
        let name = name_of(adapter);
        if !links.contains(&name) {
            links.push(name);
        }
    }
    links
}

/// Whether `ip` is the router of a network this device is on. When that is the
/// other device itself, nothing stands between the two.
pub fn is_gateway(ip: IpAddr) -> bool {
    let IpAddr::V4(ip) = ip.to_canonical() else {
        return false;
    };
    netdev::get_interfaces().iter().any(|interface| {
        let gateway = interface.gateway.as_ref();
        gateway.is_some_and(|gateway| gateway.ipv4.contains(&ip))
    })
}

fn name_of(adapter: &NetworkAdapter) -> &'static str {
    match medium(adapter, wireless_addresses().contains(&adapter.address)) {
        Medium::Bluetooth => "Bluetooth",
        Medium::Wireless => "Wi-Fi",
        Medium::Cable if is_usb(adapter) => "USB",
        Medium::Cable => "Ethernet",
    }
}

/// Whether an adapter is the network of a phone on a USB cable.
fn is_usb(adapter: &NetworkAdapter) -> bool {
    let usb = |text: &str| {
        let text = text.to_ascii_lowercase();
        ["rndis", "usb", "ncm"]
            .iter()
            .any(|part| text.contains(part))
    };
    // Windows only tells in the description: "Remote NDIS based Internet
    // Sharing Device" or "UsbNcm Host Device".
    usb(&adapter.name)
        || (cfg!(windows)
            && netdev::get_interfaces().iter().any(|interface| {
                interface.ip_addrs().contains(&adapter.address)
                    && interface
                        .description
                        .as_deref()
                        .is_some_and(|text| usb(text) || text.contains("Remote NDIS"))
            }))
}

/// Whether `ip` belongs to an adapter of this device that nobody else can reach.
pub fn is_unreachable_own_address(adapters: &[NetworkAdapter], ip: IpAddr) -> bool {
    adapters.iter().any(|adapter| {
        adapter.address == ip
            && !matches!(
                adapter.kind,
                AdapterKind::Physical | AdapterKind::Vpn | AdapterKind::Cellular
            )
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_second_way_into_the_internet_is_found() {
        let adapter = |name: &str, last: [u8; 4], kind| NetworkAdapter {
            name: name.into(),
            address: last.into(),
            prefix_len: 24,
            kind,
        };
        let wifi = adapter("Wi-Fi", [192, 168, 1, 20], AdapterKind::Physical);
        let same = adapter("Ethernet", [192, 168, 1, 21], AdapterKind::Physical);
        let phone = adapter("Ethernet 4", [192, 168, 42, 9], AdapterKind::Physical);
        let docker = adapter("vEthernet", [172, 20, 0, 1], AdapterKind::Virtual);
        let all = [wifi.clone(), same.clone(), phone.clone(), docker.clone()];
        let out = |own: &NetworkAdapter| (own.address, true);
        let gateways = [out(&wifi), out(&same), out(&phone), out(&docker)];
        let second = pick_second(wifi.address, &all, &gateways);
        assert_eq!(second, Some(phone.address));
        // Without a gateway it is only a cable to another device.
        let gateways = [out(&wifi), (phone.address, false)];
        assert_eq!(pick_second(wifi.address, &all, &gateways), None);
        assert_ne!(second_internet(), Some(Ipv4Addr::LOCALHOST.into()));
    }

    fn kind(name: &str, ip: &str) -> AdapterKind {
        let ip = ip.parse().unwrap_or(IpAddr::V4(Ipv4Addr::UNSPECIFIED));
        classify(name, ip, None, false, false)
    }

    #[test]
    fn neighbors_share_the_network_prefix() {
        let near = |own: &str, prefix_len, other: &str| {
            let parse = |text: &str| text.parse().unwrap_or(IpAddr::V4(Ipv4Addr::UNSPECIFIED));
            let adapter = NetworkAdapter {
                name: "Wi-Fi".into(),
                address: parse(own),
                prefix_len,
                kind: AdapterKind::Physical,
            };
            is_neighbor(&[adapter], parse(other))
        };
        assert!(near("192.168.1.20", 24, "192.168.1.7"));
        assert!(!near("192.168.1.20", 24, "192.168.2.7"));
        assert!(near("10.0.4.1", 22, "10.0.7.9"));
        assert!(near("2401:4900:1::5", 64, "2401:4900:1::abcd"));
        assert!(!near("2401:4900:1::5", 64, "2401:4900:2::5"));
        assert!(!near("192.168.1.20", 24, "2401:4900:1::5"));
        assert!(!near("192.168.1.20", 0, "8.8.8.8"));
    }

    #[test]
    fn real_networks_are_kept() {
        for name in [
            "Wi-Fi",
            "Ethernet",
            "Ethernet 2",
            "Local Area Connection* 10",
            "eth0",
            "enp5s0",
            "wlan0",
            "wlp2s0",
            "en0",
            "bridge0",
            "ap0",
            "swlan0",
            // Android's USB tethering, as the phone and Linux call it.
            "rndis0",
            "ncm0",
            "usb0",
            "enx0a1b2c3d4e5f",
        ] {
            assert_eq!(kind(name, "192.168.1.20"), AdapterKind::Physical, "{name}");
        }
    }

    #[test]
    fn a_cable_comes_before_wifi() {
        let adapter = |name: &str, last: u8, net: u8| NetworkAdapter {
            name: name.into(),
            address: IpAddr::V4(Ipv4Addr::new(192, 168, net, last)),
            prefix_len: 24,
            kind: AdapterKind::Physical,
        };
        let own = [
            adapter("bt-pan", 1, 44),
            adapter("wlan0", 20, 1),
            adapter("rndis0", 129, 42),
        ];
        let ips = [7, 42, 44, 99].map(|net| {
            let net = if net == 7 { 1 } else { net };
            IpAddr::V4(Ipv4Addr::new(192, 168, net, 7))
        });
        assert_eq!(
            media(&own, &ips),
            [
                Some(Medium::Wireless),
                Some(Medium::Cable),
                Some(Medium::Bluetooth),
                None
            ]
        );
        assert_eq!(medium(&adapter("WLAN 2", 1, 1), false), Medium::Wireless);
        assert_eq!(medium(&adapter("Ethernet 4", 1, 1), false), Medium::Cable);
        assert_eq!(medium(&adapter("Drahtlos", 1, 1), true), Medium::Wireless);
    }

    #[test]
    fn virtual_and_unreachable_adapters_are_filtered() {
        for name in [
            "vEthernet (WSL (Hyper-V firewall))",
            "vEthernet (Default Switch)",
            "docker0",
            "br-1f2e3d",
            "veth12ab",
            "VirtualBox Host-Only Network",
            "VMware Network Adapter VMnet8",
            "vboxnet0",
            "virbr0",
            "bridge100",
        ] {
            assert_eq!(kind(name, "172.20.0.1"), AdapterKind::Virtual, "{name}");
        }
        assert_eq!(kind("Ethernet", "169.254.7.7"), AdapterKind::LinkLocal);
        assert_eq!(kind("Wi-Fi", "fe80::1"), AdapterKind::LinkLocal);
        assert_eq!(kind("lo", "127.0.0.1"), AdapterKind::Loopback);
        assert_eq!(kind("tailscale0", "100.64.0.1"), AdapterKind::Vpn);
        assert_eq!(kind("rmnet_data0", "10.1.2.3"), AdapterKind::Cellular);
    }

    #[test]
    fn mac_and_default_route_decide_unclear_cases() {
        let ip = IpAddr::V4(Ipv4Addr::new(192, 168, 56, 1));
        let vbox = Some([0x0a, 0x00, 0x27, 0, 0, 5]);
        assert_eq!(
            classify("Ethernet 3", ip, vbox, false, false),
            AdapterKind::Virtual
        );
        assert_eq!(
            classify("vEthernet (External)", ip, None, false, true),
            AdapterKind::Physical
        );
    }

    #[test]
    fn tickets_never_contain_filtered_addresses() {
        let all = adapters();
        for ip in lan_ips(false) {
            assert!(all.iter().any(|a| a.address == ip && a.is_usable()), "{ip}");
        }
    }
}
