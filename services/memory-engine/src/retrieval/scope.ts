import { Code, ConnectError } from '@connectrpc/connect';
import { searchBringsOutsideContent } from '@magnet/api-contract/retrieval';
import type { RetrievalSource } from '@magnet/api-contract/retrieval';
import type { Db } from './sources.js';

export interface AttachmentRef {
  readonly path: string;
  readonly sha256: string;
}

export interface CallerScope {
  readonly agentId: string;
  readonly subAgent: boolean;
  readonly sharedAllowed: boolean;
  readonly attachments: readonly AttachmentRef[];
}

export interface Bound {
  readonly text: string;
  readonly values: unknown[];
}

const TASK_SCOPE_SQL = 'SELECT agent_id, sub_agent FROM runtime.retrieval_task_scope($1)';
const FILE_SCOPE_SQL = `SELECT
    COALESCE((SELECT NOT (s.isolated AND NOT s.shared_enabled) FROM computer.agent_settings s
      WHERE s.user_id = current_setting('app.user_id', true) AND s.agent_id = $2), true)
      AS shared_allowed,
    computer.task_source_attachments($1, $2) AS refs`;

export const INDEX_SOURCE: Readonly<Record<RetrievalSource, string>> = {
  memory: 'memory',
  history: 'turn',
  skills: 'skill',
  files: 'file',
};

const MEMORY_ARM = `(source = 'memory' AND trust = 'trusted' AND (scope IN ('team', 'profile') OR (scope = 'private' AND agent_id = $agent::text)))`;
const TURN_ARM = `(source = 'turn' AND (thread_id = $thread::text OR agent_id = $agent::text))`;
const SKILL_ARM = `(source = 'skill' AND source_id = ANY($only_refs::text[]) AND (scope = 'all_agents' OR agent_id = $agent::text))`;
const FILE_ARM = `(source = 'file' AND ((scope = 'agent_folder' AND agent_id = $agent::text) OR (scope = 'shared' AND $shared_allowed::boolean AND NOT starts_with(source_path, 'uploads/')) OR (scope = 'upload' AND (source_path, file_sha256) IN (SELECT * FROM unnest($att_paths::text[], $att_shas::text[])))))`;
const NOTHING = 'false';
const TRUSTED_ONLY = `trust = 'trusted' AND taint = '{}'`;

function isAttachment(ref: unknown): ref is AttachmentRef {
  if (typeof ref !== 'object' || ref === null) return false;
  const { path, version, sha256 } = ref as Record<string, unknown>;
  return typeof path === 'string' && Number.isInteger(version) && typeof sha256 === 'string';
}

function attachmentsOf(refs: unknown): AttachmentRef[] {
  if (!Array.isArray(refs)) return [];
  return refs.filter(isAttachment).map(({ path, sha256 }) => ({ path, sha256 }));
}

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

export function trustedOnly(sources: unknown): boolean {
  return !searchBringsOutsideContent(sources);
}

function armOf(source: RetrievalSource, hasOnlyRefs: boolean): string {
  if (source === 'memory') return MEMORY_ARM;
  if (source === 'history') return TURN_ARM;
  if (source === 'skills') return hasOnlyRefs ? SKILL_ARM : NOTHING;
  return FILE_ARM;
}

export function scopeSql(sources: readonly RetrievalSource[], hasOnlyRefs: boolean): string {
  const arms = sources.map((s) => armOf(s, hasOnlyRefs));
  const any = arms.length === 0 ? NOTHING : `(${arms.join(' OR ')})`;
  return trustedOnly(sources) ? `${TRUSTED_ONLY} AND ${any}` : any;
}

export function bind(sql: string, named: Readonly<Record<string, unknown>>): Bound {
  const names: string[] = [];
  const text = sql.replace(/\$([a-z_]+)/g, (_match, name: string) => {
    if (!Object.hasOwn(named, name)) throw new Error(`unbound parameter ${name}`);
    if (!names.includes(name)) names.push(name);
    return `$${String(names.indexOf(name) + 1)}`;
  });
  return { text, values: names.map((name) => named[name]) };
}
