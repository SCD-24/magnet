/* eslint-disable max-lines -- the stand-in vault CLI and every vault script test share one fixture */
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const path = (rel: string): string => fileURLToPath(new URL(rel, import.meta.url));
const read = (rel: string): string => readFileSync(path(rel), 'utf8');
const INIT = path('./vault/init.sh');
const POLICY = path('./vault/magnet-services.hcl');
const POLICY_DIR = path('./vault/policies');
const ENTRYPOINT = path('./vault/entrypoint.sh');
const VOLUME_INIT = path('./vault/volume-init.sh');

const ROOT = 'hvs.fake-root';
const KEY = 'fake-unseal-key';
const DEV_TOKEN = 'dev-root-token';
// Per-service tokens (#819, ADR 0002): env var, token id, policy name, policy file.
const SERVICE_TOKENS = [
  ['VAULT_MODEL_GATEWAY_TOKEN', 'mg-token', 'magnet-model-gateway', 'model-gateway'],
  ['VAULT_OAUTH_BROKER_TOKEN', 'ob-token', 'magnet-oauth-broker', 'oauth-broker'],
  ['VAULT_EGRESS_PROXY_TOKEN', 'ep-token', 'magnet-egress-proxy', 'egress-proxy'],
] as const;
const ALL_TOKENS = [DEV_TOKEN, ...SERVICE_TOKENS.map(([, id]) => id)];

// A stand-in `vault` CLI that keeps its state in $FAKE_VAULT_DIR, so the real scripts run
// end to end without a Vault server (or Docker).
const FAKE_VAULT = `#!/bin/sh
d="$FAKE_VAULT_DIR"
echo "$*" >> "$d/calls.log"
[ -n "\${FAKE_VAULT_ENV_LOG:-}" ] && echo "$1 $VAULT_ADDR $VAULT_CACERT" >> "$FAKE_VAULT_ENV_LOG"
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
        echo "${ROOT}" >> "$d/roots"
        printf 'Unseal Key 1: ${KEY}\\n\\nInitial Root Token: ${ROOT}\\n\\nVault initialized with 1 key shares.\\n'
        exit 0 ;;
      unseal)
        # Like the real CLI (Vault 2.2.2): the key is an argument; with no argument it prompts on a
        # terminal and fails when stdin is not one (a pipe or a file), so init.sh and entrypoint.sh use "write sys/unseal".
        if [ $# -ge 3 ]; then k="$3"
        elif [ -t 0 ]; then k="$(cat)"
        else
          printf 'Unseal Key (will be hidden): \\n' >&2
          printf 'An error occurred attempting to ask for an unseal key. The raw error was:  file descriptor 0 is not a terminal\\n' >&2
          exit 1
        fi
        [ "$k" = "${KEY}" ] || { echo "bad key" >&2; exit 2; }
        touch "$d/unsealed"; exit 0 ;;
      generate-root)
        # Stand-in for the OTP flow: -generate-otp, -init -otp=, -nonce= with the key on stdin, -decode=-.
        [ -f "$d/unsealed" ] || { echo "Vault is sealed" >&2; exit 2; }
        [ -f "$d/genroot-fails" ] && { echo "generate-root failed" >&2; exit 2; }
        shift 2; nonce=""; otp=""; mode=update
        for a in "$@"; do case "$a" in
          -cancel) rm -f "$d/gen-nonce"; exit 0 ;;
          -generate-otp) echo "fake-otp-0123456789"; exit 0 ;;
          -init) mode=init ;;
          -otp=*) otp="\${a#-otp=}" ;;
          -nonce=*) nonce="\${a#-nonce=}" ;;
          -decode=-) mode=decode ;;
        esac; done
        case "$mode" in
          init) echo "fake-nonce-1" > "$d/gen-nonce"; echo "$otp" > "$d/gen-otp"
            printf '{\\n  "nonce": "fake-nonce-1",\\n  "started": true\\n}\\n'; exit 0 ;;
          update)
            [ "$nonce" = "$(cat "$d/gen-nonce" 2>/dev/null)" ] || { echo "bad nonce" >&2; exit 2; }
            [ "$(cat)" = "${KEY}" ] || { echo "bad key" >&2; exit 2; }
            n=$(cat "$d/gen-count" 2>/dev/null || echo 0); n=$((n + 1)); echo "$n" > "$d/gen-count"
            echo "hvs.generated-$n" >> "$d/roots"
            printf '{\\n  "complete": true,\\n  "encoded_token": "enc-hvs.generated-%s"\\n}\\n' "$n"; exit 0 ;;
          decode)
            [ "$otp" = "$(cat "$d/gen-otp" 2>/dev/null)" ] || { echo "bad otp" >&2; exit 2; }
            t="$(cat)"; echo "\${t#enc-}"; exit 0 ;;
        esac ;;
    esac ;;
  write)
    # "vault write sys/unseal key=@file" or "key=-" (stdin): the same API call as operator unseal, with no token and
    # no terminal needed. Like the real CLI, a value that is not @file or - is taken literally (an argument).
    # Other writes (auth/token/*-accessor) fall through to the token-gated part below.
    if [ "$2" = sys/unseal ]; then
    case "$3" in
      key=@*) k="$(cat "\${3#key=@}")" ;;
      key=-) k="$(cat)" ;;
      key=*) k="\${3#key=}" ;;
      *) echo "missing key" >&2; exit 2 ;;
    esac
    k="$(printf '%s' "$k" | tr -d '\\r\\n')"
    [ "$k" = "${KEY}" ] || { echo "bad key" >&2; exit 2; }
    touch "$d/unsealed"; exit 0
    fi ;;
esac
# Everything below needs a valid root token and an unsealed Vault.
grep -qx "$VAULT_TOKEN" "$d/roots" 2>/dev/null || { echo "permission denied" >&2; exit 2; }
[ -f "$d/unsealed" ] || { echo "Vault is sealed" >&2; exit 2; }
case "$1 $2" in
  "secrets list")
    if [ -f "$d/kv" ]; then printf '{"secret/": {"type": "kv"}, "sys/": {}}\\n'; else printf '{"sys/": {}}\\n'; fi ;;
  "secrets enable") touch "$d/kv" ;;
  "policy write")
    [ -s "$4" ] || { echo "no policy file" >&2; exit 2; }
    cp "$4" "$d/policy.$3" ;;
  "token lookup")
    [ $# -eq 2 ] && exit 0
    for a in "$@"; do id="$a"; done
    grep -qx "$id" "$d/tokens" 2>/dev/null || exit 2
    case " $* " in *" -format=json "*)
      [ -f "$d/garbage" ] && { echo 'not json'; exit 0; }
      pols="$(cat "$d/pol.$id" | sed 's/,/,\\n      /g')"
      ids="$(cat "$d/idpol.$id" 2>/dev/null || true)"
      orph="$(cat "$d/orphan.$id" 2>/dev/null || echo true)"
      dn="$(cat "$d/dn.$id" 2>/dev/null || echo "")"
      printf '{\\n  "data": {\\n    "accessor": "acc-%s",\\n    "display_name": "%s",\\n    "id": "%s",\\n    "identity_policies": [%s],\\n    "orphan": %s,\\n    "policies": [\\n      %s\\n    ]\\n  }\\n}\\n' "$id" "$dn" "$id" "$ids" "$orph" "$pols" ;;
    esac ;;
  "write -format=json")
    # vault write -format=json auth/token/lookup-accessor accessor=acc-<id>
    [ "$3" = auth/token/lookup-accessor ] || { echo "unexpected: $*" >&2; exit 3; }
    set -- write auth/token/lookup-accessor "$4"
    # Accessors are "acc-<id>" in this double. FAKE_VAULT_ACCESSOR_FAIL=<text> makes the lookup fail with that text.
    acc="\${3#accessor=}"; id="\${acc#acc-}"
    [ -z "\${FAKE_VAULT_ACCESSOR_FAIL:-}" ] || { echo "$FAKE_VAULT_ACCESSOR_FAIL" >&2; exit 2; }
    grep -qx "$id" "$d/tokens" 2>/dev/null || { echo "invalid accessor" >&2; exit 2; }
    orph="$(cat "$d/orphan.$id" 2>/dev/null || echo true)"
    dn="$(cat "$d/dn.$id" 2>/dev/null || echo "")"
    printf '{"data":{"accessor":"%s","display_name":"%s","orphan":%s,"policies":[%s]}}\\n' "$acc" "$dn" "$orph" "$(cat "$d/pol.$id")" ;;
  "write auth/token/revoke-accessor")
    acc="\${3#accessor=}"; id="\${acc#acc-}"
    [ ! -f "$d/revoke-fails" ] || { echo "revoke failed" >&2; exit 2; }
    grep -qx "$id" "$d/tokens" 2>/dev/null || { echo "invalid accessor" >&2; exit 2; }
    echo "revoke-accessor $acc" >> "$d/revoked-accessors"
    grep -vx "$id" "$d/tokens" > "$d/tokens.new" || true; mv "$d/tokens.new" "$d/tokens"; rm -f "$d/pol.$id" ;;
  "token revoke")
    if [ "$3" = "-self" ]; then
      [ -f "$d/self-revoke-fails" ] && { echo "revoke failed" >&2; exit 2; }
      grep -vx "$VAULT_TOKEN" "$d/roots" > "$d/roots.new" || true; mv "$d/roots.new" "$d/roots"; exit 0
    fi
    [ -f "$d/revoke-fails" ] && { echo "revoke failed" >&2; exit 2; }
    grep -vx "$3" "$d/tokens" > "$d/tokens.new" || true
    mv "$d/tokens.new" "$d/tokens"; rm -f "$d/pol.$3" ;;
  "token create")
    q='"'; pols='"default"'
    for a in "$@"; do case "$a" in
      -id=*) id="\${a#-id=}" ;;
      -policy=*) [ "\${a#-policy=}" = default ] || pols="$pols,$q\${a#-policy=}$q" ;;
      -display-name=*) dn="token-\${a#-display-name=}" ;;
    esac; done
    echo "$id" >> "$d/tokens"
    echo "$pols" > "$d/pol.$id"
    echo "\${dn:-}" > "$d/dn.$id" ;;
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
const rawCalls = (): string[] => {
  const file = join(state, 'calls.log');
  return existsSync(file) ? readFileSync(file, 'utf8').split('\n').filter(Boolean) : [];
};
// Every run ends by revoking its own root token (#1020); the tests about service tokens ignore that call.
const SELF_REVOKE = 'token revoke -self';
const calls = (): string[] => rawCalls().filter((c) => c !== SELF_REVOKE);

beforeEach(() => {
  work = mkdtempSync(join(tmpdir(), 'vault-init-'));
  state = join(work, 'state');
  initDir = join(work, 'init');
  mkdirSync(state);
  mkdirSync(join(work, 'bin'));
  writeFileSync(join(work, 'bin', 'vault'), FAKE_VAULT);
  chmodSync(join(work, 'bin', 'vault'), 0o755);
  // chown needs root for another owner: record the call instead (the scripts are what is under test).
  writeFileSync(
    join(work, 'bin', 'chown'),
    '#!/bin/sh\necho "chown $*" >> "$FAKE_VAULT_DIR/calls.log"\n',
  );
  chmodSync(join(work, 'bin', 'chown'), 0o755);
  env = {
    PATH: `${join(work, 'bin')}:${process.env.PATH ?? ''}`,
    FAKE_VAULT_DIR: state,
    VAULT_INIT_DIR: initDir,
    VAULT_DEV_ROOT_TOKEN: DEV_TOKEN,
    VAULT_POLICY_FILE: POLICY,
    VAULT_POLICY_DIR: POLICY_DIR,
    ...Object.fromEntries(SERVICE_TOKENS.map(([name, id]) => [name, id])),
    VAULT_INIT_TRIES: '3',
    VAULT_INIT_SLEEP: '0',
  };
});

afterEach(() => {
  rmSync(work, { recursive: true, force: true });
});

describe('infra/vault/init.sh', () => {
  it('talks to the TLS listener 8210 with the dev CA by default, not plain 8200 (#819)', () => {
    const log = join(work, 'env.log');
    const res = run(INIT, { FAKE_VAULT_ENV_LOG: log });
    expect(res.status, res.stderr).toBe(0);
    const lines = readFileSync(log, 'utf8').trim().split('\n');
    expect(lines.length).toBeGreaterThan(0);
    for (const l of lines) {
      expect(l.split(' ').slice(1)).toEqual(['https://vault:8210', '/vault/tls/ca.crt']);
    }
    expect(read('./vault/init.sh')).not.toMatch(/:8200|http:\/\/vault/);
  });

  it('keeps a VAULT_ADDR and VAULT_CACERT that the caller sets', () => {
    const log = join(work, 'env.log');
    const res = run(INIT, {
      FAKE_VAULT_ENV_LOG: log,
      VAULT_ADDR: 'https://vault.test:9',
      VAULT_CACERT: '/x/ca.pem',
    });
    expect(res.status, res.stderr).toBe(0);
    for (const l of readFileSync(log, 'utf8').trim().split('\n')) {
      expect(l.split(' ').slice(1)).toEqual(['https://vault.test:9', '/x/ca.pem']);
    }
  });

  it('initialises a fresh Vault, stores the keys, enables kv at secret/ and creates the dev token', () => {
    const res = run(INIT);
    expect(res.status, res.stderr).toBe(0);
    expect(readFileSync(join(initDir, 'unseal-key'), 'utf8').trim()).toBe(KEY);
    expect(existsSync(join(initDir, 'root-token'))).toBe(false);
    expect(readFileSync(join(state, 'roots'), 'utf8').trim()).toBe('');
    expect(existsSync(join(state, 'kv'))).toBe(true);
    expect(readFileSync(join(state, 'tokens'), 'utf8').trim().split('\n')).toEqual(ALL_TOKENS);
    expect(readFileSync(join(state, 'policy.magnet-services'), 'utf8')).toBe(
      read('./vault/magnet-services.hcl'),
    );
    expect(readFileSync(join(state, `pol.${DEV_TOKEN}`), 'utf8').trim()).toBe(
      '"default","magnet-services"',
    );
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
    expect(after.some((c) => c.startsWith('write sys/unseal key=@'))).toBe(true);
    expect(after.some((c) => c.startsWith('secrets enable'))).toBe(false);
    expect(after.some((c) => c.startsWith('token create'))).toBe(false);
    expect(after.some((c) => c.startsWith('token revoke'))).toBe(false);
    expect(existsSync(join(state, 'unsealed'))).toBe(true);
    expect(readFileSync(join(state, 'tokens'), 'utf8').trim().split('\n')).toEqual(ALL_TOKENS);
  });

  it('recreates the dev token if it is missing (e.g. .env token changed), and revokes the replaced one (#819)', () => {
    expect(run(INIT).status).toBe(0);
    const res = run(INIT, { VAULT_DEV_ROOT_TOKEN: 'another-token' });
    expect(res.status, res.stderr).toBe(0);
    expect(readFileSync(join(state, 'tokens'), 'utf8').trim().split('\n')).toEqual([
      ...ALL_TOKENS.filter((t) => t !== DEV_TOKEN),
      'another-token',
    ]);
  });

  it('creates the services token as an orphan with the configured id and only the magnet-services policy', () => {
    run(INIT);
    const creates = calls().filter((c) => c.startsWith('token create'));
    expect(creates).toHaveLength(ALL_TOKENS.length);
    expect(creates[0]).toContain(`-id=${DEV_TOKEN}`);
    expect(creates[0]).toContain('-policy=magnet-services');
    expect(creates[0]).not.toContain('-policy=root');
    expect(creates[0]).toContain('-orphan');
    expect(calls().some((c) => c.startsWith('policy write magnet-services '))).toBe(true);
    expect(calls().some((c) => c.startsWith('token revoke'))).toBe(false);
  });

  it('creates the services token with the 87600h default lifetime when no TTL is set', () => {
    run(INIT);
    const create = calls().find((c) => c.startsWith('token create'));
    expect(create).toContain(' -ttl=87600h ');
  });

  it.each(['24h', '30d', '90m', '3600s', '720h'])(
    'creates the services token with VAULT_SERVICES_TOKEN_TTL=%s',
    (ttl) => {
      const res = run(INIT, { VAULT_SERVICES_TOKEN_TTL: ttl });
      expect(res.status, res.stderr).toBe(0);
      const creates = calls().filter((c) => c.startsWith('token create'));
      expect(creates).toHaveLength(ALL_TOKENS.length);
      for (const create of creates) {
        expect(create).toContain(` -ttl=${ttl} `);
        expect(create).not.toContain(' -ttl=87600h ');
      }
    },
  );

  it('treats an empty VAULT_SERVICES_TOKEN_TTL as the default', () => {
    const res = run(INIT, { VAULT_SERVICES_TOKEN_TTL: '' });
    expect(res.status, res.stderr).toBe(0);
    expect(calls().find((c) => c.startsWith('token create'))).toContain(' -ttl=87600h ');
  });

  it('sets an explicit max TTL of 87600h on every token by default', () => {
    expect(run(INIT).status).toBe(0);
    const creates = calls().filter((c) => c.startsWith('token create'));
    expect(creates).toHaveLength(ALL_TOKENS.length);
    for (const create of creates) expect(create).toContain(' -explicit-max-ttl=87600h ');
  });

  it('honours VAULT_SERVICES_TOKEN_MAX_TTL, and treats an empty one as the default', () => {
    expect(
      run(INIT, { VAULT_SERVICES_TOKEN_TTL: '24h', VAULT_SERVICES_TOKEN_MAX_TTL: '90d' }).status,
    ).toBe(0);
    for (const create of calls().filter((c) => c.startsWith('token create'))) {
      expect(create).toContain(' -ttl=24h ');
      expect(create).toContain(' -explicit-max-ttl=90d ');
    }
  });

  it('treats an empty VAULT_SERVICES_TOKEN_MAX_TTL as the default', () => {
    expect(run(INIT, { VAULT_SERVICES_TOKEN_MAX_TTL: '' }).status).toBe(0);
    for (const create of calls().filter((c) => c.startsWith('token create')))
      expect(create).toContain(' -explicit-max-ttl=87600h ');
  });

  it.each(['0h', '24', 'h', '1.5h', '-1h', '24x', ' 24h', '010h', '24h;touch x', '1w'])(
    'refuses VAULT_SERVICES_TOKEN_MAX_TTL=%j before touching Vault',
    (ttl) => {
      const res = run(INIT, { VAULT_SERVICES_TOKEN_MAX_TTL: ttl });
      expect(res.status).toBe(1);
      expect(res.stderr).toContain('VAULT_SERVICES_TOKEN_MAX_TTL');
      expect(res.stderr).toContain('nothing was changed');
      expect(calls()).toEqual([]);
    },
  );

  it.each(['0h', '24', 'h', '1.5h', '-1h', '24x', '1h2', ' 24h', '010h', '24h;touch x', '1w'])(
    'refuses VAULT_SERVICES_TOKEN_TTL=%j before touching Vault',
    (ttl) => {
      const res = run(INIT, { VAULT_SERVICES_TOKEN_TTL: ttl });
      expect(res.status).toBe(1);
      expect(res.stderr).toContain('VAULT_SERVICES_TOKEN_TTL');
      expect(res.stderr).toContain('nothing was changed');
      expect(calls()).toEqual([]);
    },
  );

  it('upgrade: revokes an existing root-policy token with the configured id and recreates it scoped', () => {
    expect(run(INIT).status).toBe(0);
    // An install from before #819: same id, root policy.
    writeFileSync(join(state, `pol.${DEV_TOKEN}`), '"root"\n');
    const before = calls().length;
    const res = run(INIT);
    expect(res.status, res.stderr).toBe(0);
    const after = calls().slice(before);
    const revoke = after.findIndex((c) => c === `token revoke ${DEV_TOKEN}`);
    const create = after.findIndex((c) => c.startsWith('token create'));
    expect(revoke).toBeGreaterThanOrEqual(0);
    expect(create).toBeGreaterThan(revoke);
    expect(after[create]).toContain('-policy=magnet-services');
    expect(after[create]).not.toContain('-policy=root');
    expect(readFileSync(join(state, `pol.${DEV_TOKEN}`), 'utf8').trim()).toBe(
      '"default","magnet-services"',
    );
    // Recreated, so it is now last; every token still exists once.
    expect(readFileSync(join(state, 'tokens'), 'utf8').trim().split('\n').sort()).toEqual(
      [...ALL_TOKENS].sort(),
    );
  });

  it('upgrade: a token with magnet-services plus any extra policy is revoked too', () => {
    expect(run(INIT).status).toBe(0);
    writeFileSync(join(state, `pol.${DEV_TOKEN}`), '"default","magnet-services","admin"\n');
    expect(run(INIT).status).toBe(0);
    expect(readFileSync(join(state, `pol.${DEV_TOKEN}`), 'utf8').trim()).toBe(
      '"default","magnet-services"',
    );
  });

  it('a second run after the upgrade changes nothing', () => {
    expect(run(INIT).status).toBe(0);
    writeFileSync(join(state, `pol.${DEV_TOKEN}`), '"root"\n');
    expect(run(INIT).status).toBe(0);
    const before = calls().length;
    const res = run(INIT);
    expect(res.status, res.stderr).toBe(0);
    const after = calls().slice(before);
    expect(after.some((c) => c.startsWith('token revoke'))).toBe(false);
    expect(after.some((c) => c.startsWith('token create'))).toBe(false);
  });

  it('upgrade: a token with extra identity policies is revoked too', () => {
    expect(run(INIT).status).toBe(0);
    writeFileSync(join(state, `idpol.${DEV_TOKEN}`), '"root"');
    const before = calls().length;
    expect(run(INIT).status).toBe(0);
    expect(calls().slice(before)).toContain(`token revoke ${DEV_TOKEN}`);
  });

  it('fails closed: an unreadable token lookup revokes and recreates the token', () => {
    expect(run(INIT).status).toBe(0);
    writeFileSync(join(state, 'garbage'), '');
    const before = calls().length;
    const res = run(INIT);
    expect(res.status, res.stderr).toBe(0);
    const after = calls().slice(before);
    expect(after).toContain(`token revoke ${DEV_TOKEN}`);
    expect(after.some((c) => c.startsWith('token create'))).toBe(true);
  });

  it('fails (non-zero) when revoking the old token fails, and does not create a new one', () => {
    expect(run(INIT).status).toBe(0);
    writeFileSync(join(state, `pol.${DEV_TOKEN}`), '"root"\n');
    writeFileSync(join(state, 'revoke-fails'), '');
    const before = calls().length;
    const res = run(INIT);
    expect(res.status).not.toBe(0);
    expect(
      calls()
        .slice(before)
        .some((c) => c.startsWith('token create')),
    ).toBe(false);
  });

  it('refuses to use the Vault initial root token as the services token, changing nothing', () => {
    const before = calls().length;
    const res = run(INIT, { VAULT_DEV_ROOT_TOKEN: ROOT });
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('initial root token');
    const after = calls().slice(before);
    expect(after.some((c) => c.startsWith('token revoke'))).toBe(false);
    expect(after.some((c) => c.startsWith('token create'))).toBe(false);
  });

  it('fails when the policy file is missing, before touching tokens', () => {
    const res = run(INIT, { VAULT_POLICY_FILE: join(work, 'nope.hcl') });
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('policy file');
    expect(calls().some((c) => c.startsWith('token create'))).toBe(false);
  });

  it('fails with a restore hint, and a down -v warning first, when Vault is initialised but the key volume is gone', () => {
    writeFileSync(join(state, 'initialized'), '');
    const res = run(INIT);
    expect(res.status).toBe(1);
    // `down -v` deletes every volume, Postgres included: the message must warn against it before it
    // mentions it, and name the restore route (#1020, wording finding 4).
    expect(res.stderr).toContain("do NOT run 'docker compose down -v'");
    expect(res.stderr).toContain('restore the vault-init-data volume from a backup');
    expect(res.stderr).toContain('throw-away development stack only');
    expect(res.stderr.indexOf('do NOT')).toBeLessThan(res.stderr.indexOf('throw-away'));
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

  describe('no root token at rest (#1020)', () => {
    const roots = (): string[] =>
      readFileSync(join(state, 'roots'), 'utf8').split('\n').filter(Boolean);
    const rootRevokes = (): number => rawCalls().filter((c) => c === SELF_REVOKE).length;

    it('first run: never writes the initial root token, and revokes it on exit', () => {
      expect(run(INIT).status).toBe(0);
      expect(existsSync(join(initDir, 'root-token'))).toBe(false);
      for (const f of ['unseal-key']) {
        expect(readFileSync(join(initDir, f), 'utf8')).not.toContain(ROOT);
      }
      expect(roots()).toEqual([]);
      expect(rootRevokes()).toBe(1);
    });

    it('later runs: make a root token from the unseal key, use it, and revoke it again', () => {
      expect(run(INIT).status).toBe(0);
      rmSync(join(state, 'unsealed')); // restart
      const before = rawCalls().length;
      const res = run(INIT);
      expect(res.status, res.stderr).toBe(0);
      const after = rawCalls().slice(before);
      expect(after.some((c) => c.startsWith('operator generate-root -init'))).toBe(true);
      expect(after.filter((c) => c === SELF_REVOKE)).toHaveLength(1);
      expect(after.indexOf(SELF_REVOKE)).toBe(after.length - 1);
      expect(roots()).toEqual([]);
      expect(existsSync(join(initDir, 'root-token'))).toBe(false);
      // the generated token did the work: the policy write needed it
      expect(after.some((c) => c.startsWith('policy write magnet-services '))).toBe(true);
    });

    it('the unseal key is read from the key file by `vault write sys/unseal`, never passed as an argument', () => {
      expect(run(INIT).status).toBe(0);
      rmSync(join(state, 'unsealed')); // restart: sealed again, so the second run reaches the unseal call
      const before = rawCalls().length;
      const res = run(INIT);
      expect(res.status, res.stderr).toBe(0);
      const after = rawCalls().slice(before);
      // `vault operator unseal` cannot read a piped key (see the next test), so init.sh must not use it
      expect(after.filter((c) => c.startsWith('operator unseal'))).toEqual([]);
      expect(after.filter((c) => c.startsWith('write sys/unseal'))).toEqual([
        `write sys/unseal key=@${join(initDir, 'unseal-key')}`,
      ]);
      expect(existsSync(join(state, 'unsealed'))).toBe(true);
      expect(rawCalls().some((c) => c.includes(KEY))).toBe(false);
    });

    it('the stand-in refuses a key on non-terminal stdin for `operator unseal`, like Vault 2.2.2', () => {
      // Guards the fixture: the real CLI exits 1 with "file descriptor 0 is not a terminal" here, and a
      // stand-in that accepted it let init.sh ship a line that fails on every fresh install.
      const vault = join(work, 'bin', 'vault');
      const piped = spawnSync(vault, ['operator', 'unseal'], {
        env,
        input: `${KEY}\n`,
        encoding: 'utf8',
      });
      expect(piped.status).toBe(1);
      expect(piped.stderr).toContain('not a terminal');
      expect(existsSync(join(state, 'unsealed'))).toBe(false);
      // the argument form and `write sys/unseal key=-` on stdin still work
      expect(
        spawnSync(vault, ['write', 'sys/unseal', 'key=-'], { env, input: `${KEY}\n` }).status,
      ).toBe(0);
      expect(existsSync(join(state, 'unsealed'))).toBe(true);
    });

    it('upgrade: uses a stored root-token file once, then revokes it and deletes the file', () => {
      expect(run(INIT).status).toBe(0);
      // an install from before #1020: the initial root token is valid and stored
      mkdirSync(initDir, { recursive: true });
      writeFileSync(join(state, 'roots'), `${ROOT}\n`);
      writeFileSync(join(initDir, 'root-token'), `${ROOT}\n`);
      const before = rawCalls().length;
      const res = run(INIT);
      expect(res.status, res.stderr).toBe(0);
      const after = rawCalls().slice(before);
      expect(after.some((c) => c.startsWith('operator generate-root'))).toBe(false);
      expect(after.filter((c) => c === SELF_REVOKE)).toHaveLength(1);
      expect(existsSync(join(initDir, 'root-token'))).toBe(false);
      expect(roots()).toEqual([]);
    });

    it('upgrade: a stored token that no longer works is deleted and replaced from the unseal key', () => {
      expect(run(INIT).status).toBe(0);
      writeFileSync(join(initDir, 'root-token'), 'hvs.long-revoked\n');
      const res = run(INIT);
      expect(res.status, res.stderr).toBe(0);
      expect(existsSync(join(initDir, 'root-token'))).toBe(false);
      expect(roots()).toEqual([]);
    });

    it('revokes the run root token even when the run fails half-way', () => {
      expect(run(INIT).status).toBe(0);
      const res = run(INIT, { VAULT_POLICY_FILE: join(work, 'nope.hcl') });
      expect(res.status).toBe(1);
      expect(roots()).toEqual([]);
      expect(rawCalls().filter((c) => c === SELF_REVOKE)).toHaveLength(2);
    });

    it('fails (non-zero) and says so when the root token cannot be revoked', () => {
      writeFileSync(join(state, 'self-revoke-fails'), '');
      const res = run(INIT);
      expect(res.status).not.toBe(0);
      expect(res.stderr).toContain('could not revoke the root token');
    });

    it('fails clearly when no root token can be generated, and changes nothing', () => {
      expect(run(INIT).status).toBe(0);
      writeFileSync(join(state, 'genroot-fails'), '');
      const before = rawCalls().length;
      const res = run(INIT);
      expect(res.status).toBe(1);
      expect(res.stderr).toContain('could not generate a root token');
      const after = rawCalls().slice(before);
      expect(after.some((c) => c.startsWith('token create') || c.startsWith('policy write'))).toBe(
        false,
      );
    });

    it('does not leave a half-done root generation behind: cancels before it starts one', () => {
      expect(run(INIT).status).toBe(0);
      expect(run(INIT).status).toBe(0);
      const log = rawCalls();
      const cancel = log.lastIndexOf('operator generate-root -cancel');
      const init = log.findIndex(
        (c, i) => i > cancel && c.startsWith('operator generate-root -init'),
      );
      expect(cancel).toBeGreaterThanOrEqual(0);
      expect(init).toBeGreaterThan(cancel);
    });
  });

  describe('per-service tokens (#819, ADR 0002)', () => {
    it('writes each service policy and creates its token with only that policy', () => {
      const res = run(INIT);
      expect(res.status, res.stderr).toBe(0);
      for (const [, id, policy, file] of SERVICE_TOKENS) {
        expect(readFileSync(join(state, `policy.${policy}`), 'utf8')).toBe(
          read(`./vault/policies/${file}.hcl`),
        );
        expect(readFileSync(join(state, `pol.${id}`), 'utf8').trim()).toBe(`"default","${policy}"`);
        const create = calls().find(
          (c) => c.startsWith('token create') && c.includes(`-id=${id} `),
        );
        expect(create).toContain(`-policy=${policy} `);
        expect(create).toContain('-orphan');
        expect(create).not.toContain('magnet-services');
      }
    });

    it('a second run changes no token', () => {
      expect(run(INIT).status).toBe(0);
      const before = calls().length;
      expect(run(INIT).status).toBe(0);
      const after = calls().slice(before);
      expect(after.some((c) => c.startsWith('token create') || c.startsWith('token revoke'))).toBe(
        false,
      );
    });

    it.each(SERVICE_TOKENS.map(([, id, policy]) => [id, policy]))(
      'revokes and recreates %s when it has another policy (e.g. the old shared one)',
      (id, policy) => {
        expect(run(INIT).status).toBe(0);
        writeFileSync(join(state, `pol.${id}`), '"default","magnet-services"\n');
        const before = calls().length;
        expect(run(INIT).status).toBe(0);
        const after = calls().slice(before);
        expect(after).toContain(`token revoke ${id}`);
        expect(after).not.toContain(`token revoke ${DEV_TOKEN}`);
        expect(readFileSync(join(state, `pol.${id}`), 'utf8').trim()).toBe(`"default","${policy}"`);
      },
    );

    it.each(SERVICE_TOKENS.map(([name]) => [name]))('requires %s', (name) => {
      const res = run(INIT, { [name]: '' });
      expect(res.status).not.toBe(0);
      expect(res.stderr).toContain(name);
      expect(calls()).toEqual([]);
    });

    it.each([
      ['VAULT_MODEL_GATEWAY_TOKEN', 'ob-token'],
      ['VAULT_EGRESS_PROXY_TOKEN', 'mg-token'],
      ['VAULT_OAUTH_BROKER_TOKEN', DEV_TOKEN],
    ])('refuses %s set to the id of another token, before touching Vault', (name, value) => {
      const res = run(INIT, { [name]: value });
      expect(res.status).toBe(1);
      expect(res.stderr).toContain('must all differ');
      expect(calls()).toEqual([]);
    });

    it.each(SERVICE_TOKENS.map(([name]) => [name]))(
      'refuses %s equal to the Vault initial root token, changing no token',
      (name) => {
        // Fresh Vault: the initial root token is ROOT; the run must refuse before changing any token.
        const before = calls().length;
        const res = run(INIT, { [name]: ROOT });
        expect(res.status).toBe(1);
        expect(res.stderr).toContain(`${name} equals the Vault initial root token`);
        const after = calls().slice(before);
        expect(after.some((c) => c.startsWith('token') && !c.startsWith('token lookup'))).toBe(
          false,
        );
        expect(readFileSync(join(state, 'roots'), 'utf8').trim()).toBe('');
      },
    );

    it('fails when a service policy file is missing, before writing any policy or token', () => {
      const dir = join(work, 'policies');
      mkdirSync(dir);
      for (const f of ['model-gateway', 'oauth-broker']) {
        writeFileSync(join(dir, `${f}.hcl`), read(`./vault/policies/${f}.hcl`));
      }
      const res = run(INIT, { VAULT_POLICY_DIR: dir });
      expect(res.status).toBe(1);
      expect(res.stderr).toContain('egress-proxy.hcl is missing');
      expect(calls().some((c) => c.startsWith('policy write'))).toBe(false);
      expect(calls().some((c) => c.startsWith('token create'))).toBe(false);
    });
  });

  describe('retiring the shared token with VAULT_REVOKE_SHARED_TOKEN (#819)', () => {
    const tokens = (): string[] =>
      readFileSync(join(state, 'tokens'), 'utf8').trim().split('\n').filter(Boolean);
    const marker = (): string => join(initDir, 'shared-token-revoked');
    const serviceIds = SERVICE_TOKENS.map(([, id]) => id);

    it.each(['', '0'])('keeps the shared token when it is %j (upgrade default)', (value) => {
      const res = run(INIT, { VAULT_REVOKE_SHARED_TOKEN: value });
      expect(res.status, res.stderr).toBe(0);
      expect(tokens()).toEqual(ALL_TOKENS);
      expect(existsSync(marker())).toBe(false);
    });

    it('on an existing install, revokes it only after the per-service tokens exist', () => {
      expect(run(INIT).status).toBe(0);
      const before = calls().length;
      const res = run(INIT, { VAULT_REVOKE_SHARED_TOKEN: '1' });
      expect(res.status, res.stderr).toBe(0);
      const after = calls().slice(before);
      const revoke = after.indexOf(`token revoke ${DEV_TOKEN}`);
      expect(revoke).toBeGreaterThanOrEqual(0);
      for (const id of serviceIds) {
        const lookup = after.findIndex((c) => c === `token lookup ${id}`);
        expect(lookup, id).toBeGreaterThanOrEqual(0);
        expect(lookup, id).toBeLessThan(revoke);
      }
      expect(tokens()).toEqual(serviceIds);
      expect(existsSync(marker())).toBe(true);
      expect(res.stdout).toContain('revoking the deprecated shared magnet-services token');
    });

    it('on a fresh install, never creates the shared token', () => {
      const res = run(INIT, { VAULT_REVOKE_SHARED_TOKEN: '1' });
      expect(res.status, res.stderr).toBe(0);
      expect(calls().some((c) => c.includes(`-id=${DEV_TOKEN}`))).toBe(false);
      expect(tokens()).toEqual(serviceIds);
      expect(existsSync(marker())).toBe(true);
    });

    it('stays retired when the variable is unset later, and a re-run changes nothing', () => {
      expect(run(INIT).status).toBe(0);
      expect(run(INIT, { VAULT_REVOKE_SHARED_TOKEN: '1' }).status).toBe(0);
      const before = calls().length;
      const res = run(INIT);
      expect(res.status, res.stderr).toBe(0);
      const after = calls().slice(before);
      expect(after.some((c) => c.startsWith('token create') || c.startsWith('token revoke'))).toBe(
        false,
      );
      expect(tokens()).toEqual(serviceIds);
    });

    it('fails and leaves the shared token unretired when its revoke fails', () => {
      expect(run(INIT).status).toBe(0);
      writeFileSync(join(state, 'revoke-fails'), '');
      const res = run(INIT, { VAULT_REVOKE_SHARED_TOKEN: '1' });
      expect(res.status).not.toBe(0);
      expect(existsSync(marker())).toBe(false);
      expect(tokens()).toContain(DEV_TOKEN);
    });

    it('does not revoke the shared token when a per-service token cannot be made', () => {
      expect(run(INIT).status).toBe(0);
      // mg-token has extra policies and its revoke fails: vault-init stops before the shared token.
      writeFileSync(join(state, 'pol.mg-token'), '"default","admin"\n');
      writeFileSync(join(state, 'revoke-fails'), '');
      const res = run(INIT, { VAULT_REVOKE_SHARED_TOKEN: '1' });
      expect(res.status).not.toBe(0);
      expect(calls()).not.toContain(`token revoke ${DEV_TOKEN}`);
      expect(existsSync(marker())).toBe(false);
    });

    it.each(['yes', 'true', '2', ' 1'])(
      'refuses VAULT_REVOKE_SHARED_TOKEN=%j before touching Vault',
      (value) => {
        const res = run(INIT, { VAULT_REVOKE_SHARED_TOKEN: value });
        expect(res.status).toBe(1);
        expect(res.stderr).toContain('VAULT_REVOKE_SHARED_TOKEN');
        expect(res.stderr).toContain('nothing was changed');
        expect(calls()).toEqual([]);
      },
    );
  });

  // Compose accessor ledger (#819, security review comment 7223970459, item 3): a token replaced in .env is revoked
  // by the accessor that an earlier run recorded, after the same safety checks as helm-issue-tokens.sh.
  describe('revoking a replaced per-service token by accessor (#819)', () => {
    const ledger = (svc: string): string[] =>
      existsSync(join(initDir, 'token-accessors', svc))
        ? readFileSync(join(initDir, 'token-accessors', svc), 'utf8')
            .split('\n')
            .filter(Boolean)
        : [];
    const tokens = (): string[] =>
      readFileSync(join(state, 'tokens'), 'utf8').trim().split('\n').filter(Boolean);
    const revokedAccessors = (): string[] =>
      existsSync(join(state, 'revoked-accessors'))
        ? readFileSync(join(state, 'revoked-accessors'), 'utf8').split('\n').filter(Boolean)
        : [];
    const ROTATED = { VAULT_MODEL_GATEWAY_TOKEN: 'mg-token-2' };

    it('records the accessor of every live token, never a token value, with mode 600', () => {
      const res = run(INIT);
      expect(res.status, res.stderr).toBe(0);
      expect(ledger('model-gateway')).toEqual(['acc-mg-token']);
      expect(ledger('oauth-broker')).toEqual(['acc-ob-token']);
      expect(ledger('egress-proxy')).toEqual(['acc-ep-token']);
      expect(ledger('services')).toEqual([`acc-${DEV_TOKEN}`]);
      const file = join(initDir, 'token-accessors', 'model-gateway');
      expect(statSync(file).mode & 0o777).toBe(0o600);
      expect(statSync(join(initDir, 'token-accessors')).mode & 0o777).toBe(0o700);
      for (const svc of ['model-gateway', 'oauth-broker', 'egress-proxy', 'services']) {
        for (const line of ledger(svc)) expect(ALL_TOKENS).not.toContain(line);
      }
      expect(revokedAccessors()).toEqual([]);
    });

    it('a re-run with the same tokens revokes nothing and keeps one line per service', () => {
      expect(run(INIT).status).toBe(0);
      const before = calls().length;
      const res = run(INIT);
      expect(res.status, res.stderr).toBe(0);
      expect(
        calls()
          .slice(before)
          .some((c) => c.includes('revoke-accessor')),
      ).toBe(false);
      expect(ledger('model-gateway')).toEqual(['acc-mg-token']);
    });

    it('revokes the replaced token by accessor and keeps only the new one in the ledger', () => {
      expect(run(INIT).status).toBe(0);
      const res = run(INIT, ROTATED);
      expect(res.status, res.stderr).toBe(0);
      expect(revokedAccessors()).toEqual(['revoke-accessor acc-mg-token']);
      expect(tokens()).toEqual(expect.arrayContaining(['mg-token-2', 'ob-token', 'ep-token']));
      expect(tokens()).not.toContain('mg-token');
      expect(ledger('model-gateway')).toEqual(['acc-mg-token-2']);
      expect(res.stdout).toContain(
        'revoked the previous model-gateway token (accessor acc-mg-token)',
      );
      expect(res.stdout + res.stderr).not.toMatch(/(?<![-\w])mg-token/);
    });

    it('revokes several rotations in turn, one accessor each', () => {
      expect(run(INIT).status).toBe(0);
      expect(run(INIT, ROTATED).status).toBe(0);
      expect(run(INIT, { VAULT_MODEL_GATEWAY_TOKEN: 'mg-token-3' }).status).toBe(0);
      expect(revokedAccessors()).toEqual([
        'revoke-accessor acc-mg-token',
        'revoke-accessor acc-mg-token-2',
      ]);
      expect(ledger('model-gateway')).toEqual(['acc-mg-token-3']);
    });

    it('does not revoke an old token that is not an orphan, and reports it', () => {
      expect(run(INIT).status).toBe(0);
      writeFileSync(join(state, 'orphan.mg-token'), 'false\n');
      const res = run(INIT, ROTATED);
      expect(res.status, res.stderr).toBe(0);
      expect(revokedAccessors()).toEqual([]);
      expect(tokens()).toContain('mg-token');
      expect(res.stderr).toContain('NOT revoked');
      expect(res.stderr).toContain('not an orphan');
      expect(res.stderr).toContain('acc-mg-token');
      expect(ledger('model-gateway')).toEqual(['acc-mg-token-2']);
    });

    it.each([
      [
        'extra policy',
        () =>
          writeFileSync(join(state, 'pol.mg-token'), '"default","magnet-model-gateway","admin"\n'),
      ],
      [
        'another service policy',
        () => writeFileSync(join(state, 'pol.mg-token'), '"default","magnet-oauth-broker"\n'),
      ],
      [
        'another display name',
        () => writeFileSync(join(state, 'dn.mg-token'), 'token-something-else\n'),
      ],
    ])('does not revoke an old token with %s', (_name, change) => {
      expect(run(INIT).status).toBe(0);
      change();
      const res = run(INIT, ROTATED);
      expect(res.status, res.stderr).toBe(0);
      expect(revokedAccessors()).toEqual([]);
      expect(tokens()).toContain('mg-token');
      expect(res.stderr).toContain('NOT revoked');
    });

    it('treats an accessor that Vault calls invalid as gone, and drops it', () => {
      expect(run(INIT).status).toBe(0);
      // The old token was revoked by hand in the meantime.
      writeFileSync(join(state, 'tokens'), ['ob-token', 'ep-token', DEV_TOKEN].join('\n') + '\n');
      const res = run(INIT, ROTATED);
      expect(res.status, res.stderr).toBe(0);
      expect(res.stdout).toContain('already gone');
      expect(revokedAccessors()).toEqual([]);
      expect(ledger('model-gateway')).toEqual(['acc-mg-token-2']);
    });

    it('keeps the accessor and warns, without failing, when the lookup is refused or fails', () => {
      expect(run(INIT).status).toBe(0);
      for (const text of ['permission denied', 'connection refused']) {
        const res = run(INIT, { ...ROTATED, FAKE_VAULT_ACCESSOR_FAIL: text });
        expect(res.status, res.stderr).toBe(0);
        expect(res.stderr).toContain('could not look up the previous model-gateway token');
        expect(ledger('model-gateway')).toEqual(['acc-mg-token-2', 'acc-mg-token']);
        expect(revokedAccessors()).toEqual([]);
      }
      // Once Vault answers again, the next run revokes it.
      const res = run(INIT, ROTATED);
      expect(res.status, res.stderr).toBe(0);
      expect(revokedAccessors()).toEqual(['revoke-accessor acc-mg-token']);
      expect(ledger('model-gateway')).toEqual(['acc-mg-token-2']);
    });

    it('"invalid accessor" together with "permission denied" is not treated as gone', () => {
      expect(run(INIT).status).toBe(0);
      const res = run(INIT, {
        ...ROTATED,
        FAKE_VAULT_ACCESSOR_FAIL: 'permission denied: invalid accessor',
      });
      expect(res.status, res.stderr).toBe(0);
      expect(res.stdout).not.toContain('already gone');
      expect(ledger('model-gateway')).toContain('acc-mg-token');
    });

    it('keeps the accessor and warns, without failing, when the revoke itself fails', () => {
      expect(run(INIT).status).toBe(0);
      writeFileSync(join(state, 'revoke-fails'), '');
      const res = run(INIT, ROTATED);
      expect(res.status, res.stderr).toBe(0);
      expect(res.stderr).toContain('could not revoke the previous model-gateway token');
      expect(ledger('model-gateway')).toEqual(['acc-mg-token-2', 'acc-mg-token']);
    });

    it('never revokes the current token of another service named in a ledger', () => {
      expect(run(INIT).status).toBe(0);
      // A forged or stale ledger line that names the oauth-broker token in the model-gateway ledger.
      writeFileSync(
        join(initDir, 'token-accessors', 'model-gateway'),
        'acc-mg-token\nacc-ob-token\n',
      );
      const res = run(INIT);
      expect(res.status, res.stderr).toBe(0);
      expect(revokedAccessors()).toEqual([]);
      expect(tokens()).toEqual(expect.arrayContaining(ALL_TOKENS));
    });

    it('ignores a malformed ledger line instead of passing it to Vault', () => {
      expect(run(INIT).status).toBe(0);
      writeFileSync(
        join(initDir, 'token-accessors', 'model-gateway'),
        'acc-mg-token\nbad line; rm -rf /\n$(touch x)\n',
      );
      const res = run(INIT);
      expect(res.status, res.stderr).toBe(0);
      expect(res.stderr).toContain('malformed');
      expect(calls().some((c) => c.includes('rm -rf') || c.includes('touch'))).toBe(false);
      expect(ledger('model-gateway')).toEqual(['acc-mg-token']);
    });

    it('skips the whole step, and changes nothing, when a current accessor cannot be read', () => {
      expect(run(INIT).status).toBe(0);
      const before = readFileSync(join(initDir, 'token-accessors', 'model-gateway'), 'utf8');
      writeFileSync(join(state, 'garbage'), '');
      const res = run(INIT, ROTATED);
      expect(res.status, res.stderr).toBe(0);
      expect(res.stderr).toContain('could not read the accessor');
      expect(revokedAccessors()).toEqual([]);
      expect(readFileSync(join(initDir, 'token-accessors', 'model-gateway'), 'utf8')).toBe(before);
    });

    it('does not record or reconcile the shared token once it is retired', () => {
      const res = run(INIT, { VAULT_REVOKE_SHARED_TOKEN: '1' });
      expect(res.status, res.stderr).toBe(0);
      expect(ledger('services')).toEqual([]);
      expect(ledger('model-gateway')).toEqual(['acc-mg-token']);
    });

    it('still revokes, by its recorded accessor, a shared token that was rotated before it was retired', () => {
      expect(run(INIT).status).toBe(0);
      expect(ledger('services')).toEqual([`acc-${DEV_TOKEN}`]);
      const res = run(INIT, {
        VAULT_DEV_ROOT_TOKEN: 'another-token',
        VAULT_REVOKE_SHARED_TOKEN: '1',
      });
      expect(res.status, res.stderr).toBe(0);
      expect(revokedAccessors()).toEqual([`revoke-accessor acc-${DEV_TOKEN}`]);
      expect(tokens()).not.toContain(DEV_TOKEN);
      expect(ledger('services')).toEqual([]);
      // the per-service tokens are untouched
      expect(ledger('model-gateway')).toEqual(['acc-mg-token']);
      expect(tokens()).toEqual(expect.arrayContaining(['mg-token', 'ob-token', 'ep-token']));
    });

    it('writes no blank line into a ledger when there is no current accessor', () => {
      expect(run(INIT).status).toBe(0);
      expect(run(INIT, { VAULT_REVOKE_SHARED_TOKEN: '1' }).status).toBe(0);
      const file = join(initDir, 'token-accessors', 'services');
      expect(readFileSync(file, 'utf8')).toBe('');
    });

    it('replaces the shared token the same way when its id changes', () => {
      expect(run(INIT).status).toBe(0);
      const res = run(INIT, { VAULT_DEV_ROOT_TOKEN: 'another-token' });
      expect(res.status, res.stderr).toBe(0);
      expect(revokedAccessors()).toEqual([`revoke-accessor acc-${DEV_TOKEN}`]);
      expect(ledger('services')).toEqual(['acc-another-token']);
    });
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

  it('talks to the TLS listener 8210 with the dev CA, not plain 8200 (#819)', () => {
    writeFileSync(join(state, 'initialized'), '');
    mkdirSync(initDir);
    writeFileSync(join(initDir, 'unseal-key'), `${KEY}\n`);
    const log = join(work, 'env.log');
    const res = entry({ FAKE_VAULT_ENV_LOG: log, VAULT_ADDR: '', VAULT_CACERT: '' });
    expect(res.status, res.stderr).toBe(0);
    // An empty value falls back to the default, like an unset one.
    const lines = readFileSync(log, 'utf8').trim().split('\n');
    expect(lines.some((l) => l.startsWith('write '))).toBe(true);
    for (const l of lines) {
      expect(l.split(' ').slice(1)).toEqual(['https://127.0.0.1:8210', '/vault/tls/ca.crt']);
    }
    expect(read('./vault/entrypoint.sh')).not.toContain('8200');
  });

  it('reads the unseal key from the key file, never as an argument (#1020)', () => {
    writeFileSync(join(state, 'initialized'), '');
    mkdirSync(initDir);
    writeFileSync(join(initDir, 'unseal-key'), `${KEY}\n`);
    const res = entry();
    expect(res.status, res.stderr).toBe(0);
    expect(existsSync(join(state, 'unsealed'))).toBe(true);
    expect(calls().filter((c) => c.startsWith('operator unseal'))).toEqual([]);
    const writes = calls().filter((c) => c.startsWith('write sys/unseal'));
    expect(writes.length).toBeGreaterThan(0);
    for (const w of writes) expect(w).toBe(`write sys/unseal key=@${join(initDir, 'unseal-key')}`);
    expect(calls().some((c) => c.includes(KEY))).toBe(false);
  });

  it('leaves Vault sealed on first boot, before vault-init has stored a key', () => {
    const res = entry();
    expect(res.status, res.stderr).toBe(0);
    expect(existsSync(join(state, 'unsealed'))).toBe(false);
    expect(calls().some((c) => c.startsWith('operator unseal'))).toBe(false);
  });
});

describe('infra/vault/volume-init.sh and the non-root Vault (#819)', () => {
  it('chowns the storage volume to the vault user recursively and makes it 0700', () => {
    const data = join(work, 'data');
    mkdirSync(data);
    const res = run(VOLUME_INIT, { VAULT_DATA_DIR: data });
    expect(res.status, res.stderr).toBe(0);
    expect(calls()).toEqual(['chown -R vault:vault ' + data]);
    expect(statSync(data).mode & 0o777).toBe(0o700);
  });

  it('is idempotent: a second run does the same and succeeds', () => {
    const data = join(work, 'data');
    mkdirSync(data);
    expect(run(VOLUME_INIT, { VAULT_DATA_DIR: data }).status).toBe(0);
    expect(run(VOLUME_INIT, { VAULT_DATA_DIR: data }).status).toBe(0);
    expect(calls()).toHaveLength(2);
  });

  it('hands the TLS cert dir to the vault user: key 0400, cert and CA 0444, dir 0700', () => {
    const data = join(work, 'data');
    const tls = join(work, 'tls');
    mkdirSync(data);
    mkdirSync(tls);
    for (const f of ['tls.key', 'tls.crt', 'ca.crt']) writeFileSync(join(tls, f), 'pem');
    chmodSync(join(tls, 'tls.key'), 0o644);
    const res = run(VOLUME_INIT, { VAULT_DATA_DIR: data, VAULT_TLS_DIR: tls });
    expect(res.status, res.stderr).toBe(0);
    expect(calls()).toEqual(['chown -R vault:vault ' + data, 'chown -R vault:vault ' + tls]);
    expect(statSync(tls).mode & 0o777).toBe(0o700);
    expect(statSync(join(tls, 'tls.key')).mode & 0o777).toBe(0o400);
    expect(statSync(join(tls, 'tls.crt')).mode & 0o777).toBe(0o444);
    expect(statSync(join(tls, 'ca.crt')).mode & 0o777).toBe(0o444);
  });

  it('fails when the TLS dir is mounted but tls-init left it incomplete', () => {
    const data = join(work, 'data');
    const tls = join(work, 'tls');
    mkdirSync(data);
    mkdirSync(tls);
    writeFileSync(join(tls, 'tls.crt'), 'pem');
    const res = run(VOLUME_INIT, { VAULT_DATA_DIR: data, VAULT_TLS_DIR: tls });
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('tls.key is missing');
    expect(calls()).toEqual(['chown -R vault:vault ' + data]);
  });

  it('skips the TLS step when no TLS dir is mounted', () => {
    const data = join(work, 'data');
    mkdirSync(data);
    const res = run(VOLUME_INIT, { VAULT_DATA_DIR: data, VAULT_TLS_DIR: join(work, 'no-tls') });
    expect(res.status, res.stderr).toBe(0);
    expect(calls()).toEqual(['chown -R vault:vault ' + data]);
  });

  it('fails when the data directory is missing, without touching anything', () => {
    const res = run(VOLUME_INIT, { VAULT_DATA_DIR: join(work, 'missing') });
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('not a directory');
    expect(calls()).toEqual([]);
  });

  it('vault-init hands only the unseal key to the vault user (0400), never the root token, on every run', () => {
    const owner = { VAULT_UNSEAL_FILE_OWNER: 'vault:vault' };
    expect(run(INIT, owner).status).toBe(0);
    const keyFile = join(initDir, 'unseal-key');
    expect(calls()).toContain('chown vault:vault ' + keyFile);
    expect(calls().filter((c) => c.startsWith('chown'))).toHaveLength(1);
    expect(statSync(keyFile).mode & 0o777).toBe(0o400);
    expect(statSync(initDir).mode & 0o777).toBe(0o711);
    expect(existsSync(join(initDir, 'root-token'))).toBe(false);
    // An existing install (key file written by an older root-only run) is fixed on the next up.
    chmodSync(keyFile, 0o600);
    expect(run(INIT, owner).status).toBe(0);
    expect(statSync(keyFile).mode & 0o777).toBe(0o400);
    expect(calls().filter((c) => c.startsWith('chown'))).toHaveLength(2);
  });

  it('vault-init does not chown anything when no owner is configured', () => {
    expect(run(INIT).status).toBe(0);
    expect(calls().some((c) => c.startsWith('chown'))).toBe(false);
  });

  it('the entrypoint does not try to unseal with a key file it cannot read', () => {
    expect(read('./vault/entrypoint.sh')).toContain('[ -r "$key_file" ]');
  });
});

describe('vault scripts and config', () => {
  it('are valid POSIX sh', () => {
    for (const script of [INIT, ENTRYPOINT, VOLUME_INIT]) {
      const res = spawnSync('sh', ['-n', script], { encoding: 'utf8' });
      expect(res.status, `${script}: ${res.stderr}`).toBe(0);
    }
  });

  it('magnet-services.hcl grants only secret/{data,metadata}/users/* and no sys/, auth/ or sudo', () => {
    const hcl = read('./vault/magnet-services.hcl');
    const code = hcl
      .split('\n')
      .filter((l) => !l.trim().startsWith('#'))
      .join('\n');
    const paths = [...code.matchAll(/path\s+"([^"]+)"/g)].map((m) => m[1]);
    expect(paths.sort()).toEqual(['secret/data/users/*', 'secret/metadata/users/*']);
    expect(code).not.toMatch(/sys\/|auth\/|sudo|root/);
    for (const m of code.matchAll(/capabilities\s*=\s*\[([^\]]*)\]/g)) {
      for (const cap of (m[1] ?? '').split(',').map((c) => c.trim().replace(/"/g, ''))) {
        expect(['create', 'read', 'update', 'delete', 'list']).toContain(cap);
      }
    }
  });

  // Path -> capabilities of a policy file, comments dropped.
  const grants = (rel: string): Record<string, string[]> => {
    const code = read(rel)
      .split('\n')
      .filter((l) => !l.trim().startsWith('#'))
      .join('\n');
    const out: Record<string, string[]> = {};
    for (const m of code.matchAll(
      /path\s+"([^"]+)"\s*\{\s*capabilities\s*=\s*\[([^\]]*)\]\s*\}/g,
    )) {
      out[m[1] ?? ''] = (m[2] ?? '').split(',').map((c) => c.trim().replace(/"/g, ''));
    }
    expect(code.match(/path\s+"/g)?.length, rel).toBe(Object.keys(out).length);
    return out;
  };

  it("per-service policies: no sys/, auth/, sudo or root, only users' secrets, known capabilities", () => {
    for (const [, , , file] of SERVICE_TOKENS) {
      const rel = `./vault/policies/${file}.hcl`;
      const g = grants(rel);
      expect(Object.keys(g).length, rel).toBeGreaterThan(0);
      for (const [p, caps] of Object.entries(g)) {
        expect(p, rel).toMatch(/^secret\/(data|metadata)\/users\//);
        expect(p, rel).not.toMatch(/(^|\/)(sys|auth)\//);
        for (const cap of caps)
          expect(['create', 'read', 'update', 'delete', 'list'], rel).toContain(cap);
      }
      const code = read(rel)
        .split('\n')
        .filter((l) => !l.trim().startsWith('#'))
        .join('\n');
      expect(code, rel).not.toMatch(/sudo|root/);
    }
  });

  it('egress-proxy policy is read only on data creds/* and hosts/*', () => {
    expect(grants('./vault/policies/egress-proxy.hcl')).toEqual({
      'secret/data/users/+/creds/*': ['read'],
      'secret/data/users/+/hosts/*': ['read'],
    });
  });

  it('oauth-broker policy cannot read any credential and lists only users/ and oauth/', () => {
    const g = grants('./vault/policies/oauth-broker.hcl');
    expect(g['secret/data/users/+/creds/conn.*']).toEqual(['create', 'update']);
    for (const [p, caps] of Object.entries(g)) {
      if (p.includes('/creds/')) expect(caps, p).not.toContain('read');
      if (caps.includes('list')) {
        expect(['secret/metadata/users/', 'secret/metadata/users/+/oauth/'], p).toContain(p);
      }
      expect(p).not.toMatch(/\/(llm|llm-pending|hosts)\//);
    }
  });

  it('model-gateway policy never lists and can delete host indexes (writeIndex)', () => {
    const g = grants('./vault/policies/model-gateway.hcl');
    for (const caps of Object.values(g)) expect(caps).not.toContain('list');
    expect(g['secret/metadata/users/+/hosts/*']).toEqual(['delete']);
    for (const seg of ['llm/*', 'llm-pending/*', 'hosts/*', 'creds/user.*', 'creds/web-search']) {
      expect(g[`secret/metadata/users/+/${seg}`], seg).toContain('delete');
      expect(g[`secret/data/users/+/${seg}`], seg).toEqual(['create', 'read', 'update']);
    }
    expect(Object.keys(g).some((p) => p.includes('/oauth/'))).toBe(false);
  });

  // #819 F1: conn.* belongs to oauth-broker; model-gateway must not read, overwrite or delete it.
  it('model-gateway policy grants creds/ only for user.* and web-search, never conn.*', () => {
    const g = grants('./vault/policies/model-gateway.hcl');
    expect(
      Object.keys(g)
        .filter((p) => p.includes('/creds/'))
        .sort(),
    ).toEqual([
      'secret/data/users/+/creds/user.*',
      'secret/data/users/+/creds/web-search',
      'secret/metadata/users/+/creds/user.*',
      'secret/metadata/users/+/creds/web-search',
    ]);
    // Vault policy globs: + is one segment; a trailing * is a prefix match.
    const matches = (pattern: string, path: string): boolean => {
      const glob = pattern.endsWith('*');
      const pat = (glob ? pattern.slice(0, -1) : pattern).split('/');
      const segs = path.split('/');
      if (segs.length !== pat.length) return false;
      return pat.every((s, i) => {
        const v = segs[i] ?? '';
        if (s === '+') return true;
        return glob && i === pat.length - 1 ? v.startsWith(s) : v === s;
      });
    };
    for (const kind of ['data', 'metadata']) {
      for (const p of Object.keys(g)) {
        expect(matches(p, `secret/${kind}/users/u1/creds/conn.01abc`), p).toBe(false);
        expect(matches(p, `secret/${kind}/users/u1/creds/web-search2`), p).toBe(false);
      }
    }
    expect(matches('secret/data/users/+/creds/user.*', 'secret/data/users/u1/creds/user.gh')).toBe(
      true,
    );
  });

  it('no script or compose file hands out a root-policy token', () => {
    for (const rel of [
      './vault/init.sh',
      '../docker-compose.yml',
      '../deploy/compose/services.generated.yml',
    ]) {
      expect(read(rel), rel).not.toMatch(/-policy[= ]['"]?root\b/);
    }
  });

  it('config.hcl uses persistent file storage and has one TLS-only listener on 8210, no plain 8200 (#819)', () => {
    const conf = read('./vault/config.hcl');
    expect(conf).toMatch(/storage "file" \{\s*path = "\/vault\/file"/);
    expect(conf.match(/^listener "tcp"/gm)).toHaveLength(1);
    expect(conf).toContain('0.0.0.0:8210');
    expect(conf).not.toMatch(/tls_disable/);
    expect(conf).toContain('api_addr = "https://vault:8210"');
    expect(conf).not.toMatch(/^[^#\n]*8200/m);
  });

  // Vault 2.x answers 403 on sys/generate-root without a token unless the config allows it (checked on
  // Vault 2.2.2: without the line, init.sh fails on a restart at `operator generate-root`; a listener-level
  // copy is ignored with "unknown or unsupported field"). Only generate-root: rekey must keep needing a token.
  it('config.hcl lets generate-root, and only generate-root, run without a token (#1038)', () => {
    const conf = read('./vault/config.hcl');
    const lines = conf.split('\n').filter((l) => !l.trim().startsWith('#'));
    const line = lines.findIndex((l) => /^enable_unauthenticated_access\s*=/.test(l));
    expect(line, 'top-level enable_unauthenticated_access').toBeGreaterThanOrEqual(0);
    expect(lines[line]).toMatch(/^enable_unauthenticated_access\s*=\s*\["generate-root"\]\s*$/);
    // Top level: before the first block, and not repeated inside a listener.
    const firstBlock = lines.findIndex((l) => /^\w+\s+"?\w*"?\s*\{/.test(l));
    expect(line).toBeLessThan(firstBlock);
    expect(lines.filter((l) => l.includes('enable_unauthenticated_access'))).toHaveLength(1);
    expect(lines.join('\n')).not.toMatch(/rekey/);
  });

  it('config.hcl serves TLS on 8210 with the tls-init cert, TLS 1.2 or newer (#819)', () => {
    const conf = read('./vault/config.hcl');
    const tls = /listener "tcp" \{([^}]*0\.0\.0\.0:8210[^}]*)\}/.exec(conf)?.[1] ?? '';
    expect(tls).toContain('tls_cert_file   = "/vault/tls/tls.crt"');
    expect(tls).toContain('tls_key_file    = "/vault/tls/tls.key"');
    expect(tls).toContain('tls_min_version = "tls12"');
    expect(tls).not.toContain('tls_disable');
  });
});
