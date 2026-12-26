import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { test } from 'node:test';
import { URL, fileURLToPath } from 'node:url';
import {
  DOC_MAPPINGS,
  changedFiles,
  checkAllDocs,
  checkRelativeLinks,
  checkRustToolchainMention,
  checkServiceCounts,
  relativeLinkTargets,
  suggestDocsForChangedFiles,
} from './check-docs-drift.mjs';

test('README service counts and per-service READMEs match services/', () => {
  assert.deepEqual(checkServiceCounts(), []);
});

test('README mentions the pinned Rust toolchain version', () => {
  assert.deepEqual(checkRustToolchainMention(), []);
});

test('README, CONTRIBUTING and docs/ have no broken relative links', () => {
  assert.deepEqual(checkRelativeLinks(), []);
});

test('checkAllDocs reports no drift on the repository', () => {
  assert.deepEqual(checkAllDocs(), []);
});

test('suggestDocsForChangedFiles maps code areas to matching docs', () => {
  assert.deepEqual(
    suggestDocsForChangedFiles([
      'services/platform-api/src/routes.ts',
      'db/migrations/0300_example.sql',
      'apps/web-app/src/settings/SettingsShell.tsx',
    ]),
    ['docs/design/visual-spec.md', 'docs/reference/api.md', 'docs/reference/data-model.md'],
  );
  assert.deepEqual(suggestDocsForChangedFiles(['README.md']), []);
});

test('--diff refuses a value that git would read as an option', () => {
  const script = fileURLToPath(new URL('./check-docs-drift.mjs', import.meta.url));
  const dir = mkdtempSync(path.join(tmpdir(), 'docs-drift-'));
  const target = path.join(dir, 'written-by-git');
  try {
    const res = spawnSync(process.execPath, [script, '--diff', `--output=${target}`], {
      encoding: 'utf8',
    });
    assert.equal(existsSync(target), false);
    assert.equal(res.status, 2);
    assert.match(res.stderr, /^usage: /);
    assert.equal(res.stdout, '');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

const GIT_LOCATION_VARIABLES = [
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_INDEX_FILE',
  'GIT_COMMON_DIR',
  'GIT_OBJECT_DIRECTORY',
  'GIT_PREFIX',
];
for (const name of GIT_LOCATION_VARIABLES) delete process.env[name];

const FENCE = '```';

const LINK_CASES = [
  ['[a](docs/has%20space.md)', ['docs/has space.md']],
  ['[a](<docs/has space.md>)', ['docs/has space.md']],
  ['[a](docs/a_(b).md)', ['docs/a_(b).md']],
  ['[a](docs/a_\\(b\\).md)', ['docs/a_(b).md']],
  ['[a](docs/a%23b.md#part)', ['docs/a#b.md']],
  ['[a](docs/100%.md)', ['docs/100%.md']],
  ['[a](docs/a.md?raw=1 "title (x)")', ['docs/a.md']],
  ['[![i](docs/i.png)](docs/a.md)', ['docs/i.png', 'docs/a.md']],
  ['[`code`](docs/a.md)', ['docs/a.md']],
  ['[a](/docs/a.md)', ['/docs/a.md']],
  ['`[a](gone.md)` and ``x ` [a](gone.md)``', []],
  ['`<!--` [a](docs/a.md) `-->`', ['docs/a.md']],
  ['a ` stray\n\n[a](docs/a.md)\n\nb ` stray', ['docs/a.md']],
  ['~~~\n[a](gone.md)\n~~~\n[b](docs/a.md)', ['docs/a.md']],
  [`${FENCE}md\n[a](gone.md)\n${FENCE}\n[b](docs/a.md)`, ['docs/a.md']],
  [`- ${FENCE}\n  [a](gone.md)\n  ${FENCE}\n[b](docs/a.md)`, ['docs/a.md']],
  ['<!--\n[a](gone.md)\n-->\n[b](docs/a.md)', ['docs/a.md']],
  ['[a](docs/a.md "t \\" t") [b](docs/b.md \'t \\\' t\')', ['docs/a.md', 'docs/b.md']],
  ['- use ` here [a](docs/a.md)\n- and ` there', ['docs/a.md']],
  ['x ` y\n# h [a](docs/a.md)\nz ` w', ['docs/a.md']],
  [`<!--\n${FENCE}\n-->\n[a](docs/a.md)`, ['docs/a.md']],
  [`> ${FENCE}\n> code\n\n[a](docs/a.md)`, ['docs/a.md']],
  [`text\n\n    ${FENCE}\n\n[a](docs/a.md)`, ['docs/a.md']],
  ['\\<!-- [a](docs/a.md) -->', ['docs/a.md']],
  [`a \` stray\n${FENCE}sh\necho \`x\` [a](gone.md)\n${FENCE}\n[b](docs/a.md)`, ['docs/a.md']],
  ['a ` stray\n~~~\necho `x` [a](gone.md)\n~~~\n[b](docs/a.md)', ['docs/a.md']],
  ['[a](docs/a.md (t \\) t))', ['docs/a.md']],
  ['| a ` | [a](docs/a.md) |\n| --- | --- |\n| b ` | c |', ['docs/a.md']],
  [`${FENCE}\n<!--\n${FENCE}\n[a](docs/a.md)\n\n-->`, ['docs/a.md']],
  ['[a](tel:+123) [b](https://x.y/z) [c](//x.y/z) [d](#top) [e](magnet://agent/x)', []],
];

test('relativeLinkTargets reads the links a Markdown renderer would follow', () => {
  for (const [markdown, targets] of LINK_CASES) {
    assert.deepEqual(
      relativeLinkTargets(markdown).map((link) => link.target),
      targets,
      markdown,
    );
  }
});

function withTree(files, run) {
  const root = mkdtempSync(path.join(tmpdir(), 'docs-drift-'));
  try {
    for (const [name, text] of Object.entries(files)) {
      mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
      writeFileSync(path.join(root, name), text);
    }
    run(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test('checkRelativeLinks reports only targets that do not exist', () => {
  const files = {
    'README.md': '[ok](docs/has%20space.md) [root](/docs/has%20space.md) [bad](docs/gone.md)',
    'docs/has space.md': '[up](../README.md) [bad](./missing.md)',
  };
  withTree(files, (root) => {
    assert.deepEqual(checkRelativeLinks(root), [
      'README.md -> broken link (docs/gone.md)',
      'docs/has space.md -> broken link (./missing.md)',
    ]);
  });
});

test('service counts, missing READMEs and the toolchain version are reported as drift', () => {
  const files = {
    'README.md': '9 TypeScript, 9 Rust. Rust 1.0.0.',
    'rust-toolchain.toml': '[toolchain]\nchannel = "1.99.0"\n',
    'services/one/package.json': '{}',
  };
  withTree(files, (root) => {
    assert.deepEqual(checkServiceCounts(root), [
      'README.md service counts drifted: expected "1 TypeScript, 0 Rust"',
      'services/one/README.md is missing',
    ]);
    assert.deepEqual(checkRustToolchainMention(root), [
      'README.md does not mention rust-toolchain.toml channel 1.99.0',
    ]);
  });
});

test('changedFiles ignores what the base gained since the branch and includes untracked files', () => {
  withTree({ 'kept.txt': 'x', '.gitignore': 'ignored.txt\n' }, (root) => {
    const git = (...args) => {
      const identity = ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false'];
      const res = spawnSync('git', [...identity, ...args], { cwd: root, encoding: 'utf8' });
      assert.equal(res.status, 0, res.stderr);
    };
    const commit = (name) => {
      writeFileSync(path.join(root, name), 'x');
      git('add', '.');
      git('commit', '-qm', name);
    };
    git('init', '-q', '-b', 'main');
    commit('base.txt');
    git('checkout', '-qb', 'feature');
    commit('mine.txt');
    git('checkout', '-q', 'main');
    commit('theirs.txt');
    git('checkout', '-q', 'feature');
    writeFileSync(path.join(root, 'kept.txt'), 'edited');
    writeFileSync(path.join(root, 'new ü.txt'), 'x');
    writeFileSync(path.join(root, 'ignored.txt'), 'x');
    assert.deepEqual(changedFiles('main', root), ['kept.txt', 'mine.txt', 'new ü.txt']);
    assert.throws(() => changedFiles('no-such-ref', root), /git diff .* failed/);
  });
});

test('every mapped doc exists and room, routine, setup and gate files map to their page', () => {
  const root = fileURLToPath(new URL('..', import.meta.url));
  const targets = DOC_MAPPINGS.flatMap((rule) => rule.docs);
  assert.deepEqual(
    targets.filter((doc) => !existsSync(path.join(root, doc))),
    [],
  );
  const expected = {
    'services/platform-api/src/rooms.ts': 'docs/architecture/group-rooms.md',
    'services/agent-worker/src/rooms/post.ts': 'docs/architecture/group-rooms.md',
    'services/platform-api/src/routines.ts': 'docs/architecture/routines.md',
    'services/agent-worker/src/routines/executor.ts': 'docs/architecture/routines.md',
    'packages/api-contract/src/setups.ts': 'docs/design/native-development.md',
    'packages/api-contract/src/agent-templates.ts': 'docs/reference/api.md',
    'apps/web-app/src/theme.css': 'docs/design/identity.md',
    'scripts/gate-verify.mjs': 'docs/conventions/merge-gate.md',
  };
  for (const [file, doc] of Object.entries(expected)) {
    assert.ok(suggestDocsForChangedFiles([file]).includes(doc), file);
  }
});
