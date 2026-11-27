import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';
import { describe, expect, it } from 'vitest';

// #1017 Part C: the opt-in light override (deploy/compose/light.yml). Static checks only: nothing
// here starts a container or runs `docker compose`, so it proves the override matches the base
// files, not that the light stack boots.
const read = (rel: string): string =>
  readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8');

const RESET = '__reset__';
// Compose's `!reset` tag; the yaml package would otherwise warn about an unknown tag.
const customTags = [{ tag: '!reset', resolve: (): string => RESET }];

interface Service {
  depends_on?: Record<string, unknown>;
  environment?: Record<string, unknown>;
  volumes?: string[];
}
interface File {
  services: Record<string, Service | string>;
  volumes?: Record<string, unknown>;
}

const base = parse(read('../docker-compose.yml')) as File;
const generated = parse(read('../deploy/compose/services.generated.yml')) as File;
const override = parse(read('../deploy/compose/light.yml'), { customTags }) as File;

const baseServices = { ...generated.services, ...base.services } as Record<string, Service>;
const baseVolumes = { ...generated.volumes, ...base.volumes };

const REMOVED = ['minio', 'minio-init', 'computer-runtime', 'computer-cold-tier-init'];
const REMOVED_VOLUMES = ['minio-data', 'computer-runtime-cold-tier', 'computer-runtime-state'];
const REMOVED_KEY = /^(SHARED_FILES_S3_|COMPUTER_)/;
// The database password of the computer-runtime role stays: postgres' init still creates it.
const KEPT_KEY = new Set(['COMPUTER_RUNTIME_DB_PASSWORD']);

type Field = 'depends_on' | 'environment';

/** Applies one service's `!reset` keys to a copy of its base service; refuses anything else. */
const resetKeys = (name: string, svc: Service, patch: Service): void => {
  for (const field of ['depends_on', 'environment'] as Field[]) {
    for (const [key, value] of Object.entries(patch[field] ?? {})) {
      if (value !== RESET) throw new Error(`..: only !reset is allowed`);
      if (!(key in (svc[field] ?? {}))) {
        throw new Error(`.. is not in the base files, so !reset does nothing`);
      }
      delete svc[field]?.[key];
    }
  }
};

/** The base services after the override: what `docker compose -f base -f light` would merge. */
const merged = (): Record<string, Service> => {
  const out: Record<string, Service> = structuredClone(baseServices);
  for (const [name, patch] of Object.entries(override.services)) {
    const svc = out[name];
    if (!svc) throw new Error(`override names , which is not in the base files`);
    if (patch === RESET) delete out[name];
    else resetKeys(name, svc, patch);
  }
  return out;
};

describe('deploy/compose/light.yml (single-team override, #1017)', () => {
  it('removes exactly the object store and the computer services, and nothing else', () => {
    const resetServices = Object.entries(override.services)
      .filter(([, v]) => v === RESET)
      .map(([k]) => k);
    expect(resetServices.sort()).toEqual([...REMOVED].sort());
    for (const name of REMOVED) expect(baseServices[name], name).toBeDefined();
  });

  it('keeps SPIRE: no spire service is removed or has its wiring reset', () => {
    // The parsed override, not the file: its header comment explains why SPIRE stays.
    expect(JSON.stringify(override)).not.toMatch(/spire/i);
    const out = merged();
    for (const name of ['spire-server', 'spire-agent', 'spire-bootstrap']) {
      expect(out[name], name).toBeDefined();
    }
    expect(Object.keys(out['agent-worker']?.depends_on ?? {})).toContain('spire-agent');
    expect(Object.keys(out['agent-runtime']?.depends_on ?? {})).toContain('spire-server');
    expect(out['agent-worker']?.environment?.SPIRE_AGENT_ADMIN_SOCKET).toBeDefined();
    expect(out['agent-runtime']?.environment?.SPIRE_SERVER_ADDRESS).toBeDefined();
  });

  it('leaves no service waiting for a removed one', () => {
    for (const [name, svc] of Object.entries(merged())) {
      for (const removed of REMOVED) {
        expect(Object.keys(svc.depends_on ?? {}), `${name} -> ${removed}`).not.toContain(removed);
      }
    }
  });

  it('leaves no S3 or computer setting on a remaining service', () => {
    for (const [name, svc] of Object.entries(merged())) {
      const keys = Object.keys(svc.environment ?? {}).filter(
        (k) => REMOVED_KEY.test(k) && !KEPT_KEY.has(k),
      );
      expect(keys, name).toEqual([]);
    }
  });

  it('leaves no reference to a removed host or volume on a remaining service', () => {
    for (const [name, svc] of Object.entries(merged())) {
      const text = JSON.stringify(svc);
      expect(text, name).not.toMatch(/minio:9000|computer-runtime:4241/);
      for (const vol of REMOVED_VOLUMES) expect(text, `${name} ${vol}`).not.toContain(vol);
    }
  });

  it('resets the volumes only the removed services used', () => {
    expect(Object.keys(override.volumes ?? {}).sort()).toEqual([...REMOVED_VOLUMES].sort());
    for (const vol of REMOVED_VOLUMES) {
      expect(override.volumes?.[vol], vol).toBe(RESET);
      expect(baseVolumes[vol], vol).toBeDefined();
    }
  });

  it('keeps the base stack unchanged: the default still has MinIO and computer-runtime', () => {
    for (const name of REMOVED) expect(baseServices[name], name).toBeDefined();
    expect(baseServices['computer-runtime']?.depends_on).toBeDefined();
  });
});
