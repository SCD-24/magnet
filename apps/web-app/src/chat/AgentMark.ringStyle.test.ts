import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const CSS = readFileSync(join(__dirname, 'agentMark.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');

/** The declarations of one ring rule of agentMark.css. */
const rule = (ring: string) =>
  new RegExp(`\\.agent-mark-ring\\[data-ring='${ring}'\\] \\{([^}]*)\\}`).exec(CSS)?.[1] ?? '';

describe('AgentMark ring style', () => {
  it('draws blocked dashed and waiting solid, so the two differ by more than colour', () => {
    expect(rule('blocked')).toMatch(/stroke-dasharray:\s*\d+ \d+;/);
    expect(rule('waiting')).not.toContain('stroke-dasharray');
  });
});
