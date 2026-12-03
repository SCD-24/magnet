import assert from 'node:assert/strict';
import console from 'node:console';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import process from 'node:process';
import { duplexPair } from 'node:stream';
import { describe, test } from 'node:test';
import tls from 'node:tls';
import { fileURLToPath } from 'node:url';
import {
  UsageError,
  formatLine,
  groupKind,
  isHybrid,
  parseArgs,
  parseTarget,
  probe,
  run,
} from './pq-probe.mjs';

// scripts/pq-probe.mjs: prints the TLS group a server negotiates with Node as the client. These tests
// need no network. The refused-connection test connects to 127.0.0.1:1 and expects no listener. The handshake runs in memory (duplexPair) with the existing
// service-kit test certificate (CN test-server, SAN localhost), so no new key is added to the repo.
const here = dirname(fileURLToPath(import.meta.url));
const fixtures = join(here, '../packages/service-kit/src/__fixtures__');
const CA = join(fixtures, 'test-ca.crt');
const SERVER_CERT = readFileSync(join(fixtures, 'test-server.crt'));
const SERVER_KEY = readFileSync(join(fixtures, 'test-server.key'));

const [OPENSSL_MAJOR, OPENSSL_MINOR] = process.versions.openssl.split('.').map(Number);
// ML-KEM groups arrived in OpenSSL 3.5.
const HAS_MLKEM = OPENSSL_MAJOR > 3 || (OPENSSL_MAJOR === 3 && OPENSSL_MINOR >= 5);

describe('parseTarget', () => {
  test('splits host and port, with a bracketed IPv6 address', () => {
    assert.deepEqual(parseTarget('api.example.com:443'), { host: 'api.example.com', port: 443 });
    assert.deepEqual(parseTarget('[::1]:8443'), { host: '::1', port: 8443 });
  });

  test('refuses a missing port, a bad port and an unbracketed IPv6 address', () => {
    for (const bad of ['example.com', 'example.com:0', 'example.com:70000', ':443', '::1:443'])
      assert.throws(() => parseTarget(bad), UsageError, bad);
  });
});

describe('parseArgs', () => {
  test('reads targets and every option', () => {
    const options = parseArgs([
      '--servername',
      'magnet.test',
      '--ca',
      'ca.pem',
      '--cert',
      'c.pem',
      '--key',
      'k.pem',
      '--require-hybrid',
      'a.test:443',
      'b.test:8443',
    ]);
    assert.deepEqual(options.targets, [
      { host: 'a.test', port: 443 },
      { host: 'b.test', port: 8443 },
    ]);
    assert.equal(options.servername, 'magnet.test');
    assert.equal(options.ca, 'ca.pem');
    assert.equal(options.cert, 'c.pem');
    assert.equal(options.key, 'k.pem');
    assert.equal(options.requireHybrid, true);
  });

  test('refuses no target, an unknown flag, a flag without value, and --cert without --key', () => {
    assert.throws(() => parseArgs([]), /at least one/);
    assert.throws(() => parseArgs(['--nope', 'a.test:443']), /unknown option/);
    assert.throws(() => parseArgs(['a.test:443', '--ca']), /needs a value/);
    assert.throws(() => parseArgs(['a.test:443', '--ca', '--require-hybrid']), /needs a value/);
    assert.throws(() => parseArgs(['--cert', 'c.pem', 'a.test:443']), /go together/);
  });

  test('--help needs no target', () => {
    assert.equal(parseArgs(['--help']).help, true);
  });
});

describe('isHybrid', () => {
  test('goes by the name and not by the type', () => {
    assert.equal(isHybrid({ type: 'TLSGroup', name: 'X25519MLKEM768' }), true);
    assert.equal(isHybrid({ type: 'ECDH', name: 'SecP256r1MLKEM768' }), true);
    assert.equal(isHybrid({ type: 'ECDH', name: 'X25519', size: 253 }), false);
    assert.equal(isHybrid({ type: 'TLSGroup', name: 'secp384r1' }), false);
  });

  test('is false when there is no key info', () => {
    for (const none of [undefined, null, {}, { name: 5 }]) assert.equal(isHybrid(none), false);
  });

  test('does not call a name hybrid just because it contains MLKEM', () => {
    for (const name of ['MLKEM768', 'X25519MLKEM768-extra', 'notMLKEM', 'x25519mlkem512'])
      assert.equal(isHybrid({ name }), false, name);
  });
});

describe('groupKind', () => {
  test('labels known hybrids and known classical groups, and nothing else', () => {
    for (const name of ['X25519MLKEM768', 'SecP256r1MLKEM768', 'SecP384r1MLKEM1024'])
      assert.equal(groupKind(name), 'hybrid', name);
    for (const name of ['X25519', 'prime256v1', 'secp384r1', 'ffdhe2048'])
      assert.equal(groupKind(name), 'classical', name);
    for (const name of ['MLKEM768', 'somenewgroup', 'unknown', undefined, 5])
      assert.equal(groupKind(name), 'other', String(name));
  });
});

describe('formatLine', () => {
  const target = { host: 'api.example.com', port: 443 };

  test('prints host, port, protocol, group and signature on one line', () => {
    const negotiated = {
      protocol: 'TLSv1.3',
      group: 'X25519MLKEM768',
      hybrid: true,
      signature: 'ecdsa-with-SHA256',
    };
    assert.equal(
      formatLine({ target, ok: true, negotiated }),
      'api.example.com:443 protocol=TLSv1.3 group=X25519MLKEM768 (hybrid) certificate-signature=ecdsa-with-SHA256',
    );
    assert.match(
      formatLine({
        target,
        ok: true,
        negotiated: { ...negotiated, group: 'X25519', hybrid: false },
      }),
      /group=X25519 \(classical\)/,
    );
  });

  test('prints the raw group name, with no label, for a group that is neither hybrid nor classical', () => {
    const negotiated = { protocol: 'TLSv1.3', group: 'MLKEM768', hybrid: false, signature: 'x' };
    assert.equal(
      formatLine({ target, ok: true, negotiated }),
      'api.example.com:443 protocol=TLSv1.3 group=MLKEM768 certificate-signature=x',
    );
  });

  test('prints a failure on one line and brackets an IPv6 host', () => {
    assert.equal(
      formatLine({ target: { host: '::1', port: 8443 }, ok: false, error: 'ECONNREFUSED' }),
      '[::1]:8443 FAILED ECONNREFUSED',
    );
  });
});

/**
 * Runs the probe against an in-memory TLS server.
 * @param {import('node:tls').TlsOptions} serverOptions - extra server options (for example ecdhCurve).
 * @returns {ReturnType<typeof probe>} the probe result.
 */
async function handshake(serverOptions = {}) {
  const [clientSide, serverSide] = duplexPair();
  const server = new tls.TLSSocket(serverSide, {
    isServer: true,
    cert: SERVER_CERT,
    key: SERVER_KEY,
    ...serverOptions,
  });
  server.on('error', () => {});
  const result = await probe({ host: 'localhost', port: 1 }, { ca: CA }, { socket: clientSide });
  server.destroy();
  return result;
}

describe('probe, in-memory handshake', () => {
  test('reports protocol, group and certificate signature with Node defaults on both sides', async () => {
    const result = await handshake();
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.negotiated.protocol, 'TLSv1.3');
    assert.equal(result.negotiated.signature, 'sha256WithRSAEncryption');
    assert.equal(result.negotiated.hybrid, result.negotiated.group.includes('MLKEM'));
  });

  test(
    'reports hybrid when both sides offer X25519MLKEM768 (OpenSSL 3.5 or newer)',
    { skip: !HAS_MLKEM && `OpenSSL ${process.versions.openssl} has no ML-KEM` },
    async () => {
      const result = await handshake({ ecdhCurve: 'X25519MLKEM768:X25519' });
      assert.equal(result.ok, true, JSON.stringify(result));
      assert.equal(result.negotiated.group, 'X25519MLKEM768');
      assert.equal(result.negotiated.hybrid, true);
    },
  );

  test('reports classical when the server only offers X25519', async () => {
    const result = await handshake({ ecdhCurve: 'X25519' });
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.negotiated.group, 'X25519');
    assert.equal(result.negotiated.hybrid, false);
  });

  test('reports a failure, not a throw, when the certificate name does not match', async () => {
    const [clientSide, serverSide] = duplexPair();
    const server = new tls.TLSSocket(serverSide, {
      isServer: true,
      cert: SERVER_CERT,
      key: SERVER_KEY,
    });
    server.on('error', () => {});
    const result = await probe(
      { host: 'localhost', port: 1 },
      { ca: CA, servername: 'wrong.example' },
      { socket: clientSide },
    );
    server.destroy();
    assert.equal(result.ok, false);
    assert.match(formatLine(result), /FAILED ERR_TLS_CERT_ALTNAME_INVALID/);
  });
});

/**
 * Runs the whole command line, with the output captured.
 * @param {import('node:test').TestContext} t - test context, for the console mock.
 * @param {string[]} args - arguments after the script path.
 * @returns {Promise<{ code: number, lines: string[] }>} exit code and the lines printed.
 */
async function runCaptured(t, args) {
  const log = t.mock.method(console, 'log', () => {});
  const code = await run(args);
  return { code, lines: log.mock.calls.map((call) => call.arguments.join(' ')) };
}

describe('run, exit code when a target fails (without --require-hybrid)', () => {
  test('exits 2 when the connection is refused', async (t) => {
    // Port 1 (tcpmux) has no listener on a normal host, so the connection is refused.
    const { code, lines } = await runCaptured(t, ['127.0.0.1:1']);
    assert.match(lines.join('\n'), /FAILED ECONNREFUSED/);
    assert.equal(code, 2);
  });

  test('exits 2 when the --ca file does not exist', async (t) => {
    const { code, lines } = await runCaptured(t, ['--ca', '/nonexistent/ca.pem', 'localhost:1']);
    assert.match(lines.join('\n'), /FAILED ENOENT/);
    assert.equal(code, 2);
  });

  test('exits 2 when --cert and --key are not PEM, and never prints the key file', async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'pq-probe-'));
    try {
      const bad = join(dir, 'bad.pem');
      writeFileSync(bad, 'SECRET-NOT-PEM\n');
      const { code, lines } = await runCaptured(t, ['--cert', bad, '--key', bad, 'localhost:1']);
      assert.match(lines.join('\n'), /FAILED /);
      assert.doesNotMatch(lines.join('\n'), /SECRET-NOT-PEM/);
      assert.equal(code, 2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('still exits 1 for a usage error and 0 for --help', async (t) => {
    t.mock.method(console, 'error', () => {});
    assert.equal((await runCaptured(t, [])).code, 1);
    assert.equal((await runCaptured(t, ['--help'])).code, 0);
  });
});
