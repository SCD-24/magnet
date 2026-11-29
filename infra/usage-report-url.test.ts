import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * #977 F2b, requirement R8: no deploy file in the repository gives MAGNET_LICENSE_HEARTBEAT_URL a
 * value. The daily usage report stays off until an owner sets the URL in their own environment,
 * after the privacy notice is published and the lawyer has confirmed the basis. Code cannot check
 * that gate; this test checks the part it can: nothing in the repository sets the URL. An empty
 * value or a comment is fine.
 *
 * #1160 item 2: the same holds for MAGNET_LICENSE_SERVER_URL, the second outbound call (the daily
 * lease request with the key, the instance id and the source IP). A pass-through with an empty
 * default, `${MAGNET_LICENSE_SERVER_URL:-}`, is fine: the operator's own environment fills it.
 */
const root = fileURLToPath(new URL('..', import.meta.url));
const HEARTBEAT_KEY = 'MAGNET_LICENSE_HEARTBEAT_URL';
const LEASE_KEY = 'MAGNET_LICENSE_SERVER_URL';
/** An empty-default pass-through: the value comes from the operator's own environment. */
const EMPTY_PASS_THROUGH = /^\$\{[A-Z0-9_]+:-\}$/;
const SKIP_DIRS = new Set(['node_modules', '.git', 'charts']);
/** What a deploy file can be: YAML, env files, shell and JSON under deploy/, and the root env files. */
const DEPLOY_FILE = /\.(ya?ml|env|sh|mjs|json|tpl|txt|md)$|(^|\/)\.env[^/]*$|(^|\/)[^/]*\.env$/;

/** Every file below `dir`, relative to the repository root, without vendored or hidden build dirs. */
function filesUnder(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (SKIP_DIRS.has(name)) return [];
    return statSync(path).isDirectory() ? filesUnder(path) : [relative(root, path)];
  });
}

/** The files R8 covers: everything under deploy/ and infra/postgres, plus root compose and env files. */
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

/**
 * The lines of `text` that give the key a non-empty value, as `line number: line`. Covers
 * `KEY=value`, `KEY: value`, `export KEY=value`, and a `- name: KEY` line followed by a
 * non-empty `value:`. Comment lines, empty values and an empty-default pass-through such as
 * `${KEY:-}` do not count; `${KEY:-https://x}` does.
 * @param text - one file.
 * @param key - the variable name; the heartbeat URL by default.
 */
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
