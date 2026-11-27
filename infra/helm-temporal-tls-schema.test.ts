import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import Ajv from 'ajv';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';

/**
 * #946 item 5: `values.schema.json` types `temporal.server.tls.*`. The render checks in
 * `validate-temporal-tls.yaml` read `requireClientAuth` by Go truthiness, so the string "false"
 * used to pass as true.
 */
const chart = join(fileURLToPath(new URL('..', import.meta.url)), 'deploy/helm/magnet');
const read = (rel: string): string => readFileSync(join(chart, rel), 'utf8');

const validate = new Ajv({ strict: false }).compile(
  JSON.parse(read('values.schema.json')) as object,
);

type Tls = Record<string, Record<string, unknown>>;
const tlsOf = (file: string): Tls =>
  (parse(read(file)) as { temporal: { server: { tls: Tls } } }).temporal.server.tls;

/** The default values with `temporal.server.tls` replaced by `tls`. */
function accepts(tls: unknown): boolean {
  const v = parse(read('values.yaml')) as { temporal: { server: { tls: unknown } } };
  v.temporal.server.tls = tls;
  return validate(v);
}

describe('values.schema.json types temporal.server.tls.* (#946 item 5)', () => {
  it('accepts the defaults and both production overlays', () => {
    for (const file of [
      'values.yaml',
      'values-saas.yaml',
      'values-selfhost.yaml',
      'ci/kind-values.yaml',
    ]) {
      expect(accepts(tlsOf(file)), file).toBe(true);
    }
  });

  it.each(['frontend', 'internode'])('rejects a string requireClientAuth on %s', (block) => {
    expect(accepts({ [block]: { requireClientAuth: 'false' } })).toBe(false);
    expect(accepts({ [block]: { requireClientAuth: false } })).toBe(true);
  });

  it.each(['frontend', 'internode'])('rejects an empty or non-string serverName on %s', (block) => {
    expect(accepts({ [block]: { serverName: '' } })).toBe(false);
    expect(accepts({ [block]: { serverName: 7 } })).toBe(false);
    expect(accepts({ [block]: { serverName: 'temporal-frontend' } })).toBe(true);
  });

  it.each(['frontend', 'internode'])(
    'rejects a non-boolean enabled and an empty secretName on %s',
    (block) => {
      expect(accepts({ [block]: { enabled: 'true' } })).toBe(false);
      expect(accepts({ [block]: { secretName: '' } })).toBe(false);
    },
  );
});
