# Your own Starlink server

Most transfers go directly from device to device. When two routers allow no
direct path, as on many mobile networks, the data passes through a relay. The
public relays are far from India and shared with everyone, so a small server in
Hyderabad, Mumbai or Bangalore makes those transfers faster. It also lets
6-character codes work from anywhere, not just on the same Wi-Fi.

The server never sees files, names or codes: everything that passes through it
is encrypted between the two devices.

| Part | Port | What it does |
|---|---|---|
| `iroh-relay` | TCP 443 | Forwards encrypted data when there is no direct path |
| `iroh-relay` | UDP 7842 | Tells devices their public address, so that they find a direct path |
| `rendezvous` | TCP 8443 | Finds the device behind a 6-character code |
| Caddy | TCP 80 | Gets and renews the certificate, by itself |

UDP 7842 replaces the STUN port 3478 of older relays. Current versions of iroh
use QUIC for this and no longer speak STUN.

## Set it up

You need a domain name and a server with Ubuntu 22.04 or later.

1. **Create the server.** Oracle Cloud has a region in Hyderabad, DigitalOcean
   in Bangalore. The smallest size is enough; the network speed and the monthly
   traffic matter more than the processor. Both x86 and ARM work.
2. **Point a name to it.** Add an `A` record such as `relay.example.com` with the
   server's address.
3. **Open the ports** TCP 80, 443, 8443 and UDP 7842 in the provider's firewall.
   Oracle's Ubuntu images have a second firewall inside the server:

   ```sh
   sudo iptables -I INPUT -p tcp -m multiport --dports 80,443,8443 -j ACCEPT
   sudo iptables -I INPUT -p udp --dport 7842 -j ACCEPT
   sudo netfilter-persistent save
   ```

4. **Install Docker** ([instructions](https://docs.docker.com/engine/install/ubuntu/))
   and copy `starlink-native` to the server.
5. **Start it.**

   ```sh
   cd starlink-native/relay/iroh-relay
   sudo sh tune-linux-bbr.sh      # once: BBR, fair queueing, 16 MiB buffers
   cp .env.example .env           # write your domain into it
   sudo docker compose up --build --detach
   ```

   The first start takes a few minutes, mostly to compile the code service.
6. **Use it on every device.** In the app: Settings, Relay, Custom, and enter
   `relay.example.com`. On the command line: `--relay relay.example.com`. Codes
   work from anywhere only between devices that use the same relay.

To make it the default of your own builds, set `STARLINK_DEFAULT_RELAY_URL` to
`https://relay.example.com` when you compile.

## Look after it

```sh
sudo docker compose logs --follow                      # what is going on
curl -s http://127.0.0.1:9090/metrics                  # on the server: traffic
sudo docker compose pull && sudo docker compose up --build --detach   # update
```

Anyone who knows the address can use the relay, as with the public ones. Set
`RELAY_CLIENT_MBPS` in `.env` so that one device cannot use up your traffic.

## Check it

`sudo sh iroh-relay/test.sh` starts the whole server on your own machine, with a
certificate it makes itself, and tests every part. GitHub runs it, too.

## How codes stay private

The sharing device derives a name and a key from the code with Argon2id,
encrypts its addresses with the key, and stores the result under the name.
`rendezvous` keeps it in memory for 5 minutes at most, writes nothing to disk,
and limits how often one network may ask. Somebody who guesses a code finds
only addresses: a transfer still starts only after both people have compared
the 4-digit verification code.
