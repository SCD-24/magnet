import { readFileSync } from 'node:fs';
import { z } from 'zod';

/** The client-certificate files a Temporal client presents to the frontend (all three or none). */
export const TEMPORAL_TLS_KEYS = [
  'TEMPORAL_TLS_CERT',
  'TEMPORAL_TLS_KEY',
  'TEMPORAL_TLS_CA',
] as const;

/** An empty value counts as unset (Helm renders no empty env, Compose may pass one). */
const unsetWhenEmpty = z.preprocess(
  (v) => (v === '' ? undefined : v),
  z.string().min(1).optional(),
);

/**
 * Zod shape of the Temporal client TLS environment (#906): spread it into a service's env object.
 * TEMPORAL_TLS_CERT, TEMPORAL_TLS_KEY and TEMPORAL_TLS_CA are PEM file paths; TEMPORAL_TLS_SERVER_NAME
 * overrides the name the frontend certificate is checked against.
 */
export const temporalTlsShape = {
  TEMPORAL_TLS_CERT: unsetWhenEmpty,
  TEMPORAL_TLS_KEY: unsetWhenEmpty,
  TEMPORAL_TLS_CA: unsetWhenEmpty,
  TEMPORAL_TLS_SERVER_NAME: unsetWhenEmpty,
};

/** The parsed Temporal client TLS environment. */
export interface TemporalTlsConfig {
  TEMPORAL_TLS_CERT?: string | undefined;
  TEMPORAL_TLS_KEY?: string | undefined;
  TEMPORAL_TLS_CA?: string | undefined;
  TEMPORAL_TLS_SERVER_NAME?: string | undefined;
}

/** Options for the `tls` field of a Temporal `Connection` / `NativeConnection`. */
export interface TemporalTlsOptions {
  serverRootCACertificate: Buffer;
  clientCertPair: { crt: Buffer; key: Buffer };
  serverNameOverride?: string;
}

/**
 * Names of the unset TEMPORAL_TLS_* files when they are only partly set; empty when all three or
 * none are set.
 * @param env - parsed environment.
 * @returns the missing key names.
 */
export function partialTemporalTls(env: TemporalTlsConfig): string[] {
  const unset = TEMPORAL_TLS_KEYS.filter((key) => env[key] === undefined);
  return unset.length === TEMPORAL_TLS_KEYS.length ? [] : unset;
}

/**
 * zod superRefine step: a half-configured client certificate is a mistake, not a choice, so it is
 * refused in every environment. Also refuses a server name without the certificate files.
 * @param env - parsed environment.
 * @param ctx - zod refinement context.
 */
export function refineTemporalTls(env: TemporalTlsConfig, ctx: z.RefinementCtx): void {
  for (const key of partialTemporalTls(env)) {
    ctx.addIssue({
      code: 'custom',
      path: [key],
      message:
        'TEMPORAL_TLS_CERT, TEMPORAL_TLS_KEY and TEMPORAL_TLS_CA must be set together (all three or none)',
    });
  }
  if (
    env.TEMPORAL_TLS_SERVER_NAME !== undefined &&
    TEMPORAL_TLS_KEYS.every((key) => env[key] === undefined)
  ) {
    ctx.addIssue({
      code: 'custom',
      path: ['TEMPORAL_TLS_SERVER_NAME'],
      message:
        'TEMPORAL_TLS_SERVER_NAME requires TEMPORAL_TLS_CERT, TEMPORAL_TLS_KEY and TEMPORAL_TLS_CA',
    });
  }
}

/**
 * Connection options for a Temporal `Connection.connect` / `NativeConnection.connect`: the frontend
 * address plus mTLS (client certificate) when TEMPORAL_TLS_* is set (#906). Unset means plaintext,
 * which only dev and Compose use.
 * @param config - parsed environment with TEMPORAL_ADDRESS and TEMPORAL_TLS_*.
 * @returns the options to pass to the connection.
 * @throws Error when a certificate file cannot be read.
 */
export function temporalConnectOptions(config: TemporalTlsConfig & { TEMPORAL_ADDRESS: string }): {
  address: string;
  tls?: TemporalTlsOptions;
} {
  const tls = readTemporalTls(config);
  return { address: config.TEMPORAL_ADDRESS, ...(tls === undefined ? {} : { tls }) };
}

/**
 * Read the Temporal client certificate, key and CA from the configured files.
 * @param config - parsed TEMPORAL_TLS_* environment.
 * @returns the `tls` option for a Temporal connection, or undefined (plaintext, dev only) when unset.
 * @throws Error when a file cannot be read.
 */
export function readTemporalTls(config: TemporalTlsConfig): TemporalTlsOptions | undefined {
  const { TEMPORAL_TLS_CERT: cert, TEMPORAL_TLS_KEY: key, TEMPORAL_TLS_CA: ca } = config;
  if (cert === undefined || key === undefined || ca === undefined) return undefined;
  const options: TemporalTlsOptions = {
    serverRootCACertificate: readFileSync(ca),
    clientCertPair: { crt: readFileSync(cert), key: readFileSync(key) },
  };
  if (config.TEMPORAL_TLS_SERVER_NAME !== undefined) {
    options.serverNameOverride = config.TEMPORAL_TLS_SERVER_NAME;
  }
  return options;
}
