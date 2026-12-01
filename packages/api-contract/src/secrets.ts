import { z } from 'zod';
import { SECRET_NAME_PATTERN, SECRET_SCHEMES } from './first-party-tools-secrets.js';
import { normalizePrefix, SECRET_MAX_PATH_PREFIXES } from './secret-routing.js';

/** Longest secret value, in characters: the cap the model gateway enforces. */
export const SECRET_MAX_VALUE_LENGTH = 8_192;

/** Statuses a stored secret can have. */
export const SECRET_STATUSES = ['pending', 'set', 'revoked'] as const;

const NAME_RE = new RegExp(SECRET_NAME_PATTERN);
const HOST_LABEL_RE = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;
const ALL_DIGITS_RE = /^[0-9]+$/;
// Must match the egress proxy handle segment limit (MAX_SEGMENT_LEN in services/egress-proxy/src/credentials.rs):
// a longer host is stored but can never be injected.
const MAX_HOST_LENGTH = 128;
const HEADER_TOKEN_RE = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;
const BLOCKED_HEADERS = [
  'host',
  'content-length',
  'transfer-encoding',
  'connection',
  'keep-alive',
  'te',
  'trailer',
  'upgrade',
  'expect',
  'cookie',
  'x-execution-token',
];
const BLOCKED_HEADER_PREFIX = 'proxy-';
// eslint-disable-next-line no-control-regex -- rejecting control characters is the point
const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f]/;

/** A lowercase DNS name: no port, wildcard or IP address (an IPv4 literal has a numeric last label). */
function isDnsHost(host: string): boolean {
  const labels = host.split('.');
  return (
    host.length <= MAX_HOST_LENGTH &&
    labels.every((label) => HOST_LABEL_RE.test(label)) &&
    !ALL_DIGITS_RE.test(labels[labels.length - 1] ?? '')
  );
}

/** A header name no secret or pasted key may set: hop-by-hop, framing, Cookie and Proxy-*. */
export function isBlockedHeaderName(name: string): boolean {
  const lower = name.toLowerCase();
  return BLOCKED_HEADERS.includes(lower) || lower.startsWith(BLOCKED_HEADER_PREFIX);
}

/** A header name that is a token and is not one a secret may set (see isBlockedHeaderName). */
function isSecretHeader(header: string): boolean {
  return HEADER_TOKEN_RE.test(header) && !isBlockedHeaderName(header);
}

const SecretName = z.string().regex(NAME_RE, 'name must match [a-z0-9-]{1,40}');
const SecretHost = z.string().refine(isDnsHost, 'host must be a lowercase DNS name');
const SecretValue = z
  .string()
  .min(1, 'value is required')
  .max(SECRET_MAX_VALUE_LENGTH, 'value is too long')
  .refine((value) => !CONTROL_CHARS_RE.test(value), 'value must not contain control characters');

/** How a secret is sent: one of the schemes the tool schema lists. */
export const SecretScheme = z.enum(SECRET_SCHEMES);
/** Inferred type of {@link SecretScheme}. */
export type SecretScheme = z.infer<typeof SecretScheme>;

/** Status of a stored secret. */
export const SecretStatus = z.enum(SECRET_STATUSES);
/** Inferred type of {@link SecretStatus}. */
export type SecretStatus = z.infer<typeof SecretStatus>;

type SchemeFields = { scheme: SecretScheme; header?: string; username?: string };

/** A header is required for scheme `header` and forbidden otherwise. */
function checkHeaderField(req: SchemeFields, ctx: z.RefinementCtx): void {
  const header = req.header ?? '';
  if (req.scheme === 'header' && !isSecretHeader(header)) {
    ctx.addIssue({
      code: 'custom',
      path: ['header'],
      message:
        'header is required for scheme header and must not be a blocked header such as Host, Cookie or Proxy-*',
    });
  } else if (req.scheme !== 'header' && header !== '') {
    ctx.addIssue({
      code: 'custom',
      path: ['header'],
      message: 'header is only valid for scheme header',
    });
  }
}

/** A username is required for scheme `basic` (with no colon) and forbidden otherwise. */
function checkUsernameField(req: SchemeFields, ctx: z.RefinementCtx): void {
  const username = req.username ?? '';
  if (req.scheme === 'basic' && (username === '' || username.includes(':'))) {
    ctx.addIssue({
      code: 'custom',
      path: ['username'],
      message: 'username is required for scheme basic and must not contain a colon',
    });
  } else if (req.scheme !== 'basic' && username !== '') {
    ctx.addIssue({
      code: 'custom',
      path: ['username'],
      message: 'username is only valid for scheme basic',
    });
  }
}

/** Check the header and username against the scheme. */
function checkSchemeFields(req: SchemeFields, ctx: z.RefinementCtx): void {
  checkHeaderField(req, ctx);
  checkUsernameField(req, ctx);
}

const PathPrefixes = z.array(z.string()).max(SECRET_MAX_PATH_PREFIXES);
const AgentIds = z.array(z.string().min(1));

type RoutingInput = { pathPrefixes?: string[]; agentIds?: string[] };

/** Every prefix must normalize for `host` and stay unique once normalized. */
function checkPrefixes(prefixes: string[], host: string, ctx: z.RefinementCtx): void {
  const seen = new Set<string>();
  prefixes.forEach((raw, index) => {
    const res = normalizePrefix(raw, host);
    const reason = !res.ok ? res.reason : seen.has(res.prefix) ? 'is a duplicate' : null;
    if (reason !== null) {
      ctx.addIssue({
        code: 'custom',
        path: ['pathPrefixes', index],
        message: `path prefix ${reason}`,
      });
    } else if (res.ok) {
      seen.add(res.prefix);
    }
  });
}

/** Agent ids must be unique. */
function checkAgentIds(ids: string[], ctx: z.RefinementCtx): void {
  if (new Set(ids).size !== ids.length) {
    ctx.addIssue({ code: 'custom', path: ['agentIds'], message: 'agentIds must be unique' });
  }
}

/** Check the routing lists; `host` is where the prefixes are used (empty when not known yet). */
function checkRouting(req: RoutingInput, host: string, ctx: z.RefinementCtx): void {
  checkPrefixes(req.pathPrefixes ?? [], host, ctx);
  checkAgentIds(req.agentIds ?? [], ctx);
}

/** Body that creates a secret pinned to one host. The value is accepted once and never returned. */
export const CreateSecretRequest = z
  .object({
    name: SecretName,
    host: SecretHost,
    scheme: SecretScheme,
    header: z.string().optional(),
    username: z.string().optional(),
    value: SecretValue,
    /** Path prefixes the secret is limited to (stored canonical; empty = the whole host). */
    pathPrefixes: PathPrefixes.default([]),
    /** Agents the secret is attached to; empty = all agents. */
    agentIds: AgentIds.default([]),
    /** Also serves requests no prefix matches, when it has prefixes. */
    unscopedDefault: z.boolean().default(false),
    /** Leave a request alone when the agent already sent its own credentials. */
    respectExistingAuth: z.boolean().default(false),
  })
  .strict()
  .superRefine((req, ctx) => {
    checkSchemeFields(req, ctx);
    checkRouting(req, req.host, ctx);
  });
/** Inferred type of {@link CreateSecretRequest}. */
export type CreateSecretRequest = z.infer<typeof CreateSecretRequest>;

/** Body that sets the value of a secret. */
export const SetSecretValueRequest = z.object({ value: SecretValue }).strict();
/** Inferred type of {@link SetSecretValueRequest}. */
export type SetSecretValueRequest = z.infer<typeof SetSecretValueRequest>;

/**
 * Body that changes which requests a secret serves. Prefixes are validated here without host
 * case folding: the server normalizes them again with the secret's stored host.
 */
export const UpdateSecretRoutingRequest = z
  .object({
    pathPrefixes: PathPrefixes.optional(),
    agentIds: AgentIds.optional(),
    unscopedDefault: z.boolean().optional(),
    respectExistingAuth: z.boolean().optional(),
  })
  .strict()
  .superRefine((req, ctx) => {
    if (Object.keys(req).length === 0) {
      ctx.addIssue({ code: 'custom', message: 'at least one routing field is required' });
    }
    checkRouting(req, '', ctx);
  });
/** Inferred type of {@link UpdateSecretRoutingRequest}. */
export type UpdateSecretRoutingRequest = z.infer<typeof UpdateSecretRoutingRequest>;

/** A secret as the API lists it. The value is never part of it. */
export const SecretSummary = z.object({
  // z.guid: zod 3's uuid() accepted any 8-4-4-4-12 hex; zod 4's uuid() checks RFC bits.
  id: z.guid({ error: 'Invalid uuid' }),
  name: z.string(),
  host: z.string(),
  scheme: SecretScheme,
  status: SecretStatus,
  /** The reason the agent gave, or null when there is none. */
  reason: z.string().nullable(),
  requestedByAgent: z.string().nullable(),
  taskId: z.string().nullable(),
  /**
   * The thread or room of the task (its task.created's threadId); null when there is none or it
   * is not visible. Only the list (GET /v1/secrets) carries it.
   */
  threadId: z.string().nullable().optional(),
  createdAt: z.string(),
  /** When the value was set, or null if it never was. */
  setAt: z.string().nullable(),
  /** Canonical path prefixes; empty = the whole host. */
  pathPrefixes: z.array(z.string()),
  /** Attached agent ids; empty = all agents. */
  agentIds: z.array(z.string()),
  unscopedDefault: z.boolean(),
  respectExistingAuth: z.boolean(),
});
/** Inferred type of {@link SecretSummary}. */
export type SecretSummary = z.infer<typeof SecretSummary>;
