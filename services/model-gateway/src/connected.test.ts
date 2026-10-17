import { Code, ConnectError } from '@connectrpc/connect';
import { TaskClass } from '@magnet/guard-proto';
import { describe, expect, it } from 'vitest';
import { classCandidates } from './connected.js';
import type { Connected } from './connected.js';
import type { GenerateDeps } from './deps.js';
import { apiKey, sub } from './generate.test.helpers.js';

const defaults: GenerateDeps['defaults'] = {
  frontier: [
    { provider: 'anthropic', model: 'big' },
    { provider: 'openai', model: 'gpt-5' },
    { provider: 'openrouter', model: 'x' },
  ],
  cheap: [{ provider: 'openai', model: 'small' }],
};

describe('classCandidates', () => {
  it('returns every connected entry in list order', () => {
    const connected: Connected = new Map([
      ['openrouter', apiKey()],
      ['anthropic', apiKey()],
    ]);
    expect(classCandidates(TaskClass.COORDINATOR, connected, defaults)).toEqual([
      { provider: 'anthropic', model: 'big' },
      { provider: 'openrouter', model: 'x' },
    ]);
  });

  it('skips subscriptions awaiting re-authentication', () => {
    const connected: Connected = new Map([
      ['anthropic', sub({ status: 'needs_reauth' })],
      ['openai', sub()],
    ]);
    expect(classCandidates(TaskClass.COORDINATOR, connected, defaults)).toEqual([
      { provider: 'openai', model: 'gpt-5' },
    ]);
  });

  it('uses the cheap list for TRIAGE and is empty when nothing is connected', () => {
    expect(classCandidates(TaskClass.TRIAGE, new Map([['openai', apiKey()]]), defaults)).toEqual([
      { provider: 'openai', model: 'small' },
    ]);
    expect(classCandidates(TaskClass.TRIAGE, new Map(), defaults)).toEqual([]);
  });

  it('rejects any other task class', () => {
    try {
      classCandidates(TaskClass.UNSPECIFIED, new Map(), defaults);
      expect.unreachable();
    } catch (err) {
      expect(ConnectError.from(err).code).toBe(Code.InvalidArgument);
    }
  });
});
