# syntax=docker/dockerfile:1
# Node service image. Build from the repo root:
#   docker build -f deploy/docker/node-service.Dockerfile --build-arg SERVICE=platform-api .
# Base image is pinned by digest; refresh it deliberately (override with --build-arg NODE_IMAGE=...).
# Build context is narrowed by node-service.Dockerfile.dockerignore (replaces the root .dockerignore).
#
# Single build: the whole Node workspace (packages/* and services/*) is installed and built once in
# the `node-workspace` stage; `build` only runs `pnpm deploy` for one service. No stage up to and
# including `node-workspace` references ARG SERVICE, so every Node service shares them.
# `docker buildx bake` (deploy/ci/list-images.mjs --bake) builds `node-workspace` as its own target and
# hands it to every Node image as the named context `node-workspace-ext` by setting NODE_WORKSPACE.
# A named context cannot override a stage of the same name, hence the indirection (default: local stage).
ARG NODE_IMAGE=node:24-bookworm-slim@sha256:dc26ae92c9fb15cf6b1d63e20f0944b2efe0f115b20e00be48fb23fceb061c54
ARG NODE_WORKSPACE=node-workspace

FROM ${NODE_IMAGE} AS base
ENV PNPM_HOME=/pnpm PATH=/pnpm:$PATH
RUN corepack enable && corepack prepare pnpm@12.18.0 --activate
WORKDIR /app
# Dependency layer: `pnpm fetch` needs only the lockfile, so the store is cached until it changes.
# A plain layer (not a cache mount) so the store is exported with the layer cache.
ENV pnpm_config_store_dir=/pnpm/store
COPY pnpm-lock.yaml pnpm-workspace.yaml ./
RUN pnpm fetch

FROM base AS node-workspace
COPY . .
RUN pnpm install --offline --frozen-lockfile \
 && pnpm --filter "./packages/*" --filter "./services/*" build

FROM ${NODE_WORKSPACE} AS workspace-in

FROM workspace-in AS build
ENV PNPM_HOME=/pnpm PATH=/pnpm:$PATH pnpm_config_store_dir=/pnpm/store
WORKDIR /app
ARG SERVICE
RUN test -n "${SERVICE}" \
 && pnpm --filter "@magnet/${SERVICE}" deploy --legacy --prod /out \
 && rm -rf /out/dist \
 && cp -r "services/${SERVICE}/dist" /out/dist

FROM ${NODE_IMAGE}
ARG GIT_SHA=unknown
ARG BUILT_AT=
ARG SERVICE
LABEL org.opencontainers.image.source="https://github.com/SCD-24/magnet" \
      org.opencontainers.image.revision="${GIT_SHA}" \
      org.opencontainers.image.title="magnet-${SERVICE}"
ENV MAGNET_VERSION=$GIT_SHA
ENV MAGNET_BUILT_AT=$BUILT_AT
RUN useradd --uid 10001 --no-create-home --shell /usr/sbin/nologin app
WORKDIR /app
COPY --from=build --chown=10001:10001 /out ./
USER 10001:10001
CMD ["node", "dist/main.js"]
