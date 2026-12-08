import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { parseAllDocuments } from 'yaml';

/**
 * deploy/ci/check-temporal-tls.sh runs the authorizer checks with each service's client certificate,
 * copied from the <release>-<svc>-tls Secret into the admin-tools pod. A service or key the kind
 * overlay does not render (or seed-vault.sh does not seed) would leave the check without a
 * certificate on a live cluster only; this catches it at unit-test time.
 */
const root = fileURLToPath(new URL('..', import.meta.url));
const chart = join(root, 'deploy/helm/magnet');
const read = (rel: string): string => readFileSync(join(root, rel), 'utf8');

const helmAvailable =
  spawnSync('helm', ['version', '--short'], { encoding: 'utf8' }).status === 0 &&
  existsSync(join(chart, 'charts'));
const KIND = ['-f', join(chart, 'ci/kind-values.yaml')];

type ExternalSecret = {
  kind?: string;
  spec?: { target?: { name?: string }; data?: { secretKey: string }[] };
};

function renderKind(): ExternalSecret[] {
  const res = spawnSync('helm', ['template', 'magnet', chart, '--namespace', 'magnet', ...KIND], {
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
  if (res.status !== 0) throw new Error(res.stderr);
  return parseAllDocuments(res.stdout)
    .map((d) => d.toJS() as ExternalSecret | null)
    .filter((d): d is ExternalSecret => d !== null);
}

describe.skipIf(!helmAvailable)('check-temporal-tls.sh client certificates (kind)', () => {
  it('copies only Secret keys the kind overlay renders and seed-vault.sh fills', () => {
    // Every (service, key) put_secret copies, from its loop and its single calls.
    const script = read('deploy/ci/check-temporal-tls.sh');
    const copied = new Set<string>();
    for (const m of script.matchAll(
      /^for svc in ([a-z -]+); do\n((?:\s+put_secret "\$svc" .*\n)+)done/gm,
    )) {
      const keys = [...(m[2] ?? '').matchAll(/put_secret "\$svc" (\S+) /g)].map((k) => k[1]);
      for (const svc of (m[1] ?? '').split(' '))
        for (const key of keys) copied.add(`${svc} ${key}`);
    }
    for (const m of script.matchAll(/^put_secret ([a-z-]+) (\S+) /gm))
      copied.add(`${m[1]} ${m[2]}`);
    expect(copied.size).toBeGreaterThan(0);
    // Every service the authorizer checks run as has its certificate and key copied.
    const callers = new Set([...script.matchAll(/\$\(tctl ([a-z-]+) /g)].map((m) => m[1]));
    expect(callers.size).toBeGreaterThan(0);
    for (const svc of callers) {
      expect(copied, `tctl ${svc}`).toContain(`${svc} tls.crt`);
      expect(copied, `tctl ${svc}`).toContain(`${svc} tls.key`);
    }
    // Each copied key is a key of that service's rendered <release>-<svc>-tls Secret...
    const external = renderKind();
    const plan = /node --input-type=module - <<'JS'\n([\s\S]*?)\nJS\n/.exec(
      read('deploy/ci/seed-vault.sh'),
    )?.[1];
    const res = spawnSync(process.execPath, ['--input-type=module', '-e', plan ?? ''], {
      cwd: root,
      encoding: 'utf8',
    });
    expect(res.status, res.stderr).toBe(0);
    const seeded = res.stdout.split('\n');
    const tlsBranch =
      /\n\s*tls:\*\)[^\n]*\n([\s\S]*?);;/.exec(read('deploy/ci/seed-vault.sh'))?.[1] ?? '';
    for (const entry of copied) {
      const [svc, key] = entry.split(' ');
      const es = external.find(
        (d) => d.kind === 'ExternalSecret' && d.spec?.target?.name === `magnet-${svc}-tls`,
      );
      expect(es, `ExternalSecret for magnet-${svc}-tls`).toBeDefined();
      expect(
        es?.spec?.data?.map((d) => d.secretKey),
        entry,
      ).toContain(key);
      // ...and seed-vault.sh writes it to the Vault path that Secret reads.
      expect(seeded, entry).toContain(`magnet/${svc}/tls\t-\ttls:${svc}`);
      expect(tlsBranch, entry).toContain(`put "$path" ${key} `);
    }
    // A key missing from the Secret or a dropped copy fails the script instead of leaving an empty file.
    const put = /^put_secret\(\) \{[\s\S]*?\n\}/m.exec(script)?.[0] ?? '';
    expect(put).toContain('has no PEM data under key');
    expect(put).toContain('sha256sum "$3"');
  });
});
