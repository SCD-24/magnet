# syntax=docker/dockerfile:1
# Web app image (Vite build served by unprivileged nginx on 5173). Build from the repo root:
#   docker build -f deploy/docker/web-app.Dockerfile --build-arg VITE_OIDC_ISSUER=... .
# Build context is narrowed by web-app.Dockerfile.dockerignore (replaces the root .dockerignore).
# VITE_* values are public client configuration baked into the bundle; never pass secrets.
# Base images are pinned by digest; refresh deliberately (override with NODE_IMAGE / NGINX_IMAGE).
ARG NODE_IMAGE=node:24-bookworm-slim@sha256:dc26ae92c9fb15cf6b1d63e20f0944b2efe0f115b20e00be48fb23fceb061c54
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

# Content-Security-Policy for the nginx stage. connect-src lists the origins of the API, WebSocket,
# event-ingestion and OIDC issuer build args; an empty or unparsable arg adds nothing ('self' only).
# deploy/ is in web-app.Dockerfile.dockerignore, so the generator is inlined here.
COPY <<'CSPGEN' /app/csp-gen.mjs
import { writeFileSync } from 'node:fs';
const origin = (v) => {
  try {
    const o = new URL(v ?? '').origin;
    return o === 'null' ? '' : o;
  } catch {
    return '';
  }
};
const urls = [
  process.env.VITE_PLATFORM_API_URL,
  process.env.VITE_PLATFORM_WS_URL,
  process.env.VITE_EVENT_INGESTION_URL,
  process.env.VITE_OIDC_ISSUER,
];
const connect = [...new Set(urls.map(origin).filter(Boolean))];
const csp = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' blob: data:",
  "font-src 'self'",
  ["connect-src 'self'", ...connect].join(' '),
  "object-src 'self' blob:",
  "worker-src 'self'",
  "frame-src blob:",
  "frame-ancestors 'none'",
  "base-uri 'self'",
  "form-action 'self'",
].join('; ');
writeFileSync('/app/csp.conf', `add_header Content-Security-Policy "${csp}" always;\n`);
CSPGEN
RUN node /app/csp-gen.mjs && cat /app/csp.conf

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
  # add_header in a location drops the server-level ones, so every location includes the snippets.
  location = /healthz.json {
    include /etc/nginx/csp.conf;
    include /etc/nginx/security-headers.conf;
    add_header Cache-Control no-store;
  }
  location / {
    include /etc/nginx/csp.conf;
    include /etc/nginx/security-headers.conf;
    try_files $uri $uri/ /index.html;
  }
}
EOF
COPY <<'EOF' /etc/nginx/security-headers.conf
add_header X-Frame-Options "DENY" always;
add_header X-Content-Type-Options "nosniff" always;
add_header Referrer-Policy "strict-origin-when-cross-origin" always;
EOF
COPY --from=build /app/csp.conf /etc/nginx/csp.conf
COPY --from=build /app/apps/web-app/dist /usr/share/nginx/html
EXPOSE 5173
USER 101
