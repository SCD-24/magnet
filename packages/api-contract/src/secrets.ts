import { z } from 'zod';
import { SECRET_NAME_PATTERN, SECRET_SCHEMES } from './first-party-tools-secrets.js';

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
const FORBIDDEN_HEADERS = ['host', 'cookie'];
const FORBIDDEN_HEADER_PREFIX = 'proxy-';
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

/** A header name that is a token and is not one a secret may set (Host, Cookie, Proxy-*). */
function isSecretHeader(header: string): boolean {
  const lower = header.toLowerCase();
  const forbidden = FORBIDDEN_HEADERS.includes(lower) || lower.startsWith(FORBIDDEN_HEADER_PREFIX);
  return HEADER_TOKEN_RE.test(header) && !forbidden;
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
      message: 'header is required for scheme header and must not be Host, Cookie or Proxy-*',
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

/** Body that creates a secret pinned to one host. The value is accepted once and never returned. */
export const CreateSecretRequest = z
  .object({
    name: SecretName,
    host: SecretHost,
    scheme: SecretScheme,
    header: z.string().optional(),
    username: z.string().optional(),
    value: SecretValue,
  })
  .strict()
  .superRefine(checkSchemeFields);
/** Inferred type of {@link CreateSecretRequest}. */
export type CreateSecretRequest = z.infer<typeof CreateSecretRequest>;

/** Body that sets the value of a secret. */
export const SetSecretValueRequest = z.object({ value: SecretValue }).strict();
/** Inferred type of {@link SetSecretValueRequest}. */
export type SetSecretValueRequest = z.infer<typeof SetSecretValueRequest>;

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
  createdAt: z.string(),
  /** When the value was set, or null if it never was. */
  setAt: z.string().nullable(),
});
/** Inferred type of {@link SecretSummary}. */
export type SecretSummary = z.infer<typeof SecretSummary>;
