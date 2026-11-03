/**
 * Vitest setup file for the integration suite: refuses to run when DATABASE_URL does not name a
 * `_test` database, so a direct `vitest run` can never touch a live database.
 * The error never carries the URL or any part of it (it holds the password).
 */
import process from 'node:process';
import { databaseOf, parseUrl, TEST_SUFFIX } from './test-db.mjs';

/** How to point the tests at a safe database. */
const HINT = `Run \`pnpm test:integration\`, or point DATABASE_URL at a \`${TEST_SUFFIX}\` database.`;

/**
 * Whether the URL names a database ending in `_test`; an unparseable URL or one without a
 * database name counts as not.
 * @param {string} url - connection URL.
 * @returns {boolean} true when the database name ends in `_test`.
 */
function endsInTestSuffix(url) {
  try {
    return databaseOf(parseUrl(url)).endsWith(TEST_SUFFIX);
  } catch {
    return false;
  }
}

/**
 * Throw unless DATABASE_URL is unset or names a `_test` database. Fails closed on an unparseable URL.
 * @param {string | undefined} url - DATABASE_URL.
 * @returns {void}
 * @throws {Error} with a fixed message that contains no part of the URL.
 */
export function assertTestDatabaseUrl(url) {
  if (!url || endsInTestSuffix(url)) return;
  throw new Error(
    `refusing to run tests: DATABASE_URL must name a database whose name ends in \`${TEST_SUFFIX}\`, ` +
      `or it cannot be verified. ${HINT}`,
  );
}

assertTestDatabaseUrl(process.env.DATABASE_URL);
