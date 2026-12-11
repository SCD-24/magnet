# Magnet Temporal server (#946): stock temporalio/server with the Magnet authorizer and claim mapper.
# Build context: the repository root (docker build -f deploy/docker/temporal-server.Dockerfile .); the per-Dockerfile
# ignore file lets only infra/temporal-server into the context. CI builds it (deploy.yml matrix, kind smoke bake) and
# the Helm overlays run it as the Temporal server image (temporal.server.image).
#
# The final stage is the stock image of the same Temporal version, so its entrypoint, config template and
# admin tools layout stay as the Helm subchart and docker-compose expect; only the server binary is replaced.
# Keep TEMPORAL_VERSION in step with go.mod (go.temporal.io/server), docker-compose.yml and the subchart's
# server.image.tag. Both base images are pinned by digest (multi-arch index digests; golang resolved 2026-11-26, temporalio/server 2026-12-11);
# bump the tag and the digest together.
ARG GO_VERSION=1.26.11
ARG TEMPORAL_VERSION=1.32.3

FROM golang:${GO_VERSION}-bookworm@sha256:ea47ee45f1284d60f9cc09cb2c3bb4f508c256b640bd8bb30342ff13d1adcb52 AS build
WORKDIR /src
COPY infra/temporal-server/go.mod infra/temporal-server/go.sum ./
RUN go mod download
COPY infra/temporal-server/ ./
RUN CGO_ENABLED=0 go test ./... \
 && CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o /out/temporal-server .

FROM temporalio/server:${TEMPORAL_VERSION}@sha256:58396de462cc6bba5fc9590412ca1a1e7a112f2a1ae048b1db93b0ca5d8aa3a3
COPY --from=build /out/temporal-server /usr/local/bin/temporal-server
