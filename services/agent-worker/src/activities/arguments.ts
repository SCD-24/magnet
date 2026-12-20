import { Ajv2020 } from 'ajv/dist/2020.js';
import type { ValidateFunction } from 'ajv/dist/2020.js';
import type { AgentTool } from '@magnet/runtime-contracts';
import { destinationOf } from './taint.js';

const MAX_PROBLEM_CHARS = 500;
const MAX_CACHED_SCHEMAS = 256;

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
    validate = null;
  }
  if (compiled.size >= MAX_CACHED_SCHEMAS) compiled.clear();
  compiled.set(key, validate);
  return validate;
}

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

export function inputProblem(schema: unknown, input: unknown): string | undefined {
  const validate = validatorFor(schema);
  if (validate === null || validate(input)) return undefined;
  const text = ajv.errorsText(validate.errors, { dataVar: 'arguments' });
  return text.slice(0, MAX_PROBLEM_CHARS);
}
