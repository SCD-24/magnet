# DEV-ONLY MinIO image, built from upstream source.
#
# Exists because the official minio/minio images were withdrawn from Docker Hub.
# This builds the unmodified upstream source (GNU AGPL-3.0, https://github.com/minio/minio)
# at a pinned release tag.
#
# To bump the release, change MINIO_RELEASE (build.args) and the image tag together
# in docker-compose.yml; the ARG default below is only a fallback.

# minio's go.mod declares `go 1.23` (no toolchain line).
FROM golang:1.23.4-alpine AS build
RUN apk add --no-cache git
ARG MINIO_RELEASE=RELEASE.2024-12-18T13-15-44Z
WORKDIR /src
RUN git clone --depth 1 --branch "$MINIO_RELEASE" https://github.com/minio/minio.git .
# Mirrors the upstream Makefile (`build` + `hotfix-vars`): gen-ldflags.go takes the
# release timestamp (RELEASE.2024-12-18T13-15-44Z -> 2024-12-18T13:15:44Z) and
# MINIO_RELEASE=RELEASE as the prefix, so `minio --version` reports the release tag
# rather than DEVELOPMENT.<commit time>.
RUN VERSION="$(echo "${MINIO_RELEASE#RELEASE.}" \
      | sed 's#^\([0-9-]*\)T\([0-9]*\)-\([0-9]*\)-\([0-9]*\)Z$#\1T\2:\3:\4Z#')" \
 && LDFLAGS="$(MINIO_RELEASE=RELEASE go run buildscripts/gen-ldflags.go "$VERSION")" \
 && CGO_ENABLED=0 go build -tags kqueue -trimpath -ldflags "$LDFLAGS" -o /out/minio .

FROM alpine:3.20
RUN apk add --no-cache ca-certificates
COPY --from=build /out/minio /usr/bin/minio
EXPOSE 9000 9001
ENTRYPOINT ["minio"]
