import { z } from 'zod';
import { Agent, ErrorBody } from './model-selection.js';

/** Largest `expected_version` a client may send; the definition version is a Postgres int4. */
export const AGENT_ARCHIVE_MAX_VERSION = 2_147_483_647;

/**
 * Query of `DELETE /v1/agents/{id}`: the `expected_version` (the agent's `version`, at least 1)
 * the caller last saw. A stale one is refused with 409 `version_conflict`.
 */
export const ArchiveAgentQuery = z
  .object({
    expected_version: z
      .string()
      .regex(/^[1-9][0-9]{0,9}$/)
      .transform(Number)
      .pipe(z.number().int().min(1).max(AGENT_ARCHIVE_MAX_VERSION)),
  })
  .strict();
/** Parsed type of {@link ArchiveAgentQuery}. */
export type ArchiveAgentQuery = z.infer<typeof ArchiveAgentQuery>;

/** Value of the `include_archived` query on `GET /v1/agents`: `true` or `false`. */
export const IncludeArchivedQuery = z
  .enum(['true', 'false'])
  .transform((value) => value === 'true');

/** 409 body of a stale archive: carries the current agent. Strict. */
export const ArchiveAgentConflictBody = ErrorBody.extend({
  code: z.literal('version_conflict'),
  agent: Agent,
}).strict();
/** Inferred type of {@link ArchiveAgentConflictBody}. */
export type ArchiveAgentConflictBody = z.infer<typeof ArchiveAgentConflictBody>;

/** 409 body when the agent is the user's default agent, which cannot be archived. Strict. */
export const ArchiveDefaultAgentBody = ErrorBody.extend({
  code: z.literal('default_agent'),
}).strict();
/** Inferred type of {@link ArchiveDefaultAgentBody}. */
export type ArchiveDefaultAgentBody = z.infer<typeof ArchiveDefaultAgentBody>;

/**
 * 409 body of a permanent delete (`DELETE /v1/agents/{id}/permanent` or `DELETE /v1/rooms/{id}`)
 * of something that is not archived yet: archive first. Strict.
 */
export const NotArchivedBody = ErrorBody.extend({
  code: z.literal('not_archived'),
}).strict();
/** Inferred type of {@link NotArchivedBody}. */
export type NotArchivedBody = z.infer<typeof NotArchivedBody>;
