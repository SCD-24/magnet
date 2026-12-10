import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { parse, parseAllDocuments } from 'yaml';

/**
 * Kubernetes install: with computer.vmDriver=firecracker the computer-runtime pod is tied to KVM nodes (computer.kvm:
 * nodeSelector, tolerations, device-plugin resource) and the render fails (G6) when nothing would do that. These tests
 * only read `helm template` output and the chart files; no pod is scheduled. The chart still gives the pod none of the
 * privileges, the jailer or the VM image directory the Firecracker driver needs, and the docs must say so.
 */
const root = fileURLToPath(new URL('..', import.meta.url));
const chart = join(root, 'deploy/helm/magnet');
const read = (rel: string): string => readFileSync(join(root, rel), 'utf8');

const helmAvailable =
  spawnSync('helm', ['version', '--short'], { encoding: 'utf8' }).status === 0 &&
  existsSync(join(chart, 'charts'));
// CI must render the chart; the no-skipped-tests gate would otherwise only notice a skip.
const helmRequired = process.env['CI'] === 'true';
const itHelm = helmAvailable || helmRequired ? it : it.skip;

const SAAS = [
  '-f',
  join(chart, 'values-saas.yaml'),
  '--set',
  'temporal.server.image.tag=ci',
  '--set',
  'global.requireDigest=false',
];
const FIRECRACKER = ['--set', 'computer.vmDriver=firecracker'];

type Pod = {
  nodeSelector?: Record<string, string>;
  tolerations?: Record<string, unknown>[];
  containers: {
    resources?: { limits?: Record<string, unknown>; requests?: Record<string, unknown> };
  }[];
};
type Doc = { kind?: string; metadata?: { name?: string }; spec?: { template?: { spec?: Pod } } };

function helm(...args: string[]): { status: number | null; stdout: string; stderr: string } {
  return spawnSync(
    'helm',
    ['template', 'magnet', chart, '--namespace', 'magnet', ...SAAS, ...args],
    {
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
    },
  );
}

function pods(...args: string[]): Map<string, Pod> {
  const res = helm('--show-only', 'templates/deployment.yaml', ...args);
  if (res.status !== 0) throw new Error(res.stderr);
  const out = new Map<string, Pod>();
  for (const d of parseAllDocuments(res.stdout)) {
    const doc = d.toJS() as Doc | null;
    const pod = doc?.spec?.template?.spec;
    if (doc?.kind === 'Deployment' && doc.metadata?.name && pod) out.set(doc.metadata.name, pod);
  }
  return out;
}

const runtime = (all: Map<string, Pod>): Pod => {
  const pod = [...all.entries()].find(([name]) => name.endsWith('computer-runtime'))?.[1];
  if (!pod) throw new Error('no computer-runtime Deployment rendered');
  return pod;
};

describe('computer.kvm defaults and schema (static)', () => {
  const values = parse(read('deploy/helm/magnet/values.yaml')) as {
    computer: { kvm: Record<string, unknown> };
  };
  const base = parse(read('deploy/helm/values.base.yaml')) as {
    computer: { kvm: Record<string, unknown> };
  };

  it('defaults to a magnet.dev/kvm=true label and no device-plugin resource, in both values files', () => {
    for (const v of [values, base]) {
      expect(v.computer.kvm).toEqual({
        nodeSelector: { 'magnet.dev/kvm': 'true' },
        tolerations: [],
        resourceName: '',
        resourceCount: 1,
      });
    }
  });

  it('has the computer.kvm block in the schema, closed to unknown keys', () => {
    const schema = JSON.parse(read('deploy/helm/magnet/values.schema.json')) as {
      properties: {
        computer: {
          properties: {
            kvm: { additionalProperties: boolean; properties: Record<string, unknown> };
          };
        };
      };
    };
    const kvm = schema.properties.computer.properties.kvm;
    expect(kvm.additionalProperties).toBe(false);
    expect(Object.keys(kvm.properties).sort()).toEqual([
      'nodeSelector',
      'resourceCount',
      'resourceName',
      'tolerations',
    ]);
  });

  it('says in the README, NOTES.txt and values that the pod still lacks privileges, jailer and image directory', () => {
    const readme = read('deploy/helm/magnet/README.md');
    expect(readme).toContain('infra/helm-kvm.test.ts');
    expect(readme).toMatch(
      /Not provided yet, so computer tools still do not work from this chart alone/,
    );
    expect(readme).toMatch(/privileges[^.]*jailer[^.]*image directory/);
    // NOTES.txt is printed only by install/upgrade against a cluster, so it is checked as text.
    const notes = read('deploy/helm/magnet/templates/NOTES.txt');
    expect(notes).toContain('KVM NODES REQUIRED');
    expect(notes).toContain(
      'does NOT give that pod the privileges, the jailer or the VM image directory',
    );
    expect(read('deploy/helm/values.base.yaml')).toMatch(
      /does NOT yet give\s+#?\s*that pod the privileges, the jailer or the VM image directory/,
    );
  });
});

describe('computer.kvm rendering (helm template)', () => {
  itHelm('leaves computer-runtime unscheduled-by-KVM with the fake driver (the default)', () => {
    const pod = runtime(pods());
    expect(pod.nodeSelector).toBeUndefined();
    expect(pod.tolerations).toBeUndefined();
    expect(JSON.stringify(pod.containers)).not.toMatch(/kvm/);
  });

  itHelm('ignores computer.kvm with the fake driver, even when it is set', () => {
    const pod = runtime(
      pods(
        '--set',
        'computer.kvm.resourceName=devices.kubevirt.io/kvm',
        '--set',
        'computer.kvm.nodeSelector.a=b',
      ),
    );
    expect(pod.nodeSelector).toBeUndefined();
    expect(JSON.stringify(pod.containers)).not.toMatch(/kvm/);
  });

  itHelm('pins computer-runtime to the labelled KVM nodes with the firecracker driver', () => {
    const all = pods(...FIRECRACKER);
    const pod = runtime(all);
    expect(pod.nodeSelector).toEqual({ 'magnet.dev/kvm': 'true' });
    expect(pod.tolerations).toBeUndefined();
    expect(JSON.stringify(pod.containers)).not.toMatch(/kvm/);
    // Only that one Deployment is pinned.
    for (const [name, other] of all) {
      if (name.endsWith('computer-runtime')) continue;
      expect(JSON.stringify(other), name).not.toMatch(/magnet\.dev\/kvm/);
    }
  });

  itHelm('renders the tolerations and a custom selector', () => {
    // A map set on top of the default merges with it: the label stays, the new key is added.
    const pod = runtime(
      pods(
        ...FIRECRACKER,
        '--set',
        'computer.kvm.nodeSelector.pool=kvm',
        '--set',
        'computer.kvm.tolerations[0].key=kvm',
        '--set',
        'computer.kvm.tolerations[0].operator=Exists',
      ),
    );
    expect(pod.nodeSelector).toEqual({ 'magnet.dev/kvm': 'true', pool: 'kvm' });
    expect(pod.tolerations).toEqual([{ key: 'kvm', operator: 'Exists' }]);
  });

  itHelm('adds the device-plugin resource under limits, keeping the other limits', () => {
    const pod = runtime(
      pods(
        ...FIRECRACKER,
        '--set',
        'computer.kvm.nodeSelector=null',
        '--set',
        'computer.kvm.resourceName=devices.kubevirt.io/kvm',
        '--set',
        'computer.kvm.resourceCount=2',
        '--set',
        'services.computer-runtime.resources.limits.memory=1Gi',
      ),
    );
    expect(pod.nodeSelector).toBeUndefined();
    const limits = pod.containers[0]?.resources?.limits;
    expect(limits?.['devices.kubevirt.io/kvm']).toBe(2);
    expect(limits?.['memory']).toBe('1Gi');
  });

  itHelm('fails the render (G6) when firecracker has neither a selector nor a resource', () => {
    const res = helm(...FIRECRACKER, '--set', 'computer.kvm.nodeSelector=null');
    expect(res.status).not.toBe(0);
    expect(res.stderr).toContain(
      'computer.kvm.nodeSelector and computer.kvm.resourceName are both empty',
    );
  });

  itHelm('does not apply G6 to the fake driver', () => {
    expect(helm('--set', 'computer.kvm.nodeSelector=null').status).toBe(0);
  });

  itHelm('rejects a malformed resource name and an unknown computer.kvm key (schema)', () => {
    const badName = helm(...FIRECRACKER, '--set', 'computer.kvm.resourceName=not a name');
    expect(badName.status).not.toBe(0);
    expect(badName.stderr).toMatch(/resourceName/);
    const unknown = helm(...FIRECRACKER, '--set', 'computer.kvm.privileged=true');
    expect(unknown.status).not.toBe(0);
    expect(unknown.stderr).toMatch(/privileged|additional propert/i);
  });

  itHelm(
    'still gives computer-runtime no privileges: the chart does not claim what it does not do',
    () => {
      const pod = runtime(pods(...FIRECRACKER));
      const text = JSON.stringify(pod);
      expect(text).not.toContain('"privileged":true');
      expect(text).not.toContain('/dev/kvm');
      expect(text).not.toMatch(/jailer/);
    },
  );
});

describe('helm availability', () => {
  it('is present when CI requires it', () => {
    if (helmRequired) expect(helmAvailable).toBe(true);
  });
});
