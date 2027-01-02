#!/bin/sh
# Sets the whole server up on this machine with deploy-india-relay.sh and a
# certificate of its own making, and checks every part from the outside. Needs
# Docker and root.
set -eu
cd "$(dirname "$0")"

export RELAY_DOMAIN=relay.starlink.test CERTIFICATE_ISSUER=local
export TRUST_ANY_CERTIFICATE=yes
export COMPOSE_PROJECT_NAME=starlink-relay-test
# Ports that nobody uses right now, so that other programs on this machine are
# never in the way.
free_port() {
    while :; do
        port=$(shuf -i 20000-32000 -n 1)
        case " $taken " in *" $port "*) continue ;; esac
        [ -n "$(ss -Hlntu "sport = :$port")" ] || break
    done
}
taken=
for name in HTTP_PORT RELAY_PORT CODES_PORT DISCOVERY_PORT RELAY_HTTP_PORT \
    RENDEZVOUS_PORT METRICS_PORT; do
    free_port
    taken="$taken $port"
    export "$name=$port"
done
work=$(mktemp -d)
export CADDYFILE="$work/Caddyfile"
# No public name here, so Caddy signs the certificate itself.
sed '/cert_issuer acme {/,/}/c\	local_certs\n	skip_install_trust' Caddyfile > "$CADDYFILE"

# Somebody who tests on a real server keeps their settings.
[ ! -e .env ] || cp .env "$work/env"

finish() {
    status=$?
    if [ "$status" -ne 0 ]; then
        docker compose logs --tail 40 || true
        ss -ltnp || true
    fi
    docker compose down --volumes --timeout 5 || true
    if [ -e "$work/env" ]; then cp "$work/env" .env; else rm -f .env; fi
    rm -rf "$work"
    exit "$status"
}
trap finish EXIT

if ./deploy-india-relay.sh 'not a name' 2> /dev/null; then
    echo "FAILED: a wrong name was accepted" >&2
    exit 1
fi
./deploy-india-relay.sh "$RELAY_DOMAIN"
grep -qx "RELAY_DOMAIN=$RELAY_DOMAIN" .env

ask() { # status or body of a request to the server
    curl --silent --max-time 5 --noproxy "$RELAY_DOMAIN" \
        --resolve "$RELAY_DOMAIN:$HTTP_PORT:127.0.0.1" --resolve "$RELAY_DOMAIN:$RELAY_PORT:127.0.0.1" \
        --resolve "$RELAY_DOMAIN:$CODES_PORT:127.0.0.1" --cacert "$work/ca.crt" "$@"
}
status() { ask --output /dev/null --write-out '%{http_code}' "$@" || true; }
expect() { # what, expected, actual
    [ "$2" = "$3" ] || { echo "FAILED: $1: expected $2, got $3" >&2; exit 1; }
    echo "ok: $1"
}

root=/data/caddy/pki/authorities/local/root.crt
tries=0
until docker compose cp "certificates:$root" "$work/ca.crt" > /dev/null 2>&1 &&
    [ "$(status "https://$RELAY_DOMAIN:$RELAY_PORT/")" = 200 ]; do
    tries=$((tries + 1))
    [ "$tries" -lt 60 ] || { echo "FAILED: the relay never answered" >&2; exit 1; }
    sleep 1
done
echo "ok: the relay answers with the certificate"

expect "sign-in page check" 204 "$(status "http://$RELAY_DOMAIN:$HTTP_PORT/generate_204")"
expect "nothing else without encryption" 404 "$(status "http://$RELAY_DOMAIN:$HTTP_PORT/")"
expect "relay protocol" 101 "$(status --http1.1 \
    -H 'Connection: Upgrade' -H 'Upgrade: websocket' -H 'Sec-WebSocket-Version: 13' \
    -H 'Sec-WebSocket-Key: c3RhcmxpbmstcmVsYXktdA==' -H 'Sec-WebSocket-Protocol: iroh-relay-v2' \
    --max-time 2 "https://$RELAY_DOMAIN:$RELAY_PORT/relay")"
expect "address discovery over UDP" 1 "$(ss -Hlun "sport = :$DISCOVERY_PORT" | wc -l | tr -d ' ')"

codes="https://$RELAY_DOMAIN:$CODES_PORT/v1/codes/00112233445566778899aabbccddeeff"
owner='x-starlink-owner: 0123456789abcdef0123456789abcdef'
expect "publish a code" 204 "$(status -X PUT -H "$owner" --data sealed "$codes")"
expect "find the code" sealed "$(ask "$codes")"
expect "another device cannot replace it" 409 \
    "$(status -X PUT -H 'x-starlink-owner: ffffffffffffffffffffffffffffffff' --data other "$codes")"
expect "withdraw the code" 204 "$(status -X DELETE -H "$owner" "$codes")"
expect "the code is gone" 404 "$(status "$codes")"
echo "All parts of the server work."
