#!/usr/bin/env node
// Test double for the `docker` CLI, used by scripts/backup.test.mjs. It models only what
// deploy/backup/{backup,restore}.sh call: `docker volume inspect|create`, `docker compose ps|stop|start`
// and `docker run [-i] -v SRC:DST[:ro] ... IMAGE CMD...`.
//
// State lives in $FAKE_DOCKER_STATE: volumes/<name>/ are named volumes, calls.log lists every call.
// A `run` copies each mount into a scratch tree at its container path, runs CMD there with the
// container paths /backup and /restore rewritten into that tree, and copies writable mounts back.
// That checks the script logic (what is read, what is written, what is piped), not Docker itself.
import { spawnSync } from 'node:child_process';
import {
  appendFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

const state = process.env.FAKE_DOCKER_STATE;
const args = process.argv.slice(2);
appendFileSync(join(state, 'calls.log'), `${args.join(' ')}\n`);

if (args[0] === 'volume' && args[1] === 'ls') {
  // deploy/uninstall.sh: `docker volume ls -q` lists every volume, ours and other projects'.
  for (const n of existsSync(join(state, 'volumes')) ? readdirSync(join(state, 'volumes')) : [])
    console.log(n);
  process.exit(0);
}
if (args[0] === 'volume' && args[1] === 'rm') {
  const name = args[args.length - 1];
  if (process.env.FAKE_DOCKER_VOLUME_RM_FAIL === name) process.exit(1);
  rmSync(join(state, 'volumes', name), { recursive: true, force: true });
  console.log(name);
  process.exit(0);
}
if (args[0] === 'volume') {
  const dir = join(state, 'volumes', args[2]);
  if (args[1] === 'inspect') process.exit(existsSync(dir) ? 0 : 1);
  if (args[1] === 'create') {
    mkdirSync(dir, { recursive: true });
    process.exit(0);
  }
}

// Update and rollback (deploy/update.sh). Behaviour comes from the environment:
// FAKE_DOCKER_EXIT_<SERVICE> (dashes as underscores, upper case) is the exit code of a one-shot (default 0),
// FAKE_DOCKER_PULL_RC, FAKE_DOCKER_UP_RC, FAKE_DOCKER_CONFIG_RC (a failing `config` prints a secret on stderr),
// FAKE_DOCKER_VAULT_HEALTH (default healthy), FAKE_DOCKER_STALE (space-separated one-shots whose container was last
// started in 2000, as a leftover of an earlier run), FAKE_DOCKER_DOWN (space-separated services that are not
// running). `up` records the git HEAD of its working directory in up-heads.log.
if (args[0] === 'inspect') {
  const svc = args[args.length - 1].replace(/^id-/, '');
  const words = (name) => (process.env[name] ?? '').split(/\s+/).filter(Boolean);
  if (args.join(' ').includes('Health.Status')) {
    console.log(process.env.FAKE_DOCKER_VAULT_HEALTH ?? 'healthy');
  } else if (args.join(' ').includes('State.Running')) {
    console.log(!words('FAKE_DOCKER_DOWN').includes(svc));
  } else {
    const code = process.env[`FAKE_DOCKER_EXIT_${svc.toUpperCase().replace(/-/g, '_')}`] ?? '0';
    const started = words('FAKE_DOCKER_STALE').includes(svc)
      ? '2000-01-01T00:00:00.000000000Z'
      : new Date().toISOString().replace(/\.\d+Z$/, '.000000000Z');
    console.log(`exited ${code} ${started}`);
  }
  process.exit(0);
}
if (args[0] === 'compose' && args[1] === 'pull')
  process.exit(Number(process.env.FAKE_DOCKER_PULL_RC ?? 0));
if (args[0] === 'compose' && args[1] === 'up') {
  const head = spawnSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).stdout.trim();
  appendFileSync(join(state, 'up-heads.log'), `${head}\n`);
  process.exit(Number(process.env.FAKE_DOCKER_UP_RC ?? 0));
}
if (args[0] === 'compose' && args[1] === 'config' && args.includes('--volumes')) {
  // Names only, like the real one. FAKE_DOCKER_VOLUMES overrides the list (comma separated).
  const all = process.env.FAKE_DOCKER_VOLUMES
    ? process.env.FAKE_DOCKER_VOLUMES.split(',')
    : [
        'postgres18-data',
        'minio-data',
        'vault-data',
        'vault-init-data',
        'spire-server-data',
        'spire-agent-data',
        'computer-runtime-state',
        'computer-runtime-cold-tier',
        'proxy-data',
        'proxy-config',
        'spire-agent-admin',
        'spire-server-socket',
      ];
  process.exit(
    process.env.FAKE_DOCKER_CONFIG_RC
      ? Number(process.env.FAKE_DOCKER_CONFIG_RC)
      : (console.log(all.join('\n')), 0),
  );
}
if (args[0] === 'compose' && args[1] === 'down') {
  mkdirSync(join(state, 'stopped'), { recursive: true });
  process.exit(Number(process.env.FAKE_DOCKER_DOWN_RC ?? 0));
}
if (args[0] === 'compose' && args[1] === 'config') {
  const rc = Number(process.env.FAKE_DOCKER_CONFIG_RC ?? 0);
  if (rc !== 0) {
    console.error(
      'error while interpolating: required variable NEW_THING is missing a value: set in .env',
    );
    console.error('TEMPORAL_PAYLOAD_KEY=CONFIG-ERROR-SECRET-MARKER-3c1d');
  }
  process.exit(rc);
}
if (args[0] === 'compose' && args[1] === 'ps' && args.includes('-q') && args.includes('-a')) {
  console.log(`id-${args[args.length - 1]}`);
  process.exit(0);
}
if (
  args[0] === 'compose' &&
  args[1] === 'ps' &&
  args.includes('-q') &&
  ['vault', 'keycloak', 'web-app', 'platform-api', 'event-ingestion'].includes(
    args[args.length - 1],
  )
) {
  console.log('id-' + args[args.length - 1]);
  process.exit(0);
}

if (args[0] === 'compose') {
  if (args[1] === 'ps') {
    if (process.env.FAKE_DOCKER_RUNNING === '1' && !existsSync(join(state, 'stopped')))
      console.log('abc123');
    process.exit(0);
  }
  if (args[1] === 'stop') mkdirSync(join(state, 'stopped'), { recursive: true });
  if (args[1] === 'start') rmSync(join(state, 'stopped'), { recursive: true, force: true });
  process.exit(0);
}

if (args[0] === 'run') {
  const mounts = [];
  let interactive = false;
  let i = 1;
  for (; i < args.length; i++) {
    if (args[i] === '--rm') continue;
    if (args[i] === '-i') interactive = true;
    else if (args[i] === '-v') {
      const [src, dst, mode] = args[++i].split(':');
      mounts.push({
        src: src.startsWith('/') ? src : join(state, 'volumes', src),
        dst,
        ro: mode === 'ro',
      });
    } else break;
  }
  const cmd = args.slice(i + 1); // args[i] is the image
  const scratch = mkdtempSync(join(tmpdir(), 'fake-docker-'));
  for (const m of mounts) {
    mkdirSync(dirname(join(scratch, m.dst)), { recursive: true });
    cpSync(m.src, join(scratch, m.dst), { recursive: true, preserveTimestamps: true });
  }
  for (const top of ['backup', 'restore']) mkdirSync(join(scratch, top), { recursive: true });
  const rewritten = cmd.map((a) => a.replace(/\/(backup|restore)(?=[/\s"]|$)/g, `${scratch}/$1`));
  const run = spawnSync(rewritten[0], rewritten.slice(1), {
    stdio: [interactive ? 'inherit' : 'ignore', 'inherit', 'inherit'],
  });
  for (const m of mounts) {
    if (m.ro) continue;
    rmSync(m.src, { recursive: true, force: true });
    cpSync(join(scratch, m.dst), m.src, { recursive: true, preserveTimestamps: true });
  }
  rmSync(scratch, { recursive: true, force: true });
  process.exit(run.status ?? 1);
}

console.error(`fake-docker: unsupported call: ${args.join(' ')}`);
process.exit(2);
