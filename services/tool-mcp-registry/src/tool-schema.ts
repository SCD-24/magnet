import { Code, ConnectError } from '@connectrpc/connect';
import { z } from 'zod';

/** Valid per-action risk class names (as stored in tools.tool_version.risk_classes). */
export const RISK_CLASS_NAMES: readonly string[] = [
  'read',
  'write-reversible',
  'write-irreversible',
  'spend',
];

const ACTION_RE = /^[^\s:@]+$/;

const schemaObject = z.object({ actions: z.array(z.string()).optional() }).passthrough();

/**
 * Parse tool schema JSON bytes into an object.
 * @param bytes - UTF-8 JSON.
 * @throws ConnectError InvalidArgument when not a JSON object.
 */
export function parseSchemaJson(bytes: Uint8Array | string): Record<string, unknown> {
  const text = typeof bytes === 'string' ? bytes : new TextDecoder().decode(bytes);
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new ConnectError('schema_json is not valid JSON', Code.InvalidArgument);
  }
  const parsed = schemaObject.safeParse(value);
  if (!parsed.success) throw new ConnectError('invalid schema_json', Code.InvalidArgument);
  return parsed.data;
}

/**
 * Validate per-action risk classes against a tool schema. When the schema declares
 * `actions`, risk_classes must cover exactly those actions; otherwise it must be non-empty.
 * @param schema - parsed schema object.
 * @param riskClasses - action name -> risk class name.
 * @returns human-readable problems; empty when valid.
 */
export function validateRiskClasses(
  schema: Record<string, unknown>,
  riskClasses: Readonly<Record<string, string>>,
): string[] {
  const problems: string[] = [];
  const given = Object.keys(riskClasses);
  if (given.length === 0) problems.push('risk_classes must not be empty');
  for (const action of given) {
    if (!ACTION_RE.test(action)) problems.push(`invalid action name: ${action}`);
    if (!RISK_CLASS_NAMES.includes(riskClasses[action] as string)) {
      problems.push(`invalid risk class for ${action}`);
    }
  }
  const declared = Array.isArray(schema.actions) ? (schema.actions as string[]) : undefined;
  if (declared !== undefined) {
    for (const a of declared) if (!given.includes(a)) problems.push(`missing risk class for ${a}`);
    for (const a of given) if (!declared.includes(a)) problems.push(`unknown action: ${a}`);
  }
  return problems;
}

/**
 * Parse schema bytes and require valid risk classes.
 * @throws ConnectError InvalidArgument listing the problems.
 */
export function parseAndValidate(
  bytes: Uint8Array | string,
  riskClasses: Readonly<Record<string, string>>,
): Record<string, unknown> {
  const schema = parseSchemaJson(bytes);
  const problems = validateRiskClasses(schema, riskClasses);
  if (problems.length > 0) throw new ConnectError(problems.join('; '), Code.InvalidArgument);
  return schema;
}
