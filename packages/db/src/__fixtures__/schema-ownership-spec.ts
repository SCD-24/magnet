import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';
import { z } from 'zod';

/** Placeholder for the migrating role; resolves to `current_user`. */
export const MIGRATOR_PLACEHOLDER = '$migrator';

const reason = z.string().min(1);

const loginSchema = z.object({ memberOf: z.array(z.string()), reason }).strict();

/** Table key meaning "every table of the schema"; must be the only key. */
export const ALL_TABLES = '*';

const privilege = z.enum(['INSERT', 'UPDATE', 'DELETE', 'TRUNCATE']);

const privilegeList = z
  .array(privilege)
  .min(1)
  .refine((list) => new Set(list).size === list.length, { message: 'duplicate privilege' });

const writerSchema = z
  .object({
    reason,
    tables: z.record(privilegeList),
    columns: z.record(z.record(privilegeList)).optional(),
  })
  .strict()
  .superRefine((writer, ctx) => {
    const names = Object.keys(writer.tables);
    if (names.includes(ALL_TABLES) && names.length > 1) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['tables'],
        message: `'${ALL_TABLES}' must be the only key in tables`,
      });
    }
  });

const securityDefinerSchema = z
  .object({ owner: z.string(), execute: z.array(z.string()), reason })
  .strict();

const schemaSchema = z
  .object({
    owner: z.string(),
    writers: z.record(writerSchema),
    securityDefiner: z.record(securityDefinerSchema).optional(),
    rlsExempt: z.record(reason).optional(),
  })
  .strict();

const specSchema = z
  .object({
    migrator: z.literal(MIGRATOR_PLACEHOLDER),
    logins: z.record(loginSchema),
    schemas: z.record(schemaSchema),
  })
  .strict();

export type Privilege = z.infer<typeof privilege>;
export type LoginSpec = z.infer<typeof loginSchema>;
export type WriterSpec = z.infer<typeof writerSchema>;
export type SecurityDefinerSpec = z.infer<typeof securityDefinerSchema>;
export type SchemaSpec = z.infer<typeof schemaSchema>;
export type SchemaOwnershipSpec = z.infer<typeof specSchema>;

const SPEC_URL = new URL('../../schema-ownership.yaml', import.meta.url);

/** Renders zod issues as `path: message` lines. */
function describeIssues(error: z.ZodError): string {
  return error.issues.map((i) => `${i.path.join('.') || '<root>'}: ${i.message}`).join('\n');
}

/**
 * Parses and validates schema-ownership YAML text.
 * @throws Error naming each offending path when the YAML is malformed or the shape is wrong.
 */
export function parseSchemaOwnership(text: string): SchemaOwnershipSpec {
  let raw: unknown;
  try {
    raw = parse(text);
  } catch (err) {
    throw new Error(`schema-ownership: invalid YAML: ${(err as Error).message}`);
  }
  const result = specSchema.safeParse(raw);
  if (!result.success) {
    throw new Error(`schema-ownership: invalid shape\n${describeIssues(result.error)}`);
  }
  return result.data;
}

/** Loads and validates packages/db/schema-ownership.yaml. */
export function loadSchemaOwnership(): SchemaOwnershipSpec {
  return parseSchemaOwnership(readFileSync(fileURLToPath(SPEC_URL), 'utf8'));
}
