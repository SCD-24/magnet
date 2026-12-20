import { z } from 'zod';
import { ulid, userUlid } from './ulid.js';

function reject(kind: string): never {
  throw new TypeError(`cannot canonicalize ${kind}`);
}

const LONE_SURROGATE = /\p{Cs}/u;

function serializeString(value: string): string {
  return LONE_SURROGATE.test(value) ? reject('lone surrogate') : JSON.stringify(value);
}

function serializeArray(value: unknown[]): string {
  const items: string[] = [];
  for (let i = 0; i < value.length; i += 1) {
    if (!(i in value)) reject('sparse array');
    items.push(serialize(value[i]));
  }
  return `[${items.join(',')}]`;
}

function serializeObject(value: object): string {
  const proto: unknown = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) reject('non-plain object');
  const record = value as Record<string, unknown>;
  const parts = Object.keys(record)
    .sort()
    .map((key) => `${serializeString(key)}:${serialize(record[key])}`);
  return `{${parts.join(',')}}`;
}

function serialize(value: unknown): string {
  if (value === null) return 'null';
  switch (typeof value) {
    case 'boolean':
      return JSON.stringify(value);
    case 'string':
      return serializeString(value);
    case 'number':
      return Number.isFinite(value) ? JSON.stringify(value) : reject('non-finite number');
    case 'object':
      return Array.isArray(value) ? serializeArray(value) : serializeObject(value);
    default:
      return reject(typeof value);
  }
}

export function canonicalize(value: unknown): Uint8Array<ArrayBuffer> {
  return new TextEncoder().encode(serialize(value));
}

export const ACTION_KIND_TOOL_CALL = 'TOOL_CALL';
export const INTERNAL_ROUTINES_DESTINATION = 'internal:routines';
const ROUTINES_CREDENTIAL_HANDLE = '';

export interface ActionEnvelope {
  user_id: string;
  agent_id: string;
  task_id: string;
  kind: string;
  tool_ref: string;
  arguments: unknown;
  destination: string;
  credential_handle: string;
}

export async function actionHash(envelope: ActionEnvelope): Promise<Uint8Array> {
  const digest = await globalThis.crypto.subtle.digest('SHA-256', canonicalize(envelope));
  return new Uint8Array(digest);
}

export interface RoutineActionParts {
  userId: string;
  agentId: string;
  taskId: string;
  toolRef: string;
  arguments: unknown;
}

export function routineActionEnvelope(parts: RoutineActionParts): ActionEnvelope {
  return {
    user_id: parts.userId,
    agent_id: parts.agentId,
    task_id: parts.taskId,
    kind: ACTION_KIND_TOOL_CALL,
    tool_ref: parts.toolRef,
    arguments: parts.arguments,
    destination: INTERNAL_ROUTINES_DESTINATION,
    credential_handle: ROUTINES_CREDENTIAL_HANDLE,
  };
}

export const ROUTINE_MUTATION_ACTIONS = ['create', 'update', 'pause', 'resume', 'delete'] as const;

export type RoutineMutationAction = (typeof ROUTINE_MUTATION_ACTIONS)[number];

const ROUTINE_MUTATION_TOOL_REF = new RegExp(
  `^routines@\\d+:(${ROUTINE_MUTATION_ACTIONS.join('|')})$`,
);

export const routineActionRequestSchema = z
  .object({
    decisionId: ulid,
    requestId: ulid,
    taskId: ulid,
    userId: userUlid,
    agentId: ulid,
    toolRef: z.string().regex(ROUTINE_MUTATION_TOOL_REF),
    arguments: z.record(z.string(), z.unknown()),
  })
  .strict();

export type RoutineActionRequest = z.infer<typeof routineActionRequestSchema>;

export const routineActionResponseSchema = z.discriminatedUnion('ok', [
  z.object({ ok: z.literal(true), result: z.unknown().optional() }).strict(),
  z.object({ ok: z.literal(false), text: z.string() }).strict(),
]);

export type RoutineActionResponse = z.infer<typeof routineActionResponseSchema>;
