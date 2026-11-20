/**
 * Per-service MinIO users created by `infra/minio/bootstrap-buckets.sh`, against a real MinIO:
 * agent-worker (the untrusted tier) reaches only its checkpoint prefix, platform-api and
 * computer-runtime keep the access their real flows need, memory-engine only reads user files,
 * and re-running the script keeps data.
 *
 * Needs MinIO started with root credentials and the script run once (see the CI step): the
 * variables in REQUIRED_ENV, plus `MINIO_MC_IMAGE`, an image with `mc` that the test runs the
 * script in (`docker run --network host`). Fails, not skips, under REQUIRE_INTEGRATION_SERVICES=1.
 */
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { encodeSegment, sha256Hex, signRequest } from './s3-sign.js';
import { ObjectStoreError, createS3Store } from './s3-store.js';

const REQUIRED_ENV = [
  'SHARED_FILES_S3_ENDPOINT',
  'MINIO_ROOT_USER',
  'MINIO_ROOT_PASSWORD',
  'MINIO_PLATFORM_API_PASSWORD',
  'MINIO_AGENT_WORKER_PASSWORD',
  'MINIO_COMPUTER_RUNTIME_PASSWORD',
  'MINIO_MEMORY_ENGINE_PASSWORD',
  'MINIO_MC_IMAGE',
];
const missing = REQUIRED_ENV.filter((name) => !process.env[name]);
if (missing.length > 0 && process.env['REQUIRE_INTEGRATION_SERVICES'] === '1') {
  describe('scoped MinIO users (services required)', () => {
    it('has the MinIO variables', () => {
      throw new Error(`REQUIRE_INTEGRATION_SERVICES=1 but these are unset: ${missing.join(', ')}`);
    });
  });
}

/** Pinned here (not imported from shared-files-core) so the policy is checked against the literal name. */
const SHARED_BUCKET = 'magnet-shared';
const HTTP_FORBIDDEN = 403;
const HTTP_NOT_FOUND = 404;
/** Each bootstrap run starts a container (about 2.5 s); the default 5 s covers neither run. */
const SCRIPT_RUNS_TIMEOUT_MS = 60_000;
const SCRIPT = fileURLToPath(new URL('../../../infra/minio/bootstrap-buckets.sh', import.meta.url));
const env = (name: string): string => process.env[name] ?? '';

interface Creds {
  accessKey: string;
  secretKey: string;
}
const root = (): Creds => ({
  accessKey: env('MINIO_ROOT_USER'),
  secretKey: env('MINIO_ROOT_PASSWORD'),
});
const service = (user: string, passwordVar: string): Creds => ({
  accessKey: user,
  secretKey: env(passwordVar),
});
const worker = () => service('magnet-agent-worker', 'MINIO_AGENT_WORKER_PASSWORD');
const platform = () => service('magnet-platform-api', 'MINIO_PLATFORM_API_PASSWORD');
const runtime = () => service('magnet-computer-runtime', 'MINIO_COMPUTER_RUNTIME_PASSWORD');
const memory = () => service('magnet-memory-engine', 'MINIO_MEMORY_ENGINE_PASSWORD');

const storeOf = (creds: Creds, bucket = SHARED_BUCKET) =>
  createS3Store({ endpoint: env('SHARED_FILES_S3_ENDPOINT'), bucket, ...creds });

/** One signed request with no query string; the status and S3 error body come back as data. */
async function raw(creds: Creds, method: string, path: string, body = '') {
  const cfg = { endpoint: env('SHARED_FILES_S3_ENDPOINT'), ...creds };
  const headers = signRequest(cfg, method, path, sha256Hex(body), new Date());
  const init: RequestInit = { method, headers };
  if (body !== '') init.body = body;
  const res = await fetch(`${cfg.endpoint}${path}`, init);
  return { status: res.status, text: await res.text(), length: res.headers.get('content-length') };
}

const objectPath = (key: string, bucket = SHARED_BUCKET) =>
  `/${bucket}/${key.split('/').map(encodeSegment).join('/')}`;

/** Asserts the request is refused with S3's AccessDenied (not any other error). */
async function expectDenied(creds: Creds, method: string, path: string, body = '') {
  const res = await raw(creds, method, path, body);
  expect(`${method} ${path} ${res.status}`).toBe(`${method} ${path} ${HTTP_FORBIDDEN}`);
  expect(res.text).toContain('<Code>AccessDenied</Code>');
}

async function expectStatus(creds: Creds, method: string, path: string, status: number) {
  expect(`${method} ${path} ${(await raw(creds, method, path)).status}`).toBe(
    `${method} ${path} ${status}`,
  );
}

/** Runs the real bootstrap script (twice in a row is the point) inside the `mc` image. */
function runBootstrap(overrides: Record<string, string> = {}) {
  const passEnv = [...REQUIRED_ENV.slice(1, -1), 'MINIO_ENDPOINT'];
  const args = ['run', '--rm', '--network', 'host', '-v', `${SCRIPT}:/bootstrap-buckets.sh:ro`];
  for (const name of passEnv) args.push('-e', name);
  args.push(
    '--entrypoint',
    '/bin/sh',
    env('MINIO_MC_IMAGE'),
    '/bootstrap-buckets.sh',
    SHARED_BUCKET,
  );
  const childEnv = {
    ...process.env,
    MINIO_ENDPOINT: env('SHARED_FILES_S3_ENDPOINT'),
    ...overrides,
  };
  return spawnSync('docker', args, { env: childEnv, encoding: 'utf8' });
}

describe.skipIf(missing.length > 0)('scoped MinIO users (real MinIO)', () => {
  const id = randomUUID();
  const seeded: string[] = [];
  /** Object written by root, as another service's data would be. */
  const seed = async (key: string, body = 'seed') => {
    seeded.push(key);
    await storeOf(root()).put(key, Buffer.from(body), 'text/plain');
  };
  const read = async (key: string, creds: Creds = root()) => {
    const chunks: Buffer[] = [];
    for await (const chunk of await storeOf(creds).get(key)) chunks.push(chunk as Buffer);
    return Buffer.concat(chunks).toString('utf8');
  };

  afterAll(async () => {
    await Promise.all(seeded.map((key) => storeOf(root()).delete(key)));
  });

  it('lets agent-worker read, write and delete its checkpoint prefix, and reads a missing one as 404', async () => {
    const key = `step-checkpoints/${id}-own`;
    const store = storeOf(worker());
    await store.put(key, Buffer.from('checkpoint'), 'text/plain');
    expect(await read(key, worker())).toBe('checkpoint');
    await store.delete(key);
    const error = await read(key, worker()).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ObjectStoreError);
    expect((error as ObjectStoreError).status).toBe(HTTP_NOT_FOUND);
  });

  it('refuses agent-worker everything outside its checkpoint prefix with AccessDenied', async () => {
    await seed(`uploads/${id}-attachment`);
    await seed(`shared/${id}/agent/${'a'.repeat(64)}`);
    await seed(`step-checkpoints-evil/${id}`);
    const creds = worker();
    for (const key of [`uploads/${id}-attachment`, `shared/${id}/agent/${'a'.repeat(64)}`]) {
      await expectDenied(creds, 'GET', objectPath(key));
      await expectDenied(creds, 'DELETE', objectPath(key));
    }
    await expectDenied(creds, 'GET', objectPath(`step-checkpoints-evil/${id}`));
    await expectDenied(creds, 'PUT', objectPath(`uploads/${id}-new`), 'x');
    await expectDenied(creds, 'PUT', objectPath(`${id}/user-file`), 'x');
    await expectDenied(creds, 'PUT', objectPath(`step-checkpoints-evil/${id}`), 'x');
    await expectDenied(creds, 'PUT', objectPath(`step-checkpoints/${id}`, 'other-bucket'), 'x');
    expect(await read(`uploads/${id}-attachment`)).toBe('seed');
  });

  it('refuses agent-worker listing the bucket, listing buckets and creating a bucket', async () => {
    await expectDenied(worker(), 'GET', `/${SHARED_BUCKET}`);
    await expectDenied(worker(), 'GET', '/');
    await expectDenied(worker(), 'PUT', `/worker-made-${id}`);
  });

  it('lets platform-api store, read and delete user files and read a missing one as 404, but not worker checkpoints', async () => {
    const key = `${id}/01ULID`;
    await storeOf(platform()).put(key, Buffer.from('upload'), 'text/plain');
    expect(await read(key, platform())).toBe('upload');
    await storeOf(platform()).delete(key);
    await expectStatus(platform(), 'GET', objectPath(key), HTTP_NOT_FOUND);
    await seed(`step-checkpoints/${id}-api`);
    await expectDenied(platform(), 'GET', objectPath(`step-checkpoints/${id}-api`));
    await expectDenied(platform(), 'PUT', objectPath(`step-checkpoints/${id}-api2`), 'x');
    await expectDenied(platform(), 'PUT', `/platform-made-${id}`);
  });

  it('lets computer-runtime sign VM sync: HEAD, put and delete under shared/, read and delete any file, put nothing else', async () => {
    const key = `shared/${id}/agent/${'b'.repeat(64)}`;
    await expectStatus(runtime(), 'HEAD', objectPath(key), HTTP_NOT_FOUND);
    await storeOf(runtime()).put(key, Buffer.from('vm-bytes'), 'text/plain');
    expect((await raw(runtime(), 'HEAD', objectPath(key))).length).toBe('8');
    expect(await read(key, runtime())).toBe('vm-bytes');
    await storeOf(runtime()).delete(key);
    await expectStatus(runtime(), 'HEAD', objectPath(key), HTTP_NOT_FOUND);

    await seed(`${id}/01ATTACH`, 'attachment');
    expect(await read(`${id}/01ATTACH`, runtime())).toBe('attachment');
    await expectDenied(runtime(), 'PUT', objectPath(`${id}/runtime-made`), 'x');
    // Deleting the object an agent delete or overwrite orphans, even a platform-api upload.
    await storeOf(runtime()).delete(`${id}/01ATTACH`);
    await expectStatus(root(), 'GET', objectPath(`${id}/01ATTACH`), HTTP_NOT_FOUND);
    await expectDenied(runtime(), 'DELETE', objectPath(`step-checkpoints/${id}-rt-del`));
    await seed(`step-checkpoints/${id}-rt`);
    await expectDenied(runtime(), 'GET', objectPath(`step-checkpoints/${id}-rt`));
    await expectDenied(runtime(), 'PUT', `/runtime-made-${id}`);
  });

  it('lets memory-engine read every user file, but write, delete and list nothing and never reach checkpoints', async () => {
    const upload = `${id}/01MEMUPLOAD`;
    const agentFile = `shared/${id}/agent/${'c'.repeat(64)}`;
    await seed(upload, 'upload');
    await seed(agentFile, 'agent-file');
    expect(await read(upload, memory())).toBe('upload');
    expect(await read(agentFile, memory())).toBe('agent-file');
    for (const key of [upload, agentFile]) {
      await expectDenied(memory(), 'PUT', objectPath(key), 'x');
      await expectDenied(memory(), 'DELETE', objectPath(key));
    }
    expect(await read(upload)).toBe('upload');
    expect(await read(agentFile)).toBe('agent-file');
    await expectDenied(memory(), 'GET', `/${SHARED_BUCKET}`);
    await seed(`step-checkpoints/${id}-mem`);
    await expectDenied(memory(), 'GET', objectPath(`step-checkpoints/${id}-mem`));
    await expectDenied(memory(), 'PUT', objectPath(`step-checkpoints/${id}-mem2`), 'x');
    await expectDenied(memory(), 'DELETE', objectPath(`step-checkpoints/${id}-mem`));
  });

  describe('re-running the script on a live stack', () => {
    const rotated = `${env('MINIO_AGENT_WORKER_PASSWORD')}-rotated`;
    afterAll(() => {
      expect(runBootstrap().status).toBe(0);
    }, SCRIPT_RUNS_TIMEOUT_MS);

    it(
      'keeps existing objects and applies a changed password',
      async () => {
        await seed(`uploads/${id}-survivor`, 'survivor');
        await storeOf(worker()).put(
          `step-checkpoints/${id}-survivor`,
          Buffer.from('kept'),
          'text/plain',
        );
        seeded.push(`step-checkpoints/${id}-survivor`);

        const rerun = runBootstrap();
        expect({ status: rerun.status, stderr: rerun.stderr }).toEqual({ status: 0, stderr: '' });
        expect(await read(`uploads/${id}-survivor`)).toBe('survivor');
        expect(await read(`step-checkpoints/${id}-survivor`, worker())).toBe('kept');

        const rotation = runBootstrap({ MINIO_AGENT_WORKER_PASSWORD: rotated });
        expect(rotation.status).toBe(0);
        await expectStatus(
          worker(),
          'GET',
          objectPath(`step-checkpoints/${id}-survivor`),
          HTTP_FORBIDDEN,
        );
        const fresh = { ...worker(), secretKey: rotated };
        expect(await read(`step-checkpoints/${id}-survivor`, fresh)).toBe('kept');
        await expectDenied(fresh, 'GET', objectPath(`uploads/${id}-survivor`));
      },
      SCRIPT_RUNS_TIMEOUT_MS,
    );

    it('fails with a non-zero exit when a service password is missing or too short', () => {
      expect(runBootstrap({ MINIO_AGENT_WORKER_PASSWORD: '' }).status).not.toBe(0);
      const short = runBootstrap({ MINIO_AGENT_WORKER_PASSWORD: 'short' });
      expect(short.status).not.toBe(0);
      expect(short.stderr).toContain('MINIO_AGENT_WORKER_PASSWORD must be at least 8');
    });
  });
});
