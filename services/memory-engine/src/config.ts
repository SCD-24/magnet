import { z } from 'zod';

/** Default HTTP port for memory-engine. */
export const DEFAULT_PORT = 4080;

/** Default gRPC port for memory-engine. */
export const DEFAULT_GRPC_PORT = 4103;

/** Default pause between brain job runs: 0, the loop is off unless set (as in deploy). */
export const DEFAULT_BRAIN_JOB_INTERVAL_MS = 0;

const TLS_KEYS = ['GRPC_TLS_CERT', 'GRPC_TLS_KEY', 'GRPC_TLS_CA'] as const;

/** Environment schema for memory-engine. */
export const configSchema = z
  .object({
    PORT: z.coerce.number().int().min(0).default(DEFAULT_PORT),
    GRPC_PORT: z.coerce.number().int().min(0).default(DEFAULT_GRPC_PORT),
    DATABASE_URL: z.string().optional(),
    GRPC_TLS_CERT: z.string().min(1).optional(),
    GRPC_TLS_KEY: z.string().min(1).optional(),
    GRPC_TLS_CA: z.string().min(1).optional(),
    LOG_LEVEL: z.string().default('info'),
    BRAIN_JOB_INTERVAL_MS: z.coerce.number().int().min(0).default(DEFAULT_BRAIN_JOB_INTERVAL_MS),
  })
  .refine(
    (c) => {
      const set = TLS_KEYS.filter((k) => c[k] !== undefined).length;
      return set === 0 || set === TLS_KEYS.length;
    },
    { message: 'GRPC_TLS_CERT, GRPC_TLS_KEY and GRPC_TLS_CA must be set together' },
  );

/** Parsed memory-engine configuration. */
export type Config = z.output<typeof configSchema>;
