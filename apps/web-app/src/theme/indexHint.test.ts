import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const webRoot = join(__dirname, '..', '..');
const html = readFileSync(join(webRoot, 'index.html'), 'utf8');
// The theme hint lives in a static file (CSP: script-src 'self', no inline script), see #796.
const script = readFileSync(join(webRoot, 'public', 'theme-init.js'), 'utf8');

const runHint = (): void => {
  new Function(script)();
};

describe('theme-init.js theme hint script', () => {
  it('is loaded by index.html as a blocking external script, with no inline script', () => {
    expect(html).toMatch(/<script src="\/theme-init\.js"><\/script>/);
    expect(html).not.toMatch(/<script(?![^>]*\bsrc=)[^>]*>/);
  });

  afterEach(() => {
    jest.restoreAllMocks();
    localStorage.clear();
    document.documentElement.removeAttribute('data-theme');
  });

  it.each(['dark', 'light'])('applies stored %s hint', (value) => {
    localStorage.setItem('magnet.theme', value);
    expect(runHint).not.toThrow();
    expect(document.documentElement.dataset.theme).toBe(value);
  });

  it('leaves data-theme unset when the key is absent', () => {
    expect(runHint).not.toThrow();
    expect(document.documentElement.hasAttribute('data-theme')).toBe(false);
  });

  it.each(['auto', 'system', 'DARK', ''])('ignores other value %p', (value) => {
    localStorage.setItem('magnet.theme', value);
    expect(runHint).not.toThrow();
    expect(document.documentElement.hasAttribute('data-theme')).toBe(false);
  });

  it('does not throw when storage throws', () => {
    jest.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('denied');
    });
    expect(runHint).not.toThrow();
    expect(document.documentElement.hasAttribute('data-theme')).toBe(false);
  });
});
