import { describe, expect, it } from 'vitest';
import * as main from './index.js';

describe('files view action', () => {
  const seed = main.FIRST_PARTY_TOOL_SEEDS.find((s) => s.id === 'files');

  it('is a read on internal:files that every new agent gets', () => {
    expect(seed?.riskClasses).toMatchObject({ view: 'read' });
    const schema = seed?.schema as { actions: Record<string, { destination: string }> };
    expect(schema.actions.view?.destination).toBe(main.FILES_DESTINATION);
    expect(Object.keys(schema.actions).sort()).toEqual(Object.keys(seed?.riskClasses ?? {}).sort());
    const grant = main.DEFAULT_AGENT_TOOLS.find((t) => t.tool_id === 'files');
    expect(grant?.actions).toContain('view');
  });

  it('takes the runtime argument names and nothing else', () => {
    const schema = seed?.schema as {
      actions: Record<string, { input_schema: { properties: object; required: string[] } }>;
    };
    const view = schema.actions.view?.input_schema;
    expect(Object.keys(view?.properties ?? {})).toEqual([
      'path',
      'version',
      'sha256',
      'offset',
      'max_chars',
    ]);
    expect(view?.required).toEqual(['path', 'version', 'sha256']);
  });
});
