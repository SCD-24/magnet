export interface TlsSecretDir {
  dir: string;
  keys: string[];
}
export interface TlsTarget {
  name: string;
  files: string[];
  secretDirs: TlsSecretDir[];
}
export interface EnsureDevTlsOptions {
  manifest: { services?: unknown[] };
  tlsDir: string;
  exec?: (file: string, args: string[]) => unknown;
  now?: () => number;
}
export interface EnsureDevTlsResult {
  status: 'skipped' | 'generated';
  dir: string;
  services: string[];
  created: string[];
}
export const DEV_ALL_TLS_DIR: string;
export function resolveTlsDir(composeDir: string): string;
export function tlsSpec(svc: unknown): { prefix: string; mountPath: string } | undefined;
export function secretFilesOf(svc: unknown): { mountPath: string; keys: string[] }[];
export function tlsTargets(manifest: { services?: unknown[] }): TlsTarget[];
export function missingTlsFiles(tlsDir: string, targets: TlsTarget[]): string[];
export function ensureDevTls(options: EnsureDevTlsOptions): EnsureDevTlsResult;
