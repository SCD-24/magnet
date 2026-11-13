# DEV-ONLY image for the Compose `tls-init` one-shot (deploy/compose/services.generated.yml).
#
# Runs scripts/dev-tls-init.mjs, which needs `openssl` and the `yaml` package. The repo's scripts/
# and deploy/services.yaml are bind-mounted at /opt/tls-init, so this image holds only the tools.
# If you change the tag, change TLS_INIT_IMAGE in scripts/gen-deploy.mjs with it.
FROM node:24-alpine@sha256:116b800c3754b440ee0aa3ed2f20f5bf3d99a554bfd9adeea09ea8017f6e85f5
RUN apk add --no-cache openssl
WORKDIR /opt/tls-init
RUN npm install --no-save --no-package-lock --omit=dev yaml@2
ENTRYPOINT ["node", "scripts/dev-tls-init.mjs", "deploy/services.yaml", "/tls"]
