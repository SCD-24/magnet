/**
 * Node-only fixture loader (uses `node:fs`). Import it via `@magnet/api-contract/fixtures`;
 * it is deliberately not re-exported from the browser-safe main entry.
 */
import { readdirSync, readFileSync } from 'node:fs';
import type { z } from 'zod';
import { AgentMessageItem, AgentMessageStreamFrame } from './agent-messages.js';
import {
  AgentNotifications,
  InvalidNotificationsBody,
  SetAgentNotificationsRequest,
  StaleNotificationsBody,
} from './agent-notifications.js';
import {
  Agent,
  AgentReadFailedBody,
  ErrorBody,
  ListModelsResponse,
  SetAgentModelRequest,
  StaleModelSelectionBody,
} from './model-selection.js';

const OK = 200;
const BAD_REQUEST = 400;
const FORBIDDEN = 403;
const NOT_FOUND = 404;
const CONFLICT = 409;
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
  // zod 4 widens parse() of a generic-indexed schema to the union of every fixture's output.
  return MODEL_SELECTION_FIXTURES[name].schema.parse(raw) as z.infer<
    (typeof MODEL_SELECTION_FIXTURES)[K]['schema']
  >;
}

/** Every agent-message fixture file and its schema (history items and the stream frame). */
export const AGENT_MESSAGES_FIXTURES = {
  'history-item.json': { schema: AgentMessageItem },
  'history-item-hostile.json': { schema: AgentMessageItem },
  'stream-frame.json': { schema: AgentMessageStreamFrame },
} as const;

/** Name of a mapped agent-message fixture file. */
export type AgentMessagesFixtureName = keyof typeof AGENT_MESSAGES_FIXTURES;

const AGENT_MESSAGES_FIXTURE_DIR = new URL('../fixtures/agent-messages/', import.meta.url);

/** Lists the .json agent-message fixture files on disk, sorted. */
export function listAgentMessagesFixtureFiles(): string[] {
  return readdirSync(AGENT_MESSAGES_FIXTURE_DIR)
    .filter((file) => file.endsWith('.json'))
    .sort();
}

/** Reads an agent-message fixture and parses it with its mapped schema; throws on mismatch. */
export function loadAgentMessagesFixture<K extends AgentMessagesFixtureName>(
  name: K,
): z.infer<(typeof AGENT_MESSAGES_FIXTURES)[K]['schema']> {
  if (!Object.hasOwn(AGENT_MESSAGES_FIXTURES, name)) {
    throw new Error(`unknown agent-messages fixture: ${String(name)}`);
  }
  const raw: unknown = JSON.parse(readFileSync(new URL(name, AGENT_MESSAGES_FIXTURE_DIR), 'utf8'));
  // zod 4 widens parse() of a generic-indexed schema to the union of every fixture's output.
  return AGENT_MESSAGES_FIXTURES[name].schema.parse(raw) as z.infer<
    (typeof AGENT_MESSAGES_FIXTURES)[K]['schema']
  >;
}

/** Every agent-notifications fixture file, its schema, and the HTTP status (null for request bodies). */
export const AGENT_NOTIFICATIONS_FIXTURES = {
  'get.200.json': { schema: AgentNotifications, status: OK },
  'get.200-defaults.json': { schema: AgentNotifications, status: OK },
  'put.request.json': { schema: SetAgentNotificationsRequest, status: null },
  'put.200.json': { schema: AgentNotifications, status: OK },
  'put.400-half-quiet.json': { schema: InvalidNotificationsBody, status: BAD_REQUEST },
  'put.400-timezone.json': { schema: InvalidNotificationsBody, status: BAD_REQUEST },
  'put.404.json': { schema: ErrorBody, status: NOT_FOUND },
  'put.409.json': { schema: StaleNotificationsBody, status: CONFLICT },
  'put.503.json': { schema: ErrorBody, status: UNAVAILABLE },
} as const;

/** Name of a mapped agent-notifications fixture file. */
export type AgentNotificationsFixtureName = keyof typeof AGENT_NOTIFICATIONS_FIXTURES;

const AGENT_NOTIFICATIONS_FIXTURE_DIR = new URL(
  '../fixtures/agent-notifications/',
  import.meta.url,
);

/** Lists the .json agent-notifications fixture files on disk, sorted. */
export function listAgentNotificationsFixtureFiles(): string[] {
  return readdirSync(AGENT_NOTIFICATIONS_FIXTURE_DIR)
    .filter((file) => file.endsWith('.json'))
    .sort();
}

/** Reads an agent-notifications fixture and parses it with its mapped schema; throws on mismatch. */
export function loadAgentNotificationsFixture<K extends AgentNotificationsFixtureName>(
  name: K,
): z.infer<(typeof AGENT_NOTIFICATIONS_FIXTURES)[K]['schema']> {
  if (!Object.hasOwn(AGENT_NOTIFICATIONS_FIXTURES, name)) {
    throw new Error(`unknown agent-notifications fixture: ${String(name)}`);
  }
  const raw: unknown = JSON.parse(
    readFileSync(new URL(name, AGENT_NOTIFICATIONS_FIXTURE_DIR), 'utf8'),
  );
  // zod 4 widens parse() of a generic-indexed schema to the union of every fixture's output.
  return AGENT_NOTIFICATIONS_FIXTURES[name].schema.parse(raw) as z.infer<
    (typeof AGENT_NOTIFICATIONS_FIXTURES)[K]['schema']
  >;
}
