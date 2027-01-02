#!/bin/sh
# Writes the relay's settings for RELAY_DOMAIN, waits for its certificate, and
# starts the relay.
set -eu

: "${RELAY_DOMAIN:?set RELAY_DOMAIN in .env}"
certificates="${CERTIFICATE_DIR:-/certificates}/$RELAY_DOMAIN"
# [::] also covers IPv4, but fails on servers without IPv6.
if [ -e /proc/net/if_inet6 ]; then any="[::]"; else any="0.0.0.0"; fi

cat > /tmp/relay.toml <<EOF
enable_relay = true
http_bind_addr = "127.0.0.1:${RELAY_HTTP_PORT:-3340}"
enable_quic_addr_discovery = true
enable_metrics = true
metrics_bind_addr = "127.0.0.1:${METRICS_PORT:-9090}"
relay_urls = ["https://$RELAY_DOMAIN/"]

[tls]
https_bind_addr = "$any:${RELAY_PORT:-443}"
quic_bind_addr = "$any:${DISCOVERY_PORT:-7842}"
cert_mode = "Reloading"
manual_cert_path = "$certificates/$RELAY_DOMAIN.crt"
manual_key_path = "$certificates/$RELAY_DOMAIN.key"
EOF

# One address may not use up the whole server. 0 means no limit.
if [ "${RELAY_CLIENT_MBPS:-0}" -gt 0 ]; then
    cat >> /tmp/relay.toml <<EOF

[limits.client.rx]
bytes_per_second = $((RELAY_CLIENT_MBPS * 125000))
max_burst_bytes = $((RELAY_CLIENT_MBPS * 125000))
EOF
fi

waited=0
until [ -s "$certificates/$RELAY_DOMAIN.crt" ] && [ -s "$certificates/$RELAY_DOMAIN.key" ]; do
    if [ "$waited" -eq 0 ]; then
        echo "Waiting for the certificate of $RELAY_DOMAIN. It needs ports 80 and 443 open," \
            "and the domain pointing to this server."
    fi
    waited=$((waited + 1))
    sleep 2
done
exec /iroh-relay --config-path /tmp/relay.toml
