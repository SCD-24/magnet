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

/** `actions` is either a list of names or a map name -> {description, input_schema, ...}. */
const schemaObject = z
  .object({ actions: z.union([z.array(z.string()), z.record(z.string(), z.unknown())]).optional() })
  .passthrough();

function isObj(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** Problems with one action definition from the `actions` map. */
function actionDefProblems(action: string, def: unknown): string[] {
  if (!isObj(def)) return [`action definition for ${action} must be an object`];
  const out: string[] = [];
  if (def.description !== undefined && typeof def.description !== 'string') {
    out.push(`description for ${action} must be a string`);
  }
  const input = def.input_schema;
  if (input !== undefined && !(isObj(input) && input.type === 'object')) {
    out.push(`input_schema for ${action} must be a JSON object with type 'object'`);
  }
  out.push(...destinationProblems(action, def, input));
  return out;
}

const MAX_REDIRECTS = 3;

/** Problem with a defined `destination_arg`, if any. */
function destinationArgProblem(action: string, arg: unknown, input: unknown): string | undefined {
  const props = isObj(input) && isObj(input.properties) ? input.properties : {};
  const required = isObj(input) && Array.isArray(input.required) ? input.required : [];
  if (typeof arg !== 'string' || arg === '') {
    return `destination_arg for ${action} must be a non-empty string`;
  }
  const prop = Object.hasOwn(props, arg) ? props[arg] : undefined;
  if (!isObj(prop)) return `destination_arg for ${action} must name a property of input_schema`;
  if (prop.type !== 'string') return `destination_arg for ${action} must name a string property`;
  if (!required.includes(arg)) return `destination_arg for ${action} must name a required property`;
  return undefined;
}

/** Problems with `destination_arg` and `max_redirects` of one action definition. */
function destinationProblems(
  action: string,
  def: Record<string, unknown>,
  input: unknown,
): string[] {
  const out: string[] = [];
  if (def.destination_arg !== undefined) {
    const p = destinationArgProblem(action, def.destination_arg, input);
    if (p !== undefined) out.push(p);
  }
  const redirects = def.max_redirects;
  if (redirects !== undefined) {
    const ok = Number.isInteger(redirects) && (redirects as number) >= 0;
    if (!ok || (redirects as number) > MAX_REDIRECTS) {
      out.push(`max_redirects for ${action} must be an integer between 0 and ${MAX_REDIRECTS}`);
    }
  }
  return out;
}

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

function mapKeys(map: Record<string, unknown> | undefined): string[] | undefined {
  return map === undefined ? undefined : Object.keys(map);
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
  const map = isObj(schema.actions) ? schema.actions : undefined;
  if (map !== undefined) {
    for (const [a, def] of Object.entries(map)) problems.push(...actionDefProblems(a, def));
  }
  const declared = Array.isArray(schema.actions) ? (schema.actions as string[]) : mapKeys(map);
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
