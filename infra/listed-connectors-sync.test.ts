import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const SOURCE_DIR = 'services/tool-mcp-registry/connectors';
const COPY_DIR = 'deploy/helm/magnet/files/listed-connectors';

const resolveRepo = (rel: string): string => fileURLToPath(new URL(`../${rel}`, import.meta.url));

const jsonNames = (rel: string): string[] =>
  readdirSync(resolveRepo(rel))
    .filter((name) => name.endsWith('.json'))
    .sort();

const readBytes = (dir: string, name: string): Buffer =>
  readFileSync(resolveRepo(`${dir}/${name}`));

describe('listed connectors copy in helm chart', () => {
  it('has the same set of connector JSON files as the registry', () => {
    expect(jsonNames(COPY_DIR)).toEqual(jsonNames(SOURCE_DIR));
  });

  it('ships a byte-identical copy of every connector JSON', () => {
    const names = jsonNames(SOURCE_DIR);
    expect(names.length).toBeGreaterThan(0);
    for (const name of names) {
      expect(readBytes(COPY_DIR, name), name).toEqual(readBytes(SOURCE_DIR, name));
    }
  });
});
