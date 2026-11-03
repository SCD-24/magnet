import { Code, ConnectError } from '@connectrpc/connect';
import { describe, expect, it, vi } from 'vitest';
import { ensureFirstAgent, handleCandidates } from './agent-bootstrap.js';
import type { BootstrapDeps } from './agent-bootstrap.js';

const USER = { userId: '01HZX0000000000000000000AA', username: 'Ada.Lovelace' };

describe('handleCandidates', () => {
  it('builds <username>-agent, then numbered fallbacks', () => {
    expect(handleCandidates('ada').slice(0, 3)).toEqual([
      'ada-agent',
      'ada-agent-2',
      'ada-agent-3',
    ]);
  });

  it('lowercases and replaces characters a handle cannot hold', () => {
    expect(handleCandidates('Ada.Lovelace_X')[0]).toBe('ada-lovelace-x-agent');
  });

  it('keeps every candidate within the 32-character handle limit', () => {
    for (const h of handleCandidates('x'.repeat(60))) {
      expect(h.length).toBeLessThanOrEqual(32);
      expect(h).toMatch(/^[a-z0-9][a-z0-9-]*[a-z0-9]$/);
    }
  });

  it('falls back to "user" when nothing usable is left', () => {
    expect(handleCandidates('___')[0]).toBe('user-agent');
  });
});

describe('ensureFirstAgent without a database', () => {
  it('is unavailable (and touches nothing) without the registry admin client', async () => {
    const pool = { connect: vi.fn() };
    const deps = { pool, agents: {} } as unknown as BootstrapDeps;
    expect(await ensureFirstAgent(deps, USER)).toEqual({ status: 'unavailable', agentId: null });
    expect(pool.connect).not.toHaveBeenCalled();
  });

  it('answers failed instead of throwing when the database is down, and logs it once', async () => {
    const error = new ConnectError('secret-probe-7731', Code.Unavailable);
    const pool = { connect: vi.fn().mockRejectedValue(error) };
    const warn = vi.fn();
    const deps = { pool, agents: {}, agentAdmin: {}, logger: { warn } } as unknown as BootstrapDeps;
    expect(await ensureFirstAgent(deps, USER)).toEqual({ status: 'failed', agentId: null });
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(
      { event: 'agent_bootstrap.failed', errName: 'ConnectError', errCode: Code.Unavailable },
      'first-agent bootstrap failed',
    );
    expect(JSON.stringify(warn.mock.calls)).not.toContain('secret-probe-7731');
  });
});
