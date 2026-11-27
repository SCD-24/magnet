/* eslint-disable max-lines -- the live-realm sign-up checks share one realm JSON and kcadm fixture */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';

type Svc = {
  image?: string;
  entrypoint?: string[];
  restart?: string;
  environment?: Record<string, string>;
  depends_on?: Record<string, { condition?: string }>;
};
import { clientIdsJson, realmJson, runUpgrade } from './keycloak-upgrade-harness';

// --check-signup-only (#1020, S5): a read-only gate on the LIVE realms, used by the proxy overlay's
// `signup-guard`. The fake kcadm answers `get realms/<name>` with FAKE_REALM (and FAKE_REALM_MASTER for master).
const check = (
  name: string,
  magnet: Record<string, string | number | boolean>,
  args: string[] = ['--check-signup-only'],
) => runUpgrade(name, magnet, { args });
const root = join(__dirname, '..');

describe('apply-realm-security.sh --check-signup-only', () => {
  it('exits 0 and changes nothing when sign-up is closed in both realms', () => {
    const r = check('su-closed', { registrationAllowed: false });
    expect(r.status).toBe(0);
    expect(r.updated).toBe(false);
    expect(r.stdout).toContain('sign-up is closed');
    expect(r.calls.filter((c) => c.startsWith('get ')).map((c) => c.split(' ')[1])).toEqual([
      'realms/magnet',
      'realms/master',
    ]);
  });

  it('exits 5 when the magnet realm has sign-up open (an older restored database)', () => {
    const r = runUpgrade(
      'su-open',
      { registrationAllowed: true },
      {
        args: ['--check-signup-only'],
        env: { FAKE_REALM_MASTER: realmJson({ registrationAllowed: false }) },
      },
    );
    expect(r.status).toBe(5);
    expect(r.updated).toBe(false);
    expect(r.stderr).toContain('sign-up is open in realm(s) "magnet" (');
    expect(r.stderr).toContain('imports the realm file only once');
  });

  it('exits 5 when only the master realm has sign-up open', () => {
    const r = runUpgrade(
      'su-master',
      { registrationAllowed: false },
      {
        args: ['--check-signup-only'],
        env: { FAKE_REALM_MASTER: realmJson({ registrationAllowed: true }) },
      },
    );
    expect(r.status).toBe(5);
    expect(r.stderr).toContain('"master"');
  });

  it('fails closed with exit 4 when the value cannot be read', () => {
    for (const [i, answer] of [
      '',
      'HTTP 403 Forbidden',
      '{ "registrationAllowed" : "maybe" }',
    ].entries()) {
      const r = runUpgrade(
        `su-unread-${i}`,
        { registrationAllowed: false },
        { args: ['--check-signup-only'], env: { FAKE_REALM: answer } },
      );
      expect(r.status, answer).toBe(4);
      expect(r.updated).toBe(false);
    }
  });

  it('asks only for registrationAllowed, never updates, and never reads the lockout values', () => {
    const r = check('su-fields', { registrationAllowed: true });
    for (const c of r.calls.filter((c) => c.startsWith('get realms/')))
      expect(c).toContain('--fields registrationAllowed');
    expect(r.calls.some((c) => c.startsWith('update '))).toBe(false);
  });

  it('is a separate mode: the normal run still exits 0 or 3, never 5', () => {
    const r = runUpgrade('su-normal', { bruteForceProtected: false, registrationAllowed: true });
    expect(r.status).toBe(0);
  });

  it('rejects an unknown flag with the new usage', () => {
    const r = check('su-usage', { registrationAllowed: false }, ['--nope']);
    expect(r.status).toBe(2);
    expect(r.stderr).toContain('--check-signup-only');
  });
});

// --check-redirects (#1020, infosec I1): the magnet-web client of the live realm must carry exactly the
// redirect URI, web origin and post-logout URI of https://$MAGNET_DOMAIN. The fake kcadm answers `get clients`
// with FAKE_CLIENTS, in the pretty layout kcadm prints (`"key" : value`, arrays on one line or split).
const DOMAIN = 'magnet.example.com';
const clientJson = (o: { redirects?: string; origins?: string; logout?: string | null } = {}) =>
  [
    '[ {',
    `  "redirectUris" : ${o.redirects ?? '[ "https://' + DOMAIN + '/callback" ]'},`,
    `  "webOrigins" : ${o.origins ?? '[ "https://' + DOMAIN + '" ]'},`,
    '  "attributes" : {',
    '    "pkce.code.challenge.method" : "S256"' +
      (o.logout === null
        ? ''
        : `,\n    "post.logout.redirect.uris" : "${o.logout ?? 'https://' + DOMAIN}"`),
    '  }',
    '} ]',
  ].join('\n');
const redirects = (
  name: string,
  clients: string,
  env: Record<string, string> = {},
  args = ['--check-redirects'],
) =>
  runUpgrade(
    name,
    { registrationAllowed: false },
    { args, env: { MAGNET_DOMAIN: DOMAIN, FAKE_CLIENTS: clients, ...env } },
  );

describe('apply-realm-security.sh --check-redirects', () => {
  it('exits 0 for exactly the rendered values, however kcadm lays the arrays out', () => {
    for (const [i, c] of [
      clientJson(),
      clientJson({ redirects: '[\n    "https://' + DOMAIN + '/callback"\n  ]' }),
    ].entries()) {
      const r = redirects('re-ok-' + i, c);
      expect(r.status, r.stderr).toBe(0);
      expect(r.updated).toBe(false);
      expect(r.stdout).toContain('are exactly those of https://magnet.example.com');
    }
    const r = redirects('re-ok-call', clientJson());
    expect(r.calls.some((c) => c.startsWith('get clients -r magnet '))).toBe(true);
    expect(r.calls.some((c) => c.includes('clientId=magnet-web'))).toBe(true);
    expect(r.calls.some((c) => c.startsWith('get realms/'))).toBe(false);
  });

  it('exits 5 for the localhost template values of an older backup', () => {
    const r = redirects(
      're-localhost',
      clientJson({
        redirects: '[ "http://localhost:5173/*" ]',
        origins: '[ "http://localhost:5173" ]',
        logout: null,
      }),
    );
    expect(r.status).toBe(5);
    expect(r.updated).toBe(false);
    expect(r.stderr).toContain('redirectUris: have');
    expect(r.stderr).toContain('webOrigins: have');
    expect(r.stderr).toContain('post.logout.redirect.uris: have');
  });

  it('exits 5 for an added host, a wildcard, a lookalike, a trailing blank or a different post-logout URI', () => {
    const bad: Record<string, string> = {
      extra: clientJson({
        redirects: '[ "https://' + DOMAIN + '/callback", "https://evil.example/cb" ]',
      }),
      wildcard: clientJson({ redirects: '[ "https://' + DOMAIN + '/*" ]' }),
      lookalike: clientJson({ origins: '[ "https://' + DOMAIN + '.evil.example" ]' }),
      blank: clientJson({ redirects: '[ "https://' + DOMAIN + '/callback " ]' }),
      logout: clientJson({ logout: 'https://evil.example' }),
      'other-domain': clientJson({ origins: '[ "https://other.example.org" ]' }),
      empty: clientJson({ redirects: '[ ]' }),
    };
    for (const [name, c] of Object.entries(bad)) {
      const r = redirects('re-bad-' + name, c);
      expect(r.status, name).toBe(5);
      expect(r.stderr, name).toContain(
        'does not have the redirect settings of https://magnet.example.com',
      );
    }
  });

  it('exits 4 (fail closed) when the client cannot be read or is not exactly one', () => {
    const two = clientJson() + '\n' + clientJson({ redirects: '[ "https://evil.example/cb" ]' });
    for (const [name, c] of Object.entries({
      empty: '',
      none: '[ ]',
      error: 'HTTP 403 Forbidden',
      'two clients': two,
    })) {
      const r = redirects('re-unread-' + name.replace(' ', '-'), c);
      expect(r.status, name).toBe(4);
      expect(r.updated).toBe(false);
    }
  });

  it('passes kcadm exit 1 on (so the retry wrapper retries it) instead of a final exit 4', () => {
    const r = redirects('re-kcadm-fail', '', { FAKE_CLIENTS_FAIL: '1' });
    expect(r.status).toBe(1);
    expect(r.updated).toBe(false);
  });

  it('exits 5 when the post-logout attribute is given twice (one of them wrong)', () => {
    const c = clientJson().replace(
      '"pkce.code.challenge.method" : "S256"',
      '"post.logout.redirect.uris" : "https://evil.example", "pkce.code.challenge.method" : "S256"',
    );
    expect(redirects('re-dup-logout', c).status).toBe(5);
  });

  it('exits 2 without a usable MAGNET_DOMAIN, before it reads anything', () => {
    for (const [i, d] of [
      '',
      'Magnet.Example.com',
      'a b.example.com',
      'x.example.com;rm',
    ].entries()) {
      const r = redirects('re-nodomain-' + i, clientJson(), { MAGNET_DOMAIN: d });
      expect(r.status, JSON.stringify(d)).toBe(2);
      expect(r.calls.some((c) => c.startsWith('get clients'))).toBe(false);
    }
  });

  it('passes the realm name of KC_REALM and refuses a bad one', () => {
    const r = redirects('re-realm', clientJson(), { KC_REALM: 'acme' });
    expect(r.status).toBe(0);
    expect(r.calls.some((c) => c.startsWith('get clients -r acme '))).toBe(true);
    expect(redirects('re-realm-bad', clientJson(), { KC_REALM: '../x' }).status).toBe(2);
  });

  it('combined with --check-signup-only: both run; open sign-up or bad redirects each give 5, both fine give 0', () => {
    const both = ['--check-signup-only', '--check-redirects'];
    const ok = redirects('re-both-ok', clientJson(), {}, both);
    expect(ok.status, ok.stderr).toBe(0);
    expect(ok.stdout).toContain('sign-up is closed');
    expect(ok.stdout).toContain('redirect settings');

    const openSignup = runUpgrade(
      're-both-open',
      { registrationAllowed: true },
      { args: both, env: { MAGNET_DOMAIN: DOMAIN, FAKE_CLIENTS: clientJson() } },
    );
    expect(openSignup.status).toBe(5);
    expect(openSignup.stderr).toContain('sign-up is open');
    expect(openSignup.stderr).not.toContain('redirect settings');

    const badRedirect = redirects(
      're-both-bad',
      clientJson({ origins: '[ "http://localhost:5173" ]' }),
      {},
      both,
    );
    expect(badRedirect.status).toBe(5);
    expect(badRedirect.stderr).toContain('does not have the redirect settings');
    expect(badRedirect.stdout).toContain('sign-up is closed');

    // An unreadable answer beats the 5s: exit 4.
    const unreadable = redirects('re-both-unread', '', {}, both);
    expect(unreadable.status).toBe(4);
  });

  it('never updates anything and does not need the lockout values', () => {
    const r = redirects('re-noupdate', clientJson({ origins: '[ "http://localhost:5173" ]' }));
    expect(r.calls.some((c) => c.startsWith('update '))).toBe(false);
  });
});

// G3 and G2 of infosec 7211697789, part of --check-redirects: no client besides the built-ins and magnet-web, and
// no identity provider with trustEmail true. The fake kcadm answers the id list with FAKE_CLIENT_IDS and
// `get identity-provider/instances` with FAKE_IDPS.
const idp = (alias: string, trust: string) =>
  `{\n  "alias" : "${alias}",\n  "trustEmail" : ${trust}\n}`;

describe('apply-realm-security.sh --check-redirects: other clients (G3) and identity providers (G2)', () => {
  it('exits 0 with only the built-ins and magnet-web, and no identity provider; reads the ids with max=1000', () => {
    const r = redirects('g-ok', clientJson());
    expect(r.status, r.stderr).toBe(0);
    expect(r.updated).toBe(false);
    expect(r.stdout).toContain('no client besides');
    expect(r.stdout).toContain('no identity provider with trustEmail true (0 provider(s))');
    expect(
      r.calls.some((c) => c.startsWith('get clients -r magnet ') && c.includes('max=1000')),
    ).toBe(true);
    expect(r.calls.some((c) => c.startsWith('get identity-provider/instances -r magnet '))).toBe(
      true,
    );
    // Both lists are read with max=1000 (Keycloak lists 100 by default; a provider past the first page must not hide).
    expect(
      r.calls.some(
        (c) =>
          c.startsWith('get identity-provider/instances -r magnet ') && c.includes('-q max=1000'),
      ),
    ).toBe(true);
  });

  it('exits 5 for an extra client, naming it, and changes nothing', () => {
    const r = redirects('g3-extra', clientJson(), { FAKE_CLIENT_IDS: clientIdsJson(['evil-app']) });
    expect(r.status).toBe(5);
    expect(r.updated).toBe(false);
    expect(r.stderr).toContain("'evil-app'");
    expect(r.stderr).toContain('MAGNET_ALLOW_CLIENTS');
    // The redirect check above it still passed and printed.
    expect(r.stdout).toContain('are exactly those of');
  });

  it('exits 5 for a client whose id only looks like a built-in', () => {
    for (const id of ['account2', 'Magnet-web', 'magnet-web-2', 'broker ']) {
      const r = redirects('g3-look-' + id.replace(/\W/g, '_'), clientJson(), {
        FAKE_CLIENT_IDS: clientIdsJson([id]),
      });
      expect(r.status, id).toBe(5);
    }
  });

  it('exits 5 for one client id made of two allowed ids ("admin-cli broker"), and no allow-list entry can cover it', () => {
    const id = 'admin-cli broker';
    const r = redirects('g3-two-in-one', clientJson(), { FAKE_CLIENT_IDS: clientIdsJson([id]) });
    expect(r.status).toBe(5);
    expect(r.stderr).toContain("'admin-cli broker'");
    // Every character outside [A-Za-z0-9._-] counts, whatever the id otherwise looks like.
    for (const odd of ['magnet-web x', 'a/b', 'caf\u00e9', 'x$y']) {
      const o = redirects('g3-odd-' + odd.replace(/\W/g, '_'), clientJson(), {
        FAKE_CLIENT_IDS: clientIdsJson([odd]),
      });
      expect(o.status, odd).toBe(5);
    }
    // The allow-list takes plain characters only, so it cannot be used to wave such an id through.
    const w = redirects('g3-two-in-one-allow', clientJson(), {
      FAKE_CLIENT_IDS: clientIdsJson([id]),
      MAGNET_ALLOW_CLIENTS: 'admin-cli broker',
    });
    expect(w.status).toBe(5);
  });

  it('accepts an extra client the operator names in MAGNET_ALLOW_CLIENTS, and only that one', () => {
    const env = {
      FAKE_CLIENT_IDS: clientIdsJson(['my-app', 'other']),
      MAGNET_ALLOW_CLIENTS: 'my-app  other',
    };
    expect(redirects('g3-allow', clientJson(), env).status).toBe(0);
    const r = redirects('g3-allow-partial', clientJson(), {
      ...env,
      MAGNET_ALLOW_CLIENTS: 'my-app',
    });
    expect(r.status).toBe(5);
    expect(r.stderr).toContain("'other'");
    expect(r.stderr).not.toContain("'my-app'");
  });

  it('exits 2 for a MAGNET_ALLOW_CLIENTS entry with odd characters, before reading the clients', () => {
    const r = redirects('g3-allow-bad', clientJson(), { MAGNET_ALLOW_CLIENTS: 'a;b' });
    expect(r.status).toBe(2);
    expect(r.calls.some((c) => c.includes('--fields clientId'))).toBe(false);
  });

  it('exits 4 when the client list cannot be read', () => {
    for (const [name, answer] of Object.entries({
      empty: '',
      error: 'HTTP 403 Forbidden',
      none: '[ ]',
      object: '{ "clientId" : "magnet-web" }',
      noids: '[ { "id" : "x" } ]',
    })) {
      const r = redirects('g3-unread-' + name, clientJson(), { FAKE_CLIENT_IDS: answer });
      expect(r.status, name).toBe(4);
      expect(r.updated).toBe(false);
    }
  });

  it('exits 5 for an identity provider with trustEmail true, however it is laid out', () => {
    for (const [name, answer] of Object.entries({
      one: `[ ${idp('google', 'true')} ]`,
      second: `[ ${idp('a', 'false')}, ${idp('b', 'true')} ]`,
      compact: '[{"alias":"x","trustEmail":true}]',
    })) {
      const r = redirects('g2-' + name, clientJson(), { FAKE_IDPS: answer });
      expect(r.status, name).toBe(5);
      expect(r.updated).toBe(false);
      expect(r.stderr, name).toContain('trustEmail true');
    }
  });

  it('exits 0 for identity providers that all have trustEmail false', () => {
    const r = redirects('g2-false', clientJson(), {
      FAKE_IDPS: `[ ${idp('a', 'false')}, ${idp('b', 'false')} ]`,
    });
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain('(2 provider(s))');
  });

  it('exits 4 when the identity providers cannot be read, or one has no readable trustEmail', () => {
    for (const [name, answer] of Object.entries({
      empty: '',
      error: 'HTTP 403 Forbidden',
      missing: '[ { "alias" : "a" } ]',
      quoted: '[ { "alias" : "a", "trustEmail" : "true" } ]',
      mixed: `[ ${idp('a', 'false')}, { "alias" : "b" } ]`,
    })) {
      const r = redirects('g2-unread-' + name, clientJson(), { FAKE_IDPS: answer });
      expect(r.status, name).toBe(4);
      expect(r.updated).toBe(false);
    }
  });

  it('G2, G3 and a bad redirect each give 5 on their own; the exit is 5 (not 15) when all fail', () => {
    const all = redirects('g-all', clientJson({ origins: '[ "http://localhost:5173" ]' }), {
      FAKE_CLIENT_IDS: clientIdsJson(['x']),
      FAKE_IDPS: `[ ${idp('g', 'true')} ]`,
    });
    expect(all.status).toBe(5);
    expect(all.stderr).toContain('redirect settings');
    expect(all.stderr).toContain("'x'");
    expect(all.stderr).toContain('trustEmail true');
  });

  it('is not run by --check-signup-only alone, and never updates in any mode', () => {
    const r = check('g-signup-only', { registrationAllowed: false });
    expect(
      r.calls.some((c) => c.includes('identity-provider') || c.includes('--fields clientId')),
    ).toBe(false);
  });
});

describe('proxy overlay wires signup-guard (static)', () => {
  const overlay = parse(readFileSync(join(root, 'deploy/compose/proxy.yml'), 'utf8')) as {
    services: Record<string, Svc>;
  };

  it('the proxy waits for signup-guard to complete', () => {
    expect(overlay.services.proxy.depends_on?.['signup-guard']?.condition).toBe(
      'service_completed_successfully',
    );
  });

  it('signup-guard runs the retry wrapper with --check-signup-only and --check-redirects, as a one-shot, over https with the CA', () => {
    const g = overlay.services['signup-guard'] as Svc;
    expect(g.entrypoint).toEqual([
      '/bin/sh',
      '/upgrade/apply-realm-security-retry.sh',
      '--check-signup-only',
      '--check-redirects',
    ]);
    expect(g.environment?.MAGNET_DOMAIN).toBe('${MAGNET_DOMAIN:?set in .env}');
    expect(g.environment?.MAGNET_ALLOW_CLIENTS).toBe('${MAGNET_ALLOW_CLIENTS:-}');
    expect(g.restart).toBe('no');
    expect(g.environment?.KC_URL).toBe('https://keycloak:8443');
    expect(g.environment?.KC_CA_FILE).toBe('/keycloak-ca/ca.crt');
    expect(g.environment?.KC_BOOTSTRAP_ADMIN_PASSWORD).toBe(
      '${KEYCLOAK_ADMIN_PASSWORD:?set in .env}',
    );
    expect(Object.keys(g.depends_on ?? {}).sort()).toEqual(['keycloak', 'tls-init']);
  });

  it('uses the same Keycloak image as keycloak-realm-security in the base file', () => {
    const base = parse(readFileSync(join(root, 'docker-compose.yml'), 'utf8')) as {
      services: Record<string, Svc>;
    };
    expect(overlay.services['signup-guard']?.image).toBe(
      base.services['keycloak-realm-security']?.image,
    );
  });

  it('keycloak does not wait for signup-guard (it would deadlock: the guard needs Keycloak)', () => {
    expect(Object.keys(overlay.services.keycloak?.depends_on ?? {})).not.toContain('signup-guard');
  });
});
