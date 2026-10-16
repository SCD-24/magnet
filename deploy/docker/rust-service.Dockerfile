# syntax=docker/dockerfile:1
# Rust service image. Build from the repo root:
#   docker build -f deploy/docker/rust-service.Dockerfile --build-arg BIN=policy-guard .
# The toolchain version matches rust-toolchain.toml.
# Base images are pinned by digest; refresh deliberately (override with RUST_IMAGE / RUNTIME_IMAGE).
# The distroless runtime has no shell or HTTP client, so no container healthcheck is defined.
ARG RUST_IMAGE=rust:1.99.0-bookworm@sha256:114c7a4425406451c2866b6aafe69fe29b1b298832db1277d411ac73c82d04d6
ARG RUNTIME_IMAGE=gcr.io/distroless/cc-debian12:nonroot@sha256:9dac0a79194e45a7da0158a9c6da57b217585af0786db3845d1f0ec1a0dd182f

FROM ${RUST_IMAGE} AS build
ARG BIN
WORKDIR /src
COPY . .
RUN test -n "${BIN}" \
 && cargo build --release --locked -p "${BIN}" \
 && cp "target/release/${BIN}" /usr/local/bin/service

FROM ${RUNTIME_IMAGE}
ARG GIT_SHA=unknown
ARG BIN
LABEL org.opencontainers.image.source="https://github.com/SCD-24/magnet" \
      org.opencontainers.image.revision="${GIT_SHA}" \
      org.opencontainers.image.title="magnet-${BIN}"
COPY --from=build /usr/local/bin/service /usr/local/bin/service
USER 65532:65532
ENTRYPOINT ["/usr/local/bin/service"]
