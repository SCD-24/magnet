import { z } from 'zod';

/**
 * Contract amendment 2: the error body for every HTTP route.
 * Extra detail fields (e.g. `fields`, `agent`) are allowed and preserved.
 */
export const ApiErrorBody = z
  .object({ code: z.string().regex(/^[a-z][a-z0-9_]*$/), message: z.string() })
  .passthrough();

/** Inferred type of {@link ApiErrorBody}. */
export type ApiErrorBody = z.infer<typeof ApiErrorBody>;
