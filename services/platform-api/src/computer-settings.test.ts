import { createServer } from 'node:http';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Code, ConnectError } from '@connectrpc/connect';
import type { Client } from '@connectrpc/connect';
import { ComputerSettings, ComputerSettingsSaved } from '@magnet/api-contract';
import type { Agents } from '@magnet/guard-proto';
import type pg from 'pg';
import { ulid } from 'ulid';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { ComputerDeps } from './computer.js';
import {
  SETTINGS_EVENT_TYPE,
  handleComputerSettings,
  isComputerSettingsRoute,
} from './computer-settings.js';

const USER = ulid();
const AGENT = ulid();
const HTTP_OK = 200;
const HTTP_BAD_REQUEST = 400;
const HTTP_NOT_FOUND = 404;
const HTTP_CONFLICT = 409;
const PATH = `/v1/agents/${AGENT}/computer/settings`;

interface Row {
  isolated: boolean;
  shared_enabled: boolean;
  version: number;
}

let row: Row | undefined;
let agentExists = true;
let agentError: ConnectError | undefined;
let sqls: { sql: string; values: unknown[] }[] = [];
let server: Server;
let base: string;

const pool = {
  connect: () =>
    Promise.resolve({
      query: (sql: string, values: unknown[] = []) => {
        sqls.push({ sql, values });
        if (sql.startsWith('INSERT INTO computer.agent_settings')) {
          if (row) return Promise.resolve({ rows: [] });
          const [, , isolated, shared] = values as [string, string, boolean, boolean];
          row = { isolated, shared_enabled: shared, version: 1 };
          return Promise.resolve({ rows: [row] });
        }
        if (sql.startsWith('UPDATE computer.agent_settings')) {
          const [, , isolated, shared, expected] = values as [
            string,
            string,
            boolean,
            boolean,
            number,
          ];
          if (!row || row.version !== expected) return Promise.resolve({ rows: [] });
          row = { isolated, shared_enabled: shared, version: row.version + 1 };
          return Promise.resolve({ rows: [row] });
        }
        if (sql.includes('FROM computer.agent_settings')) {
          return Promise.resolve({ rows: row ? [row] : [] });
        }
        return Promise.resolve({ rows: [] });
      },
      release: () => undefined,
    }),
} as unknown as pg.Pool;

beforeAll(async () => {
  server = createServer((req, res) => {
    const deps: ComputerDeps = {
      agents: {
        getAgent: () =>
          agentError
            ? Promise.reject(agentError)
            : agentExists
              ? Promise.resolve({})
              : Promise.reject(new ConnectError('gone', Code.NotFound)),
      } as unknown as Client<typeof Agents>,
      pool,
      now: () => 1_700_000_000_000,
    };
    const path = new URL(req.url ?? '/', 'http://x').pathname;
    void handleComputerSettings(deps, USER, path, req, res);
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;
});

afterAll(() => new Promise<void>((r) => server.close(() => r())));

beforeEach(() => {
  row = undefined;
  agentExists = true;
  agentError = undefined;
  sqls = [];
});

const put = (body: unknown) =>
  fetch(`${base}${PATH}`, { method: 'PUT', body: JSON.stringify(body) });

describe('computer settings', () => {
  it('recognises the route', () => {
    expect(isComputerSettingsRoute('GET', PATH)).toBe(true);
    expect(isComputerSettingsRoute('PUT', PATH)).toBe(true);
    expect(isComputerSettingsRoute('POST', PATH)).toBe(false);
  });

  it('GET returns the shared-VM defaults when nothing was saved', async () => {
    const res = await fetch(`${base}${PATH}`);
    expect(res.status).toBe(HTTP_OK);
    expect(ComputerSettings.parse(await res.json())).toEqual({
      isolated: false,
      shared_enabled: false,
      version: 0,
    });
  });

  it('PUT saves, bumps the version and audits the change', async () => {
    const first = await put({ isolated: true, shared_enabled: true, expected_version: 0 });
    expect(first.status).toBe(HTTP_OK);
    expect(ComputerSettingsSaved.parse(await first.json())).toEqual({
      isolated: true,
      shared_enabled: true,
      version: 1,
      applies_on_next_wake: true,
    });
    const second = await put({ isolated: false, shared_enabled: false, expected_version: 1 });
    expect(ComputerSettingsSaved.parse(await second.json()).version).toBe(2);
    const events = sqls.filter((q) => q.sql.includes('event_log.event'));
    expect(events).toHaveLength(2);
    expect(events[0]?.values).toContain(SETTINGS_EVENT_TYPE);
  });

  it('PUT with a stale version answers 409 with the current settings', async () => {
    row = { isolated: true, shared_enabled: false, version: 3 };
    const res = await put({ isolated: false, shared_enabled: false, expected_version: 2 });
    expect(res.status).toBe(HTTP_CONFLICT);
    expect(await res.json()).toMatchObject({
      code: 'version_conflict',
      settings: { isolated: true, version: 3 },
    });
    expect(sqls.some((q) => q.sql.includes('event_log.event'))).toBe(false);
    const dup = await put({ isolated: true, shared_enabled: true, expected_version: 0 });
    expect(dup.status).toBe(HTTP_CONFLICT);
  });

  it('PUT rejects a malformed body', async () => {
    for (const body of [{}, { isolated: 'yes', shared_enabled: false, expected_version: 0 }]) {
      expect((await put(body)).status).toBe(HTTP_BAD_REQUEST);
    }
    const extra = { isolated: true, shared_enabled: false, expected_version: 0, x: 1 };
    expect((await put(extra)).status).toBe(HTTP_BAD_REQUEST);
  });

  it.each([
    [Code.Unavailable, 503, '5'],
    [Code.Internal, 502, null],
  ])('maps registry %s to HTTP %s', async (code, status, retryAfter) => {
    agentError = new ConnectError('down', code);
    const res = await fetch(`${base}${PATH}`);
    expect([res.status, res.headers.get('retry-after')]).toEqual([status, retryAfter]);
    expect(await res.json()).toMatchObject({ code: 'registry_unavailable' });
    expect(sqls).toHaveLength(0);
  });

  it("answers 404 for another user's agent and writes nothing", async () => {
    agentExists = false;
    expect((await fetch(`${base}${PATH}`)).status).toBe(HTTP_NOT_FOUND);
    const res = await put({ isolated: true, shared_enabled: false, expected_version: 0 });
    expect(res.status).toBe(HTTP_NOT_FOUND);
    expect(sqls).toHaveLength(0);
  });
});
