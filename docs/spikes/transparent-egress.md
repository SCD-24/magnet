# Transparent egress spike (gt-1)

Status: findings, 2026-11-09. Three assumptions the transparent-egress plans depend on, tested with real commands. This file sits in `docs/spikes/`, not `docs/architecture/`.

## Verdicts

| | Assumption | Verdict |
|---|---|---|
| A1 | `iptables`/`ip6tables` can be switched to the legacy backend with `update-alternatives` on Debian bookworm, and `iptables -t nat` then works | CONFIRMED for the alternatives and the switch. `-t nat` needed host modules (see A1). UNPROVABLE-HERE for the Firecracker 6.1.155 guest kernel. |
| A2 | `local` route plus `-j REDIRECT` sends a non-root user's connect to a pool address to a loopback listener, and `SO_ORIGINAL_DST` returns the pool address | CONFIRMED (both `lo` and `dummy0` variants), host kernel only |
| A3 | The uid of the client can be found from `/proc/net/tcp` knowing only the accepted socket's peer and the original destination | CONFIRMED, host kernel only |

## What ran where

- Every result below is from the **Fedora host kernel `7.2.15-200.fc44.x86_64`** in a `docker run --privileged debian:bookworm-slim` container (Debian 12.15, `iptables 1.8.9-2`). It is not the Firecracker guest kernel (6.1.155).
- The guest kernel is documented (checked from the kernel binary by the planner) to have `iptable_nat`, `xt_REDIRECT`, `xt_owner`, `ip6table_nat`, `dummy` built in and no `nf_tables`. That was not re-checked here.
- **Unprovable until a real VM runs it:** the same commands on kernel 6.1.155; `SO_ORIGINAL_DST` needs conntrack, so confirm `nf_conntrack` is in the guest kernel; behaviour of `dummy0` there; `xt_owner` was only loaded here, not exercised.
- The "NIC-less guest" was modelled with `ip netns add t` plus `ip link set lo up`. The netns holds only `lo`, no default route.
- Scripts are in `/tmp/claude-1000/gt1-spike/` (outside the repo). Test users: root runs the daemon stand-in; the client runs as uid 1000 via `setpriv --reuid=1000 --regid=1000 --clear-groups`.

## A1: backend

Install (same packages as the VM image): `apt-get install -y iptables iproute2 python3 curl`.

```
$ update-alternatives --display iptables
iptables - auto mode
  link currently points to /usr/sbin/iptables-nft
/usr/sbin/iptables-legacy - priority 10
/usr/sbin/iptables-nft - priority 20
$ iptables --version
iptables v1.8.9 (nf_tables)
```

`ip6tables` has the same two alternatives. Switch:

```
update-alternatives --set iptables  /usr/sbin/iptables-legacy
update-alternatives --set ip6tables /usr/sbin/ip6tables-legacy
$ iptables --version ; ip6tables --version
iptables v1.8.9 (legacy)
ip6tables v1.8.9 (legacy)
```

Debian defaults to nft (priority 20 beats legacy 10), so the image must run both `--set` commands. The `--set` puts the alternative in manual mode, so a later package upgrade will not flip it back.

**Host limitation found.** On the first run `iptables -t nat -L -n` failed with `can't initialize iptables table 'nat': Table does not exist (do you need to insmod?)`, exit 3, and the same for ip6tables. The Fedora host had no legacy modules loaded (it runs nf_tables only). The modules exist on the host. `modprobe ip_tables iptable_nat xt_REDIRECT xt_owner ip6table_nat` from a privileged container with `-v /lib/modules:/lib/modules:ro,z` and `kmod` installed returned 0 for each, after which every command below worked. This is a host limitation, not an image problem. I unloaded those modules again afterwards (`rmmod`), since the host had none of them loaded before. In the guest they are built in, so no `modprobe` should be needed (unproven until a VM runs it).

## A2: route and REDIRECT

Commands, run in the netns (`X="ip netns exec t"`):

```
ip netns add t
$X ip link set lo up
$X ip route add local 198.18.0.0/15 dev lo
$X iptables -t nat -A OUTPUT -d 127.0.0.0/8 -j RETURN
$X iptables -t nat -A OUTPUT -p tcp -d 198.18.0.0/15 -j REDIRECT --to-ports 3129
```

```
$ iptables -t nat -S
-P OUTPUT ACCEPT
-A OUTPUT -d 127.0.0.0/8 -j RETURN
-A OUTPUT -d 198.18.0.0/15 -p tcp -j REDIRECT --to-ports 3129
```

Server (root) on `127.0.0.1:3129`; client (uid 1000) runs `socket.connect(('198.18.0.7', 443))`:

```
client: connected uid=1000 local=198.18.0.7:42658 remote=198.18.0.7:443 in 0.000s
server: accepted peer=198.18.0.7:42658  sockname=127.0.0.1:3129
server: SO_ORIGINAL_DST=198.18.0.7:443
```

`getsockopt(SOL_IP, 80, 16)` returns a `sockaddr_in`: `struct.unpack('!HH4s', buf[:8])` gives family, port, ip. The non-root user needed no privilege.

Dummy variant: in a fresh netns, `ip link add dummy0 type dummy; ip addr add 198.18.0.1/15 dev dummy0; ip link set dummy0 up`, then the same `local` route and iptables rules. Result identical (`peer=198.18.0.7:42660`, `SO_ORIGINAL_DST=198.18.0.7:443`). The dummy interface adds a connected route `198.18.0.0/15 dev dummy0` in the main table plus a local route for `198.18.0.1`, and `ip route add local ... dev lo` still succeeded alongside. **The `lo`-only variant is enough; `dummy0` adds nothing and puts a NIC and a connected route into the guest.** Recommend `lo` only.

Non-pool destinations, netns with only `lo`, no default route, run as uid 1000:

```
connect 8.8.8.8:53   -> ENETUNREACH ([Errno 101] Network is unreachable) after 0.000s
connect 1.1.1.1:443  -> ENETUNREACH ([Errno 101] Network is unreachable) after 0.000s
```

Fails immediately, no timeout. Both variants gave the same result.

## A3: identity from /proc/net/tcp

While the client connection was established (lo variant; dummy variant has the same shape). Hex is little-endian per 32-bit address: `070012C6` is `198.18.0.7`, `0100007F` is `127.0.0.1`, `0C39` is 3129, `01BB` is 443, `A6A2` is 42658.

```
  sl  local_address rem_address   st ...  uid
   0: 0100007F:0C39 00000000:0000 0A ...    0   listener, 127.0.0.1:3129
   1: 0100007F:0C39 070012C6:A6A2 01 ...    0   ACCEPTED socket
   2: 070012C6:A6A2 070012C6:01BB 01 ... 1000   CLIENT socket
```

- Client row (row 2): `local_address` = `198.18.0.7:42658` and `rem_address` = `198.18.0.7:443`, uid 1000. The client keeps the pre-NAT tuple: its local IP is the pool address, **not** 127.0.0.1, and its remote is the original destination, **not** `127.0.0.1:3129`.
- Accepted row (row 1): `local` = `127.0.0.1:3129`, `rem` = `198.18.0.7:42658`, uid 0 (the daemon).
- `/proc/net/tcp6` was empty (header only). IPv4 connects stay in `/proc/net/tcp` in this setup.

**Matching rule.** Given the accepted socket's `getpeername()` = `P` (`198.18.0.7:42658`) and `SO_ORIGINAL_DST` = `D` (`198.18.0.7:443`), the client's uid is the `uid` of the one `/proc/net/tcp` row with `local_address == P` and `rem_address == D` (and state `01`, ESTABLISHED). Do not match on `rem_address == P`: that is the daemon's own accepted-socket row (uid 0).

For `services/vm-daemon/src/peer_uid.rs`: parse the local and remote columns as `<8 hex ip little-endian>:<4 hex port>`, match both columns against `(P, D)`. Because the source IP equals the pool destination in this routing setup, `P.ip == D.ip`; do not assume that, match the full pair anyway. Row 0 never matches (state `0A`, remote zero).

Not checked: two client connections reusing the same source port to different pool IPs are distinct because `D` differs; reuse of the same `(P, D)` while a previous socket is in TIME_WAIT shows state `06` and uid 0, so require state `01`. The rule is derived from one connection per run, not a stress test.

## Side questions

### (a) glibc, stub DNS, curl

Stub: a UDP responder on `127.0.0.1:53` in the netns (`/tmp/claude-1000/gt1-spike/dns.py`, about 20 lines) returning `198.18.0.7` for A and NOERROR with no answers for AAAA. The resolver config for the netns was `/etc/netns/t/resolv.conf` (`ip netns exec` bind-mounts it over `/etc/resolv.conf`). All as uid 1000:

```
$ getent hosts example.test       -> 198.18.0.7  example.test   (4 ms)
$ getent ahosts example.test      -> 198.18.0.7  STREAM/DGRAM/RAW (4 ms)
$ curl -sS --noproxy '*' -m 5 https://example.test/
curl: (35) Recv failure: Connection reset by peer   (26 ms)
listener: accepted peer=198.18.0.7:38464 orig=198.18.0.7:443 first_bytes=b'\x16\x03\x01\x02\x00'
stub log: example.test type=28, type=1 (A and AAAA both asked, parallel, repeated per search pass)
```

- curl reaches the redirected listener: the listener saw the TLS ClientHello (`16 03 01`) with original destination `198.18.0.7:443`. The reset is the test listener closing without TLS, expected.
- AAAA answered NOERROR/empty adds **no delay** (4 ms total).
- With no stub listening at all, lookup fails in 3 ms (`rc=2`): loopback returns ICMP port unreachable at once.

### (b) resolv.conf options

When the stub **drops** AAAA queries (no answer), `getent ahosts` stalls. Measured with the stub dropping AAAA only:

| resolv.conf | `getent ahosts example.test` |
|---|---|
| `nameserver 127.0.0.1` | 15016 ms |
| `+ options single-request` | 10013 ms |
| `+ options single-request-reopen` | 5011 ms |
| `+ options timeout:1 attempts:2 single-request` | 2005 ms |

Recommended line: `options timeout:1 attempts:2 single-request`. The real fix is that the daemon's DNS stub must answer every query type, A and AAAA (empty NOERROR for AAAA), and never drop one; the options only bound the damage if it does. `timeout:1 attempts:2` is what caps the stall at 2 s here; `single-request` alone does not.

Full file for the guest: `nameserver 127.0.0.1` then `options timeout:1 attempts:2 single-request`.

### (c) Node and Java

Not tested: no `node` or `java` in the image. From general knowledge, flagged as unverified here: Node `dns.lookup` and `http.request` use libc `getaddrinfo` (so they follow `/etc/resolv.conf` and the options above); Node `dns.resolve*` uses c-ares, which reads `/etc/resolv.conf` itself and has its own timeouts. Java `InetAddress` uses native `getaddrinfo`. Go's pure resolver reads `resolv.conf` itself. Apps that ignore the system proxy settings are not a problem for a transparent redirect; apps that do their own DNS over HTTPS or hard-coded DNS servers would hit the no-route `ENETUNREACH` and fail fast.

## Commands for the later plans

Image build (once):

```
update-alternatives --set iptables  /usr/sbin/iptables-legacy
update-alternatives --set ip6tables /usr/sbin/ip6tables-legacy
```

Guest boot (inside the guest, replace `$X` with nothing; the spike used `ip netns exec t`):

```
ip link set lo up
ip route add local 198.18.0.0/15 dev lo
iptables -t nat -A OUTPUT -d 127.0.0.0/8 -j RETURN
iptables -t nat -A OUTPUT -p tcp -d 198.18.0.0/15 -j REDIRECT --to-ports 3129
printf 'nameserver 127.0.0.1\noptions timeout:1 attempts:2 single-request\n' > /etc/resolv.conf
```

ip6tables: **no IPv6 rule was tested.** This spike did not exercise IPv6 connects or an `ip6tables` rule; only that the legacy `ip6tables` switch works and `ip6tables -t nat` loads after `modprobe ip6table_nat`. If the plans want IPv6 blocked, do it by giving the guest no IPv6 route (the netns had only `::1`); that is unproven for the guest.

## Surprises

1. The client's local address is the pool IP (`198.18.0.7`), not `127.0.0.1`. The accepted socket's peer is therefore `198.18.0.7:<port>`. Code that assumes a `127.0.0.1` peer will not find the client.
2. The Fedora host kernel had no legacy iptables modules loaded; this needed `modprobe` (host only; built in on the guest per the planner).
3. `pkill`/`lsmod` are not in `debian:bookworm-slim`; scripts need `procps`/`kmod` if used.
4. A dropped AAAA costs 15 s with the default resolv.conf, not 5 s, in `getent ahosts` (several lookups, timeout 5 s, 2 attempts).

## Cleanup

All containers were run with `--rm` and named `gt1-*`. `docker ps -a --filter name=gt1-` is empty and `ip netns list` on the host is empty. The kernel modules loaded for A1 were unloaded with `rmmod`.
