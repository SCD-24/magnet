import { chmodSync, cpSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

// Shared by scripts/install-pull.test.mjs and scripts/install-create-user.test.mjs. It runs the REAL
// deploy/install.sh against a scratch copy of the repository with a fake `docker`, `ss` and `uname` first on
// PATH. The fake docker answers the preflight, records every call in $FAKE_DOCKER_LOG and, for
// `compose exec ... keycloak sh -c SCRIPT`, runs SCRIPT here with a fake kcadm ($KCADM) so the in-container
// script of --create-user really executes. Nothing here proves Docker, Compose, Keycloak or ghcr behaviour.
const root = join(dirname(fileURLToPath(import.meta.url)), '..');
export const DOMAIN = 'magnet.example.com';
/** Admin credentials the fake Keycloak container "has"; tests assert they never reach output or argv. */
export const ADMIN_USER = 'fake-admin';
export const ADMIN_PASSWORD = 'AdminSecretShouldNeverAppear0123';

const FAKE_DOCKER = `#!/bin/sh
{ printf 'CALL'; for a in "$@"; do printf ' [%s]' "$a"; done; printf '\\n'; } >>"$FAKE_DOCKER_LOG"
case "$1" in
  info) exit 0 ;;
  volume)
    # A state file, so a \`volume rm\` really removes: \`volume ls -q\` lists it, \`volume rm [--] NAME...\` deletes lines
    # and fails like Docker when a name is not there.
    case "$2" in
      ls) [ ! -f "$FAKE_DOCKER_VOLUME_FILE" ] || cat "$FAKE_DOCKER_VOLUME_FILE"; exit 0 ;;
      rm)
        shift 2; [ "$1" != -- ] || shift; rc=0
        for n in "$@"; do
          if grep -Fxq -- "$n" "$FAKE_DOCKER_VOLUME_FILE" 2>/dev/null; then
            grep -Fxv -- "$n" "$FAKE_DOCKER_VOLUME_FILE" >"$FAKE_DOCKER_VOLUME_FILE.new"; mv "$FAKE_DOCKER_VOLUME_FILE.new" "$FAKE_DOCKER_VOLUME_FILE"
            echo "$n"
          else echo "Error response from daemon: get $n: no such volume" >&2; rc=1; fi
        done
        exit $rc ;;
    esac
    exit 0 ;;
  pull)
    case "$FAKE_DOCKER_PULL_FAIL" in
      "") exit 0 ;;
      all) echo "Error response from daemon: denied" >&2; exit 1 ;;
      *) case "$*" in *"$FAKE_DOCKER_PULL_FAIL"*) echo "Error response from daemon: denied" >&2; exit 1 ;; esac; exit 0 ;;
    esac ;;
  compose)
    shift
    while [ "$#" -gt 0 ]; do
      case "$1" in
        version) exit 0 ;;
        --env-file | -f) shift 2 ;;
        build | up | ps | exec) break ;;
        *) shift ;;
      esac
    done
    sub="$1"; shift
    case "$sub" in
      build | up) exit 0 ;;
      ps) [ "$FAKE_KEYCLOAK_DOWN" = 1 ] || echo keycloak; exit 0 ;;
      exec)
        while [ "$#" -gt 0 ] && [ "$1" != keycloak ]; do shift; done
        shift
        [ "$1" = sh ] && [ "$2" = -c ] || { echo "fake docker: unexpected exec" >&2; exit 99; }
        script="$3"
        KC_BOOTSTRAP_ADMIN_USERNAME="$FAKE_ADMIN_USER" KC_BOOTSTRAP_ADMIN_PASSWORD="$FAKE_ADMIN_PASSWORD" \\
          exec sh -c "$script" "$4" "$5" ;;
    esac ;;
esac
exit 0
`;

const FAKE_KCADM = `#!/bin/sh
{ printf 'KCADM'; for a in "$@"; do printf ' [%s]' "$a"; done; printf ' KC_CLI_PASSWORD_SET=%s\\n' "\${KC_CLI_PASSWORD:+yes}"; } >>"$FAKE_KCADM_LOG"
[ "$KC_CLI_PASSWORD" = "$FAKE_ADMIN_PASSWORD" ] || [ "$1" != config ] || { echo "fake kcadm: wrong admin password" >&2; exit 1; }
case "$1 $2" in
  "config credentials")
    case "$FAKE_KC_LOGIN" in
      refused) echo "Failed to send request - Connection refused" >&2; exit 1 ;;
      invalid) echo "Invalid user credentials" >&2; exit 1 ;;
    esac
    exit 0 ;;
  "create users")
    cat >"$FAKE_KCADM_STDIN.user"
    [ "$FAKE_KC_EXISTS" != 1 ] || { echo "User exists with same username" >&2; exit 1; }
    echo "0a1b2c3d-0000-4000-8000-000000000001"
    exit 0 ;;
  "update users/0a1b2c3d-0000-4000-8000-000000000001/reset-password")
    cat >"$FAKE_KCADM_STDIN"
    [ "$FAKE_KC_RESET_FAIL" != 1 ] || { echo "Password policy not met" >&2; exit 1; }
    exit 0 ;;
  "delete users/0a1b2c3d-0000-4000-8000-000000000001") exit 0 ;;
esac
echo "fake kcadm: unexpected call: $*" >&2
exit 98
`;

/** A scratch copy of the files install.sh reads, plus the fakes. Returns { dir, run, calls, ... }. */
export function makeHarness(tmpDirs) {
  const dir = mkdtempSync(join(tmpdir(), 'magnet-install-h-'));
  tmpDirs.push(dir);
  mkdirSync(join(dir, 'deploy/compose'), { recursive: true });
  mkdirSync(join(dir, 'infra/keycloak'), { recursive: true });
  mkdirSync(join(dir, 'bin'));
  for (const f of [
    'deploy/install.sh',
    'deploy/env-gen.sh',
    'deploy/compose/services.generated.yml',
    'infra/keycloak/magnet-realm.json',
  ])
    cpSync(join(root, f), join(dir, f));
  const exe = (name, text) => {
    writeFileSync(join(dir, 'bin', name), text);
    chmodSync(join(dir, 'bin', name), 0o755);
  };
  exe('docker', FAKE_DOCKER);
  exe('kcadm.sh', FAKE_KCADM);
  exe('ss', '#!/bin/sh\nexit 0\n');
  exe('uname', '#!/bin/sh\necho x86_64\n');
  writeFileSync(join(dir, 'os-release'), 'ID=ubuntu\nVERSION_ID="24.04"\n');
  const dockerLog = join(dir, 'docker.log');
  const kcadmLog = join(dir, 'kcadm.log');
  const kcadmStdin = join(dir, 'kcadm.stdin');
  const volumeFile = join(dir, 'docker.volumes');
  for (const f of [dockerLog, kcadmLog, kcadmStdin, volumeFile]) writeFileSync(f, '');
  const baseEnv = {
    PATH: `${join(dir, 'bin')}:${process.env.PATH}`,
    HOME: dir,
    MAGNET_OS_RELEASE_FILE: join(dir, 'os-release'),
    MAGNET_MIN_DISK_GIB: '0',
    MAGNET_MIN_MEM_MIB: '0',
    MAGNET_CREATE_USER_WAIT_S: '0',
    FAKE_DOCKER_LOG: dockerLog,
    FAKE_DOCKER_VOLUME_FILE: volumeFile,
    FAKE_KCADM_LOG: kcadmLog,
    FAKE_KCADM_STDIN: kcadmStdin,
    FAKE_ADMIN_USER: ADMIN_USER,
    FAKE_ADMIN_PASSWORD: ADMIN_PASSWORD,
    KCADM: join(dir, 'bin/kcadm.sh'),
  };
  return {
    dir,
    run: (args, extraEnv = {}) =>
      spawnSync('bash', [join(dir, 'deploy/install.sh'), ...args], {
        encoding: 'utf8',
        env: { ...baseEnv, ...extraEnv },
      }),
    /** The recorded docker calls, one string per call (arguments in [brackets]). */
    dockerCalls: () =>
      readFileSync(dockerLog, 'utf8')
        .split(/\nCALL/)
        .filter(Boolean),
    kcadmCalls: () =>
      readFileSync(kcadmLog, 'utf8')
        .split('\n')
        .filter((l) => l.startsWith('KCADM')),
    kcadmStdin: () => readFileSync(kcadmStdin, 'utf8'),
    kcadmUserJson: () => JSON.parse(readFileSync(`${kcadmStdin}.user`, 'utf8')),
    dockerLogText: () => readFileSync(dockerLog, 'utf8'),
    env: () => readFileSync(join(dir, '.env'), 'utf8'),
    envFile: join(dir, '.env'),
    /** The fake Docker's volumes: set with a list of names, read back as an array. */
    setVolumes: (names) => writeFileSync(volumeFile, names.map((n) => `${n}\n`).join('')),
    volumes: () => readFileSync(volumeFile, 'utf8').split('\n').filter(Boolean),
    /** The env a command needs to reach the fakes, e.g. one copied out of an error message. */
    shell: (cmd) => spawnSync('sh', ['-c', cmd], { encoding: 'utf8', cwd: dir, env: baseEnv }),
  };
}
