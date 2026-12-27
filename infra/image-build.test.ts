import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { parse } from 'yaml';

const root = fileURLToPath(new URL('..', import.meta.url));
const read = (rel: string): string => readFileSync(`${root}${rel}`, 'utf8');

interface BakeTarget {
  dockerfile: string;
  target?: string;
  tags?: string[];
  args?: Record<string, string>;
  contexts?: Record<string, string>;
  'cache-from': string[];
}
interface Bake {
  group: { default: { targets: string[] } };
  target: Record<string, BakeTarget>;
}

function listImages(...flags: string[]): unknown {
  const result = spawnSync(process.execPath, ['deploy/ci/list-images.mjs', ...flags], {
    cwd: root,
    encoding: 'utf8',
  });
  expect(result.stderr).toBe('');
  expect(result.status).toBe(0);
  return JSON.parse(result.stdout);
}

function desktopBlock(script: string): string {
  const match = /^stop_window_manager\(\) \{\n[\s\S]*?^start_desktop\(\) \{\n[\s\S]*?^\}$/m.exec(
    script,
  );
  expect(match, 'desktop-session.sh has no desktop start functions').not.toBeNull();
  return match?.[0] ?? '';
}

class DesktopStart {
  readonly dir = mkdtempSync(join(tmpdir(), 'desktop-start-'));
  readonly status: number | null;

  constructor(script: string, failing: string[]) {
    const bin = join(this.dir, 'bin');
    mkdirSync(bin);
    const standIn = (name: string, body: string): void => {
      writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`);
      chmodSync(join(bin, name), 0o755);
    };
    standIn('openbox', 'echo $$ >> "$T/openbox.pids"; exec /bin/sleep 600');
    for (const name of failing) {
      standIn(name, `echo "${name} NO_AT_BRIDGE=\${NO_AT_BRIDGE:-}" >> "$T/started.log"; exit 1`);
    }
    const driver = `set -eu; exec 2>"$T/stderr"; pids=""\n${desktopBlock(script)}\nstart_desktop\necho "$pids" > "$T/pids"`;
    this.status = spawnSync('/bin/sh', ['-c', driver], {
      env: { PATH: bin, T: this.dir },
      stdio: 'ignore',
    }).status;
  }

  lines(file: string): string[] {
    const path = join(this.dir, file);
    return existsSync(path) ? readFileSync(path, 'utf8').split('\n').filter(Boolean) : [];
  }

  get tracked(): number[] {
    return (this.lines('pids')[0] ?? '').trim().split(/\s+/).filter(Boolean).map(Number);
  }

  dispose(): void {
    for (const pid of [...this.tracked, ...this.lines('openbox.pids').map(Number)]) {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {}
    }
    rmSync(this.dir, { recursive: true, force: true });
  }
}

const isAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

async function waitFor(condition: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 5000;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

function instructions(dockerfile: string): string[] {
  const lines: string[] = [];
  let pending = '';
  for (const raw of dockerfile.split('\n')) {
    if (raw.trimStart().startsWith('#')) continue;
    pending += raw.replace(/\\\s*$/, ' ');
    if (!/\\\s*$/.test(raw)) {
      if (pending.trim()) lines.push(pending.trim());
      pending = '';
    }
  }
  return lines;
}

describe('rust-service.Dockerfile compiles the workspace once', () => {
  const lines = instructions(read('deploy/docker/rust-service.Dockerfile'));
  const runs = lines.filter((line) => line.startsWith('RUN '));
  const cook = runs.filter((line) => line.includes('cargo chef cook'));
  const build = runs.filter((line) => /cargo build\b/.test(line));

  it('has exactly one cook and one build, both whole-workspace and without -p', () => {
    expect(cook).toHaveLength(1);
    expect(build).toHaveLength(1);
    for (const line of [...cook, ...build]) {
      expect(line).toContain('--workspace');
      expect(line).toContain('--locked');
      expect(line).not.toMatch(/\s-p\s|--package/);
    }
  });

  it('keeps every stage up to rust-bins independent of ARG BIN', () => {
    const end = lines.indexOf('FROM scratch AS rust-bins');
    expect(end).toBeGreaterThan(0);
    expect(lines.slice(0, end + 2).filter((line) => /\bBIN\b|\$\{BIN\}/.test(line))).toEqual([]);
  });

  it('lets bake swap the compile for an external context via RUST_BINS', () => {
    expect(lines).toContain('ARG RUST_BINS=rust-bins');
    expect(lines).toContain('FROM ${RUST_BINS} AS bins-in');
    expect(lines.some((line) => /^COPY --from=bins-in \/\$\{BIN\} /.test(line))).toBe(true);
  });
});

describe('node-service.Dockerfile builds the workspace once', () => {
  const lines = instructions(read('deploy/docker/node-service.Dockerfile'));
  const installs = lines.filter((line) => line.startsWith('RUN ') && line.includes('pnpm install'));

  it('has exactly one unfiltered pnpm install', () => {
    expect(installs).toHaveLength(1);
    expect(installs[0]?.split('&&')[0]).not.toContain('--filter');
  });

  it('keeps every stage before workspace-in independent of SERVICE', () => {
    const end = lines.indexOf('FROM ${NODE_WORKSPACE} AS workspace-in');
    expect(end).toBeGreaterThan(0);
    expect(lines.slice(0, end).filter((line) => /\bSERVICE\b/.test(line))).toEqual([]);
    expect(lines).toContain('ARG NODE_WORKSPACE=node-workspace');
  });
});

describe('tls-init image', () => {
  it('installs yaml from a lockfile, at the version and hash pnpm-lock.yaml pins', () => {
    const [base, ...steps] = instructions(read('infra/tls-init/Dockerfile'));
    expect(base).toMatch(/^FROM node:\S+@sha256:[0-9a-f]{64}$/);
    expect(steps).toEqual([
      'RUN apk add --no-cache openssl',
      'WORKDIR /opt/tls-init',
      'COPY package.json package-lock.json ./',
      'RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund',
      'ENTRYPOINT ["node", "scripts/dev-tls-init.mjs", "deploy/services.yaml", "/tls"]',
    ]);
    const { packages } = JSON.parse(read('infra/tls-init/package-lock.json')) as {
      packages: Record<string, { version?: string; resolved?: string; integrity?: string }>;
    };
    expect(Object.keys(packages)).toEqual(['', 'node_modules/yaml']);
    const locked = packages['node_modules/yaml'];
    expect(locked?.resolved).toBe(`https://registry.npmjs.org/yaml/-/yaml-${locked?.version}.tgz`);
    expect(locked?.integrity).toMatch(/^sha512-/);
    expect(read('pnpm-lock.yaml')).toContain(
      `\n  yaml@${locked?.version}:\n    resolution: {integrity: ${locked?.integrity}}\n`,
    );
  });
});

describe('third-party notices', () => {
  const NO_COPIED_SOURCE = ['agent-vm', 'migrator'];
  const images = readdirSync(`${root}deploy/docker`)
    .filter((file) => file.endsWith('.Dockerfile'))
    .map((file) => file.replace('.Dockerfile', ''))
    .filter((name) => !NO_COPIED_SOURCE.includes(name));

  it.each(images)('ship in every runtime stage of the %s image', (name) => {
    const lines = instructions(read(`deploy/docker/${name}.Dockerfile`));
    const args = new Map(
      lines.flatMap((line) => {
        const [, key, value] = /^ARG (\w+)=(\S+)$/.exec(line) ?? [];
        return key && value ? [[key, value] as const] : [];
      }),
    );
    const used = new Set(
      lines
        .flatMap((line) => [...line.matchAll(/(?:^FROM (?:--\S+ )*|\bfrom=)([^\s,]+)/g)])
        .map(([, ref = '']) =>
          ref.replace(/\$\{(\w+)\}/g, (_, key: string) => args.get(key) ?? ''),
        ),
    );
    const stages: string[][] = [];
    for (const line of lines) {
      if (line.startsWith('FROM ')) stages.push([]);
      stages.at(-1)?.push(line);
    }
    const from = (selected: string[][]) => selected.map(([first]) => first);
    const runtime = stages.filter(([first = '']) => {
      const alias = / AS (\S+)$/i.exec(first)?.[1];
      return !alias || !used.has(alias);
    });
    expect(runtime).not.toHaveLength(0);
    const withNotices = stages.filter((s) => s.includes('COPY THIRD_PARTY.md /licenses/'));
    expect(from(withNotices)).toEqual(from(runtime));
    const ignore = read(`deploy/docker/${name}.Dockerfile.dockerignore`).split('\n');
    expect(ignore.includes('!THIRD_PARTY.md')).toBe(ignore.includes('*'));
  });

  it('hold the unchanged Apache License 2.0 text', () => {
    const text = /^## Apache License 2\.0\n[\s\S]*?^```text\n([\s\S]*?)^```$/m.exec(
      read('THIRD_PARTY.md'),
    )?.[1];
    expect(
      createHash('sha256')
        .update(text ?? '')
        .digest('hex'),
    ).toBe('cfc7749b96f63bd31c3c42b5c471bf756814053e847c10f3eb003417bc523d30');
  });
});

describe('per-Dockerfile ignore files', () => {
  it('exist for the node and web-app images', () => {
    for (const name of ['node-service', 'web-app']) {
      expect(read(`deploy/docker/${name}.Dockerfile.dockerignore`)).toContain('crates');
    }
  });

  it('re-includes every Cargo workspace member for the Rust image', () => {
    const block = /members\s*=\s*\[([^\]]*)\]/.exec(read('Cargo.toml'))?.[1] ?? '';
    const members = [...block.matchAll(/"([^"]+)"/g)].map((m) => m[1] ?? '');
    const ignore = read('deploy/docker/rust-service.Dockerfile.dockerignore');
    expect(members.length).toBeGreaterThan(0);
    for (const member of members) {
      const dir = member.startsWith('services/') ? member : member.split('/')[0];
      expect(ignore).toMatch(new RegExp(`^!${dir}/`, 'm'));
    }
  });
});

describe('agent-vm.Dockerfile isolation properties', () => {
  const lines = instructions(read('deploy/docker/agent-vm.Dockerfile'));
  const text = lines.join('\n');
  const session = read('agent-vm/desktop-session.sh');

  it('installs the desktop stack and the daemon, and boots systemd', () => {
    for (const pkg of ['xvfb', 'x11vnc', 'chromium', 'systemd', ' acl ']) {
      expect(text).toContain(pkg);
    }
    expect(text).toContain('cargo build --release --locked -p vm-daemon');
    expect(lines).toContain('CMD ["/sbin/init"]');
    expect(text).toContain('/usr/local/libexec/magnet/desktop-session');
  });

  it('has the base tools, no sudo or dev tooling, and no setuid/setgid bits', () => {
    expect(text).toMatch(/apt-get purge -y --auto-remove sudo/);
    expect(text).toMatch(/find \/ -xdev -type f .*-perm -4000 -o -perm -2000.*chmod a-s/);
    const packages = /apt-get install ([^&\n]*)/.exec(text)?.[1]?.split(/\s+/) ?? [];
    const dev = 'sudo gcc g++ clang make cmake nodejs npm docker podman playwright selenium ffmpeg';
    expect(packages).toEqual(
      expect.arrayContaining([
        'curl',
        'wget',
        'zip',
        'unzip',
        'nano',
        'git',
        'ripgrep',
        'universal-ctags',
      ]),
    );
    expect(packages.filter((p) => dev.split(' ').includes(p))).toEqual([]);
  });

  it('pins the shared group to gid 19991 so persistent shared disks never drift across image rebuilds', () => {
    expect(text).toContain('groupadd --system --gid 19991 shared');
    const strip = text.indexOf('chmod a-s');
    expect(strip).toBeGreaterThan(0);
    expect(text.indexOf('groupadd --system --gid 19991 shared')).toBeLessThan(strip);
  });

  it('creates the magnet-verify user with uid and gid 19990, no home and no login, before the setuid strip', () => {
    expect(text).toContain('groupadd --system --gid 19990 magnet-verify');
    const useradd = /useradd ([^&\n]*) magnet-verify(?= |$)/m.exec(text);
    expect(useradd, 'the Dockerfile has no useradd of magnet-verify').not.toBeNull();
    for (const flag of [
      '--system',
      '--uid 19990',
      '--gid 19990',
      '--no-create-home',
      '--home-dir /nonexistent',
      '--shell /usr/sbin/nologin',
    ]) {
      expect(useradd?.[1]).toContain(flag);
    }
    const strip = text.indexOf('chmod a-s');
    expect(strip).toBeGreaterThan(0);
    expect(text.indexOf('groupadd --system --gid 19990 magnet-verify')).toBeLessThan(strip);
    expect(useradd?.index).toBeLessThan(strip);
  });

  it('ships an XFCE desktop and keeps openbox and xterm as the fallback', () => {
    const packages = /apt-get install ([^&\n]*)/.exec(text)?.[1]?.split(/\s+/) ?? [];
    const xfce = ['xfwm4', 'xfce4-panel', 'xfdesktop4', 'thunar', 'xfce4-terminal', 'xfconf'];
    expect(packages).toEqual(expect.arrayContaining([...xfce, 'openbox', 'xterm']));
    expect(packages).not.toContain('xfce4-session');
  });

  it('starts the XFCE parts directly, the panel and desktop off the AT-SPI bus', () => {
    const block = desktopBlock(session);
    expect(block).toMatch(/^\s*xfwm4 --compositor=off &$/m);
    expect(block).toMatch(/^\s*openbox &$/m);
    expect(block).toMatch(/^\s*NO_AT_BRIDGE=1 xfce4-panel &$/m);
    expect(block).toMatch(/^\s*NO_AT_BRIDGE=1 xfdesktop &$/m);
    expect(session).not.toMatch(/^[^#\n]*\bxfce4-session\b/m);
    expect(session).toMatch(/^start_desktop$/m);
  });

  describe('XFCE desktop start', () => {
    let run: DesktopStart | undefined;
    afterEach(() => run?.dispose());

    it('falls back to openbox when xfwm4 is missing, and a missing panel does not stop the session', async () => {
      run = new DesktopStart(session, []);
      expect(run.status).toBe(0);
      await waitFor(() => run!.lines('openbox.pids').length === 1, 'openbox');
      expect(run.lines('stderr').join('\n')).toMatch(
        /xfwm4 exited with status 127; starting openbox/,
      );
      expect(run.tracked).toHaveLength(3);
    });

    it('falls back to openbox when xfwm4 fails, and starts the panel and desktop with NO_AT_BRIDGE=1', async () => {
      run = new DesktopStart(session, ['xfwm4', 'xfce4-panel', 'xfdesktop']);
      expect(run.status).toBe(0);
      await waitFor(() => run!.lines('openbox.pids').length === 1, 'openbox');
      await waitFor(() => run!.lines('started.log').length === 3, 'every XFCE part');
      expect(run.lines('started.log')).toEqual(
        expect.arrayContaining(['xfce4-panel NO_AT_BRIDGE=1', 'xfdesktop NO_AT_BRIDGE=1']),
      );
      expect(run.lines('stderr').join('\n')).toMatch(
        /xfwm4 exited with status 1; starting openbox/,
      );
    });

    it('stops the fallback openbox when the session kills the tracked window-manager pid', async () => {
      run = new DesktopStart(session, []);
      await waitFor(() => run!.lines('openbox.pids').length === 1, 'openbox');
      const openbox = Number(run.lines('openbox.pids')[0]);
      process.kill(run.tracked[0]!, 'SIGTERM');
      await waitFor(() => !isAlive(openbox), 'openbox to exit');
    });
  });

  it('builds on Debian 13 (trixie) base images pinned by digest', () => {
    expect(text).toMatch(/^ARG RUST_IMAGE=rust:[\d.]+-trixie@sha256:[0-9a-f]{64}$/m);
    expect(text).toMatch(/^ARG VM_BASE_IMAGE=debian:trixie-slim@sha256:[0-9a-f]{64}$/m);
  });

  it('adds the NodeSource apt source with a fingerprint-checked key and a pin, but no Node', () => {
    expect(text).toMatch(/^ARG NODESOURCE_KEY_FPR=[0-9A-F]{40}$/m);
    expect(text).toMatch(/^ARG NODE_MAJOR=\d+$/m);
    expect(text).toContain('= "$NODESOURCE_KEY_FPR"');
    expect(text).toContain('/etc/apt/keyrings/nodesource.gpg');
    expect(text).toContain('/etc/apt/sources.list.d/nodesource.sources');
    expect(text).toContain('URIs: https://deb.nodesource.com/node_${NODE_MAJOR}.x');
    expect(text).toContain('Signed-By: /etc/apt/keyrings/nodesource.gpg');
    expect(text).toContain('Pin: origin deb.nodesource.com');
    const installs = [...text.matchAll(/apt-get install ([^&\n]*)/g)].map((m) => m[1] ?? '');
    expect(installs.length).toBeGreaterThan(0);
    for (const list of installs) expect(list.split(/\s+/)).not.toContain('nodejs');
  });

  it('ships the X core fonts that xterm loads by default', () => {
    const packages = /apt-get install ([^&\n]*)/.exec(text)?.[1]?.split(/\s+/) ?? [];
    expect(packages).toContain('xfonts-base');
  });
  it('never bakes /shared into the image (the daemon provisions it per VM policy)', () => {
    expect(text).not.toMatch(/(?:mkdir|install)[^\n]*\/shared\b/);
    expect(text).not.toMatch(/^(?:VOLUME|COPY)\b[^\n]*\/shared\b/m);
  });

  it('bakes only the key-set root PUBLIC key, never under /etc/magnet', () => {
    expect(text).toMatch(/^ARG KEYSET_ROOT_PUBKEY=$/m);
    expect(text).toContain('/usr/local/share/magnet/keyset-root.pub');
    expect(text).toMatch(/\[0-9a-fA-F\]\{64\}/);
    expect(text).not.toMatch(/\/etc\/magnet[^\n]*(?:keyset-root|root\.pem)/);
    expect(text).not.toMatch(/^COPY\b[^\n]*\.pem/m);
  });

  it('exposes no VNC port', () => {
    const exposed = lines.filter((line) => line.startsWith('EXPOSE')).join(' ');
    expect(exposed).not.toMatch(/\b59\d\d\b/);
    expect(exposed).not.toMatch(/\b5900\b/);
  });

  it('serves VNC on a unix socket only, with no TCP listener', () => {
    expect(session).toContain('-unixsock "$socket"');
    expect(session).not.toContain('-unixsockonly');
    expect(session).toContain('-rfbport 0');
    expect(session).toContain('-nolisten tcp');
    expect(session).not.toMatch(/-rfbport\s+[1-9]/);
    expect(session).not.toMatch(/-listen\b/);
    expect(session).toContain('umask 077');
  });

  it('does not start or supervise Chromium; the session ends with x11vnc', () => {
    expect(session).not.toMatch(/\bchromium\b/);
    expect(session).not.toContain('supervise');
    expect(session).not.toContain('chromium-supervision');
    expect(session).toContain('wait "$x11vnc_pid"');
  });

  describe('devflow', () => {
    it('is built with the daemon, copied from the build stage and made executable', () => {
      expect(text).toContain('cargo build --release --locked -p vm-daemon -p devflow');
      expect(lines).toContain(
        'COPY --from=build /src/target/release/devflow /usr/local/bin/devflow',
      );
      expect(
        lines.some((line) => /^RUN chmod 0755 .*\/usr\/local\/bin\/devflow\b/.test(line)),
      ).toBe(true);
    });
  });

  describe('yt-dlp', () => {
    it('is a pinned pip install into a root-owned venv, linked onto PATH, with no ffmpeg', () => {
      expect(text).toContain('python3 -m venv /usr/local/lib/yt-dlp');
      expect(text).toMatch(
        /pip install --no-cache-dir --only-binary :all: yt-dlp==\d{4}\.\d{1,2}\.\d{1,2}\b/,
      );
      expect(text).toContain('ln -s /usr/local/lib/yt-dlp/bin/yt-dlp /usr/local/bin/yt-dlp');
      expect(text).not.toMatch(/\bffmpeg\b/);
    });

    it('gets python3-venv from apt', () => {
      const packages = /apt-get install ([^&\n]*)/.exec(text)?.[1]?.split(/\s+/) ?? [];
      expect(packages).toContain('python3-venv');
    });
  });

  describe('open-browser', () => {
    const helper = read('agent-vm/open-browser');

    it('is installed and made executable by the Dockerfile', () => {
      expect(lines).toContain('COPY agent-vm/open-browser /usr/local/bin/open-browser');
      expect(
        lines.some((line) => /^RUN chmod 0755 .*\/usr\/local\/bin\/open-browser\b/.test(line)),
      ).toBe(true);
      expect(statSync(`${root}agent-vm/open-browser`).mode & 0o111).not.toBe(0);
    });

    it('sends Chromium through the egress relay on loopback and never disables the sandbox', () => {
      expect(helper).toContain('--proxy-server=http://127.0.0.1:3128');
      expect(helper).not.toContain('--no-sandbox');
    });

    it('hides the Chromium restore-pages bubble after a cold boot', () => {
      expect(helper).toContain('--hide-crash-restore-bubble');
    });

    it('turns off Chromium background traffic to cut request noise', () => {
      expect(helper).toContain('--disable-background-networking');
      expect(helper).toContain('--disable-component-update');
    });

    it('keeps each agent profile under its own 0700 home and reaches the session bus', () => {
      expect(helper).toContain('--user-data-dir="${HOME:?}/.config/chromium-profile"');
      for (const flag of [
        '--no-first-run',
        '--disable-dev-shm-usage',
        '--force-renderer-accessibility',
        '--window-size=1280,800',
      ]) {
        expect(helper).toContain(flag);
      }
      expect(helper).toContain('DBUS_SESSION_BUS_ADDRESS="unix:path=$run_dir/bus"');
    });
  });

  it('ships its own ignore file listing every Cargo workspace member', () => {
    const block = /members\s*=\s*\[([^\]]*)\]/.exec(read('Cargo.toml'))?.[1] ?? '';
    const members = [...block.matchAll(/"([^"]+)"/g)].map((m) => m[1] ?? '');
    const ignore = read('deploy/docker/agent-vm.Dockerfile.dockerignore');
    expect(ignore).toMatch(/^!agent-vm\//m);
    for (const member of members) {
      const dir = member.startsWith('services/') ? member : member.split('/')[0];
      expect(ignore).toMatch(new RegExp(`^!${dir}/`, 'm'));
    }
  });
});

describe('bake definition for the Kind smoke install', () => {
  const bake = listImages('--bake') as Bake;
  const inGroup = bake.group.default.targets;
  const rustImages = inGroup.filter((name) =>
    bake.target[name]?.dockerfile.endsWith('rust-service.Dockerfile'),
  );

  it('builds the Rust workspace in one target kept out of the group', () => {
    const compilers = Object.keys(bake.target).filter(
      (name) => bake.target[name]?.target === 'rust-bins',
    );
    expect(compilers).toEqual(['rust-bins']);
    expect(inGroup).not.toContain('rust-bins');
    expect(rustImages.length).toBeGreaterThan(0);
  });

  it('feeds every Rust image from that target', () => {
    for (const name of rustImages) {
      expect(bake.target[name]?.contexts).toEqual({ 'rust-bins-ext': 'target:rust-bins' });
      expect(bake.target[name]?.args?.RUST_BINS).toBe('rust-bins-ext');
    }
  });

  it('builds the Node workspace in one target kept out of the group', () => {
    const builders = Object.keys(bake.target).filter(
      (name) => bake.target[name]?.target === 'node-workspace',
    );
    expect(builders).toEqual(['node-workspace']);
    expect(inGroup).not.toContain('node-workspace');
    const nodeImages = inGroup.filter((name) =>
      bake.target[name]?.dockerfile.endsWith('node-service.Dockerfile'),
    );
    expect(nodeImages.length).toBeGreaterThan(0);
    for (const name of nodeImages) {
      expect(bake.target[name]?.contexts).toEqual({
        'node-workspace-ext': 'target:node-workspace',
      });
      expect(bake.target[name]?.args?.NODE_WORKSPACE).toBe('node-workspace-ext');
    }
  });

  it('tags every image :ci with its own cache scope', () => {
    const scopes = inGroup.map((name) => bake.target[name]?.['cache-from'][0]);
    expect(new Set(scopes).size).toBe(inGroup.length);
    for (const name of inGroup) expect(bake.target[name]?.tags?.[0]).toMatch(/:ci$/);
  });

  it('bakes exactly the images the smoke install deploys', () => {
    const manifest = parse(read('deploy/services.yaml')) as {
      services: { name: string; deploy?: { kubernetes?: boolean } }[];
    };
    const chart = parse(read('deploy/helm/magnet/values.yaml')) as {
      services?: Record<string, { enabled?: boolean }>;
    };
    const kind = parse(read('deploy/helm/magnet/ci/kind-values.yaml')) as typeof chart;
    const deployed = manifest.services
      .filter((s) => s.deploy?.kubernetes)
      .filter(
        (s) => (kind.services?.[s.name]?.enabled ?? chart.services?.[s.name]?.enabled) !== false,
      )
      .map((s) => s.name);
    const kindTemporal = (kind as { temporal?: { enabled?: boolean } }).temporal?.enabled;
    const temporal = kindTemporal === true ? ['temporal-server'] : [];
    expect([...inGroup].sort()).toEqual([...deployed, 'migrator', ...temporal].sort());
  });
});

describe('default image list (consumed by deploy.yml)', () => {
  it('stays a plain array of image descriptors', () => {
    const images = listImages() as Record<string, string>[];
    expect(Array.isArray(images)).toBe(true);
    const scopes: Record<string, string> = {
      'deploy/docker/rust-service.Dockerfile': 'magnet-rust',
      'deploy/docker/node-service.Dockerfile': 'magnet-node',
    };
    for (const image of images) {
      expect(Object.keys(image).sort()).toEqual([
        'buildArgs',
        'dockerfile',
        'name',
        'repository',
        'sharedCacheScope',
      ]);
      expect(image.sharedCacheScope).toBe(scopes[image.dockerfile ?? ''] ?? '');
    }
  });
});

describe('smoke-kind workflow timeouts', () => {
  const workflow = parse(read('.github/workflows/infra.yml')) as {
    jobs: Record<
      string,
      { 'timeout-minutes'?: number; steps: { name?: string; 'timeout-minutes'?: number }[] }
    >;
  };
  const job = workflow.jobs['smoke-kind'];

  it('allows a cold build 25 minutes inside a 40 minute job', () => {
    expect(job?.['timeout-minutes']).toBe(40);
    const build = job?.steps.find((s) => s.name === 'Build and load images');
    expect(build?.['timeout-minutes']).toBe(25);
  });
});

describe('infra workflow triggers and gating', () => {
  interface Job {
    needs?: string | string[];
    if?: string;
    steps?: { id?: string; with?: { filters?: string } }[];
  }
  const workflow = parse(read('.github/workflows/infra.yml')) as {
    on: Record<string, { paths?: string[]; cron?: string }[] | { paths?: string[] } | null>;
    jobs: Record<string, Job>;
  };
  const filters = parse(
    workflow.jobs.changes?.steps?.find((s) => s.id === 'filter')?.with?.filters ?? '',
  ) as Record<string, string[]>;

  it('runs on PRs, pushes, nightly and manual dispatch with no workflow-level paths', () => {
    expect(workflow.on).toHaveProperty('schedule');
    expect(workflow.on).toHaveProperty('workflow_dispatch');
    expect(workflow.on).toHaveProperty('push');
    expect(workflow.on.pull_request ?? {}).not.toHaveProperty('paths');
  });

  it('gates smoke-kind on the smoke output and every other job on the infra output', () => {
    const smoke = workflow.jobs['smoke-kind'];
    expect(smoke?.needs).toEqual(expect.arrayContaining(['changes', 'helm']));
    expect(smoke?.if).toContain('needs.changes.outputs.smoke');
    for (const [name, job] of Object.entries(workflow.jobs)) {
      if (name === 'changes' || name === 'smoke-kind') continue;
      expect(job.needs, name).toContain('changes');
      expect(job.if, name).toContain('needs.changes.outputs.infra');
    }
  });

  it('triggers smoke on deploy, infra, Dockerfile and workflow changes within infra', () => {
    const smoke = filters.smoke ?? [];
    const required = [
      'deploy/**',
      'infra/**',
      'deploy/services.yaml',
      '.github/workflows/infra.yml',
    ];
    for (const glob of required) expect(smoke).toContain(glob);
    expect(smoke.some((glob) => glob.includes('Dockerfile'))).toBe(true);
    for (const glob of smoke) expect(filters.infra).toContain(glob);
  });
});

describe('agent-vm-image workflow job (#191)', () => {
  interface Step {
    name?: string;
    run?: string;
    uses?: string;
    'timeout-minutes'?: number;
  }
  const workflow = parse(read('.github/workflows/infra.yml')) as {
    jobs: Record<
      string,
      {
        needs?: string | string[];
        if?: string;
        env?: Record<string, string>;
        'timeout-minutes'?: number;
        steps: Step[];
      }
    >;
  };
  const job = workflow.jobs['agent-vm-image'];
  const filters = parse(
    (
      workflow.jobs.changes?.steps as unknown as { id?: string; with?: { filters?: string } }[]
    ).find((s) => s.id === 'filter')?.with?.filters ?? '',
  ) as Record<string, string[]>;

  it('runs the container test script and fails rather than skips when the image is missing', () => {
    expect(job).toBeDefined();
    expect(job?.steps.some((s) => s.run?.includes('scripts/agent-vm-test.sh'))).toBe(true);
    expect(job?.env?.REQUIRE_AGENT_VM_IMAGE).toBe('1');
    expect(job?.['timeout-minutes']).toBeGreaterThan(0);
  });

  it('is gated on the infra output and re-runs when the image, daemon or test script change', () => {
    expect(job?.needs).toContain('changes');
    expect(job?.if).toContain('needs.changes.outputs.infra');
    for (const glob of ['agent-vm/**', 'services/vm-daemon/**', 'scripts/agent-vm-test.sh']) {
      expect(filters.infra, glob).toContain(glob);
    }
  });

  it('ships an executable script that honours CONTAINER_ENGINE', () => {
    const script = read('scripts/agent-vm-test.sh');
    expect(script).toContain('CONTAINER_ENGINE');
    expect(script).toContain('--privileged');
    expect(script).toContain(
      '--test image --test image_input --test image_shared --test image_lifecycle',
    );
    expect(statSync(`${root}scripts/agent-vm-test.sh`).mode & 0o111).not.toBe(0);
  });

  it('removes its containers with flags docker and podman both accept', () => {
    const script = read('scripts/agent-vm-test.sh');
    expect(script).not.toMatch(/\brm -f -t\b/);
    expect(script).toContain('stop -t 1 "$c"');
    expect(script).toContain('rm -f "$c"');
  });
});

describe('agent-vm-image.sh versioning', () => {
  let dir = '';
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('refuses to write into an existing version dir unless ALLOW_OVERWRITE=1', () => {
    dir = mkdtempSync(join(tmpdir(), 'vm-image-out-'));
    mkdirSync(join(dir, 'v1'));
    writeFileSync(join(dir, 'v1', 'manifest.json'), 'kept');
    const result = spawnSync('bash', ['scripts/agent-vm-image.sh'], {
      cwd: root,
      encoding: 'utf8',
      env: {
        ...process.env,
        OUT: dir,
        VM_IMAGE_VERSION: 'v1',
        KEYSET_ROOT_PUBKEY: 'ab'.repeat(32),
        CONTAINER_ENGINE: 'false',
        ALLOW_OVERWRITE: '',
      },
    });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('ALLOW_OVERWRITE=1');
    expect(readFileSync(join(dir, 'v1', 'manifest.json'), 'utf8')).toBe('kept');
    expect(readdirSync(dir)).toEqual(['v1']);
  });

  it('stamps a filesystem UUID, hash seed and time derived from the commit', () => {
    const script = read('scripts/agent-vm-image.sh');
    expect(script).toMatch(/-U "\$fs_uuid"/);
    expect(script).toContain('hash_seed=$fs_uuid');
    expect(script).toMatch(/SOURCE_DATE_EPOCH=.*git log -1 --format=%ct/);
  });

  it('versions pnpm vm:image by git sha and keeps an in-place dev build', () => {
    const scripts = (JSON.parse(read('package.json')) as { scripts: Record<string, string> })
      .scripts;
    expect(scripts['vm:image']).not.toContain('VM_IMAGE_VERSION=');
    expect(scripts['vm:image:dev']).toContain('VM_IMAGE_VERSION=dev');
    expect(scripts['vm:image:dev']).toContain('ALLOW_OVERWRITE=1');
  });
});

describe('agent-vm-image publish workflow', () => {
  interface Step {
    name?: string;
    run?: string;
    uses?: string;
    with?: Record<string, string>;
  }
  const workflow = parse(read('.github/workflows/agent-vm-image.yml')) as {
    on: {
      push: { branches: string[]; paths: string[] };
      workflow_dispatch: { inputs: { environment: { options: string[]; required: boolean } } };
    };
    jobs: Record<
      string,
      {
        permissions?: Record<string, string>;
        env?: Record<string, string>;
        concurrency?: { group: string; 'cancel-in-progress': boolean };
        strategy?: { matrix: Record<string, string> };
        steps: Step[];
      }
    >;
  };
  const steps = Object.values(workflow.jobs).flatMap((job) => job.steps);
  const build = Object.values(workflow.jobs).find((job) =>
    job.steps.some((s) => s.run?.includes('scripts/agent-vm-image.sh')),
  );

  it('runs on manual dispatch per environment and on main when the image inputs change', () => {
    expect(workflow.on.workflow_dispatch.inputs.environment.options).toEqual(['staging', 'prod']);
    expect(workflow.on.workflow_dispatch.inputs.environment.required).toBe(true);
    expect(workflow.on.push.branches).toEqual(['main']);
    for (const glob of [
      'deploy/docker/agent-vm.Dockerfile',
      'deploy/docker/agent-vm.Dockerfile.dockerignore',
      'deploy/agent-vm/**',
      'agent-vm/**',
      'services/vm-daemon/**',
      'crates/guard-proto/**',
      'crates/service-kit/**',
      'crates/exec-token/**',
      'crates/action-hash/**',
      'crates/token-verify/**',
      'proto/**',
      'Cargo.lock',
      'scripts/agent-vm-image.sh',
      '.github/workflows/agent-vm-image.yml',
    ]) {
      expect(workflow.on.push.paths, glob).toContain(glob);
    }
  });

  it('pins every action by full commit sha', () => {
    for (const step of steps) {
      if (step.uses === undefined || step.uses.startsWith('./')) continue;
      expect(step.uses, step.name).toMatch(/@[0-9a-f]{40}$/);
    }
  });

  it('builds with the per-environment key variable and fails when it is missing', () => {
    expect(build).toBeDefined();
    expect(build?.env?.KEYSET_ROOT_PUBKEY).toContain("vars[format('KEYSET_ROOT_PUBKEY_{0}'");
    const check = build?.steps.find((s) => s.run?.includes('KEYSET_ROOT_PUBKEY'));
    expect(check?.run).toMatch(/-z "\$KEYSET_ROOT_PUBKEY"[\s\S]*exit 1/);
    expect(JSON.stringify(build)).not.toContain('secrets.KEYSET');
  });

  it('pushes rootfs (zstd), kernel and manifest as one OCI artifact to ghcr', () => {
    expect(build?.permissions?.packages).toBe('write');
    expect(steps.some((s) => s.uses?.startsWith('docker/login-action@'))).toBe(true);
    const push = steps.find((s) => s.run?.includes('oras push'))?.run ?? '';
    expect(push).toContain('ghcr.io/');
    expect(push).toContain('magnet-agent-vm-image:');
    for (const file of ['rootfs.ext4.zst', 'vmlinux', 'manifest.json'])
      expect(push).toContain(file);
  });

  it('serialises builds per commit and environment without cancelling one in progress', () => {
    expect(build?.concurrency?.group).toContain('github.sha');
    expect(build?.concurrency?.group).toContain('matrix.environment');
    expect(build?.concurrency?.['cancel-in-progress']).toBe(false);
  });

  it('fails the job before the push when the tag exists or its existence cannot be checked', () => {
    const all = build?.steps ?? [];
    const pushAt = all.findIndex((s) => s.run?.includes('oras push'));
    const checkAt = all.findIndex((s) => s.run?.includes('oras manifest fetch'));
    expect(checkAt).toBeGreaterThanOrEqual(0);
    expect(checkAt).toBeLessThan(pushAt);
    const check = all[checkAt]?.run ?? '';
    expect(check).toContain('::error title=Tag exists::');
    expect(check).toContain('never overwritten');
    expect(check).toMatch(/not found\|manifest unknown/);
    expect(check.match(/exit 1/g)?.length).toBe(2);
    expect(check).not.toContain('${{');
  });
});

function fakeBuild(dir: string, version: string, rootfs: string): string {
  const out = join(dir, 'build', version);
  mkdirSync(out, { recursive: true });
  writeFileSync(join(out, 'rootfs.ext4'), rootfs);
  writeFileSync(join(out, 'vmlinux'), 'kernel');
  const sha = (text: string): string => createHash('sha256').update(text).digest('hex');
  const rootfsSha = sha(rootfs);
  const kernelSha = sha('kernel');
  const digest = `sha256:${sha(`rootfs.ext4 ${rootfsSha}\nvmlinux ${kernelSha}\n`)}`;
  writeFileSync(
    join(out, 'manifest.json'),
    `{
  "version": "${version}",
  "git_sha": "${'0'.repeat(40)}",
  "keyset_root_pubkey": "${'ab'.repeat(32)}",
  "firecracker": "v1.17.0",
  "files": {
    "rootfs.ext4": { "sha256": "${rootfsSha}" },
    "vmlinux": { "sha256": "${kernelSha}" }
  },
  "boot_args": "console=ttyS0",
  "digest": "${digest}"
}
`,
  );
  return out;
}

describe('agent-vm-image-pull.sh', () => {
  let dir = '';
  let images = '';
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const pull = (source: string, path = process.env.PATH ?? '') =>
    spawnSync('bash', ['scripts/agent-vm-image-pull.sh', source, images], {
      cwd: root,
      encoding: 'utf8',
      env: { ...process.env, PATH: path },
    });
  const setup = (): void => {
    dir = mkdtempSync(join(tmpdir(), 'vm-image-pull-'));
    images = join(dir, 'images');
    mkdirSync(join(images, 'bin'), { recursive: true });
    writeFileSync(join(images, 'bin', 'firecracker'), 'fc');
    mkdirSync(join(images, 'old'));
    writeFileSync(join(images, 'old', 'rootfs.ext4'), 'old');
  };
  const untouched = (): void => {
    expect(readFileSync(join(images, 'bin', 'firecracker'), 'utf8')).toBe('fc');
    expect(readFileSync(join(images, 'old', 'rootfs.ext4'), 'utf8')).toBe('old');
  };

  it('verifies a local build and installs it under its version, printing version and digest', () => {
    setup();
    const src = fakeBuild(dir, 'abc1234', 'rootfs');
    const result = pull(src);
    expect(result.stderr).not.toContain('error');
    expect(result.status).toBe(0);
    for (const file of ['rootfs.ext4', 'vmlinux', 'manifest.json']) {
      expect(readFileSync(join(images, 'abc1234', file))).toEqual(readFileSync(join(src, file)));
    }
    const digest = /"digest": "(sha256:[0-9a-f]{64})"/.exec(
      readFileSync(join(src, 'manifest.json'), 'utf8'),
    )?.[1];
    expect(result.stdout).toContain(`abc1234 ${digest}`);
    expect(readdirSync(images).sort()).toEqual(['abc1234', 'bin', 'old']);
    untouched();

    const again = pull(src);
    expect(again.status).toBe(0);
    expect(again.stdout).toContain('already installed');
  });

  it('refuses to replace an installed version with a different digest', () => {
    setup();
    expect(pull(fakeBuild(dir, 'abc1234', 'rootfs')).status).toBe(0);
    rmSync(join(dir, 'build'), { recursive: true });
    const result = pull(fakeBuild(dir, 'abc1234', 'other rootfs'));
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('already installed with digest');
    expect(readFileSync(join(images, 'abc1234', 'rootfs.ext4'), 'utf8')).toBe('rootfs');
    untouched();
  });

  it('rejects a tampered file and leaves no version or staging dir behind', () => {
    setup();
    const src = fakeBuild(dir, 'abc1234', 'rootfs');
    writeFileSync(join(src, 'vmlinux'), 'tampered');
    const result = pull(src);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('vmlinux: sha256 mismatch');
    expect(readdirSync(images).sort()).toEqual(['bin', 'old']);
    untouched();
  });

  it('installs one complete version when two runs of it start together, leaving no stage dir', async () => {
    setup();
    const src = fakeBuild(dir, 'abc1234', 'rootfs');
    const run = () =>
      new Promise<number | null>((resolve) => {
        const child = spawn('bash', ['scripts/agent-vm-image-pull.sh', src, images], {
          cwd: root,
          stdio: 'ignore',
        });
        child.on('close', resolve);
      });
    const codes = await Promise.all([run(), run()]);
    expect(codes.filter((code) => code !== 0).length).toBeLessThanOrEqual(1);
    expect(codes).toContain(0);
    for (const file of ['rootfs.ext4', 'vmlinux', 'manifest.json']) {
      expect(readFileSync(join(images, 'abc1234', file))).toEqual(readFileSync(join(src, file)));
    }
    expect(readdirSync(images).sort()).toEqual(['abc1234', 'bin', 'old']);
    untouched();
  });

  it('is not affected by stale stage dirs from a killed run', () => {
    setup();
    const src = fakeBuild(dir, 'abc1234', 'rootfs');
    mkdirSync(join(images, '.abc1234.stale1'));
    writeFileSync(join(images, '.abc1234.stale1', 'rootfs.ext4'), 'partial');
    mkdirSync(join(images, 'abc1234.tmp'));
    writeFileSync(join(images, 'abc1234.tmp', 'rootfs.ext4'), 'partial');
    const result = pull(src);
    expect(result.status).toBe(0);
    expect(result.stdout).not.toContain('already installed');
    for (const file of ['rootfs.ext4', 'vmlinux', 'manifest.json']) {
      expect(readFileSync(join(images, 'abc1234', file))).toEqual(readFileSync(join(src, file)));
    }
    expect(readFileSync(join(images, '.abc1234.stale1', 'rootfs.ext4'), 'utf8')).toBe('partial');
    expect(readFileSync(join(images, 'abc1234.tmp', 'rootfs.ext4'), 'utf8')).toBe('partial');
  });

  it('pulls an OCI artifact with oras and decompresses the zstd rootfs', () => {
    setup();
    const src = fakeBuild(dir, 'abc1234', 'rootfs');
    const zst = spawnSync('zstd', ['-q', '--rm', join(src, 'rootfs.ext4')]);
    expect(zst.status).toBe(0);
    const stub = join(dir, 'stub');
    mkdirSync(stub);
    writeFileSync(
      join(stub, 'oras'),
      `#!/usr/bin/env bash\necho "$@" >"${dir}/oras.args"\n[ "$1" = pull ] && [ "$3" = -o ] && cp "${src}"/* "$4"/\n`,
    );
    chmodSync(join(stub, 'oras'), 0o755);
    const ref = 'ghcr.io/example/magnet-agent-vm-image:abc1234-staging';
    const result = pull(ref, `${stub}:${process.env.PATH ?? ''}`);
    expect(result.status).toBe(0);
    expect(readFileSync(join(dir, 'oras.args'), 'utf8')).toContain(`pull ${ref} -o `);
    expect(readFileSync(join(images, 'abc1234', 'rootfs.ext4'), 'utf8')).toBe('rootfs');
    expect(existsSync(join(images, 'abc1234', 'rootfs.ext4.zst'))).toBe(false);
    untouched();
  });
});

describe('bake definition for the public images (list-images.mjs --publish)', () => {
  interface PublishTarget extends BakeTarget {
    output: string[];
  }
  const bake = listImages('--publish') as {
    group: { default: { targets: string[] } };
    target: Record<string, PublishTarget>;
  };
  const images = bake.group.default.targets;
  const composeFile = parse(read('deploy/compose/services.generated.yml')) as {
    services: Record<string, { image?: string }>;
  };
  const composeRepos = Object.values(composeFile.services)
    .map((service) => /^'?(ghcr\.io\/[^:]+):/.exec(service.image ?? '')?.[1])
    .filter((repo): repo is string => repo !== undefined);

  it('publishes exactly the ghcr images the Compose stack runs, the migrator included', () => {
    const published = images.map(
      (name) => /name=([^,]+),/.exec(bake.target[name]?.output[0] ?? '')?.[1],
    );
    expect([...published].sort()).toEqual([...composeRepos].sort());
    expect(images).toContain('migrator');
    expect(images).toContain('web-app');
  });

  it('pushes each image by digest only: no tag, no cache import or export', () => {
    for (const name of images) {
      const target = bake.target[name];
      expect(target?.output).toEqual([
        expect.stringMatching(
          /^type=image,name=ghcr\.io\/[^,]+,push-by-digest=true,name-canonical=true,push=true$/,
        ),
      ]);
      expect(target?.tags).toBeUndefined();
      expect(target?.['cache-from']).toBeUndefined();
    }
  });

  it('builds the shared Rust and Node stages once and keeps them out of the pushed group', () => {
    for (const shared of ['rust-bins', 'node-workspace']) {
      expect(bake.target[shared]?.output).toEqual(['type=cacheonly']);
      expect(images).not.toContain(shared);
    }
  });

  it('builds the Compose-only firecracker stage of computer-runtime', () => {
    expect(bake.target['computer-runtime']?.target).toBe('computer-runtime-firecracker');
  });

  it('gives the web-app image no URLs: they are read when the container starts', () => {
    const args = bake.target['web-app']?.args ?? {};
    expect(Object.keys(args).filter((key) => key.startsWith('VITE_'))).toEqual([]);
    expect(Object.values(args).join('\n')).not.toContain('${');
  });
});
