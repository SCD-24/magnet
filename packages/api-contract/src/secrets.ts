import { z } from 'zod';
import {
  SECRET_INJECTION_LOCATIONS,
  SECRET_MAX_HEADER_NAME_LENGTH,
  SECRET_MAX_INJECTIONS,
  SECRET_MIN_INJECTIONS,
  SECRET_NAME_PATTERN,
  SECRET_SCHEMES,
} from './first-party-tools-secrets.js';
import { normalizePrefix, SECRET_MAX_PATH_PREFIXES } from './secret-routing.js';

/** Longest secret value, in characters: the cap the model gateway enforces. */
export const SECRET_MAX_VALUE_LENGTH = 8_192;

/** Shortest value of a `secret: true` entry of a `headers` secret, in characters. */
export const SECRET_MIN_SECRET_VALUE_LENGTH = 8;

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

const InjectionLocation = z.enum(SECRET_INJECTION_LOCATIONS);

/** One header of a `headers` secret as requested: its name and whether its value is secret. */
export const SecretInjection = z
  .object({
    in: InjectionLocation.default('header'),
    name: z
      .string()
      .max(SECRET_MAX_HEADER_NAME_LENGTH, 'header name is too long')
      .refine(
        isSecretHeader,
        'name must be a header name that is not blocked, such as Host, Cookie or Proxy-*',
      ),
    secret: z.boolean(),
  })
  .strict();
/** Inferred type of {@link SecretInjection}. */
export type SecretInjection = z.infer<typeof SecretInjection>;

const SecretInjections = z
  .array(SecretInjection)
  .min(SECRET_MIN_INJECTIONS)
  .max(SECRET_MAX_INJECTIONS)
  .refine(
    (list) => new Set(list.map((entry) => entry.name.toLowerCase())).size === list.length,
    'header names must be distinct, ignoring case',
  )
  .refine((list) => list.some((entry) => entry.secret), 'at least one entry must be secret');

/** The values of a `headers` secret, in the order of its injections. */
const SecretValues = z.array(SecretValue).min(SECRET_MIN_INJECTIONS).max(SECRET_MAX_INJECTIONS);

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

type ValueFields = {
  scheme: SecretScheme;
  value?: string;
  injections?: SecretInjection[];
  values?: string[];
};

/** Add an issue on `field`. The message is fixed text: it never carries a value. */
function refuse(ctx: z.RefinementCtx, path: (string | number)[], message: string): void {
  ctx.addIssue({ code: 'custom', path, message });
}

/** One value per injection, and each secret one long enough. */
function checkAlignedValues(
  injections: SecretInjection[],
  values: string[],
  ctx: z.RefinementCtx,
): void {
  if (values.length !== injections.length) {
    refuse(ctx, ['values'], 'values must have one entry per injection');
    return;
  }
  injections.forEach((entry, index) => {
    if (entry.secret && (values[index] ?? '').length < SECRET_MIN_SECRET_VALUE_LENGTH) {
      refuse(
        ctx,
        ['values', index],
        `a secret value needs at least ${SECRET_MIN_SECRET_VALUE_LENGTH} characters`,
      );
    }
  });
}

/** Scheme `headers` takes injections and values; every other scheme takes one value. */
function checkValueFields(req: ValueFields, ctx: z.RefinementCtx): void {
  const several = req.scheme === 'headers';
  for (const field of ['injections', 'values'] as const) {
    if (several !== (req[field] !== undefined)) {
      const rule = several ? 'is required for' : 'is only valid for';
      refuse(ctx, [field], `${field} ${rule} scheme headers`);
    }
  }
  if (several === (req.value !== undefined)) {
    const message = several ? 'value is not valid for scheme headers' : 'value is required';
    refuse(ctx, ['value'], message);
  }
  if (several && req.injections && req.values) {
    checkAlignedValues(req.injections, req.values, ctx);
  }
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

/** Body that creates a secret pinned to one host. Values are accepted once; secret ones are never returned. */
export const CreateSecretRequest = z
  .object({
    name: SecretName,
    host: SecretHost,
    scheme: SecretScheme,
    header: z.string().optional(),
    username: z.string().optional(),
    /** The value; every scheme but `headers`. */
    value: SecretValue.optional(),
    /** The headers of a `headers` secret. */
    injections: SecretInjections.optional(),
    /** One value per injection, in order; only for `headers`. */
    values: SecretValues.optional(),
    /** Path prefixes the secret is limited to (stored canonical; empty = the whole host). */
    pathPrefixes: PathPrefixes.default([]),
    /** Agents the secret is attached to; empty = no agent may use it (#45 W8). */
    agentIds: AgentIds.default([]),
    /** Also serves requests no prefix matches, when it has prefixes. */
    unscopedDefault: z.boolean().default(false),
    /** Leave a request alone when the agent already sent its own credentials. */
    respectExistingAuth: z.boolean().default(false),
  })
  .strict()
  .superRefine((req, ctx) => {
    checkSchemeFields(req, ctx);
    checkValueFields(req, ctx);
    checkRouting(req, req.host, ctx);
  });
/** Inferred type of {@link CreateSecretRequest}. */
export type CreateSecretRequest = z.infer<typeof CreateSecretRequest>;

/**
 * Body that sets the value of a secret: `value`, or `values` for a `headers` secret. The server
 * checks it against the stored secret (scheme, number of values, secret value length).
 */
export const SetSecretValueRequest = z
  .object({ value: SecretValue.optional(), values: SecretValues.optional() })
  .strict()
  .superRefine((req, ctx) => {
    if ((req.value === undefined) === (req.values === undefined)) {
      refuse(ctx, [], 'exactly one of value or values is required');
    }
  });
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
    /** "Ask me each time": the egress proxy injects the secret only while a window is open. */
    askEachTime: z.boolean().optional(),
    /**
     * "Allow routines and unattended runs to use this secret" (#198). Only the signed-in owner
     * sends it (turning it on needs a fresh step-up); never both this and `askEachTime` true.
     */
    allowUnattended: z.boolean().optional(),
  })
  .strict()
  .superRefine((req, ctx) => {
    if (Object.keys(req).length === 0) {
      ctx.addIssue({ code: 'custom', message: 'at least one routing field is required' });
    }
    if (req.askEachTime === true && req.allowUnattended === true) {
      refuse(ctx, ['allowUnattended'], 'allowUnattended and askEachTime cannot both be true');
    }
    checkRouting(req, '', ctx);
  });
/** Inferred type of {@link UpdateSecretRoutingRequest}. */
export type UpdateSecretRoutingRequest = z.infer<typeof UpdateSecretRoutingRequest>;

/** One header of a listed `headers` secret. */
const SecretInjectionSummary = z.object({
  in: InjectionLocation,
  name: z.string(),
  secret: z.boolean(),
});

/** A secret as the API lists it. Values are never part of it. */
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
  /** Attached agent ids; empty = no agent may use it (#45 W8). */
  agentIds: z.array(z.string()),
  unscopedDefault: z.boolean(),
  respectExistingAuth: z.boolean(),
  /** "Ask me each time": injected only while a secret window is open; may lag up to ~30 s. */
  askEachTime: z.boolean(),
  /** The owner let routines and unattended runs use it with `exec` `with_secret` (#198). */
  allowUnattended: z.boolean(),
  /** The headers of a `headers` secret; empty for other schemes. */
  injections: z.array(SecretInjectionSummary),
});
/** Inferred type of {@link SecretSummary}. */
export type SecretSummary = z.infer<typeof SecretSummary>;
