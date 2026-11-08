import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const html = readFileSync(join(__dirname, '..', '..', 'index.html'), 'utf8');
const match = /<script>([\s\S]*?)<\/script>/.exec(html);
if (!match) throw new Error('inline theme script not found in index.html');
const script = match[1];

const runHint = (): void => {
  new Function(script)();
};

describe('index.html theme hint script', () => {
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
