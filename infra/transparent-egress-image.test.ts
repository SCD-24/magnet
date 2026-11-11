import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const root = fileURLToPath(new URL('..', import.meta.url));
const read = (rel: string): string => readFileSync(`${root}${rel}`, 'utf8');
const overlay = 'deploy/agent-vm/firecracker/rootfs/etc';

function filesUnder(rel: string): string[] {
  return readdirSync(join(root, rel), { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? filesUnder(`${rel}/${e.name}`) : [`${rel}/${e.name}`],
  );
}

describe('agent VM image carries transparent egress userspace', () => {
  const dockerfile = read('deploy/docker/agent-vm.Dockerfile');

  it('installs iptables and iproute2', () => {
    expect(dockerfile).toMatch(/--no-install-recommends[\s\S]*\biptables\b[\s\S]*?&&/);
    expect(dockerfile).toMatch(/--no-install-recommends[\s\S]*\biproute2\b[\s\S]*?&&/);
  });

  it('selects the legacy iptables and ip6tables backends', () => {
    expect(dockerfile).toContain('update-alternatives --set iptables /usr/sbin/iptables-legacy');
    expect(dockerfile).toContain('update-alternatives --set ip6tables /usr/sbin/ip6tables-legacy');
  });

  it('ships a resolv.conf in the Firecracker overlay that uses the local DNS stub', () => {
    const lines = read(`${overlay}/resolv.conf`).trim().split('\n');
    expect(lines).toEqual(['nameserver 127.0.0.1', 'options timeout:1 attempts:2 single-request']);
  });

  it('ships an /etc/hosts in the Firecracker overlay that maps localhost and the guest hostname', () => {
    const hostname = read(`${overlay}/hostname`).trim();
    const lines = read(`${overlay}/hosts`)
      .split('\n')
      .map((l) => l.trim())
      .filter((l) => l !== '');
    expect(lines).toEqual([
      '127.0.0.1 localhost',
      `127.0.1.1 ${hostname}`,
      '::1 localhost ip6-localhost ip6-loopback',
    ]);
  });

  it('turns transparent egress on in the Firecracker vsock drop-in', () => {
    const dropIn = read(`${overlay}/systemd/system/vm-daemon.service.d/transport.conf`);
    expect(dropIn).toMatch(/^Environment=VM_DAEMON_TRANSPORT=vsock$/m);
    expect(dropIn).toMatch(/^Environment=VM_DAEMON_TRANSPARENT=1$/m);
  });

  it('never sets VM_DAEMON_TRANSPARENT in the tcp image files', () => {
    const tcpFiles = [...filesUnder('deploy/docker'), ...filesUnder('agent-vm')];
    const offenders = tcpFiles.filter((f) => /VM_DAEMON_TRANSPARENT/.test(read(f)));
    expect(offenders).toEqual([]);
  });
});
