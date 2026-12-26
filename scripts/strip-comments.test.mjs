import assert from 'node:assert/strict';
import { test } from 'node:test';
import ts from 'typescript';
import { isExcluded } from './no-comments/allowlist.mjs';
import { strip, violations } from './no-comments/strip.mjs';

const kept = (path, text) => {
  assert.deepEqual(violations(path, text), [], `expected no violations in ${path}`);
  assert.equal(strip(path, text), text);
};

const removed = (path, text, expected) => {
  assert.notDeepEqual(violations(path, text), []);
  assert.equal(strip(path, text), expected);
  assert.deepEqual(violations(path, strip(path, text)), []);
};

test('ts: line, block and jsdoc comments are removed', () => {
  removed('a.ts', 'const a = 1; // note\n', 'const a = 1;\n');
  removed('a.ts', '/** Doc. */\nexport const a = 1;\n', 'export const a = 1;\n');
  removed('a.ts', 'const a = /* x */ 1;\n', 'const a = 1;\n');
  removed('a.ts', 'a();\n\n// one\n// two\n\nb();\n', 'a();\n\nb();\n');
});

test('ts: allowlist keeps functional comments', () => {
  kept('a.ts', '#!/usr/bin/env node\nconst a = 1;\n');
  kept('a.ts', '// eslint-disable-next-line no-console\nconsole.log(1);\n');
  kept('a.ts', '/* eslint-disable @typescript-eslint/no-explicit-any */\nconst a = 1;\n');
  kept('a.ts', 'const a = 1; // eslint-disable-line no-console\n');
  kept('a.ts', '// @ts-expect-error TS7016\nimport x from "x";\n');
  kept('a.ts', '/// <reference types="vite/client" />\n');
  kept('a.ts', '/* global process, console */\nconst a = 1;\n');
  kept('a.ts', '/** @jest-environment node */\nconst a = 1;\n');
  kept('a.ts', 'const a = /* @__PURE__ */ f();\n');
  kept('a.ts', '// prettier-ignore\nconst a  =  1;\n');
});

test('ts: license and provenance header before the first code is kept', () => {
  kept('a.ts', '// Adapted from X (MIT, Copyright (c) 2026 Y)\n// more\nconst a = 1;\n');
  removed('a.ts', 'const a = 1;\n// Copyright later\n', 'const a = 1;\n');
});

test('ts: a directive inside a removed group stays while its neighbours go', () => {
  removed(
    'a.ts',
    '// why\n// eslint-disable-next-line no-console\nconsole.log(1);\n',
    '// eslint-disable-next-line no-console\nconsole.log(1);\n',
  );
});

test('ts: comment markers inside literals are not comments', () => {
  kept('a.ts', 'const u = "http://example.com";\n');
  kept('a.ts', "const u = 'a // b';\n");
  kept('a.ts', 'const u = `a // ${b} /* c */`;\n');
  kept('a.ts', 'const r = /\\/\\//;\n');
  kept('a.ts', 'const r = /[/*]/;\n');
  kept('a.tsx', 'const x = <p>see http://x // not a comment</p>;\n');
  kept('a.tsx', 'const x = <a href="//cdn">/* text */</a>;\n');
  kept('a.ts', 'const t = `${"//"} ${`inner // ${1}`}`;\n');
});

test('ts: jsx comment braces are removed with the comment', () => {
  removed(
    'a.tsx',
    'const x = (\n  <div>\n    {/* note */}\n    <b />\n  </div>\n);\n',
    'const x = (\n  <div>\n    <b />\n  </div>\n);\n',
  );
  kept('a.tsx', 'const x = <div>{/* eslint-disable-next-line */}<b /></div>;\n');
});

test('rust: line, doc and nested block comments are removed', () => {
  removed('a.rs', '/// Doc.\nfn a() {}\n', 'fn a() {}\n');
  removed('a.rs', '//! Crate doc.\nfn a() {}\n', 'fn a() {}\n');
  removed('a.rs', 'fn a() { /* x /* y */ z */ }\n', 'fn a() { }\n');
  removed('a.rs', 'fn a() {} // trailing\n', 'fn a() {}\n');
});

test('rust: literals, raw strings and chars are not comments', () => {
  kept('a.rs', 'const A: &str = "http://x // y";\n');
  kept('a.rs', 'const A: &str = r#"//"#;\n');
  kept('a.rs', 'const A: &str = r##"a "# // b"##;\n');
  kept('a.rs', "const A: char = '/';\n");
  kept('a.rs', "const A: char = '\\'';\nconst B: &str = \"//\";\n");
  kept('a.rs', "fn f<'a>(x: &'a str) -> &'a str { x } // no\n".replace(' // no', ''));
  kept('a.rs', 'const A: &[u8] = b"//";\nconst B: &[u8] = br#"/*"#;\n');
});

test('rust: only a SAFETY comment directly above unsafe is kept', () => {
  kept('a.rs', 'fn f() {\n    // SAFETY: valid pointer.\n    unsafe { g() };\n}\n');
  kept(
    'a.rs',
    'fn f() {\n    // SAFETY: valid.\n    // still valid.\n    let x = unsafe { g() };\n}\n',
  );
  removed(
    'a.rs',
    'fn f() {\n    // SAFETY: valid.\n    let x = 1;\n}\n',
    'fn f() {\n    let x = 1;\n}\n',
  );
  removed('a.rs', '// SAFETY: fine\nfn f() {}\n', 'fn f() {}\n');
});

test('rust: a SAFETY comment is kept when rustfmt wraps the statement that holds the unsafe block', () => {
  kept(
    'a.rs',
    'fn f() {\n    // SAFETY: the pointer and length describe the tail.\n    let n =\n        unsafe { g(p, len) };\n}\n',
  );
  kept(
    'a.rs',
    'fn f() {\n    // SAFETY: `path` is a valid NUL-terminated string.\n    let fd =\n        owned(unsafe { g(p) })?;\n}\n',
  );
  removed(
    'a.rs',
    'fn f() {\n    // SAFETY: stale.\n    let a = 1;\n    let b = unsafe { g() };\n}\n',
    'fn f() {\n    let a = 1;\n    let b = unsafe { g() };\n}\n',
  );
  removed(
    'a.rs',
    'fn f() {\n    // SAFETY: stale.\n    if x {\n        unsafe { g() };\n    }\n}\n',
    'fn f() {\n    if x {\n        unsafe { g() };\n    }\n}\n',
  );
});

test('ts: MIT-MAGIC-COOKIE-1 is not a license, a real MIT mention still is', () => {
  removed('a.sh', '#!/bin/sh\n# Uses MIT-MAGIC-COOKIE-1 for X auth.\nx=1\n', '#!/bin/sh\nx=1\n');
  removed('a.ts', '// Xauth MIT-MAGIC-COOKIE-1\nconst a = 1;\n', 'const a = 1;\n');
  kept('a.ts', '// Licensed MIT\nconst a = 1;\n');
  kept('a.ts', '// SPDX-License-Identifier: MIT\nconst a = 1;\n');
});

test('rust: a plain comment above a SAFETY comment is removed, the SAFETY comment stays', () => {
  removed(
    'a.rs',
    'fn f() {\n    // note\n    // SAFETY: valid.\n    unsafe { g() };\n}\n',
    'fn f() {\n    // SAFETY: valid.\n    unsafe { g() };\n}\n',
  );
});

test('sql: line and nested block comments are removed', () => {
  removed('a.sql', '-- header\nSELECT 1; -- tail\n', 'SELECT 1;\n');
  removed('a.sql', 'SELECT /* a /* b */ c */ 1;\n', 'SELECT 1;\n');
});

test('sql: dashes inside strings and dollar quotes are data', () => {
  kept('a.sql', "SELECT '-- not a comment';\n");
  kept('a.sql', "SELECT 'it''s -- still';\n");
  kept('a.sql', "SELECT E'a\\' -- b';\n");
  kept(
    'a.sql',
    "DO $$ BEGIN\n  RAISE NOTICE 'x'; -- $$ inside quotes? no\nEND $$;\n".replace(
      ' -- $$ inside quotes? no',
      '',
    ),
  );
  kept('a.sql', 'SELECT $$ -- $$;\n');
  kept('a.sql', 'SELECT $body$ -- x $$ /* y */ $body$;\n');
  kept('a.sql', 'SELECT "col--name" FROM t;\n');
  removed('a.sql', 'SELECT $$ -- kept $$; -- gone\n', 'SELECT $$ -- kept $$;\n');
});

test('sql: comments inside plpgsql and sql dollar bodies are removed', () => {
  removed(
    'a.sql',
    'CREATE FUNCTION f() RETURNS int LANGUAGE plpgsql AS $$\nBEGIN\n  -- note\n  RETURN 1; -- tail\nEND\n$$;\n',
    'CREATE FUNCTION f() RETURNS int LANGUAGE plpgsql AS $$\nBEGIN\n  RETURN 1;\nEND\n$$;\n',
  );
  removed(
    'a.sql',
    'CREATE FUNCTION f() RETURNS int AS $fn$\nBEGIN\n  /* a /* b */ c */\n  RETURN 1;\nEND\n$fn$ LANGUAGE plpgsql;\n',
    'CREATE FUNCTION f() RETURNS int AS $fn$\nBEGIN\n  RETURN 1;\nEND\n$fn$ LANGUAGE plpgsql;\n',
  );
  removed(
    'a.sql',
    'CREATE FUNCTION f() RETURNS int AS $$\n  SELECT 1 -- one\n$$ LANGUAGE sql;\n',
    'CREATE FUNCTION f() RETURNS int AS $$\n  SELECT 1\n$$ LANGUAGE sql;\n',
  );
  removed(
    'a.sql',
    'DO $$ BEGIN\n  -- note\n  PERFORM 1;\nEND $$;\n',
    'DO $$ BEGIN\n  PERFORM 1;\nEND $$;\n',
  );
  removed(
    'a.sql',
    'DO LANGUAGE plpgsql $x$ BEGIN\n  PERFORM 1; -- n\nEND $x$;\n',
    'DO LANGUAGE plpgsql $x$ BEGIN\n  PERFORM 1;\nEND $x$;\n',
  );
  removed(
    'a.sql',
    'CREATE FUNCTION f() RETURNS int LANGUAGE PLPGSQL AS $$ BEGIN\n  RETURN 1; -- n\nEND $$; -- after\n',
    'CREATE FUNCTION f() RETURNS int LANGUAGE PLPGSQL AS $$ BEGIN\n  RETURN 1;\nEND $$;\n',
  );
});

test('sql: dashes in strings and nested dollar quotes inside a body are data', () => {
  kept(
    'a.sql',
    "DO $$ BEGIN\n  RAISE NOTICE 'a -- b';\n  RAISE NOTICE E'it\\'s -- c';\n  RAISE NOTICE 'it''s -- d';\nEND $$;\n",
  );
  kept('a.sql', 'DO $$ BEGIN\n  EXECUTE $q$ SELECT 1 -- sql text $q$;\nEND $$;\n');
  kept('a.sql', 'DO $$ BEGIN\n  PERFORM "col--name";\nEND $$;\n');
  removed(
    'a.sql',
    "DO $$ BEGIN\n  EXECUTE $q$ SELECT '--' $q$; -- gone\nEND $$;\n",
    "DO $$ BEGIN\n  EXECUTE $q$ SELECT '--' $q$;\nEND $$;\n",
  );
});

test('sql: dollar quotes that are not plpgsql or sql code are data', () => {
  kept('a.sql', 'CREATE FUNCTION f() RETURNS int AS $$ -- c $$ LANGUAGE c;\n');
  kept('a.sql', 'CREATE FUNCTION f() RETURNS int AS $$ -- x $$;\n');
  kept('a.sql', 'UPDATE t SET d = $d$a -- b$d$;\n');
  kept('a.sql', 'UPDATE t SET j = $json$ {"a": "-- b"} $json$ WHERE x = \'AS\';\n');
  kept('a.sql', 'SELECT $$ -- text $$ AS x;\n');
  kept('a.sql', 'CREATE FUNCTION f() RETURNS int LANGUAGE c AS $$ -- x $$;\n');
});

test('shell: comments are removed, shebang and directives stay', () => {
  removed('a.sh', '#!/bin/sh\n# note\necho hi # tail\n', '#!/bin/sh\necho hi\n');
  kept('a.sh', '#!/usr/bin/env bash\n# shellcheck disable=SC2034\nA=1\n');
  kept('a.sh', '# syntax=docker/dockerfile:1\nA=1\n');
});

test('shell: hash inside words, strings, expansions and heredocs is not a comment', () => {
  kept('a.sh', 'echo "a # b"\necho \'a # b\'\necho a#b\n');
  kept('a.sh', 'echo "${#arr[@]}" $# ${x#prefix} ${x##*/}\n');
  kept('a.sh', 'cat <<EOF\n# generated line\nEOF\n');
  kept('a.sh', "cat <<'EOF'\n# literal $x\nEOF\n");
  kept('a.sh', 'cat <<-EOF\n\t# indented\n\tEOF\n');
  kept('a.sh', 'x=$(echo "#")\ny=`echo \'#\'`\n');
  removed('a.sh', 'cat <<EOF\n# kept\nEOF\n# gone\n', 'cat <<EOF\n# kept\nEOF\n');
  kept('a.sh', 'printf "%s\\n" "# Agent computer size"\n');
});

test('shell: the header read by --help through sed is kept', () => {
  const script =
    "#!/usr/bin/env bash\n# Usage: x\n# More.\nset -euo pipefail\n# gone\ncase $1 in -h) sed -n '2,/^set -euo/p' \"${BASH_SOURCE[0]}\" | sed '$d'; exit 0 ;; esac\n";
  removed(
    'a.sh',
    script,
    "#!/usr/bin/env bash\n# Usage: x\n# More.\nset -euo pipefail\ncase $1 in -h) sed -n '2,/^set -euo/p' \"${BASH_SOURCE[0]}\" | sed '$d'; exit 0 ;; esac\n",
  );
});

test('go: line and block comments are removed, directives and strings stay', () => {
  removed('a.go', 'package main\n\n// Doc.\nfunc main() {}\n', 'package main\n\nfunc main() {}\n');
  kept('a.go', 'package main\n\nvar a = "http://x"\nvar b = `// raw`\nvar c = \'/\'\n');
  kept('a.go', '//go:build linux\n\npackage main\n');
});

test('go: only the 3-line attribution block of infra/temporal-server/main.go is kept', () => {
  const header = [
    '// Magnet Temporal server: the start-up of go.temporal.io/server v1.32.3 cmd/server/main.go (MIT, Copyright (c)',
    "// 2025 Temporal Technologies Inc.) with one change: the frontend authorizer and claim mapper are Magnet's",
    '// (package authz, #946) instead of the ones chosen by the `global.authorization` config block.',
  ].join('\n');
  const path = 'infra/temporal-server/main.go';
  const body = 'package main\n\nimport (\n\t_ "a/mysql" // needed to load mysql plugin\n)\n';
  const bodyStripped = 'package main\n\nimport (\n\t_ "a/mysql"\n)\n';
  kept(path, `${header}\n${bodyStripped}`);
  removed(
    path,
    `${header}\n// Keep in step with the pinned version.\n${body}`,
    `${header}\n${bodyStripped}`,
  );
  removed(
    path,
    `${header}\n${body}\n// Magnet (#946): note\nfunc f() {}\n`,
    `${header}\n${bodyStripped}\nfunc f() {}\n`,
  );
  kept(path, `${header} extra\n${bodyStripped}`);
  kept(path, `// stale header (MIT, Copyright (c) X)\n${bodyStripped}`);
  kept('other/main.go', `${header}\n// Keep in step.\n${bodyStripped}`);
});

test('dockerfile: comment lines are removed, parser directives and heredoc bodies stay', () => {
  removed(
    'Dockerfile',
    '# syntax=docker/dockerfile:1\n# note\nFROM a\n',
    '# syntax=docker/dockerfile:1\nFROM a\n',
  );
  removed('x/node.Dockerfile', 'FROM a\n  # note\nRUN b\n', 'FROM a\nRUN b\n');
  removed('Dockerfile', 'FROM a\nRUN b \\\n  # inner\n  && c\n', 'FROM a\nRUN b \\\n  && c\n');
  kept('Dockerfile', '# escape=`\n# check=skip=all\nFROM a\nRUN b `\n  && c\n');
  kept('Dockerfile', 'FROM a\nRUN echo hi # shell part\n');
  kept('Dockerfile', "FROM a\nCOPY <<'EOF' /f\n# data\nEOF\nRUN b\n");
  kept('Dockerfile', "FROM a\nCOPY --chmod=0755 <<-'E' /f\n\t# data\n\tE\nRUN b\n");
  removed(
    'Dockerfile',
    "FROM a\nCOPY <<'EOF' /f\n# data\nEOF\n# gone\nRUN b\n",
    "FROM a\nCOPY <<'EOF' /f\n# data\nEOF\nRUN b\n",
  );
  removed('Dockerfile', 'FROM a\n# late\n# syntax=docker/dockerfile:1\n', 'FROM a\n');
});

test('dockerignore: comment lines are removed, patterns stay', () => {
  removed('.dockerignore', '# note\nnode_modules\n#x\ntarget\n', 'node_modules\ntarget\n');
  removed('deploy/docker/a.Dockerfile.dockerignore', '# why\n**\n!src\n', '**\n!src\n');
  kept('a.dockerignore', '\\#literal\n*.log\n');
});

test('hcl: #, // and block comments are removed from .tf, .hcl and .tfvars', () => {
  removed('a.tf', '# note\nresource "a" "b" {}\n', 'resource "a" "b" {}\n');
  removed('a.tf', 'a = 1 // note\nb = 2\n', 'a = 1\nb = 2\n');
  removed('a.hcl', 'a = 1\n/* x\n y */\nb = 2\n', 'a = 1\nb = 2\n');
  removed('x/terraform.tfvars', '# plan = ""\nname = "a"\n', 'name = "a"\n');
  removed('a.tf', 'a {\n  b = 1 # why\n}\n', 'a {\n  b = 1\n}\n');
});

test('hcl: comment markers inside strings, templates and heredocs stay', () => {
  kept('a.tf', 'a = "http://x/#frag"\nb = "a // b"\n');
  kept('a.tf', 'a = "x ${lookup(m, "#k", "//v")} y"\n');
  kept('a.tf', 'a = "esc \\" # still string"\n');
  kept('a.tf', 'a = "$${not_a_template} # text"\n');
  kept('a.tf', 'a = <<-EOT\n  #cloud-config\n  // data\n  /* data */\n  EOT\nb = 1\n');
  kept('a.tf', 'a = <<EOT\n# data\nEOT\n');
  removed(
    'a.tf',
    'a = <<-EOT\n  # data\n  EOT\n# gone\nb = 1\n',
    'a = <<-EOT\n  # data\n  EOT\nb = 1\n',
  );
});

test('css: block comments are removed', () => {
  removed('a.css', '/* note */\na { b: c; }\n', 'a { b: c; }\n');
  removed('a.css', 'a {\n  b: c; /* why */\n}\n', 'a {\n  b: c;\n}\n');
  removed('a.css', 'a {\n  /* x\n     y */\n  b: c;\n}\n', 'a {\n  b: c;\n}\n');
  removed('a.css', 'a { b: /* x */ c; }\n', 'a { b: c; }\n');
});

test('css: comment markers inside strings and urls stay, directives stay', () => {
  kept('a.css', 'a::after { content: "/* x */"; }\n');
  kept('a.css', "a::after { content: '/* x */'; }\n");
  kept('a.css', 'a { b: url(data:image/svg+xml;utf8,<svg>/* x */</svg>); }\n');
  kept('a.css', 'a { b: url( http://x/*y ); }\n');
  kept('a.css', '/* stylelint-disable no-descending-specificity */\na { b: c; }\n');
  kept('a.css', 'a { b: c; }\n/*# sourceMappingURL=a.css.map */\n');
  kept('a.css', '/*! keep */\na { b: c; }\n');
  kept('a.css', 'a::after { content: "\\" /* x */"; }\n');
});

test('toml: comments are removed', () => {
  removed('a.toml', '# note\n[a]\nb = 1\n', '[a]\nb = 1\n');
  removed('a.toml', '[a]\nb = 1 # why\n', '[a]\nb = 1\n');
  removed('a.toml', '[a]\n# x\n# y\nb = 1\n', '[a]\nb = 1\n');
});

test('toml: markers inside strings stay, directives stay', () => {
  kept('a.toml', '[a]\nb = "x # y"\nc = \'x # y\'\n');
  kept('a.toml', '[a]\nb = "esc \\" # still string"\n');
  kept('a.toml', '[a]\nb = """\n# data\n"""\nc = 1\n');
  kept('a.toml', "[a]\nb = '''\n# data\n'''\nc = 1\n");
  kept('a.toml', '[a]\nb = """x""" \n');
  kept('a.toml', '#:schema https://example.com/a.json\n[a]\nb = 1\n');
  removed(
    'a.toml',
    '[a]\nb = """\n# data\n"""\n# gone\nc = 1\n',
    '[a]\nb = """\n# data\n"""\nc = 1\n',
  );
  removed('a.toml', '[a]\nb = "x" # gone\n', '[a]\nb = "x"\n');
});

test('unknown extensions and excluded paths are not scanned', () => {
  assert.deepEqual(violations('a.yaml', '# comment\na: 1\n'), []);
  assert.deepEqual(violations('a.md', '<!-- c -->\n'), []);
});

test('shell: a hash after a brace inside a word is not a comment', () => {
  kept('a.sh', 'echo {#,a}\n');
  kept('a.sh', 'echo a}#b\n');
  kept('a.sh', 'echo ${a}#b\n');
  removed('a.sh', '{ # note\n  echo hi\n}\n', '{\n  echo hi\n}\n');
  removed('a.sh', 'f() { echo hi; } # note\n', 'f() { echo hi; }\n');
});

test('ts and go: removing a block comment that spans lines keeps the line break', () => {
  removed('a.ts', 'function f() {\n  return /*\n*/ 1;\n}\n', 'function f() {\n  return\n1;\n}\n');
  removed('a.ts', 'a /*\n*/ ++b;\n', 'a\n++b;\n');
  removed(
    'a.go',
    'package m\n\nfunc f() int {\n\treturn /*\n*/ 1\n}\n',
    'package m\n\nfunc f() int {\n\treturn\n1\n}\n',
  );
  removed('a.ts', 'f(a, /* one line */ b);\n', 'f(a, b);\n');
});

test('ts: stripping never changes what the compiler emits for line-break comments', () => {
  const emit = (code) =>
    ts
      .transpileModule(code, { compilerOptions: { target: 'esnext', removeComments: true } })
      .outputText.replace(/\s+/g, ' ');
  for (const code of [
    'function f() {\n  return /*\n*/ 1;\n}\n',
    'let a = 1, b = 1;\na /*\n*/ ++b;\n',
  ]) {
    assert.equal(emit(strip('a.ts', code)), emit(code));
  }
});

const jsxChildren = (code) => {
  const out = ts.transpileModule(code, {
    compilerOptions: { jsx: ts.JsxEmit.ReactJSX, target: 'esnext', removeComments: true },
    fileName: 'a.tsx',
  }).outputText;
  return out.replace(/\s+/g, ' ');
};

test('jsx: a comment between visible text keeps the braces so the rendered text is unchanged', () => {
  const inline = 'const x = <p>a{/* n */}b</p>;\n';
  removed('a.tsx', inline, 'const x = <p>a{}b</p>;\n');
  assert.equal(jsxChildren(strip('a.tsx', inline)), jsxChildren(inline));
  const lines = 'const x = <p>\n  Hello\n  {/* note */}\n  world\n</p>;\n';
  removed('a.tsx', lines, 'const x = <p>\n  Hello\n  {}\n  world\n</p>;\n');
  assert.equal(jsxChildren(strip('a.tsx', lines)), jsxChildren(lines));
});

test('jsx: a comment between elements or blank text is removed with its braces', () => {
  removed(
    'a.tsx',
    'const x = <p>\n  <b />\n  {/* note */}\n  <i />\n</p>;\n',
    'const x = <p>\n  <b />\n  <i />\n</p>;\n',
  );
});

test('shell: a left shift inside (( )) or $(( )) is not a heredoc', () => {
  removed('a.sh', '(( x = y << z ))\n# gone\nz\n# gone too\n', '(( x = y << z ))\nz\n');
  removed('a.sh', 'x=$(( 1 << 2 ))\n# gone\n', 'x=$(( 1 << 2 ))\n');
  kept('a.sh', 'cat <<EOF\n# body\nEOF\n');
});

test('ts: tool-reading comments are kept', () => {
  for (const d of [
    '// @vitest-environment jsdom\n',
    '// @jest-environment node\n',
    '/** @jsxImportSource preact */\n',
    '/* @jsx h */\n',
    '/** @jsxFrag Fragment */\n',
    '//# sourceMappingURL=a.js.map\n',
    '//# sourceURL=a.js\n',
    '// biome-ignore lint/suspicious/noExplicitAny: x\n',
    '// noinspection JSUnused\n',
  ]) {
    kept('a.ts', `const a = 1;\n${d}const b = 2;\n`);
  }
});

test('jsx: braces next to whitespace-only text without a newline keep the children unchanged (N1)', () => {
  for (const code of [
    'const x = <p><b/> {/* c */} <i/></p>;\n',
    'const x = <p><b/>\n  {/* c */} <i/></p>;\n',
    'const x = <p><b/>{/* c */}<i/></p>;\n',
    'const x = <p>{x}\n  {/* c */} {y}</p>;\n',
    'const x = <p>{/* c */} <i/></p>;\n',
  ]) {
    assert.equal(jsxChildren(strip('a.tsx', code)), jsxChildren(code), code);
    assert.deepEqual(violations('a.tsx', strip('a.tsx', code)), [], code);
  }
});

test('jsx: braces between tags are still removed when the text around them is only layout', () => {
  removed(
    'a.tsx',
    'const x = <p>\n  <b />{/* c */}\n  <i />\n</p>;\n',
    'const x = <p>\n  <b />\n  <i />\n</p>;\n',
  );
  removed('a.tsx', 'const x = <p><b />{/* c */}</p>;\n', 'const x = <p><b /></p>;\n');
});

test('shell: a hash right after a process substitution or array assignment is part of the word (N2)', () => {
  kept('a.sh', 'diff <(ls)#x\n');
  kept('a.sh', 'cat >(tee f)#x\n');
  kept('a.sh', 'a=(x y)#z\n');
  removed('a.sh', 'diff <(ls) # note\n', 'diff <(ls)\n');
  removed('a.sh', 'a=(x y) # note\n', 'a=(x y)\n');
  removed('a.sh', 'diff <(ls # inner\n) b\n', 'diff <(ls\n) b\n');
});

test('jsx: removing a comment container never adds or drops a text child (R2)', () => {
  for (const code of [
    'const x = <p><b/>{/* c */}<i/></p>;\n',
    'const x = <p>{x}{/* c */}{y}</p>;\n',
    'const x = <p>{/* c */}</p>;\n',
    'const x = <>{/* c */}</>;\n',
    'const x = <p>{/* c */}<i/></p>;\n',
    'const x = <p>{x}{/* c */}</p>;\n',
    'const x = <p><b>x</b> {/* c */}\n<i>y</i></p>;\n',
  ]) {
    const out = strip('a.tsx', code);
    assert.deepEqual(violations('a.tsx', out), [], code);
    assert.equal(jsxChildren(out), jsxChildren(code), code);
  }
});

test('go: only a line feed is a newline, so other terminators in a comment add no break', () => {
  for (const terminator of ['\r', '\u2028', '\u2029']) {
    removed(
      'a.go',
      `package m\n\nfunc g() (err error) {\n\treturn /*${terminator}*/ h()\n}\n`,
      'package m\n\nfunc g() (err error) {\n\treturn h()\n}\n',
    );
  }
  removed(
    'a.go',
    'package m\n\nfunc g() (err error) {\n\treturn /*\n*/ h()\n}\n',
    'package m\n\nfunc g() (err error) {\n\treturn\nh()\n}\n',
  );
});

test('ts: every line terminator in a removed comment keeps the statement break (R4)', () => {
  const emit = (code) =>
    ts
      .transpileModule(code, { compilerOptions: { target: 'esnext', removeComments: true } })
      .outputText.replace(/\s+/g, ' ');
  for (const code of [
    'function f(){ return /*\r*/ 1; }\n',
    'function f(){ return /*\u2028*/ 1; }\n',
    'function f(){ return /*\u2029*/ 1; }\n',
    'function f(){ return // c\u2028 1; }\n',
    'function f(){ return // c\u2029 1; }\n',
    'function f(){ return // c\r 1; }\n',
  ]) {
    const out = strip('a.ts', code);
    assert.deepEqual(violations('a.ts', out), [], JSON.stringify(code));
    assert.equal(emit(out), emit(code), JSON.stringify(code));
  }
});

test('skill source documents and connector fixtures are data and stay excluded', () => {
  assert.ok(isExcluded('packages/api-contract/src/builtin-skills/sources/engineering-skills.md'));
  assert.ok(isExcluded('packages/api-contract/src/builtin-skills/sources/testing-skills.md'));
  assert.ok(isExcluded('services/connector-runner/src/connectors/fixtures/a.ts'));
  assert.ok(
    !isExcluded('packages/api-contract/src/builtin-skills/engineering/caching-strategy.ts'),
  );
});

test('shell: a here-string is not a heredoc', () => {
  for (const word of ['"$b"', "'b'", 'b', '$b', ' "$b"']) {
    removed('a.sh', `cat <<<${word}\n# gone\nx=1\n`, `cat <<<${word}\nx=1\n`);
  }
  removed('a.sh', 'x=$(cat <<<"$b")\n# gone\n', 'x=$(cat <<<"$b")\n');
  kept('a.sh', 'cat <<<"$b"\ncat <<EOF\n# body\nEOF\n');
});
