# syntax=docker/dockerfile:1
# Migrator / db-bootstrap image: runs db/migrations and the idempotent role/db
# bootstrap script. Base image is digest-pinned; refresh the digest via
# `docker buildx imagetools inspect node:22-bookworm-slim`.
ARG NODE_IMAGE=node:22-bookworm-slim@sha256:e9f565d32859f0cbfb52125eafe8be39390f24dac302dc3cdf566e8ba3ab21ee

FROM ${NODE_IMAGE} AS deps
ENV PNPM_HOME=/pnpm PATH=/pnpm:$PATH
RUN corepack enable && corepack prepare pnpm@12.18.0 --activate
WORKDIR /app
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY packages/db/package.json packages/db/package.json
COPY packages/service-kit/package.json packages/service-kit/package.json
# `--filter .` pulls the root project so tsx (a root devDependency) is installed.
RUN pnpm install --frozen-lockfile --filter '@magnet/db...' --filter .

FROM ${NODE_IMAGE}
ARG GIT_SHA=unknown
LABEL org.opencontainers.image.source="https://github.com/SCD-24/magnet" \
      org.opencontainers.image.revision="${GIT_SHA}"
ENV NODE_ENV=production PNPM_HOME=/pnpm PATH=/pnpm:$PATH
RUN apt-get update \
 && apt-get install -y --no-install-recommends postgresql-client \
 && rm -rf /var/lib/apt/lists/* \
 && corepack enable && corepack prepare pnpm@12.18.0 --activate \
 && useradd --uid 10001 --no-create-home --shell /usr/sbin/nologin migrator
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY --from=deps /app/packages/db/node_modules ./packages/db/node_modules
COPY --from=deps /app/packages/service-kit/node_modules ./packages/service-kit/node_modules
COPY package.json pnpm-workspace.yaml ./
COPY packages/db ./packages/db
COPY packages/service-kit ./packages/service-kit
COPY db/migrations ./db/migrations
COPY infra/postgres/init/01-databases.sh ./infra/postgres/init/01-databases.sh
USER 10001:10001
CMD ["node_modules/.bin/tsx", "--conditions=development", "packages/db/src/migrate.ts"]
