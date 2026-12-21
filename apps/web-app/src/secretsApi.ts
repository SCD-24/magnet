import type {
  CreateSecretRequest,
  SecretActivityPage,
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

export interface SecretsQuery {
  status?: SecretStatus;
  taskId?: string;
}

export interface SecretActivityQuery {
  before?: string;
  limit?: number;
}

export const MIN_SECRET_HEADERS = 2;
export const MAX_SECRET_HEADERS = 4;
export const MIN_SECRET_VALUE_LENGTH = 8;

export type SecretEntry = string | string[];

export interface PublicSecretValue {
  name: string;
  value: string;
}

export interface SecretsApi {
  list(query?: SecretsQuery): Promise<SecretSummary[]>;
  where?(): Promise<SecretWhereMap>;
  create(body: CreateSecretRequest): Promise<SecretSummary>;
  updateRouting(id: string, body: UpdateSecretRoutingRequest): Promise<SecretSummary>;
  setValue(id: string, value: SecretEntry): Promise<SecretSummary>;
  publicValues(id: string): Promise<PublicSecretValue[]>;
  unattendedActivity?(id: string, query?: SecretActivityQuery): Promise<SecretActivityPage>;
  revoke(id: string): Promise<void>;
  deleteRecord(id: string): Promise<void>;
}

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
    unattendedActivity: (id, query = {}) =>
      send<SecretActivityPage>(config, withQuery(`${one(id)}/unattended-activity`, query)),
    revoke: (id) => send<void>(config, one(id), undefined, 'DELETE'),
    deleteRecord: (id) => send<void>(config, `${one(id)}/record`, undefined, 'DELETE'),
  };
}

function clashText(body: unknown): string {
  const message = (body as { message?: unknown } | null)?.message;
  return typeof message === 'string' && message !== '' ? message : TEXT_IN_USE;
}

function conflictText(error: ApiError): string {
  if (error.reason === REASON_REVOKED) return TEXT_REVOKED;
  if (error.reason === REASON_NOT_REVOKED) return TEXT_NOT_REVOKED;
  return error.reason === REASON_CONFLICT ? clashText(error.body) : TEXT_FAILED;
}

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

export function isSecretAuthError(error: unknown): boolean {
  return isUnauthorized(error);
}

export interface SecretHeaderRow {
  name: string;
  secret: boolean;
}

export const NEW_HEADER_ROW: SecretHeaderRow = { name: '', secret: true };

export interface SecretFields {
  name: string;
  host: string;
  scheme: SecretScheme;
  header: string;
  username: string;
  headers: SecretHeaderRow[];
  pathPrefixes: string[];
  agentIds: string[];
  unscopedDefault: boolean;
  respectExistingAuth: boolean;
}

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

export interface SecretFieldSpec {
  key: 'name' | 'host' | 'header' | 'username';
  label: string;
  help?: string;
}

export const BASE_SECRET_FIELDS: SecretFieldSpec[] = [
  { key: 'name', label: 'Name', help: NAME_HELP },
  { key: 'host', label: 'Host', help: HOST_HELP },
];
export const SCHEME_SECRET_FIELDS: Record<SecretScheme, SecretFieldSpec[]> = {
  bearer: [],
  basic: [{ key: 'username', label: 'Username' }],
  header: [{ key: 'header', label: 'Header name' }],
  headers: [],
};

function trimmedEntries(items: string[]): string[] {
  return items.map((item) => item.trim()).filter((item) => item !== '');
}

export function alignedValues(headers: readonly unknown[], values: string[]): string[] {
  return headers.map((_header, index) => values[index] ?? '');
}

export function headerValuesComplete(
  headers: readonly { secret: boolean }[],
  values: string[],
): boolean {
  const typed = alignedValues(headers, values);
  return headers.every(
    ({ secret }, index) => typed[index]!.length >= (secret ? MIN_SECRET_VALUE_LENGTH : 1),
  );
}

function headerRowsValid(rows: SecretHeaderRow[]): boolean {
  const names = rows.map((row) => row.name.trim().toLowerCase());
  const distinct = new Set(names).size === names.length;
  return distinct && !names.includes('') && rows.some((row) => row.secret);
}

function valuePart(fields: SecretFields, entered: SecretEntry) {
  if (!Array.isArray(entered)) return { value: entered };
  const injections = fields.headers.map(({ name, secret }) => ({
    in: 'header' as const,
    name: name.trim(),
    secret,
  }));
  return { injections, values: entered };
}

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

export function canAddSecret(fields: SecretFields, entered: SecretEntry): boolean {
  const specs = [...BASE_SECRET_FIELDS, ...SCHEME_SECRET_FIELDS[fields.scheme]];
  if (!specs.every(({ key }) => fields[key].trim() !== '')) return false;
  if (!Array.isArray(entered)) return entered !== '';
  return headerRowsValid(fields.headers) && headerValuesComplete(fields.headers, entered);
}
