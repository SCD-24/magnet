#!/usr/bin/env bash
# Real-container tests of the agent VM image (#191): builds deploy/docker/agent-vm.Dockerfile, boots
# it as privileged systemd containers, and runs services/vm-daemon/tests/image*.rs against the
# daemon's mTLS Desktop gRPC API (port 4231) and `exec` into the containers.
#
#   scripts/agent-vm-test.sh                         # docker
#   CONTAINER_ENGINE='sudo podman' scripts/agent-vm-test.sh
#
# Environment:
#   CONTAINER_ENGINE        docker (default) or podman; may be several words ("sudo podman").
#                           podman builds with --network=host. Containers are privileged and run
#                           systemd, so podman must be rootful (rootless systemd containers fail).
#   AGENT_VM_IMAGE          image tag to build and test (default magnet/agent-vm:test).
#   AGENT_VM_SKIP_BUILD=1   test an image that is already loaded (CI builds it with BuildKit's cache).
#   REQUIRE_AGENT_VM_IMAGE  exported as 1 by CI so a missing image fails instead of skipping.
#   AGENT_VM_TEST_ARGS      extra arguments after `--` for the test binary (e.g. a test name).
#
# Four VMs boot from the image, because /shared state is per VM and some tests change it:
#   SHARED    a shared VM (every agent is in group `shared`);
#   ISOLATED  an isolated VM that never enables sharing (must have no /shared at all);
#   FLIP      an isolated VM whose agent toggles `shared_enabled`;
#   LARGE     an isolated VM bigger than the default size, for the guest-size limits.
# A container's /proc/meminfo shows the host, and the daemon scales its limits to its guest, so each
# VM gets explicit limits: the default VM size (2 GiB, 2 CPUs) for ISOLATED and FLIP, and 4 GiB with
# 2 CPUs for SHARED, which hosts most of the suite's desktops at once and runs out of memory at 2 GiB.
# At 4 GiB half of guest memory does not exceed the 2G floor, so SHARED's desktop keeps the default 2G
# and 200%; only its programs memory cap differs (2048M, not 768M). LARGE's memory stays under the
# RAM of a CI runner, as the daemon takes the smaller of the two. Docker refuses more CPUs than the
# host has, so LARGE gets 8 CPUs on a host that has them and 2 elsewhere (the CPU ceiling
# only rises above 4 CPUs, so a smaller runner could not prove it anyway).
# Each VM gets a throwaway CA, a vm-daemon server certificate and a computer-runtime client
# certificate (spiffe://magnet.local/computer-runtime), plus a certificate of the wrong workload and
# one from a foreign CA, to prove the daemon refuses them.
#
# The daemon trusts only key sets signed by the key-set root key whose public half is baked into the
# image. The script generates a throwaway root, bind-mounts its public hex over
# /usr/local/share/magnet/keyset-root.pub (read-only) in every VM, so an image built with any
# KEYSET_ROOT_PUBKEY (or none) is tested against it, and hands the seed (hex) to the test binary
# as AGENT_VM_TEST_KEYSET_ROOT_SEED, which signs the key sets the tests publish. The root key, its
# public file and the seed live only under the work dir. Everything is removed on exit.
set -euo pipefail

root=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
cd "$root"
# rust-toolchain.toml is honoured only by rustup's proxies; a distro cargo may be too old.
if [ -x "$HOME/.cargo/bin/rustup" ]; then export PATH="$HOME/.cargo/bin:$PATH"; fi

read -r -a engine <<<"${CONTAINER_ENGINE:-docker}"
image=${AGENT_VM_IMAGE:-magnet/agent-vm:test}
run_id=$$-$(date +%s)
roles=(SHARED ISOLATED FLIP LARGE)
default_limits=(--memory=2g --cpus=2)
shared_limits=(--memory=4g --cpus=2)
large_cpus=2
if [ "$(nproc)" -ge 8 ]; then large_cpus=8; fi
large_limits=(--memory=6g "--cpus=$large_cpus")
work=$(mktemp -d "${TMPDIR:-/tmp}/agent-vm-test.XXXXXX")
containers=()

cleanup() {
  status=$?
  if [ "$status" -ne 0 ]; then
    for c in "${containers[@]}"; do
      echo "::group::logs of $c (exit $status)" >&2
      "${engine[@]}" exec "$c" journalctl -u vm-daemon --no-pager -n 40 >&2 2>/dev/null || true
      "${engine[@]}" logs --tail 20 "$c" >&2 2>/dev/null || true
      echo "::endgroup::" >&2
    done
  fi
  # `stop -t` and `rm -f` work under both engines; only podman accepts `-t` on `rm` (docker rejects it).
  for c in "${containers[@]}"; do
    "${engine[@]}" stop -t 1 "$c" >/dev/null 2>&1 || true
    "${engine[@]}" rm -f "$c" >/dev/null 2>&1 || true
  done
  rm -rf "$work"
  exit "$status"
}
trap cleanup EXIT

is_podman=false
case "${engine[*]}" in *podman*) is_podman=true ;; esac

if [ "${AGENT_VM_SKIP_BUILD:-}" != 1 ]; then
  build=("${engine[@]}" build -f deploy/docker/agent-vm.Dockerfile -t "$image")
  # Rootful podman has no working default bridge for RUN steps on some hosts (apt-get needs network).
  if $is_podman; then build+=(--network=host); fi
  echo "==> building $image" >&2
  "${build[@]}" .
fi

# --- mTLS material ---------------------------------------------------------------------------
tls="$work/tls"
mkdir -p "$tls"
new_ca() { # name
  openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -days 1 \
    -subj "/CN=$1" -keyout "$tls/$1.key" -out "$tls/$1.pem" 2>/dev/null
}
issue() { # name ca spiffe-uri
  local name=$1 ca=$2 uri=$3
  printf 'subjectAltName=DNS:localhost,URI:%s\nextendedKeyUsage=serverAuth,clientAuth\nbasicConstraints=CA:FALSE\n' \
    "$uri" >"$tls/$name.ext"
  openssl req -new -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -subj "/CN=$name" \
    -keyout "$tls/$name.key" -out "$tls/$name.csr" 2>/dev/null
  openssl x509 -req -in "$tls/$name.csr" -CA "$tls/$ca.pem" -CAkey "$tls/$ca.key" -CAcreateserial \
    -days 1 -extfile "$tls/$name.ext" -out "$tls/$name.pem" 2>/dev/null
}
new_ca ca
new_ca rogue-ca
issue server ca spiffe://magnet.local/vm/agent-vm-test
issue computer-runtime ca spiffe://magnet.local/computer-runtime
issue platform-api ca spiffe://magnet.local/platform-api
issue rogue rogue-ca spiffe://magnet.local/computer-runtime
chmod -R a+rX "$tls"

# What the VMs mount at /etc/magnet (read by vm-daemon.service's EnvironmentFile).
vm_etc="$work/etc-magnet"
mkdir -p "$vm_etc/tls"
cp "$tls/server.pem" "$vm_etc/tls/server.pem"
cp "$tls/server.key" "$vm_etc/tls/server.key"
cp "$tls/ca.pem" "$vm_etc/tls/ca.pem"
cat >"$vm_etc/vm-daemon.env" <<'EOF'
VM_DAEMON_TLS_CERT=/etc/magnet/tls/server.pem
VM_DAEMON_TLS_KEY=/etc/magnet/tls/server.key
VM_DAEMON_TLS_BUNDLE=/etc/magnet/tls/ca.pem
LOG_LEVEL=debug
EOF
chmod -R a+rX "$vm_etc"

# --- throwaway key-set root --------------------------------------------------------------------
# Public key = last 32 bytes of the DER SubjectPublicKeyInfo, seed = last 32 bytes of the PKCS#8 DER.
openssl genpkey -algorithm ed25519 -out "$work/keyset-root.pem" 2>/dev/null
openssl pkey -in "$work/keyset-root.pem" -pubout -outform DER 2>/dev/null | tail -c 32 \
  | od -An -tx1 -v | tr -d ' \n' >"$work/keyset-root.pub"
root_seed=$(openssl pkey -in "$work/keyset-root.pem" -outform DER 2>/dev/null | tail -c 32 \
  | od -An -tx1 -v | tr -d ' \n')
chmod a+r "$work/keyset-root.pub"

# --- boot the VMs ----------------------------------------------------------------------------
host_port() { # container container-port -> host port
  "${engine[@]}" port "$1" "$2/tcp" | head -n1 | sed 's/.*://'
}

test_env=()
for role in "${roles[@]}"; do
  name="agent-vm-test-${role,,}-$run_id"
  containers+=("$name")
  echo "==> starting $role VM ($name)" >&2
  limits=("${default_limits[@]}")
  if [ "$role" = SHARED ]; then limits=("${shared_limits[@]}"); fi
  if [ "$role" = LARGE ]; then limits=("${large_limits[@]}"); fi
  "${engine[@]}" run -d --name "$name" "${limits[@]}" --privileged --cgroupns=host \
    -v /sys/fs/cgroup:/sys/fs/cgroup:rw --tmpfs /run --tmpfs /run/lock \
    -v "$vm_etc:/etc/magnet:ro" \
    -v "$work/keyset-root.pub:/usr/local/share/magnet/keyset-root.pub:ro" \
    -p 127.0.0.1::4230 -p 127.0.0.1::4231 "$image" >/dev/null
  health=$(host_port "$name" 4230)
  grpc=$(host_port "$name" 4231)
  ok=false
  for _ in $(seq 1 120); do
    if curl -fsS "http://127.0.0.1:$health/healthz" >/dev/null 2>&1; then ok=true; break; fi
    sleep 1
  done
  $ok || { echo "VM $name did not become healthy on :4230" >&2; exit 1; }
  test_env+=("AGENT_VM_${role}_CONTAINER=$name" "AGENT_VM_${role}_GRPC=127.0.0.1:$grpc")
done

# --- run the Rust suite ----------------------------------------------------------------------
echo "==> running services/vm-daemon/tests/image*.rs" >&2
args=()
if [ -n "${AGENT_VM_TEST_ARGS:-}" ]; then read -r -a args <<<"$AGENT_VM_TEST_ARGS"; fi
env "${test_env[@]}" \
  AGENT_VM_IMAGE="$image" \
  AGENT_VM_LARGE_CPUS="$large_cpus" \
  AGENT_VM_ENGINE="${engine[*]}" \
  AGENT_VM_TLS_DOMAIN=localhost \
  AGENT_VM_TEST_KEYSET_ROOT_SEED="$root_seed" \
  AGENT_VM_TEST_TLS_CERT="$tls/computer-runtime.pem" \
  AGENT_VM_TEST_TLS_KEY="$tls/computer-runtime.key" \
  AGENT_VM_TEST_TLS_BUNDLE="$tls/ca.pem" \
  AGENT_VM_WRONG_TLS_CERT="$tls/platform-api.pem" \
  AGENT_VM_WRONG_TLS_KEY="$tls/platform-api.key" \
  AGENT_VM_WRONG_TLS_BUNDLE="$tls/ca.pem" \
  AGENT_VM_ROGUE_TLS_CERT="$tls/rogue.pem" \
  AGENT_VM_ROGUE_TLS_KEY="$tls/rogue.key" \
  AGENT_VM_ROGUE_TLS_BUNDLE="$tls/ca.pem" \
  cargo test -p vm-daemon --test image --test image_input --test image_shared --test image_lifecycle --locked -- --test-threads=4 "${args[@]}"
