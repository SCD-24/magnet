import { describe, expect, it } from 'vitest';
import { files } from './migrations.fixtures.js';

/**
 * Prefixes that two migration files already share. They were applied before this rule existed.
 * `applyPending` records the full file name in `public.schema_migrations`, so renaming an applied
 * file would apply it a second time on every deployed database: never rename one of these.
 * Do not add to this list. A new migration takes the next free number.
 */
const LEGACY_DUPLICATE_PREFIXES = ['0136', '0222', '0239', '0241', '0303', '0304'];

const FIX = 'Rename the new file to the next free number before it merges (see merge-gate.md).';

const prefixOf = (file: string): string => file.slice(0, 4);

/** Files grouped by their four-digit prefix. */
const byPrefix = (names: readonly string[]): Map<string, string[]> => {
  const groups = new Map<string, string[]>();
  for (const name of names) {
    const prefix = prefixOf(name);
    groups.set(prefix, [...(groups.get(prefix) ?? []), name]);
  }
  return groups;
};

describe('migration file names', () => {
  it('are all NNNN_name.sql', () => {
    const bad = files.filter((f) => !/^\d{4}_[a-z0-9_]+\.sql$/.test(f));
    expect(bad, 'migration file names must match NNNN_lower_snake_name.sql').toEqual([]);
  });

  it('share a four-digit prefix only for the legacy pairs', () => {
    const shared = [...byPrefix(files)].filter(([, names]) => names.length > 1);
    const unexpected = shared.filter(([prefix]) => !LEGACY_DUPLICATE_PREFIXES.includes(prefix));
    const detail = unexpected.map(([prefix, names]) => `${prefix}: ${names.join(', ')}`).join('\n');
    expect(unexpected, `Duplicate migration number:\n${detail}\n${FIX}`).toEqual([]);
  });

  it('keep exactly two files on each legacy prefix', () => {
    const groups = byPrefix(files);
    const wrong = LEGACY_DUPLICATE_PREFIXES.filter((p) => groups.get(p)?.length !== 2);
    const detail = wrong.map((p) => `${p}: ${(groups.get(p) ?? []).join(', ')}`).join('\n');
    expect(wrong, `A legacy prefix must keep exactly two files:\n${detail}\n${FIX}`).toEqual([]);
  });
});
