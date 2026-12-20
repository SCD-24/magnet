import tlds from './routine-grant-tlds.json' with { type: 'json' };

export const IANA_TLDS_VERSION = { version: 2026120100, entries: 1435 } as const;

const TLDS: readonly string[] = tlds;

export const IANA_TLDS: ReadonlySet<string> = new Set(TLDS);
