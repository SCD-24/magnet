FROM node:24-alpine@sha256:116b800c3754b440ee0aa3ed2f20f5bf3d99a554bfd9adeea09ea8017f6e85f5
RUN apk add --no-cache openssl
WORKDIR /opt/tls-init
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund
ENTRYPOINT ["node", "scripts/dev-tls-init.mjs", "deploy/services.yaml", "/tls"]
