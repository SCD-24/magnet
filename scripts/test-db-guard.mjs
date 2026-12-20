import process from 'node:process';
import { databaseOf, parseUrl, TEST_SUFFIX } from './test-db.mjs';

const HINT = `Run \`pnpm test:integration\`, or point DATABASE_URL at a \`${TEST_SUFFIX}\` database.`;

function endsInTestSuffix(url) {
  try {
    return databaseOf(parseUrl(url)).endsWith(TEST_SUFFIX);
  } catch {
    return false;
  }
}

export function assertTestDatabaseUrl(url) {
  if (!url || endsInTestSuffix(url)) return;
  throw new Error(
    `refusing to run tests: DATABASE_URL must name a database whose name ends in \`${TEST_SUFFIX}\`, ` +
      `or it cannot be verified. ${HINT}`,
  );
}

assertTestDatabaseUrl(process.env.DATABASE_URL);
