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

export type ModelSelectionFixtureName = keyof typeof MODEL_SELECTION_FIXTURES;

const FIXTURE_DIR = new URL('../fixtures/model-selection/', import.meta.url);

export function listModelSelectionFixtureFiles(): string[] {
  return readdirSync(FIXTURE_DIR)
    .filter((file) => file.endsWith('.json'))
    .sort();
}

export function loadModelSelectionFixture<K extends ModelSelectionFixtureName>(
  name: K,
): z.infer<(typeof MODEL_SELECTION_FIXTURES)[K]['schema']> {
  if (!Object.hasOwn(MODEL_SELECTION_FIXTURES, name)) {
    throw new Error(`unknown model-selection fixture: ${String(name)}`);
  }
  const raw: unknown = JSON.parse(readFileSync(new URL(name, FIXTURE_DIR), 'utf8'));
  return MODEL_SELECTION_FIXTURES[name].schema.parse(raw) as z.infer<
    (typeof MODEL_SELECTION_FIXTURES)[K]['schema']
  >;
}

export const AGENT_MESSAGES_FIXTURES = {
  'history-item.json': { schema: AgentMessageItem },
  'history-item-hostile.json': { schema: AgentMessageItem },
  'stream-frame.json': { schema: AgentMessageStreamFrame },
} as const;

export type AgentMessagesFixtureName = keyof typeof AGENT_MESSAGES_FIXTURES;

const AGENT_MESSAGES_FIXTURE_DIR = new URL('../fixtures/agent-messages/', import.meta.url);

export function listAgentMessagesFixtureFiles(): string[] {
  return readdirSync(AGENT_MESSAGES_FIXTURE_DIR)
    .filter((file) => file.endsWith('.json'))
    .sort();
}

export function loadAgentMessagesFixture<K extends AgentMessagesFixtureName>(
  name: K,
): z.infer<(typeof AGENT_MESSAGES_FIXTURES)[K]['schema']> {
  if (!Object.hasOwn(AGENT_MESSAGES_FIXTURES, name)) {
    throw new Error(`unknown agent-messages fixture: ${String(name)}`);
  }
  const raw: unknown = JSON.parse(readFileSync(new URL(name, AGENT_MESSAGES_FIXTURE_DIR), 'utf8'));
  return AGENT_MESSAGES_FIXTURES[name].schema.parse(raw) as z.infer<
    (typeof AGENT_MESSAGES_FIXTURES)[K]['schema']
  >;
}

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

export type AgentNotificationsFixtureName = keyof typeof AGENT_NOTIFICATIONS_FIXTURES;

const AGENT_NOTIFICATIONS_FIXTURE_DIR = new URL(
  '../fixtures/agent-notifications/',
  import.meta.url,
);

export function listAgentNotificationsFixtureFiles(): string[] {
  return readdirSync(AGENT_NOTIFICATIONS_FIXTURE_DIR)
    .filter((file) => file.endsWith('.json'))
    .sort();
}

export function loadAgentNotificationsFixture<K extends AgentNotificationsFixtureName>(
  name: K,
): z.infer<(typeof AGENT_NOTIFICATIONS_FIXTURES)[K]['schema']> {
  if (!Object.hasOwn(AGENT_NOTIFICATIONS_FIXTURES, name)) {
    throw new Error(`unknown agent-notifications fixture: ${String(name)}`);
  }
  const raw: unknown = JSON.parse(
    readFileSync(new URL(name, AGENT_NOTIFICATIONS_FIXTURE_DIR), 'utf8'),
  );
  return AGENT_NOTIFICATIONS_FIXTURES[name].schema.parse(raw) as z.infer<
    (typeof AGENT_NOTIFICATIONS_FIXTURES)[K]['schema']
  >;
}
