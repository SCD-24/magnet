import { DEFAULT_AGENT_TOOLS, FIRST_PARTY_TOOL_SEEDS } from '@magnet/api-contract';
import { Code, ConnectError } from '@connectrpc/connect';
import { describe, expect, it } from 'vitest';
import { assertFirstPartyActionsKnown } from './first-party-grants.js';

const entry = (
  toolId: string,
  actions: string[],
): { toolId: string; version: number; actions: string[] } => ({
  toolId,
  version: 1,
  actions,
});

describe('assertFirstPartyActionsKnown (#830)', () => {
  it('accepts every action the seeds name, for every first-party tool', () => {
    const all = FIRST_PARTY_TOOL_SEEDS.map((s) => entry(s.id, Object.keys(s.riskClasses)));
    expect(() => assertFirstPartyActionsKnown(all)).not.toThrow();
  });

  it('accepts the default allowlist of a new agent', () => {
    const defaults = DEFAULT_AGENT_TOOLS.map((t) => entry(t.tool_id, [...t.actions]));
    expect(() => assertFirstPartyActionsKnown(defaults)).not.toThrow();
  });

  it('accepts an entry with no actions', () => {
    expect(() => assertFirstPartyActionsKnown([entry('files', [])])).not.toThrow();
  });

  it('fails loudly, naming each unknown action, instead of letting a grant block the call', () => {
    let caught: unknown;
    try {
      assertFirstPartyActionsKnown([
        entry('files', ['read', 'readfile']),
        entry('web_fetch', ['fetch', 'get']),
      ]);
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(ConnectError);
    const err = caught as ConnectError;
    expect(err.code).toBe(Code.FailedPrecondition);
    expect(err.rawMessage).toContain('first_party_action_mismatch');
    expect(err.rawMessage).toContain('files:readfile');
    expect(err.rawMessage).toContain('web_fetch:get');
    expect(err.rawMessage).not.toContain('files:read,');
  });

  it('rejects an action of another tool (wrong tool, right-looking name)', () => {
    expect(() => assertFirstPartyActionsKnown([entry('web_search', ['fetch'])])).toThrow(
      /web_search:fetch/,
    );
  });
});
