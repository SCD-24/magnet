import { describe, expect, it } from 'vitest';
import { createLogger } from './logger.js';

function capture(): { lines: string[]; stream: { write(chunk: string): void } } {
  const lines: string[] = [];
  return { lines, stream: { write: (chunk: string) => void lines.push(chunk) } };
}

describe('createLogger', () => {
  it('adds the service name', () => {
    const { lines, stream } = capture();
    createLogger('svc', 'info', stream).info('hello');
    expect(JSON.parse(lines[0] ?? '{}')).toMatchObject({ service: 'svc', msg: 'hello' });
  });

  it('never emits redacted fields', () => {
    const { lines, stream } = capture();
    createLogger('svc', 'info', stream).info(
      {
        password: 'pw-secret-1',
        token: 'tok-2',
        user: { authorization: 'Bearer abc-3', secret: 'sec-4' },
        req: { headers: { authorization: 'Bearer def-5', cookie: 'sid=6' } },
      },
      'x',
    );
    const out = lines.join('');
    for (const leaked of ['pw-secret-1', 'tok-2', 'abc-3', 'sec-4', 'def-5', 'sid=6']) {
      expect(out).not.toContain(leaked);
    }
  });

  it('redacts licenseKey at the top and nested, and still logs a storage key', () => {
    const { lines, stream } = capture();
    const log = createLogger('svc', 'info', stream);
    log.info({ licenseKey: 'lic-1', body: { licenseKey: 'lic-2' }, key: 'files/abc' }, 'x');
    const out = lines.join('');
    expect(out).not.toContain('lic-1');
    expect(out).not.toContain('lic-2');
    expect(out).toContain('files/abc');
  });
});
