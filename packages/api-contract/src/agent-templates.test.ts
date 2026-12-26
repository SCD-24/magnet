import { describe, expect, it } from 'vitest';
import { BUILTIN_AGENT_TEMPLATES, builtinAgentTemplate } from './agent-templates.js';

describe('built-in agent templates', () => {
  it.each(['dev', 'qa'])('%s checks UI with the repository tools and reports gaps', (key) => {
    const instructions = builtinAgentTemplate(key)?.instructions;
    expect(instructions).toContain("the repository's own browser check");
    expect(instructions).toContain('not checked');
  });

  it.each(BUILTIN_AGENT_TEMPLATES)('$key names no script of one repository', (template) => {
    expect(template.instructions).not.toContain('ui:smoke');
  });
});
