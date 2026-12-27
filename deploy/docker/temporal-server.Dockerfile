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
COPY THIRD_PARTY.md /licenses/
