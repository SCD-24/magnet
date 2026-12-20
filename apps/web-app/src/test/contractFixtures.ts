import { readFileSync } from 'fs';
import path from 'path';
import {
  Agent,
  AgentReadFailedBody,
  ErrorBody,
  ListModelsResponse,
  SetAgentModelRequest,
  StaleModelSelectionBody,
} from '@magnet/api-contract';

const DIR = path.resolve(__dirname, '../../../../packages/api-contract/fixtures/model-selection');

const SCHEMAS: [RegExp, { parse: (raw: unknown) => unknown }][] = [
  [/^list-models\.(ok|empty)\.json$/, ListModelsResponse],
  [/\.request(-[a-z]+)?\.json$/, SetAgentModelRequest],
  [/^(set-model\.200|unpin\.200)/, Agent],
  [/^set-model\.409\.json$/, StaleModelSelectionBody],
  [/^set-model\.502-/, AgentReadFailedBody],
  [/\.(400|403|404|503)[.-]/, ErrorBody],
];

export function readRaw(name: string): unknown {
  return JSON.parse(readFileSync(path.resolve(DIR, name), 'utf8')) as unknown;
}

export function readFixture(name: string): unknown {
  const entry = SCHEMAS.find(([pattern]) => pattern.test(name));
  if (!entry) throw new Error(`No contract schema for fixture ${name}`);
  return entry[1].parse(readRaw(name));
}
