import type { ServerResponse } from 'node:http';
import {
  SECRET_ACTIVITY_MAX_PAGE,
  SECRET_ACTIVITY_PAGE,
  SECRET_ACTIVITY_ROUTINE_NAME_MAX,
} from '@magnet/api-contract/secrets';
import type { SecretActivityPage, SecretActivityRow } from '@magnet/api-contract/secrets';
import { routineNamesOf, secretUnattendedActivity } from '@magnet/db';
import type { SecretActivityRow as StoredRow, UserSecretRow } from '@magnet/db';
import { sendError, sendJson } from '@magnet/service-kit';
import type pg from 'pg';

const HTTP_OK = 200;
const HTTP_BAD_REQUEST = 400;
const BEFORE = /^[0-9A-HJKMNP-TV-Z]{26}$/;
const DIGITS = /^[0-9]{1,3}$/;
const ROUTINE_ID = /^[0-9A-HJKMNP-TV-Z]{26}$/;

export interface ActivityQuery {
  limit: number;
  before: string | null;
}

export function parseActivityQuery(params: URLSearchParams): ActivityQuery | undefined {
  const rawLimit = params.get('limit');
  const before = params.get('before');
  const limit = rawLimit === null ? SECRET_ACTIVITY_PAGE : Number(rawLimit);
  const badLimit =
    rawLimit !== null && (!DIGITS.test(rawLimit) || limit < 1 || limit > SECRET_ACTIVITY_MAX_PAGE);
  const badBefore = before !== null && !BEFORE.test(before);
  return badLimit || badBefore ? undefined : { limit, before };
}

export function refuseActivityQuery(res: ServerResponse): void {
  sendError(res, HTTP_BAD_REQUEST, 'invalid_query', 'invalid query: limit, before');
}

const SHORT_HASH = 8;
const ELLIPSIS = '\u2026';

function cut(name: string): string {
  return name.length > SECRET_ACTIVITY_ROUTINE_NAME_MAX
    ? `${name.slice(0, SECRET_ACTIVITY_ROUTINE_NAME_MAX)}${ELLIPSIS}`
    : name;
}

function usedRow(r: StoredRow, names: Map<string, string>): SecretActivityRow {
  const id = r.routineId !== null && ROUTINE_ID.test(r.routineId) ? r.routineId : null;
  const name = id === null ? undefined : names.get(id);
  return {
    id: r.id,
    at: r.occurredAt.toISOString(),
    kind: 'used',
    host: r.host,
    routineName: name === undefined ? null : cut(name),
    routineGone: id !== null && name === undefined,
    commandHash: r.commandHash === null ? null : r.commandHash.slice(0, SHORT_HASH),
  };
}

function shown(r: StoredRow, names: Map<string, string>, userId: string): SecretActivityRow {
  if (r.kind === 'used') return usedRow(r, names);
  return {
    id: r.id,
    at: r.occurredAt.toISOString(),
    kind: 'changed',
    to: r.turnedOn === true,
    byYou: r.changedBy === userId,
  };
}

export async function readActivity(
  client: pg.PoolClient,
  secret: UserSecretRow,
  query: ActivityQuery,
): Promise<SecretActivityPage> {
  const found = await secretUnattendedActivity(client, {
    ...{ secretId: secret.id, name: secret.name, host: secret.host, since: secret.created_at },
    ...{ before: query.before, limit: query.limit + 1 },
  });
  const page = found.slice(0, query.limit);
  const ids = [
    ...new Set(page.flatMap((r) => (r.kind === 'used' && r.routineId ? [r.routineId] : []))),
  ];
  const names = await routineNamesOf(
    client,
    ids.filter((id) => ROUTINE_ID.test(id)),
  );
  const rows = page.map((r) => shown(r, names, secret.user_id));
  const last = page[page.length - 1];
  return { rows, next: found.length > query.limit && last ? last.id : null };
}

export function sendActivity(res: ServerResponse, page: SecretActivityPage): void {
  sendJson(res, HTTP_OK, page);
}
