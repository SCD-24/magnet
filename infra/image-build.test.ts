import { spawnSync } from 'node:child_process';
import { readFileSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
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

/** Dockerfile instruction lines (comments dropped), with `\` continuations joined. */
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
    const dev = 'sudo git gcc g++ clang make cmake nodejs npm docker podman playwright selenium';
    expect(packages).toEqual(expect.arrayContaining(['curl', 'wget', 'zip', 'unzip', 'nano']));
    expect(packages.filter((p) => dev.split(' ').includes(p))).toEqual([]);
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
    // x11vnc 0.9.16 (Debian) has `-unixsock <path>`; `-unixsockonly` is rejected ("unrecognized
    // option"), which made every desktop crash-loop (#191).
    expect(session).toContain('-unixsock "$socket"');
    expect(session).not.toContain('-unixsockonly');
    expect(session).toContain('-rfbport 0');
    expect(session).toContain('-nolisten tcp');
    expect(session).not.toMatch(/-rfbport\s+[1-9]/);
    expect(session).not.toMatch(/-listen\b/);
    expect(session).toContain('umask 077');
  });

  it('sends Chromium through the egress relay on loopback', () => {
    // The guest has no NIC: 127.0.0.1:3128 is the vm-daemon relay to the egress proxy.
    expect(session).toContain('--proxy-server=http://127.0.0.1:3128');
  });

  it('hides the Chromium restore-pages bubble after a cold boot', () => {
    // A cold boot ends the previous session uncleanly; the bubble would sit over the agent's page.
    expect(session).toContain('--hide-crash-restore-bubble');
  });

  it('keeps each agent profile under its own 0700 home', () => {
    expect(session).toContain('--user-data-dir="$profile"');
    expect(session).toContain('profile="${HOME:?}/.config/chromium-profile"');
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
    expect([...inGroup].sort()).toEqual([...deployed, 'migrator'].sort());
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
    // `rm -f -t` is podman-only: docker rejects the flag, the cleanup trap swallows the error and
    // the three privileged systemd containers outlive every run.
    expect(script).not.toMatch(/\brm -f -t\b/);
    expect(script).toContain('stop -t 1 "$c"');
    expect(script).toContain('rm -f "$c"');
  });
});
