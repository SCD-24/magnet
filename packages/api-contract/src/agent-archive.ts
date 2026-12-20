import { z } from 'zod';
import { Agent, ErrorBody } from './model-selection.js';

export const AGENT_ARCHIVE_MAX_VERSION = 2_147_483_647;

export const ArchiveAgentQuery = z
  .object({
    expected_version: z
      .string()
      .regex(/^[1-9][0-9]{0,9}$/)
      .transform(Number)
      .pipe(z.number().int().min(1).max(AGENT_ARCHIVE_MAX_VERSION)),
  })
  .strict();
export type ArchiveAgentQuery = z.infer<typeof ArchiveAgentQuery>;

export const IncludeArchivedQuery = z
  .enum(['true', 'false'])
  .transform((value) => value === 'true');

export const ArchiveAgentConflictBody = ErrorBody.extend({
  code: z.literal('version_conflict'),
  agent: Agent,
}).strict();
export type ArchiveAgentConflictBody = z.infer<typeof ArchiveAgentConflictBody>;

export const ArchiveDefaultAgentBody = ErrorBody.extend({
  code: z.literal('default_agent'),
}).strict();
export type ArchiveDefaultAgentBody = z.infer<typeof ArchiveDefaultAgentBody>;

export const NotArchivedBody = ErrorBody.extend({
  code: z.literal('not_archived'),
}).strict();
export type NotArchivedBody = z.infer<typeof NotArchivedBody>;
