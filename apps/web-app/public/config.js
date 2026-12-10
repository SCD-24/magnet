// Runtime configuration. A container replaces this file at start (deploy/docker/web-app.Dockerfile) with
// window.__MAGNET_CONFIG__ = {...} holding the VITE_* URLs of that install. Empty here: the values baked into the
// bundle at build time are used (local development, a build from source). Static file so the CSP stays script-src 'self'.
