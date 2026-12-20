import { readFileSync } from 'node:fs';
import { z } from 'zod';

export const TEMPORAL_TLS_KEYS = [
  'TEMPORAL_TLS_CERT',
  'TEMPORAL_TLS_KEY',
  'TEMPORAL_TLS_CA',
] as const;

const unsetWhenEmpty = z.preprocess(
  (v) => (v === '' ? undefined : v),
  z.string().min(1).optional(),
);

export const temporalTlsShape = {
  TEMPORAL_TLS_CERT: unsetWhenEmpty,
  TEMPORAL_TLS_KEY: unsetWhenEmpty,
  TEMPORAL_TLS_CA: unsetWhenEmpty,
  TEMPORAL_TLS_SERVER_NAME: unsetWhenEmpty,
};

export interface TemporalTlsConfig {
  TEMPORAL_TLS_CERT?: string | undefined;
  TEMPORAL_TLS_KEY?: string | undefined;
  TEMPORAL_TLS_CA?: string | undefined;
  TEMPORAL_TLS_SERVER_NAME?: string | undefined;
}

export interface TemporalTlsOptions {
  serverRootCACertificate: Buffer;
  clientCertPair: { crt: Buffer; key: Buffer };
  serverNameOverride?: string;
}

export function partialTemporalTls(env: TemporalTlsConfig): string[] {
  const unset = TEMPORAL_TLS_KEYS.filter((key) => env[key] === undefined);
  return unset.length === TEMPORAL_TLS_KEYS.length ? [] : unset;
}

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

export function temporalConnectOptions(config: TemporalTlsConfig & { TEMPORAL_ADDRESS: string }): {
  address: string;
  tls?: TemporalTlsOptions;
} {
  const tls = readTemporalTls(config);
  return { address: config.TEMPORAL_ADDRESS, ...(tls === undefined ? {} : { tls }) };
}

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
