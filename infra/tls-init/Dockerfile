# DEV-ONLY image for the Compose `tls-init` one-shot (deploy/compose/services.generated.yml).
#
# Runs scripts/dev-tls-init.mjs, which needs `openssl` and the `yaml` package. The repo's scripts/
# and deploy/services.yaml are bind-mounted at /opt/tls-init, so this image holds only the tools.
# If you change the tag, change TLS_INIT_IMAGE in scripts/gen-deploy.mjs with it.
FROM node:22-alpine
RUN apk add --no-cache openssl
WORKDIR /opt/tls-init
RUN npm install --no-save --no-package-lock --omit=dev yaml@2
ENTRYPOINT ["node", "scripts/dev-tls-init.mjs", "deploy/services.yaml", "/tls"]
