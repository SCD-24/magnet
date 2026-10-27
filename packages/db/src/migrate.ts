import { readdir, readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { loadConfig } from '@magnet/service-kit';
import pg from 'pg';
import { z } from 'zod';

const configSchema = z.object({ DATABASE_URL: z.string().url() });

/** Directory holding the ordered SQL migrations. */
export const migrationsDir = resolve(
  dirname(fileURLToPath(import.meta.url)),
  '../../../db/migrations',
);

async function applyOne(client: pg.Client, name: string): Promise<void> {
  const sql = await readFile(resolve(migrationsDir, name), 'utf8');
  try {
    await client.query('BEGIN');
    await client.query(sql);
    await client.query('INSERT INTO public.schema_migrations (filename) VALUES ($1)', [name]);
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  }
}

/** Advisory-lock key serializing concurrent migrators (tests, service startups). */
export const MIGRATION_LOCK_KEY = 7_421_001;

async function run(client: pg.Client): Promise<string[]> {
  await client.query('SELECT pg_advisory_lock($1)', [MIGRATION_LOCK_KEY]);
  try {
    return await applyPending(client);
  } finally {
    await client.query('SELECT pg_advisory_unlock($1)', [MIGRATION_LOCK_KEY]);
  }
}

async function applyPending(client: pg.Client): Promise<string[]> {
  await client.query(
    `CREATE TABLE IF NOT EXISTS public.schema_migrations (
       filename text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())`,
  );
  const done = await client.query<{ filename: string }>(
    'SELECT filename FROM public.schema_migrations',
  );
  const seen = new Set(done.rows.map((row) => row.filename));
  const files = (await readdir(migrationsDir)).filter((f) => f.endsWith('.sql')).sort();
  const applied: string[] = [];
  for (const name of files.filter((f) => !seen.has(f))) {
    await applyOne(client, name);
    applied.push(name);
  }
  return applied;
}

/**
 * Apply pending migrations in lexical order, one transaction each.
 * @param target - a connected pg client, or a database URL to connect with.
 * @returns filenames applied by this call.
 */
export async function migrate(target: pg.Client | string): Promise<string[]> {
  if (typeof target !== 'string') {
    return run(target);
  }
  const client = new pg.Client({ connectionString: target });
  await client.connect();
  try {
    return await run(client);
  } finally {
    await client.end();
  }
}

const entry = process.argv[1];
if (entry !== undefined && import.meta.url === pathToFileURL(entry).href) {
  const config = loadConfig(configSchema);
  const applied = await migrate(config.DATABASE_URL);
  console.log(`applied ${applied.length} migration(s)`);
}
