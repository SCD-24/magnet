# syntax=docker/dockerfile:1
# Agent VM image: a systemd-based Debian with the vm-daemon, Xvfb, x11vnc and Chromium. The
# vm-daemon creates one Linux user per agent (uid >= 20000, 0700 home) and starts each agent's
# desktop as a sandboxed systemd service (see services/vm-daemon/src/desktop.rs).
# Build from the repo root:  docker build -f deploy/docker/agent-vm.Dockerfile .
# Build context is narrowed by agent-vm.Dockerfile.dockerignore.
# The toolchain version matches rust-toolchain.toml. The Rust image is pinned by digest; the Debian
# base follows the bookworm-slim tag (pin it with --build-arg VM_BASE_IMAGE=...@sha256:... in release builds).
#
# Isolation properties pinned by infra/image-build.test.ts:
#   - no sudo and no setuid/setgid binaries anywhere in the image;
#   - VNC is unix-socket only (no TCP port is exposed or opened);
#   - /shared is created by the vm-daemon at runtime, never baked in, so an isolated VM without
#     shared access has no such directory.
ARG RUST_IMAGE=rust:1.99.0-bookworm@sha256:114c7a4425406451c2866b6aafe69fe29b1b298832db1277d411ac73c82d04d6
ARG VM_BASE_IMAGE=debian:bookworm-slim

FROM ${RUST_IMAGE} AS build
ENV CARGO_INCREMENTAL=0
WORKDIR /src
COPY . .
RUN cargo build --release --locked -p vm-daemon

FROM ${VM_BASE_IMAGE}
ARG GIT_SHA=unknown
LABEL org.opencontainers.image.source="https://github.com/SCD-24/magnet" \
      org.opencontainers.image.revision="${GIT_SHA}" \
      org.opencontainers.image.title="magnet-agent-vm"
ENV DEBIAN_FRONTEND=noninteractive
RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      systemd systemd-sysv dbus acl passwd ca-certificates \
      xvfb x11vnc xdotool chromium \
 && apt-get purge -y --auto-remove sudo \
 && rm -rf /var/lib/apt/lists/* \
 && groupadd --system shared \
 && mkdir -p /usr/local/libexec/magnet /run/magnet

COPY --from=build /src/target/release/vm-daemon /usr/local/bin/vm-daemon
COPY agent-vm/desktop-session.sh /usr/local/libexec/magnet/desktop-session
COPY agent-vm/vm-daemon.service /etc/systemd/system/vm-daemon.service

# Agents must never be able to escalate: strip every setuid/setgid bit, then enable the daemon.
RUN chmod 0755 /usr/local/libexec/magnet/desktop-session /usr/local/bin/vm-daemon \
 && find / -xdev -type f \( -perm -4000 -o -perm -2000 \) -exec chmod a-s {} + \
 && systemctl enable vm-daemon.service

# Only the daemon's health and mTLS gRPC ports; VNC is never published.
EXPOSE 4230 4231
STOPSIGNAL SIGRTMIN+3
CMD ["/sbin/init"]
