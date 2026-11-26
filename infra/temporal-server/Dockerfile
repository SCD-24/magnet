# Magnet Temporal server (#946): stock temporalio/server with the Magnet authorizer and claim mapper.
# Build context: this directory (docker build infra/temporal-server). Not built by CI or deployed yet:
# the chart still runs the stock image (slice 2 of #946 wires it in, audit mode first).
#
# The final stage is the stock image of the same Temporal version, so its entrypoint, config template and
# admin tools layout stay as the Helm subchart and docker-compose expect; only the server binary is replaced.
# Keep TEMPORAL_VERSION in step with go.mod (go.temporal.io/server) and docker-compose.yml.
# TODO(#946 slice 2): pin both base images by digest like the other Dockerfiles (not resolvable offline).
ARG GO_VERSION=1.26.11
ARG TEMPORAL_VERSION=1.32.2

FROM golang:${GO_VERSION}-bookworm AS build
WORKDIR /src
COPY go.mod go.sum ./
RUN go mod download
COPY . .
RUN CGO_ENABLED=0 go test ./... \
 && CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o /out/temporal-server .

FROM temporalio/server:${TEMPORAL_VERSION}
COPY --from=build /out/temporal-server /usr/local/bin/temporal-server
