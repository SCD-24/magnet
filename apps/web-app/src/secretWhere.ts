/**
 * Where each secret works, per computer, as the server reports it (#45 P3). The server decides
 * every state; this module only reads the answer and never makes up a good one: a value it does
 * not know becomes `unknown`, which the page shows as "Can't tell".
 */

/** Codes of a computer line. The same words as the `secrets__list` reason and the proxy reason. */
export const WHERE_STATE_CODES = [
  'attached',
  'withheld_shared_computer',
  'needs_window',
  'secret_not_attached_to_you',
] as const;

/** A state this client knows, or `unknown` for anything else. */
export type WhereState = (typeof WHERE_STATE_CODES)[number] | 'unknown';

/** Whether a computer is the shared one, an agent's own, or a kind this client does not know. */
export type WhereKind = 'shared' | 'own' | 'other';

/** Row-level state: `no_agents_ticked` is a set secret with no agents ticked, so no agent can use it. */
export type WhereSecretState = 'ok' | 'no_agents_ticked' | 'unknown';

/**
 * A root fact from the server. Only a real boolean is believed; a missing or odd value is
 * `unknown`, which the page treats like possible root (it keeps the warning), never as "no root".
 */
export type RootFlag = boolean | 'unknown';

/** One computer a secret may reach, with the state there. */
export interface WhereComputer {
  kind: WhereKind;
  id: string;
  /** Ticked agents (or every agent while none are ticked) that work on this computer. */
  agentIds: string[];
  state: WhereState;
  /** Shared computers only: some agent there has root now. `unknown` when the server did not say. */
  rootNow: RootFlag;
  /** Shared computers only: root was used on this computer before. `unknown` when not said. */
  rootBefore: RootFlag;
}

/** The answer for one secret. */
export interface SecretWhere {
  secretState: WhereSecretState;
  computers: WhereComputer[];
}

/** Answers by secret id. A secret that is not in it was not reported: the page says "Can't tell". */
export type SecretWhereMap = Record<string, SecretWhere>;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

function stateOf(raw: unknown): WhereState {
  return WHERE_STATE_CODES.find((code) => code === raw) ?? 'unknown';
}

function kindOf(raw: unknown): WhereKind {
  return raw === 'shared' || raw === 'own' ? raw : 'other';
}

function rootOf(raw: unknown): RootFlag {
  return typeof raw === 'boolean' ? raw : 'unknown';
}

function idsOf(raw: unknown): string[] {
  return Array.isArray(raw) ? raw.filter((id): id is string => typeof id === 'string') : [];
}

function computerOf(raw: unknown): WhereComputer {
  const item = isRecord(raw) ? raw : {};
  const kind = kindOf(item.kind);
  return {
    kind,
    id: typeof item.id === 'string' ? item.id : '',
    agentIds: idsOf(item.agentIds),
    // A computer of a kind we do not know cannot have a state we know.
    state: kind === 'other' ? 'unknown' : stateOf(item.state),
    rootNow: rootOf(item.rootNow),
    rootBefore: rootOf(item.rootBefore),
  };
}

function whereOf(raw: Record<string, unknown>): SecretWhere {
  const secretState =
    raw.secretState === 'ok' || raw.secretState === 'no_agents_ticked'
      ? raw.secretState
      : 'unknown';
  const list = Array.isArray(raw.computers) ? raw.computers : [];
  return { secretState, computers: list.map(computerOf) };
}

/**
 * Reads the answer of `GET /v1/secrets/where`: `{ secrets: [{ id, secretState, computers }] }`.
 * @param raw - the parsed JSON body.
 * @returns the answers by secret id.
 * @throws when the body is not that shape, so the page shows its error and not a guess.
 */
export function parseSecretWhere(raw: unknown): SecretWhereMap {
  const list = isRecord(raw) ? raw.secrets : undefined;
  if (!Array.isArray(list)) throw new Error('unexpected where answer');
  const map: SecretWhereMap = {};
  for (const item of list) {
    if (isRecord(item) && typeof item.id === 'string') map[item.id] = whereOf(item);
  }
  return map;
}
