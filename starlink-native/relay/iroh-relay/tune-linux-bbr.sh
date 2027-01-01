#!/bin/sh
# Tunes a Linux server for relaying: BBR, fair queueing and 16 MiB buffers.
# Run once as root on the server itself; it survives restarts.
set -eu

if [ "$(id -u)" -ne 0 ]; then
    echo "Run this as root: sudo sh $0" >&2
    exit 1
fi

modprobe tcp_bbr 2>/dev/null || true
if ! grep -qw bbr /proc/sys/net/ipv4/tcp_available_congestion_control; then
    echo "This kernel has no BBR. Ubuntu 22.04 or later has it." >&2
    exit 1
fi
mkdir -p /etc/modules-load.d
echo tcp_bbr > /etc/modules-load.d/starlink-bbr.conf

settings=/etc/sysctl.d/90-starlink-relay.conf
cat > "$settings" <<'EOF'
# Written by Starlink's tune-linux-bbr.sh
net.core.default_qdisc = fq
net.ipv4.tcp_congestion_control = bbr
net.core.rmem_max = 16777216
net.core.wmem_max = 16777216
net.ipv4.tcp_rmem = 4096 131072 16777216
net.ipv4.tcp_wmem = 4096 65536 16777216
# A relay forwards what it has just received; long send queues only add delay.
net.ipv4.tcp_notsent_lowat = 131072
net.ipv4.tcp_slow_start_after_idle = 0
net.ipv4.tcp_mtu_probing = 1
net.core.netdev_max_backlog = 16384
net.core.somaxconn = 4096
EOF
sysctl -q -p "$settings"

# The default above is for new interfaces. Switch the one in use, too.
interface=$(ip -o route get 1.1.1.1 2>/dev/null | sed -n 's/.* dev \([^ ]*\).*/\1/p')
if [ -n "$interface" ] && ! tc qdisc show dev "$interface" | grep -q 'qdisc fq '; then
    if tc qdisc show dev "$interface" | grep -q 'qdisc mq '; then
        # Network cards with several queues have one below each.
        tc qdisc show dev "$interface" | sed -n 's/.* parent \(:[0-9a-f]*\) .*/\1/p' | sort -u |
            while read -r queue; do
                tc qdisc replace dev "$interface" parent "$queue" fq || true
            done
    else
        tc qdisc replace dev "$interface" root fq || true
    fi
fi

echo "Done: $(sysctl -n net.ipv4.tcp_congestion_control), $(sysctl -n net.core.default_qdisc)," \
    "buffers up to $(sysctl -n net.core.rmem_max) bytes."
