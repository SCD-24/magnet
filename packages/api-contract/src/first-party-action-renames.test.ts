import { describe, expect, it } from 'vitest';
import {
  FIRST_PARTY_ACTION_RENAMES,
  renameFirstPartyActions,
} from './first-party-action-renames.js';
import { FIRST_PARTY_TOOL_SEEDS } from './first-party-tools.js';

const known = (id: string): string[] =>
  Object.keys(FIRST_PARTY_TOOL_SEEDS.find((s) => s.id === id)?.riskClasses ?? {});

describe('FIRST_PARTY_ACTION_RENAMES (#835)', () => {
  it('names only first-party tools, only actions the seeds no longer have, and only current targets', () => {
    for (const [toolId, renames] of Object.entries(FIRST_PARTY_ACTION_RENAMES)) {
      expect(FIRST_PARTY_TOOL_SEEDS.map((s) => s.id)).toContain(toolId);
      for (const [oldName, newName] of Object.entries(renames)) {
        expect(known(toolId)).not.toContain(oldName);
        if (newName !== null) expect(known(toolId)).toContain(newName);
      }
    }
  });
});

describe('renameFirstPartyActions (#835)', () => {
  const renames = { files: { readfile: 'read', gone: null, list_all: 'list' } };

  it('maps an old name to the new one and keeps the current names', () => {
    expect(renameFirstPartyActions('files', ['readfile', 'write'], renames)).toEqual([
      'read',
      'write',
    ]);
  });

  it('drops a removed action', () => {
    expect(renameFirstPartyActions('files', ['gone', 'write'], renames)).toEqual(['write']);
  });

  it('does not repeat an action when the old and the new name are both stored', () => {
    expect(
      renameFirstPartyActions('files', ['read', 'readfile', 'list_all', 'list'], renames),
    ).toEqual(['read', 'list']);
  });

  it('leaves another tool, an unknown action and the Object prototype alone', () => {
    expect(renameFirstPartyActions('web_fetch', ['readfile'], renames)).toEqual(['readfile']);
    expect(renameFirstPartyActions('files', ['typo', 'constructor'], renames)).toEqual([
      'typo',
      'constructor',
    ]);
    expect(renameFirstPartyActions('constructor', ['x'], renames)).toEqual(['x']);
  });

  it('is the identity while the shipped map is empty', () => {
    expect(renameFirstPartyActions('files', ['read', 'delete'])).toEqual(['read', 'delete']);
  });
});
