/**
 * Action Hash: SHA-256 over the RFC 8785 (JCS) form of an action envelope, byte-identical to the
 * Rust Policy Guard (crates/action-hash). Both sides are pinned by the shared vectors in
 * crates/action-hash/testdata/vectors.json. Hashing uses WebCrypto, not node:crypto, so this
 * module stays importable from Temporal workflow bundles that load this package's index.
 */
import { z } from 'zod';
import { ulid, userUlid } from './ulid.js';

/** Throw for values that have no RFC 8785 JSON representation. */
function reject(kind: string): never {
  throw new TypeError(`cannot canonicalize ${kind}`);
}

/** In `u` mode paired surrogates read as one code point, so this matches only lone ones. */
const LONE_SURROGATE = /\p{Cs}/u;

/** Strings must be well-formed UTF-16 (no lone surrogates) per RFC 8785. */
function serializeString(value: string): string {
  return LONE_SURROGATE.test(value) ? reject('lone surrogate') : JSON.stringify(value);
}

/** Arrays must be dense: a hole has no JSON representation. */
function serializeArray(value: unknown[]): string {
  const items: string[] = [];
  for (let i = 0; i < value.length; i += 1) {
    if (!(i in value)) reject('sparse array');
    items.push(serialize(value[i]));
  }
  return `[${items.join(',')}]`;
}

/** Only plain objects are JSON objects; keys sort by UTF-16 code units (the default sort). */
function serializeObject(value: object): string {
  const proto: unknown = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) reject('non-plain object');
  const record = value as Record<string, unknown>;
  const parts = Object.keys(record)
    .sort()
    .map((key) => `${serializeString(key)}:${serialize(record[key])}`);
  return `{${parts.join(',')}}`;
}

/** RFC 8785 text of one JSON value; numbers use the ECMAScript form the RFC prescribes. */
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

/**
 * Canonicalize a JSON value per RFC 8785 (JCS).
 * @param value - JSON-compatible value.
 * @returns UTF-8 bytes of the canonical form.
 * @throws TypeError for undefined, functions, symbols, bigint, non-finite numbers, lone
 * surrogates, sparse arrays and non-plain objects.
 */
export function canonicalize(value: unknown): Uint8Array<ArrayBuffer> {
  return new TextEncoder().encode(serialize(value));
}

/** Action kind of a tool call, as the Guard names it (`guard.v1.ActionKind::ToolCall`). */
export const ACTION_KIND_TOOL_CALL = 'TOOL_CALL';
/** Destination of the worker-executed `routines` tool, as the Guard records it. */
export const INTERNAL_ROUTINES_DESTINATION = 'internal:routines';
/** Credential handle of the `routines` tool: it uses none. */
const ROUTINES_CREDENTIAL_HANDLE = '';

/** The fields the Guard hashes, with the Guard's own (snake_case) key names. */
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

/**
 * Action Hash of an envelope, as crates/action-hash `action_hash_value` computes it.
 * @param envelope - the hashed action fields.
 * @returns the 32-byte SHA-256 digest of the envelope's canonical form.
 * @throws TypeError when the envelope has no RFC 8785 representation.
 */
export async function actionHash(envelope: ActionEnvelope): Promise<Uint8Array> {
  const digest = await globalThis.crypto.subtle.digest('SHA-256', canonicalize(envelope));
  return new Uint8Array(digest);
}

/** The caller-supplied parts of a routines action envelope. */
export interface RoutineActionParts {
  userId: string;
  agentId: string;
  taskId: string;
  toolRef: string;
  arguments: unknown;
}

/**
 * Envelope the Guard hashed for a `routines` tool call: kind, destination and credential handle
 * are fixed here, never taken from the caller.
 * @param parts - user, agent, task, tool ref and the model's arguments.
 * @returns the envelope to pass to {@link actionHash}.
 */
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

/** The `routines` actions that change state; `list` is a read and stays with the worker. */
export const ROUTINE_MUTATION_ACTIONS = ['create', 'update', 'pause', 'resume', 'delete'] as const;

/** A `routines` action that changes state. */
export type RoutineMutationAction = (typeof ROUTINE_MUTATION_ACTIONS)[number];

/** Tool ref of a mutating `routines` action: `routines@<version>:<action>`. */
const ROUTINE_MUTATION_TOOL_REF = new RegExp(
  `^routines@\\d+:(${ROUTINE_MUTATION_ACTIONS.join('|')})$`,
);

/**
 * Zod schema of a routine mutation request to platform-api's internal listener. `arguments` is
 * passed through unchanged: it must hash exactly as the Guard hashed it.
 */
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

/** Routine mutation request to platform-api's internal listener. */
export type RoutineActionRequest = z.infer<typeof routineActionRequestSchema>;

/** Zod schema of the listener's answer: the JSON result, or a `<code>: <message>` tool error. */
export const routineActionResponseSchema = z.discriminatedUnion('ok', [
  // .optional(): zod 3 let a z.unknown() key be absent; zod 4 requires it unless optional.
  z.object({ ok: z.literal(true), result: z.unknown().optional() }).strict(),
  z.object({ ok: z.literal(false), text: z.string() }).strict(),
]);

/** Answer of platform-api's internal listener to a routine mutation request. */
export type RoutineActionResponse = z.infer<typeof routineActionResponseSchema>;
