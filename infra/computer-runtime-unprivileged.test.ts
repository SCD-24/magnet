import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';
import { describe, expect, it } from 'vitest';

// #819: opt-in override that runs computer-runtime without `privileged: true`. Static checks only:
// nothing here starts a container, so it proves the override's shape, not that Firecracker boots.
const read = (rel: string): string =>
  readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8');

interface Runtime {
  privileged?: boolean;
  devices?: string[];
  cap_add?: string[];
  cap_drop?: string[];
}
const runtimeOf = (rel: string): Runtime =>
  (parse(read(rel)) as { services: Record<string, Runtime> }).services['computer-runtime'] ?? {};

const OVERRIDE = '../deploy/compose/computer-runtime-unprivileged.yml';
const override = runtimeOf(OVERRIDE);
/** Capabilities that would give a container the host kernel or network; never acceptable here. */
const FORBIDDEN = ['ALL', 'SYS_MODULE', 'SYS_RAWIO', 'SYS_BOOT', 'NET_ADMIN', 'SYS_TIME'];

describe('computer-runtime without privileged (opt-in override, #819)', () => {
  it('leaves the default stack privileged', () => {
    expect(runtimeOf('../deploy/compose/services.generated.yml').privileged).toBe(true);
  });

  it('turns privileged off and passes only /dev/kvm', () => {
    expect(override.privileged).toBe(false);
    expect(override.devices).toEqual(['/dev/kvm:/dev/kvm']);
  });

  it('drops every capability and adds back a short, sorted list', () => {
    expect(override.cap_drop).toEqual(['ALL']);
    const added = override.cap_add ?? [];
    expect(added).toEqual([...added].sort());
    expect(new Set(added).size).toBe(added.length);
    expect(added.length).toBeLessThanOrEqual(10);
  });

  it('adds the capabilities the jailer and the netns step need', () => {
    expect(override.cap_add).toEqual(
      expect.arrayContaining([
        'MKNOD',
        'SYS_CHROOT',
        'SETUID',
        'SETGID',
        'CHOWN',
        'SYS_ADMIN',
        'SYS_PTRACE',
      ]),
    );
  });

  it.each(FORBIDDEN)('never adds %s', (cap) => {
    expect(override.cap_add ?? []).not.toContain(cap);
  });

  it('says it is experimental and untested', () => {
    expect(read(OVERRIDE)).toMatch(/EXPERIMENTAL[\s\S]*NOT TESTED/);
  });
});
