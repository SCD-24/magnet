/**
 * The scope rule of retrieval: who asks (the agent that owns the calling task, read in SQL from
 * the task id) and which index rows that caller may see. The rule is written once, here, and
 * every search query carries it.
 */
import { Code, ConnectError } from '@connectrpc/connect';
import { searchBringsOutsideContent } from '@magnet/api-contract/retrieval';
import type { RetrievalSource } from '@magnet/api-contract/retrieval';
import type { Db } from './sources.js';

/** A chat attachment the files tool accepts for a task: its full path and the sha256 attached. */
export interface AttachmentRef {
  readonly path: string;
  readonly sha256: string;
}

/**
 * The caller of a search: the agent that owns its task, whether the task is a sub-agent's,
 * whether the files tool lets that agent address the shared root, and the attachments the files
 * tool accepts for the task.
 */
export interface CallerScope {
  readonly agentId: string;
  readonly subAgent: boolean;
  readonly sharedAllowed: boolean;
  readonly attachments: readonly AttachmentRef[];
}

/** A statement with numbered parameters and their values. */
export interface Bound {
  readonly text: string;
  readonly values: unknown[];
}

const TASK_SCOPE_SQL = 'SELECT agent_id, sub_agent FROM runtime.retrieval_task_scope($1)';
/**
 * The files tool's own gates for an agent and task: the shared root unless the agent is isolated
 * without shared files (no settings row: not isolated), and the task's attachments.
 */
const FILE_SCOPE_SQL = `SELECT
    COALESCE((SELECT NOT (s.isolated AND NOT s.shared_enabled) FROM computer.agent_settings s
      WHERE s.user_id = current_setting('app.user_id', true) AND s.agent_id = $2), true)
      AS shared_allowed,
    computer.task_source_attachments($1, $2) AS refs`;

/** The index name (memory.index_chunk.source) of each public source. */
export const INDEX_SOURCE: Readonly<Record<RetrievalSource, string>> = {
  memory: 'memory',
  history: 'turn',
  skills: 'skill',
  files: 'file',
};

/** The rule of selectItems in context.ts: trusted, and shared or the caller's own. */
const MEMORY_ARM = `(source = 'memory' AND trust = 'trusted' AND (scope IN ('team', 'profile') OR (scope = 'private' AND agent_id = $agent::text)))`;
/** A turn of the calling thread, or one the caller's agent wrote anywhere. */
const TURN_ARM = `(source = 'turn' AND (thread_id = $thread::text OR agent_id = $agent::text))`;
/** A skill of the request's only_refs that is for every agent or for the caller's agent. */
const SKILL_ARM = `(source = 'skill' AND source_id = ANY($only_refs::text[]) AND (scope = 'all_agents' OR agent_id = $agent::text))`;
/**
 * A file the files tool lets the caller read: in its own folder; shared, while it may address the
 * shared root (which never shows `uploads/`); or an upload attached to its task, matched by full
 * path and sha256.
 */
const FILE_ARM = `(source = 'file' AND ((scope = 'agent_folder' AND agent_id = $agent::text) OR (scope = 'shared' AND $shared_allowed::boolean AND NOT starts_with(source_path, 'uploads/')) OR (scope = 'upload' AND (source_path, file_sha256) IN (SELECT * FROM unnest($att_paths::text[], $att_shas::text[])))))`;
/** The arm of a source nobody may read, and the fragment when no arm is left. */
const NOTHING = 'false';
/** What a search that is not outside content adds: no row with untrusted or tainted text. */
const TRUSTED_ONLY = `trust = 'trusted' AND taint = '{}'`;

/** Whether one attachment entry is well formed, as the files tool reads it (path, version, sha256). */
function isAttachment(ref: unknown): ref is AttachmentRef {
  if (typeof ref !== 'object' || ref === null) return false;
  const { path, version, sha256 } = ref as Record<string, unknown>;
  return typeof path === 'string' && Number.isInteger(version) && typeof sha256 === 'string';
}

/** The {path, sha256} of each well-formed entry of a task_source_attachments value. */
function attachmentsOf(refs: unknown): AttachmentRef[] {
  if (!Array.isArray(refs)) return [];
  return refs.filter(isAttachment).map(({ path, sha256 }) => ({ path, sha256 }));
}

/**
 * Who asks: the agent that owns the task, whether the task is a sub-agent's, and what the files
 * tool lets that agent read for this task (the shared root, the task's attachments).
 * @param c - a client inside the user's transaction (app.user_id set).
 * @param taskId - the calling task.
 * @returns the caller's scope.
 * @throws ConnectError NotFound `task_unknown` when the task is not one of this user's.
 */
export async function callerScope(c: Db, taskId: string): Promise<CallerScope> {
  const res = await c.query<{ agent_id: string; sub_agent: boolean }>(TASK_SCOPE_SQL, [taskId]);
  const row = res.rows[0];
  if (!row) throw new ConnectError('task_unknown', Code.NotFound);
  const files = await c.query<{ shared_allowed: boolean; refs: unknown }>(FILE_SCOPE_SQL, [
    taskId,
    row.agent_id,
  ]);
  const { shared_allowed: sharedAllowed, refs } = files.rows[0] ?? {
    shared_allowed: false,
    refs: null,
  };
  return {
    agentId: row.agent_id,
    subAgent: row.sub_agent,
    sharedAllowed,
    attachments: attachmentsOf(refs),
  };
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
function armOf(source: RetrievalSource, hasOnlyRefs: boolean): string {
  if (source === 'memory') return MEMORY_ARM;
  if (source === 'history') return TURN_ARM;
  if (source === 'skills') return hasOnlyRefs ? SKILL_ARM : NOTHING;
  return FILE_ARM;
}

/**
 * The WHERE fragment of the scope rule: one OR-arm per requested source, over the named
 * parameters `$agent`, `$thread`, `$only_refs`, `$shared_allowed`, `$att_paths` and `$att_shas`
 * (numbered by {@link bind}).
 * @param sources - the requested sources.
 * @param hasOnlyRefs - whether the request carries a non-empty only_refs.
 * @returns the fragment; when every source is trusted it also requires trusted, untainted rows.
 */
export function scopeSql(sources: readonly RetrievalSource[], hasOnlyRefs: boolean): string {
  const arms = sources.map((s) => armOf(s, hasOnlyRefs));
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
