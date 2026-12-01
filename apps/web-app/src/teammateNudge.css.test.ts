import { readFileSync } from 'node:fs';
import { join } from 'node:path';

function read(file: string): string {
  return readFileSync(join(__dirname, file), 'utf8');
}

describe('teammateNudge.css (#327)', () => {
  const css = read('teammateNudge.css');

  it('fades the card in with an 8px rise over the medium motion token', () => {
    expect(css).toMatch(
      /\.teammate-nudge-item\s*\{[^}]*animation:\s*teammate-nudge-in var\(--motion-med\) ease-out/,
    );
    expect(css).toMatch(
      /@keyframes teammate-nudge-in\s*\{\s*from\s*\{[^}]*opacity:\s*0;[^}]*translateY\(8px\)/,
    );
  });

  it('relies on the global reduced-motion rule, which turns every animation off', () => {
    expect(read('app.css')).toMatch(
      /@media \(prefers-reduced-motion: reduce\)\s*\{\s*\*\s*\{[^}]*animation:\s*none !important/,
    );
  });
});
