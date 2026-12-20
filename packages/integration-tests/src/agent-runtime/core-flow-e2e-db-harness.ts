import type pg from 'pg';

const LOCALHOST_PORT = /(https:\/\/)?localhost:(\d+)/g;

export function toRunDatabase(value: string, db: URL): string {
  const host = `@${db.hostname}:${db.port}`.replace(/[.]/g, '\\.');
  return value.replace(
    new RegExp(`^(postgres(?:ql)?://[^@/]*${host})/[^/?#]*`),
    `$1${db.pathname}`,
  );
}

export function rewriteValue(
  value: string,
  rewrites: Record<string, string | undefined>,
  db: URL,
): string {
  const swapped = value.replace(
    LOCALHOST_PORT,
    (match, https: string | undefined, port: string) => {
      const target = rewrites[port];
      if (target === undefined) return match;
      return https === undefined ? target : `http://${target}`;
    },
  );
  return toRunDatabase(swapped, db);
}

const STACK_LOCK_KEY = 'magnet-core-flow-e2e-stack';

export async function holdStackLock(admin: pg.Pool): Promise<() => Promise<void>> {
  const conn = await admin.connect();
  try {
    await conn.query('SELECT pg_advisory_lock(hashtext($1))', [STACK_LOCK_KEY]);
  } catch (error) {
    conn.release(true);
    throw error;
  }
  return async () => {
    try {
      await conn.query('SELECT pg_advisory_unlock(hashtext($1))', [STACK_LOCK_KEY]);
    } finally {
      conn.release(true);
    }
  };
}
