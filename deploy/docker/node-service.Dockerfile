# syntax=docker/dockerfile:1
ARG NODE_IMAGE=node:24-bookworm-slim@sha256:dc26ae92c9fb15cf6b1d63e20f0944b2efe0f115b20e00be48fb23fceb061c54
ARG NODE_WORKSPACE=node-workspace

FROM ${NODE_IMAGE} AS base
ENV PNPM_HOME=/pnpm PATH=/pnpm:$PATH
RUN corepack enable && corepack prepare pnpm@12.18.0 --activate
WORKDIR /app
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
COPY THIRD_PARTY.md /licenses/
USER 10001:10001
CMD ["node", "dist/main.js"]
