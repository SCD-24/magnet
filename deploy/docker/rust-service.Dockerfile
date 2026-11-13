# syntax=docker/dockerfile:1
# Rust service image. Build from the repo root:
#   docker build -f deploy/docker/rust-service.Dockerfile --build-arg BIN=policy-guard .
# The toolchain version matches rust-toolchain.toml.
# Build context is narrowed by rust-service.Dockerfile.dockerignore (allowlist; list new Cargo members there).
# Base images are pinned by digest; refresh deliberately (override with RUST_IMAGE / RUNTIME_IMAGE).
# The distroless runtime has no shell or HTTP client, so no container healthcheck is defined.
#
# Single compile (cargo-chef): the whole workspace is built exactly once, in the `build` stage, and
# the `rust-bins` stage holds only the resulting binaries. Third-party dependencies are compiled in
# `cook` from a source-independent recipe, so they are rebuilt only when Cargo.toml/Cargo.lock
# change. `cook` and `build` use the same flags (--release --locked --workspace, no -p) so cargo's
# feature resolution matches and `build` reuses the cooked dependencies. None of the stages up to
# `rust-bins` reference ARG BIN, so a plain `docker build` of any Rust service shares them.
#
# `docker buildx bake` (deploy/ci/list-images.mjs --bake) builds `rust-bins` once as its own target and
# hands it to every Rust image as the named context `rust-bins-ext` by setting RUST_BINS=rust-bins-ext.
# A named context cannot override a stage of the same name, hence the RUST_BINS indirection: by
# default it names the local `rust-bins` stage, so a standalone build compiles in-place.
ARG RUST_IMAGE=rust:1.100.0-bookworm@sha256:ade39a710ef85f3506cffcfec3e8a24ba090badef1dff2fb798f71d878833fea
ARG RUNTIME_IMAGE=gcr.io/distroless/cc-debian12:nonroot@sha256:9dac0a79194e45a7da0158a9c6da57b217585af0786db3845d1f0ec1a0dd182f
ARG RUST_BINS=rust-bins
ARG DEBIAN_IMAGE=debian:12-slim@sha256:734a72b3d6142a71993b4bc580ca01d8ca687f77a2c422d96a961d3376b179bc

FROM ${RUST_IMAGE} AS chef
ENV CARGO_INCREMENTAL=0
RUN cargo install --locked --version 0.1.78 cargo-chef
WORKDIR /src

FROM chef AS planner
COPY . .
# cargo-chef's recipe lists every target Cargo finds, and Cargo auto-discovers tests/*.rs and tests/*/main.rs.
# An unnamed test file would change the recipe, and miss the cook layer, with no dependency change. So drop
# each test file that no [[test]] path names, before prepare. This stage only writes recipe.json; `build`
# still copies and compiles every test source.
RUN keep="$(mktemp)" \
 && for m in $(find . -name Cargo.toml); do \
      awk -v d="$(dirname "$m")" '/^\[\[test\]\]/{t=1; next} /^\[/{t=0} t && /^[[:space:]]*path[[:space:]]*=/{gsub(/.*=[[:space:]]*"|"[[:space:]]*$/, ""); print d "/" $0}' "$m"; \
    done > "$keep" \
 && find . -path '*/tests/*' -type f | while read -r f; do grep -qxF "$f" "$keep" || rm -f "$f"; done \
 && rm -f "$keep" \
 && cargo chef prepare --recipe-path recipe.json

FROM chef AS cook
COPY --from=planner /src/recipe.json recipe.json
RUN cargo chef cook --release --locked --workspace --recipe-path recipe.json

FROM cook AS build
COPY . .
RUN cargo build --release --locked --workspace

FROM scratch AS rust-bins
COPY --from=build /src/target/release/policy-guard /src/target/release/egress-proxy /src/target/release/oauth-broker /src/target/release/vm-daemon /src/target/release/computer-runtime /

FROM ${RUST_BINS} AS bins-in

FROM ${DEBIAN_IMAGE} AS computer-runtime-firecracker
ARG GIT_SHA=unknown
ARG BIN
LABEL org.opencontainers.image.source="https://github.com/SCD-24/magnet" \
      org.opencontainers.image.revision="${GIT_SHA}" \
      org.opencontainers.image.title="magnet-${BIN}"
RUN apt-get update \
 && apt-get install -y --no-install-recommends e2fsprogs iproute2 \
 && rm -rf /var/lib/apt/lists/*
COPY --from=bins-in /${BIN} /usr/local/bin/service
USER 0:0
ENTRYPOINT ["/usr/local/bin/service"]

FROM ${RUNTIME_IMAGE}
ARG GIT_SHA=unknown
ARG BIN
LABEL org.opencontainers.image.source="https://github.com/SCD-24/magnet" \
      org.opencontainers.image.revision="${GIT_SHA}" \
      org.opencontainers.image.title="magnet-${BIN}"
COPY --from=bins-in /${BIN} /usr/local/bin/service
USER 65532:65532
ENTRYPOINT ["/usr/local/bin/service"]
