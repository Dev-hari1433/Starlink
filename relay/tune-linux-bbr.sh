#!/usr/bin/env bash
# Tunes a Linux VPS for long-distance, high-bandwidth streams: TCP BBR, the fq
# scheduler, and 16 MB socket buffers for TCP and UDP (QUIC).
#
#   sudo ./tune-linux-bbr.sh           apply now and on every boot
#   sudo ./tune-linux-bbr.sh --remove  undo
set -euo pipefail

CONF=/etc/sysctl.d/90-starlink-relay.conf

if [[ $EUID -ne 0 ]]; then
  echo "Run this as root: sudo $0" >&2
  exit 1
fi

if [[ "${1:-}" == "--remove" ]]; then
  rm -f "$CONF" /etc/modules-load.d/starlink-bbr.conf
  sysctl --system >/dev/null
  echo "Removed. Reboot to return every value to its default."
  exit 0
fi

if ! modprobe tcp_bbr 2>/dev/null &&
  ! grep -qw bbr /proc/sys/net/ipv4/tcp_available_congestion_control; then
  echo "This kernel has no BBR support (Linux 4.9 or newer is needed)." >&2
  exit 1
fi
echo tcp_bbr >/etc/modules-load.d/starlink-bbr.conf

cat >"$CONF" <<'CONF'
net.core.default_qdisc = fq
net.ipv4.tcp_congestion_control = bbr

# 16 MB per socket covers 1 Gbps at 125 ms.
net.core.rmem_max = 16777216
net.core.wmem_max = 16777216
net.ipv4.tcp_rmem = 4096 1048576 16777216
net.ipv4.tcp_wmem = 4096 1048576 16777216
net.ipv4.udp_rmem_min = 16384
net.ipv4.udp_wmem_min = 16384

# Keep the congestion window between bursts, and find the right packet size on odd paths.
net.ipv4.tcp_slow_start_after_idle = 0
net.ipv4.tcp_mtu_probing = 1
# Do not queue megabytes in the kernel that the relay's own back-pressure should hold.
net.ipv4.tcp_notsent_lowat = 1048576

net.core.netdev_max_backlog = 16384
net.core.somaxconn = 4096
CONF

sysctl --system >/dev/null

active=$(sysctl -n net.ipv4.tcp_congestion_control)
echo "Congestion control: $active, scheduler: $(sysctl -n net.core.default_qdisc)"
echo "Max socket buffers: $(sysctl -n net.core.rmem_max) / $(sysctl -n net.core.wmem_max) bytes"
[[ "$active" == bbr ]]
