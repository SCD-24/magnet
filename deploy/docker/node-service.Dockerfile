# syntax=docker/dockerfile:1
# Node service image. Build from the repo root:
#   docker build -f deploy/docker/node-service.Dockerfile --build-arg SERVICE=platform-api .
# Base image is pinned by digest; refresh it deliberately (override with --build-arg NODE_IMAGE=...).
ARG NODE_IMAGE=node:22-bookworm-slim@sha256:c3de60bf2f9dd0ac6370e6117950ff62d6e339527e7472301c9c78a017978392

FROM ${NODE_IMAGE} AS build
ARG SERVICE
ENV PNPM_HOME=/pnpm PATH=/pnpm:$PATH
RUN corepack enable && corepack prepare pnpm@9.15.0 --activate
WORKDIR /app
# Dependency layer: `pnpm fetch` needs only the lockfile, so the store is cached until it changes.
# A plain layer (not a cache mount) so the store is exported with the layer cache.
ENV npm_config_store_dir=/pnpm/store
COPY pnpm-lock.yaml pnpm-workspace.yaml ./
RUN pnpm fetch
COPY . .
RUN test -n "${SERVICE}" \
 && pnpm install --offline --frozen-lockfile --filter . --filter "@magnet/${SERVICE}..." \
 && pnpm --filter "@magnet/${SERVICE}..." build \
 && pnpm --filter "@magnet/${SERVICE}" deploy --prod /out \
 && rm -rf /out/dist \
 && cp -r "services/${SERVICE}/dist" /out/dist

FROM ${NODE_IMAGE}
ARG GIT_SHA=unknown
ARG SERVICE
LABEL org.opencontainers.image.source="https://github.com/SCD-24/magnet" \
      org.opencontainers.image.revision="${GIT_SHA}" \
      org.opencontainers.image.title="magnet-${SERVICE}"
RUN useradd --uid 10001 --no-create-home --shell /usr/sbin/nologin app
WORKDIR /app
COPY --from=build --chown=10001:10001 /out ./
USER 10001:10001
CMD ["node", "dist/main.js"]
