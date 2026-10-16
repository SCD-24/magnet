/**
 * Node-only fixture loader (uses `node:fs`). Import it via `@magnet/api-contract/fixtures`;
 * it is deliberately not re-exported from the browser-safe main entry.
 */
import { readdirSync, readFileSync } from 'node:fs';
import type { z } from 'zod';
import {
  Agent,
  AgentReadFailedBody,
  ErrorBody,
  ListModelsResponse,
  SetAgentModelRequest,
  SetModelEvalGateBody,
  StaleModelSelectionBody,
} from './model-selection.js';

const OK = 200;
const BAD_REQUEST = 400;
const FORBIDDEN = 403;
const NOT_FOUND = 404;
const CONFLICT = 409;
const UNPROCESSABLE = 422;
const BAD_GATEWAY = 502;
const UNAVAILABLE = 503;

/** Every fixture file, its schema, and the HTTP status (null for request bodies). */
export const MODEL_SELECTION_FIXTURES = {
  'list-models.ok.json': { schema: ListModelsResponse, status: OK },
  'list-models.empty.json': { schema: ListModelsResponse, status: OK },
  'list-models.503.json': { schema: ErrorBody, status: UNAVAILABLE },
  'set-model.request.json': { schema: SetAgentModelRequest, status: null },
  'set-model.request-acknowledged.json': { schema: SetAgentModelRequest, status: null },
  'unpin.request.json': { schema: SetAgentModelRequest, status: null },
  'unpin.200.json': { schema: Agent, status: OK },
  'set-model.200.json': { schema: Agent, status: OK },
  'set-model.200-noop.json': { schema: Agent, status: OK },
  'set-model.400-half-set.json': { schema: ErrorBody, status: BAD_REQUEST },
  'set-model.400-unknown-provider.json': { schema: ErrorBody, status: BAD_REQUEST },
  'set-model.400-model-not-available.json': { schema: ErrorBody, status: BAD_REQUEST },
  'set-model.403.json': { schema: ErrorBody, status: FORBIDDEN },
  'set-model.404.json': { schema: ErrorBody, status: NOT_FOUND },
  'set-model.409.json': { schema: StaleModelSelectionBody, status: CONFLICT },
  'set-model.422-eval-required.json': { schema: SetModelEvalGateBody, status: UNPROCESSABLE },
  'set-model.422-eval-failed.json': { schema: SetModelEvalGateBody, status: UNPROCESSABLE },
  'set-model.502-read-failed.json': { schema: AgentReadFailedBody, status: BAD_GATEWAY },
} as const;

/** Name of a mapped model-selection fixture file. */
export type ModelSelectionFixtureName = keyof typeof MODEL_SELECTION_FIXTURES;

const FIXTURE_DIR = new URL('../fixtures/model-selection/', import.meta.url);

/** Lists the .json fixture files on disk, sorted. */
export function listModelSelectionFixtureFiles(): string[] {
  return readdirSync(FIXTURE_DIR)
    .filter((file) => file.endsWith('.json'))
    .sort();
}

/** Reads a fixture and parses it with its mapped schema; throws on mismatch. */
export function loadModelSelectionFixture<K extends ModelSelectionFixtureName>(
  name: K,
): z.infer<(typeof MODEL_SELECTION_FIXTURES)[K]['schema']> {
  if (!Object.hasOwn(MODEL_SELECTION_FIXTURES, name)) {
    throw new Error(`unknown model-selection fixture: ${String(name)}`);
  }
  const raw: unknown = JSON.parse(readFileSync(new URL(name, FIXTURE_DIR), 'utf8'));
  return MODEL_SELECTION_FIXTURES[name].schema.parse(raw);
}
