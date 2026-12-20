import { z } from 'zod';
import { ErrorBody } from './model-selection.js';

const ULID_PATTERN = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/;
const ulidId = z.string().regex(ULID_PATTERN, 'must be a ULID');

export const SetDefaultAgentRequest = z.object({ agentId: ulidId }).strict();
export type SetDefaultAgentRequest = z.infer<typeof SetDefaultAgentRequest>;

export const SetDefaultAgentResponse = z.object({ defaultAgentId: ulidId }).strict();
export type SetDefaultAgentResponse = z.infer<typeof SetDefaultAgentResponse>;

export const DefaultAgentNotFoundBody = ErrorBody.extend({
  code: z.literal('not_found'),
}).strict();
export type DefaultAgentNotFoundBody = z.infer<typeof DefaultAgentNotFoundBody>;

export const DefaultAgentArchivedBody = ErrorBody.extend({
  code: z.literal('agent_archived'),
}).strict();
export type DefaultAgentArchivedBody = z.infer<typeof DefaultAgentArchivedBody>;
