#!/bin/sh
# Sets up a Starlink relay on a fresh Ubuntu server, for example in Mumbai,
# Hyderabad or Bangalore. Run it again to update.
#
#   sudo ./deploy-india-relay.sh relay.example.com
#
# The name must already point to this server.
set -eu
cd "$(dirname "$0")"

domain=${1:-}
if [ -z "$domain" ]; then
    echo "Usage: sudo $0 relay.example.com" >&2
    exit 2
fi
if [ "$(id -u)" -ne 0 ]; then
    echo "Run this as root: sudo $0 $domain" >&2
    exit 1
fi
case "$domain" in
    *[!a-zA-Z0-9.-]* | .* | -* | *. | *..*) bad=1 ;;
    *.*) bad=0 ;;
    *) bad=1 ;;
esac
if [ "$bad" -eq 1 ]; then
    echo "\"$domain\" is not a domain name such as relay.example.com." >&2
    exit 2
fi
relay_port=${RELAY_PORT:-443}
codes_port=${CODES_PORT:-8443}
step() { echo "==> $*"; }

if ! docker compose version > /dev/null 2>&1; then
    step "Installing Docker"
    export DEBIAN_FRONTEND=noninteractive
    apt-get update -q
    apt-get install -qy docker.io docker-compose-v2 curl
    systemctl enable --now docker
fi
command -v curl > /dev/null || apt-get install -qy curl

step "Tuning the network: BBR, fair queueing, 16 MiB buffers"
sh ./tune-linux-bbr.sh

step "Opening the ports"
if command -v ufw > /dev/null && ufw status | grep -q '^Status: active'; then
    for port in "${HTTP_PORT:-80}/tcp" "$relay_port/tcp" "$codes_port/tcp" \
        "${DISCOVERY_PORT:-7842}/udp"; do
        ufw allow "$port" > /dev/null
    done
elif iptables -S INPUT 2> /dev/null | grep -Eq -- '-j (REJECT|DROP)|^-P INPUT DROP'; then
    # Ubuntu images of Oracle Cloud come with such a firewall.
    allow() {
        iptables -C INPUT -p "$1" --dport "$2" -j ACCEPT 2> /dev/null ||
            iptables -I INPUT -p "$1" --dport "$2" -j ACCEPT
    }
    allow tcp "${HTTP_PORT:-80}"
    allow tcp "$relay_port"
    allow tcp "$codes_port"
    allow udp "${DISCOVERY_PORT:-7842}"
    if command -v netfilter-persistent > /dev/null; then netfilter-persistent save; fi
fi

# Other settings in the file, such as RELAY_CLIENT_MBPS, stay as they are.
[ -e .env ] || cp .env.example .env
sed -i "s/^RELAY_DOMAIN=.*/RELAY_DOMAIN=$domain/" .env
export RELAY_DOMAIN="$domain"

step "Starting the server. The first time takes a few minutes"
docker compose up --build --detach

step "Waiting for the certificate and the first answer"
# The test on GitHub has no public name, so nobody vouches for its certificate.
check=--fail
[ "${TRUST_ANY_CERTIFICATE:-no}" = no ] || check=--insecure
waited=0
until curl "$check" --silent --output /dev/null --max-time 5 --noproxy "$domain" \
    --resolve "$domain:$relay_port:127.0.0.1" "https://$domain:$relay_port/"; do
    waited=$((waited + 1))
    if [ "$waited" -ge 60 ]; then
        docker compose logs --tail 20 >&2 || true
        echo "The relay does not answer. Does $domain point to this server, and does the" >&2
        echo "firewall of your provider let TCP 80, 443, 8443 and UDP 7842 through?" >&2
        exit 1
    fi
    sleep 3
done

echo
echo "The relay is running: https://$domain"
echo "In the app, on every device: Settings, Relay server, Custom Relay Server URL,"
echo "then enter $domain"
