# syntax=docker/dockerfile:1
# Web app image (Vite build served by unprivileged nginx on 5173). Build from the repo root:
#   docker build -f deploy/docker/web-app.Dockerfile --build-arg VITE_OIDC_ISSUER=... .
# Build context is narrowed by web-app.Dockerfile.dockerignore (replaces the root .dockerignore).
# VITE_* values are public client configuration; never pass secrets. They are read in two places:
#  - build time (build args): baked into the bundle as its defaults, and into the image's ENV defaults;
#  - container start (variables of the same names): written to /config.js (apps/web-app/src/env.ts reads it before
#    the baked values) and into the Content-Security-Policy (connect-src).
# The public prebuilt image is built with no URLs and takes them from its environment at start, so one image serves
# any host name (deploy/compose/services.generated.yml passes them from .env).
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

FROM ${NGINX_IMAGE}
ARG GIT_SHA=unknown
ARG VITE_OIDC_ISSUER
ARG VITE_OIDC_CLIENT_ID
ARG VITE_PLATFORM_API_URL
ARG VITE_PLATFORM_WS_URL
ARG VITE_EVENT_INGESTION_URL
ARG VITE_TOOL_REQUEST_URL
LABEL org.opencontainers.image.source="https://github.com/SCD-24/magnet" \
      org.opencontainers.image.revision="${GIT_SHA}" \
      org.opencontainers.image.title="magnet-web-app"
# The build args are only the defaults of the same-named variables a container is started with.
ENV VITE_OIDC_ISSUER=$VITE_OIDC_ISSUER \
    VITE_OIDC_CLIENT_ID=$VITE_OIDC_CLIENT_ID \
    VITE_PLATFORM_API_URL=$VITE_PLATFORM_API_URL \
    VITE_PLATFORM_WS_URL=$VITE_PLATFORM_WS_URL \
    VITE_EVENT_INGESTION_URL=$VITE_EVENT_INGESTION_URL \
    VITE_TOOL_REQUEST_URL=$VITE_TOOL_REQUEST_URL
COPY <<'EOF' /etc/nginx/conf.d/default.conf
server {
  listen 5173;
  root /usr/share/nginx/html;
  index index.html;
  # add_header in a location drops the server-level ones, so every location includes the snippets.
  # /tmp/magnet-config is written at start by /docker-entrypoint.d/40-magnet-config.sh. nginx does not start
  # without csp.conf, so a start that skipped the script fails closed. /tmp is the only writable path the image
  # needs (the Helm chart mounts an emptyDir there).
  location = /healthz.json {
    include /tmp/magnet-config/csp.conf;
    include /etc/nginx/security-headers.conf;
    add_header Cache-Control no-store;
  }
  location = /config.js {
    root /tmp/magnet-config;
    include /tmp/magnet-config/csp.conf;
    include /etc/nginx/security-headers.conf;
    add_header Cache-Control no-store;
  }
  location / {
    include /tmp/magnet-config/csp.conf;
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
# Start-up configuration. nginx's entrypoint runs every executable script of /docker-entrypoint.d as the
# unprivileged user before nginx. Needs only sh, grep, sed, awk and tr. Every value must be empty or match a
# strict pattern (scheme, plain host, optional port, a path of URL-safe characters: no quote, backslash, space,
# semicolon, angle bracket or line break), so a value can never leave the JSON string of config.js or the
# Content-Security-Policy header. A bad value stops the container with a message that names the variable and
# never prints the value.
COPY --chmod=0755 <<'ENTRYPOINT' /docker-entrypoint.d/40-magnet-config.sh
#!/bin/sh
set -eu
dir="${MAGNET_CONFIG_DIR:-/tmp/magnet-config}"
nl='
'
host='([A-Za-z0-9]([A-Za-z0-9.-]*[A-Za-z0-9])?|\[[0-9A-Fa-f:.]+\])(:[0-9]{1,5})?'
path='([/?][A-Za-z0-9._~/%+=&?:,-]*)?'
http_re="^https?://${host}${path}\$"
https_re="^https://${host}${path}\$"
ws_re="^wss?://${host}${path}\$"
id_re='^[A-Za-z0-9._-]{1,128}$'

# check NAME VALUE REGEX: an empty value is fine (the key is left out); anything else must match.
check() {
  [ -n "$2" ] || return 0
  case "$2" in *"$nl"*) echo "magnet-config: $1 contains a line break; not starting" >&2; exit 1 ;; esac
  printf '%s\n' "$2" | grep -Eq "$3" || { echo "magnet-config: $1 is not an acceptable value (a plain URL of the right scheme, or for the client id letters, digits . _ -); not starting" >&2; exit 1; }
}
check VITE_OIDC_ISSUER "${VITE_OIDC_ISSUER:-}" "$http_re"
check VITE_OIDC_CLIENT_ID "${VITE_OIDC_CLIENT_ID:-}" "$id_re"
check VITE_PLATFORM_API_URL "${VITE_PLATFORM_API_URL:-}" "$http_re"
check VITE_PLATFORM_WS_URL "${VITE_PLATFORM_WS_URL:-}" "$ws_re"
check VITE_EVENT_INGESTION_URL "${VITE_EVENT_INGESTION_URL:-}" "$http_re"
check VITE_TOOL_REQUEST_URL "${VITE_TOOL_REQUEST_URL:-}" "$https_re"

mkdir -p "$dir"
tmp="$(mktemp -d "$dir/.XXXXXX")"
trap 'rm -rf "$tmp"' EXIT
{
  printf 'window.__MAGNET_CONFIG__ = Object.freeze({'
  sep=''
  for name in VITE_OIDC_ISSUER VITE_OIDC_CLIENT_ID VITE_PLATFORM_API_URL VITE_PLATFORM_WS_URL VITE_EVENT_INGESTION_URL VITE_TOOL_REQUEST_URL; do
    eval "value=\${$name:-}"
    [ -z "$value" ] || { printf '%s"%s":"%s"' "$sep" "$name" "$value"; sep=','; }
  done
  printf '});\n'
} >"$tmp/config.js"
# connect-src: the origins of the API, WebSocket, event-ingestion and OIDC issuer (nothing else is fetched).
origins="$(for v in "${VITE_PLATFORM_API_URL:-}" "${VITE_PLATFORM_WS_URL:-}" "${VITE_EVENT_INGESTION_URL:-}" "${VITE_OIDC_ISSUER:-}"; do
  [ -z "$v" ] || printf '%s\n' "$v" | sed -E 's#^([A-Za-z]+://[^/?]+).*#\1#'
done | awk '!seen[$0]++' | tr '\n' ' ')"
csp="default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' blob: data:; font-src 'self'; connect-src 'self' ${origins}"
csp="${csp% }; object-src 'self' blob:; worker-src 'self'; frame-src blob:; frame-ancestors 'none'; base-uri 'self'; form-action 'self'"
printf 'add_header Content-Security-Policy "%s" always;\n' "$csp" >"$tmp/csp.conf"
chmod 644 "$tmp/config.js" "$tmp/csp.conf"
mv -f "$tmp/config.js" "$dir/config.js"
mv -f "$tmp/csp.conf" "$dir/csp.conf"
ENTRYPOINT
COPY --from=build /app/apps/web-app/dist /usr/share/nginx/html
EXPOSE 5173
USER 101
