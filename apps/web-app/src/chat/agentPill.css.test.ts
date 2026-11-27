import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const css = readFileSync(join(__dirname, 'markdown.css'), 'utf8');

/** The `@media (pointer: coarse)` block that mentions the pill. */
function coarseBlock(): string {
  const start = css.indexOf('@media (pointer: coarse) {\n  .agent-pill');
  return start < 0 ? '' : css.slice(start, css.indexOf('\n}\n', start));
}

describe('agent pill on touch screens', () => {
  it('keeps the 24px pill and grows only the hit area to the tap target', () => {
    expect(css).toMatch(/\.agent-pill \{[^}]*min-height: 24px;/);
    const block = coarseBlock();
    expect(block).not.toMatch(/\.agent-pill \{[^}]*(min-height|height|padding)/);
    expect(block).toMatch(/\.agent-pill \{\s*position: relative;/);
    expect(block).toMatch(/\.agent-pill::after \{[^}]*height: var\(--tap-target-size\);/);
  });

  it('does not change the pill on mouse pointers', () => {
    const outside = css.replace(coarseBlock(), '');
    expect(outside).not.toMatch(/\.agent-pill::after/);
  });
});
