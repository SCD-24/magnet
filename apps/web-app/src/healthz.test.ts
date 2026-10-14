import { readFileSync } from 'node:fs';
import { join } from 'node:path';

describe('healthz.json', () => {
  it('reports ok for web-app', () => {
    const raw = readFileSync(join(__dirname, '..', 'public', 'healthz.json'), 'utf8');
    expect(JSON.parse(raw)).toEqual({ status: 'ok', service: 'web-app' });
  });
});
