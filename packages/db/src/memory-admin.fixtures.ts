import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { migrationsDir } from './migrate.js';

const file = '0047_memory_admin.sql';
/** Reads the 0047_memory_admin migration SQL shared by the unit and DB suites. */
export const sql = (): string => readFileSync(resolve(migrationsDir, file), 'utf8');
