import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import { describe, expect, it } from 'vitest';

const dockerfile = readFileSync(
  new URL('../deploy/docker/web-app.Dockerfile', import.meta.url),
  'utf8',
);

/** Body of the `COPY <<'marker' target` heredoc in the Dockerfile. */
const heredoc = (target: string, marker: string): string => {
  const start = dockerfile.indexOf("<<'" + marker + "' " + target + '\n');
  if (start < 0) throw new Error('no heredoc for ' + target);
  const bodyStart = dockerfile.indexOf('\n', start) + 1;
  const end = dockerfile.indexOf('\n' + marker + '\n', bodyStart);
  return dockerfile.slice(bodyStart, end);
};

/** What the start-up script wrote, or why it refused to start. */
interface Started {
  status: number | null;
  stderr: string;
  config: string;
  csp: string;
  dir: string;
}

/** Runs the Dockerfile's start-up script (under /bin/sh, as in the image) with the given environment. */
const start = (env: Record<string, string>): Started => {
  const dir = mkdtempSync(join(tmpdir(), 'magnet-config-'));
  const file = join(dir, 'start.sh');
  writeFileSync(file, heredoc('/docker-entrypoint.d/40-magnet-config.sh', 'ENTRYPOINT'));
  const out = join(dir, 'out');
  const run = spawnSync('/bin/sh', [file], {
    encoding: 'utf8',
    env: { PATH: process.env['PATH'] ?? '', MAGNET_CONFIG_DIR: out, ...env },
  });
  const read = (name: string): string =>
    existsSync(join(out, name)) ? readFileSync(join(out, name), 'utf8') : '';
  return {
    status: run.status,
    stderr: run.stderr,
    config: read('config.js'),
    csp: read('csp.conf'),
    dir: out,
  };
};

/** The object `window.__MAGNET_CONFIG__` is assigned in a config.js, evaluated as a browser would. */
const configOf = (config: string): Record<string, unknown> => {
  const sandbox: { window: { __MAGNET_CONFIG__?: Record<string, unknown> } } = { window: {} };
  runInNewContext(config, sandbox);
  return sandbox.window.__MAGNET_CONFIG__ ?? {};
};

describe('web-app nginx security headers', () => {
  const nginx = heredoc('/etc/nginx/conf.d/default.conf', 'EOF');
  const snippet = heredoc('/etc/nginx/security-headers.conf', 'EOF');

  it('sets anti-framing, nosniff and referrer headers with `always`', () => {
    expect(snippet).toContain('add_header X-Frame-Options "DENY" always;');
    expect(snippet).toContain('add_header X-Content-Type-Options "nosniff" always;');
    expect(snippet).toContain(
      'add_header Referrer-Policy "strict-origin-when-cross-origin" always;',
    );
  });

  it('includes the CSP and header snippets in every location', () => {
    const locations = nginx.split(/\n\s*location /).slice(1);
    expect(locations.length).toBeGreaterThanOrEqual(3);
    for (const loc of locations) {
      expect(loc).toContain('include /tmp/magnet-config/csp.conf;');
      expect(loc).toContain('include /etc/nginx/security-headers.conf;');
    }
  });

  it('serves /config.js from the start-up directory with no-store, and nothing else from it', () => {
    const block = /location = \/config\.js \{[^}]*\}/.exec(nginx)?.[0] ?? '';
    expect(block).toContain('root /tmp/magnet-config;');
    expect(block).toContain('add_header Cache-Control no-store;');
    expect(nginx.match(/root \/tmp\/magnet-config;/g)).toHaveLength(1);
  });

  it('runs the start-up script as the image user, which needs only /tmp', () => {
    expect(dockerfile).toMatch(
      /COPY --chmod=0755 <<'ENTRYPOINT' \/docker-entrypoint\.d\/40-magnet-config\.sh/,
    );
    expect(dockerfile.trimEnd().split('\n').at(-1)).toBe('USER 101');
    expect(dockerfile.indexOf('/docker-entrypoint.d/40-magnet-config.sh')).toBeLessThan(
      dockerfile.lastIndexOf('USER 101'),
    );
  });
});

describe('web-app start-up configuration', () => {
  const urls = {
    VITE_PLATFORM_API_URL: 'https://api.example.com/v1',
    VITE_PLATFORM_WS_URL: 'wss://api.example.com',
    VITE_EVENT_INGESTION_URL: 'https://events.example.com:4010',
    VITE_OIDC_ISSUER: 'https://id.example.com/realms/magnet',
    VITE_OIDC_CLIENT_ID: 'magnet-web',
  };

  it('writes config.js and a CSP with frame-ancestors none, no unsafe-eval, no script unsafe-inline', () => {
    const r = start(urls);
    expect(r.status).toBe(0);
    expect(configOf(r.config)).toEqual(urls);
    expect(r.csp).toMatch(/^add_header Content-Security-Policy "[^"\n]*" always;\n$/);
    expect(r.csp).toContain("frame-ancestors 'none'");
    expect(r.csp).not.toContain('unsafe-eval');
    expect(/script-src ([^;]*)/.exec(r.csp)?.[1]).toBe("'self'");
    expect(r.csp).toContain(
      "connect-src 'self' https://api.example.com wss://api.example.com https://events.example.com:4010 https://id.example.com;",
    );
    expect(r.csp).toContain('frame-src blob:');
    expect(r.csp).not.toContain("frame-src 'none'");
    expect(r.csp).toContain("object-src 'self' blob:");
  });

  it("falls back to connect-src 'self' and an empty config when nothing is set", () => {
    const r = start({ VITE_PLATFORM_API_URL: '', VITE_OIDC_ISSUER: '' });
    expect(r.status).toBe(0);
    expect(r.csp).toContain("connect-src 'self';");
    expect(configOf(r.config)).toEqual({});
  });

  it('leaves out an empty variable so the value baked into the bundle applies', () => {
    const r = start({ VITE_PLATFORM_API_URL: 'http://localhost:4000', VITE_OIDC_CLIENT_ID: '' });
    expect(configOf(r.config)).toEqual({ VITE_PLATFORM_API_URL: 'http://localhost:4000' });
  });

  it('lists each origin once and keeps a bracketed IPv6 host', () => {
    const r = start({
      VITE_PLATFORM_API_URL: 'http://[::1]:4000/a',
      VITE_EVENT_INGESTION_URL: 'http://[::1]:4000/b',
    });
    expect(r.status).toBe(0);
    expect(r.csp).toContain("connect-src 'self' http://[::1]:4000;");
  });

  // A value must never leave the JSON string of config.js or the CSP header: each of these must stop the start,
  // write nothing, and name the variable but not print the value.
  it.each([
    ['a double quote', 'VITE_PLATFORM_API_URL', 'https://a.example.com/";alert(1)//'],
    ['a backslash', 'VITE_PLATFORM_API_URL', 'https://a.example.com/\\x'],
    ['a space', 'VITE_OIDC_ISSUER', 'https://a.example.com/x y'],
    ['a semicolon', 'VITE_EVENT_INGESTION_URL', 'http://a.example.com/a;b'],
    ['an angle bracket', 'VITE_PLATFORM_API_URL', 'http://a.example.com/<x>'],
    ['a line break', 'VITE_OIDC_ISSUER', 'https://a.example.com\nadd_header X 1;'],
    ['a user name', 'VITE_PLATFORM_API_URL', 'http://user@a.example.com'],
    ['a javascript: URL', 'VITE_PLATFORM_API_URL', 'javascript:alert(1)'],
    ['a plain-http tool link', 'VITE_TOOL_REQUEST_URL', 'http://a.example.com/x'],
    ['an http WebSocket URL', 'VITE_PLATFORM_WS_URL', 'http://a.example.com'],
    ['a client id with a quote', 'VITE_OIDC_CLIENT_ID', 'a"b'],
    ['no host', 'VITE_OIDC_ISSUER', 'https://'],
  ])('refuses %s', (_name, key, value) => {
    const r = start({ ...urls, [key]: value });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain(key);
    expect(r.stderr).not.toContain(value.split('\n')[0] ?? value);
    expect(r.config).toBe('');
    expect(r.csp).toBe('');
  });

  it('is the only writer: it creates its files with no other path than the start-up directory', () => {
    const r = start(urls);
    expect(readdirSync(r.dir).sort()).toEqual(['config.js', 'csp.conf']);
  });
});

describe('web-app index.html', () => {
  it('has no inline script; the theme init is a static, non-module file', () => {
    const html = readFileSync(new URL('../apps/web-app/index.html', import.meta.url), 'utf8');
    expect(html).toContain('<script src="/theme-init.js"></script>');
    expect(html).not.toMatch(/<script(?![^>]*\bsrc=)[^>]*>/);
  });

  it('theme-init.js runs before the bundle and presets zod jitless (no eval probe under the CSP)', () => {
    const html = readFileSync(new URL('../apps/web-app/index.html', import.meta.url), 'utf8');
    expect(html.indexOf('/theme-init.js')).toBeGreaterThan(-1);
    expect(html.indexOf('/theme-init.js')).toBeLessThan(html.indexOf('/src/main.tsx'));
    const script = readFileSync(
      new URL('../apps/web-app/public/theme-init.js', import.meta.url),
      'utf8',
    );
    const sandbox: Record<string, unknown> = {
      localStorage: { getItem: () => null },
      document: { documentElement: { dataset: {} } },
    };
    sandbox.globalThis = sandbox;
    // A config another script already put there is kept, not replaced.
    sandbox.__zod_globalConfig = { error: 'kept' };
    runInNewContext(script, sandbox);
    expect(sandbox.__zod_globalConfig).toEqual({ error: 'kept', jitless: true });
  });

  // Guards the #796 residual risk: theme-init.js sets a global that zod reads by name. If a zod
  // upgrade renames it, the preset silently does nothing and the CSP eval violation returns.
  describe('against the installed zod', () => {
    const themeInit = new URL('../apps/web-app/public/theme-init.js', import.meta.url);
    const zodEntry = createRequire(
      new URL('../packages/api-contract/package.json', import.meta.url),
    ).resolve('zod');

    /** Loads zod in a fresh node process, optionally after theme-init.js; counts `new Function('')` probes. */
    const probes = (withThemeInit: boolean): number => {
      const code = `
        const { readFileSync } = require('node:fs');
        globalThis.localStorage = { getItem: () => null };
        globalThis.document = { documentElement: { dataset: {} } };
        if (${withThemeInit}) (0, eval)(readFileSync(${JSON.stringify(fileURLToPath(themeInit))}, 'utf8'));
        let probes = 0;
        const RealFunction = globalThis.Function;
        globalThis.Function = new Proxy(RealFunction, {
          construct(target, args, newTarget) {
            probes++;
            return Reflect.construct(target, args, newTarget);
          },
        });
        const { z } = require(${JSON.stringify(zodEntry)});
        const schema = z.object({ a: z.string() });
        if (schema.parse({ a: 'x' }).a !== 'x') throw new Error('parse result changed');
        console.log(probes);
      `;
      return Number(execFileSync('node', ['-e', code], { encoding: 'utf8' }).trim());
    };

    it('zod still reads globalThis.__zod_globalConfig (the name theme-init.js sets)', () => {
      const core = readFileSync(join(dirname(zodEntry), 'v4', 'core', 'core.js'), 'utf8');
      expect(core).toContain('globalThis.__zod_globalConfig');
    });

    it('probes new Function without the preset (control) and not with it', () => {
      expect(probes(false)).toBeGreaterThan(0);
      expect(probes(true)).toBe(0);
    });
  });
});
