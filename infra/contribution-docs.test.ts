import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';
import { describe, expect, it } from 'vitest';

// Guards the contribution policy: the agreement text changes only on purpose, the sentence a
// contributor posts is the same in every document, links resolve, and no workflow reacts to
// comments (agreements are checked by hand, see docs/conventions/outside-contributions.md).

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const read = (rel: string): string => readFileSync(join(ROOT, rel), 'utf8');

/**
 * sha256 of CLA.md. Change it only together with the `Agreement version` line, and only after the
 * new text has been legally reviewed.
 */
const CLA_SHA256 = '1feeffc4f826822949a6c6f976f0969f41779a9c9450b13b6dd71b5797b9786d';

const SENTENCE_DOCS = ['CLA.md', 'CONTRIBUTING.md', 'docs/conventions/outside-contributions.md'];
const LINK_DOCS = [
  'README.md',
  'COMMERCIAL.md',
  'SECURITY.md',
  'CONTRIBUTING.md',
  'CODE_OF_CONDUCT.md',
  'CLA.md',
  'docs/conventions/outside-contributions.md',
  '.github/pull_request_template.md',
];

/** The anchor GitHub gives a heading: lower case, punctuation dropped, spaces to hyphens. */
const slug = (heading: string): string =>
  heading
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\- _]/gu, '')
    .replace(/ /g, '-');

const anchors = (markdown: string): Set<string> =>
  new Set([...markdown.matchAll(/^#{1,6}\s+(.+?)\s*$/gm)].map((m) => slug(m[1] ?? '')));

/** Relative link targets of a document that do not resolve to a file, or to a heading in it. */
function brokenLinks(doc: string): string[] {
  const broken: string[] = [];
  for (const [, target = ''] of read(doc).matchAll(/\]\(([^)\s]+)\)/g)) {
    if (/^[a-z][a-z0-9+.-]*:/i.test(target)) continue;
    const [path = '', fragment = ''] = target.split('#');
    const file = path ? normalize(join(dirname(doc), path)) : doc;
    if (!existsSync(join(ROOT, file))) broken.push(target);
    else if (fragment && file.endsWith('.md') && !anchors(read(file)).has(fragment))
      broken.push(target);
  }
  return broken;
}

describe('contributor agreement', () => {
  it('keeps the reviewed text of CLA.md', () => {
    expect(createHash('sha256').update(read('CLA.md')).digest('hex')).toBe(CLA_SHA256);
  });

  it('has no unfilled template placeholder', () => {
    const agreement = read('CLA.md').split('\n## Us\n')[0] ?? '';
    expect(agreement.match(/\[[^\]]*\]/g)).toBeNull();
  });

  it('shows the same agreement sentence, with the version of CLA.md, in every document', () => {
    const version = /^Agreement version: (\S+)$/m.exec(read('CLA.md'))?.[1];
    expect(version).toBeDefined();
    const sentence = `I have read the Magnet Individual Contributor License Agreement, version ${String(version)}, in CLA.md, and I agree to it.`;
    for (const doc of SENTENCE_DOCS) {
      const lines = read(doc)
        .split('\n')
        .filter((line) => line.trim() === sentence);
      expect(lines, doc).toHaveLength(1);
    }
  });
});

describe('contribution documents', () => {
  it.each(LINK_DOCS)('%s has no broken relative link', (doc) => {
    expect(brokenLinks(doc)).toEqual([]);
  });

  it('says in the README and in COMMERCIAL.md that pull requests need the agreement', () => {
    const readme = read('README.md');
    expect(readme).toContain('(CONTRIBUTING.md)');
    expect(readme).toContain('(CODE_OF_CONDUCT.md)');
    const commercial = read('COMMERCIAL.md');
    expect(commercial).not.toMatch(/do not accept outside contributions/i);
    expect(commercial).toContain('(CONTRIBUTING.md)');
    expect(commercial).toContain('(CLA.md)');
  });

  it('sends security reports to SECURITY.md and names the code of conduct', () => {
    const contributing = read('CONTRIBUTING.md');
    expect(contributing).toContain('(SECURITY.md)');
    expect(contributing).toContain('(CODE_OF_CONDUCT.md)');
    expect(contributing).toContain('(CLA.md)');
  });

  it('has a filled-in code of conduct', () => {
    const conduct = read('CODE_OF_CONDUCT.md');
    expect(conduct).not.toContain('INSERT CONTACT');
    expect(conduct).toContain('version 2.1');
  });

  it('points an outside author to CONTRIBUTING.md in the first line of the PR template', () => {
    const first = read('.github/pull_request_template.md').split('\n')[0] ?? '';
    expect(first).toMatch(/^<!-- .*CONTRIBUTING\.md.* -->$/);
    expect(first).not.toContain('Agent:');
  });
});

describe('outside code is run only in a sandbox', () => {
  const procedure = read('docs/conventions/outside-contributions.md');
  const contributing = read('CONTRIBUTING.md');

  it('lets agents install only without scripts, in a registries-only sandbox', () => {
    expect(procedure).toContain('pnpm install --frozen-lockfile --ignore-scripts');
    expect(procedure).toContain('net: registries');
  });

  it('lets agents run tests only in a throwaway sandbox with no network', () => {
    expect(procedure).toContain('safe: true');
    expect(procedure).toMatch(/never run outside code in a normal shell/i);
  });

  it('runs the merge gate on outside code only after the diff was read, on a host without credentials', () => {
    expect(procedure).toMatch(/only after\s+the full diff was read/);
    expect(procedure).toMatch(/throwaway Docker host that has no GitHub credentials/);
    expect(procedure).toMatch(/the owner runs it/);
  });

  it('says the same in CONTRIBUTING.md and no longer says we run the gate ourselves', () => {
    expect(contributing).not.toMatch(/gate\)\s+ourselves/);
    expect(contributing).toMatch(/install scripts turned off/);
    expect(contributing).toMatch(/no network/);
    expect(contributing).toMatch(/no GitHub credentials/);
    expect(contributing).toMatch(/the owner runs it/);
  });
});

describe('agreement lines are trusted only from the owner', () => {
  const procedure = read('docs/conventions/outside-contributions.md');

  it('merges a company-agreement pull request only as the owner', () => {
    expect(procedure).toMatch(/only the owner merges/);
  });

  it("counts the recorded lines only when the owner's account posted them", () => {
    expect(procedure).toMatch(
      /"Agreement\s+recorded" and "Company agreement on file" lines only if the owner's account posted them/,
    );
  });

  it('compares account ids and uses lastEditedAt as the edit marker', () => {
    expect(procedure).toContain('`user.id`');
    expect(procedure).toContain('never the login');
    expect(procedure).toContain('`lastEditedAt`');
    expect(procedure).not.toContain('created_at');
  });

  it('limits the owner exemption to pull requests opened by the owner', () => {
    expect(procedure).toMatch(/Only a pull request opened from the owner's account needs none/);
    expect(procedure).toMatch(/commit that names the owner as its author counts as the work of/);
  });

  it('records the head commit in the "Agreement recorded" line and checks later commits', () => {
    expect(procedure).toMatch(
      /^\s*Agreement recorded: .*, head <sha of the pull request head>\.$/m,
    );
    expect(procedure).toMatch(/after the\s+`head` commit of the "Agreement recorded" line/);
  });
});

describe('no workflow handles agreements', () => {
  const dir = join(ROOT, '.github/workflows');
  const files = readdirSync(dir).filter((f) => /\.ya?ml$/.test(f));

  it('has no workflow file that GitHub would ignore or that this test would skip', () => {
    expect(files.length).toBeGreaterThan(0);
    expect(readdirSync(dir).filter((f) => !/\.ya?ml$/.test(f))).toEqual([]);
  });

  it.each(files)('%s is not triggered by a comment', (file) => {
    const doc = parse(readFileSync(join(dir, file), 'utf8')) as { on: unknown };
    const on = doc.on;
    let events: string[] = [];
    if (typeof on === 'string') events = [on];
    else if (Array.isArray(on)) events = on.map(String);
    else if (on && typeof on === 'object') events = Object.keys(on);
    expect(events.length).toBeGreaterThan(0);
    for (const event of [
      'issue_comment',
      'pull_request_review_comment',
      'pull_request_target',
      'workflow_run',
    ]) {
      expect(events, file).not.toContain(event);
    }
  });
});
