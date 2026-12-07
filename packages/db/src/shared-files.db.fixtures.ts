import pg from 'pg';
import { dbUrl, fixture } from './__fixtures__/db.js';

/** Setup shared by the shared-files DB test files. */
const SHA256_HEX_LENGTH = 64;
export const SHA = 'a'.repeat(SHA256_HEX_LENGTH);
export const agentA = fixture('A1');

/** Pool whose every connection runs as `role`. */
export const poolAs = (role: string): pg.Pool => {
  const pool = new pg.Pool({ connectionString: dbUrl, max: 2 });
  pool.on('connect', (client) => {
    void client.query(`SET ROLE ${role}`);
  });
  return pool;
};
