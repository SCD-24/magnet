/**
 * The scope rule of retrieval: who asks (the agent that owns the calling task, read in SQL from
 * the task id) and which index rows that caller may see. The rule is written once, here, and
 * every search query carries it.
 */
import { Code, ConnectError } from '@connectrpc/connect';
import { searchBringsOutsideContent } from '@magnet/api-contract/retrieval';
import type { RetrievalSource } from '@magnet/api-contract/retrieval';
import type { Db } from './sources.js';

/** The caller of a search: the agent that owns its task, and whether the task is a sub-agent's. */
export interface CallerScope {
  readonly agentId: string;
  readonly subAgent: boolean;
}

/** A statement with numbered parameters and their values. */
export interface Bound {
  readonly text: string;
  readonly values: unknown[];
}

const TASK_SCOPE_SQL = 'SELECT agent_id, sub_agent FROM runtime.retrieval_task_scope($1)';

/** The index name (memory.index_chunk.source) of each public source; `files` has none here. */
export const INDEX_SOURCE: Readonly<Record<RetrievalSource, string | undefined>> = {
  memory: 'memory',
  history: 'turn',
  skills: 'skill',
  files: undefined,
};

/** The rule of selectItems in context.ts: trusted, and shared or the caller's own. */
const MEMORY_ARM = `(source = 'memory' AND trust = 'trusted' AND (scope IN ('team', 'profile') OR (scope = 'private' AND agent_id = $agent::text)))`;
/** A turn of the calling thread, or one the caller's agent wrote anywhere. */
const TURN_ARM = `(source = 'turn' AND (thread_id = $thread::text OR agent_id = $agent::text))`;
/** A skill of the request's only_refs that is for every agent or for the caller's agent. */
const SKILL_ARM = `(source = 'skill' AND source_id = ANY($only_refs::text[]) AND (scope = 'all_agents' OR agent_id = $agent::text))`;
/** The arm of a source nobody may read, and the fragment when no arm is left. */
const NOTHING = 'false';
/** What a search that is not outside content adds: no row with untrusted or tainted text. */
const TRUSTED_ONLY = `trust = 'trusted' AND taint = '{}'`;

/**
 * Who asks: the agent that owns the task and whether the task is a sub-agent's.
 * @param c - a client inside the user's transaction (app.user_id set).
 * @param taskId - the calling task.
 * @returns the caller's scope.
 * @throws ConnectError NotFound `task_unknown` when the task is not one of this user's.
 */
export async function callerScope(c: Db, taskId: string): Promise<CallerScope> {
  const res = await c.query<{ agent_id: string; sub_agent: boolean }>(TASK_SCOPE_SQL, [taskId]);
  const row = res.rows[0];
  if (!row) throw new ConnectError('task_unknown', Code.NotFound);
  return { agentId: row.agent_id, subAgent: row.sub_agent };
}

/**
 * Whether a search with these sources returns only trusted, untainted rows.
 * @param sources - the search's `sources` value, in any shape.
 * @returns true exactly when the search is not outside content.
 */
export function trustedOnly(sources: unknown): boolean {
  return !searchBringsOutsideContent(sources);
}

/** The arm of one source; a skill search without only_refs sees no skill. */
function armOf(source: RetrievalSource, hasOnlyRefs: boolean): string | undefined {
  if (source === 'memory') return MEMORY_ARM;
  if (source === 'history') return TURN_ARM;
  if (source === 'skills') return hasOnlyRefs ? SKILL_ARM : NOTHING;
  return undefined;
}

/**
 * The WHERE fragment of the scope rule: one OR-arm per requested source, over the named
 * parameters `$agent`, `$thread` and `$only_refs` (numbered by {@link bind}).
 * @param sources - the requested sources; `files` adds no arm.
 * @param hasOnlyRefs - whether the request carries a non-empty only_refs.
 * @returns the fragment; when every source is trusted it also requires trusted, untainted rows.
 */
export function scopeSql(sources: readonly RetrievalSource[], hasOnlyRefs: boolean): string {
  const arms = sources.flatMap((s) => armOf(s, hasOnlyRefs) ?? []);
  const any = arms.length === 0 ? NOTHING : `(${arms.join(' OR ')})`;
  return trustedOnly(sources) ? `${TRUSTED_ONLY} AND ${any}` : any;
}

/**
 * Numbers the named parameters (`$name`) of a statement in order of first appearance.
 * @param sql - the statement.
 * @param named - a value for every name the statement uses; unused names are left out.
 * @returns the statement with `$1..$n` and the n values.
 * @throws Error when the statement names a parameter without a value.
 */
export function bind(sql: string, named: Readonly<Record<string, unknown>>): Bound {
  const names: string[] = [];
  const text = sql.replace(/\$([a-z_]+)/g, (_match, name: string) => {
    if (!Object.hasOwn(named, name)) throw new Error(`unbound parameter ${name}`);
    if (!names.includes(name)) names.push(name);
    return `$${String(names.indexOf(name) + 1)}`;
  });
  return { text, values: names.map((name) => named[name]) };
}
