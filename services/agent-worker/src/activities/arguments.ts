import { Ajv2020 } from 'ajv/dist/2020.js';
import type { ValidateFunction } from 'ajv/dist/2020.js';
import type { AgentTool } from '@magnet/runtime-contracts';
import { destinationOf } from './taint.js';

/** Max characters of a validation problem passed back to the model. */
const MAX_PROBLEM_CHARS = 500;
/** Max compiled schemas kept; the cache is cleared when it fills. */
const MAX_CACHED_SCHEMAS = 256;

// `strict: false`: tool schemas come from tool authors and may carry keywords Ajv does not know.
const ajv = new Ajv2020({ allErrors: false, strict: false });
const compiled = new Map<string, ValidateFunction | null>();

function validatorFor(schema: unknown): ValidateFunction | null {
  if (typeof schema !== 'object' || schema === null || Array.isArray(schema)) return null;
  const key = JSON.stringify(schema);
  const hit = compiled.get(key);
  if (hit !== undefined) return hit;
  let validate: ValidateFunction | null;
  try {
    validate = ajv.compile(schema);
  } catch {
    // A schema Ajv cannot compile cannot judge the input; the connector still validates.
    validate = null;
  }
  if (compiled.size >= MAX_CACHED_SCHEMAS) compiled.clear();
  compiled.set(key, validate);
  return validate;
}

/**
 * What is wrong with a model's tool input, before anything is proposed.
 * @param tool - the tool being proposed.
 * @param input - the model's tool input (already normalised).
 * @returns the tool error text for the model, or undefined when the input can be proposed.
 */
export function inputError(tool: AgentTool, input: unknown): string | undefined {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    return 'invalid tool input';
  }
  const problem = inputProblem(tool.inputSchema, input);
  if (problem !== undefined) return `invalid_arguments: ${problem}`;
  return destinationOf(tool, input as { [key: string]: unknown }) === undefined
    ? 'invalid tool input'
    : undefined;
}

/**
 * Check a tool input against the tool's declared input schema.
 * @param schema - the tool's `inputSchema` (JSON Schema).
 * @param input - the model's tool input.
 * @returns a short description of the first problem, or undefined when the input is valid or the
 *   schema cannot be evaluated.
 */
export function inputProblem(schema: unknown, input: unknown): string | undefined {
  const validate = validatorFor(schema);
  if (validate === null || validate(input)) return undefined;
  const text = ajv.errorsText(validate.errors, { dataVar: 'arguments' });
  return text.slice(0, MAX_PROBLEM_CHARS);
}
