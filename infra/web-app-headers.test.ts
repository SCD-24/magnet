import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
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

/** Runs the Dockerfile's CSP generator with the given build args; returns the file it writes. */
const generate = (env: Record<string, string>): string => {
  const dir = mkdtempSync(join(tmpdir(), 'csp-'));
  const script = heredoc('/app/csp-gen.mjs', 'CSPGEN').replace(
    '/app/csp.conf',
    join(dir, 'csp.conf'),
  );
  const file = join(dir, 'gen.mjs');
  writeFileSync(file, script);
  execFileSync('node', [file], { env: { PATH: process.env['PATH'] ?? '', ...env } });
  return readFileSync(join(dir, 'csp.conf'), 'utf8');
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
    expect(locations.length).toBeGreaterThanOrEqual(2);
    for (const loc of locations) {
      expect(loc).toContain('include /etc/nginx/csp.conf;');
      expect(loc).toContain('include /etc/nginx/security-headers.conf;');
    }
  });

  it('generates a CSP with frame-ancestors none, no unsafe-eval, no script unsafe-inline', () => {
    const conf = generate({
      VITE_PLATFORM_API_URL: 'https://api.example.com/v1',
      VITE_PLATFORM_WS_URL: 'wss://api.example.com',
      VITE_EVENT_INGESTION_URL: 'https://events.example.com:4010',
      VITE_OIDC_ISSUER: 'https://id.example.com/realms/magnet',
    });
    expect(conf).toContain("frame-ancestors 'none'");
    expect(conf).not.toContain('unsafe-eval');
    expect(/script-src ([^;]*)/.exec(conf)?.[1]).toBe("'self'");
    expect(conf).toContain(
      "connect-src 'self' https://api.example.com wss://api.example.com https://events.example.com:4010 https://id.example.com;",
    );
    expect(conf).toContain('frame-src blob:');
    expect(conf).not.toContain("frame-src 'none'");
    expect(conf).toContain("object-src 'self' blob:");
  });

  it("falls back to connect-src 'self' when the build args are empty or invalid", () => {
    const conf = generate({ VITE_PLATFORM_API_URL: '', VITE_OIDC_ISSUER: 'not a url' });
    expect(conf).toContain("connect-src 'self';");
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
