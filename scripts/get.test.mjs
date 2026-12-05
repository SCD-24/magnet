import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';

// deploy/get.sh: download (file:// here, never the network), sha256 check, safe unpack, run install.sh.
// The tarballs are built here around a stub deploy/install.sh that records its arguments. This does not
// test GitHub, TLS or the real installer.
const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const GET = join(root, 'deploy/get.sh');
const tmpDirs = [];
after(() => {
  for (const d of tmpDirs) rmSync(d, { recursive: true, force: true });
});
const scratch = () => {
  const d = mkdtempSync(join(tmpdir(), 'magnet-get-'));
  tmpDirs.push(d);
  return d;
};
const sha = (file) => createHash('sha256').update(readFileSync(file)).digest('hex');

const STUB = `#!/usr/bin/env bash
printf '%s\\n' "$@" >"$PWD/install-args.txt"
pwd >"$PWD/install-cwd.txt"
exit "\${STUB_EXIT:-0}"
`;

/** A release tarball: top/deploy/install.sh (stub) plus extras. `mutate(treeDir)` can add bad members. */
function release({
  top = 'magnet-v1',
  withInstaller = true,
  mutate = () => {},
  tarArgs = [],
} = {}) {
  const dir = scratch();
  const tree = join(dir, 'tree', top);
  mkdirSync(join(tree, 'deploy'), { recursive: true });
  if (withInstaller) {
    writeFileSync(join(tree, 'deploy/install.sh'), STUB);
    chmodSync(join(tree, 'deploy/install.sh'), 0o644); // like an archive that lost the mode
  }
  writeFileSync(join(tree, 'README.md'), 'x');
  mutate(tree);
  const tarball = join(dir, 'release.tar.gz');
  const r = spawnSync('tar', ['-czf', tarball, '-C', join(dir, 'tree'), ...tarArgs, top], {
    encoding: 'utf8',
  });
  assert.equal(r.status, 0, r.stderr);
  return { dir, tarball, hash: sha(tarball) };
}
/** A gzip tarball built by hand, so it can hold a hardlink whose target names no member (tar(1) cannot make one). */
function rawTarball(entries) {
  const blocks = [];
  for (const { name, type = '0', linkname = '', body = '' } of entries) {
    const h = Buffer.alloc(512);
    h.write(name, 0, 100);
    h.write('0000644\0', 100);
    h.write('0000000\0', 108);
    h.write('0000000\0', 116);
    h.write(Buffer.byteLength(body).toString(8).padStart(11, '0') + '\0', 124);
    h.write('00000000000\0', 136);
    h.write('        ', 148);
    h.write(type, 156);
    h.write(linkname, 157, 100);
    h.write('ustar\0', 257);
    h.write('00', 263);
    h.write(
      [...h]
        .reduce((a, b) => a + b, 0)
        .toString(8)
        .padStart(6, '0') + '\0 ',
      148,
    );
    blocks.push(h);
    if (body)
      blocks.push(Buffer.from(body), Buffer.alloc((512 - (Buffer.byteLength(body) % 512)) % 512));
  }
  blocks.push(Buffer.alloc(1024));
  const dir = scratch();
  const tarball = join(dir, 'raw.tar.gz');
  writeFileSync(tarball, gzipSync(Buffer.concat(blocks)));
  return { dir, tarball, hash: sha(tarball) };
}
const get = (args, env = {}) =>
  spawnSync('bash', [GET, ...args], {
    encoding: 'utf8',
    env: { PATH: process.env.PATH, HOME: process.env.HOME, ...env },
    cwd: scratch(),
  });
const outDir = () => join(scratch(), 'out');

describe('deploy/get.sh', () => {
  test('is executable bash with valid syntax', () => {
    assert.equal(spawnSync('bash', ['-n', GET]).status, 0);
    const mode = spawnSync('stat', ['-c', '%a', GET], { encoding: 'utf8' }).stdout.trim();
    assert.match(mode, /^7[0-9][0-9]$/);
  });

  test('--help prints the usage and the inspect-before-running note, and runs nothing', () => {
    const r = get(['--help']);
    assert.equal(r.status, 0);
    assert.match(r.stdout, /--sha256 HEX/);
    assert.match(r.stdout, /not piped into a shell/);
    assert.doesNotMatch(r.stdout, /^set -euo/m);
  });

  test('a matching hash unpacks the release and runs install.sh with the arguments after --', () => {
    const rel = release();
    const out = outDir();
    const args = ['--domain', 'magnet.example.com', '--pull', '--image-tag', 'v1', '--name', 'A B'];
    const r = get([
      '--tag',
      'v1',
      '--sha256',
      rel.hash,
      '--file',
      rel.tarball,
      '--dir',
      out,
      '--',
      ...args,
    ]);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /sha256 ok/);
    assert.equal(readFileSync(join(out, 'install-args.txt'), 'utf8'), `${args.join('\n')}\n`);
    assert.equal(readFileSync(join(out, 'install-cwd.txt'), 'utf8').trim(), out);
    assert.ok(existsSync(join(out, 'README.md')), 'the top directory is stripped');
  });

  test('the unpacked tree is readable by other users (containers read it), the installer is executable', () => {
    const rel = release();
    const out = outDir();
    assert.equal(
      get(['--tag', 'v1', '--sha256', rel.hash, '--file', rel.tarball, '--dir', out]).status,
      0,
    );
    const mode = (p) =>
      spawnSync('stat', ['-c', '%a', join(out, p)], { encoding: 'utf8' }).stdout.trim();
    assert.match(mode('README.md'), /^6[44]4$/);
    assert.match(mode('deploy/install.sh'), /^755$/);
  });

  test('without arguments after -- it unpacks and says what to run, and does not run install.sh', () => {
    const rel = release();
    const out = outDir();
    const r = get(['--tag', 'v1', '--sha256', rel.hash, '--file', rel.tarball, '--dir', out]);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /nothing to install yet/);
    assert.ok(!existsSync(join(out, 'install-args.txt')));
  });

  test('install.sh failure is the exit code of get.sh', () => {
    const rel = release();
    const r = get(
      ['--tag', 'v1', '--sha256', rel.hash, '--file', rel.tarball, '--dir', outDir(), '--', '--x'],
      {
        STUB_EXIT: '7',
      },
    );
    assert.equal(r.status, 7);
  });

  test('an uppercase hash is accepted', () => {
    const rel = release();
    const r = get([
      '--tag',
      'v1',
      '--sha256',
      rel.hash.toUpperCase(),
      '--file',
      rel.tarball,
      '--dir',
      outDir(),
    ]);
    assert.equal(r.status, 0, r.stderr);
  });

  test('a wrong hash unpacks nothing and runs nothing', () => {
    const rel = release();
    const out = outDir();
    const r = get([
      '--tag',
      'v1',
      '--sha256',
      '0'.repeat(64),
      '--file',
      rel.tarball,
      '--dir',
      out,
      '--',
      '--x',
    ]);
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /sha256 mismatch/);
    assert.match(r.stderr, /Nothing was unpacked and nothing was run/);
    assert.ok(!existsSync(out));
  });

  test('downloads from a file:// URL; a tarball changed after the hash was taken is refused', () => {
    const rel = release();
    const out = outDir();
    const ok = get([
      '--tag',
      'v1',
      '--sha256',
      rel.hash,
      '--url',
      `file://${rel.tarball}`,
      '--dir',
      out,
    ]);
    assert.equal(ok.status, 0, ok.stderr);
    assert.match(ok.stdout, /downloading file:\/\//);
    writeFileSync(rel.tarball, Buffer.concat([readFileSync(rel.tarball), Buffer.from('x')]));
    const out2 = outDir();
    const bad = get([
      '--tag',
      'v1',
      '--sha256',
      rel.hash,
      '--url',
      `file://${rel.tarball}`,
      '--dir',
      out2,
    ]);
    assert.notEqual(bad.status, 0);
    assert.match(bad.stderr, /sha256 mismatch/);
    assert.ok(!existsSync(out2));
  });

  test('--file is copied first: swapping the original after the copy is not unpacked', () => {
    const rel = release();
    const evil = release({ mutate: (t) => writeFileSync(join(t, 'EVIL'), 'x') });
    const out = outDir();
    // A fake `cp` stands in for the moment right after the copy: it copies, then swaps the caller's file.
    const bin = join(scratch(), 'bin');
    mkdirSync(bin);
    const realCp = spawnSync('which', ['cp'], { encoding: 'utf8' }).stdout.trim();
    writeFileSync(
      join(bin, 'cp'),
      [
        '#!/bin/sh',
        realCp + ' "$@" || exit 1',
        "cat '" + evil.tarball + "' >'" + rel.tarball + "'",
        '',
      ].join('\n'),
    );
    chmodSync(join(bin, 'cp'), 0o755);
    const r = get(['--tag', 'v1', '--sha256', rel.hash, '--file', rel.tarball, '--dir', out], {
      PATH: bin + ':' + process.env.PATH,
    });
    assert.equal(sha(rel.tarball), evil.hash, 'the original was swapped');
    assert.equal(r.status, 0, r.stderr);
    assert.ok(existsSync(join(out, 'README.md')));
    assert.ok(!existsSync(join(out, 'EVIL')), 'the swapped content was not unpacked');
  });

  test('the temporary directory with the copied tarball is gone before install.sh runs', () => {
    const tmp = scratch();
    const rel = release({
      mutate: (t) =>
        writeFileSync(
          join(t, 'deploy/install.sh'),
          '#!/usr/bin/env bash\nls -A "$TMPDIR" >"$PWD/tmp-listing.txt"\n',
        ),
    });
    const out = outDir();
    const r = get(
      ['--tag', 'v1', '--sha256', rel.hash, '--file', rel.tarball, '--dir', out, '--', '--x'],
      { TMPDIR: tmp },
    );
    assert.equal(r.status, 0, r.stderr);
    assert.equal(readFileSync(join(out, 'tmp-listing.txt'), 'utf8'), '', 'work dir still there');
    assert.deepEqual(readdirSync(tmp), [], 'nothing left behind afterwards');
  });

  test('a failed run still removes the temporary directory (the EXIT trap stays)', () => {
    const tmp = scratch();
    const rel = release();
    const r = get(['--tag', 'v1', '--sha256', 'a'.repeat(64), '--file', rel.tarball], {
      TMPDIR: tmp,
    });
    assert.notEqual(r.status, 0);
    assert.deepEqual(readdirSync(tmp), []);
  });

  test('a failed download says how to use --file for a private repository', () => {
    const r = get([
      '--tag',
      'v1',
      '--sha256',
      'a'.repeat(64),
      '--url',
      'file:///nonexistent/x.tar.gz',
      '--dir',
      outDir(),
    ]);
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /download failed/);
    assert.match(r.stderr, /--file/);
  });

  test('an http:// URL is refused', () => {
    const r = get([
      '--tag',
      'v1',
      '--sha256',
      'a'.repeat(64),
      '--url',
      'http://example.com/x.tgz',
      '--dir',
      outDir(),
    ]);
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /must start with https:\/\//);
  });

  describe('refuses a bad archive after the hash matched, and runs nothing', () => {
    const cases = [
      ['no deploy/install.sh', { withInstaller: false }, /no .*deploy\/install\.sh/],
      [
        'a link that points outside',
        { mutate: (t) => symlinkSync('/etc/passwd', join(t, 'evil')) },
        /link .* outside/,
      ],
      [
        'a relative link that climbs out',
        { mutate: (t) => symlinkSync('../../x', join(t, 'evil')) },
        /link .* outside/,
      ],
      [
        'a second top-level entry',
        { mutate: () => {}, tarArgs: [] },
        null, // built separately below
      ],
    ];
    for (const [name, opts, message] of cases) {
      if (!message) continue;
      test(name, () => {
        const rel = release(opts);
        const out = outDir();
        const r = get([
          '--tag',
          'v1',
          '--sha256',
          rel.hash,
          '--file',
          rel.tarball,
          '--dir',
          out,
          '--',
          '--x',
        ]);
        assert.notEqual(r.status, 0);
        assert.match(r.stderr, message);
        assert.ok(!existsSync(join(out, 'install-args.txt')), 'install.sh ran');
      });
    }

    // The listing is checked before anything is written, so the refusal comes with nothing on disk.
    const linkCases = [
      ['a symlink to an absolute path', { type: '2', linkname: '/etc/passwd' }],
      ['a symlink that climbs out', { type: '2', linkname: 'a/../../x' }],
      ['a hardlink to an absolute path', { type: '1', linkname: '/etc/passwd' }],
      ['a hardlink that climbs out', { type: '1', linkname: '../../x' }],
    ];
    for (const [name, link] of linkCases) {
      test(name + ' is refused from the listing before anything is unpacked', () => {
        const rel = rawTarball([
          { name: 'magnet-v1/deploy/install.sh', body: STUB },
          { name: 'magnet-v1/evil', ...link },
        ]);
        const out = outDir();
        const r = get(['--tag', 'v1', '--sha256', rel.hash, '--file', rel.tarball, '--dir', out]);
        assert.notEqual(r.status, 0);
        assert.match(r.stderr, /link .* outside the directory; refusing to unpack/);
        assert.ok(!existsSync(out), 'nothing was unpacked');
      });
    }

    test('the listing is read in the C locale: an escaping hardlink is refused under a German locale', () => {
      const rel = rawTarball([
        { name: 'magnet-v1/deploy/install.sh', body: STUB },
        { name: 'magnet-v1/evil', type: '1', linkname: '../../x' },
      ]);
      // A fake tar that is "translated" unless it runs with LC_ALL=C: it prints ` Verknüpfung zu ` for ` link to `.
      const bin = join(scratch(), 'bin');
      mkdirSync(bin);
      const realTar = spawnSync('which', ['tar'], { encoding: 'utf8' }).stdout.trim();
      writeFileSync(
        join(bin, 'tar'),
        [
          '#!/bin/sh',
          'echo "tar LC_ALL=${LC_ALL:-unset} $*" >>"$FAKE_TAR_LOG"',
          'case "$LC_ALL" in C) exec ' + realTar + ' "$@" ;; esac',
          realTar + ' "$@" | sed \'s/ link to / Verknüpfung zu /\'',
          '',
        ].join('\n'),
      );
      chmodSync(join(bin, 'tar'), 0o755);
      const log = join(scratch(), 'tar.log');
      const out = outDir();
      const r = get(['--tag', 'v1', '--sha256', rel.hash, '--file', rel.tarball, '--dir', out], {
        PATH: bin + ':' + process.env.PATH,
        LANG: 'de_DE.UTF-8',
        LC_ALL: 'de_DE.UTF-8',
        FAKE_TAR_LOG: log,
      });
      assert.notEqual(r.status, 0);
      assert.match(r.stderr, /link .* outside the directory; refusing to unpack/);
      assert.ok(!existsSync(out), 'nothing was unpacked');
      const calls = readFileSync(log, 'utf8').trim().split('\n');
      assert.ok(calls.length >= 2, 'the fake tar was used');
      for (const c of calls.filter((l) => / -t/.test(l)))
        assert.match(c, /^tar LC_ALL=C /, 'listing run in the C locale: ' + c);
    });

    test('a link that stays inside the tree is accepted', () => {
      const rel = rawTarball([
        { name: 'magnet-v1/deploy/install.sh', body: STUB },
        { name: 'magnet-v1/README.md', body: 'x' },
        { name: 'magnet-v1/readme-link', type: '2', linkname: 'README.md' },
        { name: 'magnet-v1/readme-hard', type: '1', linkname: 'magnet-v1/README.md' },
      ]);
      const out = outDir();
      const r = get(['--tag', 'v1', '--sha256', rel.hash, '--file', rel.tarball, '--dir', out]);
      assert.equal(r.status, 0, r.stderr);
      assert.ok(existsSync(join(out, 'readme-link')));
    });

    test('a ../ member', () => {
      const dir = scratch();
      mkdirSync(join(dir, 'a/b'), { recursive: true });
      writeFileSync(join(dir, 'a/b/f'), 'x');
      const tarball = join(dir, 'bad.tar.gz');
      const t = spawnSync('tar', [
        '-czf',
        tarball,
        '-C',
        join(dir, 'a/b'),
        '--transform',
        's,^f,magnet/../f,',
        'f',
      ]);
      assert.equal(t.status, 0);
      const out = outDir();
      const r = get(['--tag', 'v1', '--sha256', sha(tarball), '--file', tarball, '--dir', out]);
      assert.notEqual(r.status, 0);
      assert.match(r.stderr, /absolute or '\.\.' path/);
      assert.ok(!existsSync(out));
    });

    test('an absolute member', () => {
      const dir = scratch();
      writeFileSync(join(dir, 'f'), 'x');
      const tarball = join(dir, 'abs.tar.gz');
      const t = spawnSync('tar', [
        '-czPf',
        tarball,
        '-C',
        dir,
        '--transform',
        's,^f,/tmp/magnet-abs-f,',
        'f',
      ]);
      assert.equal(t.status, 0);
      const out = outDir();
      const r = get(['--tag', 'v1', '--sha256', sha(tarball), '--file', tarball, '--dir', out]);
      assert.notEqual(r.status, 0);
      assert.match(r.stderr, /absolute or '\.\.' path/);
      assert.ok(!existsSync(out));
    });

    test('two top-level entries', () => {
      const dir = scratch();
      mkdirSync(join(dir, 't/a/deploy'), { recursive: true });
      mkdirSync(join(dir, 't/b'));
      writeFileSync(join(dir, 't/a/deploy/install.sh'), STUB);
      writeFileSync(join(dir, 't/b/f'), 'x');
      const tarball = join(dir, 'two.tar.gz');
      assert.equal(spawnSync('tar', ['-czf', tarball, '-C', join(dir, 't'), 'a', 'b']).status, 0);
      const out = outDir();
      const r = get(['--tag', 'v1', '--sha256', sha(tarball), '--file', tarball, '--dir', out]);
      assert.notEqual(r.status, 0);
      assert.match(r.stderr, /more than one top-level entry/);
      assert.ok(!existsSync(out));
    });

    test('a file that is not a tarball', () => {
      const dir = scratch();
      const f = join(dir, 'junk.tar.gz');
      writeFileSync(f, 'not a tarball');
      const r = get(['--tag', 'v1', '--sha256', sha(f), '--file', f, '--dir', outDir()]);
      assert.notEqual(r.status, 0);
      assert.match(r.stderr, /not a readable gzip tarball/);
    });
  });

  describe('argument checks', () => {
    const rel = release();
    const ok = ['--tag', 'v1', '--sha256', rel.hash, '--file', rel.tarball];
    for (const [name, args, message, status] of [
      ['no --tag', ['--sha256', rel.hash, '--file', rel.tarball], /--tag is required/, 2],
      ['no --sha256', ['--tag', 'v1', '--file', rel.tarball], /--sha256 is required/, 2],
      ['a short hash', ['--tag', 'v1', '--sha256', 'abc', '--file', rel.tarball], /64 hex/, 1],
      [
        'a non-hex hash',
        ['--tag', 'v1', '--sha256', 'g'.repeat(64), '--file', rel.tarball],
        /64 hex/,
        1,
      ],
      [
        'tag dev',
        ['--tag', 'dev', '--sha256', rel.hash, '--file', rel.tarball],
        /not a pinned release/,
        1,
      ],
      [
        'tag latest',
        ['--tag', 'latest', '--sha256', rel.hash, '--file', rel.tarball],
        /not a pinned release/,
        1,
      ],
      [
        'tag with a slash',
        ['--tag', '../x', '--sha256', rel.hash, '--file', rel.tarball],
        /not a plain tag/,
        1,
      ],
      [
        'tag with a space',
        ['--tag', 'a b', '--sha256', rel.hash, '--file', rel.tarball],
        /not a plain tag/,
        1,
      ],
      ['--url and --file together', [...ok, '--url', 'https://example.com/x'], /not both/, 2],
      ['an unknown option', [...ok, '--bogus'], /unknown option '--bogus'/, 2],
      [
        'a missing --file',
        ['--tag', 'v1', '--sha256', rel.hash, '--file', '/nonexistent'],
        /is not a file/,
        1,
      ],
    ])
      test(`refuses ${name}`, () => {
        const r = get(args);
        assert.equal(r.status, status, r.stderr);
        assert.match(r.stderr, message);
      });

    test('refuses a --dir that exists and is not empty', () => {
      const dir = scratch();
      writeFileSync(join(dir, 'keep'), 'x');
      const r = get([...ok, '--dir', dir]);
      assert.notEqual(r.status, 0);
      assert.match(r.stderr, /not an empty directory/);
      assert.equal(readFileSync(join(dir, 'keep'), 'utf8'), 'x');
    });

    test('accepts an existing empty --dir', () => {
      const r = get([...ok, '--dir', scratch()]);
      assert.equal(r.status, 0, r.stderr);
    });

    test('the default directory is ./magnet-TAG in the working directory', () => {
      const cwd = scratch();
      const r = spawnSync('bash', [GET, ...ok], {
        encoding: 'utf8',
        cwd,
        env: { PATH: process.env.PATH, HOME: process.env.HOME },
      });
      assert.equal(r.status, 0, r.stderr);
      assert.ok(existsSync(join(cwd, 'magnet-v1/deploy/install.sh')));
    });
  });

  test('the default URL names the tag and the private-repository fallback is documented in --help', () => {
    const text = readFileSync(GET, 'utf8');
    assert.match(text, /archive\/refs\/tags\/\$tag\.tar\.gz/);
    assert.match(get(['--help']).stdout, /private/);
  });
});
