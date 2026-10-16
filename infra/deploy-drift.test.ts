import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

describe('deploy config drift', () => {
  it('generated Compose and Helm files match deploy/services.yaml', () => {
    const script = fileURLToPath(new URL('../scripts/gen-deploy.mjs', import.meta.url));
    const result = spawnSync(process.execPath, [script, '--check'], { encoding: 'utf8' });
    expect(result.stderr, 'run `pnpm deploy:gen`').toBe('');
    expect(result.status).toBe(0);
  });
});
