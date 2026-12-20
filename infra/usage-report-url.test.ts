import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const root = fileURLToPath(new URL('..', import.meta.url));
const HEARTBEAT_KEY = 'MAGNET_LICENSE_HEARTBEAT_URL';
const LEASE_KEY = 'MAGNET_LICENSE_SERVER_URL';
const EMPTY_PASS_THROUGH = /^\$\{[A-Z0-9_]+:-\}$/;
const SKIP_DIRS = new Set(['node_modules', '.git', 'charts']);
const DEPLOY_FILE = /\.(ya?ml|env|sh|mjs|json|tpl|txt|md)$|(^|\/)\.env[^/]*$|(^|\/)[^/]*\.env$/;

function filesUnder(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (SKIP_DIRS.has(name)) return [];
    return statSync(path).isDirectory() ? filesUnder(path) : [relative(root, path)];
  });
}

export function deployFiles(): string[] {
  const rootFiles = readdirSync(root).filter(
    (n) => /^\.env/.test(n) || /^(docker-)?compose.*\.ya?ml$/.test(n),
  );
  return [...filesUnder(join(root, 'deploy')), ...rootFiles].filter((f) => DEPLOY_FILE.test(f));
}

const unquote = (v: string): string =>
  v
    .trim()
    .replace(/^(['"])(.*)\1$/, '$2')
    .trim();

export function valuedLines(text: string, key: string = HEARTBEAT_KEY): string[] {
  const lines = text.split('\n');
  const hits: string[] = [];
  lines.forEach((raw, i) => {
    const line = raw.trim();
    if (line.startsWith('#') || !line.includes(key)) return;
    const inline = new RegExp(`${key}["']?\\s*[=:]\\s*(.*)$`).exec(line);
    const named = new RegExp(`name:\\s*["']?${key}["']?\\s*$`).test(line);
    const next = named ? /^\s*-?\s*value:\s*(.*)$/.exec(lines[i + 1] ?? '') : null;
    const value = inline?.[1] ?? next?.[1] ?? '';
    const bare = unquote(value.replace(/(^|\s+)#.*$/, ''));
    const passThrough = EMPTY_PASS_THROUGH.test(bare);
    if (bare !== '' && bare !== '~' && bare !== 'null' && !passThrough)
      hits.push(`${String(i + 1)}: ${line}`);
  });
  return hits;
}

describe.each([
  [HEARTBEAT_KEY, '#977 R8'],
  [LEASE_KEY, '#1160'],
])('%s in deploy files (%s)', (KEY) => {
  it('covers the Helm values, services.yaml, compose files, .env.example and deploy/ci', () => {
    const files = deployFiles();
    expect(files).toContain('deploy/services.yaml');
    expect(files).toContain('deploy/compose/production.env');
    expect(files).toContain('.env.example');
    expect(files.some((f) => /^deploy\/helm\/.*values.*\.ya?ml$/.test(f))).toBe(true);
    expect(files.some((f) => /^deploy\/compose\/.*\.yml$/.test(f))).toBe(true);
    expect(files.some((f) => f.startsWith('deploy/ci/'))).toBe(true);
  });

  it('is not given a value by any of them', () => {
    const offenders = deployFiles().flatMap((f) =>
      valuedLines(readFileSync(join(root, f), 'utf8'), KEY).map((l) => `${f}:${l}`),
    );
    expect(offenders).toEqual([]);
  });

  it.each([
    ['KEY=https://x.example/a', true],
    ['export KEY=https://x.example/a', true],
    ['KEY="https://x.example/a"', true],
    ['  KEY: https://x.example/a', true],
    ['  KEY: "https://x.example/a"', true],
    ['  - name: KEY\n    value: https://x.example/a', true],
    ['  - name: KEY\n    value: ""', false],
    ['  - name: KEY\n    valueFrom:\n      secretKeyRef: {}', false],
    ['KEY=', false],
    ['KEY=   # set it yourself', false],
    ['  KEY: ""', false],
    ['  KEY:', false],
    ['# KEY=https://x.example/a', false],
    ['  # KEY: https://x.example/a', false],
    ['  KEY: "${KEY:-}"', false],
    ["  KEY: '${KEY:-}'", false],
    ['  KEY: "${KEY:-https://x.example/a}"', true],
    ['  KEY: "${OTHER_URL}"', true],
    ['nothing here', false],
  ])('judges %j as valued=%s', (text, valued) => {
    expect(valuedLines(text.replaceAll('KEY', KEY), KEY).length > 0).toBe(valued);
  });
});
