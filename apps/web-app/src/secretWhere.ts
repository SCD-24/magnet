export const WHERE_STATE_CODES = [
  'attached',
  'withheld_shared_computer',
  'needs_window',
  'secret_not_attached_to_you',
] as const;

export type WhereState = (typeof WHERE_STATE_CODES)[number] | 'unknown';

export type WhereKind = 'shared' | 'own' | 'other';

export type WhereSecretState = 'ok' | 'no_agents_ticked' | 'unknown';

export type RootFlag = boolean | 'unknown';

export interface WhereComputer {
  kind: WhereKind;
  id: string;
  agentIds: string[];
  state: WhereState;
  rootNow: RootFlag;
  rootBefore: RootFlag;
}

export interface SecretWhere {
  secretState: WhereSecretState;
  computers: WhereComputer[];
}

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

export function parseSecretWhere(raw: unknown): SecretWhereMap {
  const list = isRecord(raw) ? raw.secrets : undefined;
  if (!Array.isArray(list)) throw new Error('unexpected where answer');
  const map: SecretWhereMap = {};
  for (const item of list) {
    if (isRecord(item) && typeof item.id === 'string') map[item.id] = whereOf(item);
  }
  return map;
}
