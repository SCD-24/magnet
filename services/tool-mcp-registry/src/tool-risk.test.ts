import { randomBytes } from 'node:crypto';
import { Code, ConnectError } from '@connectrpc/connect';
import { withUserContext } from '@magnet/db';
import { RiskClass } from '@magnet/guard-proto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createGetToolRisk, createGetToolRisks, parseToolRef } from './tool-risk.js';

const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const ULID_TAIL = 25;
const logger = { info: () => undefined };

function ulid(): string {
  const tail = Array.from(randomBytes(ULID_TAIL), (b) => CROCKFORD[b % CROCKFORD.length]).join('');
  return `0${tail}`;
}

async function codeOf(p: Promise<unknown>): Promise<Code | undefined> {
  try {
    await p;
  } catch (e) {
    return ConnectError.from(e).code;
  }
  return undefined;
}

describe('parseToolRef (no DB)', () => {
  it.each(['', 'a', 'a@1', 'a@1:', 'a@x:read', 'a@0:read', ':read', 'a@1:r:w', 'a b@1:read'])(
    'rejects %j',
    (ref) => {
      expect(() => parseToolRef(ref)).toThrow(ConnectError);
    },
  );

  it('parses tool ids with / . - and int4 versions only', () => {
    expect(parseToolRef('mcp/github@1000000000:read')).toEqual({
      toolId: 'mcp/github',
      version: '1000000000',
      action: 'read',
    });
    expect(() => parseToolRef('x@2147483648:read')).toThrow(ConnectError);
    expect(parseToolRef('x@2147483647:read').version).toBe('2147483647');
  });

  it('maps malformed refs and bad user ids to InvalidArgument without touching the DB', async () => {
    const handler = createGetToolRisk(undefined as unknown as pg.Pool, logger);
    expect(await codeOf(handler({ userId: ulid(), toolRef: 'bad' }))).toBe(Code.InvalidArgument);
    expect(await codeOf(handler({ userId: 'nope', toolRef: 'a@1:read' }))).toBe(
      Code.InvalidArgument,
    );
  });
});

describe('createGetToolRisks (no DB)', () => {
  it('rejects >64 refs and bad user ids; answers all-invalid batches without a query', async () => {
    const batch = createGetToolRisks(undefined as unknown as pg.Pool, logger);
    const many = Array.from({ length: 65 }, () => 'a@1:read');
    expect(await codeOf(batch({ userId: ulid(), toolRefs: many }))).toBe(Code.InvalidArgument);
    expect(await codeOf(batch({ userId: 'x', toolRefs: [] }))).toBe(Code.InvalidArgument);
    expect(await codeOf(batch({ userId: ulid(), toolRefs: [] }))).toBe(Code.InvalidArgument);
    const res = await batch({ userId: ulid(), toolRefs: ['bad'] });
    expect(res.results?.[0]?.result?.case).toBe('error');
  });
});

describe.skipIf(!process.env.DATABASE_URL)('ToolRisk against Postgres (needs DATABASE_URL)', () => {
  const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
  const handler = createGetToolRisk(pool, logger);
  const owner = ulid();
  const other = ulid();
  const run = randomBytes(4).toString('hex');
  const ownTool = `t-own-${run}`;
  const badTool = `t-bad-${run}`;
  const classes = { fetch: 'read', send: 'spend' };
  const schema = { allowed_domains: ['example.com'] };

  // Seeds a tenant-owned tool version as `owner` (tenant RLS lets a user insert only its own
  // rows). Catalogue (NULL-owner) rows are never written here: the migration-seeded web_search
  // covers global visibility, and no DDL or table lock is taken, so parallel files can't deadlock.
  async function seed(
    id: string,
    version: number,
    redteam: string,
    riskClasses: Record<string, string> = classes,
    toolSchema: unknown = schema,
    status = 'approved',
  ): Promise<void> {
    await withUserContext(pool, owner, async (c) => {
      await c.query(
        'INSERT INTO tools.tool (id, owner_id, kind) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING',
        [id, owner, 'http'],
      );
      await c.query(
        'INSERT INTO tools.tool_version (tool_id, version, user_id, schema, risk_classes, lint_status, redteam_status, status) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)',
        [id, version, owner, toolSchema, riskClasses, 'passed', redteam, status],
      );
    });
  }

  beforeAll(async () => {
    await seed(ownTool, 1, 'passed');
    await seed(ownTool, 2, 'failed');
    await seed(ownTool, 3, 'passed', classes, schema, 'pending_approval');
    await seed(badTool, 1, 'passed', { fetch: 'constructor', send: '__proto__', x: 'nope' });
  });

  it('FailedPrecondition tool_version_not_approved for non-approved status', async () => {
    const err = await handler({ userId: owner, toolRef: `${ownTool}@3:fetch` }).then(
      () => undefined,
      (e: unknown) => ConnectError.from(e),
    );
    expect(err?.code).toBe(Code.FailedPrecondition);
    expect(err?.rawMessage).toBe('tool_version_not_approved');
  });

  it('GetToolRisks returns mixed per-item results in input order', async () => {
    const batch = createGetToolRisks(pool, logger);
    const refs = [
      'web_search@1:search',
      'bad',
      `${ownTool}@9:fetch`,
      `${ownTool}@2:fetch`,
      `${ownTool}@3:fetch`,
      'web_search@9:search',
      `${ownTool}@1:nope`,
    ];
    const res = await batch({ userId: owner, toolRefs: refs });
    const out = (res.results ?? []).map((r) => [
      r.toolRef,
      r.result?.case,
      (r.result?.value as { code?: number }).code,
    ]);
    expect(out).toEqual([
      [refs[0], 'info', undefined],
      ['bad', 'error', Code.InvalidArgument],
      [refs[2], 'error', Code.NotFound],
      [refs[3], 'error', Code.FailedPrecondition],
      [refs[4], 'error', Code.FailedPrecondition],
      [refs[5], 'error', Code.NotFound],
      [refs[6], 'error', Code.NotFound],
    ]);

    // Another tenant must not see the owner's tool; the global tool stays visible.
    const crossRefs = [`${ownTool}@1:fetch`, 'web_search@1:search'];
    const cross = await batch({ userId: other, toolRefs: crossRefs });
    const crossOut = (cross.results ?? []).map((r) => [
      r.toolRef,
      r.result?.case,
      (r.result?.value as { code?: number }).code,
    ]);
    expect(crossOut).toEqual([
      [crossRefs[0], 'error', Code.NotFound],
      [crossRefs[1], 'info', undefined],
    ]);
  });

  it('rejects inherited or unknown risk class strings without crashing', async () => {
    for (const action of ['fetch', 'send', 'x']) {
      const p = handler({ userId: owner, toolRef: `${badTool}@1:${action}` });
      expect(await codeOf(p)).toBe(Code.FailedPrecondition);
    }
    expect(await codeOf(handler({ userId: owner, toolRef: `${badTool}@1:constructor` }))).toBe(
      Code.NotFound,
    );
  });

  afterAll(async () => {
    // tool_version rows are immutable (0011 trigger blocks DELETE); ids are unique per run,
    // so seeded rows are left in place rather than deleted.
    await pool.end();
  });

  it('returns the class and domains of a global tool', async () => {
    // web_search@1 is the catalogue row seeded by migration 0056 (NULL owner, read-only here).
    const res = await handler({ userId: other, toolRef: 'web_search@1:search' });
    expect(res).toEqual({
      toolId: 'web_search',
      version: '1',
      action: 'search',
      riskClass: RiskClass.READ,
      allowedDomains: ['api.search.brave.com'],
      destinationArg: '',
      maxRedirects: 0,
    });
  });

  it('returns the spend class and domains of an owned tool', async () => {
    const res = await handler({ userId: owner, toolRef: `${ownTool}@1:send` });
    expect(res).toEqual({
      toolId: ownTool,
      version: '1',
      action: 'send',
      riskClass: RiskClass.SPEND,
      allowedDomains: ['example.com'],
      destinationArg: '',
      maxRedirects: 0,
    });
  });

  it('returns destination_arg and max_redirects of the action', async () => {
    const tool = `t-dest-${run}`;
    const destSchema = {
      allowed_domains: ['*'],
      actions: {
        fetch: {
          destination_arg: 'url',
          max_redirects: 2,
          input_schema: {
            type: 'object',
            properties: { url: { type: 'string' } },
            required: ['url'],
          },
        },
        send: {},
      },
    };
    await seed(tool, 1, 'passed', classes, destSchema);
    const fetched = await handler({ userId: owner, toolRef: `${tool}@1:fetch` });
    expect(fetched).toMatchObject({ destinationArg: 'url', maxRedirects: 2 });
    const sent = await handler({ userId: owner, toolRef: `${tool}@1:send` });
    expect(sent).toMatchObject({ destinationArg: '', maxRedirects: 0 });
  });

  it('shows a user-owned tool only to its owner', async () => {
    const ref = `${ownTool}@1:fetch`;
    expect((await handler({ userId: owner, toolRef: ref })).riskClass).toBe(RiskClass.READ);
    expect(await codeOf(handler({ userId: other, toolRef: ref }))).toBe(Code.NotFound);
  });

  it('NotFound for unknown action or version', async () => {
    expect(await codeOf(handler({ userId: owner, toolRef: `${ownTool}@1:nope` }))).toBe(
      Code.NotFound,
    );
    expect(await codeOf(handler({ userId: owner, toolRef: `${ownTool}@9:fetch` }))).toBe(
      Code.NotFound,
    );
  });

  it('FailedPrecondition when red-team did not pass', async () => {
    expect(await codeOf(handler({ userId: owner, toolRef: `${ownTool}@2:fetch` }))).toBe(
      Code.FailedPrecondition,
    );
  });
});
