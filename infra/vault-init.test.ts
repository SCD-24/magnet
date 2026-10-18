import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const path = (rel: string): string => fileURLToPath(new URL(rel, import.meta.url));
const read = (rel: string): string => readFileSync(path(rel), 'utf8');
const INIT = path('./vault/init.sh');
const ENTRYPOINT = path('./vault/entrypoint.sh');

const ROOT = 'hvs.fake-root';
const KEY = 'fake-unseal-key';
const DEV_TOKEN = 'dev-root-token';

// A stand-in `vault` CLI that keeps its state in $FAKE_VAULT_DIR, so the real scripts run
// end to end without a Vault server (or Docker).
const FAKE_VAULT = `#!/bin/sh
d="$FAKE_VAULT_DIR"
echo "$*" >> "$d/calls.log"
[ -f "$d/unreachable" ] && [ "$1" = status ] && exit 1
case "$1" in
  status)
    init=false; sealed=true; code=2
    [ -f "$d/initialized" ] && init=true
    if [ -f "$d/unsealed" ]; then sealed=false; code=0; fi
    printf '{\\n  "initialized": %s,\\n  "sealed": %s\\n}\\n' "$init" "$sealed"
    exit "$code" ;;
  server)
    # Stays up briefly, like the real server; the entrypoint must unseal it meanwhile.
    sleep "\${FAKE_SERVER_SECONDS:-2}"
    exit 0 ;;
  operator)
    case "$2" in
      init)
        [ -f "$d/initialized" ] && { echo "already initialized" >&2; exit 2; }
        touch "$d/initialized" "$d/unsealed"
        printf 'Unseal Key 1: ${KEY}\\n\\nInitial Root Token: ${ROOT}\\n\\nVault initialized with 1 key shares.\\n'
        exit 0 ;;
      unseal)
        [ "$3" = "${KEY}" ] || { echo "bad key" >&2; exit 2; }
        touch "$d/unsealed"; exit 0 ;;
    esac ;;
esac
# Everything below needs the root token and an unsealed Vault.
[ "$VAULT_TOKEN" = "${ROOT}" ] || { echo "permission denied" >&2; exit 2; }
[ -f "$d/unsealed" ] || { echo "Vault is sealed" >&2; exit 2; }
case "$1 $2" in
  "secrets list")
    if [ -f "$d/kv" ]; then printf '{"secret/": {"type": "kv"}, "sys/": {}}\\n'; else printf '{"sys/": {}}\\n'; fi ;;
  "secrets enable") touch "$d/kv" ;;
  "token lookup") grep -qx "$3" "$d/tokens" 2>/dev/null || exit 2 ;;
  "token create")
    for a in "$@"; do case "$a" in -id=*) echo "\${a#-id=}" >> "$d/tokens" ;; esac; done ;;
  *) echo "unexpected: $*" >&2; exit 3 ;;
esac
`;

let work: string;
let state: string;
let initDir: string;
let env: Record<string, string>;

const run = (script: string, extra: Record<string, string> = {}) =>
  spawnSync('sh', [script], {
    env: { ...env, ...extra },
    encoding: 'utf8',
    timeout: 20_000,
  });
const calls = (): string[] => {
  const file = join(state, 'calls.log');
  return existsSync(file) ? readFileSync(file, 'utf8').split('\n').filter(Boolean) : [];
};

beforeEach(() => {
  work = mkdtempSync(join(tmpdir(), 'vault-init-'));
  state = join(work, 'state');
  initDir = join(work, 'init');
  mkdirSync(state);
  mkdirSync(join(work, 'bin'));
  writeFileSync(join(work, 'bin', 'vault'), FAKE_VAULT);
  chmodSync(join(work, 'bin', 'vault'), 0o755);
  env = {
    PATH: `${join(work, 'bin')}:${process.env.PATH ?? ''}`,
    FAKE_VAULT_DIR: state,
    VAULT_INIT_DIR: initDir,
    VAULT_DEV_ROOT_TOKEN: DEV_TOKEN,
    VAULT_INIT_TRIES: '3',
    VAULT_INIT_SLEEP: '0',
  };
});

afterEach(() => {
  rmSync(work, { recursive: true, force: true });
});

describe('infra/vault/init.sh', () => {
  it('initialises a fresh Vault, stores the keys, enables kv at secret/ and creates the dev token', () => {
    const res = run(INIT);
    expect(res.status, res.stderr).toBe(0);
    expect(readFileSync(join(initDir, 'unseal-key'), 'utf8').trim()).toBe(KEY);
    expect(readFileSync(join(initDir, 'root-token'), 'utf8').trim()).toBe(ROOT);
    expect(existsSync(join(state, 'kv'))).toBe(true);
    expect(readFileSync(join(state, 'tokens'), 'utf8').trim()).toBe(DEV_TOKEN);
    expect(calls().filter((c) => c.startsWith('operator init'))).toHaveLength(1);
  });

  it('is idempotent: a re-run on an initialised, sealed Vault unseals it without re-initialising', () => {
    expect(run(INIT).status).toBe(0);
    rmSync(join(state, 'unsealed')); // container restart: sealed again
    const before = calls().length;
    const res = run(INIT);
    expect(res.status, res.stderr).toBe(0);
    const after = calls().slice(before);
    expect(after.some((c) => c.startsWith('operator init'))).toBe(false);
    expect(after.some((c) => c.startsWith('operator unseal'))).toBe(true);
    expect(after.some((c) => c.startsWith('secrets enable'))).toBe(false);
    expect(after.some((c) => c.startsWith('token create'))).toBe(false);
    expect(existsSync(join(state, 'unsealed'))).toBe(true);
    expect(readFileSync(join(state, 'tokens'), 'utf8').trim().split('\n')).toEqual([DEV_TOKEN]);
  });

  it('recreates the dev token if it is missing (e.g. .env token changed)', () => {
    expect(run(INIT).status).toBe(0);
    const res = run(INIT, { VAULT_DEV_ROOT_TOKEN: 'another-token' });
    expect(res.status, res.stderr).toBe(0);
    expect(readFileSync(join(state, 'tokens'), 'utf8').trim().split('\n')).toEqual([
      DEV_TOKEN,
      'another-token',
    ]);
  });

  it('creates the dev token as an orphan root-policy token with the configured id', () => {
    run(INIT);
    const create = calls().find((c) => c.startsWith('token create')) ?? '';
    expect(create).toContain(`-id=${DEV_TOKEN}`);
    expect(create).toContain('-policy=root');
    expect(create).toContain('-orphan');
  });

  it('fails with a reset hint when Vault is initialised but the key volume is gone', () => {
    writeFileSync(join(state, 'initialized'), '');
    const res = run(INIT);
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('down -v');
    expect(calls().some((c) => c.startsWith('operator init'))).toBe(false);
  });

  it('fails when Vault never becomes reachable', () => {
    writeFileSync(join(state, 'unreachable'), '');
    const res = run(INIT);
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('did not become reachable');
  });

  it('requires VAULT_DEV_ROOT_TOKEN', () => {
    const res = run(INIT, { VAULT_DEV_ROOT_TOKEN: '' });
    expect(res.status).not.toBe(0);
    expect(res.stderr).toContain('VAULT_DEV_ROOT_TOKEN');
  });
});

describe('infra/vault/entrypoint.sh', () => {
  const entry = (extra: Record<string, string> = {}) =>
    run(ENTRYPOINT, {
      VAULT_CONFIG: '/dev/null',
      VAULT_UNSEAL_KEY_FILE: join(initDir, 'unseal-key'),
      VAULT_UNSEAL_INTERVAL: '0.2',
      FAKE_SERVER_SECONDS: '1',
      ...extra,
    });

  it('auto-unseals an initialised Vault from the stored key after a restart', () => {
    writeFileSync(join(state, 'initialized'), '');
    mkdirSync(initDir);
    writeFileSync(join(initDir, 'unseal-key'), `${KEY}\n`);
    const res = entry();
    expect(res.status, res.stderr).toBe(0);
    expect(existsSync(join(state, 'unsealed'))).toBe(true);
    expect(calls().some((c) => c.startsWith('server'))).toBe(true);
  });

  it('leaves Vault sealed on first boot, before vault-init has stored a key', () => {
    const res = entry();
    expect(res.status, res.stderr).toBe(0);
    expect(existsSync(join(state, 'unsealed'))).toBe(false);
    expect(calls().some((c) => c.startsWith('operator unseal'))).toBe(false);
  });
});

describe('vault scripts and config', () => {
  it('are valid POSIX sh', () => {
    for (const script of [INIT, ENTRYPOINT]) {
      const res = spawnSync('sh', ['-n', script], { encoding: 'utf8' });
      expect(res.status, `${script}: ${res.stderr}`).toBe(0);
    }
  });

  it('config.hcl uses persistent file storage and listens on 8200', () => {
    const conf = read('./vault/config.hcl');
    expect(conf).toMatch(/storage "file" \{\s*path = "\/vault\/file"/);
    expect(conf).toContain('0.0.0.0:8200');
  });
});
