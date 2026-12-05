import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

const script = fileURLToPath(new URL('../agent-vm/open-browser', import.meta.url));

const EXEC_CGROUP = '0::/magnet_agent_01abc.slice/magnet-exec-01abc-7.service\n';
const PROGRAM_CGROUP = '0::/magnet_agent_01abc.slice/magnet-prog-01abc-00ff-browser.service\n';

let dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  dirs = [];
});

interface Run {
  status: number | null;
  stderr: string;
  launched: boolean;
}

/** Runs open-browser with a stand-in `chromium` that records that it was started. */
function run(env: Record<string, string>, cgroup: string): Run {
  const dir = mkdtempSync(join(tmpdir(), 'open-browser-'));
  dirs.push(dir);
  mkdirSync(join(dir, 'bin'));
  writeFileSync(join(dir, 'bin', 'chromium'), `#!/bin/sh\necho "$@" > "${dir}/launched"\n`);
  chmodSync(join(dir, 'bin', 'chromium'), 0o755);
  writeFileSync(join(dir, 'cgroup'), cgroup);
  const result = spawnSync('/bin/sh', [script], {
    env: {
      PATH: `${join(dir, 'bin')}:/usr/bin:/bin`,
      HOME: join(dir, 'home'),
      OPEN_BROWSER_CGROUP_FILE: join(dir, 'cgroup'),
      ...env,
    },
    encoding: 'utf8',
  });
  const launched = spawnSync('/bin/sh', ['-c', `test -s "${dir}/launched"`]).status === 0;
  return { status: result.status, stderr: result.stderr, launched };
}

describe('open-browser launch context', () => {
  const desktop = { XAUTHORITY: '/run/magnet/agent-x/Xauthority' };

  it('starts Chromium without a warning in a desktop program unit', () => {
    const r = run(desktop, PROGRAM_CGROUP);
    expect(r.status).toBe(0);
    expect(r.launched).toBe(true);
    expect(r.stderr).toBe('');
  });

  it('warns, and still starts Chromium, when it runs inside an exec unit', () => {
    const r = run(desktop, EXEC_CGROUP);
    expect(r.status).toBe(0);
    expect(r.launched).toBe(true);
    expect(r.stderr).toContain('Chromium stops when this command ends');
    expect(r.stderr).toContain('start_program');
  });

  it('refuses with a pointer to desktop mode when there is no XAUTHORITY', () => {
    const r = run({}, PROGRAM_CGROUP);
    expect(r.status).toBe(2);
    expect(r.launched).toBe(false);
    expect(r.stderr).toContain('no desktop here');
    expect(r.stderr).toContain('desktop: true');
    expect(r.stderr).not.toContain('parameter not set');
  });

  it('points an unattended exec (no XAUTHORITY, exec cgroup) at read_page and starts nothing', () => {
    const r = run({}, EXEC_CGROUP);
    expect(r.status).toBe(2);
    expect(r.launched).toBe(false);
    expect(r.stderr).toContain('read_page');
    expect(r.stderr).toContain('desktop: true');
    expect(r.stderr).not.toContain('no desktop here');
    expect(r.stderr).not.toContain('parameter not set');
  });

  it('keeps the start_program message for a plain program (no XAUTHORITY, program cgroup)', () => {
    const r = run({}, PROGRAM_CGROUP);
    expect(r.status).toBe(2);
    expect(r.launched).toBe(false);
    expect(r.stderr).toContain(
      'no desktop here. Start it with start_program {name: "browser", command: "open-browser", desktop: true}.',
    );
    expect(r.stderr).not.toContain('read_page');
  });
});
