import { z } from 'zod';
import { ErrorBody } from './model-selection.js';

/** Crockford base32 ULID; the first char is 0-7 because a ULID is 128 bits. Same as rooms.ts. */
const ULID_PATTERN = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/;
const ulidId = z.string().regex(ULID_PATTERN, 'must be a ULID');

/** Body of `PUT /v1/me/default-agent`: the agent to make the user's default. Strict. */
export const SetDefaultAgentRequest = z.object({ agentId: ulidId }).strict();
/** Inferred type of {@link SetDefaultAgentRequest}. */
export type SetDefaultAgentRequest = z.infer<typeof SetDefaultAgentRequest>;

/** 200 body of `PUT /v1/me/default-agent`: the agent that is now the user's default. Strict. */
export const SetDefaultAgentResponse = z.object({ defaultAgentId: ulidId }).strict();
/** Inferred type of {@link SetDefaultAgentResponse}. */
export type SetDefaultAgentResponse = z.infer<typeof SetDefaultAgentResponse>;

/** 404 body of `PUT /v1/me/default-agent`: the agent does not exist (or is not the caller's). Strict. */
export const DefaultAgentNotFoundBody = ErrorBody.extend({
  code: z.literal('not_found'),
}).strict();
/** Inferred type of {@link DefaultAgentNotFoundBody}. */
export type DefaultAgentNotFoundBody = z.infer<typeof DefaultAgentNotFoundBody>;

/** 409 body of `PUT /v1/me/default-agent`: the agent is archived and cannot be the default. Strict. */
export const DefaultAgentArchivedBody = ErrorBody.extend({
  code: z.literal('agent_archived'),
}).strict();
/** Inferred type of {@link DefaultAgentArchivedBody}. */
export type DefaultAgentArchivedBody = z.infer<typeof DefaultAgentArchivedBody>;
