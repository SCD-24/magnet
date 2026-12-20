# syntax=docker/dockerfile:1
ARG RUST_IMAGE=rust:1.100.0-trixie@sha256:e19840879045c951c905d0eaa9887f3439c62000e429963371b376bac8d38c31
ARG VM_BASE_IMAGE=debian:trixie-slim@sha256:a72b4433de1cf7d6bae0c4cee74d0547f58601a643b3375f070c51600d63b6b2

FROM ${RUST_IMAGE} AS build
ENV CARGO_INCREMENTAL=0
WORKDIR /src
COPY . .
RUN cargo build --release --locked -p vm-daemon -p devflow

FROM ${VM_BASE_IMAGE}
ARG GIT_SHA=unknown
ARG KEYSET_ROOT_PUBKEY=
ARG NODE_MAJOR=26
ARG NODESOURCE_KEY_FPR=6F71F525282841EEDAF851B42F59B5F99B1BE0B4
LABEL org.opencontainers.image.source="https://github.com/SCD-24/magnet" \
      org.opencontainers.image.revision="${GIT_SHA}" \
      org.opencontainers.image.title="magnet-agent-vm"
ENV DEBIAN_FRONTEND=noninteractive
RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      systemd systemd-sysv udev dbus acl passwd ca-certificates \
      xvfb xauth x11vnc xdotool chromium openbox xterm \
      xfwm4 xfce4-panel xfdesktop4 thunar xfce4-terminal xfconf librsvg2-common \
      at-spi2-core python3-pyatspi python3-xlib imagemagick xfonts-base \
      curl wget zip unzip nano git ripgrep universal-ctags iptables iproute2 libnss3-tools gpg python3-venv \
 && update-alternatives --set iptables /usr/sbin/iptables-legacy \
 && update-alternatives --set ip6tables /usr/sbin/ip6tables-legacy \
 && export GNUPGHOME="$(mktemp -d)" \
 && curl -fsSL https://deb.nodesource.com/gpgkey/nodesource-repo.gpg.key -o /tmp/nodesource.asc \
 && fpr="$(gpg --show-keys --with-colons /tmp/nodesource.asc | awk -F: '/^pub/ { p = 1; next } p && /^fpr/ { print $10; p = 0 }')" \
 && { [ "$fpr" = "$NODESOURCE_KEY_FPR" ] || { echo "NodeSource key fingerprint is '$fpr'" >&2; exit 1; }; } \
 && install -d -m 0755 /etc/apt/keyrings \
 && gpg --dearmor < /tmp/nodesource.asc > /etc/apt/keyrings/nodesource.gpg \
 && chmod 0644 /etc/apt/keyrings/nodesource.gpg \
 && rm -rf "$GNUPGHOME" /tmp/nodesource.asc \
 && printf "Types: deb\nURIs: https://deb.nodesource.com/node_${NODE_MAJOR}.x\nSuites: nodistro\nComponents: main\nSigned-By: /etc/apt/keyrings/nodesource.gpg\n" \
      > /etc/apt/sources.list.d/nodesource.sources \
 && printf 'Package: nodejs\nPin: origin deb.nodesource.com\nPin-Priority: 600\n' > /etc/apt/preferences.d/nodejs \
 && apt-mark auto gpg \
 && apt-get purge -y --auto-remove sudo \
 && rm -rf /var/lib/apt/lists/* \
 && groupadd --system --gid 19991 shared \
 && groupadd --system --gid 19990 magnet-verify \
 && useradd --system --uid 19990 --gid 19990 --no-create-home --home-dir /nonexistent --shell /usr/sbin/nologin magnet-verify \
 && mkdir -p /usr/local/libexec/magnet /run/magnet

RUN python3 -m venv /usr/local/lib/yt-dlp \
 && /usr/local/lib/yt-dlp/bin/pip install --no-cache-dir --only-binary :all: yt-dlp==2026.10.26 \
 && ln -s /usr/local/lib/yt-dlp/bin/yt-dlp /usr/local/bin/yt-dlp

RUN install -d -m 0755 /usr/local/share/magnet \
 && if [ -n "$KEYSET_ROOT_PUBKEY" ]; then \
      printf '%s' "$KEYSET_ROOT_PUBKEY" | grep -Eqx '[0-9a-fA-F]{64}' \
        || { echo 'KEYSET_ROOT_PUBKEY must be exactly 64 hex characters' >&2; exit 1; }; \
      printf '%s\n' "$KEYSET_ROOT_PUBKEY" > /usr/local/share/magnet/keyset-root.pub \
      && chown root:root /usr/local/share/magnet/keyset-root.pub \
      && chmod 0444 /usr/local/share/magnet/keyset-root.pub; \
    fi

COPY --from=build /src/target/release/vm-daemon /usr/local/bin/vm-daemon
COPY --from=build /src/target/release/devflow /usr/local/bin/devflow
COPY agent-vm/desktop-session.sh /usr/local/libexec/magnet/desktop-session
COPY agent-vm/open-browser /usr/local/bin/open-browser
COPY agent-vm/vm-daemon.service /etc/systemd/system/vm-daemon.service

RUN chmod 0755 /usr/local/libexec/magnet/desktop-session /usr/local/bin/open-browser /usr/local/bin/vm-daemon /usr/local/bin/devflow \
 && find / -xdev -type f \( -perm -4000 -o -perm -2000 \) -exec chmod a-s {} + \
 && systemctl enable vm-daemon.service

EXPOSE 4230 4231
STOPSIGNAL SIGRTMIN+3
CMD ["/sbin/init"]
