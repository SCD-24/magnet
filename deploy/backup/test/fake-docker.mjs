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
import { appendFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

const state = process.env.FAKE_DOCKER_STATE;
const args = process.argv.slice(2);
appendFileSync(join(state, 'calls.log'), `${args.join(' ')}\n`);

if (args[0] === 'volume') {
  const dir = join(state, 'volumes', args[2]);
  if (args[1] === 'inspect') process.exit(existsSync(dir) ? 0 : 1);
  if (args[1] === 'create') {
    mkdirSync(dir, { recursive: true });
    process.exit(0);
  }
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
