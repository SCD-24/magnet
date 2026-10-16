import { readFileSync } from 'fs';
import path from 'path';
import {
  Agent,
  AgentReadFailedBody,
  ErrorBody,
  ListModelsResponse,
  SetAgentModelRequest,
  SetModelEvalGateBody,
  StaleModelSelectionBody,
} from '@magnet/api-contract';

const DIR = path.resolve(__dirname, '../../../../packages/api-contract/fixtures/model-selection');

/** Fixture name pattern and the schema that validates matching fixtures, first match wins. */
const SCHEMAS: [RegExp, { parse: (raw: unknown) => unknown }][] = [
  [/^list-models\.(ok|empty)\.json$/, ListModelsResponse],
  [/\.request(-[a-z]+)?\.json$/, SetAgentModelRequest],
  [/^(set-model\.200|unpin\.200)/, Agent],
  [/^set-model\.409\.json$/, StaleModelSelectionBody],
  [/^set-model\.422-/, SetModelEvalGateBody],
  [/^set-model\.502-/, AgentReadFailedBody],
  [/\.(400|403|404|503)[.-]/, ErrorBody],
];

/**
 * Reads a model-selection contract fixture as raw JSON.
 * @param name - file name inside the fixtures directory.
 * @returns the parsed JSON.
 */
export function readRaw(name: string): unknown {
  return JSON.parse(readFileSync(path.resolve(DIR, name), 'utf8')) as unknown;
}

/**
 * Reads a fixture and validates it with its contract schema.
 * @param name - file name inside the fixtures directory.
 * @returns the parsed fixture.
 * @throws when the fixture has no schema or does not match it.
 */
export function readFixture(name: string): unknown {
  const entry = SCHEMAS.find(([pattern]) => pattern.test(name));
  if (!entry) throw new Error(`No contract schema for fixture ${name}`);
  return entry[1].parse(readRaw(name));
}
