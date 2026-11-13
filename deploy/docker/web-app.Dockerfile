# syntax=docker/dockerfile:1
# Web app image (Vite build served by unprivileged nginx on 5173). Build from the repo root:
#   docker build -f deploy/docker/web-app.Dockerfile --build-arg VITE_OIDC_ISSUER=... .
# Build context is narrowed by web-app.Dockerfile.dockerignore (replaces the root .dockerignore).
# VITE_* values are public client configuration baked into the bundle; never pass secrets.
# Base images are pinned by digest; refresh deliberately (override with NODE_IMAGE / NGINX_IMAGE).
ARG NODE_IMAGE=node:22-bookworm-slim@sha256:e9f565d32859f0cbfb52125eafe8be39390f24dac302dc3cdf566e8ba3ab21ee
ARG NGINX_IMAGE=nginxinc/nginx-unprivileged:1.30-trixie@sha256:ec0f7ecb1fbd84959ac114e65fb36074ffc97d4d51db0f18ee925162d889dcef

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
RUN corepack enable && corepack prepare pnpm@12.18.0 --activate
WORKDIR /app
# Dependency layer: `pnpm fetch` needs only the lockfile, so the store is cached until it changes.
# A plain layer (not a cache mount) so the store is exported with the layer cache.
ENV pnpm_config_store_dir=/pnpm/store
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
