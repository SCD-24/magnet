import type {
  CreateSecretRequest,
  SecretScheme,
  SecretStatus,
  SecretSummary,
  UpdateSecretRoutingRequest,
} from '@magnet/api-contract/secrets';
import { ApiError, isUnauthorized, send, withQuery, type ApiConfig } from './api';
import { parseSecretWhere, type SecretWhereMap } from './secretWhere';

const REASON_CONFLICT = 'secret_conflict';
const REASON_REVOKED = 'secret_revoked';
const REASON_NOT_REVOKED = 'secret_not_revoked';
const REASON_TIMEOUT = 'secrets_timeout';
const TEXT_IN_USE =
  'That name or host is already in use. A revoked name stays taken until its record is deleted, so choose another.';
const TEXT_NOT_REVOKED = 'Only revoked secrets can be deleted.';
const TEXT_REVOKED = 'This secret was revoked. Add a new one in Settings.';
const TEXT_INVALID = 'That was not accepted. Check it and try again.';
const TEXT_TOO_LONG = 'That value is too long.';
const TEXT_GONE = 'This secret no longer exists.';
const TEXT_UNREACHABLE = 'Could not reach the secret store. Try again.';
const TEXT_TIMED_OUT =
  'The secret store took too long, so this was not saved. Check the list, then try again.';
const TEXT_FAILED = 'Something went wrong. Try again.';
const HTTP_BAD_GATEWAY = 502;
const HTTP_UNAVAILABLE = 503;
const NAME_HELP = 'Lowercase letters, numbers and hyphens, up to 40 characters.';
const HOST_HELP = 'The one host this secret is sent to, such as api.example.com.';

/** Filters of GET /v1/secrets. */
export interface SecretsQuery {
  status?: SecretStatus;
  taskId?: string;
}

/** Fewest headers of a `headers` secret, as the API takes it. */
export const MIN_SECRET_HEADERS = 2;
/** Most headers of a `headers` secret. */
export const MAX_SECRET_HEADERS = 4;
/** Shortest value of a secret entry of a `headers` secret. */
export const MIN_SECRET_VALUE_LENGTH = 8;

/** What is typed for a secret: one value, or one per header of a `headers` secret, in order. */
export type SecretEntry = string | string[];

/** A non-secret header value the API gives back. */
export interface PublicSecretValue {
  name: string;
  value: string;
}

/** Calls of the secrets API (`/v1/secrets`). A secret value goes out once and never comes back. */
export interface SecretsApi {
  /** The caller's secrets, as summaries without their values. */
  list(query?: SecretsQuery): Promise<SecretSummary[]>;
  /**
   * Where each secret works, per computer, as the server decides it (`GET /v1/secrets/where`).
   * Optional so partial fakes need none; `secretsApi` always sets it.
   */
  where?(): Promise<SecretWhereMap>;
  create(body: CreateSecretRequest): Promise<SecretSummary>;
  /** Changes which requests a secret serves; answers the updated summary. */
  updateRouting(id: string, body: UpdateSecretRoutingRequest): Promise<SecretSummary>;
  /** Fills a pending secret or replaces the value of a set one. */
  setValue(id: string, value: SecretEntry): Promise<SecretSummary>;
  /** The non-secret values of a set `headers` secret; empty for pending and other secrets. */
  publicValues(id: string): Promise<PublicSecretValue[]>;
  /** Removes the value and marks the secret revoked; its name stays taken until the record is deleted. */
  revoke(id: string): Promise<void>;
  /** Deletes the record of a revoked secret, which frees its name. */
  deleteRecord(id: string): Promise<void>;
}

/**
 * Secret calls against platform-api.
 * @param config - base URLs and token getter.
 * @returns the secrets client.
 */
export function secretsApi(config: ApiConfig): SecretsApi {
  const base = `${config.apiUrl}/v1/secrets`;
  const one = (id: string): string => `${base}/${encodeURIComponent(id)}`;
  return {
    list: (query = {}) => send<SecretSummary[]>(config, withQuery(base, query)),
    where: () => send<unknown>(config, `${base}/where`).then(parseSecretWhere),
    create: (body) => send<SecretSummary>(config, base, body),
    updateRouting: (id, body) => send<SecretSummary>(config, `${one(id)}/routing`, body, 'PATCH'),
    setValue: (id, value) => {
      const body = Array.isArray(value) ? { values: value } : { value };
      return send<SecretSummary>(config, `${one(id)}/value`, body, 'PUT');
    },
    publicValues: (id) =>
      send<{ values: PublicSecretValue[] }>(config, `${one(id)}/public-values`).then(
        (answer) => answer.values,
      ),
    revoke: (id) => send<void>(config, one(id), undefined, 'DELETE'),
    deleteRecord: (id) => send<void>(config, `${one(id)}/record`, undefined, 'DELETE'),
  };
}

/** The server's sentence for a name or route clash, or the fixed text when it sent none. */
function clashText(body: unknown): string {
  const message = (body as { message?: unknown } | null)?.message;
  return typeof message === 'string' && message !== '' ? message : TEXT_IN_USE;
}

/** The text of a 409: the server's own sentence for a clash, fixed text otherwise. */
function conflictText(error: ApiError): string {
  if (error.reason === REASON_REVOKED) return TEXT_REVOKED;
  if (error.reason === REASON_NOT_REVOKED) return TEXT_NOT_REVOKED;
  return error.reason === REASON_CONFLICT ? clashText(error.body) : TEXT_FAILED;
}

/**
 * Turns a failed secret call into a short fixed sentence; nothing from the error is shown.
 * @param error - the thrown value.
 * @returns text safe to show next to the field.
 */
export function secretErrorText(error: unknown): string {
  if (!(error instanceof ApiError)) return TEXT_FAILED;
  if (error.code === 'conflict') return conflictText(error);
  if (error.code === 'validation') return TEXT_INVALID;
  if (error.code === 'too_large') return TEXT_TOO_LONG;
  if (error.code === 'not_found') return TEXT_GONE;
  if (error.reason === REASON_TIMEOUT) return TEXT_TIMED_OUT;
  const down = error.status === HTTP_BAD_GATEWAY || error.status === HTTP_UNAVAILABLE;
  return down ? TEXT_UNREACHABLE : TEXT_FAILED;
}

/**
 * Whether a failure means the session ended.
 * @param error - the thrown value.
 * @returns true for an unauthorized ApiError.
 */
export function isSecretAuthError(error: unknown): boolean {
  return isUnauthorized(error);
}

/** One header row of the Add form; its value is held apart, with the other typed values. */
export interface SecretHeaderRow {
  name: string;
  secret: boolean;
}

/** A new header row: no name, secret until unchecked. */
export const NEW_HEADER_ROW: SecretHeaderRow = { name: '', secret: true };

/** The Add form's fields other than the values. */
export interface SecretFields {
  name: string;
  host: string;
  scheme: SecretScheme;
  header: string;
  username: string;
  /** The rows of scheme `headers`; ignored by the others. */
  headers: SecretHeaderRow[];
  pathPrefixes: string[];
  agentIds: string[];
  unscopedDefault: boolean;
  respectExistingAuth: boolean;
}

/** An empty Add form. */
export const NO_SECRET_FIELDS: SecretFields = {
  name: '',
  host: '',
  scheme: 'bearer',
  header: '',
  username: '',
  headers: [NEW_HEADER_ROW, NEW_HEADER_ROW],
  pathPrefixes: [],
  agentIds: [],
  unscopedDefault: false,
  respectExistingAuth: false,
};

/** One text field of the Add form. */
export interface SecretFieldSpec {
  key: 'name' | 'host' | 'header' | 'username';
  label: string;
  help?: string;
}

/** The text fields every scheme needs. */
export const BASE_SECRET_FIELDS: SecretFieldSpec[] = [
  { key: 'name', label: 'Name', help: NAME_HELP },
  { key: 'host', label: 'Host', help: HOST_HELP },
];
/** The fields a scheme adds; the API refuses them for any other scheme. */
export const SCHEME_SECRET_FIELDS: Record<SecretScheme, SecretFieldSpec[]> = {
  bearer: [],
  basic: [{ key: 'username', label: 'Username' }],
  header: [{ key: 'header', label: 'Header name' }],
  headers: [],
};

/** Trims each entry and drops the blank ones. */
function trimmedEntries(items: string[]): string[] {
  return items.map((item) => item.trim()).filter((item) => item !== '');
}

/**
 * The typed values lined up with their headers: one string per header, empty where none is typed.
 * @param headers - the headers or rows, in order.
 * @param values - what was typed, by position.
 * @returns one value per header.
 */
export function alignedValues(headers: readonly unknown[], values: string[]): string[] {
  return headers.map((_header, index) => values[index] ?? '');
}

/**
 * Whether every header has a value and each secret one is long enough.
 * @param headers - the headers, in order.
 * @param values - one value per header.
 * @returns true when the values can be sent.
 */
export function headerValuesComplete(
  headers: readonly { secret: boolean }[],
  values: string[],
): boolean {
  const typed = alignedValues(headers, values);
  return headers.every(
    ({ secret }, index) => typed[index]!.length >= (secret ? MIN_SECRET_VALUE_LENGTH : 1),
  );
}

/** Names filled in and distinct ignoring case, and at least one header secret. */
function headerRowsValid(rows: SecretHeaderRow[]): boolean {
  const names = rows.map((row) => row.name.trim().toLowerCase());
  const distinct = new Set(names).size === names.length;
  return distinct && !names.includes('') && rows.some((row) => row.secret);
}

/** The value part of a create body: `injections` and `values` for `headers`, else `value`. */
function valuePart(fields: SecretFields, entered: SecretEntry) {
  if (!Array.isArray(entered)) return { value: entered };
  const injections = fields.headers.map(({ name, secret }) => ({
    in: 'header' as const,
    name: name.trim(),
    secret,
  }));
  return { injections, values: entered };
}

/**
 * The request body of a new secret: a scheme's own field is sent only for that scheme; the
 * routing fields are always sent, with the API's defaults when the form leaves them empty.
 * @param fields - the form's fields.
 * @param entered - the value, or the header values for `headers`; passed through and not kept.
 * @returns the body of POST /v1/secrets.
 */
export function createSecretBody(fields: SecretFields, entered: SecretEntry): CreateSecretRequest {
  const { name, host, scheme } = fields;
  const own = SCHEME_SECRET_FIELDS[scheme].map(({ key }) => [key, fields[key].trim()]);
  return {
    name: name.trim(),
    host: host.trim(),
    scheme,
    ...valuePart(fields, entered),
    ...Object.fromEntries(own),
    pathPrefixes: trimmedEntries(fields.pathPrefixes),
    agentIds: trimmedEntries(fields.agentIds),
    unscopedDefault: fields.unscopedDefault,
    respectExistingAuth: fields.respectExistingAuth,
  };
}

/**
 * Whether every field the scheme needs is filled in.
 * @param fields - the form's fields.
 * @param entered - the value, or the header values for `headers`.
 * @returns true when the form can be submitted.
 */
export function canAddSecret(fields: SecretFields, entered: SecretEntry): boolean {
  const specs = [...BASE_SECRET_FIELDS, ...SCHEME_SECRET_FIELDS[fields.scheme]];
  if (!specs.every(({ key }) => fields[key].trim() !== '')) return false;
  if (!Array.isArray(entered)) return entered !== '';
  return headerRowsValid(fields.headers) && headerValuesComplete(fields.headers, entered);
}
