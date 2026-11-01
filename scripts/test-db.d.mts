export function testDatabaseName(name: string): string;
export function resolveTestDatabaseUrl(url: string): string;
export function resolveMaintenanceUrl(url: string): string;
export function createDatabaseSql(name: string): string;
export function maskSecrets(text: string, url: string): string;
export function createDbHint(url: string): string;
export function ensureTestDatabase(url: string): Promise<void>;
export function prepareTestEnv(
  env: NodeJS.ProcessEnv,
  root: string,
): { env: NodeJS.ProcessEnv; ok: boolean };
