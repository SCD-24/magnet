# DEV-ONLY MinIO image, built from upstream source.
#
# Exists because the official minio/minio images were withdrawn from Docker Hub.
# This builds the unmodified upstream source (GNU AGPL-3.0, https://github.com/minio/minio)
# at a pinned release tag.
#
# To bump the release, change MINIO_RELEASE (build.args) and the image tag together
# in docker-compose.yml; the ARG default below is only a fallback.

# minio's go.mod declares `go 1.24.0` (toolchain go1.24.8).
FROM golang:1.27.4-alpine3.24 AS build
RUN apk add --no-cache git
ARG MINIO_RELEASE=RELEASE.2025-10-15T17-29-55Z
WORKDIR /src
RUN git clone --depth 1 --branch "$MINIO_RELEASE" https://github.com/minio/minio.git .
# Mirrors the upstream Makefile (`build` + `hotfix-vars`): gen-ldflags.go takes the
# release timestamp (RELEASE.2025-10-15T17-29-55Z -> 2025-10-15T17:29:55Z) and
# MINIO_RELEASE=RELEASE as the prefix, so `minio --version` reports the release tag
# rather than DEVELOPMENT.<commit time>.
RUN VERSION="$(echo "${MINIO_RELEASE#RELEASE.}" \
      | sed 's#^\([0-9-]*\)T\([0-9]*\)-\([0-9]*\)-\([0-9]*\)Z$#\1T\2:\3:\4Z#')" \
 && LDFLAGS="$(MINIO_RELEASE=RELEASE go run buildscripts/gen-ldflags.go "$VERSION")" \
 && CGO_ENABLED=0 go build -tags kqueue -trimpath -ldflags "$LDFLAGS" -o /out/minio .

# The `mc` client, also built from upstream source (GNU AGPL-3.0, https://github.com/minio/mc),
# is used by infra/minio/bootstrap-buckets.sh to create the dev buckets (e.g. magnet-shared).
FROM golang:1.27.4-alpine3.24 AS mc-build
RUN apk add --no-cache git
ARG MC_RELEASE=RELEASE.2024-11-21T17-21-54Z
WORKDIR /src
RUN git clone --depth 1 --branch "$MC_RELEASE" https://github.com/minio/mc.git .
RUN CGO_ENABLED=0 go build -trimpath -o /out/mc .

FROM alpine:3.24
RUN apk add --no-cache ca-certificates
COPY --from=build /out/minio /usr/bin/minio
COPY --from=mc-build /out/mc /usr/bin/mc
EXPOSE 9000 9001
ENTRYPOINT ["minio"]
