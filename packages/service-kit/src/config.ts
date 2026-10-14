import type { ZodTypeAny, z } from 'zod';

/**
 * Parse environment variables with a zod schema.
 * @param schema - zod schema describing the expected environment.
 * @param env - environment source, defaults to process.env.
 * @returns the parsed schema output.
 * @throws Error naming every invalid key.
 */
export function loadConfig<S extends ZodTypeAny>(
  schema: S,
  env: Record<string, string | undefined> = process.env,
): z.output<S> {
  const result = schema.safeParse(env);
  if (result.success) {
    return result.data;
  }
  const details = result.error.issues
    .map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`)
    .join('; ');
  throw new Error(`Invalid configuration: ${details}`);
}
