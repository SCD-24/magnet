/** @jest-environment node */
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

const WEB_ROOT = join(__dirname, '..', '..', '..');
const VITE = join(dirname(require.resolve('vite/package.json')), 'bin', 'vite.js');
const BUILD_TIMEOUT_MS = 120_000;

it(
  'puts the full Open Bot Avatar license in every built chunk with avatar code',
  () => {
    const thirdParty = readFileSync(join(WEB_ROOT, '..', '..', 'THIRD_PARTY.md'), 'utf8');
    const license = /MIT License\n\nCopyright \(c\) 2026 Dominik Scholz\n[\s\S]*?(?=```)/.exec(
      thirdParty,
    )?.[0];
    const outDir = mkdtempSync(join(tmpdir(), 'web-app-build-'));
    try {
      const build = spawnSync(
        process.execPath,
        [VITE, 'build', '--sourcemap', '--outDir', outDir, '--logLevel', 'error'],
        { cwd: WEB_ROOT, encoding: 'utf8', env: { ...process.env, NODE_ENV: 'production' } },
      );
      if (build.status !== 0) throw new Error(build.stderr);
      const assets = join(outDir, 'assets');
      const chunks = readdirSync(assets)
        .filter((file) => file.endsWith('.js.map'))
        .filter((file) => readFileSync(join(assets, file), 'utf8').includes('/src/chat/avatar/'))
        .map((file) => readFileSync(join(assets, file.replace(/\.map$/, '')), 'utf8'));
      expect(chunks).not.toHaveLength(0);
      for (const chunk of chunks) expect(chunk).toContain(license);
    } finally {
      rmSync(outDir, { recursive: true, force: true });
    }
  },
  BUILD_TIMEOUT_MS,
);
