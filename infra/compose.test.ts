import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';
import { describe, expect, it } from 'vitest';

const read = (rel: string): string =>
  readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8');

const composeText = read('../docker-compose.yml');
const envText = read('../.env.example');

interface Service {
  image?: string;
  environment?: Record<string, unknown> | string[];
}
const services = (parse(composeText) as { services: Record<string, Service> }).services;

const envLines = (): string[] =>
  envText.split('\n').filter((l) => l.trim() !== '' && !l.trim().startsWith('#'));

const envEntries = (svc: Service): [string, string][] => {
  const env = svc.environment;
  if (!env) return [];
  if (Array.isArray(env)) {
    return env.map((e) => {
      const i = e.indexOf('=');
      return i < 0 ? [e, ''] : [e.slice(0, i), e.slice(i + 1)];
    });
  }
  return Object.entries(env).map(([k, v]) => [k, String(v)]);
};

describe('docker-compose.yml', () => {
  it('defines the required services', () => {
    const required = [
      'postgres',
      'temporal',
      'keycloak',
      'vault',
      'minio',
      'spire-server',
      'spire-agent',
    ];
    for (const name of required) expect(Object.keys(services)).toContain(name);
  });

  it('pins every image to a non-latest tag', () => {
    for (const [name, svc] of Object.entries(services)) {
      const image = svc.image ?? '';
      const tag = image.slice(image.lastIndexOf('/') + 1).split(':')[1];
      expect(tag, name).toBeTruthy();
      expect(tag, name).not.toBe('latest');
    }
  });

  it('sources secret-like env values from variables', () => {
    for (const [name, svc] of Object.entries(services)) {
      for (const [key, value] of envEntries(svc)) {
        if (/PASSWORD|TOKEN|SECRET|KEY/.test(key)) expect(value, `${name}.${key}`).toContain('${');
      }
    }
  });

  it('declares every referenced variable in .env.example', () => {
    const text = composeText.replace(/\$\$\{/g, '');
    const refs = [...text.matchAll(/\$\{([A-Z0-9_]+)/g)].map((m) => m[1]);
    const declared = envLines().map((l) => l.split('=')[0]);
    for (const ref of refs) expect(declared, ref).toContain(ref);
  });

  it('has no literal secrets in .env.example', () => {
    for (const line of envLines()) expect(line, line).toMatch(/^[A-Z0-9_]+=$/);
  });
});
