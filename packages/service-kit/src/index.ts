export { loadConfig } from './config.js';
export { createLogger } from './logger.js';
export type { Logger } from './logger.js';
export { startHealthServer } from './health.js';
export type { HealthServer, HealthServerOptions } from './health.js';
export { insecureDevAuthEnabled } from './insecure-dev-auth.js';
/** Startup check of gRPC peer URLs: http:// warns, and is refused when NODE_ENV is production. */
export { checkPeerUrls } from './peer-url.js';
/** Admin-ness derived per call from a verified email and MAGNET_ADMIN_EMAILS; never stored. */
export { isAdminEmail, parseAdminEmails } from './admin-email.js';
/** Start a gRPC (HTTP/2) server; mTLS when configured, h2c only with MAGNET_INSECURE_DEV_AUTH=1. */
export {
  startGrpcServer,
  requireCaller,
  peerSpiffeId,
  spiffeId,
  readGrpcTls,
  invalidArgument,
} from './grpc.js';
export type { GrpcServer, GrpcServerOptions, GrpcTlsOptions } from './grpc.js';
/** Temporal client mTLS (#906): TEMPORAL_TLS_* env schema, refinement and file reader. */
export {
  TEMPORAL_TLS_KEYS,
  temporalTlsShape,
  partialTemporalTls,
  refineTemporalTls,
  readTemporalTls,
  temporalConnectOptions,
} from './temporal-tls.js';
export type { TemporalTlsConfig, TemporalTlsOptions } from './temporal-tls.js';
/** Service entrypoint helpers: run-as-main with graceful shutdown, and startup-failure cleanup. */
export { runAsMain, cleanupThenThrow } from './main.js';
/** HTTP server with /healthz plus JSON/CORS helpers. */
export {
  startHttpServer,
  readJsonBody,
  readJsonOr413,
  HTTP_PAYLOAD_TOO_LARGE,
  sendJson,
  sendError,
  applyCors,
  BodyTooLargeError,
  httpPeerSpiffeId,
  requireHttpCaller,
} from './http.js';
export type { HttpServer, HttpServerOptions, HttpTlsOptions } from './http.js';
/** OIDC bearer-token verification. */
export { createBearerVerifier, AuthError } from './oidc.js';
export type {
  AuthErrorReason,
  BearerVerifier,
  BearerVerifierOptions,
  VerifiedIdentity,
} from './oidc.js';
/** Typed gRPC client over HTTP/2 with optional mTLS. */
export { createGrpcClient } from './grpc-client.js';
export type { GrpcClientOptions } from './grpc-client.js';
/** Offline license key verifier (#977): Ed25519 compact JWS, pinned algorithm, embedded keys by `kid`. */
export {
  verifyLicenseKey,
  computeLicenseStatus,
  normalizeLicenseKey,
  LICENSE_KEY_TYP,
  LICENSE_KEY_MAX_CHARS,
  LICENSE_GRACE_DAYS,
  LICENSE_TRIAL_DAYS,
} from './license.js';
export type {
  LicenseClaims,
  LicenseKeyFailure,
  LicenseKeyResult,
  LicenseState,
  LicenseStatus,
  VerifyLicenseKeyOptions,
} from './license.js';
