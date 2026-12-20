import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { migrationsDir } from './migrate.js';

const file = '0047_memory_admin.sql';
export const sql = (): string => readFileSync(resolve(migrationsDir, file), 'utf8');
