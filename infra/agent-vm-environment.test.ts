import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  VM_BASE_COMMANDS,
  VM_NOT_INSTALLED,
} from '../packages/api-contract/src/agent-environment.ts';

const dockerfile = readFileSync(
  fileURLToPath(new URL('../deploy/docker/agent-vm.Dockerfile', import.meta.url)),
  'utf8',
);
/** Packages named by the Dockerfile's `apt-get install` (comments dropped, continuations joined). */
const installed =
  /apt-get install ([^&\n]*)/
    .exec(
      dockerfile
        .split('\n')
        .filter((line) => !line.trimStart().startsWith('#'))
        .join('\n')
        .replace(/\\\s*\n/g, ' '),
    )?.[1]
    ?.split(/\s+/)
    .filter(Boolean) ?? [];

/** Debian packages that would provide a not-installed command; the facts list commands, apt lists packages. */
const NOT_INSTALLED_PACKAGES: Readonly<Record<string, readonly string[]>> = {
  gcc: ['gcc', 'build-essential'],
  'g++': ['g++', 'build-essential'],
  clang: ['clang'],
  make: ['make', 'build-essential'],
  cmake: ['cmake'],
  git: ['git'],
  node: ['nodejs'],
  npm: ['npm', 'nodejs'],
  docker: ['docker.io', 'docker-ce', 'docker-ce-cli', 'docker-cli'],
  podman: ['podman'],
  playwright: ['playwright', 'python3-playwright', 'chromium-driver'],
  selenium: ['selenium', 'python3-selenium', 'chromium-driver', 'firefox-esr-geckodriver'],
  sudo: ['sudo'],
};

describe('agent-vm.Dockerfile matches the agent environment facts', () => {
  it('installs every package a base command claims', () => {
    const claimed = VM_BASE_COMMANDS.flatMap((c) => (c.package ? [c.package] : []));
    expect(installed.length).toBeGreaterThan(0);
    expect(claimed.filter((pkg) => !installed.includes(pkg))).toEqual([]);
  });

  it('installs nothing the facts say is absent', () => {
    const forbidden = new Set(
      VM_NOT_INSTALLED.flatMap((command) => [command, ...(NOT_INSTALLED_PACKAGES[command] ?? [])]),
    );
    expect(installed.filter((pkg) => forbidden.has(pkg))).toEqual([]);
  });

  it('maps every not-installed command to the packages that provide it', () => {
    expect(VM_NOT_INSTALLED.filter((command) => !(command in NOT_INSTALLED_PACKAGES))).toEqual([]);
  });
});
