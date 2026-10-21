import { readdirSync } from 'node:fs';
import { migrationsDir } from './migrate.js';

export const files = readdirSync(migrationsDir)
  .filter((f) => f.endsWith('.sql'))
  .sort();
