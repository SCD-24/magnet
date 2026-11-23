import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import Ajv from 'ajv';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';

const chart = fileURLToPath(new URL('../deploy/helm/magnet', import.meta.url));
const read = (rel: string): string => readFileSync(join(chart, rel), 'utf8');

function templateFiles(dir = 'templates'): string[] {
  return readdirSync(join(chart, dir), { withFileTypes: true }).flatMap((entry) => {
    const rel = join(dir, entry.name);
    return entry.isDirectory() ? templateFiles(rel) : [rel];
  });
}

describe('magnet umbrella chart (static checks)', () => {
  describe('optionalCaFile', () => {
    // The chart's only optionalCaFile blocks: each guarded by `with` + `if .configMap`.
    const guarded = (text: string): string[] =>
      [...text.matchAll(/\{\{- with \$svc\.optionalCaFile \}\}([\s\S]*?)\{\{- end \}\}\n/g)].map(
        (m) => m[1] ?? '',
      );
    const values = () =>
      parse(read('values.yaml')) as {
        services: Record<string, Record<string, unknown>>;
      };
    const validate = () =>
      new Ajv({ allErrors: true, strict: false }).compile(
        JSON.parse(read('values.schema.json')) as object,
      );
    const caOn = {
      env: 'EGRESS_EXTRA_CA_CERTS',
      mountPath: '/etc/magnet/extra-ca.pem',
      configMap: 'corp-ca',
      key: 'ca.crt',
    };
    const withCa = (optionalCaFile: unknown) => {
      const v = values();
      v.services['egress-proxy'] = { ...v.services['egress-proxy'], optionalCaFile };
      return v;
    };

    it('mounts the ConfigMap key read-only and sets env only while configMap is set', () => {
      const deployment = guarded(read('templates/deployment.yaml'));
      const helpers = guarded(read('templates/_helpers.tpl'));
      expect([deployment.length, helpers.length]).toEqual([2, 1]);
      const [mount, volume] = deployment;
      const [env] = helpers;
      for (const block of [mount, volume, env]) {
        expect(block?.trimStart().startsWith('{{- if .configMap }}'), block).toBe(true);
      }
      expect(mount).toContain('mountPath: {{ .mountPath }}');
      expect(mount).toContain('subPath: {{ .key | quote }}');
      expect(mount).toContain('readOnly: true');
      expect(volume).toContain('configMap:\n            name: {{ .configMap | quote }}');
      expect(volume).toContain('- key: {{ .key | quote }}');
      expect(volume).not.toMatch(/secret|emptyDir/i);
      expect(env).toContain('- name: {{ .env }}\n  value: {{ .mountPath | quote }}');
      // Not a secret: no ExternalSecret, init-container copy or secretKeyRef for it.
      for (const file of templateFiles().filter((f) => !/deployment|_helpers/.test(f))) {
        expect(read(file), file).not.toContain('optionalCaFile');
      }
    });

    it('is off for every service in the generated values', () => {
      for (const [name, svc] of Object.entries(values().services)) {
        expect((svc.optionalCaFile as { configMap?: string })?.configMap ?? '', name).toBe('');
      }
    });

    it('accepts a ConfigMap entry and rejects a missing key, a Secret source or unknown fields', () => {
      const check = validate();
      expect(check(withCa(caOn))).toBe(true);
      expect(check(withCa({ ...caOn, configMap: '', key: '' }))).toBe(true);
      expect(check(withCa({ ...caOn, key: '' }))).toBe(false);
      expect(check(withCa({ ...caOn, secret: 'corp-ca' }))).toBe(false);
      expect(check(withCa({ ...caOn, mountPath: '/etc/magnet/' }))).toBe(false);
      expect(check(withCa({ ...caOn, configMap: 'Not_DNS' }))).toBe(false);
    });
  });
});
