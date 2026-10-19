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
  const globalTool = `t-global-${run}`;
  const ownTool = `t-own-${run}`;
  const badTool = `t-bad-${run}`;
  const classes = { fetch: 'read', send: 'spend' };
  const schema = { allowed_domains: ['example.com'] };

  async function seed(
    id: string,
    user: string | null,
    version: number,
    redteam: string,
    riskClasses: Record<string, string> = classes,
    toolSchema: unknown = schema,
  ): Promise<void> {
    await withUserContext(pool, owner, async (c) => {
      await c.query(
        'INSERT INTO tools.tool (id, owner_id, kind) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING',
        [id, user, 'http'],
      );
      await c.query(
        'INSERT INTO tools.tool_version (tool_id, version, user_id, schema, risk_classes, lint_status, redteam_status) VALUES ($1, $2, $3, $4, $5, $6, $7)',
        [id, version, user, toolSchema, riskClasses, 'passed', redteam],
      );
    });
  }

  beforeAll(async () => {
    await seed(globalTool, null, 1, 'passed');
    await seed(globalTool, null, 2, 'failed');
    await seed(ownTool, owner, 1, 'passed');
    await seed(badTool, null, 1, 'passed', { fetch: 'constructor', send: '__proto__', x: 'nope' });
    await seed(globalTool, null, 3, 'passed');
    await withUserContext(pool, owner, async (c) => {
      await c.query(
        "UPDATE tools.tool_version SET status = 'pending_approval' WHERE tool_id = $1 AND version = 3",
        [globalTool],
      );
    });
  });

  it('FailedPrecondition tool_version_not_approved for non-approved status', async () => {
    const p = handler({ userId: owner, toolRef: `${globalTool}@3:fetch` });
    expect(await codeOf(p)).toBe(Code.FailedPrecondition);
  });

  it('GetToolRisks returns mixed per-item results in input order', async () => {
    const batch = createGetToolRisks(pool, logger);
    const refs = [
      `${globalTool}@1:send`,
      'bad',
      `${globalTool}@9:fetch`,
      `${globalTool}@2:fetch`,
      `${globalTool}@3:fetch`,
      `${ownTool}@1:fetch`,
      `${globalTool}@1:nope`,
    ];
    const res = await batch({ userId: other, toolRefs: refs });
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
    const res = await handler({ userId: other, toolRef: `${globalTool}@1:send` });
    expect(res).toEqual({
      toolId: globalTool,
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
    await seed(tool, null, 1, 'passed', classes, destSchema);
    const fetched = await handler({ userId: other, toolRef: `${tool}@1:fetch` });
    expect(fetched).toMatchObject({ destinationArg: 'url', maxRedirects: 2 });
    const sent = await handler({ userId: other, toolRef: `${tool}@1:send` });
    expect(sent).toMatchObject({ destinationArg: '', maxRedirects: 0 });
  });

  it('shows a user-owned tool only to its owner', async () => {
    const ref = `${ownTool}@1:fetch`;
    expect((await handler({ userId: owner, toolRef: ref })).riskClass).toBe(RiskClass.READ);
    expect(await codeOf(handler({ userId: other, toolRef: ref }))).toBe(Code.NotFound);
  });

  it('NotFound for unknown action or version', async () => {
    expect(await codeOf(handler({ userId: owner, toolRef: `${globalTool}@1:nope` }))).toBe(
      Code.NotFound,
    );
    expect(await codeOf(handler({ userId: owner, toolRef: `${globalTool}@9:fetch` }))).toBe(
      Code.NotFound,
    );
  });

  it('FailedPrecondition when red-team did not pass', async () => {
    expect(await codeOf(handler({ userId: owner, toolRef: `${globalTool}@2:fetch` }))).toBe(
      Code.FailedPrecondition,
    );
  });
});
