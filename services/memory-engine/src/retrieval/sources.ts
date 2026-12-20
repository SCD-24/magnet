import type pg from 'pg';

export type Db = Pick<pg.ClientBase, 'query'>;

export type ChunkScope =
  'private' | 'team' | 'profile' | 'thread' | 'all_agents' | 'agent_folder' | 'shared' | 'upload';

export type ChunkTrust = 'trusted' | 'untrusted';

export interface SourceDocument {
  agentId: string | null;
  scope: ChunkScope;
  threadId?: string | null;
  trust: ChunkTrust;
  taint: string[];
  title: string;
  text: string;
  at: Date;
  sourcePath?: string;
  fileSha256?: string;
}

export type LoadedSource = SourceDocument | 'gone' | 'stale' | 'retry';

export type SourceLoader = (c: Db, source: string, sourceId: string) => Promise<LoadedSource>;

export const SOURCE_ROWS: ReadonlyArray<readonly [source: string, id: string, from: string]> = [
  ['memory', 'id', 'memory.memory_item s WHERE s.user_id = $1::text'],
  ['turn', 'id', 'history.interaction_turn s WHERE s.user_id = $1::text'],
  ['skill', 'key', 'runtime.user_skills s WHERE s.user_id = $1::text AND s.builtin = false'],
];

const UNTRUSTED_MEMORY_TAINT = ['web'];

const UNTRUSTED_TURN_TAINT = 'web';

const MEMORY_SQL = `SELECT agent_id, scope, trust, kind, content, updated_at
  FROM memory.memory_item
  WHERE id = $1::text AND user_id = current_setting('app.user_id', true)`;
const TURN_SQL = `SELECT agent_id, thread_id, role, content, taint, taint_complete, created_at
  FROM history.interaction_turn
  WHERE id = $1::text AND user_id = current_setting('app.user_id', true)`;
const SKILL_SQL = `SELECT key, name, description, instructions, scope_agent_id, updated_at
  FROM runtime.user_skills
  WHERE key = $1::text AND user_id = current_setting('app.user_id', true) AND builtin = false`;

interface MemoryRow {
  agent_id: string | null;
  scope: ChunkScope;
  trust: ChunkTrust;
  kind: string;
  content: string | null;
  updated_at: Date;
}

interface TurnRow {
  agent_id: string | null;
  thread_id: string;
  role: string;
  content: string;
  taint: string[];
  taint_complete: boolean | null;
  created_at: Date;
}

interface SkillRow {
  key: string;
  name: string;
  description: string;
  instructions: string;
  scope_agent_id: string | null;
  updated_at: Date;
}

async function loadMemory(c: Db, id: string): Promise<LoadedSource> {
  const row = (await c.query<MemoryRow>(MEMORY_SQL, [id])).rows[0];
  if (!row) return 'gone';
  return {
    agentId: row.agent_id,
    scope: row.scope,
    trust: row.trust,
    taint: row.trust === 'untrusted' ? [...UNTRUSTED_MEMORY_TAINT] : [],
    title: row.kind,
    text: row.content ?? '',
    at: row.updated_at,
  };
}

export function turnTaint(taint: readonly string[], taintComplete: boolean | null): string[] {
  if (taintComplete === true || taint.includes(UNTRUSTED_TURN_TAINT)) return [...taint];
  return [...taint, UNTRUSTED_TURN_TAINT];
}

async function loadTurn(c: Db, id: string): Promise<LoadedSource> {
  const row = (await c.query<TurnRow>(TURN_SQL, [id])).rows[0];
  if (!row) return 'gone';
  const taint = turnTaint(row.taint, row.taint_complete);
  return {
    agentId: row.agent_id,
    scope: 'thread',
    threadId: row.thread_id,
    trust: taint.length > 0 ? 'untrusted' : 'trusted',
    taint,
    title: row.role,
    text: row.content,
    at: row.created_at,
  };
}

async function loadSkill(c: Db, key: string): Promise<LoadedSource> {
  const row = (await c.query<SkillRow>(SKILL_SQL, [key])).rows[0];
  if (!row) return 'gone';
  return {
    agentId: row.scope_agent_id,
    scope: row.scope_agent_id === null ? 'all_agents' : 'private',
    trust: 'trusted',
    taint: [],
    title: row.name,
    text: [row.key, row.name, row.description, row.instructions].join('\n'),
    at: row.updated_at,
  };
}

const LOADERS = new Map<string, (c: Db, sourceId: string) => Promise<LoadedSource>>([
  ['memory', loadMemory],
  ['turn', loadTurn],
  ['skill', loadSkill],
]);

export async function loadSource(c: Db, source: string, sourceId: string): Promise<LoadedSource> {
  const load = LOADERS.get(source);
  return load ? load(c, sourceId) : 'gone';
}
