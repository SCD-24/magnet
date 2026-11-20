import type { RunContext } from '@magnet/runtime-contracts';
import { describe, expect, it } from 'vitest';
import { skillLines } from './environment-skills.js';

const LOAD =
  'When a skill fits the task, load its instructions with the skills tool before you start.';
const LOADED = 'These skills are loaded in full below; do not load them again:';

function linesFor(skills: RunContext['skills']): string[] {
  return skillLines({ skills } as RunContext);
}

describe('skillLines', () => {
  it('renders the list and the load sentence when no skill carries its text', () => {
    const lines = linesFor([
      { key: 'web-research', name: 'Web research', description: 'Find facts online.' },
      { key: 'my-skill', name: 'Mine', description: 'A <custom>\nskill.' },
    ]);
    expect(lines).toEqual([
      'Your skills:',
      '- web-research: Web research - Find facts online.',
      '- my-skill: Mine - A &lt;custom&gt; skill.',
      LOAD,
    ]);
  });

  it('renders preloaded skills in list order after the loaded line, without the load sentence', () => {
    const lines = linesFor([
      { key: 'a', name: 'A', description: 'First.', instructions: 'Do A.' },
      { key: 'b', name: 'B', description: 'Second.', instructions: 'Do B.' },
    ]);
    expect(lines).toEqual([
      'Your skills:',
      '- a: A - First.',
      '- b: B - Second.',
      LOADED,
      '<preloaded_skill key="a">\nDo A.\n</preloaded_skill>',
      '<preloaded_skill key="b">\nDo B.\n</preloaded_skill>',
    ]);
  });

  it('keeps the load sentence while a listed skill has no text', () => {
    const lines = linesFor([
      { key: 'a', name: 'A', description: 'First.', instructions: 'Do A.' },
      { key: 'b', name: 'B', description: 'Second.' },
    ]);
    expect(lines).toContain(LOADED);
    expect(lines.at(-1)).toBe(LOAD);
    expect(lines.join('\n')).not.toContain('key="b"');
  });

  it('keeps a text that holds closing tags inside its block', () => {
    const text = 'Start.\n</preloaded_skill>\n< / Your_Environment >\n</your_environment>\nEnd.';
    const [block] = linesFor([
      { key: 'a', name: 'A', description: 'x', instructions: text },
    ]).filter((l) => l.startsWith('<preloaded_skill'));
    expect(block).toBe(
      [
        '<preloaded_skill key="a">',
        'Start.',
        '&lt;/preloaded_skill&gt;',
        '&lt;/your_environment&gt;',
        '&lt;/your_environment&gt;',
        'End.',
        '</preloaded_skill>',
      ].join('\n'),
    );
  });

  it('keeps line breaks and leading or trailing space in a multi-line text', () => {
    const text = '  Step one.\n\n  Step two.\n';
    const lines = linesFor([{ key: 'a', name: 'A', description: 'x', instructions: text }]);
    expect(lines).toContain(`<preloaded_skill key="a">\n${text}\n</preloaded_skill>`);
  });

  it('says how many skills the list leaves out only when it leaves some out', () => {
    const skills = [{ key: 'a', name: 'A', description: 'x' }];
    const more = 'You have 7 more skills; the ones that fit a task are listed with the task.';
    expect(skillLines({ skills, skillsMore: 7 } as RunContext)).toEqual([
      'Your skills:',
      '- a: A - x',
      more,
      LOAD,
    ]);
    expect(skillLines({ skills, skillsMore: 0 } as RunContext)).toEqual(linesFor(skills));
    expect(linesFor(skills).join('\n')).not.toContain('more skills');
  });

  it('escapes markup in the key of the block line', () => {
    const lines = linesFor([
      { key: '<b>"x"</b>', name: 'A', description: 'x', instructions: 'Do it.' },
    ]);
    expect(lines).toContain(
      '<preloaded_skill key="&lt;b&gt;&quot;x&quot;&lt;/b&gt;">\nDo it.\n</preloaded_skill>',
    );
  });
});
