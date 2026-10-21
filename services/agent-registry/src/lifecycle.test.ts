import { describe, expect, it } from 'vitest';
import pg from 'pg';
import { ALLOWED_CALLERS, createAdminHandlers } from './admin.js';

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });

describe('AgentAdmin handlers', () => {
  it('exposes exactly the documented RPCs', () => {
    const handlers = createAdminHandlers(pool);
    expect(Object.keys(handlers).sort()).toEqual(Object.keys(ALLOWED_CALLERS).sort());
  });
});
