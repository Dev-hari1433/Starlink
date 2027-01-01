#!/bin/sh
# Builds and starts the whole server on this machine, with a certificate of its
# own making, and checks every part from the outside. Needs Docker and root.
set -eu
cd "$(dirname "$0")"

export RELAY_DOMAIN=relay.starlink.test CERTIFICATE_ISSUER=local
export COMPOSE_PROJECT_NAME=starlink-relay-test
work=$(mktemp -d)
export CADDYFILE="$work/Caddyfile"
# No public name here, so Caddy signs the certificate itself.
sed '/cert_issuer acme {/,/}/c\	local_certs\n	skip_install_trust' Caddyfile > "$CADDYFILE"

finish() {
    status=$?
    if [ "$status" -ne 0 ]; then
        docker compose logs --tail 40 || true
        ss -tanp '( sport = :80 or sport = :443 or sport = :8443 )' || true
    fi
    docker compose down --volumes --timeout 5 || true
    rm -rf "$work"
    exit "$status"
}
trap finish EXIT

# All of these belong to the server alone. Say who has one, instead of waiting.
for port in 80 443 8081 8443; do
    if [ -n "$(ss -Hltn "sport = :$port")" ]; then
        echo "FAILED: port $port is in use on this machine:" >&2
        ss -ltnp "sport = :$port" >&2
        exit 1
    fi
done
docker compose up --build --detach

ask() { # status or body of a request to the server
    curl --silent --max-time 5 --noproxy "$RELAY_DOMAIN" \
        --resolve "$RELAY_DOMAIN:80:127.0.0.1" --resolve "$RELAY_DOMAIN:443:127.0.0.1" \
        --resolve "$RELAY_DOMAIN:8443:127.0.0.1" --cacert "$work/ca.crt" "$@"
}
status() { ask --output /dev/null --write-out '%{http_code}' "$@" || true; }
expect() { # what, expected, actual
    [ "$2" = "$3" ] || { echo "FAILED: $1: expected $2, got $3" >&2; exit 1; }
    echo "ok: $1"
}

root=/data/caddy/pki/authorities/local/root.crt
tries=0
until docker compose cp "certificates:$root" "$work/ca.crt" > /dev/null 2>&1 &&
    [ "$(status "https://$RELAY_DOMAIN/")" = 200 ]; do
    tries=$((tries + 1))
    [ "$tries" -lt 60 ] || { echo "FAILED: the relay never answered" >&2; exit 1; }
    sleep 1
done
echo "ok: the relay answers on 443 with the certificate"

expect "sign-in page check on port 80" 204 "$(status "http://$RELAY_DOMAIN/generate_204")"
expect "nothing else on port 80" 404 "$(status "http://$RELAY_DOMAIN/")"
expect "relay protocol on 443" 101 "$(status --http1.1 \
    -H 'Connection: Upgrade' -H 'Upgrade: websocket' -H 'Sec-WebSocket-Version: 13' \
    -H 'Sec-WebSocket-Key: c3RhcmxpbmstcmVsYXktdA==' -H 'Sec-WebSocket-Protocol: iroh-relay-v2' \
    --max-time 2 "https://$RELAY_DOMAIN/relay")"
expect "address discovery on UDP 7842" 1 "$(ss -Hlun 'sport = :7842' | wc -l | tr -d ' ')"

codes="https://$RELAY_DOMAIN:8443/v1/codes/00112233445566778899aabbccddeeff"
owner='x-starlink-owner: 0123456789abcdef0123456789abcdef'
expect "publish a code" 204 "$(status -X PUT -H "$owner" --data sealed "$codes")"
expect "find the code" sealed "$(ask "$codes")"
expect "another device cannot replace it" 409 \
    "$(status -X PUT -H 'x-starlink-owner: ffffffffffffffffffffffffffffffff' --data other "$codes")"
expect "withdraw the code" 204 "$(status -X DELETE -H "$owner" "$codes")"
expect "the code is gone" 404 "$(status "$codes")"
echo "All parts of the server work."
