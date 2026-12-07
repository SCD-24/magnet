import { describe, expect, it } from 'vitest';
import { FILES_SCHEMA } from './first-party-files.js';
import { FIRST_PARTY_TOOL_SEEDS } from './first-party-tools.js';

interface Action {
  description: string;
  input_schema: { properties: { path: { description: string } } };
}
const actions = FILES_SCHEMA['actions'] as Record<string, Action>;
const LIMIT = /only under '\/rooms\/<roomId>\/' of rooms you belong to/;

describe('files tool write limit', () => {
  it.each(['write', 'delete', 'edit'])("says where a '/' path may be changed by %s", (name) => {
    expect(actions[name]?.description).toMatch(LIMIT);
    expect(actions[name]?.input_schema.properties.path.description).toMatch(LIMIT);
    expect(JSON.stringify(actions[name])).not.toMatch(/shared root/);
  });

  it('says the same in the tool summary', () => {
    const files = FIRST_PARTY_TOOL_SEEDS.find((s) => s.id === 'files');
    expect(files?.description).toMatch(LIMIT);
  });
});
