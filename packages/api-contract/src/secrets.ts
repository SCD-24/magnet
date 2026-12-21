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

export const SECRET_MAX_VALUE_LENGTH = 8_192;

export const SECRET_MIN_SECRET_VALUE_LENGTH = 8;

export const SECRET_STATUSES = ['pending', 'set', 'revoked'] as const;

const NAME_RE = new RegExp(SECRET_NAME_PATTERN);
const HOST_LABEL_RE = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;
const ALL_DIGITS_RE = /^[0-9]+$/;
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

function isDnsHost(host: string): boolean {
  const labels = host.split('.');
  return (
    host.length <= MAX_HOST_LENGTH &&
    labels.every((label) => HOST_LABEL_RE.test(label)) &&
    !ALL_DIGITS_RE.test(labels[labels.length - 1] ?? '')
  );
}

export function isBlockedHeaderName(name: string): boolean {
  const lower = name.toLowerCase();
  return BLOCKED_HEADERS.includes(lower) || lower.startsWith(BLOCKED_HEADER_PREFIX);
}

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

export const SecretScheme = z.enum(SECRET_SCHEMES);
export type SecretScheme = z.infer<typeof SecretScheme>;

const InjectionLocation = z.enum(SECRET_INJECTION_LOCATIONS);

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

const SecretValues = z.array(SecretValue).min(SECRET_MIN_INJECTIONS).max(SECRET_MAX_INJECTIONS);

export const SecretStatus = z.enum(SECRET_STATUSES);
export type SecretStatus = z.infer<typeof SecretStatus>;

type SchemeFields = { scheme: SecretScheme; header?: string; username?: string };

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

function refuse(ctx: z.RefinementCtx, path: (string | number)[], message: string): void {
  ctx.addIssue({ code: 'custom', path, message });
}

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

function checkAgentIds(ids: string[], ctx: z.RefinementCtx): void {
  if (new Set(ids).size !== ids.length) {
    ctx.addIssue({ code: 'custom', path: ['agentIds'], message: 'agentIds must be unique' });
  }
}

function checkRouting(req: RoutingInput, host: string, ctx: z.RefinementCtx): void {
  checkPrefixes(req.pathPrefixes ?? [], host, ctx);
  checkAgentIds(req.agentIds ?? [], ctx);
}

export const CreateSecretRequest = z
  .object({
    name: SecretName,
    host: SecretHost,
    scheme: SecretScheme,
    header: z.string().optional(),
    username: z.string().optional(),
    value: SecretValue.optional(),
    injections: SecretInjections.optional(),
    values: SecretValues.optional(),
    pathPrefixes: PathPrefixes.default([]),
    agentIds: AgentIds.default([]),
    unscopedDefault: z.boolean().default(false),
    respectExistingAuth: z.boolean().default(false),
  })
  .strict()
  .superRefine((req, ctx) => {
    checkSchemeFields(req, ctx);
    checkValueFields(req, ctx);
    checkRouting(req, req.host, ctx);
  });
export type CreateSecretRequest = z.infer<typeof CreateSecretRequest>;

export const SetSecretValueRequest = z
  .object({ value: SecretValue.optional(), values: SecretValues.optional() })
  .strict()
  .superRefine((req, ctx) => {
    if ((req.value === undefined) === (req.values === undefined)) {
      refuse(ctx, [], 'exactly one of value or values is required');
    }
  });
export type SetSecretValueRequest = z.infer<typeof SetSecretValueRequest>;

export const UpdateSecretRoutingRequest = z
  .object({
    pathPrefixes: PathPrefixes.optional(),
    agentIds: AgentIds.optional(),
    unscopedDefault: z.boolean().optional(),
    respectExistingAuth: z.boolean().optional(),
    askEachTime: z.boolean().optional(),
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
export type UpdateSecretRoutingRequest = z.infer<typeof UpdateSecretRoutingRequest>;

const SecretInjectionSummary = z.object({
  in: InjectionLocation,
  name: z.string(),
  secret: z.boolean(),
});

export const SecretSummary = z.object({
  id: z.guid({ error: 'Invalid uuid' }),
  name: z.string(),
  host: z.string(),
  scheme: SecretScheme,
  status: SecretStatus,
  reason: z.string().nullable(),
  requestedByAgent: z.string().nullable(),
  taskId: z.string().nullable(),
  threadId: z.string().nullable().optional(),
  createdAt: z.string(),
  setAt: z.string().nullable(),
  pathPrefixes: z.array(z.string()),
  agentIds: z.array(z.string()),
  unscopedDefault: z.boolean(),
  respectExistingAuth: z.boolean(),
  askEachTime: z.boolean(),
  allowUnattended: z.boolean(),
  injections: z.array(SecretInjectionSummary),
});
export type SecretSummary = z.infer<typeof SecretSummary>;

export const SECRET_ACTIVITY_PAGE = 20;
export const SECRET_ACTIVITY_MAX_PAGE = 50;
export const SECRET_ACTIVITY_ROUTINE_NAME_MAX = 60;

const ActivityBase = { id: z.string(), at: z.string() };

export const SecretActivityUsed = z.object({
  ...ActivityBase,
  kind: z.literal('used'),
  host: z.string(),
  routineName: z.string().nullable(),
  routineGone: z.boolean(),
  commandHash: z.string().nullable(),
});

export const SecretActivityChanged = z.object({
  ...ActivityBase,
  kind: z.literal('changed'),
  to: z.boolean(),
  byYou: z.boolean(),
});

export const SecretActivityRow = z.discriminatedUnion('kind', [
  SecretActivityUsed,
  SecretActivityChanged,
]);
export type SecretActivityRow = z.infer<typeof SecretActivityRow>;

export const SecretActivityPage = z.object({
  rows: z.array(SecretActivityRow),
  next: z.string().nullable(),
});
export type SecretActivityPage = z.infer<typeof SecretActivityPage>;
