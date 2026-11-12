# syntax=docker/dockerfile:1
# Web app image (Vite build served by unprivileged nginx on 5173). Build from the repo root:
#   docker build -f deploy/docker/web-app.Dockerfile --build-arg VITE_OIDC_ISSUER=... .
# Build context is narrowed by web-app.Dockerfile.dockerignore (replaces the root .dockerignore).
# VITE_* values are public client configuration baked into the bundle; never pass secrets.
# Base images are pinned by digest; refresh deliberately (override with NODE_IMAGE / NGINX_IMAGE).
ARG NODE_IMAGE=node:22-bookworm-slim@sha256:c3de60bf2f9dd0ac6370e6117950ff62d6e339527e7472301c9c78a017978392
ARG NGINX_IMAGE=nginxinc/nginx-unprivileged:1.28-bookworm@sha256:cd33960e98e93d4d63385790ff7f8f5bf2ca95184c581b7f42ae8aea1139fbfc

FROM ${NODE_IMAGE} AS build
ARG VITE_OIDC_ISSUER
ARG VITE_OIDC_CLIENT_ID
ARG VITE_PLATFORM_API_URL
ARG VITE_PLATFORM_WS_URL
ARG VITE_EVENT_INGESTION_URL
ARG VITE_TOOL_REQUEST_URL
ARG GIT_SHA=unknown
ARG BUILT_AT=
ENV VITE_APP_VERSION=$GIT_SHA VITE_APP_BUILT_AT=$BUILT_AT
ENV PNPM_HOME=/pnpm PATH=/pnpm:$PATH
RUN corepack enable && corepack prepare pnpm@9.15.0 --activate
WORKDIR /app
# Dependency layer: `pnpm fetch` needs only the lockfile, so the store is cached until it changes.
# A plain layer (not a cache mount) so the store is exported with the layer cache.
ENV npm_config_store_dir=/pnpm/store
COPY pnpm-lock.yaml pnpm-workspace.yaml ./
RUN pnpm fetch
COPY . .
RUN pnpm install --offline --frozen-lockfile --filter . --filter "@magnet/web-app..." \
 && pnpm --filter "@magnet/web-app" build

FROM ${NGINX_IMAGE}
ARG GIT_SHA=unknown
LABEL org.opencontainers.image.source="https://github.com/SCD-24/magnet" \
      org.opencontainers.image.revision="${GIT_SHA}" \
      org.opencontainers.image.title="magnet-web-app"
COPY <<'EOF' /etc/nginx/conf.d/default.conf
server {
  listen 5173;
  root /usr/share/nginx/html;
  index index.html;
  location = /healthz.json {
    add_header Cache-Control no-store;
  }
  location / {
    try_files $uri $uri/ /index.html;
  }
}
EOF
COPY --from=build /app/apps/web-app/dist /usr/share/nginx/html
EXPOSE 5173
USER 101
