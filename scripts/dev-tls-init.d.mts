export const RUST_SERVICE_UID: number;
export const NODE_SERVICE_UID: number;
export const SERVICE_UID: number;
export function chownTree(path: string, id: number): void;
export function serviceTlsUid(svc: { language?: string } | undefined): number;
export function applyServiceOwnership(
  manifest: { services?: Array<{ name: string; language?: string }> },
  tlsDir: string,
): void;
export const KEYCLOAK_UID: number;
export function writeVaultCert(tlsDir: string): void;
export function writeKeycloakCert(tlsDir: string): void;
export const POSTGRES_TLS_DIR: string;
export const POSTGRES_TLS_SAN: string;
export function writePostgresCert(tlsDir: string): void;
