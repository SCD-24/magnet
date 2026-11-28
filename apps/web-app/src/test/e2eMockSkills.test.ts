/**
 * Guards the Playwright mock's skill list: with NATIVE_DEVELOPMENT off it lists exactly the
 * general built-in skills, and it answers 404 for the keys hidden with it.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { BUILTIN_SKILL_KEYS, NATIVE_DEVELOPMENT_SKILL_KEYS } from '@magnet/api-contract/skills';
import { ORIGIN } from '../../e2e/mock/http.js';
import { handleSkills, resetSkills } from '../../e2e/mock/skills.js';

const hidden: readonly string[] = NATIVE_DEVELOPMENT_SKILL_KEYS;

/** Calls the skills handler with a fake GET and returns the recorded status and parsed JSON body. */
function get(path: string): { status: number; body: unknown } {
  let status = 0;
  let raw = '';
  const res = {
    writeHead: (code: number) => {
      status = code;
      return res;
    },
    end: (chunk?: string) => {
      raw = chunk ?? '';
    },
  };
  const req = { method: 'GET' } as IncomingMessage;
  const pathname = new URL(`${ORIGIN}${path}`).pathname;
  expect(handleSkills(req, res as unknown as ServerResponse, pathname)).toBe(true);
  return { status, body: JSON.parse(raw) };
}

/** The keys GET /v1/me/skills lists, in order. */
function listedKeys(): string[] {
  const { body } = get('/v1/me/skills');
  return (body as { skills: { key: string }[] }).skills.map((s) => s.key);
}

beforeEach(() => {
  resetSkills();
});

describe('e2e mock skill list with NATIVE_DEVELOPMENT off', () => {
  it('lists exactly the general built-in skills, in order', () => {
    const general = BUILTIN_SKILL_KEYS.filter((key) => !hidden.includes(key));
    expect(general).toHaveLength(6);
    expect(listedKeys()).toEqual(general);
  });

  it('lists neither strategy nor dev-workflow', () => {
    const keys = listedKeys();
    expect(keys).not.toContain('strategy');
    expect(keys).not.toContain('dev-workflow');
    expect(keys).not.toContain('test-levels');
  });

  it.each(['strategy', 'dev-workflow', 'test-levels'])(
    'answers 404 for the hidden skill %s',
    (key) => {
      expect(get(`/v1/me/skills/${key}/versions`)).toEqual({
        status: 404,
        body: { code: 'unknown_skill' },
      });
    },
  );
});
