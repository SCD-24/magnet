import { afterAll, describe, expect, it } from 'vitest';
import { DEFAULT_AGENT_TOOLS } from '@magnet/api-contract';
import { withUserContext } from '@magnet/db';
import pg from 'pg';
import { validateSpec } from './spec/validate.js';
import { DEFAULT_INSTRUCTIONS, buildSeedSpec, parseSeedArgs, seedAgent } from './seed-agent.js';

const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const TAIL_LEN = 25;
const unique = (): string =>
  '0' + Array.from({ length: TAIL_LEN }, () => CROCKFORD[Math.floor(Math.random() * 32)]).join('');

const hasDb = Boolean(process.env.DATABASE_URL);
const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
afterAll(async () => {
  await pool.end();
});

describe('parseSeedArgs', () => {
  it('parses with default instructions', () => {
    expect(parseSeedArgs(['--username', 'jane', '--suffix', 'main'])).toEqual({
      username: 'jane',
      suffix: 'main',
      instructions: DEFAULT_INSTRUCTIONS,
      model: { provider: 'anthropic', id: 'claude-sonnet-4-5' },
    });
  });
  it('splits --model on the first colon', () => {
    const a = parseSeedArgs(['--username', 'j', '--suffix', 's', '--model', 'openrouter:a/b:c']);
    expect(a.model).toEqual({ provider: 'openrouter', id: 'a/b:c' });
    expect(() => parseSeedArgs(['--username', 'j', '--suffix', 's', '--model', 'x'])).toThrow(
      /model/,
    );
  });
  it('builds a spec that passes validateSpec', () => {
    const args = parseSeedArgs(['--username', 'j', '--suffix', 's']);
    const spec = buildSeedSpec('j-s', args);
    expect(validateSpec(spec)).toEqual(spec);
    expect(spec.model).toEqual(args.model);
    expect(() => buildSeedSpec('j-s', { ...args, model: { provider: 'acme', id: 'm' } })).toThrow();
  });
  it('seeds the default first-party tools', () => {
    const spec = buildSeedSpec('j-s', parseSeedArgs(['--username', 'j', '--suffix', 's']));
    expect(spec.tools).toEqual(DEFAULT_AGENT_TOOLS);
    expect((spec.tools ?? []).map((t) => t.tool_id)).toEqual(
      expect.arrayContaining(['web_fetch', 'web_search', 'files']),
    );
  });
  it('accepts custom instructions', () => {
    const a = parseSeedArgs(['--username', 'j', '--suffix', 's', '--instructions', 'hi']);
    expect(a.instructions).toBe('hi');
  });
  it('rejects missing username or suffix', () => {
    expect(() => parseSeedArgs(['--suffix', 's'])).toThrow(/username/);
    expect(() => parseSeedArgs(['--username', 'j'])).toThrow(/suffix/);
  });
  it('rejects bad suffix chars and unknown flags', () => {
    expect(() => parseSeedArgs(['--username', 'j', '--suffix', 'Bad_1'])).toThrow(/suffix/);
    expect(() => parseSeedArgs(['--username', 'j', '--bogus', 'x'])).toThrow(/invalid/);
    expect(() => parseSeedArgs(['--username'])).toThrow(/invalid/);
  });
});

describe.skipIf(!hasDb)('seedAgent (requires DATABASE_URL)', () => {
  it('stores the default tools and their allow grants', async () => {
    const userId = unique();
    const username = `u${userId.slice(-10).toLowerCase()}`;
    await withUserContext(pool, userId, (c) =>
      c.query('INSERT INTO registry."user" (id, username) VALUES ($1, $2)', [userId, username]),
    );
    const { agentId } = await seedAgent(
      pool,
      parseSeedArgs(['--username', username, '--suffix', 'main']),
    );
    const { tools, grants } = await withUserContext(pool, userId, async (c) => ({
      tools: (
        await c.query<{ tools: unknown }>(
          "SELECT spec->'tools' AS tools FROM registry.agent_definition WHERE agent_id = $1 AND version = 1",
          [agentId],
        )
      ).rows[0]?.tools,
      grants: (
        await c.query<{ tool_id: string; mode: string }>(
          'SELECT tool_id, mode FROM policy."grant" WHERE agent_id = $1 ORDER BY tool_id',
          [agentId],
        )
      ).rows,
    }));
    expect(tools).toEqual(DEFAULT_AGENT_TOOLS);
    expect(grants).toEqual([
      { tool_id: 'files', mode: 'allow' },
      { tool_id: 'web_fetch', mode: 'allow' },
      { tool_id: 'web_search', mode: 'allow' },
    ]);
  });
});
