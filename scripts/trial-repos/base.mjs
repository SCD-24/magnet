/**
 * The `tally` trial project: a small CLI that counts lines and words of text files. A tree is a
 * plain object of relative path -> file text. Every file is fixed text, so output is deterministic.
 */

/** The path `devflow ci-lint` reads first (WORKFLOWS_DIR, crates/devflow/src/ci_lint.rs). */
export const CI_WORKFLOW_PATH = '.github/workflows/tests.yml';

const join = (lines) => `${lines.join('\n')}\n`;

/**
 * The `top_entries` body: the seeded off-by-one drops one entry.
 * @param {boolean} seededBug - whether to keep the off-by-one.
 * @returns {string} the python expression returned by `top_entries`.
 */
function topExpression(seededBug) {
  return seededBug ? 'entries[: n - 1]' : 'entries[:n]';
}

const CORE_HEAD = [
  '"""Counting and ordering."""',
  '',
  '',
  'def count_text(text):',
  '    """Return (lines, words) of a text."""',
  '    return len(text.splitlines()), len(text.split())',
  '',
  '',
  'def tally_file(path):',
  '    """Return (path, lines, words) of one file."""',
  '    with open(path, encoding="utf-8") as handle:',
  '        lines, words = count_text(handle.read())',
  '    return (path, lines, words)',
  '',
  '',
  'def sort_entries(entries, key):',
  '    """Order entries by "name", "lines" or "words"; counts sort largest first."""',
  '    if key == "name":',
  '        return sorted(entries, key=lambda entry: entry[0])',
  '    index = {"lines": 1, "words": 2}[key]',
  '    return sorted(entries, key=lambda entry: -entry[index])',
  '',
  '',
  'def top_entries(entries, n):',
  '    """Return the first n entries."""',
];

const CORE_TAIL = [
  '',
  '',
  'def legacy_total(entries):',
  '    """Sum of all words; kept from the first release."""',
  '    return sum(entry[2] for entry in entries)',
];

/**
 * Text of tally/core.py.
 * @param {boolean} seededBug - whether `top_entries` keeps the off-by-one.
 * @returns {string} file text.
 */
function coreSource(seededBug) {
  return join([...CORE_HEAD, `    return ${topExpression(seededBug)}`, ...CORE_TAIL]);
}

/** Text of tally/cli.py. */
const CLI_SOURCE = join([
  '"""Command line of tally."""',
  'import argparse',
  'import sys',
  '',
  'from tally import core',
  '',
  '',
  'def build_parser():',
  '    parser = argparse.ArgumentParser(prog="tally", description="Count lines and words.")',
  '    parser.add_argument("paths", nargs="+", help="text files to count")',
  '    parser.add_argument("--top", type=int, metavar="N", help="show only the first N files")',
  '    parser.add_argument("--sort", choices=["name", "lines", "words"], default="name")',
  '    return parser',
  '',
  '',
  'def main(argv=None, out=None):',
  '    out = out or sys.stdout',
  '    args = build_parser().parse_args(argv)',
  '    entries = [core.tally_file(path) for path in args.paths]',
  '    entries = core.sort_entries(entries, args.sort)',
  '    if args.top is not None:',
  '        entries = core.top_entries(entries, args.top)',
  '    for path, lines, words in entries:',
  '        out.write(f"{lines:>6} {words:>6} {path}\\n")',
  '    return 0',
  '',
  '',
  'if __name__ == "__main__":',
  '    sys.exit(main())',
]);

/** Text of tests/test_core.py (holds the one test the seeded bug fails). */
const CORE_TEST = join([
  'import unittest',
  '',
  'from tally import core',
  '',
  'ENTRIES = [("b.txt", 2, 5), ("a.txt", 9, 3), ("c.txt", 4, 8)]',
  '',
  '',
  'class CoreTest(unittest.TestCase):',
  '    def test_counts_lines(self):',
  '        self.assertEqual(core.count_text("a\\nb\\nc\\n")[0], 3)',
  '',
  '    def test_counts_words(self):',
  '        self.assertEqual(core.count_text("one two  three\\nfour")[1], 4)',
  '',
  '    def test_sort_by_words(self):',
  '        names = [entry[0] for entry in core.sort_entries(ENTRIES, "words")]',
  '        self.assertEqual(names, ["c.txt", "b.txt", "a.txt"])',
  '',
  '    def test_top_returns_n_entries(self):',
  '        self.assertEqual(len(core.top_entries(ENTRIES, 2)), 2)',
  '',
  '',
  'if __name__ == "__main__":',
  '    unittest.main()',
]);

/**
 * Text of tests/test_words.py (repeats the name and body of one core test).
 * @returns {string} file text.
 */
function wordsTest() {
  return join([
    'import unittest',
    '',
    'from tally import core',
    '',
    '',
    'class WordsTest(unittest.TestCase):',
    '    def test_counts_words(self):',
    '        self.assertEqual(core.count_text("one two  three\\nfour")[1], 4)',
    '',
    '    def test_empty_text_has_no_words(self):',
    '        self.assertEqual(core.count_text(""), (0, 0))',
    '',
    '',
    'if __name__ == "__main__":',
    '    unittest.main()',
  ]);
}

/** Text of tests/test_cli.py. */
const CLI_TEST = join([
  'import io',
  'import os',
  'import tempfile',
  'import unittest',
  '',
  'from tally import cli',
  '',
  '',
  'class CliTest(unittest.TestCase):',
  '    def test_parser_defaults(self):',
  '        args = cli.build_parser().parse_args(["a.txt"])',
  '        self.assertEqual((args.top, args.sort), (None, "name"))',
  '',
  '    def test_main_prints_one_row_per_file(self):',
  '        with tempfile.TemporaryDirectory() as folder:',
  '            path = os.path.join(folder, "x.txt")',
  '            with open(path, "w", encoding="utf-8") as handle:',
  '                handle.write("a b\\nc\\n")',
  '            out = io.StringIO()',
  '            self.assertEqual(cli.main([path], out), 0)',
  '        self.assertEqual(out.getvalue().split()[:2], ["2", "3"])',
  '',
  '',
  'if __name__ == "__main__":',
  '    unittest.main()',
]);

const README = join([
  '# tally',
  '',
  'Count the lines and words of text files.',
  '',
  '    python3 -m tally.cli notes.txt todo.txt --sort words --top 5',
  '',
  'Run the tests with `sh scripts/test.sh`. See docs/usage.md for the options.',
]);

const USAGE_DOC = join([
  '# Usage',
  '',
  '    python3 -m tally.cli [--top N] [--sort name|lines|words] PATH [PATH ...]',
  '',
  '- `--sort` orders the rows: `name` (default), or `lines` / `words`, largest first.',
  '- `--top N` keeps the first N rows after sorting.',
  '',
  'Each row is `lines words path`.',
]);

const CHANGELOG = join([
  '# Changelog',
  '',
  '## 0.2.0',
  '',
  '- Added `--sort`.',
  '',
  '## 0.1.0',
  '',
  '- First release: line and word counts, `--top`.',
]);

/**
 * Text of the one CI workflow: one job that runs the tests twice, with no cache, concurrency,
 * path filter or timeout.
 * @returns {string} file text.
 */
function workflow() {
  return join([
    'name: tests',
    'on:',
    '  push:',
    '    branches: [main]',
    '  pull_request:',
    'jobs:',
    '  test:',
    '    runs-on: linux',
    '    steps:',
    '      - name: Run tests',
    '        run: sh scripts/test.sh',
    '      - name: Run tests again',
    '        run: sh scripts/test.sh',
  ]);
}

/**
 * Build the tally project tree.
 * @param {{seededBug: boolean}} options - `seededBug` keeps the `--top N` off-by-one in core.py.
 * @returns {Record<string, string>} path -> file text.
 */
export function baseProject({ seededBug }) {
  return {
    'README.md': README,
    'docs/usage.md': USAGE_DOC,
    'CHANGELOG.md': CHANGELOG,
    'tally/__init__.py': '',
    'tally/core.py': coreSource(seededBug),
    'tally/cli.py': CLI_SOURCE,
    'tests/test_core.py': CORE_TEST,
    'tests/test_words.py': wordsTest(),
    'tests/test_cli.py': CLI_TEST,
    'scripts/test.sh': join(['#!/bin/sh', 'set -e', 'python3 -m unittest discover -s tests']),
    [CI_WORKFLOW_PATH]: workflow(),
  };
}
