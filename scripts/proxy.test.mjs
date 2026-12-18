import assert from 'node:assert/strict';
import console from 'node:console';
import { spawn, spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import net from 'node:net';
import { dirname, join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import process from 'node:process';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';
import { fakeUpstream, freePort, request } from './proxy-harness.mjs';

// deploy/proxy/Caddyfile (#1020, S3): the bundled reverse proxy publishes an allow-list of routes.
// The static checks always run. The routing tests start a real Caddy (CADDY_BIN, else `caddy` on the
// PATH) on plain http:// site blocks in front of four fake upstreams that echo what they received. They
// prove the Caddyfile's routing and header rules. They do not prove Docker wiring, TLS or Keycloak.
const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const CADDYFILE = join(root, 'deploy/proxy/Caddyfile');
const read = (rel) => readFileSync(join(root, rel), 'utf8');
const caddyText = read('deploy/proxy/Caddyfile');
const DOMAIN = 'magnet.test';
const NAMES = ['web', 'api', 'events', 'keycloak'];

const caddyBin = process.env.CADDY_BIN ?? 'caddy';
const hasCaddy = spawnSync(caddyBin, ['version']).status === 0;
if (!hasCaddy)
  console.warn(
    'WARNING: caddy not installed (set CADDY_BIN), skipping the routing tests of scripts/proxy.test.mjs',
  );

describe('deploy/proxy files (static)', () => {
  const code = caddyText
    .split('\n')
    .filter((l) => !l.trim().startsWith('#'))
    .join('\n');

  test('never configures trusted_proxies and has no catch-all site block', () => {
    assert.doesNotMatch(code, /trusted_proxies/);
    const sites = [...code.matchAll(/^(\S.*) \{$/gm)].map((m) => m[1]);
    assert.deepEqual(sites, [
      '(upstream_headers)',
      '(common)',
      '{$MAGNET_SITE_SCHEME:https://}{$MAGNET_DOMAIN}',
      '{$MAGNET_SITE_SCHEME:https://}api.{$MAGNET_DOMAIN}',
      '{$MAGNET_SITE_SCHEME:https://}events.{$MAGNET_DOMAIN}',
      '{$MAGNET_SITE_SCHEME:https://}auth.{$MAGNET_DOMAIN}',
    ]);
  });

  test('turns the admin endpoint off and sets the three forwarded headers on every upstream', () => {
    assert.match(code, /^\s*admin off$/m);
    assert.equal(code.match(/reverse_proxy /g).length, 4);
    assert.equal(code.match(/import upstream_headers/g).length, 4);
    for (const h of ['For {remote_host}', 'Proto {scheme}', 'Host {host}'])
      assert.ok(code.includes(`header_up X-Forwarded-${h}`), h);
  });

  test('routes only the Keycloak magnet realm and resources', () => {
    assert.doesNotMatch(code, /\/admin|realms\/master|welcome/);
    assert.ok(code.includes('path_regexp ^/(realms/magnet(/|$)|resources/)'));
  });

  test('compose overlay publishes only 80 and 443 and sets the Keycloak proxy headers', () => {
    const overlay = parse(read('deploy/compose/proxy.yml'));
    assert.deepEqual(overlay.services.proxy.ports, ['80:80', '443:443']);
    // proxy-guard (#1042), signup-guard (#1056) and erasure-guard (#179) are one-shot gates the proxy waits on; they
    // publish nothing, so the proxy stays the only service with a port.
    assert.deepEqual(Object.keys(overlay.services).sort(), [
      'erasure-guard',
      'keycloak',
      'proxy',
      'proxy-guard',
      'signup-guard',
    ]);
    for (const [name, svc] of Object.entries(overlay.services))
      if (name !== 'proxy') {
        assert.equal(svc.ports, undefined, `${name} publishes ports`);
        assert.equal(svc.expose, undefined, `${name} exposes ports`);
        assert.equal(svc.network_mode, undefined, `${name} sets network_mode`);
      }
    assert.equal(overlay.services.keycloak.environment.KC_PROXY_HEADERS, 'xforwarded');
    assert.match(overlay.services.proxy.image, /^caddy:\d+\.\d+\.\d+-alpine@sha256:[0-9a-f]{64}$/);
    assert.ok(overlay.services.proxy.environment.MAGNET_DOMAIN.includes(':?'));
    assert.ok(
      overlay.services.proxy.volumes.includes('./deploy/proxy/Caddyfile:/etc/caddy/Caddyfile:ro'),
    );
  });

  test('every other published port of the stack stays loopback-bound', () => {
    for (const file of ['docker-compose.yml', 'deploy/compose/services.generated.yml']) {
      const services = parse(read(file)).services;
      for (const [name, svc] of Object.entries(services))
        for (const port of svc.ports ?? [])
          assert.match(String(port), /^\$\{MAGNET_BIND_ADDR:-127\.0\.0\.1\}:/, `${file} ${name}`);
    }
  });
});

const suite = hasCaddy ? describe : describe.skip;

suite('deploy/proxy/Caddyfile routing (real Caddy, fake upstreams)', () => {
  const upstreams = {};
  let caddy;
  let port;
  let caddyLog = '';
  const get = (sub, path, headers) =>
    request(port, sub === '' ? DOMAIN : `${sub}.${DOMAIN}`, path, headers);

  before(async () => {
    const env = {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      MAGNET_DOMAIN: DOMAIN,
      MAGNET_SITE_SCHEME: 'http://',
    };
    for (const n of NAMES) {
      upstreams[n] = await fakeUpstream(n);
      env[`MAGNET_${n.toUpperCase()}_UPSTREAM`] = `127.0.0.1:${upstreams[n].address().port}`;
    }
    port = await freePort();
    env.MAGNET_HTTP_PORT = String(port);
    caddy = spawn(caddyBin, ['run', '--config', CADDYFILE, '--adapter', 'caddyfile'], {
      env,
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    caddy.stderr.on('data', (c) => (caddyLog += c));
    for (let i = 0; i < 100; i++) {
      try {
        await get('', '/');
        return;
      } catch {
        await sleep(100);
      }
    }
    throw new Error(`caddy did not start:\n${caddyLog}`);
  });

  after(async () => {
    caddy?.kill('SIGKILL');
    await Promise.all(Object.values(upstreams).map((s) => new Promise((r) => s.close(r))));
  });

  describe('web host', () => {
    for (const p of [
      '/',
      '/oauth/callback',
      '/assets/index.js',
      '/auth/',
      '/auth/admin/',
      '/realms/master/',
    ])
      test(`${p} goes to the web app and nowhere else`, async () => {
        const r = await get('', p);
        assert.equal(r.status, 200);
        assert.equal(r.json.upstream, 'web');
      });
  });

  describe('api host', () => {
    for (const p of ['/v1/me', '/v1/agents?x=1', '/healthz'])
      test(`${p} goes to platform-api`, async () => {
        const r = await get('api', p);
        assert.equal(r.status, 200);
        assert.equal(r.json.upstream, 'api');
        assert.equal(r.json.url, p);
      });

    for (const p of ['/', '/metrics', '/admin', '/v2/me', '/healthzz'])
      test(`${p} is not routed`, async () => {
        const r = await get('api', p);
        assert.equal(r.status, 404);
        assert.equal(r.json, undefined);
      });

    test('passes a WebSocket upgrade on /v1/stream', async () => {
      const raw = await new Promise((resolve, reject) => {
        const s = net.connect(port, '127.0.0.1', () =>
          s.write(
            `GET /v1/stream HTTP/1.1\r\nHost: api.${DOMAIN}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n` +
              'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n',
          ),
        );
        let data = '';
        s.on('data', (c) => (data += c));
        s.on('end', () => resolve(data));
        s.on('error', reject);
      });
      assert.match(raw, /^HTTP\/1\.1 101 /);
      assert.match(raw, /x-upstream: api/i);
    });
  });

  describe('events host', () => {
    for (const p of ['/v1/messages', '/healthz'])
      test(`${p} goes to event-ingestion`, async () => {
        const r = await get('events', p);
        assert.equal(r.status, 200);
        assert.equal(r.json.upstream, 'events');
      });

    for (const p of ['/', '/v1/me', '/v1/messages/x', '/v1/channel-messages'])
      test(`${p} is not routed`, async () => {
        const r = await get('events', p);
        assert.equal(r.status, 404);
        assert.equal(r.json, undefined);
      });
  });

  describe('auth host', () => {
    const PUBLIC = [
      '/realms/magnet',
      '/realms/magnet/',
      '/realms/magnet/.well-known/openid-configuration',
      '/realms/magnet/protocol/openid-connect/auth?client_id=web&redirect_uri=https%3A%2F%2Fmagnet.test%2Foauth%2Fcallback&state=a%2Fb',
      '/realms/magnet/protocol/openid-connect/token',
      '/realms/magnet/login-actions/authenticate?session_code=a%2Bb',
      '/resources/abc123/login/keycloak.v2/css/login.css',
    ];
    for (const p of PUBLIC)
      test(`${p} goes to Keycloak`, async () => {
        const r = await get('auth', p);
        assert.equal(r.status, 200);
        assert.equal(r.json.upstream, 'keycloak');
        assert.equal(r.json.url, p, 'the request URI is forwarded unchanged');
      });

    const NOT_ROUTED = [
      '/',
      '/admin',
      '/admin/',
      '/admin/master/console/',
      '/admin/realms/magnet/users',
      '/realms/master',
      '/realms/master/',
      '/realms/master/protocol/openid-connect/token',
      '/realms/MASTER/',
      '/realms/Magnet/',
      '/realms/magnet-other/',
      '/realms',
      '/realms/',
      '/realmsmagnet',
      '/resources',
      '/js/keycloak.js',
      '/metrics',
      '/health',
      '/auth/realms/magnet/',
    ];
    for (const p of NOT_ROUTED)
      test(`${p} is never Keycloak (404)`, async () => {
        const r = await get('auth', p);
        assert.equal(r.status, 404);
        assert.equal(r.json, undefined);
      });

    // D2: encoded slashes, dots and dot segments in the raw path are refused before any route.
    const BYPASS = [
      '/realms/magnet%2F..%2Fmaster/protocol/openid-connect/auth',
      '/realms/magnet%2f..%2fmaster/',
      '/realms/magnet/..%2F..%2Fadmin/',
      '/realms/magnet/%2e%2e/master/',
      '/realms/magnet/%2E%2E/master/',
      '/realms/magnet/.%2e/master/',
      '/realms/magnet/../master/',
      '/realms/magnet/./',
      '/realms/magnet/..',
      '/realms/magnet/../',
      '/realms/magnet/%5c..%5cmaster',
      '/realms/magnet/%5C..',
      '/realms/magnet/\\..\\master',
      '/realms/magnet/%252e%252e/master',
      '/realms/magnet%00/',
      '/realms/magnet;/../master/',
      '/realms/magnet//..//master/',
      '/resources/../admin/',
      '/resources/%2e%2e/admin/',
      '/admin/master/console/',
      '/%2e%2e/realms/magnet/',
      '/realms/magnet/.',
    ];
    for (const p of BYPASS)
      test(`${p} is refused and never reaches Keycloak`, async () => {
        const r = await get('auth', p);
        assert.ok([400, 404].includes(r.status), `status ${r.status}`);
        assert.equal(r.json, undefined);
        assert.notEqual(r.status, 200);
      });

    test('the realm paths with an encoded slash are 400, not routed', async () => {
      assert.equal((await get('auth', '/realms/magnet%2F..%2Fmaster/')).status, 400);
      assert.equal((await get('auth', '/realms/magnet/../master/')).status, 400);
    });

    test('an encoded slash in the query string is allowed (redirect_uri needs it)', async () => {
      const r = await get(
        'auth',
        '/realms/magnet/protocol/openid-connect/auth?redirect_uri=a%2Fb%2e',
      );
      assert.equal(r.status, 200);
    });
  });

  describe('default deny', () => {
    for (const host of [
      '127.0.0.1',
      'localhost',
      'other.test',
      `evil.${DOMAIN}`,
      `x.api.${DOMAIN}`,
    ])
      test(`Host ${host} reaches no upstream`, async () => {
        // Caddy answers a Host that matches no site with an empty response; the point is that no
        // fake upstream saw the request.
        const r = await request(port, host, '/v1/me');
        assert.equal(r.json, undefined);
        assert.equal(r.body, '');
      });
  });

  // D3: the proxy sets X-Forwarded-* from the real connection and drops what a client sent.
  describe('forwarded headers', () => {
    const FORGED = {
      'x-forwarded-for': '203.0.113.9, 198.51.100.1',
      'x-forwarded-proto': 'https',
      'x-forwarded-host': 'evil.example',
      'x-forwarded-port': '9999',
      'x-forwarded-prefix': '/evil',
      'x-forwarded-server': 'evil',
      'x-real-ip': '203.0.113.9',
      forwarded: 'for=203.0.113.9;host=evil.example;proto=https',
    };
    const cases = [
      ['', '/', 'web'],
      ['api', '/v1/me', 'api'],
      ['events', '/v1/messages', 'events'],
      ['auth', '/realms/magnet/', 'keycloak'],
    ];
    for (const [sub, path, name] of cases)
      test(`${name}: forged headers are replaced, not appended`, async () => {
        const r = await get(sub, path, FORGED);
        assert.equal(r.status, 200);
        const h = r.json.headers;
        assert.equal(h['x-forwarded-for'], '127.0.0.1');
        assert.equal(
          h['x-forwarded-proto'],
          'http',
          'the scheme of this connection (no TLS in the test)',
        );
        assert.equal(h['x-forwarded-host'], sub === '' ? DOMAIN : `${sub}.${DOMAIN}`);
        for (const dropped of [
          'x-forwarded-port',
          'x-forwarded-prefix',
          'x-forwarded-server',
          'x-real-ip',
          'forwarded',
        ])
          assert.equal(h[dropped], undefined, dropped);
      });

    test('the client address is the connection, whatever the client claims', async () => {
      const a = await get('auth', '/realms/magnet/', { 'x-forwarded-for': '10.0.0.1' });
      const b = await get('auth', '/realms/magnet/', { 'x-forwarded-for': '10.0.0.2' });
      assert.equal(a.json.headers['x-forwarded-for'], b.json.headers['x-forwarded-for']);
    });

    test('the Server header is not sent', async () => {
      const r = await get('', '/');
      assert.equal(r.headers.server, undefined);
    });
  });
});
